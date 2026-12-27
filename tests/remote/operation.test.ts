import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { runRemoteOperation } from '../../src/remote/write.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('replays operations across devices and protects revisions, batches and revoked grants', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const grant = (device: typeof f.laptop) => grantRemoteDevice(f.config.accessDir, {
      ...device, origins: [f.origin], writeOrigins: [f.origin],
    });
    const first = grant(f.laptop);
    const second = grant(f.desktop);
    const run = (credential: string, request: unknown) => runRemoteOperation(f.config, credential, f.origin, request);
    const row = (id: number) => {
      const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'), { readOnly: true });
      try { return db.prepare('SELECT status, revisionCount FROM observations WHERE id=?').get(id); }
      finally { db.close(); }
    };
    const store = {
      action: 'store', operationId: 'operation-01', title: 'Remote decision', narrative: 'A stored decision',
      entityName: 'catalog', type: 'decision', topicKey: 'remote-decision', facts: [], concepts: [],
    };
    const created = run(first, store) as any;
    expect(created).toMatchObject({ ok: true, projectId: 'library/catalog', replayed: false,
      receipt: { action: 'store', operationId: 'operation-01', changes: [{ status: 'active', changed: true }] } });
    const createdId = created.receipt.changes[0].id;
    expect(Number.isSafeInteger(createdId)).toBe(true);
    const lookup = run(second, { action: 'lookup', operationId: store.operationId });
    expect(lookup).toMatchObject({ ok: true, projectId: 'library/catalog', receipt: created.receipt });
    expect(run(second, store)).toMatchObject({ ok: true, replayed: true, receipt: created.receipt });
    expect(run(second, { ...store, operationId: 'operation-02' })).toMatchObject({
      ok: true, replayed: false, receipt: { operationId: 'operation-02', changes: [{ id: createdId, revisionCount: 1, changed: false }] },
    });
    expect(run(second, { ...store, narrative: 'Different content' })).toMatchObject({ ok: false, code: 'operation_conflict' });
    const before = row(f.id);
    expect(run(first, { ...store, operationId: 'operation-03', topicKey: 'branch', expectedRevision: 1 }))
      .toMatchObject({ ok: false, code: 'revision_conflict' });
    expect(row(f.id)).toEqual(before);
    expect(run(first, { action: 'resolve', operationId: 'operation-04', ids: [f.id, f.otherId] }))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(row(f.id)).toEqual(before);
    expect(run(first, { action: 'resolve', operationId: 'operation-05', ids: [f.id], dryRun: true }))
      .toMatchObject({ ok: true, dryRun: true, wouldResolve: [f.id], unavailableIds: [] });
    expect(row(f.id)).toEqual(before);
    expect(run(first, { action: 'resolve', operationId: 'operation-06', ids: [f.id] }))
      .toMatchObject({ ok: true, replayed: false, receipt: { action: 'resolve', changes: [{ id: f.id, status: 'resolved' }] } });
    expect(row(f.id)).toMatchObject({ status: 'resolved' });
    expect(run(first, { action: 'archive', operationId: 'operation-07', ids: [f.id] }))
      .toMatchObject({ ok: true, replayed: false, receipt: { action: 'archive', changes: [{ id: f.id, status: 'archived' }] } });
    expect(row(f.id)).toMatchObject({ status: 'archived' });
    expect(run(second, { action: 'resolve', operationId: 'operation-06', ids: [f.id] }))
      .toMatchObject({ ok: true, replayed: true, receipt: { changes: [{ status: 'resolved' }] } });
    expect(row(f.id)).toMatchObject({ status: 'archived' });
    expect(run(second, { action: 'archive', operationId: 'bad-batch', ids: [f.id, f.id] }))
      .toEqual({ ok: false, code: 'invalid_request' });
    expect(run(second, { ...store, projectId: 'archive/catalog' })).toEqual({ ok: false, code: 'invalid_request' });
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    expect(run(first, { action: 'lookup', operationId: store.operationId })).toMatchObject({ ok: false, code: 'forbidden' });
    expect(run(first, store)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(run(second, store)).toMatchObject({ ok: true, replayed: true, receipt: created.receipt });
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
