import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { MaintenanceJobStore } from '../../src/runtime/maintenance-jobs.js';
import { createProjectMaintenanceHandler } from '../../src/runtime/project-maintenance.js';
import { executeVectorBackfill } from '../../src/runtime/vector-backfill-runner.js';

const state = vi.hoisted(() => ({ missing: 0, failures: 0, batchMs: 0, limits: [] as number[] }));
vi.mock('../../src/config/yaml-loader.js', () => ({ initProjectRoot: vi.fn() }));
vi.mock('../../src/config/dotenv-loader.js', () => ({ loadDotenv: vi.fn() }));
vi.mock('../../src/store/obs-store.js', () => ({ initObservationStore: vi.fn() }));
vi.mock('../../src/search/semantic-index.js', () => ({ semanticIndexEnabled: () => false }));
vi.mock('../../src/embedding/provider.js', () => ({ isEmbeddingExplicitlyDisabled: () => false }));
vi.mock('../../src/memory/observations.js', () => ({
  initObservations: vi.fn(),
  prepareSearchIndex: vi.fn(),
  waitForMissingVectorDetection: vi.fn(),
  getVectorStatus: () => ({ missing: state.missing }),
  backfillVectorEmbeddings: async ({ limit }: { limit: number }) => {
    state.limits.push(limit);
    if (state.batchMs) vi.advanceTimersByTime(state.batchMs);
    const attempted = Math.min(limit, state.missing);
    const failed = Math.min(state.failures, attempted);
    state.failures -= failed;
    state.missing -= attempted - failed;
    return { attempted, succeeded: attempted - failed, failed };
  },
}));

it.each([120, 13])('bounds a detached wake and resumes %i missing vectors', async missing => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mx-wake-'));
  const projectId = 'org/fixture';
  const request = { projectId, dataDir, projectRoot: dataDir };
  try {
    state.missing = missing;
    state.limits = [];
    const queue = new MaintenanceJobStore(dataDir);
    const job = queue.enqueue({ projectId, kind: 'vector-backfill', dedupeKey: 'vector-backfill', payload: { limit: 12 } });
    await executeVectorBackfill(request);
    expect(state.limits.length).toBe(Math.min(4, Math.ceil(missing / 12)));
    expect(state.missing).toBe(Math.max(0, missing - 48));
    if (missing > 48) {
      expect(queue.get(job.id)?.status).toBe('pending');
      await executeVectorBackfill(request);
      expect(state.missing).toBe(24);
      await executeVectorBackfill(request);
    }
    expect(state.missing).toBe(0);
    expect(queue.get(job.id)?.status).toBe('completed');
  } finally {
    closeAllDatabases();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

it.each([
  { phase: 'preparation', expected: 0 },
  { phase: 'detection', expected: 0 },
  { phase: 'in-flight batch', expected: 1 },
  { phase: 'yield', expected: 1 },
  { phase: 'short batches', expected: 2 },
])('counts $phase against the wake deadline and resumes later', async ({ phase, expected }) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mx-deadline-'));
  const projectId = 'org/fixture';
  const request = { projectId, dataDir, projectRoot: dataDir };
  const queue = new MaintenanceJobStore(dataDir);
  const job = queue.enqueue({ projectId, kind: 'vector-backfill', dedupeKey: 'vector-backfill', payload: { limit: 12 } });
  state.missing = 13;
  state.limits = [];
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    const observations = await import('../../src/memory/observations.js');
    if (phase === 'preparation') {
      vi.mocked(observations.prepareSearchIndex).mockImplementationOnce(async () => {
        vi.advanceTimersByTime(30_000);
        return 0;
      });
    }
    if (phase === 'detection') {
      vi.mocked(observations.waitForMissingVectorDetection).mockImplementationOnce(async () => {
        vi.advanceTimersByTime(30_000);
      });
    }
    state.batchMs = phase === 'yield' ? 29_975 : 30_000;
    if (phase === 'short batches') state.batchMs = 1;
    const started = performance.now();
    const wake = executeVectorBackfill(request);
    await vi.runAllTimersAsync();
    await wake;
    expect(state.limits).toHaveLength(expected);
    if (phase === 'short batches') {
      expect(performance.now() - started).toBeGreaterThanOrEqual(52);
      expect(queue.get(job.id)?.status).toBe('completed');
      return;
    }
    expect(queue.get(job.id)?.status).toBe('pending');
    if (phase === 'preparation') expect(queue.get(job.id)?.attempts).toBe(0);
    state.batchMs = 0;
    vi.useRealTimers();
    await executeVectorBackfill(request);
    expect(state.limits).toEqual([12, 12]);
    expect(state.missing).toBe(0);
    expect(queue.get(job.id)?.status).toBe('completed');
  } finally {
    state.batchMs = 0;
    vi.restoreAllMocks();
    vi.useRealTimers();
    closeAllDatabases();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

it.each([
  { limit: 100, failures: 0, batches: [48] },
  { limit: 20, failures: 3, batches: [20, 20, 8] },
  { limit: 100, failures: 48, batches: [48] },
])('caps attempts at 48 with limit $limit and $failures failures', async ({ limit, failures, batches }) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mx-attempts-'));
  const projectId = 'org/fixture';
  const request = { projectId, dataDir, projectRoot: dataDir };
  try {
    state.missing = 50;
    state.failures = failures;
    state.limits = [];
    const queue = new MaintenanceJobStore(dataDir);
    const job = queue.enqueue({ projectId, kind: 'vector-backfill', dedupeKey: 'vector-backfill', payload: { limit } });
    await executeVectorBackfill(request);
    expect(state.limits).toEqual(batches);
    expect(state.missing).toBe(2 + failures);
    const pending = queue.get(job.id)!;
    expect(pending.payload.limit).toBe(limit);
    if (failures === 48) {
      expect(pending.status).toBe('retry');
      expect(pending.payload.vectorBackfillFailureStreak).toBe(1);
      expect(pending.runAfter).toBeGreaterThan(Date.now());
      await executeVectorBackfill(request);
      expect(queue.get(job.id)).toEqual(pending);
      expect(state.limits).toEqual(batches);
      return;
    }
    expect(pending.status).toBe('pending');
    await executeVectorBackfill(request);
    expect(state.limits).toEqual([...batches, Math.min(48, limit)]);
    expect(state.missing).toBe(0);
    expect(queue.get(job.id)?.status).toBe('completed');
  } finally {
    state.failures = 0;
    closeAllDatabases();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

it('preserves the explicit maintenance batch size outside a detached wake', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mx-explicit-'));
  const projectId = 'org/fixture';
  try {
    state.missing = 110;
    state.limits = [];
    const queue = new MaintenanceJobStore(dataDir);
    const job = queue.enqueue({ projectId, kind: 'vector-backfill', dedupeKey: 'vector-backfill', payload: { limit: 100 } });
    await createProjectMaintenanceHandler(projectId, dataDir, dataDir)(job);
    expect(state.limits).toEqual([100]);
    expect(state.missing).toBe(10);
  } finally {
    closeAllDatabases();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});
