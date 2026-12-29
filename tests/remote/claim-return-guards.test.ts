import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { LongTermMemoryStore } from '../../src/memory/long-term-store.js';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote/access.js';
import { applyPersonalImport, previewPersonalImport, readClaimSnapshot } from '../../src/remote/personal-import.js';
import { capturePersonalCheckpoint, previewPersonalReturn, restorePersonalCopy } from '../../src/remote/personal-return.js';
import { runRemotePersonal } from '../../src/remote/personal.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

const identity = { accountId: 'alice', personId: 'person-one', batchId: 'batch-west' };
const legacyOwner = 'legacy-west';
const memoryId = '00000000-0000-4000-8000-000000000001';
const at = '2026-01-01T00:00:00.000Z';
type Fixture = Awaited<ReturnType<typeof makeRemoteMcpFixture>>;

function connections<T>(cloud: Fixture, local: Fixture, writeLocal: boolean,
  run: (db: { cloud: DatabaseSync; registry: DatabaseSync; local: DatabaseSync }) => T): T {
  const c = new DatabaseSync(join(cloud.config.dataDir, 'memorix.db'), { readOnly: true });
  const r = new DatabaseSync(join(cloud.config.accessDir, 'remote-access.sqlite'), { readOnly: true });
  const l = new DatabaseSync(join(local.config.dataDir, 'memorix.db'), { readOnly: !writeLocal });
  try {
    c.exec('BEGIN'); r.exec('BEGIN'); l.exec(writeLocal ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const result = run({ cloud: c, registry: r, local: l });
    l.exec('COMMIT'); r.exec('COMMIT'); c.exec('COMMIT');
    return result;
  } finally {
    for (const db of [l, r, c]) { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  }
}

function snapshot(db: DatabaseSync) {
  return ['long_term_memories', 'long_term_memory_evidence', 'long_term_memory_events']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
}

async function setup(run: (cloud: Fixture, local: Fixture, checkpoint: ReturnType<typeof capturePersonalCheckpoint>, credential: string) => void) {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  let cloud: Fixture | undefined;
  let local: Fixture | undefined;
  try {
    cloud = await makeRemoteMcpFixture();
    local = await makeRemoteMcpFixture();
    const credential = grantRemoteDevice(cloud.config.accessDir, { ...cloud.laptop, origins: [cloud.origin], personal: { personId: identity.personId, access: 'write' } });
    const old = new DatabaseSync(join(local.config.dataDir, 'memorix.db'));
    try {
      old.exec('BEGIN IMMEDIATE');
      LongTermMemoryStore.withTransaction(old, store => {
        store.insert({ id: memoryId, originProjectId: 'library/catalog', ownerId: legacyOwner,
          scope: 'user', kind: 'semantic', state: 'qualified', portability: 'portable', title: 'Synthetic preference',
          content: 'Use concise answers.', facts: [], tags: [], origin: 'manual', createdAt: at, updatedAt: at,
          qualifiedAt: at, accessCount: 0 });
        store.insertEvidence({ memoryId, kind: 'user', referenceId: legacyOwner, relation: 'user-confirmed', createdAt: at });
        store.recordEvent({ memoryId, kind: 'created', toState: 'candidate', createdAt: at });
        store.recordEvent({ memoryId, kind: 'qualified', fromState: 'candidate', toState: 'qualified', createdAt: at });
      });
      old.exec('COMMIT');
    } finally { if (old.isTransaction) old.exec('ROLLBACK'); old.close(); }
    const records = connections(cloud, local, false, db => readClaimSnapshot(db.local, 'west'));
    const target = new DatabaseSync(join(cloud.config.dataDir, 'memorix.db'));
    const registry = new DatabaseSync(join(cloud.config.accessDir, 'remote-access.sqlite'), { readOnly: true });
    try {
      registry.exec('BEGIN'); target.exec('BEGIN IMMEDIATE');
      const input = { target, registry, records, review: { owners: [{ source: 'west', legacyOwner, ...identity, confirmed: true }] } };
      const plan = previewPersonalImport(input);
      applyPersonalImport(input, { ...identity, previewDigest: plan.digest });
      target.exec('COMMIT'); registry.exec('COMMIT');
    } finally {
      for (const db of [target, registry]) { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
    }
    const checkpoint = connections(cloud, local, false, db => capturePersonalCheckpoint({ ...db, ...identity }));
    run(cloud, local, checkpoint, credential);
  } finally {
    local?.cleanup(); cloud?.cleanup(); vi.unstubAllEnvs();
  }
}

it('refuses return while a personal write grant is still active', async () => {
  await setup((cloud, local, checkpoint) => connections(cloud, local, true, db => {
    const input = { ...db, ...identity, source: 'west', legacyOwner, checkpoint };
    const before = snapshot(db.local);
    expect(() => previewPersonalReturn(input)).toThrow();
    expect(() => restorePersonalCopy(input, 'stale-preview')).toThrow();
    expect(snapshot(db.local)).toEqual(before);
  }));
});

it('refuses to overwrite a changed legacy record', async () => {
  await setup((cloud, local, checkpoint) => {
    expect(revokeRemoteDevice(cloud.config.accessDir, cloud.laptop)).toBe(true);
    const inputFor = (db: { cloud: DatabaseSync; registry: DatabaseSync; local: DatabaseSync }) =>
      ({ ...db, ...identity, source: 'west', legacyOwner, checkpoint });
    const preview = connections(cloud, local, false, db => previewPersonalReturn(inputFor(db)));
    connections(cloud, local, true, db => {
      db.local.prepare('UPDATE long_term_memories SET content=? WHERE id=?').run('Local independent edit', memoryId);
    });
    connections(cloud, local, true, db => {
      const before = snapshot(db.local);
      expect(() => restorePersonalCopy(inputFor(db), preview.digest)).toThrow();
      expect(snapshot(db.local)).toEqual(before);
    });
  });
});

it.each(['same-owner', 'other-owner', 'unrelated-project'])(
  'checks new local records already present before the return preview: %s', async change => {
    await setup((cloud, local, checkpoint) => {
      expect(revokeRemoteDevice(cloud.config.accessDir, cloud.laptop)).toBe(true);
      connections(cloud, local, true, db => {
        const input = { ...db, ...identity, source: 'west', legacyOwner, checkpoint };
        const copy = readClaimSnapshot(db.local, 'west', legacyOwner)[0];
        const id = '00000000-0000-4000-8000-000000000002';
        const ownerId = change === 'other-owner' ? 'different-local-owner' : legacyOwner;
        const isProject = change === 'unrelated-project';
        LongTermMemoryStore.withTransaction(db.local, store => {
          store.insert({ ...copy.memory, id, ownerId, ...(isProject
            ? { scope: 'project' as const, portability: 'project-bound' as const } : {}) });
          store.insertEvidence({ memoryId: id, kind: isProject ? 'manual' : 'user', referenceId: ownerId,
            relation: isProject ? 'supports' : 'user-confirmed', createdAt: at });
          store.recordEvent({ memoryId: id, kind: 'created', toState: 'candidate', createdAt: at });
          store.recordEvent({ memoryId: id, kind: 'qualified', fromState: 'candidate', toState: 'qualified', createdAt: at });
        });
        const before = snapshot(db.local);
        if (change === 'same-owner') {
          expect(() => previewPersonalReturn(input)).toThrow(/legacy copy diverged/);
          expect(() => restorePersonalCopy(input, 'unused')).toThrow(/legacy copy diverged/);
        } else {
          const preview = previewPersonalReturn(input);
          expect(restorePersonalCopy(input, preview.digest)).toMatchObject({ updated: 0, inserted: 0 });
        }
        expect(snapshot(db.local)).toEqual(before);
      });
    });
  });

it('rejects stale approval and a checkpoint for the wrong batch without writing', async () => {
  await setup((cloud, local, checkpoint) => {
    expect(revokeRemoteDevice(cloud.config.accessDir, cloud.laptop)).toBe(true);
    connections(cloud, local, true, db => {
      const input = { ...db, ...identity, source: 'west', legacyOwner, checkpoint };
      const preview = previewPersonalReturn(input);
      const before = snapshot(db.local);
      expect(() => restorePersonalCopy(input, `${preview.digest}-stale`)).toThrow();
      expect(snapshot(db.local)).toEqual(before);
      expect(() => restorePersonalCopy({ ...input, batchId: 'other-batch' }, preview.digest)).toThrow();
      expect(snapshot(db.local)).toEqual(before);
    });
  });
});

it.each(['missing-receipt', 'modified-tags', 'extra-transition'])('blocks an inconsistent cloud increment: %s', async fault => {
  await setup((cloud, local, checkpoint, credential) => {
    const config = { ...cloud.config, allowPersonal: true, allowWrites: true };
    const send = (request: unknown) => runRemotePersonal(config, credential, cloud.origin, request);
    const listed = send({ action: 'list' });
    if (!listed.ok || listed.action !== 'list') throw new Error('Expected a visible legacy record.');
    const id = listed.memories[0].memory.id;
    const change = fault === 'missing-receipt'
      ? { action: 'add', scope: 'user', kind: 'semantic', portability: 'portable', title: 'Independent entry',
          content: 'Use short examples.' }
      : { action: 'approve', id, reason: 'Confirmed by synthetic owner.' };
    expect(send({ ...change, operationId: 'cloud-change-001' })).toMatchObject({ ok: true });
    if (fault === 'extra-transition') {
      expect(send({ action: 'archive', id, reason: 'Retired.', operationId: 'cloud-change-002' })).toMatchObject({ ok: true });
    }
    expect(revokeRemoteDevice(config.accessDir, cloud.laptop)).toBe(true);
    const db = new DatabaseSync(join(config.dataDir, 'memorix.db'));
    try {
      const edited = fault === 'modified-tags'
        ? db.prepare('UPDATE long_term_memories SET tagsJson=? WHERE id=?').run('["changed"]', id)
        : db.prepare('DELETE FROM remote_personal_operations WHERE operation_id=?')
          .run(fault === 'extra-transition' ? 'cloud-change-002' : 'cloud-change-001');
      expect(edited.changes).toBe(1);
    } finally { db.close(); }
    connections(cloud, local, true, conns => {
      const input = { ...conns, ...identity, source: 'west', legacyOwner, checkpoint };
      const before = snapshot(conns.local);
      expect(() => previewPersonalReturn(input)).toThrow();
      expect(snapshot(conns.local)).toEqual(before);
    });
  });
});
