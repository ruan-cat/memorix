import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runRemoteCli } from '../../src/cli/remote-commands.js';

it('reports uncertain and rejected writes without exposing server diagnostics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mx-cli-errors-'));
  const originalExit = process.exitCode;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  let cwd: ReturnType<typeof vi.spyOn> | undefined;
  const diagnostic = 'SYNTHETIC_SERVER_PRIVATE_DIAGNOSTIC';
  const profile = { endpoint: 'https://example.invalid/mcp', credential: 'synthetic-credential', write: true };
  const wrap = (structuredContent: unknown, isError = false) => ({ jsonrpc: '2.0', id: 1, result: { isError, structuredContent } });
  const receipt = {
    operationId: 'different-id', action: 'store', committedAt: '2026-01-01T00:00:00.000Z',
    changes: [{ id: 1, revisionCount: 1, status: 'active', changed: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', historyRemoved: 0 }],
    retention: { currentBody: 'retained', topicHistory: 'bounded', expiresAt: null, remoteRestore: false, physicalDelete: false },
  };
  try {
    vi.stubEnv('MEMORIX_CLI_ACTOR_ID', undefined);
    vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', undefined);
    vi.stubEnv('MEMORIX_PROJECT_ROOT', undefined);
    execFileSync('git', ['init', '-q', root], { stdio: 'pipe' });
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://forge.example.invalid/team/catalog.git'], { stdio: 'pipe' });
    cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    const run = async (fetchImpl: typeof fetch, argv: string[]) => {
      log.mockClear(); error.mockClear(); process.exitCode = 0;
      vi.stubGlobal('fetch', fetchImpl);
      await runRemoteCli(profile, argv);
      expect(log).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
      const stderr = String(error.mock.calls[0][0]);
      expect(stderr).not.toContain(diagnostic);
      return JSON.parse(stderr);
    };
    const write = ['memory', 'store', '--title', 'Synthetic', '--text', 'sample', '--topic-key', 'test', '--json'];
    const lost = await run(vi.fn().mockRejectedValue(new Error(diagnostic)), write);
    expect(lost).toMatchObject({ outcome: 'unknown', operationId: expect.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/) });
    expect(lost.retry).toContain(lost.operationId);
    const denied = await run(vi.fn().mockResolvedValue(new Response(diagnostic, { status: 403 })), [...write, '--operation-id', 'denied-op']);
    expect(denied).toMatchObject({ outcome: 'rejected', operationId: 'denied-op' });
    const absent = await run(vi.fn().mockResolvedValue(Response.json(wrap({ ok: false, code: 'not_found' }, true))), ['memory', 'operation', '--operation-id', 'missing-op', '--json']);
    expect(absent).toMatchObject({ outcome: 'not_found', operationId: 'missing-op' });
    for (const content of [
      wrap({ ok: true, projectId: 'team/catalog', receipt, replayed: false }),
      wrap({ ok: true, projectId: 'team/catalog', receipt: { ...receipt, operationId: 'wanted-op' } }),
      { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: diagnostic }] } },
    ]) {
      const invalid = await run(vi.fn().mockResolvedValue(Response.json(content)), [...write, '--operation-id', 'wanted-op']);
      expect(invalid).toMatchObject({ outcome: 'unknown', operationId: 'wanted-op' });
    }
  } finally {
    cwd?.mockRestore();
    log.mockRestore();
    error.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    process.exitCode = originalExit;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
