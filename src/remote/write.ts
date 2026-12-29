import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { countTextTokens } from '../compact/token-budget.js';
import { enrichConcepts, extractEntities } from '../memory/entity-extractor.js';
import { sanitizeCredentials } from '../memory/secret-filter.js';
import { validateTopicKey } from '../memory/topic-detail.js';
import { enqueueMaintenanceInTransaction, rowToObs, writeObservationInTransaction } from '../store/sqlite-store.js';
import type { Observation } from '../types.js';
import { withRemoteWriteGrant } from './access.js';
import { acceptsRemoteAliasState } from './aliases.js';
import { DatabaseSync } from './database.js';
import { prepareRollbackStore, remoteTransaction, RetryLock, type HttpAttempt } from './lock-wait.js';
import {
  operationDigest, operationSchema, receiptSchema, verificationRecipes,
  type Mutation, type RemoteOperation, type RemoteOperationResult, type RemoteReceipt,
} from './operation.js';
import { normalizeRemoteOrigin } from './origin.js';
import { visibleRow, type RemoteReadConfig } from './reader.js';

type Grant = { accountId: string; projectId: string };
type Failure = Extract<RemoteOperationResult, { ok: false }>;
type Change = RemoteReceipt['changes'][number];
type Pending = { observation: Observation; changed: boolean };

function fail(code: Failure['code']): Failure {
  return { ok: false, code };
}

function counter(db: DatabaseSync, key: string): number {
  const value = db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
  const number = Number(value);
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(number + 1)) throw new Error('Invalid counter');
  return number;
}

function planStore(
  db: DatabaseSync, projectId: string, request: Extract<Mutation, { action: 'store' | 'capture' }>, now: string,
): Pending | Failure {
  // Hook requests never supply free text, a topic, an agent, or an expected version.
  const input = request.action === 'capture' ? {
    title: 'Observed verification command: ' + verificationRecipes[request.recipe],
    narrative: 'Verification command observed with outcome unknown. Command: ' + verificationRecipes[request.recipe],
    entityName: 'project-verification', type: 'discovery' as const,
    topicKey: 'hook/verification/v1/' + request.recipe, expectedRevision: 0,
    facts: [], concepts: [],
  } : request;
  const { topicKey, title, narrative, entityName, type, facts } = input;
  try { validateTopicKey(topicKey); } catch { return fail('invalid_request'); }
  if (entityName === 'companion' || topicKey.startsWith('companion/v1/') ||
      [title, narrative, entityName, ...facts, ...input.concepts].some(value =>
        !value.trim() || sanitizeCredentials(value) !== value)) return fail('invalid_request');

  const rows = db.prepare('SELECT * FROM observations WHERE projectId=? AND topicKey=? LIMIT 2').all(projectId, topicKey);
  const prior = visibleRow(rows[0], projectId);
  // An unreadable or ambiguous topic must neither be overwritten nor recreated.
  if (rows.length && (!prior || rows.length > 1)) return fail('unavailable');
  const revision = prior ? prior.revisionCount ?? 1 : 0;
  if (input.expectedRevision !== undefined && input.expectedRevision !== revision) return fail('revision_conflict');

  const extracted = extractEntities([title, narrative, ...facts].join(' '));
  const concepts = enrichConcepts(input.concepts, extracted);
  const filesModified = extracted.files;
  if (prior && prior.title === title && prior.narrative === narrative && prior.entityName === entityName &&
      prior.type === type && JSON.stringify(prior.facts) === JSON.stringify(facts) &&
      JSON.stringify(prior.concepts) === JSON.stringify(concepts)) {
    return { observation: prior, changed: false };
  }

  const id = prior?.id ?? Math.max(counter(db, 'next_id'),
    Number(db.prepare('SELECT COALESCE(MAX(id),0) AS last FROM observations').get()?.last) + 1);
  if (!prior) {
    if (!Number.isSafeInteger(id + 1) || id <= 0) return fail('unavailable');
    db.prepare("UPDATE meta SET value=? WHERE key='next_id'").run(String(id + 1));
  }
  return { changed: true, observation: {
    ...prior, id, projectId, topicKey, title, narrative, entityName, type, facts, concepts, filesModified,
    tokens: countTextTokens([title, narrative, ...facts, ...filesModified, ...concepts].join(' ')),
    hasCausalLanguage: extracted.hasCausalLanguage,
    source: request.action === 'capture' ? 'agent' : 'manual',
    sourceDetail: request.action === 'capture' ? 'hook' : 'explicit',
    visibility: 'project', status: 'active', createdAt: prior?.createdAt ?? now, updatedAt: now,
    validFrom: prior?.validFrom ?? prior?.createdAt ?? now, revisionCount: revision + 1,
  } };
}

