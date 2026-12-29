import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { countTextTokens } from '../compact/token-budget.js';
import { needsConfirmation } from '../memory/formation/evidence.js';
import {
  archiveLongTermInStore, canReadLongTermMemory, createAuthorizedLongTermMatcher, isEligibleLongTermMemory,
  prepareLongTermCandidate, prepareLongTermSupersession, prepareLongTermTransition,
} from '../memory/long-term.js';
import { LongTermMemoryStore, decodeLongTermMemoryRow } from '../memory/long-term-store.js';
import type { LongTermMemory } from '../memory/long-term-types.js';
import { containsCredential } from '../memory/secret-filter.js';
import { withRemotePersonalGrant, type RemotePersonalGrant } from './access.js';
import { acceptsRemoteAliasState } from './aliases.js';
import { DatabaseSync } from './database.js';
import { prepareRollbackStore, remoteTransaction, RetryLock, type HttpAttempt } from './lock-wait.js';
import { normalizeRemoteOrigin } from './origin.js';
import {
  personalDigest, personalReceipt, personalRequest, personalResult, type PersonalMutation,
  type PersonalRequest, type PersonalResult,
} from './personal-contract.js';
import { personalContextInput, personalContextResult, personalReference, type PersonalContextResult } from './personal-context-contract.js';
import type { RemoteReadConfig } from './reader.js';

export interface PersonalConfig extends RemoteReadConfig {
  allowPersonal?: boolean;
  allowPersonalContext?: boolean;
  allowWrites?: boolean;
}

type Failure = Extract<PersonalResult, { ok: false }>;
const fail = (code: Failure['code']): Failure => ({ ok: false, code });
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function isMutation(request: PersonalRequest): request is PersonalMutation {
  return 'operationId' in request && request.action !== 'operation';
}

// A local owner string is never a grant. Only explicitly enrolled records may
// cross this boundary. Keep enrollment independent of receipt retention.
const visible = `
  FROM long_term_memories m JOIN remote_personal_records r
    ON r.memory_id=m.id AND r.owner_id=m.ownerId
  WHERE r.owner_id=? AND m.scope='user' AND m.origin='manual'
    AND (m.portability='portable' OR (m.portability='project-bound' AND m.originProjectId=?))
    AND (SELECT COUNT(*) FROM long_term_memory_evidence e WHERE e.memoryId=m.id)=1
    AND EXISTS (SELECT 1 FROM long_term_memory_evidence e
      WHERE e.memoryId=m.id AND e.kind='user' AND e.relation='user-confirmed' AND e.referenceId=m.ownerId)`;

