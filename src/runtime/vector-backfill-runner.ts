import { spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadDotenv } from '../config/dotenv-loader.js';
import { initProjectRoot } from '../config/yaml-loader.js';
import { prepareSearchIndex, initObservations } from '../memory/observations.js';
import { sanitizeCredentials } from '../memory/secret-filter.js';
import { initObservationStore } from '../store/obs-store.js';
import { closeAllDatabases } from '../store/sqlite-db.js';
import { isSemanticIndexAvailable, semanticIndexEnabled } from '../search/semantic-index.js';
import { MaintenanceJobStore, MaintenanceJobWorker } from './maintenance-jobs.js';
import { createProjectMaintenanceHandler } from './project-maintenance.js';
import { rollingLog } from './rolling-log.js';

const MAX_JOBS_PER_WAKE = 4;
const MAX_VECTORS_PER_WAKE = 48;
const WAKE_BUDGET_MS = 30_000;
const INTER_BATCH_DELAY_MS = 50;
const YIELD_MS = 5_000;

type WakeReason = 'contended' | 'idle' | 'completed' | 'time' | 'attempts' | 'turns' | 'retry' | 'no-progress' | 'partial' | 'failed';
interface WakeReceipt {
  trigger: 'write' | 'maintenance';
  scope: 'project';
  reason: WakeReason;
  preparationMs: number;
  executionMs: number;
  attempted: number;
  pending: boolean;
}

function recordWake(dataDir: string, receipt: WakeReceipt): void {
  rollingLog(path.join(dataDir, 'vector-backfill.log'), 256 * 1024).end(JSON.stringify(receipt) + '\n');
}

const VECTOR_BACKFILL_LOCK_FILE = '.memorix-vector-backfill.lock';
const STALE_LOCK_RECOVERY_MS = 24 * 60 * 60 * 1_000;

export interface VectorBackfillRequest {
  projectId: string;
  projectRoot: string;
  dataDir: string;
}

export interface VectorBackfillLauncherOptions {
  runnerPath?: string;
  exists?: (path: string) => boolean;
  spawn?: typeof spawn;
  lockPath?: string;
}

interface VectorBackfillLock {
  parentPid: number;
  childPid?: number;
  startedAt: number;
  projectId: string;
}

interface VectorBackfillLockHandle {
  path: string;
  setChildPid(pid: number): void;
  release(): void;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Resolve the standalone worker next to either the library or CLI bundle. */
export function resolveVectorBackfillRunnerPath(moduleUrl = import.meta.url): string {
  const moduleDir = path.dirname(fileURLToPath(moduleUrl));
  const distDir = path.basename(moduleDir) === 'cli'
    ? path.dirname(moduleDir)
    : path.basename(moduleDir) === 'runtime' && path.basename(path.dirname(moduleDir)) === 'src'
      ? path.join(path.dirname(path.dirname(moduleDir)), 'dist')
      : moduleDir;
  return path.join(distDir, 'vector-backfill-runner.js');
}

/** Parse the internal request passed from a short-lived CLI process. */
export function parseVectorBackfillRequest(raw: string): VectorBackfillRequest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('Vector backfill runner received invalid JSON input');
  }

  if (
    !value ||
    typeof value !== 'object' ||
    !isNonEmptyString((value as VectorBackfillRequest).projectId) ||
    !isNonEmptyString((value as VectorBackfillRequest).projectRoot) ||
    !isNonEmptyString((value as VectorBackfillRequest).dataDir) ||
    !path.isAbsolute((value as VectorBackfillRequest).projectRoot) ||
    !path.isAbsolute((value as VectorBackfillRequest).dataDir)
  ) {
    throw new Error('Vector backfill runner received an invalid request');
  }

  return {
    projectId: (value as VectorBackfillRequest).projectId,
    projectRoot: (value as VectorBackfillRequest).projectRoot,
    dataDir: (value as VectorBackfillRequest).dataDir,
  };
}

export function vectorBackfillLockPath(dataDir: string): string {
  return path.join(dataDir, VECTOR_BACKFILL_LOCK_FILE);
}

