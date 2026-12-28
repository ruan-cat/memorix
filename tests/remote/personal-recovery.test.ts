import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice, withRemotePersonalGrant } from '../../src/remote/access.js';
import { runRemotePersonal } from '../../src/remote/personal.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

const add = (operationId: string) => ({
  action: 'add', scope: 'user', kind: 'semantic', portability: 'portable',
  title: 'Synthetic format', content: 'Use the compact format.', operationId,
});

async function withFixture(test: (f: Awaited<ReturnType<typeof makeRemoteMcpFixture>>, credential: string) => void) {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  let f: Awaited<ReturnType<typeof makeRemoteMcpFixture>> | undefined;
  try {
    f = await makeRemoteMcpFixture();
    const credential = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin], personal: { personId: 'person-one', access: 'write' },
    });
    test(f, credential);
  } finally {
    f?.cleanup();
    vi.unstubAllEnvs();
  }
}

function query<T>(dataDir: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dataDir, 'memorix.db'));
  try { return run(db); } finally { db.close(); }
}

function snapshot(dataDir: string) {
  return query(dataDir, db => ({
    memories: db.prepare('SELECT * FROM long_term_memories ORDER BY id').all(),
    evidence: db.prepare('SELECT * FROM long_term_memory_evidence ORDER BY id').all(),
    events: db.prepare('SELECT * FROM long_term_memory_events ORDER BY id').all(),
    records: db.prepare('SELECT * FROM remote_personal_records ORDER BY memory_id').all(),
    operations: db.prepare('SELECT * FROM remote_personal_operations ORDER BY owner_id, operation_id').all(),
  }));
}

it('rolls back an add if the receipt insert fails and recovers with the same operation ID', async () => {
  await withFixture((f, credential) => {
    const run = (input: unknown) => runRemotePersonal({ ...f.config, allowPersonal: true, allowWrites: true }, credential, f.origin, input);
    expect(run(add('seed-add-01'))).toMatchObject({ ok: true });
    query(f.config.dataDir, db => db.exec("CREATE TRIGGER fail_personal_receipt BEFORE INSERT ON remote_personal_operations WHEN NEW.operation_id='retry-add-01' BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END"));
    const before = snapshot(f.config.dataDir);
    const request = add('retry-add-01');
    expect(run(request)).toMatchObject({ ok: false, code: 'storage_error' });
    expect(snapshot(f.config.dataDir)).toEqual(before);
    query(f.config.dataDir, db => db.exec('DROP TRIGGER fail_personal_receipt'));
    const recovered = run(request);
    expect(recovered).toMatchObject({ ok: true, replayed: false, receipt: { operationId: request.operationId, action: 'add' } });
    const after = snapshot(f.config.dataDir);
    expect(after.memories).toHaveLength(before.memories.length + 1);
    expect(after.records).toHaveLength(before.records.length + 1);
    expect(after.operations).toHaveLength(before.operations.length + 1);
    expect(run(request)).toMatchObject({ ok: true, replayed: true });
    expect(snapshot(f.config.dataDir)).toEqual(after);
  });
});

