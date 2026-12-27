import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createGitMemoryAnchor, createMemoryClient } from '../../src/sdk.js';
import { readRemoteProject, registerRemoteProject, grantRemoteDevice } from '../../src/remote-reader.js';
import { prepareReaderSnapshot } from './snapshot.js';

it('filters private current records and inaccessible historical snapshots', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mx-visibility-'));
  const seedDir = join(root, 'seed');
  const accessDir = join(root, 'access');
  const origin = 'https://forge.invalid/team/catalog';
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  let db: DatabaseSync | undefined;
  try {
    const client = await createMemoryClient({ anchor: createGitMemoryAnchor({ id: 'archive/catalog', rootPath: seedDir }), dataDir: seedDir, silent: true });
    let id: number;
    let otherId: number;
    try {
      const input = (topicKey: string, narrative: string) => ({
        type: 'decision' as const, entityName: 'forest', topicKey,
        title: '青岚书屋', narrative, sourceDetail: 'explicit' as const,
      });
      otherId = (await client.store(input('other-topic', 'unaffected'))).observation.id;
      id = (await client.store(input('main-topic', 'first'))).observation.id;
      await client.store(input('main-topic', 'second'));
    } finally {
      await client.close();
    }
    const dataDir = await prepareReaderSnapshot(seedDir);
    registerRemoteProject(accessDir, { accountId: 'alice', origin, projectId: 'archive/catalog' });
    const credential = grantRemoteDevice(accessDir, { accountId: 'alice', deviceId: 'laptop', origins: [origin] });
    const read = (body: unknown) => readRemoteProject({ dataDir, accessDir }, credential, body);
    const history = { action: 'history', origin, id };
    const get = { action: 'get', origin, id };
    const search = { action: 'search', origin, query: '青岚书屋', limit: 1 };
    expect(read(history)).toMatchObject({ ok: true, data: [{ id, revision: 1 }, { id, revision: 2 }] });

    db = new DatabaseSync(join(dataDir, 'memorix.db'));
    const row = db.prepare('SELECT snapshot_json FROM observation_revisions WHERE observation_id=? AND revision=1').get(id);
    if (!row || typeof row.snapshot_json !== 'string') throw new Error('Missing synthetic revision');
    const original = row.snapshot_json;
    const snapshot = JSON.parse(original);
    const updateSnapshot = db.prepare('UPDATE observation_revisions SET snapshot_json=? WHERE observation_id=? AND revision=1');
    for (const change of [
      { visibility: 'personal' }, { visibility: 'team' }, { sharedWithAgentIds: ['peer'] },
      { sharedWithAgentIds: 'broken' }, { projectId: 'unrelated/name' }, { topicKey: 'other-topic' },
      { admissionState: 'candidate' }, { validUntil: '2001-01-01T00:00:00Z' },
      { status: 'resolved' }, { valueCategory: 'ephemeral' },
    ]) {
      try {
        updateSnapshot.run(JSON.stringify({ ...snapshot, ...change }), id);
        expect(read(history)).toMatchObject({ ok: true, data: [{ id, revision: 2 }] });
      } finally {
        updateSnapshot.run(original, id);
      }
    }

    const cases = [
      ['visibility', 'personal'], ['visibility', 'team'], ['visibility', 'invalid'], ['sharedWithAgentIds', '["peer"]'],
      ['sharedWithAgentIds', 'broken'], ['supersededBy', otherId], ['status', 'resolved'],
      ['validFrom', 'invalid'], ['validUntil', '2001-01-01T00:00:00Z'],
      ['admissionState', 'candidate'], ['admissionState', 'ephemeral'], ['valueCategory', 'ephemeral'],
      ['entityName', 'companion'], ['topicKey', 'companion/v1/peer'],
    ] as const;
    for (const [column, value] of cases) {
      const current = db.prepare(`SELECT ${column} FROM observations WHERE id=?`).get(id);
      if (!current) throw new Error('Missing synthetic observation');
      const update = db.prepare(`UPDATE observations SET ${column}=? WHERE id=?`);
      try {
        update.run(value, id);
        expect(read(get), column).toMatchObject({ ok: true, data: null });
        expect(read(history), column).toMatchObject({ ok: true, data: [] });
        expect(read(search), column).toMatchObject({ ok: true, data: [{ id: otherId }] });
      } finally {
        update.run(current[column] as string | number | null, id);
      }
    }
  } finally {
    db?.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
