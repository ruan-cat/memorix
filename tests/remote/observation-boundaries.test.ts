import { promises as fs } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => null,
  isVectorSearchAvailable: async () => false,
  isEmbeddingExplicitlyDisabled: () => true,
  resetProvider: () => {},
}));
vi.mock('../../src/llm/provider.js', () => ({
  initLLM: () => null, isLLMEnabled: () => false, getLLMConfig: () => null, setLLMConfig: () => {},
}));
vi.mock('../../src/config.js', () => ({
  getLLMApiKey: () => null, getLLMProvider: () => 'openai',
  getLLMModel: (fallback?: string) => fallback ?? 'gpt-4.1-nano',
  getLLMBaseUrl: (fallback?: string) => fallback ?? 'https://api.openai.com/v1',
}));

import { createMemorixServer } from '../../src/server.js';
import { resetDb } from '../../src/store/orama-store.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { resetResolvedConfigCache } from '../../src/config/resolved-config.js';
import { resetTomlConfigCache } from '../../src/config/toml-loader.js';
import { grantRemoteDevice, readRemoteProject } from '../../src/remote-reader.js';
import { runRemoteOperation } from '../../src/remote/write.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

type Result = { isError?: boolean; content?: Array<{ type: string; text?: string }> };
type Handler = (args: Record<string, unknown>) => Promise<Result>;
function handler(server: unknown, name: string): Handler {
  const registered = (server as { _registeredTools?: Record<string, { handler: Handler }> })._registeredTools;
  const result = registered?.[name]?.handler;
  if (!result) throw new Error(`Missing tool: ${name}`);
  return result;
}
function text(result: Result): string {
  return (result.content ?? []).filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
}
function agentId(result: Result): string {
  const id = text(result).match(/Agent ID: (\S+)/)?.[1];
  if (!id) throw new Error('Missing synthetic agent ID');
  return id;
}

it('rechecks actual team membership and keeps a shared personal handoff read-only', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mx-observation-boundaries-'));
  const dataDir = path.join(root, 'data');
  const projectDir = path.join(root, 'project');
  const previousDataDir = process.env.MEMORIX_DATA_DIR;
  process.env.MEMORIX_DATA_DIR = dataDir;
  await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
  resetTomlConfigCache();
  resetResolvedConfigCache();
  resetObservationStore();
  await resetDb();
  try {
    const owner = await createMemorixServer(projectDir, undefined, undefined, { toolProfile: 'team' });
    const peer = await createMemorixServer(projectDir, undefined, undefined, { toolProfile: 'team' });
    const startOwner = handler(owner.server, 'memorix_session_start');
    const startPeer = handler(peer.server, 'memorix_session_start');
    const ownerId = agentId(await startOwner({ agent: 'boundary-owner', agentType: 'codex', joinTeam: true }));
    const peerId = agentId(await startPeer({ agent: 'boundary-peer', agentType: 'claude-code', joinTeam: true }));
    const store = handler(owner.server, 'memorix_store');
    const team = { entityName: 'boundary-team', type: 'decision', topicKey: 'boundary-team',
      title: 'Boundary team record', narrative: 'A shared team decision.', visibility: 'team' };
    expect((await store(team)).isError).not.toBe(true);
    expect((await store({ entityName: 'boundary-project', type: 'decision', topicKey: 'boundary-project',
      title: 'Boundary project record', narrative: 'A shared project decision.' })).isError).not.toBe(true);
    const handoff = await handler(owner.server, 'memorix_handoff')({
      fromAgentId: ownerId, toAgentId: peerId, taskId: 'boundary-task',
      summary: 'Boundary targeted handoff', context: 'A synthetic shared handoff.',
    });
    expect(handoff.isError).not.toBe(true);
    const id = text(handoff).match(/Observation: #(\d+)/)?.[1];
    if (!id) throw new Error('Missing synthetic handoff ID');
    const detail = handler(peer.server, 'memorix_detail');
    expect(text(await detail({ ids: [Number(id)] }))).toContain('A synthetic shared handoff.');
    const peerStore = handler(peer.server, 'memorix_store');
    const overwrite = await peerStore({ entityName: 'team-handoff', type: 'session-request',
      topicKey: `handoff:boundary-task:${ownerId}`, title: 'Peer update', narrative: 'A peer update.' });
    expect(overwrite.isError).toBe(true);
    expect(text(await detail({ ids: [Number(id)] }))).toContain('A synthetic shared handoff.');

    const search = handler(peer.server, 'memorix_search');
    expect(text(await search({ query: 'Boundary team record' }))).toContain('| Boundary team record |');
    expect((await peerStore({ ...team, narrative: 'An active member update.' })).isError).not.toBe(true);
    expect((await handler(owner.server, 'team_manage')({ action: 'leave', agentId: peerId })).isError).not.toBe(true);
    expect(text(await search({ query: 'Boundary team record' }))).not.toContain('| Boundary team record |');
    expect(text(await search({ query: 'Boundary project record' }))).toContain('| Boundary project record |');
    expect((await peerStore({ ...team, narrative: 'An inactive member update.' })).isError).toBe(true);
    expect(text(await handler(owner.server, 'memorix_search')({ query: 'Boundary team record' }))).toContain('| Boundary team record |');
  } finally {
    if (previousDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = previousDataDir;
    resetTomlConfigCache();
    resetResolvedConfigCache();
    resetObservationStore();
    await resetDb();
    closeAllDatabases();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 90_000);

it('does not mutate remote team or personal topics while project writes work', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const credential = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
    const db = new DatabaseSync(path.join(f.config.dataDir, 'memorix.db'));
    try {
      const original = db.prepare('SELECT visibility, narrative FROM observations WHERE id=?').get(f.id);
      if (!original) throw new Error('Missing synthetic project observation');
      const run = (request: unknown) => runRemoteOperation(f.config, credential, f.origin, request);
      const store = { action: 'store', operationId: 'boundary-project', title: 'New project decision',
        narrative: 'A synthetic project write.', entityName: 'catalog', type: 'decision',
        topicKey: 'boundary-project', facts: [], concepts: [] };
      expect(run(store)).toMatchObject({ ok: true, replayed: false, receipt: { changes: [{ changed: true }] } });
      for (const visibility of ['team', 'personal'] as const) {
        db.prepare('UPDATE observations SET visibility=? WHERE id=?').run(visibility, f.id);
        expect(readRemoteProject(f.config, credential, { action: 'get', origin: f.origin, id: f.id }))
          .toMatchObject({ ok: true, data: null });
        expect(run({ ...store, operationId: `boundary-${visibility}`, topicKey: 'branch' }))
          .toMatchObject({ ok: false, code: 'unavailable' });
        expect(run({ action: 'resolve', operationId: `boundary-resolve-${visibility}`, ids: [f.id] }))
          .toMatchObject({ ok: false, code: 'not_found' });
        expect(db.prepare('SELECT visibility, narrative FROM observations WHERE id=?').get(f.id))
          .toMatchObject({ visibility, narrative: original.narrative });
      }
    } finally {
      db.close();
    }
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
