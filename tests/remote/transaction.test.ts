import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { initializeObservationLexicalIndex, rebuildObservationLexicalIndex } from '../../src/store/sqlite-fts.js';
import { enqueueMaintenanceInTransaction, rowToObs, writeObservationInTransaction } from '../../src/store/sqlite-store.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

describe('transaction-owned observation writes', () => {
  it('rolls back observation, history, maintenance and FTS together, then commits once', async () => {
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    const f = await makeRemoteMcpFixture();
    const root = mkdtempSync(join(tmpdir(), 'mx-transaction-'));
    let db: DatabaseSync | undefined;
    try {
      const file = join(root, 'memorix.db');
      copyFileSync(join(f.config.dataDir, 'memorix.db'), file);
      db = new DatabaseSync(file);
      expect(initializeObservationLexicalIndex(db)).toBe(true);
      expect(rebuildObservationLexicalIndex(db)).toBe(true);
      const originalRow = db.prepare('SELECT * FROM observations WHERE id = ?').get(f.id)!;
      const original = rowToObs(originalRow);
      const next = { ...original, narrative: 'transactionuniqueword', revisionCount: (original.revisionCount ?? 1) + 1 };
      const history = () => db!.prepare('SELECT revision, snapshot_json FROM observation_revisions WHERE observation_id = ? ORDER BY revision').all(f.id);
      const jobs = () => db!.prepare('SELECT kind, dedupe_key, payload_json FROM maintenance_jobs WHERE project_id = ? AND dedupe_key = ?').all(original.projectId, 'transaction-test');
      const matches = () => db!.prepare('SELECT rowid FROM observations_fts WHERE observations_fts MATCH ? AND rowid = ?').all('transactionuniqueword', f.id);
      const row = () => db!.prepare('SELECT narrative, revisionCount FROM observations WHERE id = ?').get(f.id);
      const before = { row: row(), history: history(), jobs: jobs(), matches: matches() };
      expect(before.jobs).toHaveLength(0);
      expect(before.matches).toHaveLength(0);
      const write = () => {
        writeObservationInTransaction(db, next);
        enqueueMaintenanceInTransaction(db, {
          projectId: original.projectId, kind: 'observation-project', dedupeKey: 'transaction-test', payload: { observationId: f.id },
        });
      };

      db.exec('BEGIN IMMEDIATE');
      write();
      expect(row()).toMatchObject({ narrative: next.narrative, revisionCount: next.revisionCount });
      expect(history()).toHaveLength(before.history.length + 1);
      expect(history().at(-1)).toMatchObject({ revision: original.revisionCount });
      expect(jobs()).toHaveLength(1);
      expect(matches()).toHaveLength(1);
      db.exec('ROLLBACK');
      expect({ row: row(), history: history(), jobs: jobs(), matches: matches() }).toEqual(before);

      db.exec('BEGIN IMMEDIATE');
      write();
      db.exec('COMMIT');
      expect(row()).toMatchObject({ narrative: next.narrative, revisionCount: next.revisionCount });
      expect(history()).toHaveLength(before.history.length + 1);
      const prior = history().at(-1) as { revision: number; snapshot_json: string };
      expect(prior.revision).toBe(original.revisionCount);
      expect(JSON.parse(prior.snapshot_json)).toMatchObject({ narrative: original.narrative });
      expect(jobs()).toHaveLength(1);
      expect(matches()).toHaveLength(1);
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true });
      await f.cleanup();
      vi.unstubAllEnvs();
    }
  });
});
