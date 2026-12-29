/** Offline recovery into a disposable legacy copy. The cloud database and
 * registry are read-only inputs. Switching writers remains an operator step. */
import type { DatabaseSync } from 'node:sqlite';
import { LongTermMemoryStore } from '../memory/long-term-store.js';
import { claimDigest, claimKey, type ClaimRecord } from './personal-claims.js';
import { insertClaimRecord, readClaimSnapshot, readImportReceipts } from './personal-import.js';
import { personalReceipt } from './personal-contract.js';

interface Destination {
  cloud: DatabaseSync;
  registry: DatabaseSync;
  accountId: string;
  personId: string;
  batchId: string;
}
interface ReturnInput extends Destination {
  local: DatabaseSync;
  source: string;
  legacyOwner: string;
  checkpoint: ReturnType<typeof capturePersonalCheckpoint>;
}

function inspect(input: Destination) {
  const { cloud, registry, accountId, personId, batchId } = input;
  if (!registry.isTransaction || !cloud.isTransaction) throw new Error('Both snapshots must be held.');
  const owner = registry.prepare('SELECT owner_id FROM personal_owners WHERE account_id=? AND person_id=?')
    .get(accountId, personId);
  if (!owner || typeof owner.owner_id !== 'string') throw new Error('Unknown destination.');
  const ownerId = owner.owner_id;
  readImportReceipts(cloud);
  const batch = cloud.prepare("SELECT * FROM remote_personal_batches WHERE batch_id=? AND owner_id=? AND state='committed'")
    .get(batchId, ownerId);
  if (!batch) throw new Error('Unknown personal batch.');
  const links = cloud.prepare(`SELECT s.source_key, s.source_hash, s.target_id, s.target_hash, b.binding
    FROM remote_personal_sources s JOIN remote_personal_source_bindings b ON s.source_key=b.source_key
    WHERE s.batch_id=? AND s.owner_id=? ORDER BY s.source_key`).all(batchId, ownerId);
  if (links.length !== batch.sources) throw new Error('Unverified source binding.');
  const operations = cloud.prepare(`SELECT rowid AS seq, operation_id, request_hash, project_id, result_json
    FROM remote_personal_operations WHERE owner_id=? ORDER BY rowid`).all(ownerId);
  const identity = claimDigest([accountId, personId, ownerId, batchId, batch.digest, links]);
  const enrolled = cloud.prepare('SELECT memory_id FROM remote_personal_records WHERE owner_id=? ORDER BY memory_id')
    .all(ownerId).map(r => String(r.memory_id));
  return { ownerId, links, operations, identity, enrolled };
}

// Reconstruct the pre-cutover event prefix from the number of receipted transitions.
// A live row alone cannot reveal an omitted add or a second, unreceipted edit.
function watermark(identity: string, operations: ReturnType<typeof inspect>['operations'], enrolled: string[],
  records: ClaimRecord[], changes?: Map<string, string[]>) {
  const history = records.map(({ memory: m, evidence, events }) => {
    const suffix = changes?.get(m.id) ?? [];
    if (suffix.length >= events.length || suffix.some((state, i) => events[events.length - suffix.length + i].toState !== state)) {
      throw new Error('Unverified personal transition.');
    }
    return [m.id, m.ownerId, m.originProjectId, m.scope, m.kind, m.portability, m.title, m.content, m.facts, m.tags,
      m.applicability, m.origin, m.createdAt, evidence, events.slice(0, events.length - suffix.length)];
  });
  return { identity, through: Number(operations.at(-1)?.seq ?? 0), count: operations.length, digest: claimDigest([operations, enrolled, history]) };
}

export function capturePersonalCheckpoint(input: Destination) {
  const { ownerId, links, operations, identity, enrolled } = inspect(input);
  const items = readClaimSnapshot(input.cloud, 'target', ownerId);
  const current = new Map(items.map(r => [r.memory.id, claimDigest(r)]));
  if (links.some(l => current.get(String(l.target_id)) !== l.target_hash)) throw new Error('Batch changed before cutover.');
  const baseline = new Set(links.map(l => String(l.target_id)));
  return watermark(identity, operations, enrolled, items.filter(r => baseline.has(r.memory.id)));
}

