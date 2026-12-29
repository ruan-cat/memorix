import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runRemoteCli } from '../../src/cli/remote-commands.js';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('runs remote CLI reads with project isolation and refuses unsupported operations', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_CLI_ACTOR_ID', undefined);
  vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', undefined);
  vi.stubEnv('MEMORIX_PROJECT_ROOT', undefined);
  const f = await makeRemoteMcpFixture();
  const root = mkdtempSync(join(tmpdir(), 'mx-remote-cli-'));
  const remote = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4 });
  const server = createServer(remote.handle);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  let cwd: ReturnType<typeof vi.spyOn> | undefined;
  try {
    execFileSync('git', ['init', '-q', root], { stdio: 'pipe' });
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', f.origin], { stdio: 'pipe' });
    cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const profile = { endpoint: `http://127.0.0.1:${address.port}/mcp`, credential: f.credential };
    const run = async (...argv: string[]) => {
      log.mockClear();
      await runRemoteCli(profile, argv);
      expect(log).toHaveBeenCalledTimes(1);
      return JSON.parse(String(log.mock.calls[0][0]));
    };
    const shortcut = await run('search', '--query', 'Birch', '--quality', 'fast', '--json');
    expect(shortcut.entries).toEqual([expect.objectContaining({ id: f.id })]);
    expect(shortcut.retrieval).toMatchObject({ quality: 'fast' });
    const full = await run('memory', 'search', '--query', 'Birch', '--quality', 'thorough', '--json');
    expect(full.entries).toEqual([expect.objectContaining({ id: f.id })]);
    expect(full.retrieval).toMatchObject({ quality: 'thorough' });
    const explicit = await run('memory', 'search', '--visibility', 'project', '--query', 'Birch', '--json');
    expect(explicit.entries).toEqual([expect.objectContaining({ id: f.id })]);
    log.mockClear();
    for (const args of [
      ['assistant', '--profile', 'personal'],
      ['memory', 'privacy'],
      ['knowledge', 'compile'],
      ['search', '--query', 'Birch', '--visibility', 'team'],
      ['memory', 'search', '--query', 'Birch', '--visibility', 'personal'],
      ['memory', 'detail', '--id', String(f.id), '--owner-id', 'same-agent'],
      ['memory', 'history', '--id', String(f.id), '--scope', 'team'],
      ['context', '--task', 'Birch', '--visibility', 'personal'],
    ]) {
      await expect(runRemoteCli(profile, [...args, '--json'])).rejects.toMatchObject({ code: 'unsupported' });
    }
    expect(log).not.toHaveBeenCalled();
    const detail = await run('memory', 'detail', '--ids', `${f.id},${f.otherId}`, '--json');
    expect(detail.documents).toEqual([expect.objectContaining({ observationId: f.id, narrative: 'second branch' })]);
    const topic = await run('memory', 'detail', '--topic-key', 'branch', '--json');
    expect(topic.documents).toEqual([expect.objectContaining({ observationId: f.id })]);
    const brief = await run('context', '--task', 'Birch', '--brief-json', '--refresh', 'never');
    expect(brief).toMatchObject({ schemaVersion: '1', task: 'Birch' });
    expect(brief.brief).toContain('Birch');
    const context = await run('context', '--task', 'Birch', '--json');
    expect(context.project.id).toBe('library/catalog');
    expect(JSON.stringify(context)).toContain('second branch');
    const otherRoot = join(root, 'other');
    execFileSync('git', ['init', '-q', otherRoot], { stdio: 'pipe' });
    execFileSync('git', ['-C', otherRoot, 'remote', 'add', 'origin', f.otherOrigin], { stdio: 'pipe' });
    vi.stubEnv('MEMORIX_PROJECT_ROOT', otherRoot);
    const fromEnv = await run('memory', 'search', 'Birch', '--json');
    expect(fromEnv.project.id).toBe('archive/catalog');
    expect(fromEnv.entries.map((entry: { id: number }) => entry.id)).toEqual([f.otherId]);
    vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', root);
    expect((await run('search', 'Birch', '--json')).project.id).toBe('library/catalog');
    const longTask = 'Birch ' + '继续'.repeat(300);
    const bounded = await run('context', '--task', longTask, '--refresh', 'auto', '--agent', 'codex', '--brief-json');
    expect(bounded.task).toBe(longTask);
    expect(bounded.remote).toMatchObject({ agent: 'codex', workflows: 'unavailable', queryTruncated: true });
    expect(bounded.brief).toContain('second branch');
    await expect(runRemoteCli(profile, ['memory', 'detail', '--id', `obs:${f.id}@archive/catalog`, '--json']))
      .rejects.toThrow();
    await expect(runRemoteCli(profile, ['memory', 'detail', '--id', String(f.otherId), '--json']))
      .rejects.toThrow();
    await expect(runRemoteCli(profile, ['memory', 'store', '--title', 'write'])).rejects.toThrow();
    await expect(runRemoteCli(profile, ['context', '--refresh', 'always'])).rejects.toThrow();
    await expect(runRemoteCli(profile, ['search', '--query', 'Birch', '--scope', 'global'])).rejects.toThrow();
    await expect(runRemoteCli(profile, ['search', '--query', 'Birch', '--quality', 'invalid'])).rejects.toThrow();
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    log.mockClear();
    await expect(runRemoteCli(profile, ['search', '--query', 'Birch', '--json'])).rejects.toThrow();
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
