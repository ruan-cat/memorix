import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runRemoteCli } from '../../src/cli/remote-commands.js';
import { grantRemoteDevice } from '../../src/remote/access.js';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { runRemotePersonal } from '../../src/remote/personal.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('only adds an authorized personal preference to an explicitly enabled remote context', async () => {
  const originalExitCode = process.exitCode;
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_LLM', 'off');
  vi.stubEnv('MEMORIX_CLI_ACTOR_ID', undefined);
  vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', undefined);
  vi.stubEnv('MEMORIX_PROJECT_ROOT', undefined);
  const f = await makeRemoteMcpFixture();
  const root = mkdtempSync(join(tmpdir(), 'mx-personal-context-'));
  const config = { ...f.config, allowWrites: true, allowPersonal: true, allowPersonalContext: true };
  const remote = createRemoteMcpHandler({ ...config, timeoutMs: 5000, maxSessions: 4 });
  const oldRemote = createRemoteMcpHandler({ ...f.config, allowPersonal: true, timeoutMs: 5000, maxSessions: 4 });
  const server = createServer(remote.handle);
  const oldServer = createServer(oldRemote.handle);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  let cwd: ReturnType<typeof vi.spyOn> | undefined;
  const listen = async (s: ReturnType<typeof createServer>) => {
    await new Promise<void>((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', resolve); });
    const address = s.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    return `http://127.0.0.1:${address.port}/mcp`;
  };
  const close = async (s: ReturnType<typeof createServer>) => {
    if (s.listening) await new Promise<void>((resolve, reject) => s.close(error => error ? reject(error) : resolve()));
  };
  try {
    execFileSync('git', ['init', '-q', root], { stdio: 'pipe' });
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', f.origin], { stdio: 'pipe' });
    cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    const writer = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin, f.otherOrigin],
      personal: { personId: 'person-one', access: 'write' } });
    const reader = grantRemoteDevice(f.config.accessDir, { ...f.desktop, origins: [f.origin, f.otherOrigin],
      personal: { personId: 'person-one', access: 'read' } });
    const projectOnly = grantRemoteDevice(f.config.accessDir, { accountId: 'alice', deviceId: 'project-only', origins: [f.origin] });
    const wrongProject = grantRemoteDevice(f.config.accessDir, { accountId: 'alice', deviceId: 'other-project',
      origins: [f.otherOrigin], personal: { personId: 'person-one', access: 'read' } });
    const created = runRemotePersonal(config, writer, f.origin, { action: 'add', scope: 'user', kind: 'semantic',
      portability: 'portable', title: '周报标题', content: '周报标题默认使用「小步快跑」，用户指定标题时沿用指定标题。',
      applicability: '编写周报且标题未指定时', operationId: 'synthetic-weekly-title' });
    expect(created).toMatchObject({ ok: true, action: 'add', memory: { state: 'qualified' } });
    if (!created.ok || created.action !== 'add') throw new Error('Synthetic write failed');
    const ref = `durable:${created.memory.id}`;
    const endpoint = await listen(server);
    const oldEndpoint = await listen(oldServer);
    const legacy = { endpoint, credential: reader };
    const enabled = { ...legacy, personalContext: true };
    const task = '给本周的周报拟一个标题，简短一些。';
    const exception = '本周周报标题指定为松果，把它原样交给我。';
    const run = async (profile: typeof enabled | typeof legacy, ...args: string[]) => {
      log.mockClear();
      await runRemoteCli(profile, ['context', ...args, '--refresh', 'never']);
      expect(log).toHaveBeenCalledTimes(1);
      return String(log.mock.calls[0][0]);
    };

    log.mockClear();
    await runRemoteCli(enabled, ['memory', 'long-term', 'capabilities', '--json']);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ personal: { context: true } });
    log.mockClear();
    await runRemoteCli({ endpoint: oldEndpoint, credential: reader }, ['memory', 'long-term', 'capabilities', '--json']);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ personal: { context: false } });

    const previous = JSON.parse(await run(legacy, task, '--brief-json'));
    expect(previous.remote).not.toHaveProperty('personal');
    expect(previous.brief).not.toContain(ref);
    expect(previous.brief).not.toContain('小步快跑');

    const brief = JSON.parse(await run(enabled, task, '--brief-json'));
    expect(brief).toMatchObject({ schemaVersion: '1', remote: { personal: { enabled: true, mode: 'lexical', delivered: 1 } } });
    expect(brief.brief).toContain(ref);
    expect(brief.brief).toContain('小步快跑');
    expect(brief.receipt.selected).toContainEqual(expect.objectContaining({ kind: 'durable-memory', id: ref }));
    expect(brief.receipt.retrieval.durable).toMatchObject({ selected: 1, delivered: 1 });
    const detailed = JSON.parse(await run(enabled, task, '--json'));
    expect(detailed.workset.prompt).toContain(ref);
    expect(detailed.workset.prompt).toContain('小步快跑');
    expect(detailed.workset.receipt.selected).toContainEqual(expect.objectContaining({ kind: 'durable-memory', id: ref }));
    const text = await run(enabled, task);
    expect(text).toContain(ref);
    expect(text).toContain('小步快跑');

    const excluded = JSON.parse(await run(enabled, exception, '--brief-json'));
    expect(excluded.brief).not.toContain(ref);
    expect(excluded.brief).not.toContain('小步快跑');
    expect(excluded.receipt.selected).not.toContainEqual(expect.objectContaining({ id: ref }));
    expect(excluded.receipt.retrieval.durable.delivered).toBe(0);

    const longTask = task + '补充背景，保持现有工作安排。'.repeat(75) + exception;
    expect(longTask.length).toBeGreaterThan(512);
    expect(longTask.length).toBeLessThanOrEqual(4096);
    const longBrief = JSON.parse(await run(enabled, longTask, '--brief-json'));
    expect(longBrief.task).toBe(longTask);
    expect(longBrief.brief).not.toContain(ref);
    expect(longBrief.brief).not.toContain('小步快跑');
    expect(longBrief.receipt.selected).not.toContainEqual(expect.objectContaining({ id: ref }));

    for (const agent of ['codex', 'claude-code']) {
      const agentBrief = JSON.parse(await run(enabled, task, '--agent', agent, '--brief-json'));
      expect(agentBrief.brief).toContain(ref);
      expect(agentBrief.receipt.selected).toContainEqual(expect.objectContaining({ kind: 'durable-memory', id: ref }));
    }

    log.mockClear();
    await expect(runRemoteCli(enabled, ['context', '周'.repeat(4097), '--brief-json', '--refresh', 'never'])).rejects.toThrow();
    expect(log).not.toHaveBeenCalled();

    for (const selected of [
      { endpoint, credential: projectOnly, personalContext: true },
      { endpoint, credential: wrongProject, personalContext: true },
      { endpoint: oldEndpoint, credential: reader, personalContext: true },
    ]) {
      log.mockClear();
      await expect(runRemoteCli(selected, ['context', task, '--brief-json', '--refresh', 'never'])).rejects.toThrow();
      expect(log).not.toHaveBeenCalled();
    }
    await close(server);
    log.mockClear();
    await expect(runRemoteCli(enabled, ['context', task, '--brief-json', '--refresh', 'never'])).rejects.toThrow();
    expect(log).not.toHaveBeenCalled();
  } finally {
    cwd?.mockRestore();
    log.mockRestore();
    error.mockRestore();
    process.exitCode = originalExitCode;
    await close(server);
    await close(oldServer);
    await remote.close();
    await oldRemote.close();
    f.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    vi.unstubAllEnvs();
  }
});
