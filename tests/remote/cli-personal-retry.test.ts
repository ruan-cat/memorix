import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { runRemoteCli } from '../../src/cli/remote-commands.js';
import * as transport from '../../src/cli/remote-transport.js';
import { personalDigest, personalRequest, type PersonalMutation } from '../../src/remote/personal-contract.js';

const id = 'fa5f0b1b-2ed3-4b66-82cf-032da958ea65';
const now = '2026-01-01T00:00:00.000Z';
const profile = { endpoint: 'https://example.invalid/mcp', credential: 'a'.repeat(43), write: true };
const bindingA = 'a'.repeat(64);
const bindingB = 'b'.repeat(64);
const personal = (binding: string) => ({ version: 1, read: true, write: true, context: false, binding });
const envelope = (page: unknown) => ({ jsonrpc: '2.0', id: 1, result: { structuredContent: page } });
const base = (binding: string) => ({ ok: true, projectId: 'personal/project', personal: personal(binding) });
const capabilities = (binding: string) => envelope({ ...base(binding), action: 'capabilities' });
const memory = { id, scope: 'user', kind: 'semantic', portability: 'portable', title: 'Synthetic preference',
  content: 'Use a compact format.', facts: [], tags: [], state: 'qualified', createdAt: now, updatedAt: now, origin: 'manual' };
const evidence = [{ kind: 'user', relation: 'user-confirmed', createdAt: now }];
const args = ['memory', 'long-term', 'add', '--scope', 'user', '--portability', 'portable',
  '--title', memory.title, '--text', memory.content, '--json'];

function receipt(request: Record<string, unknown>) {
  const normalized = personalRequest.parse(request) as PersonalMutation;
  if (normalized.action !== 'add') throw new Error('Expected add');
  return { action: 'add', operationId: normalized.operationId, id, state: 'qualified', committedAt: now,
    requestHash: personalDigest(normalized) };
}

describe('remote personal CLI recovery', () => {
  let root: string;
  let originalExitCode: typeof process.exitCode;
  let send: MockInstance<typeof transport.postRemoteMcp>;
  let log: MockInstance<typeof console.log>;
  let error: MockInstance<typeof console.error>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mx-personal-retry-'));
    const repo = join(root, 'synthetic project');
    const home = join(root, 'home');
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

  it('reuses the operation ID after a lost response even when the CLI actor changes', async () => {
    let first: Record<string, unknown> | undefined;
    send.mockImplementation(async (_profile, _origin, _tool, request) => {
      if (request.action === 'capabilities') return capabilities(bindingA);
      if (request.action !== 'add') throw new Error('Unexpected synthetic request');
      if (!first) { first = { ...request }; throw new Error('Synthetic lost response'); }
      return envelope({ ...base(bindingA), action: 'add', memory, evidence, replayed: true, receipt: receipt(first) });
    });
    await runRemoteCli(profile, args);
    expect(process.exitCode).not.toBe(0);
    expect(JSON.parse(String(error.mock.calls.at(-1)?.[0]))).toMatchObject({ code: 'outcome_unknown' });
    const initial = first;
    expect(initial?.operationId).toEqual(expect.any(String));
    process.exitCode = 0;
    vi.stubEnv('MEMORIX_CLI_ACTOR_ID', 'different-synthetic-agent');
    await runRemoteCli(profile, args);
    const writes = send.mock.calls.filter(call => call[3].action === 'add').map(call => call[3]);
    expect(writes).toHaveLength(2);
    expect(writes[1].operationId).toBe(initial?.operationId);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ action: 'add', replayed: true, receipt: { operationId: initial?.operationId } });
  });

  it('does not send the pending intent under another personal binding', async () => {
    let currentBinding = bindingA;
    send.mockImplementation(async (_profile, _origin, _tool, request) => {
      if (request.action === 'capabilities') return capabilities(currentBinding);
      if (request.action === 'add') throw new Error('Synthetic lost response');
      throw new Error('Unexpected synthetic request');
    });
    await runRemoteCli(profile, args);
    expect(process.exitCode).not.toBe(0);
    expect(JSON.parse(String(error.mock.calls.at(-1)?.[0]))).toMatchObject({ code: 'outcome_unknown' });
    currentBinding = bindingB;
    process.exitCode = 0;
    await runRemoteCli(profile, args);
    expect(send.mock.calls.filter(call => call[3].action === 'add')).toHaveLength(1);
    expect(process.exitCode).not.toBe(0);
    expect(log).not.toHaveBeenCalled();
  });

  it('looks up the unknown operation without an explicit ID', async () => {
    let first: Record<string, unknown> | undefined;
    send.mockImplementation(async (_profile, _origin, _tool, request) => {
      if (request.action === 'capabilities') return capabilities(bindingA);
      if (request.action === 'add') { first = { ...request }; throw new Error('Synthetic lost response'); }
      if (request.action === 'operation' && first) {
        return envelope({ ...base(bindingA), action: 'operation', receipt: receipt(first), replayed: true });
      }
      throw new Error('Unexpected synthetic request');
    });
    await runRemoteCli(profile, args);
    expect(process.exitCode).not.toBe(0);
    expect(JSON.parse(String(error.mock.calls.at(-1)?.[0]))).toMatchObject({ code: 'outcome_unknown' });
    process.exitCode = 0;
    await runRemoteCli(profile, ['memory', 'long-term', 'operation', '--json']);
    const lookups = send.mock.calls.filter(call => call[3].action === 'operation');
    expect(lookups).toHaveLength(1);
    expect(lookups[0][3].operationId).toBe(first?.operationId);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ action: 'operation', replayed: true, receipt: { operationId: first?.operationId } });
  });
});
