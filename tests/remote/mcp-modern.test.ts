import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

describe('remote modern MCP HTTP', () => {
  it('isolates projects and rechecks device grants for every request', async () => {
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    const f = await makeRemoteMcpFixture();
    const remote = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4 });
    const http = createServer(remote.handle);
    try {
      await new Promise<void>((resolve, reject) => {
        http.once('error', reject);
        http.listen(0, '127.0.0.1', resolve);
      });
      const address = http.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      const send = async (method: string, params: Record<string, unknown> = {}, origin = f.origin, credential = f.credential) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${credential}`,
            'mcp-project-origin': origin,
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': method,
            ...(method === 'tools/call' && typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'codex-modern', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          } }),
        });
        expect(response.headers.has('Mcp-Session-Id')).toBe(false);
        expect(response.headers.has('Mcp-Project-Handle')).toBe(false);
        return response;
      };
      const discover = await send('server/discover');
      expect(discover.status).toBe(200);
      expect((await discover.json() as any).result.resultType).toBe('complete');
      const list = await send('tools/list');
      expect(list.status).toBe(200);
      expect((await list.json() as any).result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
        'memorix_detail', 'memorix_history', 'memorix_search', 'memorix_session_start',
      ]);
      const search = await send('tools/call', { name: 'memorix_search', arguments: { query: 'birch' } });
      expect(search.status).toBe(200);
      expect((await search.json() as any).result.structuredContent).toMatchObject({
        ok: true, binding: { projectId: 'library/catalog' }, data: [{ id: f.id, narrative: 'second branch' }],
      });
      const detail = await send('tools/call', { name: 'memorix_detail', arguments: { ids: [f.id, f.otherId] } }, f.otherOrigin);
      expect(detail.status).toBe(200);
      expect((await detail.json() as any).result.structuredContent).toMatchObject({
        ok: true, binding: { projectId: 'archive/catalog' }, data: [{ id: f.otherId, narrative: 'external branch' }],
      });
      const history = await send('tools/call', { name: 'memorix_history', arguments: { id: f.id } });
      expect(history.status).toBe(200);
      expect((await history.json() as any).result.structuredContent.data).toMatchObject([
        { narrative: 'first branch' }, { narrative: 'second branch' },
      ]);
      expect((await send('server/discover', {}, f.otherOrigin, f.otherCredential)).status).toBe(403);
      expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
      expect((await send('server/discover')).status).toBe(403);
      expect((await send('server/discover', {}, f.origin, f.otherCredential)).status).toBe(200);
    } finally {
      if (http.listening) await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
      await remote.close();
      await f.cleanup();
      vi.unstubAllEnvs();
    }
  });
});
