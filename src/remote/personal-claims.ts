/** Offline planning only. Caller supplies a reviewed mapping and independently
 * resolved registry subjects. Neither is accepted from a remote client. */
import { createHash } from 'node:crypto';
import type { LongTermMemory, LongTermMemoryEvent, LongTermMemoryEvidence } from '../memory/long-term-types.js';

export interface ClaimRecord {
  source: string;
  memory: LongTermMemory;
  evidence: LongTermMemoryEvidence[];
  events: LongTermMemoryEvent[];
}
export interface ClaimSubject {
  accountId: string;
  personId: string;
  ownerId: string;
  projects: string[];
}
export interface ClaimReview {
  owners: Array<{ source: string; legacyOwner: string; accountId: string; personId: string; confirmed: boolean }>;
  /** Each group is the complete set of reviewed record digests, not a title or a similarity score. */
  duplicates?: string[][];
  /** Explicitly retired sources or operator exclusions, pinned to a version. */
  excluded?: string[];
}
export interface ClaimReceipt {
  key: string;
  digest: string;
  version: string;
  ownerId: string;
  targetId: string;
}
type Decision = 'new' | 'duplicate' | 'replay' | 'unclaimed' | 'conflict' | 'excluded';
export interface ClaimRow {
  key: string;
  digest: string;
  version: string;
  decision: Decision;
  ownerId?: string;
  primary?: string;
}

export function claimDigest(value: unknown): string {
  const json = JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  return createHash('sha256').update(json).digest('hex');
}

export const claimKey = (source: string, id: string) => claimDigest([source, id]);

function hasLineage(record: ClaimRecord): boolean {
  const { memory, events } = record;
  let state: LongTermMemory['state'] | undefined;
  for (const change of events) {
    if (change.memoryId !== memory.id || change.fromState !== state ||
        change.toState !== (change.kind === 'created' ? 'candidate' : change.kind)) return false;
    if (!state && change.kind !== 'created') return false;
    if (state && (change.kind === 'created' || state === 'archived' || state === 'superseded')) return false;
    if (change.kind === 'qualified' && state !== 'candidate') return false;
    if (change.kind === 'approved' && state !== 'qualified') return false;
    state = change.toState;
  }
  return !!state && state === memory.state && (state === 'superseded') === !!memory.supersededBy;
}

function eligibility({ memory: m, evidence }: ClaimRecord): boolean {
  const [e] = evidence;
  return m.scope === 'user' && m.origin === 'manual' && evidence.length === 1 &&
    e.memoryId === m.id && e.kind === 'user' && e.relation === 'user-confirmed' && e.referenceId === m.ownerId;
}

function meaning(m: LongTermMemory) {
  // Compare lifecycle *after* grouping. Otherwise a withdrawn copy could
  // silently return through a device that still considers it active.
  const project = m.portability === 'project-bound' ? m.originProjectId : null;
  return claimDigest([project, m.portability, m.kind, m.title, m.content, m.facts, m.tags, m.applicability]);
}

