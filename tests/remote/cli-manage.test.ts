import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runRemoteCli } from '../../src/cli/remote-commands.js';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { runRemoteOperation } from '../../src/remote/write.js';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('browses and inspects only authorized active project memories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mx-manage-cli-'));
  const home = join(root, 'home'), project = join(root, 'project'), otherProject = join(root, 'other');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_CLI_ACTOR_ID', undefined);
  vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', undefined);
  vi.stubEnv('MEMORIX_PROJECT_ROOT', undefined);
  const f = await makeRemoteMcpFixture();
  const remote = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4 });
  const server = createServer(remote.handle);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  let cwd: ReturnType<typeof vi.spyOn> | undefined;
  try {
    for (const [dir, origin] of [[project, f.origin], [otherProject, f.otherOrigin]]) {
      execFileSync('git', ['init', '-q', dir], { stdio: 'pipe' });
      execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin], { stdio: 'pipe' });
    }
    cwd = vi.spyOn(process, 'cwd').mockReturnValue(project);
    const credential = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin, f.otherOrigin], writeOrigins: [f.origin],
    });
    const seeded = runRemoteOperation(f.config, credential, f.origin, {
      action: 'store', operationId: 'manage-fixture', topicKey: 'manage-second',
      title: 'Second synthetic entry', narrative: 'Second project entry', entityName: 'catalog',
      type: 'decision', facts: [], concepts: [],
    });
    expect(seeded).toMatchObject({ ok: true });
    const inactive = runRemoteOperation(f.config, credential, f.origin, {
      action: 'store', operationId: 'manage-inactive', topicKey: 'manage-inactive',
      title: 'Archived synthetic entry', narrative: 'Archived project entry', entityName: 'catalog',
      type: 'decision', facts: [], concepts: [],
    });
    assert(inactive.ok && 'receipt' in inactive);
    const inactiveId = inactive.receipt.changes[0].id;
    expect(runRemoteOperation(f.config, credential, f.origin, {
      action: 'archive', operationId: 'manage-archive', ids: [inactiveId],
    })).toMatchObject({ ok: true });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const profile = { endpoint: `http://127.0.0.1:${address.port}/mcp`, credential };
    const run = async (...args: string[]) => {
      log.mockClear();
      await runRemoteCli(profile, ['memory', 'manage', ...args]);
      expect(log).toHaveBeenCalledTimes(1);
      return String(log.mock.calls[0][0]);
    };
    const list = JSON.parse(await run('--json'));
    expect(list).toMatchObject({ scope: 'project', projectId: 'library/catalog', limit: 20, hasMore: false, readOnly: true });
    expect(list.entries).toEqual(expect.arrayContaining([expect.objectContaining({ id: f.id, title: 'Birch 青岚书屋' })]));
    expect(list.entries.map((entry: { id: number }) => entry.id)).not.toContain(f.otherId);
    expect(list.entries.map((entry: { id: number }) => entry.id)).not.toContain(inactiveId);
    const limited = JSON.parse(await run('--limit', '1', '--json'));
    expect(limited).toMatchObject({ scope: 'project', limit: 1, hasMore: true, readOnly: true });
    expect(limited.entries).toHaveLength(1);
    const detail = JSON.parse(await run('--id', String(f.id), '--json'));
    expect(detail).toMatchObject({
      scope: 'project', projectId: 'library/catalog', readOnly: true,
      document: { observationId: f.id, narrative: 'second branch' },
      retention: { currentBody: 'retained', physicalDelete: false, remoteRestore: false },
    });
    expect(detail.revisions.map((row: { revision: number; narrative: string }) => [row.revision, row.narrative]))
      .toEqual([[1, 'first branch'], [2, 'second branch']]);
    const text = await run();
    expect(text).toContain('Birch');
    expect(text).toContain(String(f.id));
    expect(text).toMatch(/--id|detail|详情/i);
    expect(text).toMatch(/history|历史/i);
    vi.stubEnv('MEMORIX_PROJECT_ROOT', otherProject);
    const other = JSON.parse(await run('--json'));
    expect(other).toMatchObject({ scope: 'project', projectId: 'archive/catalog', readOnly: true });
    expect(other.entries.map((entry: { id: number }) => entry.id)).toEqual([f.otherId]);
    vi.stubEnv('MEMORIX_PROJECT_ROOT', undefined);
    for (const args of [
      ['--all'], ['--id', String(f.id), '--limit', '1'], ['--id', '0'], ['--id', '1x'],
      ['--limit', '0'], ['--limit', '51'], ['--limit', '1.5'], ['--unknown'], ['unexpected'],
      ['--id', String(f.otherId)], ['--id', String(inactiveId)], ['--scope', 'personal'],
    ]) {
      log.mockClear();
      await expect(runRemoteCli(profile, ['memory', 'manage', ...args, '--json'])).rejects.toThrow();
      expect(log).not.toHaveBeenCalled();
    }
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    log.mockClear();
    await expect(runRemoteCli(profile, ['memory', 'manage', '--json'])).rejects.toThrow();
    await expect(runRemoteCli(profile, ['memory', 'manage', '--id', String(f.id), '--json'])).rejects.toThrow();
    expect(log).not.toHaveBeenCalled();
  } finally {
    cwd?.mockRestore();
    log.mockRestore();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await remote.close();
    f.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    vi.unstubAllEnvs();
  }
});
