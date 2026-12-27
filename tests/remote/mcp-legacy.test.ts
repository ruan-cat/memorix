import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { grantRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('binds legacy sessions to a device and project and expires them', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  let now = 100;
  const remote = createRemoteMcpHandler({ ...f.config, timeoutMs: 1000, maxSessions: 2, now: () => now });
  const http = createServer(remote.handle);
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(0, '127.0.0.1', resolve);
    });
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const send = (method: string, params: Record<string, unknown>, session?: string, origin = f.origin, credential = f.credential, notification = false) =>
      fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`, 'mcp-project-origin': origin,
          accept: 'application/json', 'content-type': 'application/json',
          ...(session ? { 'mcp-session-id': session } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...(!notification ? { id: 1 } : {}), method, params }),
      });
    const initialize = async (credential = f.credential) => {
      const response = await send('initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy-test', version: '1.0.0' },
      }, undefined, f.origin, credential);
      expect(response.status).toBe(200);
      const session = response.headers.get('mcp-session-id');
      if (!session) throw new Error('Expected session ID');
      expect((await send('notifications/initialized', {}, session, f.origin, credential, true)).status).toBe(202);
      return session;
    };
    const detail = (session: string, origin = f.origin, credential = f.credential) =>
      send('tools/call', { name: 'memorix_detail', arguments: { ids: [f.id] } }, session, origin, credential);
    const checkDetail = async (response: Response) => {
      expect(response.status).toBe(200);
      expect((await response.json() as any).result.structuredContent.data).toMatchObject([{ id: f.id, narrative: 'second branch' }]);
    };
    const session = await initialize();
    await checkDetail(await detail(session));
    await checkDetail(await detail(session, 'git@atlas.example.invalid:library/catalog.git'));
    expect((await detail(session, f.otherOrigin)).status).toBe(404);
    expect((await detail(session, f.origin, f.otherCredential)).status).toBe(404);
    await checkDetail(await detail(session));
    now += 1001;
    expect((await detail(session)).status).toBe(404);
    const renewed = await initialize();
    expect(renewed).not.toBe(session);
    await checkDetail(await detail(renewed));
    const rotated = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin] });
    expect((await detail(renewed)).status).toBe(403);
    expect((await detail(renewed, f.origin, rotated)).status).toBe(404);
    const latest = await initialize(rotated);
    await checkDetail(await detail(latest, f.origin, rotated));
    const deleted = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: 'DELETE', headers: { authorization: `Bearer ${rotated}`, 'mcp-project-origin': f.origin, 'mcp-session-id': latest },
    });
    expect(deleted.status).toBe(200);
    expect((await detail(latest, f.origin, rotated)).status).toBe(404);
  } finally {
    if (http.listening) await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    await remote.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
