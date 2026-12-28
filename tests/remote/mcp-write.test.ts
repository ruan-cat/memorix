import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/server';
import { expect, it, vi } from 'vitest';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('offers writes only to authorized modern stateless clients and rechecks grants', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const writer = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
  const modern = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4, allowWrites: true });
  const old = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4 });
  const servers = [createServer(modern.handle), createServer(old.handle)];
  const registrations = vi.spyOn(McpServer.prototype, 'registerTool');
  try {
    for (const server of servers) await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const send = async (index: number, credential: string, method: string, params: Record<string, unknown> = {}, session?: string, legacy = false, notification = false) => {
      const address = servers[index].address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: 'POST', headers: {
          'content-type': 'application/json', accept: 'application/json, text/event-stream',
          authorization: `Bearer ${credential}`, 'mcp-project-origin': f.origin,
          ...(!legacy ? { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method,
            ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}) } : {}),
          ...(session ? { 'mcp-session-id': session } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...(!notification ? { id: 1 } : {}), method, params: {
          ...params, ...(!legacy ? { _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'write-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          } } : {}),
        } }),
      });
      if (!legacy) expect(response.headers.has('mcp-session-id')).toBe(false);
      return response;
    };
    const names = async (response: Response) => {
      expect(response.status).toBe(200);
      return (await response.json() as any).result.tools.map((tool: { name: string }) => tool.name).sort();
    };
    const readTools = ['memorix_detail', 'memorix_history', 'memorix_search', 'memorix_session_start'];
    expect(await names(await send(0, f.otherCredential, 'tools/list'))).toEqual(readTools);
    expect(await names(await send(1, writer, 'tools/list'))).toEqual(readTools);
    expect(await names(await send(0, writer, 'tools/list'))).toEqual([...readTools, 'memorix_operation'].sort());
    const initialize = await send(0, writer, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy-test', version: '1.0.0' },
    }, undefined, true);
    expect(initialize.status).toBe(200);
    const session = initialize.headers.get('mcp-session-id');
    if (!session) throw new Error('Expected legacy session');
    await initialize.arrayBuffer();
    const initialized = await send(0, writer, 'notifications/initialized', {}, session, true, true);
    expect(initialized.status).toBe(202);
    await initialized.arrayBuffer();
    expect(await names(await send(0, writer, 'tools/list', {}, session, true))).toEqual(readTools);
    const input = { action: 'store', operationId: 'operation-mcp-01', title: 'Remote MCP decision',
      narrative: 'Recorded through MCP', entityName: 'catalog', type: 'decision', topicKey: 'mcp-write', facts: [], concepts: [] };
    const invoke = (index: number, credential: string, request: unknown, sid?: string, legacy = false) =>
      send(index, credential, 'tools/call', { name: 'memorix_operation', arguments: request }, sid, legacy);
    for (const response of [await invoke(0, f.otherCredential, input), await invoke(1, writer, input)]) {
      expect(response.status).toBe(403);
      await response.arrayBuffer();
    }
    {
      const response = await invoke(0, writer, input, session, true);
      if (response.status === 200) {
        const body = await response.json() as any;
        expect(Boolean(body.result?.isError || body.error || body.result?.structuredContent?.ok === false)).toBe(true);
      } else {
        expect([400, 403, 404]).toContain(response.status);
        await response.arrayBuffer();
      }
    }
    const call = await invoke(0, writer, input);
    expect(call.status).toBe(200);
    const result = (await call.json() as any).result.structuredContent;
    expect(result).toMatchObject({ ok: true, projectId: 'library/catalog', replayed: false,
      receipt: { action: 'store', operationId: input.operationId } });
    const lookup = await invoke(0, writer, { action: 'lookup', operationId: input.operationId });
    expect(lookup.status).toBe(200);
    expect((await lookup.json() as any).result.structuredContent).toMatchObject({ ok: true, receipt: result.receipt });
    const replay = await invoke(0, writer, input);
    expect(replay.status).toBe(200);
    expect((await replay.json() as any).result.structuredContent).toMatchObject({ ok: true, replayed: true, receipt: result.receipt });
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    const denied = await invoke(0, writer, input);
    expect(denied.status).toBe(403);
    await denied.arrayBuffer();
    expect(await names(await send(0, f.otherCredential, 'tools/list'))).toEqual(readTools);
    // Share the compiled validator, never the callback closing over each request's grant.
    const writes = registrations.mock.calls.filter(([name]) => name === 'memorix_operation');
    expect(writes.length).toBeGreaterThan(1);
    expect(new Set(writes.map(([, , handler]) => handler)).size).toBe(writes.length);
    expect(new Set(writes.map(([, config]) => config.inputSchema)).size).toBe(1);
  } finally {
    registrations.mockRestore();
    for (const server of servers) if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await modern.close();
    await old.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
