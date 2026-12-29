import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { prepareRollbackStore, remoteTransaction, RetryLock, waitForRemoteLock, withRemoteLockBudget } from '../../src/remote/lock-wait.js';
import { callRemoteHttpTool } from '../../src/remote/mcp-tools.js';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('shares one deadline across preflight and read, with a fresh clock for the next request', async () => {
  const signal = new AbortController().signal;
  let time = 100;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => time);
  const tool = vi.fn(() => 'ok');
  try {
    await withRemoteLockBudget(async () => {
      let first = true;
      expect(await waitForRemoteLock(signal, () => {
        if (first) {
          first = false;
          time += 3700;
          throw new RetryLock();
        }
        return 'bound';
      })).toBe('bound');
      time += 350;
      expect(await waitForRemoteLock(signal, tool)).toEqual({ ok: false, code: 'storage_error' });
      expect(tool).not.toHaveBeenCalled();
    });
    expect(await withRemoteLockBudget(() => waitForRemoteLock(signal, tool))).toBe('ok');
    expect(tool).toHaveBeenCalledOnce();
  } finally { clock.mockRestore(); }
});

it('rechecks read authority when the tool itself waits after successful binding', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const lock = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
  try {
    const signal = new AbortController().signal;
    const read = () => callRemoteHttpTool(f.config, f.credential, f.origin, 'memorix_detail', { view: 'cli', ids: [f.id] }, signal);
    expect((await read()).structuredContent).toMatchObject({ ok: true });
    lock.exec('BEGIN EXCLUSIVE');
    const waiting = read();
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    lock.exec('ROLLBACK');
    expect((await waiting).structuredContent).toEqual({ ok: false, code: 'denied' });
  } finally {
    if (lock.isTransaction) lock.exec('ROLLBACK');
    lock.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});

it.each([
  { kind: 'search', revoke: false },
  { kind: 'detail', revoke: false },
  { kind: 'history', revoke: false },
  { kind: 'write', revoke: false },
  { kind: 'search', revoke: true },
  { kind: 'write', revoke: true },
] as const)('waits for an exclusive maintenance lock: $kind, revoked=$revoke', async ({ kind, revoke }) => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const credential = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
  const handler = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4, allowWrites: true });
  let received!: () => void;
  const arrival = new Promise<void>(resolve => { received = resolve; });
  const events: string[] = [];
  let hold!: Promise<void>;
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/mcp') {
      res.once('finish', () => events.push('business-finished'));
      hold = new Promise(resolve => setTimeout(() => { events.push('hold-ended'); resolve(); }, 90));
      received();
    }
    void handler.handle(req, res);
  });
  const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
  let locked = false;
  let pending: Promise<Response> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const base = `http://127.0.0.1:${address.port}`;
    const normalHealth = await fetch(`${base}/health`);
    expect(normalHealth.status).toBe(200);
    expect(await normalHealth.json()).toMatchObject({ status: 'ok', mode: 'remote-read-write' });
    const name = kind === 'search' ? 'memorix_search' : kind === 'detail' ? 'memorix_detail'
      : kind === 'history' ? 'memorix_history' : 'memorix_operation';
    const args = kind === 'search' ? { query: 'Birch' }
      : kind === 'detail' ? { view: 'cli', ids: [f.id, f.otherId] }
      : kind === 'history' ? { id: f.id }
      : { action: 'store', operationId: 'maintenance-lock-write', title: 'Exclusive lock test',
        narrative: 'A synthetic write after maintenance.', entityName: 'catalog', type: 'decision',
        topicKey: 'exclusive-maintenance-test', facts: [], concepts: [] };
    db.exec('BEGIN EXCLUSIVE');
    locked = true;
    pending = fetch(`${base}/mcp`, {
      method: 'POST', headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        authorization: `Bearer ${credential}`, 'mcp-project-origin': f.origin,
        'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name, arguments: args, _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'maintenance-lock-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      } }),
    });
    await arrival;
    await hold;
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok', mode: 'remote-read-write' });
    expect(events).toEqual(['hold-ended']);
    if (revoke) expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    db.exec('ROLLBACK');
    locked = false;
    const response = await pending;
    if (revoke) {
      if (response.status === 200) {
        expect((await response.json() as any).result).toMatchObject({ isError: true, structuredContent: { ok: false, code: 'forbidden' } });
      } else {
        expect(response.status).toBe(403);
        await response.arrayBuffer();
      }
      expect(db.prepare('SELECT id FROM observations WHERE topicKey=?').get('exclusive-maintenance-test')).toBeUndefined();
    } else {
      expect(response.status).toBe(200);
      const page = (await response.json() as any).result.structuredContent;
      if (kind === 'write') {
        expect(page).toMatchObject({ ok: true, projectId: 'library/catalog', receipt: { operationId: 'maintenance-lock-write' } });
        expect(db.prepare('SELECT projectId FROM observations WHERE id=?').get(page.receipt.changes[0].id))
          .toMatchObject({ projectId: 'library/catalog' });
      } else if (kind === 'search') {
        expect(page).toMatchObject({ ok: true, binding: { projectId: 'library/catalog' }, data: [{ id: f.id }] });
      } else if (kind === 'detail') {
        expect(page).toMatchObject({ ok: true, binding: { projectId: 'library/catalog' },
          data: [{ observationId: f.id, projectId: 'library/catalog', narrative: 'second branch' }] });
        expect(page.data).toHaveLength(1);
      } else {
        expect(page).toMatchObject({ ok: true, binding: { projectId: 'library/catalog' },
          data: [{ narrative: 'first branch' }, { narrative: 'second branch' }] });
      }
    }
  } finally {
    if (locked) db.exec('ROLLBACK');
    db.close();
    if (pending) await pending.then(response => response.bodyUsed ? undefined : response.arrayBuffer()).catch(() => {});
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await handler.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
}, 15_000);

it('translates exclusive-lock conflicts in prepare and read transactions into RetryLock', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const path = join(f.config.dataDir, 'memorix.db');
  const owner = new DatabaseSync(path);
  const reader = new DatabaseSync(path, { readOnly: true });
  let locked = false;
  try {
    owner.exec('BEGIN EXCLUSIVE');
    locked = true;
    expect(() => prepareRollbackStore(reader, { exclusive: false })).toThrow(RetryLock);
    expect(() => remoteTransaction(reader, true, { exclusive: false }, () => {
      reader.prepare('SELECT id FROM observations LIMIT 1').get();
      return { ok: true };
    })).toThrow(RetryLock);
    expect(reader.isTransaction).toBe(false);
    owner.exec('ROLLBACK');
    locked = false;
    expect(prepareRollbackStore(reader, { exclusive: false })).toBe(true);
    expect(remoteTransaction(reader, true, { exclusive: false }, () => ({
      ok: true, row: reader.prepare('SELECT id FROM observations WHERE id=?').get(f.id),
    }))).toMatchObject({ ok: true, row: { id: f.id } });
  } finally {
    if (locked) owner.exec('ROLLBACK');
    if (reader.isTransaction) reader.exec('ROLLBACK');
    reader.close();
    owner.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
