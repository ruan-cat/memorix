import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import serveHttp from '../../src/cli/commands/serve-http.js';
import { startRemoteMcp } from '../../src/remote/mcp-listener.js';

vi.mock('node:http', async importOriginal => ({
  ...await importOriginal<typeof import('node:http')>(),
  createServer: vi.fn(() => { throw new Error('unexpected listener'); }),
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

it('rejects a non-loopback host even when unauthenticated binding is allowed', async () => {
  vi.stubEnv('MEMORIX_HTTP_ALLOW_UNAUTHENTICATED_BIND', '1');
  await expect(startRemoteMcp({ ...options, host: '0.0.0.0' })).rejects.toThrow(/loopback/);
});

it('rejects a shared HTTP token', async () => {
  vi.stubEnv('MEMORIX_HTTP_AUTH_TOKEN', randomUUID());
  await expect(startRemoteMcp(options)).rejects.toThrow(/per-device/);
});

it.each([{ cwd: 'other' }, { mode: 'full' }, { 'vector-backfill-limit': '1' }])(
  'rejects conflicting CLI flags: %o', async conflict => {
    await expect(serveHttp.run!({
      args: { _: [], 'remote-read-only': true, ...conflict }, rawArgs: [], cmd: serveHttp,
    } as any)).rejects.toThrow(/cannot be used/);
  },
);
