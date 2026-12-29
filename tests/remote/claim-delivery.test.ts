import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice } from '../../src/remote/access.js';
import { claimDigest, type ClaimRecord, type ClaimReview } from '../../src/remote/personal-claims.js';
import { applyPersonalImport, previewPersonalImport } from '../../src/remote/personal-import.js';
import { runRemotePersonal } from '../../src/remote/personal.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

const at = '2026-01-01T00:00:00.000Z';

function synthetic(source: string, legacyOwner: string, title: string): ClaimRecord {
  const id = randomUUID();
  return {
    source,
    memory: {
      id, originProjectId: 'library/catalog', ownerId: legacyOwner, scope: 'user',
      kind: 'semantic', state: 'qualified', portability: 'portable', title,
      content: `Synthetic preference: ${title}`, facts: [], tags: [], origin: 'manual',
      createdAt: at, updatedAt: at, qualifiedAt: at, accessCount: 0,
    },
    evidence: [{ id: randomUUID(), memoryId: id, kind: 'user', referenceId: legacyOwner,
      relation: 'user-confirmed', createdAt: at }],
    events: [
      { id: randomUUID(), memoryId: id, kind: 'created', toState: 'candidate', createdAt: at },
      { id: randomUUID(), memoryId: id, kind: 'qualified', fromState: 'candidate', toState: 'qualified', createdAt: at },
    ],
  };
}

it('imports reviewed sources into authorized personal reads with lifecycle and project boundaries', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const credential = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin, f.otherOrigin], personal: { personId: 'person-one', access: 'write' },
    });
    const duplicateA = synthetic('device-a', 'owner-a', 'Portable shared preference');
    const duplicateB = synthetic('device-b', 'owner-b', 'Portable shared preference');
    const old = synthetic('device-a', 'owner-a', 'Old preference');
    const replacement = synthetic('device-a', 'owner-a', 'Replacement preference');
    old.memory.state = 'superseded';
    old.memory.supersededBy = replacement.memory.id;
    old.events.push({ id: randomUUID(), memoryId: old.memory.id, kind: 'superseded',
      fromState: 'qualified', toState: 'superseded', createdAt: at });
    const archived = synthetic('device-a', 'owner-a', 'Withdrawn preference');
    archived.memory.state = 'archived';
    archived.memory.archivedAt = at;
    archived.events.push({ id: randomUUID(), memoryId: archived.memory.id, kind: 'archived',
      fromState: 'qualified', toState: 'archived', createdAt: at });
    const bound = synthetic('device-a', 'owner-a', 'Project preference');
    bound.memory.portability = 'project-bound';
    const records = [duplicateA, duplicateB, old, replacement, archived, bound];
    const review: ClaimReview = {
      owners: [
        { source: 'device-a', legacyOwner: 'owner-a', accountId: 'alice', personId: 'person-one', confirmed: true },
        { source: 'device-b', legacyOwner: 'owner-b', accountId: 'alice', personId: 'person-one', confirmed: true },
      ],
      duplicates: [[claimDigest(duplicateA), claimDigest(duplicateB)]],
    };
    const target = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
    const registry = new DatabaseSync(join(f.config.accessDir, 'remote-access.sqlite'), { readOnly: true });
    try {
      registry.exec('BEGIN');
      target.exec('BEGIN IMMEDIATE');
      const input = { target, registry, records, review };
      const plan = previewPersonalImport(input);
      expect(plan.counts).toMatchObject({ new: 5, duplicate: 1, conflict: 0, unclaimed: 0 });
      const result = applyPersonalImport(input, {
        accountId: 'alice', personId: 'person-one', batchId: 'synthetic-batch-01', previewDigest: plan.digest,
      });
      expect(result).toMatchObject({ batchId: 'synthetic-batch-01', created: 5, sources: 6, replayed: false });
      target.exec('COMMIT');
      registry.exec('COMMIT');
    } finally {
      if (target.isTransaction) target.exec('ROLLBACK');
      if (registry.isTransaction) registry.exec('ROLLBACK');
      target.close();
      registry.close();
    }

    const config = { ...f.config, allowPersonal: true, allowWrites: true };
    const run = (origin: string, request: unknown) => runRemotePersonal(config, credential, origin, request) as any;
    const local = run(f.origin, { action: 'list', all: true });
    expect(local.ok).toBe(true);
    expect(local.memories).toHaveLength(5);
    const byTitle = new Map<string, any>(local.memories.map((entry: any) => [entry.memory.title, entry]));
    expect(byTitle.get('Portable shared preference').memory.state).toBe('qualified');
    expect(byTitle.get('Withdrawn preference').memory.state).toBe('archived');
    expect(byTitle.get('Old preference').memory).toMatchObject({ state: 'superseded',
      supersededBy: byTitle.get('Replacement preference').memory.id });
    const oldDetail = run(f.origin, { action: 'show', id: byTitle.get('Old preference').memory.id });
    expect(oldDetail).toMatchObject({ ok: true, events: expect.arrayContaining([
      expect.objectContaining({ kind: 'created' }), expect.objectContaining({ kind: 'qualified' }),
      expect.objectContaining({ kind: 'superseded' }),
    ]) });
    const elsewhere = run(f.otherOrigin, { action: 'list', all: true });
    expect(elsewhere.ok).toBe(true);
    expect(elsewhere.memories.map((entry: any) => entry.memory.title)).toContain('Portable shared preference');
    expect(elsewhere.memories.map((entry: any) => entry.memory.title)).not.toContain('Project preference');
    expect(run(f.otherOrigin, { action: 'show', id: byTitle.get('Project preference').memory.id }))
      .toMatchObject({ ok: false, code: 'not_found' });

    const check = new DatabaseSync(join(f.config.dataDir, 'memorix.db'), { readOnly: true });
    try {
      const actual = check.prepare(`SELECT m.ownerId, e.referenceId, e.kind, e.relation
        FROM long_term_memories m JOIN long_term_memory_evidence e ON e.memoryId=m.id WHERE m.id=?`)
        .get(byTitle.get('Portable shared preference').memory.id);
      expect(actual).toMatchObject({ ownerId: expect.any(String), kind: 'user', relation: 'user-confirmed' });
      expect(actual?.referenceId).toBe(actual?.ownerId);
      expect(actual?.ownerId).not.toBe('owner-a');
      expect(actual?.ownerId).not.toBe('owner-b');
    } finally { check.close(); }
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
