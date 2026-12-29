import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice } from '../../src/remote-reader.js';
import { runRemoteMaintenance } from '../../src/remote/maintenance.js';
import { runRemoteOperation } from '../../src/remote/write.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

type Fixture = Awaited<ReturnType<typeof makeRemoteMcpFixture>>;

function options(f: Fixture) {
  return { ...f.config, accountId: 'alice', projectId: 'library/catalog', origin: f.origin,
    limit: 20, budgetMs: 200, retainCompleted: 50, minFreeMiB: 1, maxDatabaseMiB: 256 };
}

function read(f: Fixture, sql: string, ...args: (string | number)[]) {
  const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'), { readOnly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}

function snapshot(f: Fixture) {
  return Object.fromEntries(['observations', 'maintenance_jobs', 'evidence_cards', 'evidence_card_events',
    'knowledge_claims', 'knowledge_claim_evidence', 'knowledge_claim_events', 'remote_operations']
    .map(table => [table, read(f, `SELECT * FROM ${table} ORDER BY rowid`)]));
}

function seed(f: Fixture) {
  // Fixture seeding creates its own work; isolate the two jobs created below.
  const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
  try {
    db.prepare("UPDATE maintenance_jobs SET status='completed' WHERE project_id=? AND status IN ('pending','retry','running')")
      .run('library/catalog');
  } finally { db.close(); }
  const credential = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
  const result = runRemoteOperation(f.config, credential, f.origin, {
    action: 'store', operationId: 'maintenance-source-01', title: 'Keep stable catalog identifiers',
    narrative: 'The catalog uses stable identifiers across devices.', entityName: 'catalog', type: 'decision',
    topicKey: 'maintenance-source', facts: ['Catalog identifiers remain stable'], concepts: [],
  });
  expect(result).toMatchObject({ ok: true, receipt: { changes: [{ changed: true }] } });
  if (!result.ok || !('receipt' in result) || !result.receipt) throw new Error('Source write failed');
  return result.receipt.changes[0].id;
}

function addExcludedJobs(f: Fixture) {
  const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
  try {
    const insert = db.prepare(`INSERT INTO maintenance_jobs
      (id, project_id, kind, dedupe_key, status, run_after, lease_owner, lease_expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?, 1, 1)`);
    insert.run('other-pending', 'archive/catalog', 'observation-project', 'other-pending', 'pending', null, null);
    insert.run('other-expired', 'archive/catalog', 'claim-derive', 'other-expired', 'running', 'other-worker', 1);
    insert.run('local-vector', 'library/catalog', 'vector-backfill', 'local-vector', 'pending', null, null);
    insert.run('local-unknown', 'library/catalog', 'unknown-kind', 'local-unknown', 'running', 'old-worker', 1);
  } finally { db.close(); }
}

it('previews without changing business data or jobs', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    seed(f);
    const before = snapshot(f);
    expect(runRemoteMaintenance(options(f))).toMatchObject({ state: 'ready', processed: 0, failed: 0, pruned: 0 });
    expect(snapshot(f)).toEqual(before);
    expect(runRemoteMaintenance({ ...options(f), apply: false })).toMatchObject({ state: 'ready', processed: 0 });
    expect(snapshot(f)).toEqual(before);
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});

it('processes the registered project only, derives evidence and claims, and is idempotent', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const id = seed(f);
    addExcludedJobs(f);
    const excluded = () => read(f, "SELECT * FROM maintenance_jobs WHERE id IN ('other-pending','other-expired','local-vector','local-unknown') ORDER BY id");
    const before = excluded();
    expect(before).toHaveLength(4);
    const result = runRemoteMaintenance({ ...options(f), apply: true });
    expect(result).toMatchObject({ state: 'ready', failed: 0 });
    expect(result.processed).toBeGreaterThanOrEqual(2);
    expect(excluded()).toEqual(before);
    expect(read(f, "SELECT id FROM evidence_cards WHERE project_id=? AND candidate_kind='observation' AND candidate_id=?",
      'library/catalog', String(id))).toHaveLength(1);
    expect(read(f, `SELECT k.id FROM knowledge_claims k JOIN knowledge_claim_evidence e ON e.claimId=k.id
      WHERE k.projectId=? AND e.evidenceId=?`, 'library/catalog', `observation:${id}`).length).toBeGreaterThan(0);
    const after = snapshot(f);
    expect(runRemoteMaintenance({ ...options(f), apply: true })).toMatchObject({ state: 'ready', processed: 0, failed: 0 });
    expect(snapshot(f)).toEqual(after);
    expect(read(f, 'PRAGMA journal_mode')[0]).toMatchObject({ journal_mode: 'delete' });
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});

