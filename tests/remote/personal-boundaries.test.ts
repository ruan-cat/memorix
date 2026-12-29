import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { createGitMemoryAnchor, createMemoryClient } from '../../src/sdk.js';
import { grantRemoteDevice, registerRemoteProject } from '../../src/remote/access.js';
import { runRemotePersonal, runRemotePersonalContext } from '../../src/remote/personal.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('keeps personal views and receipts scoped after a permission change across same-named identities', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const config = { ...f.config, allowPersonal: true, allowPersonalContext: true, allowWrites: true };
  const thirdOrigin = 'https://peer.example.invalid/other/catalog.git';
  const task = '给本周的周报拟一个标题，简短一些。';
  try {
    const client = await createMemoryClient({
      anchor: createGitMemoryAnchor({ id: 'other/catalog', rootPath: f.config.dataDir }),
      dataDir: f.config.dataDir, silent: true,
    });
    try {
      await client.store({ type: 'decision', entityName: 'catalog', topicKey: 'branch',
        title: 'Synthetic project', narrative: 'Synthetic project context', facts: [], sourceDetail: 'explicit' });
    } finally {
      await client.close();
    }
    // The SDK reopens the standalone fixture in WAL mode. Prepare it again after seeding.
    const prepared = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
    try {
      expect(prepared.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode).toBe('delete');
    } finally { prepared.close(); }
    registerRemoteProject(f.config.accessDir, { accountId: 'bob', origin: thirdOrigin, projectId: 'other/catalog' });
    const device = { accountId: 'alice', deviceId: 'shared-device' };
    const writer = grantRemoteDevice(f.config.accessDir, {
      ...device, origins: [f.origin, f.otherOrigin], personal: { personId: 'same-person', access: 'write' },
    });
    const other = grantRemoteDevice(f.config.accessDir, {
      accountId: 'bob', deviceId: 'shared-device', origins: [thirdOrigin],
      personal: { personId: 'same-person', access: 'write' },
    });
    const projectOnly = grantRemoteDevice(f.config.accessDir, {
      accountId: 'alice', deviceId: 'project-only', origins: [f.origin],
    });
    const add = (operationId: string, portability: 'portable' | 'project-bound', content: string) => ({
      action: 'add', operationId, agent: 'same-agent', scope: 'user', kind: 'semantic', portability,
      title: '周报标题', content, applicability: '编写周报且标题未指定时',
    });
    const portableRequest = add('boundary-portable', 'portable', '周报标题使用星桥42');
    const boundRequest = add('boundary-bound', 'project-bound', '周报标题使用松林43');
    const portable = runRemotePersonal(config, writer, f.origin, portableRequest);
    const bound = runRemotePersonal(config, writer, f.origin, boundRequest);
    const otherMemory = runRemotePersonal(config, other, thirdOrigin, add('boundary-other', 'portable', '周报标题使用云舟44'));
    if (!portable.ok || portable.action !== 'add' || !bound.ok || bound.action !== 'add' ||
        !otherMemory.ok || otherMemory.action !== 'add') throw new Error('Synthetic setup failed');
    expect(portable.memory.state).toBe('qualified');
    expect(bound.memory.state).toBe('qualified');
    expect(otherMemory.memory.state).toBe('qualified');

    const reader = grantRemoteDevice(f.config.accessDir, {
      ...device, origins: [f.origin, f.otherOrigin], personal: { personId: 'same-person', access: 'read' },
    });
    expect(runRemotePersonal(config, writer, f.origin, { action: 'show', id: portable.memory.id }))
      .toMatchObject({ ok: false, code: 'forbidden' });
    expect(runRemotePersonal(config, reader, f.otherOrigin, { action: 'show', id: portable.memory.id }))
      .toMatchObject({ ok: true, memory: { id: portable.memory.id } });
    expect(runRemotePersonal(config, reader, f.origin, { action: 'show', id: bound.memory.id }))
      .toMatchObject({ ok: true, memory: { id: bound.memory.id }, events: expect.any(Array) });
    expect(runRemotePersonal(config, reader, f.otherOrigin, { action: 'show', id: bound.memory.id }))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(runRemotePersonal(config, reader, f.origin, { action: 'operation', operationId: portableRequest.operationId }))
      .toMatchObject({ ok: true, replayed: true, receipt: portable.receipt });
    expect(runRemotePersonal(config, reader, f.origin, { action: 'operation', operationId: boundRequest.operationId }))
      .toMatchObject({ ok: true, replayed: true, receipt: bound.receipt });
    expect(runRemotePersonal(config, reader, f.otherOrigin, { action: 'operation', operationId: boundRequest.operationId }))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(runRemotePersonal(config, reader, f.origin, portableRequest)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(runRemotePersonal(config, other, thirdOrigin, { action: 'show', id: portable.memory.id }))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(runRemotePersonal(config, other, thirdOrigin, { action: 'operation', operationId: portableRequest.operationId }))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(runRemotePersonal(config, projectOnly, f.origin, { action: 'show', id: portable.memory.id }))
      .toMatchObject({ ok: false, code: 'forbidden' });
    expect(runRemotePersonal(config, other, thirdOrigin, { action: 'list' }))
      .toMatchObject({ ok: true, memories: [{ memory: { id: otherMemory.memory.id } }] });

    const view = runRemotePersonalContext(config, reader, f.otherOrigin, { task });
    const otherView = runRemotePersonalContext(config, other, thirdOrigin, { task });
    if (!view.ok || !otherView.ok) throw new Error('Synthetic context failed');
    expect(view.selection.items.map(item => item.id)).toEqual([portable.memory.id]);
    expect(otherView.selection.items.map(item => item.id)).toEqual([otherMemory.memory.id]);
    expect(runRemotePersonalContext(config, projectOnly, f.origin, { task }))
      .toMatchObject({ ok: false, code: 'forbidden' });
    const restored = grantRemoteDevice(f.config.accessDir, {
      ...device, origins: [f.origin, f.otherOrigin], personal: { personId: 'same-person', access: 'write' },
    });
    expect(runRemotePersonal(config, restored, f.origin, portableRequest))
      .toMatchObject({ ok: true, replayed: true, receipt: portable.receipt, memory: { id: portable.memory.id } });
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
