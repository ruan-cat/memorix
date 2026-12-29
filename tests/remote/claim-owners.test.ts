import { describe, expect, it } from 'vitest';
import { planPersonalClaims } from '../../src/remote/personal-claims.js';

type RecordInput = Parameters<typeof planPersonalClaims>[0][number];
type Review = Parameters<typeof planPersonalClaims>[1];
type Subject = Parameters<typeof planPersonalClaims>[2][number];

const timestamp = '2026-01-01T00:00:00.000Z';
const ids = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
];

function record(source = 'source-a', legacyOwner = 'legacy-a', id = ids[0]): RecordInput {
  const suffix = id.slice(-1);
  const relatedId = (digit: string) => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(11)}${suffix}`;
  return {
    source,
    memory: {
      id, originProjectId: 'project-a', ownerId: legacyOwner,
      scope: 'user', kind: 'semantic', state: 'qualified', portability: 'portable',
      title: '同名偏好', content: '相同的合成正文', facts: [], tags: [],
      origin: 'manual', createdAt: timestamp, updatedAt: timestamp,
      qualifiedAt: timestamp, accessCount: 0,
    },
    evidence: [{
      id: relatedId('5'), memoryId: id, kind: 'user', referenceId: legacyOwner,
      relation: 'user-confirmed', createdAt: timestamp,
    }],
    events: [
      { id: relatedId('6'), memoryId: id, kind: 'created', toState: 'candidate', createdAt: timestamp },
      { id: relatedId('7'), memoryId: id, kind: 'qualified', fromState: 'candidate', toState: 'qualified', createdAt: timestamp },
    ],
  };
}

const subjects: Subject[] = [
  { accountId: 'account-a', personId: 'person-a', ownerId: 'cloud-a', projects: ['project-a'] },
  { accountId: 'account-b', personId: 'person-b', ownerId: 'cloud-b', projects: ['project-a'] },
];

function owner(source = 'source-a', legacyOwner = 'legacy-a', accountId = 'account-a', personId = 'person-a') {
  return { source, legacyOwner, accountId, personId, confirmed: true };
}

function decision(records: RecordInput[], review: Review, principals = subjects) {
  return planPersonalClaims(records, review, principals);
}

describe('personal claim ownership boundaries', () => {
  it('quarantines an unclaimed or unconfirmed legacy owner', () => {
    expect(decision([record()], { owners: [] }).counts.unclaimed).toBe(1);
    expect(decision([record()], { owners: [{ ...owner(), confirmed: false }] }).counts.unclaimed).toBe(1);
  });

  it('rejects one source owner mapped to multiple people', () => {
    const result = decision([record()], { owners: [owner(), owner('source-a', 'legacy-a', 'account-b', 'person-b')] });
    expect(result.counts.conflict).toBe(1);
    expect(result.counts.new).toBe(0);
  });

  it('rejects a target without authorization for the origin project', () => {
    const result = decision([record()], { owners: [owner()] }, [{ ...subjects[0], projects: ['project-b'] }]);
    expect(result.counts.conflict).toBe(1);
    expect(result.counts.new).toBe(0);
  });

  it('rejects an ambiguous confirmed target', () => {
    const result = decision([record()], { owners: [owner()] }, [subjects[0], { ...subjects[0], ownerId: 'cloud-other' }]);
    expect(result.counts.conflict).toBe(1);
    expect(result.counts.new).toBe(0);
  });

  it('keeps identical text belonging to separate accounts separate', () => {
    const result = decision(
      [record(), record('source-b', 'legacy-b', ids[1])],
      { owners: [owner(), owner('source-b', 'legacy-b', 'account-b', 'person-b')] },
    );
    expect(result.counts.new).toBe(2);
    expect(result.counts.duplicate).toBe(0);
    expect(result.rows.map(row => row.ownerId).sort()).toEqual(['cloud-a', 'cloud-b']);
  });

  it('excludes non-user scope and evidence not confirmed by the local owner', () => {
    const project = record();
    project.memory.scope = 'project';
    const wrongOwner = record('source-b', 'legacy-b', ids[1]);
    wrongOwner.evidence[0].referenceId = 'someone-else';
    const manual = record('source-c', 'legacy-c', ids[2]);
    manual.evidence[0].kind = 'manual';
    const result = decision([project, wrongOwner, manual], { owners: [] });
    expect(result.counts.excluded).toBe(3);
    expect(result.counts.new).toBe(0);
  });

  it('does not allow two different principals to share a cloud owner', () => {
    const collision = [subjects[0], { ...subjects[1], ownerId: subjects[0].ownerId }];
    expect(decision([record()], { owners: [owner()] }, collision).counts.conflict).toBe(1);
  });

  it('checks the complete replacement path including cycles and scope changes', () => {
    const old = record();
    const latest = record('source-a', 'legacy-a', ids[1]);
    latest.memory.content = 'Updated preference';
    const link = (from: RecordInput, to: RecordInput) => {
      from.memory.state = 'superseded';
      from.memory.supersededBy = to.memory.id;
      from.events.push({ id: ids[3], memoryId: from.memory.id, kind: 'superseded',
        fromState: 'qualified', toState: 'superseded', createdAt: timestamp });
    };
    link(old, latest);
    const run = () => decision([old, latest], { owners: [owner()] });
    expect(run().counts.new).toBe(2);
    latest.memory.portability = 'project-bound';
    expect(run().counts.conflict).toBe(1);
    latest.memory.portability = 'portable';
    link(latest, old);
    expect(run().counts.conflict).toBe(2);
  });

  it('quarantines a superseded record whose replacement is absent', () => {
    const item = record();
    item.memory.state = 'superseded';
    item.memory.supersededBy = ids[1];
    item.events.push({ id: ids[3], memoryId: item.memory.id, kind: 'superseded', fromState: 'qualified', toState: 'superseded', createdAt: timestamp });
    const result = decision([item], { owners: [owner()] });
    expect(result.counts.conflict).toBe(1);
    expect(result.counts.new).toBe(0);
  });
});
