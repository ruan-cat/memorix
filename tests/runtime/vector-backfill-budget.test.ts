import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { MaintenanceJobStore } from '../../src/runtime/maintenance-jobs.js';
import { createProjectMaintenanceHandler } from '../../src/runtime/project-maintenance.js';
import { executeVectorBackfill } from '../../src/runtime/vector-backfill-runner.js';

const state = vi.hoisted(() => ({
  pending: new Set<string>(), failed: new Set<string>(), saved: [] as string[],
  batches: [] as string[][], elapsed: 0, noProgress: false,
}));
vi.mock('../../src/config/yaml-loader.js', () => ({ initProjectRoot: vi.fn() }));
vi.mock('../../src/config/dotenv-loader.js', () => ({ loadDotenv: vi.fn() }));
vi.mock('../../src/store/obs-store.js', () => ({ initObservationStore: vi.fn() }));
vi.mock('../../src/search/semantic-index.js', () => ({ semanticIndexEnabled: () => false }));
vi.mock('../../src/embedding/provider.js', () => ({ isEmbeddingExplicitlyDisabled: () => false }));
vi.mock('../../src/memory/observations.js', () => ({
  initObservations: vi.fn(),
  prepareSearchIndex: vi.fn(),
  waitForMissingVectorDetection: vi.fn(),
  getVectorStatus: () => ({ missing: state.pending.size }),
  backfillVectorEmbeddings: async ({ limit }: { limit: number }) => {
    if (state.noProgress) return { attempted: 0, succeeded: 0, failed: 0 };
    const batch = [...state.pending].slice(0, limit);
    state.batches.push(batch);
    vi.advanceTimersByTime(state.elapsed);
    const saved = batch.filter(id => !state.failed.has(id));
    for (const id of saved) state.pending.delete(id);
    state.saved.push(...saved);
    return { attempted: batch.length, succeeded: saved.length, failed: batch.length - saved.length };
  },
}));

const projectId = 'private/project';
let dataDir: string;
let queue: MaintenanceJobStore;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'mx-budget-'));
  queue = new MaintenanceJobStore(dataDir);
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.clearAllMocks();
  state.pending.clear();
  state.failed.clear();
  state.batches = [];
  state.saved = [];
  state.elapsed = 0;
  state.noProgress = false;
  closeAllDatabases();
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
});

function seed(count: number, limit = 12) {
  const versions = Array.from({ length: count }, (_, i) => i + '@v1');
  state.pending = new Set(versions);
  const job = queue.enqueue({ projectId, kind: 'vector-backfill', payload: { limit }, dedupeKey: 'vector-backfill' });
  return { versions, job };
}

async function wake() {
  const report = vi.fn();
  const promise = executeVectorBackfill({ projectId, dataDir, projectRoot: dataDir }, report);
  await vi.runAllTimersAsync();
  await promise;
  expect(report).toHaveBeenCalledOnce();
  const receipt = report.mock.calls[0][0];
  expect(JSON.stringify(receipt)).not.toContain(projectId);
  expect(JSON.stringify(receipt)).not.toContain('mx-budget');
  return receipt;
}

function advanceToDue(id: string, delay: number) {
  const job = queue.get(id)!;
  expect(job.leaseOwner).toBeFalsy();
  expect(job.runAfter - Date.now()).toBe(delay);
  expect(queue.claimNext({ projectId, workerId: 'early', now: job.runAfter - 1 })).toBeUndefined();
  vi.advanceTimersByTime(delay);
}