function processIsAlive(pid: number | undefined): boolean {
  if (!Number.isSafeInteger(pid) || pid == null || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but this process cannot signal it.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readVectorBackfillLock(lockPath: string): VectorBackfillLock | undefined {
  try {
    const value = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<VectorBackfillLock>;
    if (
      typeof value.parentPid !== 'number'
      || !Number.isSafeInteger(value.parentPid)
      || typeof value.startedAt !== 'number'
      || !Number.isFinite(value.startedAt)
      || typeof value.projectId !== 'string'
    ) return undefined;
    return {
      parentPid: value.parentPid,
      ...(typeof value.childPid === 'number' ? { childPid: value.childPid } : {}),
      startedAt: value.startedAt,
      projectId: value.projectId,
    };
  } catch {
    return undefined;
  }
}

function writeVectorBackfillLock(lockPath: string, value: VectorBackfillLock): void {
  writeFileSync(lockPath, `${JSON.stringify(value)}\n`, 'utf8');
}

function acquireVectorBackfillLock(
  dataDir: string,
  projectId: string,
  preferredPath?: string,
): VectorBackfillLockHandle | undefined {
  const lockPath = preferredPath ?? vectorBackfillLockPath(dataDir);
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const initial: VectorBackfillLock = {
    parentPid: process.pid,
    startedAt: Date.now(),
    projectId,
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, `${JSON.stringify(initial)}\n`, 'utf8');
      } finally {
        closeSync(fd);
      }
      let childPid: number | undefined;
      return {
        path: lockPath,
        setChildPid(pid: number) {
          childPid = pid;
          try {
            writeVectorBackfillLock(lockPath, { ...initial, childPid: pid });
          } catch {
            // The child can still release the lock on normal shutdown; a dead
            // owner is recoverable on the next launch.
          }
        },
        release() {
          const current = readVectorBackfillLock(lockPath);
          if (!current || current.startedAt !== initial.startedAt || current.parentPid !== initial.parentPid
            || (current.childPid != null && current.childPid !== childPid)) return;
          try { unlinkSync(lockPath); } catch { /* already released */ }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return undefined;
      const existing = readVectorBackfillLock(lockPath);
      const ownerAlive = existing && (processIsAlive(existing.childPid) || processIsAlive(existing.parentPid));
      if (ownerAlive) return undefined;

      // A malformed lock is not deleted immediately: another process may be
      // between create and write. A dead, well-formed owner is safe to reap;
      // an unreadable lock needs a long recovery window so it cannot cause a
      // second heavy worker during a slow filesystem operation.
      let stale = false;
      try {
        stale = Date.now() - statSync(lockPath).mtimeMs >= STALE_LOCK_RECOVERY_MS;
      } catch {
        stale = false;
      }
      if (!existing && !stale) return undefined;
      try { unlinkSync(lockPath); } catch { return undefined; }
    }
  }
  return undefined;
}

export function releaseVectorBackfillLock(lockPath = process.env.MEMORIX_VECTOR_BACKFILL_LOCK): void {
  if (!lockPath) return;
  const lock = readVectorBackfillLock(lockPath);
  if (!lock || lock.childPid !== process.pid) return;
  try { unlinkSync(lockPath); } catch { /* already released */ }
}

/**
 * Start a detached one-shot worker. The caller has already persisted the
 * observation and durable vector job, so failure to start is recoverable by a
 * later MCP or control-plane session.
 */
export function launchDetachedVectorBackfill(
  request: VectorBackfillRequest,
  options: VectorBackfillLauncherOptions = {},
): boolean {
  const runnerPath = options.runnerPath ?? resolveVectorBackfillRunnerPath();
  const exists = options.exists ?? existsSync;
  if (!exists(runnerPath)) return false;

  const lock = acquireVectorBackfillLock(request.dataDir, request.projectId, options.lockPath);
  if (!lock) {
    // The caller persisted the project job before attempting to launch.
    recordWake(request.dataDir, {
      trigger: 'write', scope: 'project', reason: 'contended', preparationMs: 0,
      executionMs: 0, attempted: 0, pending: true,
    });
    return false;
  }

  try {
    const child = (options.spawn ?? spawn)(process.execPath, [runnerPath], {
      cwd: request.projectRoot,
      // On Windows, libuv puts non-detached children in a kill-on-close job.
      // unref() lets the CLI exit but cannot keep the worker alive at exit.
      detached: true,
      stdio: 'ignore',
      // The request contains only local project metadata, never credentials.
      // Environment transport avoids a live stdin pipe keeping the CLI alive.
      env: {
        ...process.env,
        MEMORIX_VECTOR_BACKFILL_REQUEST: JSON.stringify(request),
        MEMORIX_VECTOR_BACKFILL_LOCK: lock.path,
      },
      windowsHide: true,
    }) as ChildProcess;
    if (child.pid) lock.setChildPid(child.pid);
    else lock.release();
    child.once?.('error', () => {});
    child.once?.('close', () => lock.release());
    // Test doubles and unusual spawn adapters may not expose ChildProcess
    // events. Do not leave a lock behind when there is no lifecycle to own it.
    if (typeof child.once !== 'function') lock.release();
    child.unref();
    return Boolean(child.pid);
  } catch {
    lock.release();
    return false;
  }
}

/** Bound a detached wake, never interrupting a write already in flight. */
export async function executeVectorBackfill(
  request: VectorBackfillRequest,
  report?: (receipt: WakeReceipt) => void,
) {
  if (!isNonEmptyString(request.projectId)) throw new Error('Missing vector backfill project');
  const start = performance.now();
  const vectorBudget = { deadline: start + WAKE_BUDGET_MS, remaining: MAX_VECTORS_PER_WAKE };
  const expired = () => performance.now() >= vectorBudget.deadline;
  initProjectRoot(request.projectRoot);
  loadDotenv(request.projectRoot);
  await initObservationStore(request.dataDir);
  const queue = new MaintenanceJobStore(request.dataDir);
  if (!expired()) await initObservations(request.dataDir, { backfillProjectId: request.projectId });
  const requirePersistentVectors = !expired() && semanticIndexEnabled() && await isSemanticIndexAvailable();
  if (!expired()) {
    await prepareSearchIndex({ awaitMissingVectors: true, requirePersistentVectors, deadline: vectorBudget.deadline });
  }

  const prepared = performance.now();
  const worker = new MaintenanceJobWorker(
    queue,
    createProjectMaintenanceHandler(request.projectId, request.dataDir, request.projectRoot, { vectorBudget }),
    { projectId: request.projectId, kinds: ['vector-backfill'] },
  );
  let result: Awaited<ReturnType<typeof worker.runOnce>> = { state: 'idle' };
  let reason: WakeReason = 'turns';
  for (let turn = 0; turn < MAX_JOBS_PER_WAKE; turn++) {
    if (turn > 0) {
      if (vectorBudget.deadline - performance.now() <= INTER_BATCH_DELAY_MS) {
        reason = 'time';
        break;
      }
      await new Promise(resolve => setTimeout(resolve, INTER_BATCH_DELAY_MS));
    }
    if (expired()) { reason = 'time'; break; }
    const before = vectorBudget.remaining;
    result = await worker.runOnce();
    if (result.state === 'idle') { reason = turn ? 'completed' : 'idle'; break; }
    if (result.state === 'failed') { reason = 'failed'; break; }
    if (result.job?.status === 'retry') { reason = 'retry'; break; }
    if (expired()) { reason = 'time'; break; }
    if (result.job?.progress?.failed) { reason = 'partial'; break; }
    if (!vectorBudget.remaining) { reason = 'attempts'; break; }
    if (result.state === 'rescheduled' && before === vectorBudget.remaining) {
      reason = 'no-progress';
      break;
    }
  }

  if (reason === 'time' || reason === 'turns' || reason === 'attempts' || reason === 'no-progress' || reason === 'partial') {
    queue.deferVectorBackfill(request.projectId, YIELD_MS);
  }
  if (report) {
    const pending = queue.hasVectorBackfill(request.projectId);
    report({
      trigger: process.env.MEMORIX_VECTOR_BACKFILL_LOCK ? 'write' : 'maintenance',
      scope: 'project', reason: !pending && result.state === 'completed' ? 'completed' : reason,
      preparationMs: Math.round(prepared - start), executionMs: Math.round(performance.now() - prepared),
      attempted: MAX_VECTORS_PER_WAKE - vectorBudget.remaining, pending,
    });
  }
  return result;
}

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.once('error', reject);
    process.stdin.once('end', () => resolve(raw));
  });
}