export function preparePersonalLedger(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_personal_records (
      memory_id TEXT PRIMARY KEY REFERENCES long_term_memories(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS remote_personal_owner ON remote_personal_records(owner_id, memory_id);
    CREATE TABLE IF NOT EXISTS remote_personal_operations (
      owner_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      device_id TEXT NOT NULL, project_id TEXT NOT NULL, result_json TEXT NOT NULL,
      PRIMARY KEY (owner_id, operation_id)
    ) STRICT;
  `);
}

function view(memory: LongTermMemory, store: LongTermMemoryStore) {
  const { id, scope, kind, portability, title, content, facts, tags, applicability,
    origin, state, createdAt, updatedAt, supersededBy } = memory;
  if (scope !== 'user' || origin !== 'manual') throw new Error('Unexpected personal scope');
  const evidence = store.listEvidence(id).map(ref => {
    if (ref.kind !== 'user' || ref.relation !== 'user-confirmed' || ref.referenceId !== memory.ownerId) {
      throw new Error('Invalid personal source');
    }
    return { kind: ref.kind, relation: ref.relation, createdAt: ref.createdAt };
  });
  return {
    memory: { id, scope, kind, portability, title, content, facts, tags, applicability, origin, state, createdAt, updatedAt, supersededBy },
    evidence,
  };
}

function add(store: LongTermMemoryStore, grant: RemotePersonalGrant, input: Extract<PersonalRequest, { action: 'add' | 'replace' }>) {
  const { scope, kind, portability, title, content, facts, tags, applicability } = input;
  const result = prepareLongTermCandidate({
    originProjectId: grant.projectId, ownerId: grant.ownerId, scope, kind, portability,
    title, content, facts, tags, applicability, origin: 'manual',
    evidence: [{ kind: 'user', relation: 'user-confirmed', referenceId: grant.ownerId }],
  })(store);
  // Same deliberate distinction as the local manual command: a proposal
  // remains a candidate. Never promote it just to make a later brief succeed.
  if (needsConfirmation(result.memory.title, result.memory.content)) return result.memory;
  return prepareLongTermTransition({
    id: result.memory.id, automatic: true, expected: 'candidate', next: 'qualified', event: 'qualified',
    reason: 'auto-qualified: explicit request carries its own source evidence',
  })(store);
}

function execute(db: DatabaseSync, store: LongTermMemoryStore, grant: RemotePersonalGrant, installed: boolean, request: PersonalRequest): PersonalResult {
  const { ownerId, projectId } = grant;
  const scope = [ownerId, projectId];
  const personal = { version: 1, read: true, write: grant.canWrite, context: false, binding: digest(['personal-v1', ownerId]) } as const;
  const ok = { ok: true, projectId, personal } as const;
  if (request.action === 'capabilities') return { ...ok, action: request.action };
  if (!installed) {
    if (!isMutation(request)) return request.action === 'list' ? { ...ok, action: 'list', memories: [] } : fail('not_found');
    preparePersonalLedger(db);
  }
  function find(id: string) {
    if (!db.prepare('SELECT m.id ' + visible + ' AND m.id=?').get(...scope, id)) return;
    const item = store.get(id);
    if (item && canReadLongTermMemory(item, { ownerId, projectId })) return item;
  }

  if (request.action === 'list') {
    // Apply the personal and project gates before the page limit.
    const allowed = request.all ? '' : " AND m.state NOT IN ('archived','superseded')";
    const rows = db.prepare('SELECT m.id ' + visible + allowed + ' ORDER BY m.updatedAt DESC, m.id LIMIT ?')
      .all(...scope, request.limit);
    return personalResult.parse({ ...ok, action: 'list', memories: rows.map(row => view(store.get(String(row.id))!, store)) });
  }
  if (request.action === 'show') {
    const item = find(request.id);
    if (!item || (request.activeOnly && !isEligibleLongTermMemory(item))) return fail('not_found');
    const events = store.listEvents(item.id).map(({ kind, fromState, toState, detail, createdAt }) =>
      ({ kind, fromState, toState, detail, createdAt }));
    return personalResult.parse({ ...ok, action: 'show', ...view(item, store), events });
  }

  const { action, operationId } = request;
  const prior = db.prepare('SELECT request_hash, result_json FROM remote_personal_operations WHERE owner_id=? AND operation_id=?')
    .get(ownerId, operationId);
  if (prior) {
    const receipt = personalReceipt.parse({ requestHash: prior.request_hash, ...JSON.parse(String(prior.result_json)) });
    const item = find(receipt.id);
    if (!item) return fail('not_found');
    if (receipt.operationId !== operationId || receipt.requestHash !== prior.request_hash) return fail('storage_error');
    if (action === 'operation') return { ...ok, action, receipt, replayed: true };
    if (prior.request_hash !== personalDigest(request) || receipt.action !== action) return fail('conflict');
    return personalResult.parse({ ...ok, action, ...view(item, store), receipt, replayed: true });
  }
  if (action === 'operation') return fail('not_found');

  let memory: LongTermMemory;
  if (request.action === 'add' || request.action === 'replace') {
    if (request.action === 'replace') {
      const current = find(request.id);
      if (!current) return fail('not_found');
      if (!isEligibleLongTermMemory(current) || request.portability !== current.portability ||
          needsConfirmation(request.title, request.content)) return fail('invalid_transition');
    }
    memory = add(store, grant, request);
    db.prepare('INSERT INTO remote_personal_records (memory_id,owner_id) VALUES (?,?)').run(memory.id, ownerId);
    // A failure here or in the receipt insert rolls back both versions and all
    // evidence. A reader never observes two active versions of this change.
    if (request.action === 'replace') {
      prepareLongTermSupersession({ id: request.id, supersededBy: memory.id, reason: request.reason })(store);
    }
  } else {
    const current = find(request.id);
    if (!current) return fail('not_found');
    if (current.state === 'archived' || current.state === 'superseded') return fail('invalid_transition');
    const { id, reason } = request;
    if (request.action === 'archive') {
      memory = archiveLongTermInStore(store, id, reason);
    } else if (request.action === 'supersede') {
      const replacement = find(request.supersededBy);
      if (!replacement) return fail('not_found');
      if (replacement.id === id || !isEligibleLongTermMemory(replacement) ||
          replacement.portability !== current.portability) return fail('invalid_transition');
      memory = prepareLongTermSupersession({ id, supersededBy: replacement.id, reason })(store);
    } else {
      const expected = action === 'qualify' ? 'candidate' : 'qualified';
      const next = action === 'qualify' ? 'qualified' : 'approved';
      if (current.state !== expected) return fail('invalid_transition');
      memory = prepareLongTermTransition({ id, reason, expected, next, event: next })(store);
    }
  }
  const receipt = personalReceipt.parse({
    operationId, action, id: memory.id, state: memory.state, committedAt: memory.updatedAt,
    ...(request.action === 'replace' ? { replaces: request.id } : {}),
    requestHash: personalDigest(request), ...(request.agent ? { agent: request.agent } : {}),
  });
  db.prepare(`INSERT INTO remote_personal_operations
    (owner_id,operation_id,request_hash,device_id,project_id,result_json) VALUES (?,?,?,?,?,?)`)
    .run(ownerId, operationId, receipt.requestHash, grant.deviceId, projectId, JSON.stringify(receipt));
  return personalResult.parse({ ...ok, action, ...view(memory, store), receipt, replayed: false });
}

export function runRemotePersonal(config: PersonalConfig, credential: string, remote: string, input: unknown, attempt?: HttpAttempt): PersonalResult {
  if (!config.allowPersonal) return fail('unsupported');
  const origin = normalizeRemoteOrigin(remote);
  const parsed = personalRequest.safeParse(input);
  if (!origin || !parsed.success) return fail('invalid_request');
  const request = parsed.data;
  if (isMutation(request) && Object.values(request).flat().some(x =>
    typeof x === 'string' && (!x.trim() || containsCredential(x)))) return fail('invalid_request');
  return withPersonalStore<PersonalResult>(config, credential, origin, !isMutation(request), attempt,
    (db, store, grant, installed) => execute(db, store, grant, installed, request));
}

function withPersonalStore<T extends PersonalResult | PersonalContextResult>(
  config: PersonalConfig, credential: string, origin: string, readOnly: boolean, attempt: HttpAttempt | undefined,
  apply: (db: DatabaseSync, store: LongTermMemoryStore, grant: RemotePersonalGrant, installed: boolean) => T,
): T | Failure {
  try {
    return withRemotePersonalGrant<T | Failure>(config.accessDir, credential, origin, grant => {
      if (!isAbsolute(config.dataDir) || !acceptsRemoteAliasState(config.dataDir, grant.projectId, origin)) return fail('forbidden');
      const write = !!config.allowWrites && grant.canWrite;
      if (!readOnly && !write) return fail('forbidden');
      const path = join(config.dataDir, 'memorix.db');
      if (!lstatSync(path).isFile()) return fail('storage_error');
      const db = new DatabaseSync(path, { readOnly });
      try {
        if (!prepareRollbackStore(db, attempt)) return fail('storage_error');
        return remoteTransaction<T | Failure>(db, readOnly, attempt, () => LongTermMemoryStore.withTransaction(db, store => {
          const { projectId } = grant;
          if (!db.prepare('SELECT 1 FROM observations WHERE projectId=? LIMIT 1').get(projectId)) return fail('forbidden');
          if (db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND
            name IN ('long_term_memories','long_term_memory_evidence','long_term_memory_events')`).get()?.n !== 3) return fail('unsupported');
          const installed = db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type='table'
            AND name IN ('remote_personal_records','remote_personal_operations')`).get()?.n;
          // A partial restore must never turn a retry into a second write.
          if (installed !== 0 && installed !== 2) return fail('storage_error');
          return apply(db, store, { ...grant, canWrite: write }, installed === 2);
        }));
      } finally {
        db.close();
      }
    }) ?? fail('forbidden');
  } catch (error) {
    if (error instanceof RetryLock) throw error;
    return fail('storage_error');
  }
}

/** A synchronous snapshot keeps the account, grant, source and lifecycle checks
 * live through scoring. Keep only the best three entries, regardless of page age. */
export function runRemotePersonalContext(
  config: PersonalConfig, credential: string, remote: string, input: unknown, attempt?: HttpAttempt,
): PersonalContextResult {
  if (!config.allowPersonal || !config.allowPersonalContext) return fail('unsupported');
  const origin = normalizeRemoteOrigin(remote);
  const parsed = personalContextInput.safeParse(input);
  if (!origin || !parsed.success || containsCredential(parsed.data.task)) return fail('invalid_request');
  const task = parsed.data.task.trim();
  return withPersonalStore<PersonalContextResult>(config, credential, origin, true, attempt, (db, _store, grant, installed) => {
    const { projectId, ownerId } = grant;
    const best: { memory: LongTermMemory; score: number; reason: string }[] = [];
    let eligible = 0, lexical = 0;
    if (task && installed) {
      const match = createAuthorizedLongTermMatcher(task);
      const rows = db.prepare('SELECT m.* ' + visible + " AND m.state IN ('qualified','approved')");
      for (const row of rows.iterate(ownerId, projectId)) {
        const memory = decodeLongTermMemoryRow(row);
        if (!canReadLongTermMemory(memory, { ownerId, projectId })) continue;
        eligible++;
        const hit = match(memory);
        if (!hit) continue;
        lexical++;
        best.push({ memory, ...hit });
        best.sort((a, b) => b.score - a.score || b.memory.updatedAt.localeCompare(a.memory.updatedAt)
          || a.memory.id.localeCompare(b.memory.id));
        if (best.length > 3) best.pop();
      }
    }
    const items = best.map(({ memory, reason }) => {
      const { id, kind, scope, state, title, portability } = memory;
      const complete = [title, memory.applicability, memory.content].filter(Boolean).join(': ');
      // Omit the entire instruction if its conditions would be truncated.
      const preview = complete.length <= 1600 && countTextTokens(complete) <= 96
        ? { title, summary: complete }
        : { title: 'Read ref', summary: personalReference, referenceOnly: true };
      return { id, kind, scope, portability, state, ...preview, reason: reason.slice(0, 512) };
    });
    return personalContextResult.parse({
      ok: true, projectId, task,
      personal: { version: 1, read: true, write: grant.canWrite, context: true, binding: digest(['personal-v1', ownerId]) },
      selection: { items, diagnostics: {
        status: !task ? 'idle' : eligible ? 'lexical' : 'empty',
        eligible, lexical, selected: items.length, belowThreshold: 0,
        truncated: lexical - items.length, suppressed: eligible - lexical,
      } },
    });
  });
}
