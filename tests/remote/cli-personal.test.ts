import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { runRemoteCli } from '../../src/cli/remote-commands.js';
import { personalDigest, personalRequest, type PersonalMutation } from '../../src/remote/personal-contract.js';
import * as transport from '../../src/cli/remote-transport.js';

const id = 'fa5f0b1b-2ed3-4b66-82cf-032da958ea65';
const now = '2026-01-01T00:00:00.000Z';
const binding = 'a'.repeat(64);
const profile = { endpoint: 'https://example.invalid/mcp', credential: 'a'.repeat(43), write: true };
const personal = { version: 1, read: true, write: true, context: false, binding };
const memory = { id, scope: 'user', kind: 'semantic', portability: 'portable', title: 'Synthetic preference',
  content: 'Use a compact format.', facts: [], tags: [], state: 'qualified', createdAt: now, updatedAt: now, origin: 'manual' };
const evidence = [{ kind: 'user', relation: 'user-confirmed', createdAt: now }];
const envelope = (page: unknown) => ({ jsonrpc: '2.0', id: 1, result: { structuredContent: page } });
const base = { ok: true, projectId: 'personal/project', personal };
const capabilities = () => envelope({ ...base, action: 'capabilities' });
const list = () => envelope({ ...base, action: 'list', memories: [{ memory, evidence }] });
const show = () => envelope({ ...base, action: 'show', memory, evidence, events: [] });
const intent = personalRequest.parse({ action: 'add', operationId: 'synthetic-add', scope: 'user',
  title: memory.title, content: memory.content, kind: 'semantic', portability: 'portable' }) as PersonalMutation;
const add = () => envelope({ ...base, action: 'add', memory, evidence, replayed: false,
  receipt: { action: 'add', operationId: 'synthetic-add', id, state: 'qualified', committedAt: now, requestHash: personalDigest(intent) } });