it('honours the job limit', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const id = seed(f);
    const jobs = () => read(f, "SELECT id, status FROM maintenance_jobs WHERE project_id=? AND dedupe_key IN (?, ?) ORDER BY id",
      'library/catalog', `observation-project:${id}`, `claim-derive:${id}`);
    expect(jobs()).toHaveLength(2);
    expect(jobs().every(job => job.status === 'pending')).toBe(true);
    expect(runRemoteMaintenance({ ...options(f), apply: true, limit: 1 })).toMatchObject({ state: 'ready', processed: 1, failed: 0 });
    expect(jobs().filter(job => job.status === 'completed')).toHaveLength(1);
    expect(jobs().filter(job => job.status === 'pending')).toHaveLength(1);
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});

it('leaves data unchanged on disk pressure and a held write lock', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    seed(f);
    const before = snapshot(f);
    expect(runRemoteMaintenance({ ...options(f), apply: true, minFreeMiB: 1_000_000_000 })).toMatchObject({ state: 'disk', processed: 0 });
    expect(snapshot(f)).toEqual(before);
    const lock = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
    try {
      lock.exec('BEGIN IMMEDIATE');
      expect(runRemoteMaintenance({ ...options(f), apply: true })).toMatchObject({ state: 'busy', processed: 0 });
    } finally { lock.exec('ROLLBACK'); lock.close(); }
    expect(snapshot(f)).toEqual(before);
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});

it('rejects mismatched account, host, project and invalid limits', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    seed(f);
    const before = snapshot(f);
    for (const invalid of [
      { accountId: 'bob' },
      { origin: f.otherOrigin },
      { projectId: 'unknown/catalog' },
      { limit: 0 },
    ]) expect(() => runRemoteMaintenance({ ...options(f), ...invalid, apply: true })).toThrow();
    expect(snapshot(f)).toEqual(before);
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});

it('prunes only eligible completed jobs when retention zero is explicit', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    seed(f);
    const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
    try {
      db.prepare("UPDATE maintenance_jobs SET run_after=? WHERE project_id=? AND status='pending'")
        .run(Number.MAX_SAFE_INTEGER, 'library/catalog');
      const insert = db.prepare(`INSERT INTO maintenance_jobs
        (id, project_id, kind, dedupe_key, status, run_after, lease_owner, completed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`);
      insert.run('ret-done', 'library/catalog', 'claim-derive', 'ret-done', 'completed', 0, null, 1);
      insert.run('ret-failed', 'library/catalog', 'claim-derive', 'ret-failed', 'failed', 0, null, null);
      insert.run('ret-other', 'archive/catalog', 'claim-derive', 'ret-other', 'completed', 0, null, 1);
      insert.run('ret-vector', 'library/catalog', 'vector-backfill', 'ret-vector', 'completed', 0, null, 1);
      insert.run('ret-active', 'library/catalog', 'claim-derive', 'ret-active', 'running', 0, 'worker', null);
    } finally { db.close(); }
    const tracked = () => read(f, "SELECT * FROM maintenance_jobs WHERE id LIKE 'ret-%' ORDER BY id");
    const before = tracked();
    const { retainCompleted: _retain, ...withoutRetention } = options(f);
    expect(runRemoteMaintenance({ ...withoutRetention, apply: true })).toMatchObject({ state: 'ready', pruned: 0 });
    expect(tracked()).toEqual(before);
    expect(runRemoteMaintenance({ ...withoutRetention, apply: true, retainCompleted: 0 })).toMatchObject({ state: 'ready' });
    expect(tracked()).toEqual(before.filter(row => row.id !== 'ret-done'));
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});

