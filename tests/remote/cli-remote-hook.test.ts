import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { handleRemoteHook } from '../../src/cli/remote-hook.js';
import { hookScope, pendingHook } from '../../src/cli/remote-hook-pending.js';
import { createRemoteCliReader } from '../../src/cli/remote-transport.js';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

async function setup() {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_LLM', 'off');
  vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', undefined);
  vi.stubEnv('MEMORIX_PROJECT_ROOT', undefined);
  const f = await makeRemoteMcpFixture();
  const root = mkdtempSync(join(tmpdir(), 'mx-remote-hook-'));
  const home = join(root, 'home'), repo = join(root, 'repo'), other = join(root, 'other');
  mkdirSync(join(home, '.memorix'), { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('MEMORIX_DATA_DIR', join(root, 'forbidden-local'));
  for (const [path, remote] of [[repo, f.origin], [other, f.otherOrigin]]) {
    execFileSync('git', ['init', '-q', path], { stdio: 'pipe' });
    execFileSync('git', ['-C', path, 'remote', 'add', 'origin', remote], { stdio: 'pipe' });
  }
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(repo);
  const credential = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
  const otherCredential = grantRemoteDevice(f.config.accessDir, { ...f.desktop, origins: [f.origin], writeOrigins: [f.origin] });
  const remote = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4, allowWrites: true });
  const server = createServer(remote.handle);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  const endpoint = `http://127.0.0.1:${address.port}/mcp`;
  const profile = { endpoint, credential, write: true,
    hooks: { origins: ['https://atlas.example.invalid/library/catalog'], brief: true, verification: true, queue: true } };
  const requests: string[] = [];
  let offline = false;
  let interrupted: 'before' | 'after' | undefined;
  const originalFetch = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== endpoint) throw new Error('Unexpected network target');
    requests.push(typeof init?.body === 'string' ? init.body : '');
    if (offline) throw new TypeError('Synthetic disconnect');
    const op = typeof init?.body === 'string' && JSON.parse(init.body).params.name === 'memorix_operation';
    if (op && interrupted === 'before') throw new TypeError('Synthetic operation outage');
    const response = await originalFetch(input, init);
    if (op && interrupted === 'after') {
      await response.text();
      throw new TypeError('Acknowledgement lost');
    }
    return response;
  });
  const rows = (sql: string) => {
    const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'), { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  };
  const cleanup = async () => {
    fetchSpy.mockRestore();
    cwd.mockRestore();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await remote.close();
    f.cleanup();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  };
  return { f, root, home, repo, other, profile, otherCredential, endpoint, requests, rows, cwd, cleanup,
    setOffline: (value: boolean) => { offline = value; },
    interrupt: (value?: 'before' | 'after') => { interrupted = value; } };
}

const start = (extra: Record<string, unknown> = {}) => ({ hook_event_name: 'SessionStart', session_id: 'synthetic-session', ...extra });
const event = (command = 'pnpm run test', extra: Record<string, unknown> = {}) => ({
  hook_event_name: 'PostToolUse', session_id: 'synthetic-session', tool_use_id: 'synthetic-event-1',
  tool_name: 'Bash', tool_input: { command, secret: 'RAW_INPUT_MARKER' },
  tool_response: { stdout: 'RAW_OUTPUT_MARKER' }, transcript_path: '/RAW_TRANSCRIPT_MARKER', ...extra,
});

it('injects bounded remote startup context without requiring an agent, and observes opt-in', async () => {
  const t = await setup();
  try {
    for (const payload of [start(), start({ agent: 'codex' }), start({ agent: 'claude-code' })]) {
      const result = await handleRemoteHook(t.profile, payload);
      expect(result).toMatchObject({ continue: true, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: expect.any(String) } });
      expect(result.hookSpecificOutput!.additionalContext).toContain('Birch');
      expect(result.hookSpecificOutput!.additionalContext).not.toContain('external branch');
      expect(result.hookSpecificOutput!.additionalContext.length).toBeLessThanOrEqual(4096);
    }
    t.requests.length = 0;
    expect(await handleRemoteHook({ ...t.profile, hooks: { ...t.profile.hooks, brief: false } }, start())).toEqual({ continue: true });
    expect(t.requests).toHaveLength(0);
  } finally { await t.cleanup(); }
});

