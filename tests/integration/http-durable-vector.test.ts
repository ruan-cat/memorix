import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMemorixServer } from '../../src/server.js';
import { getEmbeddingProvider } from '../../src/embedding/provider.js';
import { getObservationDataDir, resetObservationRuntime, waitForMissingVectorDetection } from '../../src/memory/observations.js';
import { MaintenanceJobStore } from '../../src/runtime/maintenance-jobs.js';
import { getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb, searchObservationsDetailed } from '../../src/store/orama-store.js';
import { getMiniSkillStore, resetMiniSkillStore } from '../../src/store/mini-skill-store.js';
import { resetSessionStore } from '../../src/store/session-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import {
  createSemanticIndexProfile, resetSemanticIndexRuntime, upsertSemanticVectors,
} from '../../src/search/semantic-index.js';

const provider = vi.hoisted(() => ({
  name: 'api-durable-read', dimensions: 4, local: true,
  embed: vi.fn(async () => [1, 0, 0, 0]),
  embedBatch: vi.fn(async () => { throw new Error('read attempted document generation'); }),
}));
vi.mock('../../src/embedding/provider.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/embedding/provider.js')>(),
  getEmbeddingProvider: vi.fn(async () => provider),
  isEmbeddingExplicitlyDisabled: () => false,
}));

const projectId = 'workspace/birch';
const query = 'sunrise transport policy';
const profile = createSemanticIndexProfile(provider);
let root: string;
let data: string;
let runtime: Awaited<ReturnType<typeof createMemorixServer>>;
let search: (args: object) => Promise<any>;

beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), 'mx-vector-read-'));
  data = join(root, 'data');
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('MEMORIX_DATA_DIR', data);
  vi.stubEnv('MEMORIX_LLM', 'off');
  vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'lancedb');
  runtime = await createMemorixServer(root, undefined, undefined, {
    allowUntrackedFallback: false, deferProjectInitUntilBound: true, deferProjectRuntimeInit: true,
    dashboardMode: 'control-plane',
  });
  expect(runtime.projectId).toBe('__unresolved__');
  search = (runtime.server as any)._registeredTools.memorix_search.handler;
  for (const [i, visibility] of (['project', 'team', 'personal', 'project', 'project'] as const).entries()) {
    await getObservationStore().insert({
      id: i + 1, projectId, entityName: 'rail', type: 'decision',
      title: i === 0 ? 'Night train timetable' : i === 4 ? 'Unrelated' : 'Restricted ' + i,
      narrative: 'Nocturnal railway frequencies', facts: [], filesModified: [],
      concepts: [], tokens: 12, createdAt: new Date().toISOString(),
      status: i === 3 ? 'resolved' : 'active', visibility,
    });
  }
});
afterEach(async () => {
  runtime.handleTransportClose();
  await resetSemanticIndexRuntime();
  resetObservationRuntime();
  resetObservationStore();
  resetMiniSkillStore();
  resetSessionStore();
  closeAllDatabases();
  await resetDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function seedVectors() {
  // Deliberately stale shadow metadata. SQLite owns status and visibility.
  await upsertSemanticVectors(data, profile, [1, 2, 3, 4, 5].map(observationId => ({
    projectId, observationId, status: 'active', visibility: 'project',
    vector: observationId === 5 ? [0, 1, 0, 0] : [1, 0, 0, 0],
  })));
}

it('uses an existing vector table for a lexical miss without binding or generating documents', async () => {
  await seedVectors();
  const fast = await search({ query, scope: 'global', quality: 'fast' });
  expect(fast.structuredContent.results).toEqual([]);
  expect(provider.embed).not.toHaveBeenCalled();
  const reply = await search({ query, scope: 'global', quality: 'balanced' });
  expect(reply.structuredContent.results).toMatchObject([{ title: 'Night train timetable' }]);
  expect(reply.structuredContent.retrieval.mode).toMatch(/hybrid|vector/);
  expect(provider.embed).toHaveBeenCalledTimes(1);
  expect(provider.embedBatch).not.toHaveBeenCalled();
  expect(getObservationDataDir()).toBeNull();
  expect((await search({ query, scope: 'project', quality: 'fast' })).isError).toBe(true);
});

it('does not embed for a missing table or an unrelated project', async () => {
  vi.mocked(getEmbeddingProvider).mockClear();
  const result = await search({ query: 'night train', scope: 'global', quality: 'balanced' });
  expect(result.structuredContent.results).toMatchObject([{ title: 'Night train timetable' }]);
  expect(result.structuredContent.retrieval).toMatchObject({ mode: 'fulltext', fallbackUsed: true });
  expect(getEmbeddingProvider).not.toHaveBeenCalled();
  await seedVectors();
  const other = await searchObservationsDetailed({
    query, quality: 'balanced', durableRead: true, projectId: 'other', reader: { projectId: 'other' },
  });
  expect(other.entries).toEqual([]);
  expect(provider.embed).not.toHaveBeenCalled();
  expect(provider.embedBatch).not.toHaveBeenCalled();
});

it('reports a real lexical fallback when vector generation fails', async () => {
  await seedVectors();
  provider.embed.mockRejectedValueOnce(new Error('fixture unavailable'));
  const reply = await search({ query: 'night train', scope: 'global', quality: 'balanced' });
  expect(reply.structuredContent.results).toMatchObject([{ title: 'Night train timetable' }]);
  expect(reply.structuredContent.retrieval).toMatchObject({ mode: 'fulltext', fallbackUsed: true });
  expect(provider.embed).toHaveBeenCalledTimes(1);
  expect(provider.embedBatch).not.toHaveBeenCalled();
});

it('keeps promoted mini-skills fresh without hydrating the observation corpus', async () => {
  const fullLoad = vi.spyOn(getObservationStore(), 'loadAll');
  const skills = getMiniSkillStore();
  const args = { query: 'Zincboard', scope: 'global', quality: 'fast' };
  expect((await search(args)).structuredContent.results).toEqual([]);
  await skills.insert({
    id: 301, sourceObservationIds: [1], sourceEntity: 'rail', title: 'Zincboard',
    instruction: 'Check the timetable', trigger: 'changes', tags: [], facts: [],
    projectId, createdAt: new Date().toISOString(), usedCount: 0,
  });
  expect((await search(args)).structuredContent.results).toMatchObject([{ title: 'Zincboard' }]);
  const other = await searchObservationsDetailed({ query: 'Zincboard', quality: 'fast', durableRead: true,
    projectId: 'other', reader: { projectId: 'other' } });
  expect(other.entries).toEqual([]);
  await skills.remove(301);
  expect((await search(args)).structuredContent.results).toEqual([]);
  expect(fullLoad).not.toHaveBeenCalled();
  expect(provider.embed).not.toHaveBeenCalled();
});

it('leaves pending vector work untouched across search, binding and another read', async () => {
  const queue = new MaintenanceJobStore(data);
  const fullLoad = vi.spyOn(getObservationStore(), 'loadAll');
  const job = queue.enqueue({ kind: 'vector-backfill', projectId, dedupeKey: 'vector-backfill' });
  const project = join(root, 'birch');
  execFileSync('git', ['init', '-q', project], { windowsHide: true });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/workspace/birch.git'], {
    cwd: project, windowsHide: true,
  });
  await search({ query: 'night train', scope: 'global', quality: 'fast' });
  const start = (runtime.server as any)._registeredTools.memorix_session_start.handler;
  expect((await start({ agent: 'read-test', projectRoot: project })).isError).not.toBe(true);
  expect(runtime.projectId).toBe(projectId);
  const result = await search({ query: 'night train', scope: 'project', quality: 'balanced' });
  expect(result.structuredContent.results).toMatchObject([{ title: 'Night train timetable' }]);
  await waitForMissingVectorDetection();
  expect(fullLoad).not.toHaveBeenCalled();
  expect(queue.get(job.id)).toMatchObject({ status: 'pending', attempts: 0 });
  expect(queue.list().filter(row => row.kind === 'vector-backfill')).toHaveLength(1);
  expect(provider.embed).not.toHaveBeenCalled();
  expect(provider.embedBatch).not.toHaveBeenCalled();
});
