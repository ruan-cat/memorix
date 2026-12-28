import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { runRemoteCli } from '../../src/cli/remote-commands.js';
import { personalDigest, type PersonalMutation } from '../../src/remote/personal-contract.js';
import * as transport from '../../src/cli/remote-transport.js';

const oldId = 'fa5f0b1b-2ed3-4b66-82cf-032da958ea65';
const newId = 'e65e08b9-2b3e-4af0-8d10-a1d4371405d8';
const now = '2026-01-01T00:00:00.000Z';
const profile = { endpoint: 'https://example.invalid/mcp', credential: 'a'.repeat(43), write: true };
const personal = { version: 1, read: true, write: true, context: false, binding: 'a'.repeat(64) };
const base = { ok: true, projectId: 'personal/project', personal };
const envelope = (page: unknown) => ({ jsonrpc: '2.0', id: 1, result: { structuredContent: page } });
const capabilities = () => envelope({ ...base, action: 'capabilities' });
const args = ['memory', 'long-term', 'replace', '--id', oldId, '--scope', 'user', '--portability', 'portable',
  '--title', 'Synthetic preference', '--text', 'Use the new preference.', '--reason', 'Updated', '--json'];

describe('remote personal replace CLI', () => {
  let root: string;
  let home: string;
  let exitCode: typeof process.exitCode;
  let send: MockInstance<typeof transport.postRemoteMcp>;
  let log: MockInstance<typeof console.log>;
  let error: MockInstance<typeof console.error>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mx-personal-replace-'));
    const repo = join(root, 'project');
    home = join(root, 'home');
    mkdirSync(join(home, '.memorix'), { recursive: true });
    execFileSync('git', ['init', '-q', repo], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://example.invalid/personal/project.git'], { stdio: 'pipe' });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', repo);
    vi.stubEnv('MEMORIX_CLI_ACTOR_ID', undefined);
    vi.stubEnv('MEMORIX_PROJECT_ROOT', undefined);
    vi.stubEnv('MEMORIX_DATA_DIR', join(root, 'decoy'));
    exitCode = process.exitCode;
    process.exitCode = 0;
    send = vi.spyOn(transport, 'postRemoteMcp');
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = exitCode;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const pending = () => readdirSync(join(home, '.memorix', 'remote-personal-pending'));
  const reply = (request: Record<string, unknown>, changes: Record<string, unknown> = {}, memoryId = newId) => {
    const memory = { id: memoryId, scope: 'user', kind: 'semantic', portability: 'portable', title: 'Synthetic preference',
      content: 'Use the new preference.', facts: [], tags: [], state: 'qualified', createdAt: now, updatedAt: now, origin: 'manual' };
    const receipt = { action: 'replace', id: newId, replaces: oldId, operationId: request.operationId,
      state: 'qualified', committedAt: now, requestHash: personalDigest(request as PersonalMutation), ...changes };
    return envelope({ ...base, action: 'replace', memory,
      evidence: [{ kind: 'user', relation: 'user-confirmed', createdAt: now }], receipt, replayed: true });
  };

  it('retains the original operation ID after lost and incorrect receipts, then clears it only on verification', async () => {
    send.mockResolvedValueOnce(capabilities()).mockRejectedValueOnce(new Error('synthetic lost response'));
    await runRemoteCli(profile, args);
    expect(send).toHaveBeenCalledTimes(2);
    const first = send.mock.calls[1][3] as Record<string, unknown>;
    expect(send.mock.calls[1][2]).toBe('memorix_long_term');
    expect(first).toMatchObject({ action: 'replace', id: oldId, scope: 'user', portability: 'portable',
      title: 'Synthetic preference', content: 'Use the new preference.', reason: 'Updated', operationId: expect.any(String) });
    expect(JSON.parse(String(error.mock.calls.at(-1)?.[0])).code).toBe('outcome_unknown');
    expect(pending()).toHaveLength(1);
    expect(log).not.toHaveBeenCalled();

    send.mockResolvedValueOnce(capabilities()).mockResolvedValueOnce(reply(first, { replaces: newId }));
    process.exitCode = 0;
    await runRemoteCli(profile, args);
    expect(send.mock.calls[3][3]).toEqual(first);
    expect(process.exitCode).not.toBe(0);
    expect(pending()).toHaveLength(1);
    expect(log).not.toHaveBeenCalled();

    send.mockResolvedValueOnce(capabilities()).mockResolvedValueOnce(reply(first, { id: oldId }, oldId));
    process.exitCode = 0;
    await runRemoteCli(profile, args);
    expect(send.mock.calls[5][3]).toEqual(first);
    expect(process.exitCode).not.toBe(0);
    expect(pending()).toHaveLength(1);
    expect(log).not.toHaveBeenCalled();

    send.mockResolvedValueOnce(capabilities()).mockResolvedValueOnce(reply(first));
    process.exitCode = 0;
    await runRemoteCli(profile, args);
    expect(send.mock.calls[7][3]).toEqual(first);
    expect(process.exitCode).toBe(0);
    expect(pending()).toHaveLength(0);
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({ action: 'replace', memory: { id: newId },
      receipt: { action: 'replace', id: newId, replaces: oldId, operationId: first.operationId, state: 'qualified' } });
  });

  it.each([
    ['missing id', ['replace', '--scope', 'user', '--text', 'x', '--reason', 'r']],
    ['invalid id', ['replace', '--id', 'invalid', '--scope', 'user', '--text', 'x', '--reason', 'r']],
    ['duplicate id', ['replace', '--id', oldId, '--id', oldId, '--scope', 'user', '--text', 'x', '--reason', 'r']],
    ['missing scope', ['replace', '--id', oldId, '--text', 'x', '--reason', 'r']],
    ['missing text', ['replace', '--id', oldId, '--scope', 'user', '--reason', 'r']],
    ['missing reason', ['replace', '--id', oldId, '--scope', 'user', '--text', 'x']],
    ['duplicate operation', ['replace', '--id', oldId, '--scope', 'user', '--text', 'x', '--reason', 'r', '--operation-id', 'one', '--operationId', 'one']],
  ])('rejects %s before a remote mutation', async (_name, command) => {
    await runRemoteCli(profile, ['memory', 'long-term', ...command, '--json']);
    expect(process.exitCode).not.toBe(0);
    expect(JSON.parse(String(error.mock.calls.at(-1)?.[0]))).toMatchObject({ code: 'invalid_request' });
    expect(send.mock.calls.some(call => call[3].action === 'replace')).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });
});