describe('remote personal CLI', () => {
  let root: string;
  let home: string;
  let originalExitCode: typeof process.exitCode;
  let send: MockInstance<typeof transport.postRemoteMcp>;
  let log: MockInstance<typeof console.log>;
  let error: MockInstance<typeof console.error>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mx-personal-cli-'));
    const repo = join(root, 'project with spaces');
    home = join(root, 'home');
    mkdirSync(join(home, '.memorix'), { recursive: true });
    execFileSync('git', ['init', '-q', repo], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://example.invalid/personal/project.git'], { stdio: 'pipe' });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', repo);
    vi.stubEnv('MEMORIX_CLI_ACTOR_ID', undefined);
    vi.stubEnv('MEMORIX_PROJECT_ROOT', undefined);
    vi.stubEnv('MEMORIX_DATA_DIR', join(root, 'local-decoy'));
    originalExitCode = process.exitCode;
    process.exitCode = 0;
    send = vi.spyOn(transport, 'postRemoteMcp');
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = originalExitCode;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('checks capabilities before list, show and add and returns structured JSON', async () => {
    send.mockResolvedValueOnce(capabilities()).mockResolvedValueOnce(list())
      .mockResolvedValueOnce(capabilities()).mockResolvedValueOnce(show())
      .mockResolvedValueOnce(capabilities()).mockResolvedValueOnce(add());
    await runRemoteCli(profile, ['memory', 'long-term', 'list', '--json']);
    await runRemoteCli(profile, ['memory', 'long-term', 'show', '--id', `durable:${id}`, '--json']);
    await runRemoteCli(profile, ['memory', 'long-term', 'add', '--scope', 'user', '--portability', 'portable',
      '--title', memory.title, '--text', memory.content, '--operation-id', 'synthetic-add', '--json']);
    expect(send.mock.calls.map(call => [call[2], call[3].action])).toEqual([
      ['memorix_long_term', 'capabilities'], ['memorix_long_term', 'list'],
      ['memorix_long_term', 'capabilities'], ['memorix_long_term', 'show'],
      ['memorix_long_term', 'capabilities'], ['memorix_long_term', 'add'],
    ]);
    expect(send.mock.calls[3][3]).toMatchObject({ action: 'show', id, activeOnly: true });
    expect(send.mock.calls[5][3]).toMatchObject({ action: 'add', scope: 'user', portability: 'portable', operationId: 'synthetic-add' });
    expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([
      expect.objectContaining({ project: expect.objectContaining({ id: 'personal/project' }), action: 'list', memories: [{ memory, evidence }] }),
      expect.objectContaining({ project: expect.objectContaining({ id: 'personal/project' }), action: 'show', memory }),
      expect.objectContaining({ project: expect.objectContaining({ id: 'personal/project' }), action: 'add', memory }),
    ]);
    expect(error).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'local-decoy'))).toBe(false);
    expect(existsSync(join(home, '.memorix', 'data'))).toBe(false);
    expect(existsSync(join(home, '.memorix', 'last-project-root'))).toBe(false);
  });

  it.each([
    ['personal read-only grant', { ...profile }, envelope({ ...base, action: 'capabilities', personal: { ...personal, write: false } })],
    ['old endpoint', { ...profile }, envelope({ ok: false, code: 'unsupported' })],
    ['invalid capability binding', { ...profile }, envelope({ ...base, action: 'capabilities', personal: { ...personal, binding: 'invalid' } })],
    ['local profile is read-only', { endpoint: profile.endpoint, credential: profile.credential }, capabilities()],
  ])('refuses writes with %s and reports a machine-readable error', async (_label, selected, capability) => {
    send.mockResolvedValue(capability);
    await runRemoteCli(selected, ['memory', 'long-term', 'add', '--scope', 'user', '--text', 'synthetic',
      '--operation-id', 'synthetic-add', '--json']);
    expect(send.mock.calls.some(call => call[3].action === 'add')).toBe(false);
    expect(log).not.toHaveBeenCalled();
    expect(process.exitCode).not.toBe(0);
    expect(JSON.parse(String(error.mock.calls.at(-1)?.[0]))).toEqual(expect.objectContaining({ error: expect.any(String), code: expect.any(String) }));
    expect(existsSync(join(root, 'local-decoy'))).toBe(false);
  });

  it.each([
    [{ jsonrpc: '2.0', id: 1, error: { code: -32602 } }, 'unsupported'],
    [{ jsonrpc: '2.0', id: 1, result: { isError: true, structuredContent: { ok: false, code: 'forbidden' } } }, 'forbidden'],
    [null, 'invalid_response'],
  ] as const)('keeps the context error code and reports a specific reason %#', async (reply, reason) => {
    send.mockResolvedValueOnce(capabilities()).mockResolvedValueOnce(reply);
    await runRemoteCli({ ...profile, personalContext: true }, ['memory', 'long-term', 'capabilities', '--json']);
    expect(log).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(error.mock.calls.at(-1)?.[0]))).toMatchObject({ code: 'context_unavailable', reason });
    expect(existsSync(join(root, 'local-decoy'))).toBe(false);
  });

  it('rejects forged owner input without sending any write', async () => {
    send.mockResolvedValue(capabilities());
    await runRemoteCli(profile, ['memory', 'long-term', 'add', '--scope', 'user', '--text', 'synthetic',
      '--ownerId', 'forged-owner', '--operation-id', 'synthetic-add', '--json']);
    expect(send.mock.calls.some(call => call[3].action === 'add')).toBe(false);
    expect(log).not.toHaveBeenCalled();
    expect(process.exitCode).not.toBe(0);
    expect(JSON.parse(String(error.mock.calls.at(-1)?.[0]))).toEqual(expect.objectContaining({ error: expect.any(String), code: expect.any(String) }));
  });

  it('rejects a list response whose personal binding differs from preflight', async () => {
    send.mockResolvedValueOnce(capabilities()).mockResolvedValueOnce(envelope({ ...base, action: 'list', memories: [],
      personal: { ...personal, binding: 'b'.repeat(64) } }));
    await runRemoteCli(profile, ['memory', 'long-term', 'list', '--json']);
    expect(log).not.toHaveBeenCalled();
    expect(process.exitCode).not.toBe(0);
    expect(JSON.parse(String(error.mock.calls.at(-1)?.[0]))).toEqual(expect.objectContaining({ error: expect.any(String), code: expect.any(String) }));
  });
});