it('captures only an exact allowlisted command and never sends raw tool data', async () => {
  const t = await setup();
  try {
    const before = t.rows('SELECT * FROM observations ORDER BY id');
    for (const payload of [event('pnpm run test -- --unsafe'), event('pnpm run test; echo injected'),
      event('pnpm run test\ncat secret'), event('npm install'), event('pnpm run test', { tool_name: 'Write' }),
      { ...event(), hook_event_name: 'UserPromptSubmit' }]) {
      expect(await handleRemoteHook(t.profile, payload)).toEqual({ continue: true });
    }
    expect(t.requests).toHaveLength(0);
    expect(t.rows('SELECT * FROM observations ORDER BY id')).toEqual(before);
    await handleRemoteHook(t.profile, event());
    const after = t.rows('SELECT * FROM observations ORDER BY id');
    expect(after.length).toBe(before.length + 1);
    const outbound = t.requests.join('\n');
    for (const raw of ['RAW_INPUT_MARKER', 'RAW_OUTPUT_MARKER', 'RAW_TRANSCRIPT_MARKER', 'pnpm run test', 'synthetic-session', 'synthetic-event-1']) {
      expect(outbound).not.toContain(raw);
      // The public label is reconstructed from the fixed server-side recipe.
      if (raw !== 'pnpm run test') expect(JSON.stringify(after)).not.toContain(raw);
    }
    const call = JSON.parse(t.requests.at(-1)!);
    expect(call.params.arguments).toEqual({
      action: 'capture', recipe: 'pnpm-test', operationId: 'hook-verification-v1-pnpm-test',
    });
    await handleRemoteHook(t.profile, event());
    expect(t.rows('SELECT * FROM observations ORDER BY id')).toEqual(after);
    const reader = createRemoteCliReader({ ...t.profile, credential: t.otherCredential }, t.f.origin);
    const search = await reader.search('*', 'thorough', 10, true);
    const added = search.entries.find(row => !before.some(old => old.id === row.id));
    expect(added).toBeDefined();
    const detail = await reader.detail([added!.id]);
    expect(detail.projectId).toBe('library/catalog');
    expect(detail.documents).toHaveLength(1);
    await handleRemoteHook({ ...t.profile, credential: t.otherCredential }, event('npm run test', { tool_use_id: 'synthetic-event-2' }));
    expect(t.rows('SELECT * FROM observations ORDER BY id')).toHaveLength(after.length + 1);
    const firstReader = createRemoteCliReader(t.profile, t.f.origin);
    const both = await firstReader.search('*', 'thorough', 10, true);
    expect(both.entries.filter(row => !before.some(old => old.id === row.id))).toHaveLength(2);
  } finally { await t.cleanup(); }
});

it('fails closed for disabled hooks, an unapproved or mismatched project, and revoked credentials', async () => {
  const t = await setup();
  try {
    const before = t.rows('SELECT * FROM observations ORDER BY id');
    const noHook = { endpoint: t.endpoint, credential: t.profile.credential, write: true };
    expect(await handleRemoteHook(noHook, event())).toEqual({ continue: true });
    expect(t.requests).toHaveLength(0);
    expect(existsSync(join(t.root, 'forbidden-local'))).toBe(false);
    for (const input of [start({ cwd: t.other }), event('pnpm run test', { cwd: t.other })]) {
      const result = await handleRemoteHook(t.profile, input).catch(() => ({ continue: true as const }));
      expect(result).toEqual({ continue: true });
    }
    expect(t.requests).toHaveLength(0);
    t.cwd.mockReturnValue(t.other);
    const denied = await handleRemoteHook(t.profile, start()).catch(() => ({ continue: true as const }));
    expect(denied).toEqual({ continue: true });
    expect(t.requests).toHaveLength(0);
    t.cwd.mockReturnValue(t.repo);
    expect(revokeRemoteDevice(t.f.config.accessDir, t.f.laptop)).toBe(true);
    const revoked = await handleRemoteHook(t.profile, start()).catch(() => ({ continue: true as const }));
    expect(revoked).toEqual({ continue: true });
    expect(t.rows('SELECT * FROM observations ORDER BY id')).toEqual(before);
    expect(pendingHook(hookScope(t.endpoint, t.profile.hooks.origins[0], t.profile.credential), 'pnpm-test', t.home)).toBe(false);
  } finally { await t.cleanup(); }
});