it.each([
  { count: 120, limit: 12, batches: [12, 12, 12, 12], reason: 'attempts' },
  { count: 52, limit: 100, batches: [48], reason: 'attempts' },
  { count: 60, limit: 20, batches: [20, 20, 8], reason: 'attempts' },
  { count: 13, limit: 3, batches: [3, 3, 3, 3], reason: 'turns' },
])('limits each wake and resumes $count versions with limit $limit', async ({ count, limit, batches, reason }) => {
  const other = queue.enqueue({ projectId: 'other', kind: 'vector-backfill', dedupeKey: 'vector-backfill' });
  const { job, versions } = seed(count, limit);
  const n = batches.reduce((a, b) => a + b);
  expect(await wake()).toMatchObject({ attempted: n, reason, pending: true });
  expect(state.batches.map(b => b.length)).toEqual(batches);
  expect([...state.pending]).toEqual(versions.slice(n));
  const pending = queue.get(job.id)!;
  const again = queue.enqueue({ projectId, kind: job.kind, dedupeKey: job.dedupeKey, payload: { limit } });
  expect(again.runAfter).toBe(pending.runAfter);
  expect(await wake()).toMatchObject({ attempted: 0, reason: 'idle', pending: true });
  for (let i = 0; i < 2 && state.pending.size; i++) {
    advanceToDue(job.id, 5_000);
    await wake();
  }
  expect(state.saved).toEqual(versions);
  expect(queue.get(job.id)?.status).toBe('completed');
  expect(queue.get(other.id)).toEqual(other);
});

it.each(['prepare', 'detect', 'batch', 'yield'])('charges %s to the monotonic deadline', async phase => {
  const { job, versions } = seed(13);
  const obs = await import('../../src/memory/observations.js');
  if (phase === 'prepare') vi.mocked(obs.prepareSearchIndex).mockImplementationOnce(async () => {
    vi.advanceTimersByTime(30_000);
    return 0;
  });
  if (phase === 'detect') vi.mocked(obs.waitForMissingVectorDetection).mockImplementationOnce(async () => {
    vi.advanceTimersByTime(30_000);
  });
  if (phase === 'batch') state.elapsed = 31_000;
  if (phase === 'yield') state.elapsed = 29_975;
  const receipt = await wake();
  expect(receipt).toMatchObject({ reason: 'time', pending: true, attempted: state.elapsed ? 12 : 0 });
  if (phase === 'prepare') {
    expect(receipt.preparationMs).toBe(30_000);
    expect(queue.get(job.id)?.attempts).toBe(0);
  }
  expect([...state.pending]).toEqual(versions.slice(state.elapsed ? 12 : 0));
  state.elapsed = 0;
  advanceToDue(job.id, 5_000);
  expect(await wake()).toMatchObject({ pending: false, reason: 'completed' });
  expect(state.saved).toEqual(versions);
});

it('counts failures and leaves only failed versions and unattempted work', async () => {
  const { job, versions } = seed(50, 20);
  state.failed = new Set([versions[1], versions[4], versions[17]]);
  const remaining = [...state.failed, ...versions.slice(20)];
  expect(await wake()).toMatchObject({ reason: 'partial', attempted: 20, pending: true });
  expect([...state.pending]).toEqual(remaining);
  advanceToDue(job.id, 5_000);
  state.failed.clear();
  const result = await wake();
  expect(result.executionMs).toBeGreaterThanOrEqual(50);
  expect(state.batches.slice(1).flat()).toEqual(remaining);
  expect([...state.saved].sort()).toEqual([...versions].sort());
});

it('starts exponential retry after a slow failure, independent of the claim time', async () => {
  const { job, versions } = seed(50, 100);
  state.failed = new Set(versions);
  state.elapsed = 65_000;
  for (const delay of [60_000, 120_000]) {
    expect(await wake()).toMatchObject({ reason: 'retry', attempted: 48, pending: true });
    expect(queue.get(job.id)?.status).toBe('retry');
    expect([...state.pending]).toEqual(versions);
    advanceToDue(job.id, delay);
  }
  state.failed.clear();
  state.elapsed = 0;
  await wake();
  advanceToDue(job.id, 5_000);
  await wake();
  expect(state.saved).toEqual(versions);
});

it('yields on no progress and reports an empty queue separately', async () => {
  expect(await wake()).toMatchObject({ reason: 'idle', pending: false, attempted: 0 });
  const { job } = seed(1);
  state.noProgress = true;
  expect(await wake()).toMatchObject({ reason: 'no-progress', attempted: 0, pending: true });
  advanceToDue(job.id, 5_000);
});

it('preserves explicit maintenance batch sizes outside a detached wake', async () => {
  const { job, versions } = seed(110, 100);
  await createProjectMaintenanceHandler(projectId, dataDir, dataDir)(job);
  expect(state.saved).toEqual(versions.slice(0, 100));
});