export async function main(): Promise<void> {
  let standalone: VectorBackfillLockHandle | undefined;
  try {
    const raw = process.env.MEMORIX_VECTOR_BACKFILL_REQUEST ?? await readStdin();
    const request = parseVectorBackfillRequest(raw);
    // A direct maintenance invocation has no launcher to reserve the shared lock.
    if (!process.env.MEMORIX_VECTOR_BACKFILL_LOCK) {
      standalone = acquireVectorBackfillLock(request.dataDir, request.projectId);
      if (!standalone) {
        recordWake(request.dataDir, {
          trigger: 'maintenance', scope: 'project', reason: 'contended',
          preparationMs: 0, executionMs: 0, attempted: 0, pending: true,
        });
        return;
      }
    }
    await executeVectorBackfill(request, receipt => recordWake(request.dataDir, receipt));
  } catch (error) {
    const detail = sanitizeCredentials(error instanceof Error ? error.message : String(error));
    process.stderr.write(`[memorix] vector backfill worker failed: ${detail}\n`);
    process.exitCode = 1;
  } finally {
    standalone?.release();
    releaseVectorBackfillLock();
    closeAllDatabases();
  }
}

if (process.argv[1] && process.argv[1].endsWith('vector-backfill-runner.js')) {
  void main();
}