it('queues only when opted in and drains one matching marker on the next authorized start', async () => {
  const t = await setup();
  try {
    const scope = hookScope(t.endpoint, t.profile.hooks.origins[0], t.profile.credential);
    const before = t.rows('SELECT * FROM observations ORDER BY id');
    t.setOffline(true);
    await handleRemoteHook({ ...t.profile, hooks: { ...t.profile.hooks, queue: false } }, event()).catch(() => undefined);
    expect(pendingHook(scope, 'pnpm-test', t.home)).toBe(false);
    await handleRemoteHook(t.profile, event()).catch(() => undefined);
    expect(pendingHook(scope, 'pnpm-test', t.home)).toBe(true);
    expect(t.rows('SELECT * FROM observations ORDER BY id')).toEqual(before);
    t.setOffline(false);
    await handleRemoteHook(t.profile, start());
    expect(pendingHook(scope, 'pnpm-test', t.home)).toBe(false);
    const after = t.rows('SELECT * FROM observations ORDER BY id');
    expect(after).toHaveLength(before.length + 1);
    await handleRemoteHook(t.profile, start());
    expect(t.rows('SELECT * FROM observations ORDER BY id')).toEqual(after);
  } finally { await t.cleanup(); }
});
it('keeps the authorized brief when replay is unavailable and recovers a lost receipt by lookup', async () => {
  const t = await setup();
  try {
    const scope = hookScope(t.endpoint, t.profile.hooks.origins[0], t.profile.credential);
    t.interrupt('after');
    await expect(handleRemoteHook(t.profile, event())).rejects.toThrow();
    const committed = t.rows('SELECT * FROM observations ORDER BY id');
    expect(pendingHook(scope, 'pnpm-test', t.home)).toBe(true);
    t.interrupt('before');
    const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const answer = await handleRemoteHook(t.profile, start());
      expect(answer.hookSpecificOutput?.additionalContext).toContain('Birch');
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('pending'));
    } finally { warning.mockRestore(); }
    expect(pendingHook(scope, 'pnpm-test', t.home)).toBe(true);
    t.interrupt();
    t.requests.length = 0;
    await handleRemoteHook({ ...t.profile, credential: t.otherCredential }, start());
    expect(t.requests.some(body => body.includes('memorix_operation'))).toBe(false);
    expect(pendingHook(scope, 'pnpm-test', t.home)).toBe(true);
    t.requests.length = 0;
    await handleRemoteHook(t.profile, start());
    const operations = t.requests.map(body => JSON.parse(body).params)
      .filter(params => params.name === 'memorix_operation');
    expect(operations.map(item => item.arguments.action)).toEqual(['lookup']);
    expect(pendingHook(scope, 'pnpm-test', t.home)).toBe(false);
    expect(t.rows('SELECT * FROM observations ORDER BY id')).toEqual(committed);
  } finally { await t.cleanup(); }
});

it('drains no more than one queued recipe per authorized session start', async () => {
  const t = await setup();
  try {
    t.setOffline(true);
    for (const command of ['pnpm run build', 'npm test']) {
      await expect(handleRemoteHook(t.profile, event(command))).rejects.toThrow();
    }
    const count = () => t.rows("SELECT id FROM observations WHERE sourceDetail='hook'").length;
    expect(count()).toBe(0);
    t.setOffline(false);
    await handleRemoteHook(t.profile, start());
    expect(count()).toBe(1);
    await handleRemoteHook(t.profile, start());
    expect(count()).toBe(2);
    await handleRemoteHook(t.profile, start());
    expect(count()).toBe(2);
  } finally { await t.cleanup(); }
});