it('reclaims only expired project leases and reports exhausted attempts as failed', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const id = seed(f);
    const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
    try {
      db.prepare(`UPDATE maintenance_jobs SET status='running', lease_owner='expired', lease_expires_at=1
        WHERE project_id=? AND dedupe_key=?`).run('library/catalog', `observation-project:${id}`);
      db.prepare(`UPDATE maintenance_jobs SET status='running', lease_owner='live', lease_expires_at=?
        WHERE project_id=? AND dedupe_key=?`).run(Number.MAX_SAFE_INTEGER, 'library/catalog', `claim-derive:${id}`);
      const insert = db.prepare(`INSERT INTO maintenance_jobs
        (id, project_id, kind, dedupe_key, payload_json, status, attempts, max_attempts, run_after, lease_owner, lease_expires_at, created_at, updated_at)
        VALUES (?, ?, 'claim-derive', ?, ?, 'running', ?, ?, 0, 'expired', 1, 1, 1)`);
      // The SDK already enqueued this source. Reuse its active deduplication key.
      expect(db.prepare(`UPDATE maintenance_jobs SET status='running', lease_owner='expired', lease_expires_at=1
        WHERE project_id=? AND kind='claim-derive' AND dedupe_key=? AND status IN ('pending','retry')`)
        .run('archive/catalog', `claim-derive:${f.otherId}`).changes).toBe(1);
      insert.run('lease-exhausted', 'library/catalog', `claim-derive:${id + 99999}`, JSON.stringify({ observationId: id + 99999 }), 8, 8);
    } finally { db.close(); }
    const untouched = () => read(f, `SELECT * FROM maintenance_jobs WHERE
      (project_id='archive/catalog' AND dedupe_key=?) OR (project_id='library/catalog' AND dedupe_key=?) ORDER BY id`,
    `claim-derive:${f.otherId}`, `claim-derive:${id}`);
    const before = untouched();
    expect(before).toHaveLength(2);
    const result = runRemoteMaintenance({ ...options(f), apply: true });
    expect(result).toMatchObject({ state: 'ready', processed: 1, failed: 1 });
    expect(untouched()).toEqual(before);
    expect(read(f, 'SELECT status, lease_owner FROM maintenance_jobs WHERE id=?', 'lease-exhausted'))
      .toEqual([expect.objectContaining({ status: 'failed', lease_owner: null })]);
    expect(read(f, 'SELECT status FROM maintenance_jobs WHERE project_id=? AND dedupe_key=?',
      'library/catalog', `observation-project:${id}`)).toEqual([expect.objectContaining({ status: 'completed' })]);
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});

it.each(['projection', 'ack'] as const)('rolls back %s failure and retries without duplicate receipts', async failure => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const id = seed(f);
    const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
    try {
      db.prepare('UPDATE maintenance_jobs SET run_after=? WHERE project_id=? AND dedupe_key=?')
        .run(Number.MAX_SAFE_INTEGER, 'library/catalog', `claim-derive:${id}`);
      db.exec(failure === 'projection'
        ? "CREATE TRIGGER maintenance_abort BEFORE INSERT ON evidence_cards BEGIN SELECT RAISE(ABORT, 'test projection abort'); END"
        : "CREATE TRIGGER maintenance_abort BEFORE UPDATE OF status ON maintenance_jobs BEGIN SELECT RAISE(ABORT, 'test acknowledgement abort'); END");
    } finally { db.close(); }
    const before = snapshot(f);
    expect(() => runRemoteMaintenance({ ...options(f), apply: true })).toThrow();
    expect(snapshot(f)).toEqual(before);
    const retry = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
    try { retry.exec('DROP TRIGGER maintenance_abort'); } finally { retry.close(); }
    expect(runRemoteMaintenance({ ...options(f), apply: true })).toMatchObject({ state: 'ready', processed: 1, failed: 0 });
    const after = snapshot(f);
    expect(read(f, "SELECT id FROM evidence_cards WHERE project_id=? AND candidate_kind='observation' AND candidate_id=?",
      'library/catalog', String(id))).toHaveLength(1);
    expect(runRemoteMaintenance({ ...options(f), apply: true })).toMatchObject({ state: 'ready', processed: 0, failed: 0 });
    expect(snapshot(f)).toEqual(after);
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});

