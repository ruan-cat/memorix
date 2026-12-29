import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice, readRemoteProject, revokeRemoteDevice } from '../../src/remote-reader.js';
import { runRemoteOperation } from '../../src/remote/write.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

const recipes = ['npm-test', 'npm-build', 'pnpm-test', 'pnpm-build'] as const;
const capture = (recipe: typeof recipes[number]) => ({
  action: 'capture', recipe, operationId: 'hook-verification-v1-' + recipe,
});

it('captures only fixed hook recipes once, without deriving claims or reviving archives', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_LLM', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const grant = (device: typeof f.laptop) => grantRemoteDevice(f.config.accessDir, {
      ...device, origins: [f.origin], writeOrigins: [f.origin],
    });
    expect(runRemoteOperation(f.config, f.credential, f.origin, capture('npm-test')))
      .toMatchObject({ ok: false, code: 'forbidden' });
    const first = grant(f.laptop);
    const second = grant(f.desktop);
    const run = (credential: string, request: unknown) => runRemoteOperation(f.config, credential, f.origin, request);
    const read = (credential: string, id: number) => readRemoteProject(f.config, credential, { action: 'get', origin: f.origin, id });
    const query = <T>(fn: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
      try { return fn(db); } finally { db.close(); }
    };
    const jobs = () => query(db => db.prepare(
      "SELECT * FROM maintenance_jobs WHERE kind IN ('claim-derive','vector-backfill') ORDER BY rowid",
    ).all());
    const originalJobs = jobs();
    const ids = new Set<number>();
    for (const recipe of recipes) {
      const request = capture(recipe);
      const created = run(first, request);
      expect(created).toMatchObject({
        ok: true, projectId: 'library/catalog', replayed: false,
        receipt: { action: 'capture', operationId: request.operationId, changes: [{ revisionCount: 1, changed: true, status: 'active' }] },
      });
      if (!created.ok || !('receipt' in created)) throw new Error('Missing capture receipt');
      const id = created.receipt.changes[0].id;
      expect(Number.isSafeInteger(id)).toBe(true);
      ids.add(id);
      expect(read(second, id)).toMatchObject({ ok: true, data: {
        id, revision: 1, narrative: expect.stringContaining('outcome unknown'),
      } });
      expect(query(db => db.prepare('SELECT * FROM observations WHERE id=?').get(id))).toMatchObject({
        source: 'agent', sourceDetail: 'hook', visibility: 'project', topicKey: 'hook/verification/v1/' + recipe,
      });
      for (const credential of [first, second]) {
        expect(run(credential, request)).toMatchObject({ ok: true, replayed: true, receipt: created.receipt });
      }
      // The active body is stored separately from prior revision snapshots.
      expect(query(db => db.prepare('SELECT revisionCount FROM observations WHERE id=?').get(id)))
        .toMatchObject({ revisionCount: 1 });
      expect(query(db => db.prepare('SELECT revision FROM observation_revisions WHERE observation_id=?').all(id))).toEqual([]);
      expect(run(first, { action: 'lookup', operationId: request.operationId }))
        .toMatchObject({ ok: true, replayed: true, receipt: created.receipt });
    }
    expect(ids.size).toBe(recipes.length);
    expect(jobs()).toEqual(originalJobs);
    for (const request of [
      { ...capture('pnpm-test'), narrative: 'arbitrary text' },
      { ...capture('pnpm-test'), operationId: 'arbitrary-id' },
      { ...capture('pnpm-test'), recipe: 'arbitrary' },
      { ...capture('pnpm-test'), topicKey: 'arbitrary' },
    ]) expect(run(first, request)).toMatchObject({ ok: false });

    const receipt = run(first, capture('pnpm-test'));
    if (!receipt.ok || !('receipt' in receipt)) throw new Error('Missing replay');
    const id = receipt.receipt.changes[0].id;
    expect(run(first, { action: 'archive', operationId: 'archive-hook', ids: [id] }))
      .toMatchObject({ ok: true, receipt: { changes: [{ id, status: 'archived' }] } });
    const archived = () => query(db => db.prepare('SELECT status, revisionCount FROM observations WHERE id=?').get(id));
    const beforeReplay = archived();
    expect(beforeReplay).toMatchObject({ status: 'archived' });
    expect(run(second, capture('pnpm-test'))).toMatchObject({ ok: true, replayed: true, receipt: receipt.receipt });
    expect(archived()).toEqual(beforeReplay);
    expect(read(second, id)).toMatchObject({ ok: true, data: null });
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    expect(run(first, capture('npm-test'))).toMatchObject({ ok: false, code: 'forbidden' });
    expect(run(second, capture('npm-test'))).toMatchObject({ ok: true, replayed: true });
    expect(jobs()).toEqual(originalJobs);
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});

it('does not overwrite an existing manual observation on a reserved hook topic', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_LLM', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const credential = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin], writeOrigins: [f.origin],
    });
    const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
    try {
      db.prepare("UPDATE observations SET topicKey=?, source='manual', sourceDetail='explicit' WHERE id=?")
        .run('hook/verification/v1/pnpm-test', f.id);
      const snapshot = () => ({
        observation: db.prepare('SELECT * FROM observations WHERE id=?').get(f.id),
        revisions: db.prepare('SELECT * FROM observation_revisions WHERE observation_id=? ORDER BY revision').all(f.id),
        jobs: db.prepare('SELECT * FROM maintenance_jobs ORDER BY rowid').all(),
      });
      const before = snapshot();
      expect(runRemoteOperation(f.config, credential, f.origin, capture('pnpm-test'))).toMatchObject({ ok: false });
      expect(snapshot()).toEqual(before);
      expect(readRemoteProject(f.config, credential, { action: 'get', origin: f.origin, id: f.id }))
        .toMatchObject({ ok: true, data: { id: f.id, narrative: 'second branch' } });
    } finally { db.close(); }
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
