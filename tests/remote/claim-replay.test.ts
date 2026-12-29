import { describe, expect, it } from 'vitest';
import { claimKey, planPersonalClaims, type ClaimRecord, type ClaimReview, type ClaimSubject } from '../../src/remote/personal-claims.js';

const at = '2026-01-01T00:00:00.000Z';
const qualifiedAt = '2026-01-02T00:00:00.000Z';
const ids = [
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
];

function record(index: number): ClaimRecord {
  const id = ids[index];
  const owner = `legacy-${index}`;
  return {
    source: `source-${index}`,
    memory: {
      id, ownerId: owner, originProjectId: 'project-one', scope: 'user', kind: 'semantic',
      state: 'qualified', portability: 'portable', title: 'Output preference',
      content: 'Use concise answers.', facts: ['concise'], tags: ['style'],
      applicability: 'For summaries', origin: 'manual', createdAt: at, updatedAt: qualifiedAt,
      qualifiedAt, accessCount: 0,
    },
    evidence: [{
      id: `10000000-0000-4000-8000-00000000000${index + 1}`, memoryId: id,
      kind: 'user', referenceId: owner, relation: 'user-confirmed', createdAt: at,
    }],
    events: [
      { id: `20000000-0000-4000-8000-00000000000${index + 1}`, memoryId: id, kind: 'created', toState: 'candidate', createdAt: at },
      { id: `30000000-0000-4000-8000-00000000000${index + 1}`, memoryId: id, kind: 'qualified', fromState: 'candidate', toState: 'qualified', createdAt: qualifiedAt },
    ],
  };
}

const subjects: ClaimSubject[] = [{ accountId: 'account-one', personId: 'person-one', ownerId: 'cloud-owner', projects: ['project-one'] }];
const review: ClaimReview = {
  owners: [0, 1].map(index => ({ source: `source-${index}`, legacyOwner: `legacy-${index}`, accountId: 'account-one', personId: 'person-one', confirmed: true })),
};

describe('personal claim confirmation and replay', () => {
  it('requires confirmation for matching sources and chooses the same primary in either order', () => {
    const records = [record(0), record(1)];
    const pending = planPersonalClaims(records, review, subjects);
    expect(pending.rows.map(row => row.decision)).toEqual(['conflict', 'conflict']);
    const approved = { ...review, duplicates: [pending.rows.map(row => row.digest)] };
    const forward = planPersonalClaims(records, approved, subjects);
    const reverse = planPersonalClaims([...records].reverse(), approved, subjects);
    expect(forward.counts.new).toBe(1);
    expect(forward.counts.duplicate).toBe(1);
    expect(reverse.counts.new).toBe(1);
    expect(reverse.counts.duplicate).toBe(1);
    const canonical = (rows: typeof forward.rows) => [...rows].sort((a, b) => a.key.localeCompare(b.key));
    expect(canonical(reverse.rows)).toEqual(canonical(forward.rows));
    expect(reverse.digest).toBe(forward.digest);
  });

  it.each(['applicability', 'lifecycle', 'source fingerprint'] as const)(
    'does not reuse a duplicate confirmation after changing %s', change => {
      const records = [record(0), record(1)];
      const pending = planPersonalClaims(records, review, subjects);
      const approved = { ...review, duplicates: [pending.rows.map(row => row.digest)] };
      const changed = structuredClone(records);
      if (change === 'applicability') changed[1].memory.applicability = 'For code reviews';
      if (change === 'lifecycle') {
        changed[1].memory.state = 'approved';
        changed[1].memory.approvedAt = '2026-01-03T00:00:00.000Z';
        changed[1].memory.updatedAt = changed[1].memory.approvedAt;
        changed[1].events.push({ id: '40000000-0000-4000-8000-000000000002', memoryId: ids[1], kind: 'approved', fromState: 'qualified', toState: 'approved', createdAt: changed[1].memory.approvedAt });
      }
      if (change === 'source fingerprint') changed[1].evidence[0].capturedHash = 'changed-source-fingerprint';
      const result = planPersonalClaims(changed, approved, subjects);
      const key = claimKey(changed[1].source, changed[1].memory.id);
      const source = pending.rows.find(row => row.key === key);
      const updated = result.rows.find(row => row.key === key);
      expect(updated?.digest).toBeDefined();
      expect(updated?.digest).not.toBe(source?.digest);
      expect(result.counts.duplicate).toBe(0);
      expect(result.counts.conflict).toBeGreaterThan(0);
    },
  );

  it('does not let an active device undo a withdrawal on another device', () => {
    const records = [record(0), record(1)];
    const retired = records[1];
    const now = '2026-01-03T00:00:00.000Z';
    Object.assign(retired.memory, { state: 'archived', archivedAt: now, updatedAt: now });
    retired.events.push({ id: '40000000-0000-4000-8000-000000000009', memoryId: retired.memory.id,
      kind: 'archived', fromState: 'qualified', toState: 'archived', createdAt: now });
    const pending = planPersonalClaims(records, review, subjects);
    expect(pending.counts.conflict).toBe(2);
    const confirmed = { ...review, duplicates: [pending.rows.map(row => row.digest)] };
    expect(planPersonalClaims(records, confirmed, subjects).counts.conflict).toBe(2);
  });

  it('keeps an explicit retirement pinned to one content version', () => {
    const row = record(0);
    const retired = { ...review, excluded: [planPersonalClaims([row], review, subjects).rows[0].digest] };
    expect(planPersonalClaims([row], retired, subjects).counts.excluded).toBe(1);
  });

  it('replays the exact recorded version and rejects changed content at the same version', () => {
    const records = [record(0)];
    const initial = planPersonalClaims(records, review, subjects);
    expect(initial.rows[0].decision).toBe('new');
    const row = initial.rows[0];
    const previous = [{ key: row.key, digest: row.digest, ownerId: 'cloud-owner', version: row.version, targetId: '50000000-0000-4000-8000-000000000001' }];
    expect(planPersonalClaims(records, review, subjects, previous).rows[0].decision).toBe('replay');
    const changed = structuredClone(records);
    changed[0].memory.content = 'Use detailed answers.';
    expect(planPersonalClaims(changed, review, subjects, previous).rows[0].decision).toBe('conflict');
  });
});