function planStatus(
  db: DatabaseSync, projectId: string, input: Extract<Mutation, { ids: number[] }>, now: string,
): { pending: Pending[]; unavailableIds: number[] } | Failure {
  const status = input.action === 'resolve' ? 'resolved' : 'archived';
  const pending: Pending[] = [];
  const unavailableIds: number[] = [];
  const get = db.prepare('SELECT * FROM observations WHERE projectId=? AND id=?');
  for (const id of input.ids) {
    const row = get.get(projectId, id);
    // Only a repeated terminal state or resolved -> archived may use an inactive row.
    const terminal = row?.status === status || (status === 'archived' && row?.status === 'resolved');
    if (!row || !visibleRow(terminal ? { ...row, status: 'active', validUntil: null } : row, projectId)) {
      unavailableIds.push(id);
      continue;
    }
    const current = rowToObs(row);
    if (input.expectedRevision !== undefined && input.expectedRevision !== current.revisionCount) {
      return fail('revision_conflict');
    }
    if (current.status === status) {
      pending.push({ observation: current, changed: false });
      continue;
    }
    pending.push({ changed: true, observation: {
      ...current, status, updatedAt: now, validFrom: current.validFrom ?? current.createdAt,
      validUntil: current.validUntil ?? now,
      ...(current.progress && status === 'resolved' ? { progress: { ...current.progress, status: 'completed' } } : {}),
    } });
  }
  return { pending, unavailableIds };
}

function persist(db: DatabaseSync, { observation, changed }: Pending, generation: number): Change {
  const { id, projectId, createdAt } = observation;
  let historyRemoved = 0;
  if (changed) {
    const history = db.prepare('SELECT revision FROM observation_revisions WHERE project_id=? AND observation_id=?');
    const before = history.all(projectId, id);
    writeObservationInTransaction(db, { ...observation, writeGeneration: generation });
    if (before.length) {
      const kept = new Set(history.all(projectId, id).map(row => row.revision));
      historyRemoved = before.filter(row => !kept.has(row.revision)).length;
    }
    enqueueMaintenanceInTransaction(db, {
      projectId, kind: 'observation-project', dedupeKey: 'observation-project:' + id, payload: { observationId: id },
    });
    if (observation.status === 'active' && observation.sourceDetail === 'explicit' && observation.visibility === 'project') {
      enqueueMaintenanceInTransaction(db, {
        projectId, kind: 'claim-derive', dedupeKey: 'claim-derive:' + id, payload: { observationId: id },
      });
    }
  }
  return {
    id, changed, createdAt, updatedAt: observation.updatedAt ?? createdAt,
    status: observation.status ?? 'active', revisionCount: observation.revisionCount ?? 1, historyRemoved,
  };
}