it('rejects ambiguous old aliases and stops before touching an oversized database', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    seed(f);
    const before = snapshot(f);
    writeFileSync(join(f.config.dataDir, '.project-aliases.json'), JSON.stringify({ version: 1, groups: [
      { canonical: 'library/catalog', aliases: ['library/catalog', 'archive/catalog'] },
    ] }));
    expect(() => runRemoteMaintenance({ ...options(f), apply: true })).toThrow();
    expect(snapshot(f)).toEqual(before);
    writeFileSync(join(f.config.dataDir, '.project-aliases.json'), JSON.stringify({ version: 1, groups: [] }));
    const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
    try { db.exec('CREATE TABLE synthetic_padding (content BLOB); INSERT INTO synthetic_padding VALUES (zeroblob(2097152))'); }
    finally { db.close(); }
    expect(runRemoteMaintenance({ ...options(f), apply: true, maxDatabaseMiB: 1 })).toMatchObject({ state: 'size', processed: 0 });
    expect(snapshot(f)).toEqual(before);
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});

it('does not derive an active claim after the source is resolved', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const id = seed(f);
    const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
    try { db.prepare("UPDATE observations SET status='resolved' WHERE projectId=? AND id=?").run('library/catalog', id); }
    finally { db.close(); }
    expect(runRemoteMaintenance({ ...options(f), apply: true })).toMatchObject({ state: 'ready', failed: 0 });
    expect(read(f, `SELECT k.id FROM knowledge_claims k JOIN knowledge_claim_evidence e ON e.claimId=k.id
      WHERE k.projectId=? AND k.status='active' AND e.evidenceId=?`, 'library/catalog', `observation:${id}`)).toEqual([]);
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});
it('keeps explicit retention effective when a busy batch exhausts its time budget', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const id = seed(f);
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1).mockReturnValue(300);
    try {
      const r = runRemoteMaintenance({ ...options(f), apply: true, retainCompleted: 0 });
      expect(r.processed).toBe(1);
      expect(r.pruned).toBeGreaterThan(0);
    } finally { clock.mockRestore(); }
    const jobs = read(f, `SELECT status FROM maintenance_jobs WHERE project_id=? AND dedupe_key IN (?, ?)`,
      'library/catalog', `claim-derive:${id}`, `observation-project:${id}`);
    expect(jobs).toEqual([expect.objectContaining({ status: 'pending' })]);
    expect(read(f, 'SELECT * FROM remote_operations')).toHaveLength(1);
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});

it('gives fresh foreground writes a quiet interval without starving old queued work', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const id = seed(f);
    const start = Date.now();
    const update = (age: number, key: string) => {
      const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
      try {
        expect(db.prepare(`UPDATE maintenance_jobs SET created_at=?,updated_at=?,run_after=?
          WHERE project_id=? AND dedupe_key=? AND status='pending'`)
          .run(start - age, start - age, start - age, 'library/catalog', key)).toMatchObject({ changes: 1 });
      } finally { db.close(); }
    };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const arg = { ...options(f), apply: true, quietMs: 250 };
      update(500, 'observation-project:' + id);
      update(10, 'claim-derive:' + id);
      expect(runRemoteMaintenance(arg)).toMatchObject({ processed: 0, outstanding: 2, pruned: 0 });
      update(6000, 'observation-project:' + id);
      expect(runRemoteMaintenance(arg)).toMatchObject({ processed: 1, outstanding: 1 });
      clock.mockReturnValue(start + 300);
      expect(runRemoteMaintenance(arg)).toMatchObject({ processed: 1, outstanding: 0 });
    } finally { clock.mockRestore(); }
  } finally { f.cleanup(); vi.unstubAllEnvs(); }
});
