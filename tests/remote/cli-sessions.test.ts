import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runRemoteCli } from '../../src/cli/remote-commands.js';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { grantRemoteDevice } from '../../src/remote/access.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('runs remote CLI sessions and history across HTTPS and SSH workspaces', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_LLM', 'off');
  vi.stubEnv('MEMORIX_CLI_ACTOR_ID', undefined);
  vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', undefined);
  vi.stubEnv('MEMORIX_PROJECT_ROOT', undefined);
  const f = await makeRemoteMcpFixture();
  const root = mkdtempSync(join(tmpdir(), 'mx-cli-sessions-'));
  const remote = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4, allowWrites: true, allowSessions: true });
  const server = createServer(remote.handle);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  let cwd: ReturnType<typeof vi.spyOn> | undefined;
  try {
    const first = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
    const second = grantRemoteDevice(f.config.accessDir, { ...f.desktop, origins: [f.origin], writeOrigins: [f.origin] });
    const reader = grantRemoteDevice(f.config.accessDir, { accountId: 'alice', deviceId: 'reader', origins: [f.origin] });
    const httpsRoot = join(root, 'https');
    const sshRoot = join(root, 'ssh');
    for (const [path, origin] of [[httpsRoot, f.origin], [sshRoot, 'git@atlas.example.invalid:library/catalog.git']]) {
      execFileSync('git', ['init', '-q', path], { stdio: 'pipe' });
      execFileSync('git', ['-C', path, 'remote', 'add', 'origin', origin], { stdio: 'pipe' });
    }
    cwd = vi.spyOn(process, 'cwd').mockReturnValue(httpsRoot);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const endpoint = `http://127.0.0.1:${address.port}/mcp`;
    const profile = { endpoint, credential: first, write: true };
    const other = { endpoint, credential: second, write: true };
    const readonly = { endpoint, credential: reader };
    const run = async (selected: typeof readonly, ...argv: string[]) => {
      log.mockClear();
      await runRemoteCli(selected, argv);
      expect(log).toHaveBeenCalledTimes(1);
      return JSON.parse(String(log.mock.calls[0][0]));
    };
    const started = await run(profile, 'session', 'start', '--agent', 'codex', '--session-id', 'cli-alpha', '--json');
    expect(started).toMatchObject({ project: { id: 'library/catalog' }, session: { id: 'cli-alpha', status: 'active' }, previousContext: expect.any(String) });
    const summary = 'Synthetic session handoff';
    const ended = await run(profile, 'session', 'end', '--session-id', 'cli-alpha', '--summary', summary, '--json');
    expect(ended).toMatchObject({ project: { id: 'library/catalog' }, session: { id: 'cli-alpha', status: 'completed' } });
    cwd.mockReturnValue(sshRoot);
    const context = await run(other, 'session', 'context', '--json');
    expect(context).toMatchObject({ project: { id: 'library/catalog' }, stats: expect.any(Object),
      recent: [expect.objectContaining({ summary })], context: expect.any(String) });
    const next = await run(other, 'session', 'start', '--agent', 'codex', '--session-id', 'cli-beta', '--json');
    expect(next).toMatchObject({ project: { id: 'library/catalog' }, session: { id: 'cli-beta', status: 'active' },
      previousContext: expect.stringContaining(summary) });

    const before = await run(other, 'session', 'context', '--json');
    const resume = await run(other, 'resume', 'Birch', '--refresh', 'never', '--brief-json');
    expect(resume.brief).toContain(summary);
    expect(resume.remote).toMatchObject({ session: 'handoff', handoffTruncated: false });
    expect((await run(other, 'context', 'Birch', '--brief-json')).brief).not.toContain(summary);
    await expect(runRemoteCli(readonly, ['resume', 'Birch', '--brief-json'])).rejects.toThrow();
    await expect(runRemoteCli(readonly, ['session', 'start', '--agent', 'codex', '--session-id', 'readonly', '--json'])).rejects.toThrow();
    await expect(runRemoteCli(other, ['session', 'start', '--agent', 'codex', '--session-id', 'join', '--joinTeam', '--json'])).rejects.toThrow();
    const after = await run(other, 'session', 'context', '--json');
    expect(after.stats).toEqual(before.stats);
    expect(after.recent).toEqual(before.recent);
    const search = await run(readonly, 'search', '--query', 'Birch', '--json');
    expect(search).toMatchObject({ project: { id: 'library/catalog' }, entries: [expect.objectContaining({ id: f.id })] });
    const detail = await run(readonly, 'memory', 'detail', '--id', String(f.id), '--json');
    expect(detail.documents).toEqual([expect.objectContaining({ observationId: f.id, narrative: 'second branch' })]);
    const history = await run(readonly, 'memory', 'history', '--id', String(f.id), '--json');
    expect(history).toMatchObject({ project: { id: 'library/catalog' }, revisions: [
      expect.objectContaining({ revision: 1, narrative: 'first branch' }),
      expect.objectContaining({ revision: 2, narrative: 'second branch' }),
    ] });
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
