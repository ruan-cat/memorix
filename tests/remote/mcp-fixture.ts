import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitMemoryAnchor, createMemoryClient } from '../../src/sdk.js';
import { registerRemoteProject, grantRemoteDevice } from '../../src/remote-reader.js';
import { prepareReaderSnapshot } from './snapshot.js';

export async function makeRemoteMcpFixture() {
  const root = mkdtempSync(join(tmpdir(), 'mx-mcp-'));
  const seedDir = join(root, 'seed');
  const accessDir = join(root, 'access');
  const cleanup = () => rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  try {
    const input = (narrative: string) => ({
      type: 'decision' as const, entityName: 'catalog', topicKey: 'branch',
      title: 'Birch 青岚书屋', narrative, facts: ['AzureFact23 已核对'], sourceDetail: 'explicit' as const,
    });
    const first = await createMemoryClient({
      anchor: createGitMemoryAnchor({ id: 'library/catalog', rootPath: seedDir }), dataDir: seedDir, silent: true,
    });
    let id: number;
    try {
      id = (await first.store(input('first branch'))).observation.id;
      await first.store(input('second branch'));
    } finally {
      await first.close();
    }
    const other = await createMemoryClient({
      anchor: createGitMemoryAnchor({ id: 'archive/catalog', rootPath: seedDir }), dataDir: seedDir, silent: true,
    });
    let otherId: number;
    try {
      otherId = (await other.store(input('external branch'))).observation.id;
    } finally {
      await other.close();
    }
    const dataDir = await prepareReaderSnapshot(seedDir);
    const origin = 'https://atlas.example.invalid/library/catalog.git';
    const otherOrigin = 'https://harbor.example.invalid/library/catalog.git';
    const laptop = { accountId: 'alice', deviceId: 'laptop' };
    const desktop = { accountId: 'alice', deviceId: 'desktop' };
    registerRemoteProject(accessDir, { accountId: 'alice', origin, projectId: 'library/catalog' });
    registerRemoteProject(accessDir, { accountId: 'alice', origin: otherOrigin, projectId: 'archive/catalog' });
    const credential = grantRemoteDevice(accessDir, { ...laptop, origins: [origin, otherOrigin] });
    const otherCredential = grantRemoteDevice(accessDir, { ...desktop, origins: [origin] });
    return { config: { dataDir, accessDir }, origin, otherOrigin, laptop, desktop, credential, otherCredential, id, otherId, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
