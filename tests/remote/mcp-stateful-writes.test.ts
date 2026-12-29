import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('supports authorized stateful project writes independently of agent labels', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const grant = (device: typeof f.laptop) => grantRemoteDevice(f.config.accessDir, {
    ...device, origins: [f.origin], writeOrigins: [f.origin],
  });
  const reader = grantRemoteDevice(f.config.accessDir, {
    accountId: f.laptop.accountId, deviceId: 'reader', origins: [f.origin],
  });
  const first = grant(f.laptop);
  const second = grant(f.desktop);
  const remote = createRemoteMcpHandler({
    ...f.config, timeoutMs: 5000, maxSessions: 4, allowWrites: true, allowStatefulWrites: true,
  });
  const http = createServer(remote.handle);
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(0, '127.0.0.1', resolve);
    });
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const send = (credential: string, method: string, params: Record<string, unknown>, session?: string, notification = false) =>
      fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`, 'mcp-project-origin': f.origin,
          accept: 'application/json', 'content-type': 'application/json',
          ...(session ? { 'mcp-session-id': session } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...(!notification ? { id: 1 } : {}), method, params }),
      });
    const initialize = async (credential: string) => {
      const response = await send(credential, 'initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stateful-test', version: '1.0.0' },
      });
      expect(response.status).toBe(200);
      const session = response.headers.get('mcp-session-id');
      if (!session) throw new Error('Expected MCP session ID');
      await response.arrayBuffer();
      const initialized = await send(credential, 'notifications/initialized', {}, session, true);
      expect(initialized.status).toBe(202);
      await initialized.arrayBuffer();
      return session;
    };
    const content = async (response: Response) => {
      expect(response.status).toBe(200);
      const body = await response.json() as any;
      expect(body.error).toBeUndefined();
      expect(body.result.isError).not.toBe(true);
      return body.result.structuredContent;
    };
    const call = (credential: string, session: string, name: string, args: Record<string, unknown>) =>
      send(credential, 'tools/call', { name, arguments: args }, session);
    const readerSession = await initialize(reader);
    const catalog = await send(reader, 'tools/list', {}, readerSession);
    expect((await catalog.json() as any).result.tools.map((tool: { name: string }) => tool.name))
      .toEqual(expect.not.arrayContaining(['memorix_operation']));
    const firstSession = await initialize(first);
    const secondSession = await initialize(second);
    for (const [credential, session] of [[first, firstSession], [second, secondSession]]) {
      const response = await send(credential, 'tools/list', {}, session);
      expect(response.status).toBe(200);
      const body = await response.json() as any;
      expect(body.result.tools.map((tool: { name: string }) => tool.name)).toContain('memorix_operation');
    }

    expect(await content(await call(first, firstSession, 'memorix_session_start', {}))).toMatchObject({ ok: true });
    const store = {
      action: 'store', operationId: 'stateful-store-01', title: 'Synthetic stateful decision',
      narrative: 'First stateful write', entityName: 'catalog', type: 'decision',
      topicKey: 'stateful-decision', facts: [], concepts: [], expectedRevision: 0,
    };
    const denied = await call(reader, readerSession, 'memorix_operation', store);
    expect((await denied.json() as any).result).toMatchObject({ isError: true, structuredContent: { ok: false, code: 'forbidden' } });
    const created = await content(await call(first, firstSession, 'memorix_operation', store));
    expect(created).toMatchObject({ ok: true, replayed: false, receipt: {
      action: 'store', operationId: store.operationId, changes: [{ revisionCount: 1, changed: true }],
    } });
    const id = created.receipt.changes[0].id;
    expect(Number.isSafeInteger(id) && id > 0).toBe(true);

    expect(await content(await call(first, firstSession, 'memorix_session_start', { agent: 'codex' }))).toMatchObject({ ok: true });
    expect(await content(await call(first, firstSession, 'memorix_session_start', { agent: 'claude-code' }))).toMatchObject({ ok: true });
    const update = { ...store, operationId: 'stateful-store-02', narrative: 'Updated stateful write', expectedRevision: 1 };
    const updated = await content(await call(first, firstSession, 'memorix_operation', update));
    expect(updated).toMatchObject({ ok: true, replayed: false, receipt: {
      action: 'store', operationId: update.operationId, changes: [{ id, revisionCount: 2, changed: true }],
    } });

    expect(await content(await call(second, secondSession, 'memorix_session_start', { agent: 'cursor' }))).toMatchObject({ ok: true });
    const detail = await content(await call(second, secondSession, 'memorix_detail', { ids: [id] }));
    expect(detail).toMatchObject({ ok: true, data: [{ id, narrative: update.narrative }] });
    const replay = await content(await call(second, secondSession, 'memorix_operation', update));
    expect(replay).toMatchObject({ ok: true, replayed: true, receipt: updated.receipt });
    const preview = await content(await call(second, secondSession, 'memorix_operation', {
      action: 'resolve', operationId: 'stateful-preview-01', ids: [id], dryRun: true,
    }));
    expect(preview).toMatchObject({ ok: true, dryRun: true, wouldResolve: [id], unavailableIds: [] });
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    const revoked = await call(first, firstSession, 'memorix_operation', update);
    expect(revoked.status).toBe(403);
    await revoked.arrayBuffer();
    const after = await content(await call(second, secondSession, 'memorix_detail', { ids: [id] }));
    expect(after).toMatchObject({ ok: true, data: [{ id, narrative: update.narrative }] });
  } finally {
    if (http.listening) await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    await remote.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
