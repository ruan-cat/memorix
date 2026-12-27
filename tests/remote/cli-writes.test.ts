import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runRemoteCli } from '../../src/cli/remote-commands.js';
import { createRemoteMcpHandler } from '../../src/remote/mcp-http.js';
import { grantRemoteDevice } from '../../src/remote/access.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('runs authorized CLI writes, replay, preview, archive and lookup across devices', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_LLM', 'off');
  vi.stubEnv('MEMORIX_CLI_ACTOR_ID', undefined);
  vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', undefined);
  vi.stubEnv('MEMORIX_PROJECT_ROOT', undefined);
  const f = await makeRemoteMcpFixture();
  const root = mkdtempSync(join(tmpdir(), 'mx-cli-write-'));
  const remote = createRemoteMcpHandler({ ...f.config, timeoutMs: 5000, maxSessions: 4, allowWrites: true });
  const server = createServer(remote.handle);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  let cwd: ReturnType<typeof vi.spyOn> | undefined;
  try {
    const first = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
    const second = grantRemoteDevice(f.config.accessDir, { ...f.desktop, origins: [f.origin], writeOrigins: [f.origin] });
    const httpsRoot = join(root, 'https');
    const sshRoot = join(root, 'ssh');
    for (const [path, origin] of [[httpsRoot, f.origin], [sshRoot, 'git@atlas.example.invalid:library/catalog.git']]) {
      execFileSync('git', ['init', '-q', path], { stdio: 'pipe' });
      execFileSync('git', ['-C', path, 'remote', 'add', 'origin', origin], { stdio: 'pipe' });
    }
    cwd = vi.spyOn(process, 'cwd').mockReturnValue(httpsRoot);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const endpoint = `http://127.0.0.1:${address.port}/mcp`;
    const profile = { endpoint, credential: first, write: true };
    const other = { endpoint, credential: second, write: true };
    const run = async (selected: typeof profile, ...argv: string[]) => {
      log.mockClear();
      await runRemoteCli(selected, argv);
      expect(log).toHaveBeenCalledTimes(1);
      return JSON.parse(String(log.mock.calls[0][0]));
    };
    const store = ['memory', 'store', '--title', 'Synthetic pine', '--text', 'synthetic remote record', '--topic-key', 'cli-write-one', '--operation-id', 'cli-store-one', '--expected-revision', '0', '--json'];
    const created = await run(profile, ...store);
    expect(created).toMatchObject({ project: { id: 'library/catalog' }, receipt: expect.anything(), replayed: false, observation: expect.objectContaining({ title: 'Synthetic pine' }), upserted: false });
    const id = created.observation.id;
    expect(Number.isSafeInteger(id) && id > 0).toBe(true);
    cwd.mockReturnValue(sshRoot);
    const replayed = await run(other, ...store);
    expect(replayed).toMatchObject({ project: { id: 'library/catalog' }, receipt: created.receipt, replayed: true, observation: { id }, upserted: false });
    const lookedUp = await run(other, 'memory', 'operation', '--operation-id', 'cli-store-one', '--json');
    expect(lookedUp).toMatchObject({ project: { id: 'library/catalog' }, receipt: created.receipt, replayed: expect.any(Boolean) });

    const preview = await run(other, 'memory', 'resolve', '--id', String(id), '--dry-run', '--operation-id', 'cli-preview', '--json');
    expect(preview).toMatchObject({ project: { id: 'library/catalog' }, dryRun: true, status: 'resolved', wouldResolve: [id], unavailableIds: [] });
    expect(preview).not.toHaveProperty('receipt');
    expect(preview).not.toHaveProperty('replayed');
    const stillActive = await run(other, 'memory', 'detail', '--id', String(id), '--json');
    expect(stillActive.documents).toEqual([expect.objectContaining({ observationId: id })]);
    const archived = await run(other, 'memory', 'resolve', '--id', String(id), '--status', 'archived', '--operation-id', 'cli-archive-one', '--json');
    expect(archived).toMatchObject({ project: { id: 'library/catalog' }, receipt: expect.anything(), replayed: false, result: { resolved: [id], notFound: [] }, status: 'archived' });
    const after = await run(other, 'search', '--query', 'Synthetic pine', '--json');
    expect(after.entries.map((entry: { id: number }) => entry.id)).not.toContain(id);

    const next = await run(profile, 'memory', 'store', '--title', 'Synthetic spruce', '--text', 'another synthetic record', '--topic-key', 'cli-write-two', '--operation-id', '0012', '--expected-revision', '0', '--json');
    expect(next.receipt.operationId).toBe('0012');
    const nextId = next.observation.id;
    const direct = await run(profile, 'memory', 'archive', '--id', String(nextId), '--operation-id', 'cli-archive-two', '--json');
    expect(direct).toMatchObject({ project: { id: 'library/catalog' }, receipt: expect.anything(), replayed: false, result: { resolved: [nextId], notFound: [] }, status: 'archived' });
    const afterDirect = await run(profile, 'search', '--query', 'Synthetic spruce', '--json');
    expect(afterDirect.entries.map((entry: { id: number }) => entry.id)).not.toContain(nextId);
    await expect(runRemoteCli({ endpoint, credential: first }, store)).rejects.toThrow();
  } finally {
    cwd?.mockRestore();
    log.mockRestore();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await remote.close();
    f.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    vi.unstubAllEnvs();
  }
});
