import { join, dirname } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { createManualLongTermMemory, qualifyLongTermMemory } from '../../src/memory/long-term.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote/access.js';
import { applyPersonalImport, previewPersonalImport, readClaimSnapshot } from '../../src/remote/personal-import.js';
import { runRemotePersonal } from '../../src/remote/personal.js';
import { capturePersonalCheckpoint, previewPersonalReturn, restorePersonalCopy } from '../../src/remote/personal-return.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('returns a replacement and cloud-only increment to the frozen legacy copy', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_USER_ID', 'legacy-west');
  const f = await makeRemoteMcpFixture();
  try {
    const seedDir = dirname(f.config.dataDir);
    const created = await createManualLongTermMemory({
      dataDir: seedDir, projectId: 'library/catalog', scope: 'user', kind: 'semantic',
      portability: 'portable', title: 'Original preference', content: 'Use brief synthetic answers.',
    });
    await qualifyLongTermMemory({ dataDir: seedDir, id: created.memory.id, reason: 'Confirmed by synthetic user.' });
    closeAllDatabases();

    const originalPath = join(seedDir, 'memorix.db');
    const localPath = join(seedDir, 'return-copy.db');
    const original = new DatabaseSync(originalPath, { readOnly: true });
    let records: ReturnType<typeof readClaimSnapshot>;
    try {
      await backup(original, localPath);
      original.exec('BEGIN');
      records = readClaimSnapshot(original, 'west');
      original.exec('COMMIT');
    } finally {
      if (original.isTransaction) original.exec('ROLLBACK');
      original.close();
    }
    expect(records).toHaveLength(1);
    expect(records[0].memory).toMatchObject({ id: created.memory.id, ownerId: 'legacy-west', state: 'qualified' });

    const credential = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin], personal: { personId: 'person-one', access: 'write' },
    });
    const cloudPath = join(f.config.dataDir, 'memorix.db');
    const registryPath = join(f.config.accessDir, 'remote-access.sqlite');
    const batchId = 'west-return-batch';
    const cloud = new DatabaseSync(cloudPath);
    const registry = new DatabaseSync(registryPath, { readOnly: true });
    let checkpoint: ReturnType<typeof capturePersonalCheckpoint>;
    try {
      registry.exec('BEGIN');
      cloud.exec('BEGIN IMMEDIATE');
      const input = { target: cloud, registry, records, review: { owners: [{
        source: 'west', legacyOwner: 'legacy-west', accountId: 'alice', personId: 'person-one', confirmed: true,
      }] } };
      const preview = previewPersonalImport(input);
      expect(preview.counts).toMatchObject({ new: 1, conflict: 0 });
      expect(applyPersonalImport(input, { accountId: 'alice', personId: 'person-one', batchId,
        previewDigest: preview.digest })).toMatchObject({ created: 1, sources: 1, replayed: false });
      cloud.exec('COMMIT');
      registry.exec('COMMIT');
      registry.exec('BEGIN');
      cloud.exec('BEGIN');
      checkpoint = capturePersonalCheckpoint({ cloud, registry, accountId: 'alice', personId: 'person-one', batchId });
      cloud.exec('COMMIT');
      registry.exec('COMMIT');
    } finally {
      if (cloud.isTransaction) cloud.exec('ROLLBACK');
      if (registry.isTransaction) registry.exec('ROLLBACK');
      cloud.close();
      registry.close();
    }

    const config = { ...f.config, allowPersonal: true, allowWrites: true };
    const run = (request: unknown) => runRemotePersonal(config, credential, f.origin, request);
    const listed = run({ action: 'list', all: true });
    expect(listed).toMatchObject({ ok: true, memories: [{ memory: { id: expect.any(String), title: 'Original preference' } }] });
    if (!listed.ok || listed.action !== 'list') throw new Error('Expected an authorized list.');
    const cloudId = listed.memories[0].memory.id;
    const fields = { scope: 'user', kind: 'semantic', portability: 'portable' };
    expect(run({ action: 'replace', id: cloudId, ...fields, title: 'Updated preference',
      content: 'Use updated synthetic answers.', reason: 'User changed preference.', operationId: 'return-replace-01' }))
      .toMatchObject({ ok: true, memory: { state: 'qualified' } });
    expect(run({ action: 'add', ...fields, title: 'Cloud-only preference',
      content: 'Use synthetic bullet points.', operationId: 'return-add-01' }))
      .toMatchObject({ ok: true, memory: { state: 'qualified' } });
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);

    const frozenCloud = new DatabaseSync(cloudPath, { readOnly: true });
    const frozenRegistry = new DatabaseSync(registryPath, { readOnly: true });
    const local = new DatabaseSync(localPath);
    try {
      frozenCloud.exec('BEGIN');
      frozenRegistry.exec('BEGIN');
      local.exec('BEGIN IMMEDIATE');
      const input = { cloud: frozenCloud, registry: frozenRegistry, local, accountId: 'alice', personId: 'person-one',
        batchId, source: 'west', legacyOwner: 'legacy-west', checkpoint };
      const preview = previewPersonalReturn(input);
      expect(preview).toMatchObject({ operations: 2, inserted: 2, updated: 1 });
      expect(restorePersonalCopy(input, preview.digest)).toMatchObject({ operations: 2, inserted: 2, updated: 1 });
      local.exec('COMMIT');
      frozenCloud.exec('COMMIT');
      frozenRegistry.exec('COMMIT');
      local.exec('BEGIN');
      const returned = readClaimSnapshot(local, 'west');
      const byTitle = new Map(returned.map(item => [item.memory.title, item]));
      const old = byTitle.get('Original preference')!;
      const replacement = byTitle.get('Updated preference')!;
      const added = byTitle.get('Cloud-only preference')!;
      expect(returned).toHaveLength(3);
      expect(old.memory).toMatchObject({ id: created.memory.id, ownerId: 'legacy-west', state: 'superseded',
        supersededBy: replacement.memory.id });
      expect(replacement.memory).toMatchObject({ ownerId: 'legacy-west', state: 'qualified' });
      expect(added.memory).toMatchObject({ ownerId: 'legacy-west', state: 'qualified' });
      for (const item of returned) expect(item.evidence).toEqual([expect.objectContaining({
        kind: 'user', relation: 'user-confirmed', referenceId: 'legacy-west',
      })]);
      expect(old.events).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'superseded' })]));
      local.exec('COMMIT');
    } finally {
      if (local.isTransaction) local.exec('ROLLBACK');
      if (frozenCloud.isTransaction) frozenCloud.exec('ROLLBACK');
      if (frozenRegistry.isTransaction) frozenRegistry.exec('ROLLBACK');
      local.close();
      frozenCloud.close();
      frozenRegistry.close();
    }
  } finally {
    closeAllDatabases();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
