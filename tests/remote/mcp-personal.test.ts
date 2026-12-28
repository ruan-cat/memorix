import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote/access.js';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('exposes personal tools only with an explicit grant across modern and legacy MCP', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const writer = grantRemoteDevice(f.config.accessDir, {
    ...f.laptop, origins: [f.origin], personal: { personId: 'person-one', access: 'write' },
  });
  const reader = grantRemoteDevice(f.config.accessDir, {
    ...f.desktop, origins: [f.origin], personal: { personId: 'person-one', access: 'read' },
  });
  const projectOnly = grantRemoteDevice(f.config.accessDir, {
    accountId: 'alice', deviceId: 'project-only', origins: [f.origin], writeOrigins: [f.origin],
  });
  const enabled = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 6, allowWrites: true, allowPersonal: true });
  const disabled = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 6, allowWrites: true });
  const servers = [createServer(enabled.handle), createServer(disabled.handle)];
  try {
    for (const server of servers) await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const send = (index: number, credential: string, method: string, params: Record<string, unknown> = {}, session?: string, legacy = false, notification = false) => {
      const address = servers[index].address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      return fetch(`http://127.0.0.1:${address.port}/mcp`, {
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
            'io.modelcontextprotocol/clientInfo': { name: 'personal-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          } } : {}),
        } }),
      });
    };
    const names = async (response: Response) => {
      expect(response.status).toBe(200);
      return (await response.json() as any).result.tools.map((tool: { name: string }) => tool.name).sort();
    };
    const content = async (response: Response) => {
      expect(response.status).toBe(200);
      return (await response.json() as any).result.structuredContent;
    };
    const denied = async (response: Response) => {
      if (response.status === 403) { await response.arrayBuffer(); return; }
      expect(response.status).toBe(200);
      const result = (await response.json() as any).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: false, code: 'forbidden' });
    };
    const initialize = async (credential: string, index = 0) => {
      const response = await send(index, credential, 'initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'personal-legacy', version: '1.0.0' },
      }, undefined, true);
      expect(response.status).toBe(200);
      const session = response.headers.get('mcp-session-id');
      if (!session) throw new Error('Expected legacy session');
      await response.arrayBuffer();
      const initialized = await send(index, credential, 'notifications/initialized', {}, session, true, true);
      expect(initialized.status).toBe(202);
      await initialized.arrayBuffer();
      return session;
    };
    const baseline = ['memorix_detail', 'memorix_history', 'memorix_search', 'memorix_session_start'];
    expect(await names(await send(1, writer, 'tools/list'))).toEqual(baseline);
    expect(await names(await send(0, writer, 'tools/list'))).toEqual([...baseline, 'memorix_long_term'].sort());
    expect(await names(await send(0, reader, 'tools/list'))).toEqual([...baseline, 'memorix_long_term'].sort());
    expect(await names(await send(0, projectOnly, 'tools/list'))).not.toContain('memorix_long_term');
    const writerSession = await initialize(writer);
    const readerSession = await initialize(reader);
    const projectSession = await initialize(projectOnly);
    const disabledSession = await initialize(writer, 1);
    expect(await names(await send(1, writer, 'tools/list', {}, disabledSession, true))).toEqual(baseline);
    expect(await names(await send(0, writer, 'tools/list', {}, writerSession, true))).toContain('memorix_long_term');
    expect(await names(await send(0, reader, 'tools/list', {}, readerSession, true))).toContain('memorix_long_term');
    expect(await names(await send(0, projectOnly, 'tools/list', {}, projectSession, true))).not.toContain('memorix_long_term');

    const call = (credential: string, args: Record<string, unknown>, session?: string) =>
      send(0, credential, 'tools/call', { name: 'memorix_long_term', arguments: args }, session, Boolean(session));
    const add = { action: 'add', operationId: 'mcp-personal-01', scope: 'user', kind: 'semantic', portability: 'portable',
      title: 'Synthetic preference', content: 'Use the compact format.' };
    const created = await content(await call(writer, add));
    expect(created).toMatchObject({ ok: true, memory: { id: expect.any(String), state: 'qualified' },
      receipt: { operationId: add.operationId, action: 'add' }, replayed: false });
    const id = created.memory.id;
    expect(await content(await call(writer, { action: 'show', id }, writerSession))).toMatchObject({ ok: true, memory: { id } });
    expect(await content(await call(reader, { action: 'show', id }))).toMatchObject({ ok: true, memory: { id, content: add.content } });
    expect(await content(await call(reader, { action: 'list' }, readerSession))).toMatchObject({
      ok: true, memories: expect.arrayContaining([expect.objectContaining({ memory: expect.objectContaining({ id }) })]),
    });
    await denied(await call(reader, { ...add, operationId: 'mcp-readonly-01' }));
    await denied(await call(reader, { ...add, operationId: 'mcp-readonly-02' }, readerSession));
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    const revoked = await call(writer, { action: 'show', id }, writerSession);
    expect(revoked.status).toBe(403);
    await revoked.arrayBuffer();
    expect(await content(await call(reader, { action: 'show', id }, readerSession))).toMatchObject({ ok: true, memory: { id } });
  } finally {
    for (const server of servers) if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await enabled.close();
    await disabled.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
