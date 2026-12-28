import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it.each([
  { name: 'store behind a writer', lock: 'writer', session: false, revoke: false },
  { name: 'session start behind a writer', lock: 'writer', session: true, revoke: false },
  { name: 'store behind a reader', lock: 'reader', session: false, revoke: false },
  { name: 'revoked store behind a writer', lock: 'writer', session: false, revoke: true },
])('keeps health responsive for $name', async ({ lock, session, revoke }) => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const writer = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
  const handler = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4, allowWrites: true, allowSessions: true });
  const events: string[] = [];
  let markReceived!: () => void;
  const received = new Promise<void>(resolve => { markReceived = resolve; });
  let timer!: Promise<void>;
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/mcp') {
      res.once('finish', () => events.push('finish'));
      timer = new Promise(resolve => setTimeout(() => { events.push('timer'); resolve(); }, 75));
      markReceived();
    }
    void handler.handle(req, res);
  });
  const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'));
  let locked = false;
  let pending: Promise<Response> | undefined;
  const topic = `lock-wait-${lock}-${session ? 'session' : revoke ? 'revoked' : 'store'}`;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const base = `http://127.0.0.1:${address.port}`;
    db.exec(lock === 'writer' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    locked = true;
    if (lock === 'reader') db.prepare('SELECT id FROM observations LIMIT 1').get();
    const name = session ? 'memorix_session' : 'memorix_operation';
    const args = session ? { action: 'start', sessionId: 'wait-test', agent: 'test' } : {
      action: 'store', operationId: `operation-${topic}`, title: 'Lock wait test',
      narrative: 'Synthetic lock wait', entityName: 'catalog', type: 'decision', topicKey: topic, facts: [], concepts: [],
    };
    pending = fetch(`${base}/mcp`, {
      method: 'POST', headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        authorization: `Bearer ${writer}`, 'mcp-project-origin': f.origin,
        'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name, arguments: args, _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'lock-wait-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      } }),
    });
    await received;
    await timer;
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok', mode: 'remote-read-write' });
    expect(events).toEqual(['timer']);
    if (revoke) expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    db.exec('ROLLBACK');
    locked = false;
    const response = await pending;
    if (revoke) {
      if (response.status === 200) {
        const body = await response.json() as any;
        expect(body.result).toMatchObject({ isError: true, structuredContent: { ok: false, code: 'forbidden' } });
      } else {
        expect(response.status).toBe(403);
        await response.arrayBuffer();
      }
      expect(db.prepare('SELECT id FROM observations WHERE topicKey = ?').get(topic)).toBeUndefined();
    } else {
      expect(response.status).toBe(200);
      const result = (await response.json() as any).result.structuredContent;
      expect(result).toMatchObject({ ok: true, projectId: 'library/catalog', replayed: false });
      if (session) expect(result.session).toMatchObject({ id: 'wait-test', status: 'active' });
      else expect(result.receipt.operationId).toBe(args.operationId);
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