it('commits both versions, their evidence and the replacement receipt together', async () => {
  await withFixture((f, credential) => {
    const run = (input: unknown, token = credential) =>
      runRemotePersonal({ ...f.config, allowPersonal: true, allowWrites: true }, token, f.origin, input);
    const initial = run(add('change-old'));
    if (!initial.ok || initial.action !== 'add') throw new Error('Expected synthetic memory');
    const request = { ...add('change-together'), action: 'replace', id: initial.memory.id,
      content: 'Keep the new format.', reason: 'New default' };
    const other = grantRemoteDevice(f.config.accessDir, { ...f.desktop, origins: [f.origin],
      personal: { personId: 'person-two', access: 'write' } });
    const before = snapshot(f.config.dataDir);
    expect(run(request, other)).toMatchObject({ ok: false, code: 'not_found' });
    for (const change of [{ portability: 'project-bound' }, { title: 'Maybe use this format' }, { content: '待确认的方案？' }]) {
      expect(run({ ...request, ...change })).toMatchObject({ ok: false, code: 'invalid_transition' });
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    query(f.config.dataDir, db => db.exec("CREATE TRIGGER fail_personal_replace BEFORE INSERT ON remote_personal_operations BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END"));
    expect(run(request)).toMatchObject({ ok: false, code: 'storage_error' });
    expect(snapshot(f.config.dataDir)).toEqual(before);
    query(f.config.dataDir, db => db.exec('DROP TRIGGER fail_personal_replace'));
    const next = run(request);
    if (!next.ok || next.action !== 'replace') throw new Error('Expected replacement');
    expect(next.receipt).toMatchObject({ id: next.memory.id, replaces: initial.memory.id, state: 'qualified' });
    const after = snapshot(f.config.dataDir);
    expect(after.operations).toHaveLength(before.operations.length + 1);
    expect(after.events).toHaveLength(before.events.length + 3);
    expect(run({ ...request, content: 'Different update.' })).toMatchObject({ ok: false, code: 'conflict' });
    expect(run({ action: 'operation', operationId: request.operationId })).toMatchObject({ ok: true, receipt: next.receipt });
    expect(run(request)).toMatchObject({ ok: true, replayed: true, receipt: next.receipt });
    expect(snapshot(f.config.dataDir)).toEqual(after);
  });
});

it('rolls back an archive and its events if its receipt fails, then retries once', async () => {
  await withFixture((f, credential) => {
    const run = (input: unknown) => runRemotePersonal({ ...f.config, allowPersonal: true, allowWrites: true }, credential, f.origin, input);
    const created = run(add('archive-seed-01'));
    if (!created.ok || created.action !== 'add') throw new Error('Expected synthetic memory');
    const request = { action: 'archive', id: created.memory.id, reason: 'withdrawn', operationId: 'retry-archive-01' };
    query(f.config.dataDir, db => db.exec("CREATE TRIGGER fail_personal_receipt BEFORE INSERT ON remote_personal_operations WHEN NEW.operation_id='retry-archive-01' BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END"));
    const before = snapshot(f.config.dataDir);
    expect(run(request)).toMatchObject({ ok: false, code: 'storage_error' });
    expect(snapshot(f.config.dataDir)).toEqual(before);
    expect(run({ action: 'show', id: created.memory.id })).toMatchObject({ ok: true, memory: { state: 'qualified' } });
    query(f.config.dataDir, db => db.exec('DROP TRIGGER fail_personal_receipt'));
    const recovered = run(request);
    expect(recovered).toMatchObject({ ok: true, replayed: false, receipt: { operationId: request.operationId, action: 'archive', state: 'archived' } });
    const after = snapshot(f.config.dataDir);
    expect(after.operations).toHaveLength(before.operations.length + 1);
    expect(after.events).toHaveLength(before.events.length + 1);
    expect(run(request)).toMatchObject({ ok: true, replayed: true });
    expect(snapshot(f.config.dataDir)).toEqual(after);
  });
});

it('requires explicit enablement and preserves access counters on reads', async () => {
  await withFixture((f, credential) => {
    const writable = { ...f.config, allowPersonal: true, allowWrites: true };
    const run = (input: unknown) => runRemotePersonal(writable, credential, f.origin, input);
    expect(runRemotePersonal(f.config, credential, f.origin, { action: 'capabilities' })).toMatchObject({ ok: false, code: 'unsupported' });
    expect(runRemotePersonal({ ...f.config, allowPersonal: false, allowWrites: true }, credential, f.origin, add('disabled-add-01')))
      .toMatchObject({ ok: false, code: 'unsupported' });
    const created = run(add('read-seed-01'));
    if (!created.ok || created.action !== 'add') throw new Error('Expected synthetic memory');
    const readOnly = { ...f.config, allowPersonal: true, allowWrites: false };
    const reader = grantRemoteDevice(f.config.accessDir, {
      ...f.desktop, origins: [f.origin], personal: { personId: 'person-one', access: 'read' },
    });
    const saved = snapshot(f.config.dataDir);
    expect(runRemotePersonal(readOnly, credential, f.origin, { action: 'capabilities' }))
      .toMatchObject({ ok: true, personal: { read: true, write: false } });
    expect(runRemotePersonal(readOnly, credential, f.origin, add('readonly-add-01'))).toMatchObject({ ok: false, code: 'forbidden' });
    expect(runRemotePersonal(writable, reader, f.origin, add('reader-add-01'))).toMatchObject({ ok: false, code: 'forbidden' });
    expect(runRemotePersonal(writable, reader, f.origin, { action: 'show', id: created.memory.id })).toMatchObject({ ok: true });
    expect(snapshot(f.config.dataDir)).toEqual(saved);
    const counters = () => query(f.config.dataDir, db => db.prepare('SELECT accessCount, lastAccessedAt FROM long_term_memories WHERE id=?').get(created.memory.id));
    const before = counters();
    expect(runRemotePersonal(readOnly, credential, f.origin, { action: 'list' })).toMatchObject({ ok: true });
    expect(runRemotePersonal(readOnly, credential, f.origin, { action: 'show', id: created.memory.id })).toMatchObject({ ok: true });
    expect(runRemotePersonal(readOnly, credential, f.origin, { action: 'operation', operationId: 'read-seed-01' })).toMatchObject({ ok: true });
    expect(counters()).toEqual(before);
  });
});

it('does not claim an unenrolled local record even when its owner matches the service owner', async () => {
  await withFixture((f, credential) => {
    const run = (input: unknown) => runRemotePersonal({ ...f.config, allowPersonal: true, allowWrites: true }, credential, f.origin, input);
    expect(run(add('enrolled-seed-01'))).toMatchObject({ ok: true });
    const grant = withRemotePersonalGrant(f.config.accessDir, credential, f.origin, value => value);
    if (!grant) throw new Error('Expected synthetic grant');
    const id = randomUUID();
    const evidenceId = randomUUID();
    query(f.config.dataDir, db => {
      db.prepare(`INSERT INTO long_term_memories
        (id,originProjectId,ownerId,scope,kind,state,portability,title,content,origin,createdAt,updatedAt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, grant.projectId, grant.ownerId, 'user', 'semantic', 'qualified', 'portable',
        'Synthetic local record', 'Must stay local until explicitly migrated.', 'manual', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      db.prepare(`INSERT INTO long_term_memory_evidence (id,memoryId,kind,referenceId,relation,createdAt)
        VALUES (?,?,?,?,?,?)`).run(evidenceId, id, 'user', grant.ownerId, 'user-confirmed', '2026-01-01T00:00:00.000Z');
    });
    const before = snapshot(f.config.dataDir);
    const listed = run({ action: 'list', all: true });
    expect(listed).toMatchObject({ ok: true, action: 'list' });
    if (!listed.ok || listed.action !== 'list') throw new Error('Expected list');
    expect(listed.memories.map(item => item.memory.id)).not.toContain(id);
    expect(run({ action: 'show', id })).toMatchObject({ ok: false, code: 'not_found' });
    expect(run({ action: 'archive', id, reason: 'not enrolled', operationId: 'local-archive-01' }))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(snapshot(f.config.dataDir)).toEqual(before);
    expect(query(f.config.dataDir, db => db.prepare('SELECT 1 FROM remote_personal_records WHERE memory_id=?').get(id))).toBeUndefined();
  });
});

it.each(['remote_personal_operations', 'remote_personal_records'])('fails closed on a partial personal ledger without rebuilding %s', async table => {
  await withFixture((f, credential) => {
    const run = (input: unknown) => runRemotePersonal({ ...f.config, allowPersonal: true, allowWrites: true }, credential, f.origin, input);
    const request = add('partial-ledger-01');
    expect(run(request)).toMatchObject({ ok: true, replayed: false });
    const count = () => query(f.config.dataDir, db => db.prepare('SELECT count(*) AS memories FROM long_term_memories').get());
    const before = count();
    query(f.config.dataDir, db => db.exec('DROP TABLE ' + table));
    const checks = [{ action: 'capabilities' }, { action: 'list' }, request].map(run);
    expect(count()).toEqual(before);
    expect(checks).toEqual(Array(3).fill({ ok: false, code: 'storage_error' }));
    expect(query(f.config.dataDir, db => db.prepare('SELECT name FROM sqlite_master WHERE name=?').get(table))).toBeUndefined();
  });
});
