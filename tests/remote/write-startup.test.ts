import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { assertWritableSnapshot } from '../../src/remote/database.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('recovers an interrupted DELETE journal before opening a read-only snapshot', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const root = mkdtempSync(join(tmpdir(), 'mx-crash-recovery-'));
  try {
    const file = join(root, 'memorix.db');
    copyFileSync(join(f.config.dataDir, 'memorix.db'), file);
    const beforeDb = new DatabaseSync(file, { readOnly: true });
    const before = beforeDb.prepare('SELECT id, narrative FROM observations ORDER BY id').all();
    beforeDb.close();
    const script = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA journal_mode=DELETE; PRAGMA cache_size=5; PRAGMA cache_spill=ON; BEGIN IMMEDIATE');
      db.exec("UPDATE observations SET narrative='uncommitted change'");
      db.exec('CREATE TABLE synthetic_uncommitted (value BLOB)');
      const insert = db.prepare('INSERT INTO synthetic_uncommitted VALUES (randomblob(4096))');
      for (let i = 0; i < 300; i++) insert.run();
      process.exit(73);
    `;
    const child = spawnSync(process.execPath, ['-e', script, file], { encoding: 'utf8' });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(73);
    expect(existsSync(file + '-journal')).toBe(true);
    expect(statSync(file + '-journal').size).toBeGreaterThan(0);
    assertWritableSnapshot(file);
    const afterDb = new DatabaseSync(file, { readOnly: true });
    try {
      expect(afterDb.prepare('SELECT id, narrative FROM observations ORDER BY id').all()).toEqual(before);
      expect(afterDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='synthetic_uncommitted'").get()).toBeUndefined();
    } finally { afterDb.close(); }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    f.cleanup();
    vi.unstubAllEnvs();
  }
});

it('rejects missing, empty and WAL files without creating sidecars', () => {
  const root = mkdtempSync(join(tmpdir(), 'mx-invalid-snapshot-'));
  try {
    const empty = join(root, 'empty.db');
    const missing = join(root, 'missing.db');
    const wal = join(root, 'wal.db');
    writeFileSync(empty, '');
    const db = new DatabaseSync(wal);
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE synthetic (id INTEGER)');
    } finally { db.close(); }
    for (const file of [empty, missing, wal]) {
      const before = readdirSync(root).sort();
      expect(() => assertWritableSnapshot(file)).toThrow();
      expect(readdirSync(root).sort()).toEqual(before);
    }
    expect(existsSync(missing)).toBe(false);
    expect(statSync(empty).size).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