export function planPersonalClaims(
  records: ClaimRecord[], review: ClaimReview, subjects: ClaimSubject[], previous: ClaimReceipt[] = [],
  enrolled: LongTermMemory[] = [],
) {
  const prior = new Map(previous.map(r => [r.key, r]));
  if (prior.size !== previous.length) throw new Error('Ambiguous import ledger.');
  const retired = new Set(review.excluded);
  const existing = new Map<string, Set<string>>();
  for (const memory of enrolled) {
    const bucket = claimDigest([memory.ownerId, meaning(memory)]);
    const ids = existing.get(bucket) ?? new Set<string>();
    ids.add(memory.id);
    existing.set(bucket, ids);
  }
  const inputs = new Map<string, ClaimRecord>();
  const rows = new Map<string, ClaimRow>();
  const groups = new Map<string, ClaimRow[]>();
  for (const record of records) {
    const { source, memory: m } = record;
    const key = claimKey(source, m.id);
    if (!source.trim() || !m.id || !m.ownerId || !m.updatedAt || inputs.has(key)) throw new Error('Ambiguous source record.');
    inputs.set(key, record);
    const row: ClaimRow = { key, digest: claimDigest(record), version: m.updatedAt, decision: 'conflict' };
    rows.set(key, row);
    const found = prior.get(key);
    if (found && (found.digest !== row.digest || found.version !== row.version)) continue;
    if (retired.has(row.digest) || !eligibility(record)) {
      if (!found) row.decision = 'excluded';
      continue;
    }
    const matches = review.owners.filter(o => o.source === source && o.legacyOwner === m.ownerId && o.confirmed === true);
    if (!matches.length) { row.decision = found ? 'conflict' : 'unclaimed'; continue; }
    const [owner] = matches;
    if (matches.some(o => o.accountId !== owner.accountId || o.personId !== owner.personId)) continue;
    const resolved = subjects.filter(s => s.accountId === owner.accountId && s.personId === owner.personId);
    const [target] = resolved;
    if (resolved.length !== 1 || !target.ownerId || !target.projects.includes(m.originProjectId) ||
        subjects.some(s => s !== target && s.ownerId === target.ownerId) ||
        (found && found.ownerId !== target.ownerId) || !hasLineage(record)) continue;
    row.ownerId = target.ownerId;
    row.decision = found ? 'replay' : 'new';
    const bucket = claimDigest([target.ownerId, meaning(m)]);
    const group = groups.get(bucket) ?? [];
    group.push(row);
    groups.set(bucket, group);
  }

  // Explicit review is required even for exact matches from two devices.
  const approvals = (review.duplicates ?? []).map(set => [...set].sort());
  for (const [bucket, group] of groups) {
    const members = group.map(r => r.digest).sort();
    const approvalsHere = approvals.filter(set => set.some(d => members.includes(d)));
    const saved = group.filter(r => prior.has(r.key));
    const linked = new Set(saved.map(r => prior.get(r.key)!.targetId));
    // A later device may arrive in its own batch. Require the enrolled
    // source in the same review before attaching another reference.
    if ([...(existing.get(bucket) ?? [])].some(id => !linked.has(id))) {
      for (const row of group) row.decision = 'conflict';
      continue;
    }
    if (group.length === 1 && !approvalsHere.length) continue;
    const approved = approvalsHere.length === 1 && claimDigest(approvalsHere[0]) === claimDigest(members);
    const states = new Set(group.map(r => inputs.get(r.key)!.memory.state));
    if (states.size !== 1 || linked.size > 1 || (!approved && saved.length !== group.length) ||
        (group.length > 1 && group.some(r => inputs.get(r.key)!.memory.supersededBy))) {
      for (const row of group) row.decision = 'conflict';
      continue;
    }
    const [primary] = (saved.length ? saved : group).sort((a, b) => a.key.localeCompare(b.key));
    for (const row of group) {
      if (row !== primary && row.decision === 'new') {
        row.decision = 'duplicate';
        row.primary = primary.key;
      }
    }
  }

  // A replacement is an ID edge in the original library, not a title match.
  for (const row of rows.values()) {
    if (!row.ownerId || row.decision === 'conflict') continue;
    const seen = new Set([row.key]);
    let current = inputs.get(row.key)!;
    while (current.memory.supersededBy) {
      const nextKey = claimKey(current.source, current.memory.supersededBy);
      const next = rows.get(nextKey), target = inputs.get(nextKey)?.memory;
      if (!next || !target || seen.has(nextKey) || next.ownerId !== row.ownerId ||
          next.decision === 'conflict' || target.ownerId !== current.memory.ownerId ||
          target.portability !== current.memory.portability ||
          (target.portability === 'project-bound' && target.originProjectId !== current.memory.originProjectId) ||
          target.state === 'candidate') {
        row.decision = 'conflict';
        break;
      }
      seen.add(nextKey);
      current = inputs.get(nextKey)!;
    }
  }
  const ordered = [...rows.values()].sort((a, b) => a.key.localeCompare(b.key));
  const counts: Record<Decision, number> = { new: 0, duplicate: 0, replay: 0, unclaimed: 0, conflict: 0, excluded: 0 };
  for (const row of ordered) counts[row.decision]++;
  return { rows: ordered, counts, digest: claimDigest(ordered) };
}
