import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createGitMemoryAnchor, createMemoryClient, type MemoryClient } from '../../src/sdk.js';
import { readRemoteProject, registerRemoteProject, grantRemoteDevice } from '../../src/remote-reader.js';
import { prepareReaderSnapshot } from './snapshot.js';

it('reads only the registered Git project and denies ambiguous aliases', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mx-reader-'));
  const seedDir = join(root, 'seed');
  const accessDir = join(root, 'access');
  const origin = 'https://forge.invalid/team/catalog';
  const clients: MemoryClient[] = [];
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  try {
    const open = async (id: string) => {
      const client = await createMemoryClient({ anchor: createGitMemoryAnchor({ id, rootPath: seedDir }), dataDir: seedDir, silent: true });
      clients.push(client);
      return client;
    };
    const input = (narrative: string) => ({
      type: 'decision' as const, entityName: 'forest', topicKey: 'branch',
      title: 'Birch forest 青岚书屋', narrative, sourceDetail: 'explicit' as const,
    });
    const first = await open('archive/catalog');
    const { id } = (await first.store(input('first branch'))).observation;
    await first.store(input('second branch'));
    await first.close();
    const other = await open('external/catalog');
    const otherId = (await other.store(input('external branch'))).observation.id;
    await other.close();

    const dataDir = await prepareReaderSnapshot(seedDir);
    registerRemoteProject(accessDir, { accountId: 'alice', origin, projectId: 'archive/catalog' });
    const credential = grantRemoteDevice(accessDir, { accountId: 'alice', deviceId: 'laptop', origins: [origin] });
    const read = (body: unknown) => readRemoteProject({ dataDir, accessDir }, credential, body);
    const bind = { action: 'bind', origin: 'git@forge.invalid:team/catalog.git' };
    const search = { action: 'search', origin, query: 'birch' };
    const chineseSearch = { action: 'search', origin, query: '青岚书屋' };
    const get = { action: 'get', origin, id };
    const history = { action: 'history', origin, id };
    expect(read(bind)).toMatchObject({ ok: true, binding: { projectId: 'archive/catalog', kind: 'git', mode: 'read-only', capabilities: { write: false, git: false, files: false, global: false, vectors: false } } });
    expect(read(search)).toMatchObject({ ok: true, data: [{ id, narrative: 'second branch' }], retrieval: { mode: 'fts' } });
    expect(read(chineseSearch)).toMatchObject({ ok: true, data: [{ id, narrative: 'second branch' }], retrieval: { mode: 'literal' } });
    expect(read(get)).toMatchObject({ ok: true, data: { id, narrative: 'second branch' } });
    expect(read(history)).toMatchObject({ ok: true, data: [{ id, revision: 1, narrative: 'first branch' }, { id, revision: 2, narrative: 'second branch' }] });
    expect(read({ ...get, id: otherId })).toMatchObject({ ok: true, data: null });
    expect(read({ ...history, id: otherId })).toMatchObject({ ok: true, data: [] });
    expect(read({ ...get, id: otherId })).toEqual(read({ ...get, id: otherId + 1000 }));
    expect(read({ ...history, id: otherId })).toEqual(read({ ...history, id: otherId + 1000 }));

    writeFileSync(join(dataDir, '.project-aliases.json'), JSON.stringify({ version: 1, groups: [{ canonical: 'archive/catalog', aliases: ['archive/catalog', 'external/catalog'] }] }));
    for (const request of [bind, search, chineseSearch, get, history]) {
      expect(read(request)).toMatchObject({ ok: false, code: 'denied' });
    }
    expect(read({ action: 'bind', origin: 'https://other.invalid/team/catalog' })).toMatchObject({ ok: false, code: 'denied' });
  } finally {
    for (const client of clients) await client.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
