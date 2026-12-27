import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

describe('remote MCP HTTP boundaries', () => {
  it('enforces request boundaries and expires idle sessions', async () => {
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    const f = await makeRemoteMcpFixture();
    let now = 100;
    const remote = createRemoteMcpHandler({ ...f.config, timeoutMs: 500, maxSessions: 1, now: () => now });
    const http = createServer(remote.handle);
    try {
      await new Promise<void>((resolve, reject) => {
        http.once('error', reject);
        http.listen(0, '127.0.0.1', resolve);
      });
      const address = http.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      const base = `http://127.0.0.1:${address.port}`;
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${f.credential}`,
        'mcp-project-origin': f.origin,
      };
      const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'boundary-test', version: '1.0.0' },
      } });
      const post = (body = initialize, overrides: Record<string, string> = {}, omit: string[] = []) => {
        const requestHeaders = new Headers({ ...headers, ...overrides });
        for (const name of omit) requestHeaders.delete(name);
        return fetch(`${base}/mcp`, { method: 'POST', headers: requestHeaders, body });
      };
      expect((await post(initialize, {}, ['authorization'])).status).toBe(401);
      expect((await post(initialize, {}, ['mcp-project-origin'])).status).toBe(403);
      expect((await post(initialize, { 'mcp-project-root': 'unsupported' })).status).toBe(400);
      expect((await post(initialize, { 'mcp-project-handle': 'unsupported' })).status).toBe(400);
      expect((await post(initialize, { origin: 'https://example.invalid' })).status).toBe(403);
      expect((await post('{')).status).toBe(400);
      expect((await post('x'.repeat(65537))).status).toBe(413);
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: 'ok', mode: 'remote-read-only' });
      for (const path of ['/', '/api/observations', '/protocol-diagnostics']) {
        expect((await fetch(`${base}${path}`)).status).toBe(404);
      }
      const first = await post();
      expect(first.status).toBe(200);
      expect(first.headers.has('mcp-session-id')).toBe(true);
      expect((await post()).status).toBe(429);
      now += 501;
      const next = await post();
      expect(next.status).toBe(200);
      const session = next.headers.get('mcp-session-id');
      expect(session).toBeTruthy();
      const list = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      expect((await post(list, { 'mcp-session-id': session!, 'mcp-stateless': 'true' })).status).toBe(400);
    } finally {
      if (http.listening) await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
      await remote.close();
      await f.cleanup();
      vi.unstubAllEnvs();
    }
  });
});

it('reclaims session capacity immediately after device rotation and revocation', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const remote = createRemoteMcpHandler({ ...f.config, timeoutMs: 0, maxSessions: 1 });
  const http = createServer(remote.handle);
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(0, '127.0.0.1', resolve);
    });
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const initialize = async (credential: string) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`, 'mcp-project-origin': f.origin,
          'content-type': 'application/json', accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
          protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'capacity-test', version: '1.0.0' },
        } }),
      });
      const session = response.headers.get('mcp-session-id');
      await response.arrayBuffer();
      return { status: response.status, session };
    };
    const first = await initialize(f.credential);
    expect(first.status).toBe(200);
    expect(Boolean(first.session)).toBe(true);
    expect((await initialize(f.otherCredential)).status).toBe(429);
    const rotated = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin] });
    const second = await initialize(rotated);
    expect(second.status).toBe(200);
    expect(Boolean(second.session && second.session !== first.session)).toBe(true);
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    const third = await initialize(f.otherCredential);
    expect(third.status).toBe(200);
    expect(Boolean(third.session && third.session !== first.session && third.session !== second.session)).toBe(true);
  } finally {
    if (http.listening) await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    await remote.close();
    await f.cleanup();
    vi.unstubAllEnvs();
  }
});
