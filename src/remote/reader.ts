import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { createGitMemoryAnchor } from '../core/memory-anchor.js';
import { visibleTopicRevisions } from '../memory/observation-history.js';
import { sanitizeCredentials } from '../memory/secret-filter.js';
import { canReadObservation } from '../memory/visibility.js';
import { selectTopicHistoryRows, type ObservationRevisionSnapshot } from '../store/observation-history-store.js';
import { buildFtsQuery, containsCjk } from '../store/sqlite-fts.js';
import { rowToObs } from '../store/sqlite-store.js';
import { syncEligibility } from '../sync/policy.js';
import type { Observation } from '../types.js';
import { authorizeRemoteRead } from './access.js';
import { acceptsRemoteAliasState } from './aliases.js';
import { openReadOnly, type DatabaseSync } from './database.js';
import { normalizeRemoteOrigin } from './origin.js';
import { retryReadLock, type HttpAttempt } from './lock-wait.js';

export interface RemoteReadConfig {
  /** Absolute directories chosen by the host, never by the client. */
  dataDir: string;
  accessDir: string;
}

const origin = z.string().min(1).max(1024);
const id = z.number().int().positive().safe();
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('bind'), origin }).strict(),
  z.object({
    action: z.literal('search'), origin,
    query: z.string().max(512).trim().min(1).refine(value => !value.includes('\0')),
    limit: z.number().int().min(1).max(50).optional(),
  }).strict(),
  z.object({ action: z.literal('get'), origin, id }).strict(),
  z.object({ action: z.literal('history'), origin, id }).strict(),
]);

export type RemoteReadRequest = z.infer<typeof requestSchema>;

function binding(projectId: string) {
  return {
    version: 1, kind: 'git', projectId, mode: 'read-only',
    capabilities: {
      search: 'lexical', detail: true, history: true,
      write: false, global: false, files: false, git: false, codeGraph: false,
      vectors: false, maintenance: false,
    },
  } as const;
}

export interface RemoteObservation {
  id: number;
  revision: number;
  title: string;
  narrative: string;
}

interface Page {
  data: RemoteObservation | RemoteObservation[] | null;
  retrieval?: { mode: 'fts' | 'literal'; resultCount: number };
}

type AuthorizedPage<T> =
  | ({ ok: true; binding: ReturnType<typeof binding> } & T)
  | { ok: false; code: 'invalid_request' | 'denied' | 'unavailable' };

export type RemoteReadResponse = AuthorizedPage<Page>;

export function visibleRow(row: Record<string, unknown> | undefined, projectId: string): Observation | undefined {
  if (!row || row.status !== 'active' || row.supersededBy != null) return;
  if (row.visibility != null && row.visibility !== 'project') return;
  if (row.admissionState != null && row.admissionState !== 'qualified') return;
  // rowToObs tolerates damaged JSON for local recovery. Do not infer an
  // unrestricted audience from a malformed device/agent allowlist.
  if (row.sharedWithAgentIds != null && !/^\s*\[\s*\]\s*$/.test(String(row.sharedWithAgentIds))) return;
  const now = Date.now();
  if (row.validFrom != null && !(Date.parse(String(row.validFrom)) <= now)) return;
  if (row.validUntil != null && !(Date.parse(String(row.validUntil)) > now)) return;
  const item = rowToObs(row);
  if (item.entityName === 'companion' || item.topicKey?.startsWith('companion/v1/')) return;
  if (!syncEligibility(item, projectId).eligible || !canReadObservation(item, { projectId })) return;
  return item;
}

function projectSnapshot(snapshot: ObservationRevisionSnapshot): boolean {
  return (snapshot.visibility ?? 'project') === 'project'
    && (snapshot.admissionState ?? 'qualified') === 'qualified'
    && (snapshot.sharedWithAgentIds === undefined ||
        (Array.isArray(snapshot.sharedWithAgentIds) && snapshot.sharedWithAgentIds.length === 0))
    && !('valueCategory' in snapshot && snapshot.valueCategory === 'ephemeral');
}

function view(item: Observation): RemoteObservation {
  return {
    id: item.id, revision: item.revisionCount ?? 1,
    title: sanitizeCredentials(item.title), narrative: sanitizeCredentials(item.narrative),
  };
}