function buildReturn(input: ReturnInput) {
  const { cloud, registry, local, checkpoint, accountId, personId, source, legacyOwner } = input;
  if (local === cloud || local === registry || !local.isTransaction) throw new Error('Use a separate recovery transaction.');
  const inspected = inspect(input);
  const { ownerId, links, operations, identity } = inspected;
  if (registry.prepare("SELECT 1 FROM personal_grants WHERE account_id=? AND person_id=? AND permission='write'")
    .get(accountId, personId)) throw new Error('Freeze personal writes before recovery.');
  const before = operations.filter(o => Number(o.seq) <= checkpoint.through);
  const delta = operations.slice(before.length);
  const baseline = new Map(links.map(l => [String(l.target_id), String(l.target_hash)]));
  const touched = new Map<string, string[]>(), added = new Set<string>();
  const changed = (id: string, state: string) => touched.set(id, [...(touched.get(id) ?? []), state]);
  for (const row of delta) {
    const receipt = personalReceipt.parse(JSON.parse(String(row.result_json)));
    if (row.operation_id !== receipt.operationId || row.request_hash !== receipt.requestHash) {
      throw new Error('Invalid personal operation.');
    }
    if (receipt.action === 'add' || receipt.action === 'replace') {
      if (added.has(receipt.id) || baseline.has(receipt.id)) throw new Error('Duplicate increment.');
      added.add(receipt.id);
      if (receipt.state === 'qualified') changed(receipt.id, 'candidate');
    }
    changed(receipt.id, receipt.state);
    if (receipt.replaces) changed(receipt.replaces, 'superseded');
  }
  const scope = new Set([...baseline.keys(), ...added]);
  if ([...touched.keys()].some(id => !scope.has(id))) throw new Error('An update belongs to another batch.');
  const enrolled = new Set(inspected.enrolled);
  const records = readClaimSnapshot(cloud, 'target', ownerId).filter(r => scope.has(r.memory.id));
  if (records.length !== scope.size) throw new Error('Missing personal increment.');
  const prefix = watermark(identity, before, inspected.enrolled.filter(id => !added.has(id)),
    records.filter(r => baseline.has(r.memory.id)), touched);
  if (claimDigest(prefix) !== claimDigest(checkpoint)) throw new Error('Checkpoint mismatch.');
  for (const row of records) {
    if (added.has(row.memory.id) &&
        claimDigest(row.events.map(e => e.toState)) !== claimDigest(touched.get(row.memory.id))) {
      throw new Error('Incomplete personal increment history.');
    }
  }
  const old = readClaimSnapshot(local, source, legacyOwner);
  const oldByKey = new Map(old.map(r => [claimKey(source, r.memory.id), r]));
  const mapped = new Map<string, ClaimRecord>();
  for (const link of links) {
    if (link.binding !== claimDigest([source, legacyOwner])) continue;
    const original = oldByKey.get(String(link.source_key));
    if (!original || claimDigest(original) !== link.source_hash || mapped.has(String(link.target_id))) {
      throw new Error('The legacy copy diverged. Reconcile it before resuming writes.');
    }
    oldByKey.delete(String(link.source_key));
    mapped.set(String(link.target_id), original);
  }
  if (!mapped.size) throw new Error('The legacy owner is not part of this batch.');
  // A disconnected device can create new IDs before the very first preview.
  // Unreviewed personal rows must be reconciled before enabling that copy.
  if ([...oldByKey.values()].some(row => row.memory.scope === 'user')) {
    throw new Error('The legacy copy diverged. Review unclaimed personal records before resuming writes.');
  }
  const localId = (id: string) => mapped.get(id)?.memory.id ?? id;
  const changes = [];
  const collision = local.prepare('SELECT 1 FROM long_term_memories WHERE id=?');
  for (const row of records) {
    const m = row.memory, original = mapped.get(m.id);
    const [e] = row.evidence;
    if (!enrolled.has(m.id) || m.scope !== 'user' || m.origin !== 'manual' || row.evidence.length !== 1 ||
        e.kind !== 'user' || e.relation !== 'user-confirmed' || e.referenceId !== ownerId ||
        (m.supersededBy && !scope.has(m.supersededBy)) || row.events.at(-1)?.toState !== m.state) {
      throw new Error('Scope or provenance mismatch.');
    }
    if (baseline.has(m.id) && !touched.has(m.id) && claimDigest(row) !== baseline.get(m.id)) {
      throw new Error('Unaccounted change to an imported record.');
    }
    if (!original && collision.get(m.id)) throw new Error('Recovery identifier collision.');
    const id = localId(m.id), supersededBy = m.supersededBy ? localId(m.supersededBy) : undefined;
    if (original) {
      if (!touched.has(m.id)) continue;
      const events = row.events.slice(0, original.events.length);
      const history = (r: ClaimRecord) => r.events.map(v => [v.kind, v.fromState, v.toState]);
      if (claimDigest(history(original)) !== claimDigest(history({ ...row, events })) ||
          original.memory.content !== m.content || original.memory.title !== m.title ||
          original.memory.portability !== m.portability ||
          (m.portability === 'project-bound' && original.memory.originProjectId !== m.originProjectId) ||
          row.events.length <= original.events.length) throw new Error('Conflicting legacy lifecycle.');
    }
    changes.push({ row, id, supersededBy, original });
  }
  const updated = changes.filter(c => c.original).length;
  const digest = claimDigest([checkpoint, operations, inspected.enrolled, records, source, legacyOwner, old]);
  const result = { digest, operations: delta.length, inserted: changes.length - updated, updated };
  return { result, changes };
}

export function previewPersonalReturn(input: ReturnInput) {
  return buildReturn(input).result;
}

export function restorePersonalCopy(input: ReturnInput, previewDigest: string) {
  const { local, legacyOwner } = input;
  const { result, changes } = buildReturn(input);
  if (result.digest !== previewDigest) throw new Error('The recovery preview has changed.');
  local.exec('SAVEPOINT personal_return');
  try {
    LongTermMemoryStore.withTransaction(local, store => {
      for (const { row, id, supersededBy, original } of changes) {
        if (!original) {
          insertClaimRecord(store, row, legacyOwner, id, supersededBy);
          continue;
        }
        // Portable aliases may come from different projects. Keep the selected
        // copy's provenance and prior dates, then append only the verified delta.
        const next = row.memory;
        store.update({ ...original.memory, state: next.state, updatedAt: next.updatedAt, supersededBy,
          qualifiedAt: original.memory.qualifiedAt ?? next.qualifiedAt,
          approvedAt: original.memory.approvedAt ?? next.approvedAt, archivedAt: next.archivedAt });
        for (const event of row.events.slice(original.events.length)) {
          store.recordEvent({ memoryId: id, kind: event.kind, fromState: event.fromState, toState: event.toState,
            detail: event.detail, createdAt: event.createdAt });
        }
      }
    });
    local.exec('RELEASE personal_return');
    return result;
  } catch (error) {
    if (local.isTransaction) local.exec('ROLLBACK TO personal_return; RELEASE personal_return');
    throw error;
  }
}
