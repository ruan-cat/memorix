import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { grantRemoteDevice, readRemoteProject, registerRemoteProject } from '../../src/remote-reader.js';

it('avoids WAL side effects and rejects incomplete schemas before binding', () => {
  const root = mkdtempSync(join(tmpdir(), 'mx-storage-'));
  const dataDir = join(root, 'data');
  const accessDir = join(root, 'access');
  const origin = 'https://forge.invalid/legacy/card';
  const path = join(dataDir, 'memorix.db');
  let operator: DatabaseSync | undefined;
  try {
    mkdirSync(dataDir);
    registerRemoteProject(accessDir, { accountId: 'alice', origin, projectId: 'legacy/card' });
    const credential = grantRemoteDevice(accessDir, { accountId: 'alice', deviceId: 'laptop', origins: [origin] });
    const read = (body: unknown) => readRemoteProject({ dataDir, accessDir }, credential, body);
    const bind = { action: 'bind', origin };
    const search = { action: 'search', origin, query: 'birch' };
    const get = { action: 'get', origin, id: 1 };
    const history = { action: 'history', origin, id: 1 };
    const inventory = () => Object.fromEntries(readdirSync(dataDir).sort().map(name => [name, createHash('sha256').update(readFileSync(join(dataDir, name))).digest('hex')]));
    const unavailable = { ok: false, code: 'unavailable' };

    const blank = inventory();
    expect(read(bind)).toEqual(unavailable);
    expect(inventory()).toEqual(blank);

    operator = new DatabaseSync(path);
    operator.exec(`
      PRAGMA journal_mode=DELETE;
      CREATE TABLE observations (id INTEGER PRIMARY KEY, entityName TEXT, title TEXT, narrative TEXT, projectId TEXT, topicKey TEXT, revisionCount INTEGER, status TEXT, supersededBy INTEGER, validFrom TEXT, validUntil TEXT, visibility TEXT, sharedWithAgentIds TEXT, admissionState TEXT, valueCategory TEXT);
      CREATE TABLE observation_revisions (observation_id INTEGER, project_id TEXT, revision INTEGER, revision_at TEXT, snapshot_json TEXT);
      INSERT INTO observations (id, entityName, title, narrative, projectId, topicKey, revisionCount, status) VALUES (1, 'catalog', 'Birch', 'first', 'legacy/card', 'prep', 1, 'active');
    `);
    operator.close();
    operator = undefined;
    const valid = inventory();
    expect(read(bind)).toMatchObject({ ok: true, binding: { projectId: 'legacy/card' } });
    expect(read(search)).toMatchObject({ ok: true, data: [{ id: 1 }], retrieval: { mode: 'literal' } });
    expect(inventory()).toEqual(valid);

    operator = new DatabaseSync(path);
    expect(operator.prepare('PRAGMA journal_mode=WAL').get()).toMatchObject({ journal_mode: 'wal' });
    operator.prepare('SELECT 1 FROM observations').get();
    const writable = inventory();
    expect(read(bind)).toEqual(unavailable);
    expect(inventory()).toEqual(writable);
    operator.close();
    operator = undefined;
    expect(existsSync(path + '-wal')).toBe(false);
    expect(existsSync(path + '-shm')).toBe(false);
    const wal = inventory();
    for (const request of [bind, search, get, history]) expect(read(request)).toEqual(unavailable);
    expect(inventory()).toEqual(wal);

    operator = new DatabaseSync(path);
    expect(operator.prepare('PRAGMA journal_mode=DELETE').get()).toMatchObject({ journal_mode: 'delete' });
    operator.exec('DROP TABLE observation_revisions');
    operator.close();
    operator = undefined;
    const incomplete = inventory();
    expect(read(bind)).toEqual(unavailable);
    expect(inventory()).toEqual(incomplete);
  } finally {
    operator?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
