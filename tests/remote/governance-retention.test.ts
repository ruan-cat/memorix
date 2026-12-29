import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice, readRemoteProject, revokeRemoteDevice } from '../../src/remote-reader.js';
import { runRemoteOperation } from '../../src/remote/write.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('retains bounded prior revisions and reports resolve and archive honestly across devices', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const first = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin, f.otherOrigin], writeOrigins: [f.origin, f.otherOrigin],
    });
    const second = grantRemoteDevice(f.config.accessDir, {
      ...f.desktop, origins: [f.origin], writeOrigins: [f.origin],
    });
    const run = (credential: string, origin: string, request: unknown) =>
      runRemoteOperation(f.config, credential, origin, request);
    const read = (credential: string, origin: string, action: string, id: number) =>
      readRemoteProject(f.config, credential, { action, origin, id });
    const state = (projectId: string, id: number) => {
      const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'), { readOnly: true });
      try {
        return {
          current: db.prepare('SELECT id, projectId, status, narrative, revisionCount FROM observations WHERE projectId=? AND id=?').get(projectId, id),
          revisions: db.prepare('SELECT revision, snapshot_json FROM observation_revisions WHERE project_id=? AND observation_id=? ORDER BY revision').all(projectId, id),
        };
      } finally { db.close(); }
    };
    const retention = { currentBody: 'retained', topicHistory: 'bounded', expiresAt: null, remoteRestore: false, physicalDelete: false };
    const ids: number[] = [];
    for (const topic of ['governance-resolve', 'governance-archive']) {
      let id = 0;
      for (let revision = 1; revision <= 53; revision++) {
        const before = id ? state('library/catalog', id).revisions : [];
        const request = {
          action: 'store', operationId: `${topic}-${revision}`, topicKey: topic,
          title: 'Synthetic governance', narrative: `Synthetic ${topic} version ${revision}`,
          entityName: 'catalog', type: 'decision', facts: [], concepts: [], expectedRevision: revision - 1,
        };
        const result = run(revision % 2 ? first : second, f.origin, request);
        expect(result).toMatchObject({ ok: true, replayed: false, receipt: { retention, changes: [{ revisionCount: revision, changed: true }] } });
        assert(result.ok && 'receipt' in result);
        id = result.receipt.changes[0].id;
        const after = state('library/catalog', id);
        expect(after.current).toMatchObject({ id, projectId: 'library/catalog', status: 'active', revisionCount: revision, narrative: request.narrative });
        expect(after.revisions).toHaveLength(Math.min(revision - 1, 50));
        const remaining = new Set(after.revisions.map(row => Number(row.revision)));
        expect(result.receipt.changes[0].historyRemoved).toBe(before.filter(row => !remaining.has(Number(row.revision))).length);
        const revisions = after.revisions.map(row => Number(row.revision));
        expect(revisions).toEqual(Array.from({ length: Math.min(revision - 1, 50) }, (_, i) => Math.max(1, revision - 50) + i));
        const current = read(second, f.origin, 'get', id);
        expect(current).toMatchObject({ ok: true, data: { id, narrative: request.narrative, revision } });
        const history = read(second, f.origin, 'history', id);
        expect(history.ok).toBe(true);
        assert(history.ok && Array.isArray(history.data));
        expect(history.data.map(item => item.revision)).toEqual([...revisions, revision]);
        expect(history.data.map(item => item.narrative)).toEqual(
          [...revisions, revision].map(version => `Synthetic ${topic} version ${version}`),
        );
        expect(history.data.at(-1)).toMatchObject({ revision, narrative: request.narrative });
        expect(run(first, f.origin, { action: 'lookup', operationId: request.operationId }))
          .toMatchObject({ ok: true, replayed: true, receipt: result.receipt });
        expect(state('library/catalog', id)).toEqual(after);
      }
      ids.push(id);
    }

    const sameTopic = {
      action: 'store', operationId: 'other-project-topic', topicKey: 'governance-resolve', expectedRevision: 0,
      title: 'Other project', narrative: 'Other project remains active', entityName: 'catalog', type: 'decision', facts: [], concepts: [],
    };
    const other = run(first, f.otherOrigin, sameTopic);
    expect(other).toMatchObject({ ok: true, projectId: 'archive/catalog', receipt: { changes: [{ revisionCount: 1 }] } });
    assert(other.ok && 'receipt' in other);
    const otherId = other.receipt.changes[0].id;
    expect(otherId).not.toBe(ids[0]);
    expect(read(second, f.origin, 'get', otherId)).toMatchObject({ ok: true, data: null });
    expect(read(second, f.origin, 'history', otherId)).toMatchObject({ ok: true, data: [] });
    expect(run(second, f.origin, { action: 'resolve', operationId: 'cross-project', ids: [otherId] }))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(read('invalid-device', f.origin, 'get', ids[0])).toMatchObject({ ok: false, code: 'denied' });
    expect(run('invalid-device', f.origin, { action: 'lookup', operationId: 'governance-resolve-53' }))
      .toMatchObject({ ok: false, code: 'forbidden' });
    expect(run('invalid-device', f.origin, { action: 'archive', operationId: 'unauthorized-write', ids: [ids[0]] }))
      .toMatchObject({ ok: false, code: 'forbidden' });

    for (const [index, action] of ['resolve', 'archive'].entries()) {
      const id = ids[index], before = state('library/catalog', id);
      const request = { action, operationId: `finish-${action}`, ids: [id], expectedRevision: 53 };
      const result = run(first, f.origin, request);
      expect(result).toMatchObject({ ok: true, replayed: false, receipt: {
        action, retention: { ...retention, topicHistory: 'cleared-on-transition' },
        changes: [{ id, revisionCount: 53, status: action === 'resolve' ? 'resolved' : 'archived', historyRemoved: before.revisions.length }],
      } });
      assert(result.ok && 'receipt' in result);
      const after = state('library/catalog', id);
      expect(after.revisions).toEqual([]);
      assert(before.current);
      expect(after.current).toMatchObject({ narrative: before.current.narrative, revisionCount: 53 });
      expect(read(second, f.origin, 'get', id)).toMatchObject({ ok: true, data: null });
      expect(read(second, f.origin, 'history', id)).toMatchObject({ ok: true, data: [] });
      expect(run(second, f.origin, request)).toMatchObject({ ok: true, replayed: true, receipt: result.receipt });
      expect(run(second, f.origin, { action: 'lookup', operationId: request.operationId }))
        .toMatchObject({ ok: true, replayed: true, receipt: result.receipt });
      expect(state('library/catalog', id)).toEqual(after);
    }
    expect(read(first, f.otherOrigin, 'get', otherId)).toMatchObject({ ok: true, data: { id: otherId, narrative: sameTopic.narrative } });
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    expect(read(first, f.origin, 'get', ids[0])).toMatchObject({ ok: false, code: 'denied' });
    expect(run(first, f.origin, { action: 'lookup', operationId: 'finish-resolve' })).toMatchObject({ ok: false, code: 'forbidden' });
    expect(run(second, f.origin, { action: 'lookup', operationId: 'finish-resolve' })).toMatchObject({ ok: true });
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
