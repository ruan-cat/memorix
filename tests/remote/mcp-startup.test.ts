import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import serveHttp from '../../src/cli/commands/serve-http.js';
import { startRemoteMcp } from '../../src/remote/mcp-listener.js';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';

vi.mock('node:http', async importOriginal => ({
  ...await importOriginal<typeof import('node:http')>(),
  createServer: vi.fn(() => { throw new Error('unexpected listener'); }),
}));
vi.mock('../../src/remote/mcp-http.js', () => ({
  createRemoteMcpHandler: vi.fn(() => ({ handle: vi.fn(), close: vi.fn() })),
}));

const options = { host: '127.0.0.1', timeoutMs: 500, maxSessions: 2 };
beforeEach(() => {
  vi.stubEnv('MEMORIX_REMOTE_DATA_DIR', undefined);
  vi.stubEnv('MEMORIX_REMOTE_ACCESS_DIR', undefined);
  vi.stubEnv('MEMORIX_HTTP_AUTH_TOKEN', undefined);
});
afterEach(() => {
  expect(createServer).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it('rejects missing and relative paths before listening', async () => {
  await expect(startRemoteMcp(options)).rejects.toThrow(/prepared absolute directories/);
  vi.stubEnv('MEMORIX_REMOTE_DATA_DIR', 'data');
  vi.stubEnv('MEMORIX_REMOTE_ACCESS_DIR', 'access');
  await expect(startRemoteMcp(options)).rejects.toThrow(/prepared absolute directories/);
});

it('rejects the same directory even when both database files exist', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mx-startup-'));
  try {
    writeFileSync(join(root, 'memorix.db'), '');
    writeFileSync(join(root, 'remote-access.sqlite'), '');
    vi.stubEnv('MEMORIX_REMOTE_DATA_DIR', root);
    vi.stubEnv('MEMORIX_REMOTE_ACCESS_DIR', root);
    await expect(startRemoteMcp(options)).rejects.toThrow(/separate, prepared absolute directories/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

it.each([false, true])('rejects a non-loopback host with writes=%s', async allowWrites => {
  vi.stubEnv('MEMORIX_HTTP_ALLOW_UNAUTHENTICATED_BIND', '1');
  await expect(startRemoteMcp({ ...options, host: '0.0.0.0', allowWrites })).rejects.toThrow(/loopback/);
});

it.each([false, true])('rejects a shared HTTP token with writes=%s', async allowWrites => {
  vi.stubEnv('MEMORIX_HTTP_AUTH_TOKEN', randomUUID());
  await expect(startRemoteMcp({ ...options, allowWrites })).rejects.toThrow(/per-device/);
});

it.each(['remote-read-only', 'remote-read-write'] as const)('rejects conflicting CLI flags in %s mode', async mode => {
  for (const conflict of [{ cwd: 'other' }, { mode: 'full' }, { 'vector-backfill-limit': '1' }]) {
    await expect(serveHttp.run!({
      args: { _: [], [mode]: true, ...conflict }, rawArgs: [], cmd: serveHttp,
    } as any)).rejects.toThrow(/cannot be used/);
  }
});

it('rejects both remote modes before starting a listener', async () => {
  await expect(serveHttp.run!({
    args: { _: [], 'remote-read-only': true, 'remote-read-write': true }, rawArgs: [], cmd: serveHttp,
  } as any)).rejects.toThrow(/cannot be used together/);
});

it.each([{}, { 'remote-read-only': true }, { 'remote-read-write': true }])('requires explicit personal access for context: %o', async mode => {
  await expect(serveHttp.run!({
    args: { _: [], ...mode, 'remote-personal-context': true }, rawArgs: [], cmd: serveHttp,
  } as any)).rejects.toThrow(/requires --remote-personal/);
  await expect(startRemoteMcp({ ...options, allowPersonalContext: true })).rejects.toThrow(/requires personal access/);
});

it.each([{}, { 'remote-read-only': true }])('requires explicit remote writes for stateful writes: %o', async mode => {
  await expect(serveHttp.run!({
    args: { _: [], ...mode, 'remote-stateful-writes': true }, rawArgs: [], cmd: serveHttp,
  } as any)).rejects.toThrow(/requires --remote-read-write/);
  await expect(startRemoteMcp({ ...options, allowStatefulWrites: true })).rejects.toThrow(/require remote writes/);
});

it('keeps stateful writes opt-in when parsing command line switches', async () => {
  const parse = (xs: string[]) => parseArgs(xs, serveHttp.args as any);
  for (const input of [[], ['--remote-stateful-writes=false'], ['--no-remote-stateful-writes'],
    ['--remote-stateful-writes', '--no-remote-stateful-writes']]) {
    expect(parse(input)['remote-stateful-writes']).toBe(false);
  }
  expect(parse(['--remote-stateful-writes'])['remote-stateful-writes']).toBe(true);
  for (const flags of [['--remote-stateful-writes=no'], ['--remote-stateful-writes=0'],
    ['--remote-stateful-writes', '--remote-stateful-writes=false']]) {
    const rawArgs = ['--remote-read-write', ...flags];
    await expect(serveHttp.run!({ args: parse(rawArgs), rawArgs, cmd: serveHttp } as any))
      .rejects.toThrow(/Invalid --remote-stateful-writes/);
  }
});

it.each([{}, { 'remote-read-only': true }])('rejects remote sessions without remote writes: %o', async mode => {
  await expect(serveHttp.run!({
    args: { _: [], ...mode, 'remote-sessions': true }, rawArgs: [], cmd: serveHttp,
  } as any)).rejects.toThrow(/requires --remote-read-write/);
  await expect(startRemoteMcp({ ...options, allowSessions: true })).rejects.toThrow(/require remote writes/);
});

it.each([
  ['remote-read-only', false, false, false],
  ['remote-read-write', true, false, false],
  ['remote-read-write', true, true, false],
  ['remote-read-only', false, false, true],
  ['remote-read-write', true, true, true],
  ['remote-read-write', true, false, false, true],
  ['remote-read-write', true, true, true, true],
  ['remote-read-write', true, false, false, false],
] as const)('selects %s with writes=%s sessions=%s personalContext=%s before starting the local control plane', async (mode, allowWrites, allowSessions, personalContext, stateful?: boolean) => {
  const root = mkdtempSync(join(tmpdir(), 'mx-startup-mode-'));
  try {
    const data = join(root, 'data');
    const access = join(root, 'access');
    mkdirSync(data);
    mkdirSync(access);
    const db = new DatabaseSync(join(data, 'memorix.db'));
    try {
      db.exec('CREATE TABLE observations(id INTEGER PRIMARY KEY, projectId TEXT, revisionCount INTEGER)');
    } finally {
      db.close();
    }
    writeFileSync(join(access, 'remote-access.sqlite'), '');
    vi.stubEnv('MEMORIX_REMOTE_DATA_DIR', data);
    vi.stubEnv('MEMORIX_REMOTE_ACCESS_DIR', access);
    await expect(serveHttp.run!({ args: { _: [], [mode]: true, 'remote-sessions': allowSessions,
      'remote-personal': personalContext, 'remote-personal-context': personalContext, 'remote-stateful-writes': stateful }, rawArgs: [], cmd: serveHttp } as any))
      .rejects.toThrow('unexpected listener');
    const handlerOptions = vi.mocked(createRemoteMcpHandler).mock.calls[0][0];
    expect(handlerOptions).toMatchObject({ dataDir: data, accessDir: access });
    if (personalContext) expect(handlerOptions).toMatchObject({ allowPersonal: true, allowPersonalContext: true });
    else {
      expect(handlerOptions).not.toHaveProperty('allowPersonal');
      expect(handlerOptions).not.toHaveProperty('allowPersonalContext');
    }
    if (allowWrites) expect(handlerOptions).toMatchObject({ allowWrites: true });
    else expect(handlerOptions).not.toHaveProperty('allowWrites');
    if (stateful) expect(handlerOptions).toMatchObject({ allowStatefulWrites: true });
    else expect(handlerOptions).not.toHaveProperty('allowStatefulWrites');
    if (allowSessions) expect(handlerOptions).toMatchObject({ allowSessions: true });
    else expect(handlerOptions).not.toHaveProperty('allowSessions');
  } finally {
    vi.mocked(createServer).mockClear();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
