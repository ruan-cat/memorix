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
  const contextEnabled = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 6,
    allowWrites: true, allowPersonal: true, allowPersonalContext: true });
  const contextAlone = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 6,
    allowWrites: true, allowPersonalContext: true });
  const servers = [createServer(enabled.handle), createServer(disabled.handle),
    createServer(contextEnabled.handle), createServer(contextAlone.handle)];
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
    const contextTools = [...baseline, 'memorix_long_term', 'memorix_personal_context'].sort();
    expect(await names(await send(2, writer, 'tools/list'))).toEqual(contextTools);
    expect(await names(await send(2, reader, 'tools/list'))).toEqual(contextTools);
    expect(await names(await send(2, projectOnly, 'tools/list'))).not.toContain('memorix_personal_context');
    expect(await names(await send(3, writer, 'tools/list'))).toEqual(baseline);
    const writerSession = await initialize(writer);
    const readerSession = await initialize(reader);
    const projectSession = await initialize(projectOnly);
    const disabledSession = await initialize(writer, 1);
    expect(await names(await send(1, writer, 'tools/list', {}, disabledSession, true))).toEqual(baseline);
    expect(await names(await send(0, writer, 'tools/list', {}, writerSession, true))).toEqual([...baseline, 'memorix_long_term'].sort());
    expect(await names(await send(0, reader, 'tools/list', {}, readerSession, true))).toEqual([...baseline, 'memorix_long_term'].sort());
    expect(await names(await send(0, projectOnly, 'tools/list', {}, projectSession, true))).not.toContain('memorix_long_term');
    const contextWriterSession = await initialize(writer, 2);
    const contextReaderSession = await initialize(reader, 2);
    const contextProjectSession = await initialize(projectOnly, 2);
    const contextAloneSession = await initialize(writer, 3);
    expect(await names(await send(2, writer, 'tools/list', {}, contextWriterSession, true))).toEqual(contextTools);
    expect(await names(await send(2, reader, 'tools/list', {}, contextReaderSession, true))).toEqual(contextTools);
    expect(await names(await send(2, projectOnly, 'tools/list', {}, contextProjectSession, true))).not.toContain('memorix_personal_context');
    expect(await names(await send(3, writer, 'tools/list', {}, contextAloneSession, true))).toEqual(baseline);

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

    // The writer has personal write access and only project read access.
    const projectCall = (device: string, args: Record<string, unknown>) =>
      send(0, device, 'tools/call', { name: 'memorix_operation', arguments: args });
    const projectWrite = { action: 'store', operationId: 'mcp-project-01', type: 'decision', entityName: 'catalog',
      title: 'Project-only procedure', narrative: 'Confirm a project change.', topicKey: 'project-only', facts: [], concepts: [] };
    const lookup = { action: 'lookup', operationId: projectWrite.operationId };
    await denied(await projectCall(writer, projectWrite));
    expect(await content(await projectCall(projectOnly, lookup))).toMatchObject({ ok: false, code: 'not_found' });
    expect(await content(await projectCall(projectOnly, projectWrite))).toMatchObject({ ok: true, replayed: false });
    await denied(await projectCall(writer, lookup));
    await denied(await projectCall(writer, projectWrite));

    // An unsupported audience must not be silently coerced into a different write.
    const refused = async (response: Response) => {
      expect(response.status).toBe(200);
      const envelope = await response.json() as {
        error?: { code: number }; result?: { isError?: boolean; structuredContent?: { ok: boolean } };
      };
      if (envelope.error) {
        expect(envelope.error.code).toBe(-32602);
        expect(envelope.result).toBeUndefined();
      } else {
        expect(envelope.result?.isError).toBe(true);
        expect(envelope.result?.structuredContent?.ok).not.toBe(true);
      }
    };
    for (const scope of ['project', 'team']) {
      const operationId = 'unsupported-personal-' + scope;
      const request = { ...add, operationId, scope, portability: 'project-bound' };
      await refused(await call(writer, request));
      await refused(await call(writer, request, writerSession));
      expect(await content(await call(writer, { action: 'operation', operationId }))).toMatchObject({ ok: false, code: 'not_found' });
    }
    for (const visibility of ['team', 'personal']) {
      const operationId = 'unsupported-project-' + visibility;
      await refused(await projectCall(projectOnly, { ...projectWrite, visibility, operationId }));
      expect(await content(await projectCall(projectOnly, { ...lookup, operationId }))).toMatchObject({ ok: false, code: 'not_found' });
    }

    const personalCall = (credential: string, tool: string, args: Record<string, unknown>, session?: string) =>
      send(2, credential, 'tools/call', { name: tool, arguments: args }, session, Boolean(session));
    const preference = await content(await personalCall(writer, 'memorix_long_term', {
      action: 'add', operationId: 'mcp-context-01', scope: 'user', kind: 'semantic', portability: 'portable',
      title: '周报标题', applicability: '编写周报且标题未指定时', content: '星桥42',
    }));
    expect(preference).toMatchObject({ ok: true, memory: { id: expect.any(String), state: 'qualified' } });
    const task = '给本周的周报拟一个标题，简短一些。';
    for (const [credential, session] of [[writer, undefined], [reader, contextReaderSession]] as const) {
      const page = await content(await personalCall(credential, 'memorix_personal_context', { task }, session));
      expect(page).toMatchObject({ ok: true, projectId: 'library/catalog', task,
        personal: { read: true, context: true },
        selection: { items: [expect.objectContaining({ id: preference.memory.id, summary: expect.stringContaining('星桥42') })],
          diagnostics: { selected: 1 } } });
    }
    const explicitTask = '本周周报标题指定为松果，把它原样交给我。';
    for (const session of [undefined, contextReaderSession]) {
      const page = await content(await personalCall(reader, 'memorix_personal_context', { task: explicitTask }, session));
      expect(page).toMatchObject({ ok: true, task: explicitTask, selection: { items: [], diagnostics: { selected: 0 } } });
      expect(JSON.stringify(page)).not.toContain('星桥42');
    }
    await denied(await personalCall(projectOnly, 'memorix_personal_context', { task }));
    await denied(await personalCall(projectOnly, 'memorix_personal_context', { task }, contextProjectSession));
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    const revoked = await call(writer, { action: 'show', id }, writerSession);
    expect(revoked.status).toBe(403);
    await revoked.arrayBuffer();
    const contextRevoked = await personalCall(writer, 'memorix_personal_context', { task }, contextWriterSession);
    expect(contextRevoked.status).toBe(403);
    await contextRevoked.arrayBuffer();
    const modernRevoked = await personalCall(writer, 'memorix_personal_context', { task });
    expect(modernRevoked.status).toBe(403);
    await modernRevoked.arrayBuffer();
    expect(await content(await call(reader, { action: 'show', id }, readerSession))).toMatchObject({ ok: true, memory: { id } });
    expect(await content(await personalCall(reader, 'memorix_personal_context', { task }, contextReaderSession)))
      .toMatchObject({ ok: true, selection: { items: [expect.objectContaining({ id: preference.memory.id })] } });
  } finally {
    for (const server of servers) if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await enabled.close();
    await disabled.close();
    await contextEnabled.close();
    await contextAlone.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
