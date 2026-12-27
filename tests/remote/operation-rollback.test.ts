import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice } from '../../src/remote-reader.js';
import { runRemoteOperation } from '../../src/remote/write.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('keeps receipts and mutations atomic and rejects unsafe topics', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const credential = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
    const run = (request: unknown) => runRemoteOperation(f.config, credential, f.origin, request);
    const path = join(f.config.dataDir, 'memorix.db');
    const query = <T>(fn: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(path);
      try { return fn(db); } finally { db.close(); }
    };
    const tableExists = () => query(db => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_operations'").get()));
    const snapshot = () => query(db => ({
      observations: db.prepare('SELECT * FROM observations ORDER BY id').all(),
      revisions: db.prepare('SELECT * FROM observation_revisions ORDER BY observation_id, revision').all(),
      counters: db.prepare("SELECT * FROM meta WHERE key IN ('next_id','storage_generation') ORDER BY key").all(),
      jobs: db.prepare('SELECT * FROM maintenance_jobs ORDER BY rowid').all(),
      targets: db.prepare('SELECT * FROM maintenance_targets ORDER BY rowid').all(),
      operations: db.prepare('SELECT * FROM remote_operations ORDER BY operation_id').all(),
    }));
    expect(run({ action: 'lookup', operationId: 'missing-receipt' })).toMatchObject({ ok: false, code: 'not_found' });
    expect(run({ action: 'resolve', operationId: 'preview-only', ids: [f.id], dryRun: true }))
      .toMatchObject({ ok: true, dryRun: true, wouldResolve: [f.id] });
    expect(tableExists()).toBe(false);
    const store = { action: 'store', operationId: 'seed-receipt', expectedRevision: 0, title: 'Atomic decision',
      narrative: 'Synthetic private body for receipt check', entityName: 'catalog', type: 'decision',
      topicKey: 'atomic-seed', facts: [], concepts: [] };
    const jobs = () => query(db => db.prepare('SELECT kind, dedupe_key FROM maintenance_jobs ORDER BY kind, dedupe_key').all());
    const jobsBefore = jobs();
    const created = run(store) as any;
    expect(created).toMatchObject({ ok: true, replayed: false, receipt: { changes: [{ revisionCount: 1, changed: true }] } });
    const createdId = created.receipt.changes[0].id;
    const jobsAfterCreate = jobs();
    const beforeKeys = new Set(jobsBefore.map(row => `${row.kind}:${row.dedupe_key}`));
    expect(jobsAfterCreate.filter(row => !beforeKeys.has(`${row.kind}:${row.dedupe_key}`))).toEqual([
      expect.objectContaining({ kind: 'claim-derive', dedupe_key: `claim-derive:${createdId}` }),
      expect.objectContaining({ kind: 'observation-project', dedupe_key: `observation-project:${createdId}` }),
    ]);
    expect(run(store)).toMatchObject({ ok: true, replayed: true, receipt: created.receipt });
    expect(jobs()).toEqual(jobsAfterCreate);
    expect(run({ ...store, operationId: 'existing-zero' })).toMatchObject({ ok: false, code: 'revision_conflict' });
    const persisted = query(db => String(db.prepare("SELECT result_json FROM remote_operations WHERE operation_id='seed-receipt'").get()?.result_json));
    expect(persisted).not.toContain(store.narrative);
    expect(persisted).not.toContain(credential);
    const failing = { ...store, operationId: 'rollback-insert', topicKey: 'rollback-new' };
    query(db => db.exec("CREATE TRIGGER test_abort_receipt BEFORE INSERT ON remote_operations WHEN NEW.operation_id = 'rollback-insert' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END"));
    const before = snapshot();
    expect(run(failing)).toMatchObject({ ok: false, code: 'storage_error' });
    expect(snapshot()).toEqual(before);
    query(db => db.exec('DROP TRIGGER test_abort_receipt'));
    const retried = run(failing) as any;
    expect(retried).toMatchObject({ ok: true, replayed: false, receipt: { changes: [{ changed: true, revisionCount: 1 }] } });
    const after = snapshot();
    expect(after.observations.length).toBe(before.observations.length + 1);
    expect(after.operations.length).toBe(before.operations.length + 1);
    expect(run(failing)).toMatchObject({ ok: true, replayed: true, receipt: retried.receipt });
    expect(snapshot()).toEqual(after);
    const historyBefore = query(db => Number(db.prepare('SELECT COUNT(*) AS n FROM observation_revisions WHERE observation_id=?').get(f.id)?.n));
    expect(historyBefore).toBeGreaterThan(0);
    const beforeResolveJobs = jobs();
    const resolved = run({ action: 'resolve', operationId: 'resolve-history', ids: [f.id] });
    expect(resolved).toMatchObject({ ok: true, receipt: { changes: [{ id: f.id, status: 'resolved', historyRemoved: historyBefore }] } });
    const afterResolveJobs = jobs();
    const priorJobKeys = new Set(beforeResolveJobs.map(row => `${row.kind}:${row.dedupe_key}`));
    expect(afterResolveJobs.filter(row => !priorJobKeys.has(`${row.kind}:${row.dedupe_key}`)))
      .toEqual(priorJobKeys.has(`observation-project:observation-project:${f.id}`) ? [] : [
        expect.objectContaining({ kind: 'observation-project', dedupe_key: `observation-project:${f.id}` }),
      ]);
    expect(run({ action: 'resolve', operationId: 'resolve-history', ids: [f.id] })).toMatchObject({ ok: true, replayed: true });
    expect(jobs()).toEqual(afterResolveJobs);
    expect(run({ ...store, operationId: 'inactive-topic', topicKey: 'branch', expectedRevision: 2 }))
      .toMatchObject({ ok: false, code: 'unavailable' });
    const beforeArchiveJobs = jobs();
    expect(run({ action: 'archive', operationId: 'archive-history', ids: [f.id] })).toMatchObject({ ok: true });
    expect(jobs()).toEqual(beforeArchiveJobs);
    expect(run({ action: 'archive', operationId: 'archive-history', ids: [f.id] })).toMatchObject({ ok: true, replayed: true });
    expect(jobs()).toEqual(beforeArchiveJobs);
    expect(query(db => Number(db.prepare('SELECT COUNT(*) AS n FROM observation_revisions WHERE observation_id=?').get(f.id)?.n))).toBe(0);
    query(db => db.prepare("UPDATE observations SET visibility='personal' WHERE id=?").run(created.receipt.changes[0].id));
    expect(run({ ...store, operationId: 'private-topic', expectedRevision: 1 })).toMatchObject({ ok: false, code: 'unavailable' });
    writeFileSync(join(f.config.dataDir, '.project-aliases.json'), JSON.stringify({ version: 1, groups: [
      { canonical: 'library/catalog', aliases: ['library/catalog', 'archive/catalog'] },
    ] }));
    expect(run({ ...failing, operationId: 'ambiguous-project' })).toMatchObject({ ok: false, code: 'forbidden' });
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