function search(db: DatabaseSync, projectId: string, query: string, limit = 10): Page {
  // The normal CJK query path can synchronize the index. Use a scoped literal
  // match instead, including when no existing FTS index is available.
  const expression = containsCjk(query) ? null : buildFtsQuery(query);
  const useFts = expression && db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='observations_fts'",
  ).get();
  const rows = useFts
    ? db.prepare(`
        SELECT o.* FROM observations_fts JOIN observations o ON o.id=observations_fts.rowid
        WHERE observations_fts MATCH ? AND o.projectId=? AND o.status='active'
        ORDER BY o.id DESC
      `).iterate('{title narrative} : (' + expression + ')', projectId)
    : db.prepare(`
        SELECT * FROM observations WHERE projectId=? AND status='active'
          AND (instr(lower(title), lower(?)) OR instr(lower(narrative), lower(?)))
        ORDER BY id DESC
      `).iterate(projectId, query, query);
  const data: RemoteObservation[] = [];
  for (const row of rows) {
    const item = visibleRow(row, projectId);
    if (item) data.push(view(item));
    if (data.length === limit) break;
  }
  return { data, retrieval: { mode: useFts ? 'fts' : 'literal', resultCount: data.length } };
}

function readPage(db: DatabaseSync, projectId: string, request: RemoteReadRequest): Page {
  switch (request.action) {
    case 'bind': return { data: null };
    case 'search': return search(db, projectId, request.query, request.limit);
    case 'get': {
      const row = db.prepare('SELECT * FROM observations WHERE projectId=? AND id=?').get(projectId, request.id);
      const item = visibleRow(row, projectId);
      return { data: item ? view(item) : null };
    }
    case 'history': {
      const rows = selectTopicHistoryRows(db, projectId, request.id);
      if (!visibleRow(rows.currentRow, projectId)) return { data: [] };
      const versions = visibleTopicRevisions(rows, projectId, request.id, { projectId }, projectSnapshot);
      return { data: versions.map(({ observationId: id, revision, title, narrative }) => ({
        id, revision, title, narrative,
      })) };
    }
  }
}

/** Stateless. A successful binding is a receipt, never authority for the next call. */
export function readRemoteProject(
  config: RemoteReadConfig, credential: string, input: unknown, attempt?: HttpAttempt,
): RemoteReadResponse {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: 'invalid_request' };
  return withRemotePage(config, credential, parsed.data.origin, (db, projectId) => readPage(db, projectId, parsed.data), attempt);
}

/** Internal to the reader. Both MCP projections share the same read transaction and grant checks. */
export function withRemotePage<T extends { data: unknown }>(
  { dataDir, accessDir }: RemoteReadConfig, credential: string, origin: string,
  read: (db: DatabaseSync, projectId: string) => T, attempt?: HttpAttempt,
): AuthorizedPage<T> {
  const remote = normalizeRemoteOrigin(origin);
  const denied = { ok: false, code: 'denied' } as const;
  if (!remote) return denied;
  try {
    const authorize = () => {
      const id = authorizeRemoteRead(accessDir, credential, remote);
      return id && acceptsRemoteAliasState(dataDir, id, remote) ? id : null;
    };
    if (!isAbsolute(dataDir)) return { ok: false, code: 'unavailable' };
    const id = authorize();
    if (!id) return denied;
    const anchor = createGitMemoryAnchor({ id, rootPath: dataDir });
    // Avoid getDatabase and createMemoryClient: both can initialize persistent state.
    const db = openReadOnly(join(dataDir, 'memorix.db'));
    try {
      db.exec('PRAGMA query_only=ON; BEGIN');
      // Preparing both projections checks the schema before promising capabilities.
      db.prepare(`SELECT observation_id, project_id, revision, revision_at, snapshot_json
                  FROM observation_revisions LIMIT 0`);
      db.prepare(`SELECT id, title, narrative, entityName, topicKey, revisionCount, status, supersededBy,
                         validFrom, validUntil, visibility, sharedWithAgentIds, admissionState, valueCategory
                  FROM observations LIMIT 0`);
      if (!db.prepare('SELECT 1 FROM observations WHERE projectId=? LIMIT 1').get(anchor.id)) return denied;
      const page = read(db, anchor.id);
      if (authorize() !== anchor.id) return denied;
      return { ok: true, binding: binding(anchor.id), ...page };
    } finally {
      db.close();
    }
  } catch (error) {
    retryReadLock(error, attempt);
    return { ok: false, code: 'unavailable' };
  }
}
