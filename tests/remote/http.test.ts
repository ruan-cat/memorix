import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createGitMemoryAnchor, createMemoryClient } from '../../src/sdk.js';
import { createRemoteReadHandler, registerRemoteProject, grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { prepareReaderSnapshot } from './snapshot.js';

describe('remote read HTTP contract', () => {
  it('rechecks grants on a reused connection and rejects invalid requests', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mx-http-'));
    const seedDir = join(root, 'seed');
    const accessDir = join(root, 'access');
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const origin = 'https://forge.invalid/team/catalog';
    const device = { accountId: 'alice', deviceId: 'laptop' };
    let server: ReturnType<typeof createServer> | undefined;
    try {
      mkdirSync(seedDir);
      mkdirSync(accessDir);
      vi.stubEnv('MEMORIX_EMBEDDING', 'off');
      const client = await createMemoryClient({
        anchor: createGitMemoryAnchor({ id: 'archive/catalog', rootPath: seedDir }), dataDir: seedDir, silent: true,
      });
      let id: number;
      try {
        ({ id } = (await client.store({ type: 'decision', entityName: 'catalog', title: 'Decision', narrative: 'Synthetic record', topicKey: 'catalog-decision', sourceDetail: 'explicit' })).observation);
      } finally {
        await client.close();
      }
      const dataDir = await prepareReaderSnapshot(seedDir);
      registerRemoteProject(accessDir, { accountId: 'alice', origin, projectId: 'archive/catalog' });
      const credential = grantRemoteDevice(accessDir, { ...device, origins: [origin] });
      server = createServer(createRemoteReadHandler({ dataDir, accessDir }));
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      const send = (body: string, token?: string, method = 'POST', path = '/v1/remote/read') => new Promise<{ status: number | undefined; headers: import('node:http').IncomingHttpHeaders; body: any; reusedSocket: boolean }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: address.port, path, method, agent, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { text += chunk; });
          res.on('end', () => {
            try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text), reusedSocket: req.reusedSocket }); } catch (error) { reject(error); }
          });
        });
        req.on('error', reject);
        req.end(body);
      });
      const bind = JSON.stringify({ action: 'bind', origin });
      const bound = await send(bind, credential);
      expect(bound.status).toBe(200);
      expect(bound.body.binding.projectId).toBe('archive/catalog');
      expect(bound.headers['cache-control']).toContain('no-store');
      expect(revokeRemoteDevice(accessDir, device)).toBe(true);
      const denied = await send(JSON.stringify({ action: 'get', origin, id }), credential);
      expect(denied.reusedSocket).toBe(true);
      expect(denied.status).toBe(403);
      expect(denied.body).toEqual({ ok: false, code: 'denied' });
      const next = grantRemoteDevice(accessDir, { ...device, deviceId: 'desktop', origins: [origin] });
      expect((await send(bind, next)).status).toBe(200);
      expect((await send('{', next)).status).toBe(400);
      expect((await send('x'.repeat(8193), next)).status).toBe(400);
      expect((await send(bind)).status).toBe(403);
      expect((await send(JSON.stringify({ action: 'store', origin }), next)).status).toBe(400);
      expect((await send(JSON.stringify({ action: 'bind', origin, projectId: 'archive/catalog' }), next)).status).toBe(400);
      expect((await send('', next, 'GET', '/wrong')).status).toBe(400);
    } finally {
      agent.destroy();
      if (server?.listening) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
