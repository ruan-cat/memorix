import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod/v4';
import { containsCredential, sanitizeCredentials } from '../memory/secret-filter.js';
import { withRemoteWriteGrant } from './access.js';
import { acceptsRemoteAliasState } from './aliases.js';
import { DatabaseSync } from './database.js';
import { normalizeRemoteOrigin, validRepositoryPath } from './origin.js';
import type { RemoteReadConfig } from './reader.js';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const label = z.string().min(1).max(128).regex(/^[^\x00-\x1f]+$/);
const summary = z.string().min(1).max(4096).regex(/^[^\0]+$/);
const limit = z.int().min(1).max(10);
export const sessionInput = z.strictObject({
  action: z.enum(['start', 'end', 'context']), sessionId: id.optional(), agent: label.optional(),
  summary: summary.optional(), limit: limit.optional(),
});
export const sessionRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), sessionId: id, agent: label }),
  z.strictObject({ action: z.literal('end'), sessionId: id, summary }),
  z.strictObject({ action: z.literal('context'), limit: limit.optional() }),
]);

const projectId = z.string().refine(validRepositoryPath);
const session = z.object({
  id, projectId, agent: label, startedAt: z.string(), endedAt: z.string().nullable(),
  status: z.enum(['active', 'completed']), summary: summary.nullable(),
});
const count = z.int().nonnegative();
export const sessionResult = z.union([
  z.strictObject({
    ok: z.literal(true), projectId, session, replayed: z.boolean(), previousContext: z.string(),
  }),
  z.strictObject({
    ok: z.literal(true), projectId, stats: z.strictObject({ active: count, completed: count, total: count }),
    recent: z.array(session).max(10), context: z.string(),
  }),
  z.strictObject({ ok: z.literal(false), code: z.enum([
    'invalid_request', 'forbidden', 'not_found', 'session_conflict', 'storage_error',
  ]) }),
]);
type Request = z.infer<typeof sessionRequest>;
type Result = z.infer<typeof sessionResult>;
type Scope = { accountId: string; projectId: string; deviceId: string };

function fail(code: Extract<Result, { ok: false }>['code']): Result { return { ok: false, code }; }

// Only explicitly shared sessions are eligible. Local sessions can contain private summaries.
const scoped = `FROM sessions s JOIN remote_session_owners o ON s.id=o.session_id
  WHERE o.account_id=? AND o.project_id=? AND s.projectId=o.project_id`;

function execute(db: DatabaseSync, scope: Scope, request: Request): Result {
  const { accountId, projectId, deviceId } = scope;
  if (!db.prepare('SELECT 1 FROM observations WHERE projectId=? LIMIT 1').get(projectId)) return fail('forbidden');
  const keys = [accountId, projectId];
  if (request.action === 'start') {
    db.exec(`CREATE TABLE IF NOT EXISTS remote_session_owners (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL, project_id TEXT NOT NULL, device_id TEXT NOT NULL,
      previous_id TEXT, completion INTEGER UNIQUE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS remote_session_recent ON remote_session_owners(account_id,project_id,completion)`);
  } else if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_session_owners'").get()) {
    if (request.action === 'end') return fail('not_found');
    return { ok: true, projectId, stats: { active: 0, completed: 0, total: 0 }, recent: [], context: '' };
  }
  const completed = scoped + " AND o.completion IS NOT NULL AND s.status='completed'";
  if (request.action === 'context') {
    const counts = db.prepare(`SELECT COUNT(*) AS total, COUNT(o.completion) AS done ${scoped}`).get(...keys)!;
    const total = Number(counts.total), done = Number(counts.done);
    const recent = db.prepare(`SELECT s.* ${completed} ORDER BY o.completion DESC LIMIT ?`)
      .all(...keys, request.limit ?? 3).map(row => session.parse(row));
    return { ok: true, projectId, stats: { active: total - done, completed: done, total }, recent,
      context: recent.map(entry => entry.summary).join('\n\n') };
  }

  const { sessionId } = request;
  const find = () => db.prepare(`SELECT s.*, o.device_id, o.previous_id ${scoped} AND s.id=?`).get(...keys, sessionId);
  let row = find();
  const now = new Date().toISOString();
  let replayed = false;
  if (request.action === 'start') {
    if (!request.agent.trim() || containsCredential(request.agent) || containsCredential(sessionId)) return fail('invalid_request');
    if (row) {
      if (row.device_id !== deviceId || row.agent !== request.agent) return fail('session_conflict');
      replayed = true;
    } else {
      if (db.prepare('SELECT 1 FROM sessions WHERE id=?').get(sessionId)) return fail('session_conflict');
      const previous = db.prepare(`SELECT s.id ${completed} ORDER BY o.completion DESC LIMIT 1`).get(...keys);
      db.prepare("INSERT INTO sessions(id,projectId,startedAt,agent,status) VALUES (?,?,?,?,'active')")
        .run(sessionId, projectId, now, request.agent);
      db.prepare(`INSERT INTO remote_session_owners(session_id,account_id,project_id,device_id,previous_id)
        VALUES (?,?,?,?,?)`).run(sessionId, ...keys, deviceId, previous?.id ?? null);
      row = find()!;
    }
  } else {
    if (!row) return fail('not_found');
    if (row.device_id !== deviceId) return fail('forbidden');
    const body = sanitizeCredentials(request.summary).trim();
    if (!body) return fail('invalid_request');
    if (row.status === 'completed') {
      if (row.summary !== body) return fail('session_conflict');
      replayed = true;
    } else {
      if (row.status !== 'active') return fail('session_conflict');
      db.prepare("UPDATE sessions SET endedAt=?,status='completed',summary=? WHERE projectId=? AND id=?")
        .run(now, body, projectId, sessionId);
      // Order by completion even when multiple handoffs share the same millisecond.
      db.prepare(`UPDATE remote_session_owners SET completion=
        (SELECT COALESCE(MAX(completion),0)+1 FROM remote_session_owners) WHERE session_id=?`).run(sessionId);
      row = find()!;
    }
  }
  const previous = request.action === 'start' && row.previous_id
    ? db.prepare(`SELECT s.summary ${completed} AND s.id=?`).get(...keys, row.previous_id) : undefined;
  return { ok: true, projectId, session: session.parse(row), previousContext: String(previous?.summary ?? ''), replayed };
}

/** Business handoffs survive HTTP disconnects. No local singleton, team membership or embedding work. */
export function runRemoteSession(
  { dataDir, accessDir }: RemoteReadConfig, credential: string, remote: string, input: unknown,
): Result {
  const origin = normalizeRemoteOrigin(remote);
  const request = sessionRequest.safeParse(input);
  if (!origin || !request.success) return fail('invalid_request');
  try {
    return withRemoteWriteGrant<Result>(accessDir, credential, origin, (grant, deviceId) => {
      if (!isAbsolute(dataDir) || !acceptsRemoteAliasState(dataDir, grant.projectId, origin)) return fail('forbidden');
      const file = join(dataDir, 'memorix.db');
      if (!lstatSync(file).isFile()) return fail('storage_error');
      const readOnly = request.data.action === 'context';
      const db = new DatabaseSync(file, { readOnly });
      try {
        db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000');
        if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') return fail('storage_error');
        db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
        const result = sessionResult.parse(execute(db, { ...grant, deviceId }, request.data));
        db.exec(result.ok ? 'COMMIT' : 'ROLLBACK');
        return result;
      } finally {
        db.close();
      }
    }) ?? fail('forbidden');
  } catch {
    return fail('storage_error');
  }
}