function execute(db: DatabaseSync, { accountId, projectId }: Grant, request: RemoteOperation): RemoteOperationResult {
  if (!db.prepare('SELECT 1 FROM observations WHERE projectId=? LIMIT 1').get(projectId)) return fail('forbidden');
  const key = [accountId, projectId, request.operationId];
  const preview = 'ids' in request && request.dryRun;
  if (!preview && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_operations'").get()) {
    const previous = db.prepare(`SELECT request_hash, result_json FROM remote_operations
      WHERE account_id=? AND project_id=? AND operation_id=?`).get(...key);
    if (previous) {
      if (request.action !== 'lookup' && previous.request_hash !== operationDigest(request)) return fail('operation_conflict');
      const receipt = receiptSchema.parse(JSON.parse(String(previous.result_json)));
      if (receipt.operationId !== request.operationId) return fail('storage_error');
      return { ok: true, projectId, receipt, replayed: true };
    }
  }
  if (request.action === 'lookup') return fail('not_found');

  const now = new Date().toISOString();
  let pending: Pending[];
  if (request.action === 'store' || request.action === 'capture') {
    const planned = planStore(db, projectId, request, now);
    if ('code' in planned) return planned;
    pending = [planned];
  } else {
    const planned = planStatus(db, projectId, request, now);
    if ('code' in planned) return planned;
    pending = planned.pending;
    if (preview) return {
      ok: true, projectId, dryRun: true, unavailableIds: planned.unavailableIds,
      wouldResolve: pending.filter(item => item.changed).map(item => item.observation.id),
    };
    if (planned.unavailableIds.length) return fail('not_found');
  }

  const generation = counter(db, 'storage_generation') + 1;
  const changes = pending.map(item => persist(db, item, generation));
  if (changes.some(change => change.changed)) {
    db.prepare("UPDATE meta SET value=? WHERE key='storage_generation'").run(String(generation));
  }
  const receipt = receiptSchema.parse({
    operationId: request.operationId, action: request.action, committedAt: now, changes,
    retention: {
      currentBody: 'retained', topicHistory: request.action === 'store' || request.action === 'capture' ? 'bounded' : 'cleared-on-transition',
      expiresAt: null, remoteRestore: false, physicalDelete: false,
    },
  });
  db.exec(`CREATE TABLE IF NOT EXISTS remote_operations (
    account_id TEXT NOT NULL, project_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    request_hash TEXT NOT NULL, result_json TEXT NOT NULL,
    PRIMARY KEY (account_id, project_id, operation_id)
  ) STRICT`);
  db.prepare('INSERT INTO remote_operations (account_id, project_id, operation_id, request_hash, result_json) VALUES (?,?,?,?,?)')
    .run(...key, operationDigest(request), JSON.stringify(receipt));
  return { ok: true, projectId, receipt, replayed: false };
}

/** A dedicated, prepared SQLite database. No local singleton, migration, embedding or worker startup. */
export function runRemoteOperation(
  { accessDir, dataDir }: RemoteReadConfig, credential: string, remote: string, input: unknown, attempt?: HttpAttempt,
): RemoteOperationResult {
  const origin = normalizeRemoteOrigin(remote);
  const parsed = operationSchema.safeParse(input);
  if (!origin || !parsed.success) return fail('invalid_request');
  const request = parsed.data;
  if ('ids' in request && new Set(request.ids).size !== request.ids.length) return fail('invalid_request');
  try {
    return withRemoteWriteGrant<RemoteOperationResult>(accessDir, credential, origin, grant => {
      if (!isAbsolute(dataDir) || !acceptsRemoteAliasState(dataDir, grant.projectId, origin)) return fail('forbidden');
      const path = join(dataDir, 'memorix.db');
      if (!lstatSync(path).isFile()) return fail('unavailable');
      const readOnly = request.action === 'lookup' || ('ids' in request && request.dryRun === true);
      const db = new DatabaseSync(path, { readOnly });
      try {
        if (!prepareRollbackStore(db, attempt)) return fail('unavailable');
        return remoteTransaction(db, readOnly, attempt, () => execute(db, grant, request));
      } finally {
        // SQLite rolls back an uncommitted transaction on close, including a failed COMMIT.
        db.close();
      }
    }) ?? fail('forbidden');
  } catch (error) {
    if (error instanceof RetryLock) throw error;
    return fail('storage_error');
  }
}
