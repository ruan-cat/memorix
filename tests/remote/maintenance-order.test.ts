import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { runRemoteMaintenance } from '../../src/remote/maintenance.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('selects eligible jobs by run_after, created_at and rowid across statuses', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const path = join(f.config.dataDir, 'memorix.db');
  try {
    const db = new DatabaseSync(path);
    try {
      db.prepare("UPDATE maintenance_jobs SET status='completed' WHERE project_id=? AND status IN ('pending','retry','running')")
        .run('library/catalog');
      const insert = db.prepare(`INSERT INTO maintenance_jobs
        (id, project_id, kind, dedupe_key, payload_json, status, attempts, max_attempts,
         run_after, lease_owner, lease_expires_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, 1)`);
      let nextId = 900000;
      const add = (id: string, status: string, runAfter: number, created: number,
        leaseExpiry: number | null = null, project = 'library/catalog', kind = 'observation-project') => {
        const observationId = nextId++;
        insert.run(id, project, kind, `${kind}:${observationId}`, JSON.stringify({ observationId }), status,
          runAfter, status === 'running' ? 'synthetic-worker' : null, leaseExpiry, created);
      };
      // Deliberately insert out of run_after / created_at order.
      add('tie-retry', 'retry', 10, 10, null, 'library/catalog', 'claim-derive');
      add('later-pending', 'pending', 20, 1);
      add('tie-pending', 'pending', 10, 10);
      add('first-pending', 'pending', 1, 100);
      add('tie-running-earlier-created', 'running', 10, 5, 1, 'library/catalog', 'claim-derive');
      add('last-expired-future-run', 'running', Number.MAX_SAFE_INTEGER, 1, 1);
      add('future-pending', 'pending', Number.MAX_SAFE_INTEGER, 1);
      add('future-retry', 'retry', Number.MAX_SAFE_INTEGER, 1);
      add('running-not-expired', 'running', 0, 1, Number.MAX_SAFE_INTEGER);
      add('running-null-lease', 'running', 0, 1);
      add('other-kind', 'pending', 0, 1, null, 'library/catalog', 'vector-backfill');
      add('other-project', 'pending', 0, 1, null, 'archive/catalog');
    } finally { db.close(); }

    const read = () => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return db.prepare('SELECT * FROM maintenance_jobs WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid')
          .all(JSON.stringify([...expected, ...excluded]));
      } finally { db.close(); }
    };
    const excluded = ['future-pending', 'future-retry', 'running-not-expired', 'running-null-lease', 'other-kind', 'other-project'];
    const expected = ['first-pending', 'tie-running-earlier-created', 'tie-retry', 'tie-pending', 'later-pending', 'last-expired-future-run'];
    const before = read();
    expect(before).toHaveLength(expected.length + excluded.length);
    const failed: string[] = [];
    for (const selected of expected) {
      expect(runRemoteMaintenance({ ...f.config, accountId: 'alice', projectId: 'library/catalog', origin: f.origin,
        apply: true, limit: 1, budgetMs: 250, minFreeMiB: 1, maxDatabaseMiB: 256 }))
        .toMatchObject({ state: 'ready', processed: 0, failed: 1, pruned: 0 });
      failed.push(selected);
      const rows = read();
      expect(rows.filter(row => row.status === 'failed').map(row => row.id).sort()).toEqual([...failed].sort());
      expect(rows.filter(row => excluded.includes(String(row.id))))
        .toEqual(before.filter(row => excluded.includes(String(row.id))));
    }
    expect(runRemoteMaintenance({ ...f.config, accountId: 'alice', projectId: 'library/catalog', origin: f.origin,
      apply: true, limit: 1, budgetMs: 250, minFreeMiB: 1, maxDatabaseMiB: 256 }))
      .toMatchObject({ state: 'ready', processed: 0, failed: 0, pruned: 0 });
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
