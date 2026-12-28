import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('exposes opted-in sessions to authorized legacy and modern clients', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const grant = (device: typeof f.laptop) => grantRemoteDevice(f.config.accessDir, {
    ...device, origins: [f.origin], writeOrigins: [f.origin],
  });
  const writer = grant(f.laptop);
  const second = grant(f.desktop);
  const reader = grantRemoteDevice(f.config.accessDir, { accountId: 'alice', deviceId: 'reader', origins: [f.origin] });
  const enabled = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4, allowWrites: true, allowSessions: true });
  const disabled = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4, allowWrites: true });
  const servers = [createServer(enabled.handle), createServer(disabled.handle)];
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
            'io.modelcontextprotocol/clientInfo': { name: 'session-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          } } : {}),
        } }),
      });
      if (!legacy) expect(response.headers.has('mcp-session-id')).toBe(false);
      return response;
    };
    const names = async (response: Response) => {
      expect(response.status).toBe(200);
      return (await response.json() as any).result.tools.map((tool: { name: string }) => tool.name);
    };
    expect(await names(await send(0, writer, 'tools/list'))).toContain('memorix_session');
    expect(await names(await send(0, reader, 'tools/list'))).not.toContain('memorix_session');
    expect(await names(await send(1, writer, 'tools/list'))).not.toContain('memorix_session');
    const init = await send(0, writer, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy-test', version: '1.0.0' },
    }, undefined, true);
    expect(init.status).toBe(200);
    const session = init.headers.get('mcp-session-id');
    if (!session) throw new Error('Expected session ID');
    await init.arrayBuffer();
    const initialized = await send(0, writer, 'notifications/initialized', {}, session, true, true);
    expect(initialized.status).toBe(202);
    await initialized.arrayBuffer();
    expect(await names(await send(0, writer, 'tools/list', {}, session, true))).toContain('memorix_session');
    const call = (credential: string, name: string, args: Record<string, unknown>, legacy = false) =>
      send(0, credential, 'tools/call', { name, arguments: args }, legacy ? session : undefined, legacy);
    const content = async (response: Response) => {
      expect(response.status).toBe(200);
      return (await response.json() as any).result.structuredContent;
    };
    expect(await content(await call(writer, 'memorix_session_start', { agent: 'codex' }, true)))
      .toMatchObject({ ok: true, binding: { projectId: 'library/catalog', capabilities: { write: false } } });
    expect(await content(await call(second, 'memorix_session', { action: 'context' })))
      .toMatchObject({ ok: true, projectId: 'library/catalog', recent: [], stats: { completed: 0 } });
    expect(await content(await call(writer, 'memorix_session', { action: 'start', sessionId: 'flow-01', agent: 'codex' }, true)))
      .toMatchObject({ ok: true, projectId: 'library/catalog' });
    expect(await content(await call(writer, 'memorix_session', { action: 'end', sessionId: 'flow-01', summary: 'Birch Handoff' }, true)))
      .toMatchObject({ ok: true, projectId: 'library/catalog' });
    expect(await content(await call(second, 'memorix_session', { action: 'context' })))
      .toMatchObject({ ok: true, projectId: 'library/catalog', recent: [{ summary: 'Birch Handoff' }], stats: { completed: 1 } });
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    const denied = await call(writer, 'memorix_session', { action: 'context' }, true);
    expect(denied.status).toBe(403);
    await denied.arrayBuffer();
  } finally {
    for (const server of servers) if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await enabled.close();
    await disabled.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
