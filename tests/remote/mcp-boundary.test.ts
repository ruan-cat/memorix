import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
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
