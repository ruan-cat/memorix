import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { createRemoteCliReader, postRemoteMcp } from '../../src/cli/remote-transport.js';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return `http://127.0.0.1:${address.port}/mcp`;
}

async function close(server: Server): Promise<void> {
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

describe('remote CLI reader transport', () => {
  it('sends write arguments unchanged with a normalized origin', async () => {
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ result: { ok: true } }));
    try {
      const input = { operationId: 'synthetic-op', action: 'store' };
      const result = await postRemoteMcp({ endpoint: 'https://example.invalid/mcp', credential: 'synthetic' }, 'git@FORGE.example.invalid:team/catalog.git', 'memorix_operation', input);
      expect(result).toEqual({ result: { ok: true } });
      const options = mock.mock.calls[0][1]!;
      expect((options.headers as Record<string, string>)['mcp-project-origin']).toBe('https://forge.example.invalid/team/catalog');
      const body = JSON.parse(String(options.body));
      expect(body.params.arguments).toEqual(input);
      expect(body.params.arguments).not.toHaveProperty('view');
    } finally {
      mock.mockRestore();
    }
  });
  it('uses the complete origin, preserves search receipts, reads details and rechecks grants', async () => {
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    const f = await makeRemoteMcpFixture();
    const remote = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4 });
    const server = createServer(remote.handle);
    try {
      const endpoint = await listen(server);
      const reader = createRemoteCliReader({ endpoint, credential: f.credential }, f.otherOrigin);
      const fast = await reader.search('AzureFact23', 'fast', 10);
      expect(fast.projectId).toBe('archive/catalog');
      expect(fast.entries).toEqual([]);
      expect(fast.retrieval).toMatchObject({ quality: 'fast', resultCount: 0 });
      const balanced = await reader.search('AzureFact23', 'balanced', 10);
      expect(balanced.projectId).toBe('archive/catalog');
      expect(balanced.entries).toEqual([expect.objectContaining({ id: f.otherId, projectId: 'archive/catalog', matchedFields: expect.arrayContaining(['facts']) })]);
      expect(balanced.retrieval).toMatchObject({ quality: 'balanced', resultCount: 1 });
      const thorough = await reader.search('青岚书屋', 'thorough', 10);
      expect(thorough.projectId).toBe('archive/catalog');
      expect(thorough.entries).toEqual([expect.objectContaining({ id: f.otherId })]);
      expect(thorough.retrieval).toMatchObject({ quality: 'thorough', mode: 'literal', resultCount: 1 });
      const byId = await reader.detail([f.id, f.otherId]);
      expect(byId.projectId).toBe('archive/catalog');
      expect(byId.documents).toEqual([expect.objectContaining({ observationId: f.otherId, projectId: 'archive/catalog', narrative: 'external branch' })]);
      const byTopic = await reader.detail('branch');
      expect(byTopic.projectId).toBe('archive/catalog');
      expect(byTopic.documents).toEqual([expect.objectContaining({ observationId: f.otherId, narrative: 'external branch' })]);
      const request = globalThis.fetch;
      const mock = vi.spyOn(globalThis, 'fetch');
      try {
        for (const mismatch of ['binding', 'document', 'id', 'session']) {
          mock.mockImplementationOnce(async (url, options) => {
            const response = await request(url, options);
            const body = await response.json() as any;
            const page = body.result.structuredContent;
            if (mismatch === 'binding') page.binding.projectId = 'library/catalog';
            if (mismatch === 'document') page.data[0].projectId = 'library/catalog';
            if (mismatch === 'id') page.data[0].observationId = f.id;
            return Response.json(body, { headers: mismatch === 'session' ? { 'Mcp-Session-Id': 'stale' } : {} });
          });
          await expect(reader.detail([f.otherId])).rejects.toThrow('Invalid remote CLI response');
        }
      } finally {
        mock.mockRestore();
      }
      expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
      await expect(reader.search('Birch', 'balanced', 10)).rejects.toThrow();
    } finally {
      await close(server);
      await remote.close();
      await f.cleanup();
      vi.unstubAllEnvs();
    }
  });

  it.each(['redirect', 'missing-view', 'denied', 'unavailable', 'tool-error'])(
    'rejects %s responses without exposing credentials', async scenario => {
      const credential = randomBytes(32).toString('base64url');
      let redirected = false;
      const server = createServer((req, res) => {
        req.resume();
        if (req.url === '/redirect-target') redirected = true;
        if (scenario === 'redirect') {
          res.writeHead(302, { location: '/redirect-target' });
          res.end();
          return;
        }
        const status = scenario === 'denied' ? 403 : scenario === 'unavailable' ? 503 : 200;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(scenario === 'tool-error'
          ? { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: credential }] } }
          : { jsonrpc: '2.0', id: 1, result: { structuredContent: { ok: true, data: [] } }, message: credential }));
      });
      try {
        const endpoint = await listen(server);
        const reader = createRemoteCliReader({ endpoint, credential }, 'https://forge.example.invalid/team/catalog.git');
        let error: unknown;
        try { await reader.search('query', 'balanced', 10); } catch (caught) { error = caught; }
        expect(error).toBeInstanceOf(Error);
        const code = scenario === 'denied' ? 'forbidden' :
          scenario === 'unavailable' || scenario === 'redirect' ? 'unavailable' : 'invalid_response';
        expect(error).toMatchObject({ code });
        expect(String(error).includes(credential)).toBe(false);
        expect(redirected).toBe(false);
      } finally {
        await close(server);
      }
    },
  );
});
