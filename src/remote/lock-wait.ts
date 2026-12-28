import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from './database.js';

const WAIT_MS = 4000;
const SQLITE_BUSY = 5;
export class RetryLock extends Error {}

export interface HttpAttempt {
  exclusive: boolean;
}

/** Re-enter the complete authorization and write path with no connection held across a yield. */
export async function waitForRemoteLock<T>(signal: AbortSignal, run: (attempt: HttpAttempt) => T) {
  const deadline = performance.now() + WAIT_MS;
  const attempt: HttpAttempt = { exclusive: false };
  let pause = 10;
  while (!signal.aborted && performance.now() < deadline) {
    try {
      return run(attempt);
    } catch (error) {
      if (!(error instanceof RetryLock)) throw error;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0 || signal.aborted) break;
    await delay(Math.min(pause, remaining));
    pause = Math.min(pause * 2, 100);
  }
  return { ok: false, code: 'storage_error' } as const;
}

/** Preserve the direct API's timeout even for the initial journal-mode query. */
export function prepareRollbackStore(db: DatabaseSync, attempt?: HttpAttempt): boolean {
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${attempt ? 0 : WAIT_MS}`);
  return db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete';
}

/** DatabaseSync must not sleep on the HTTP event loop. */
export function remoteTransaction<T extends { ok: boolean }>(
  db: DatabaseSync, readOnly: boolean, attempt: HttpAttempt | undefined, work: () => T,
): T {
  let started = false;
  try {
    db.exec(readOnly ? 'BEGIN' : attempt?.exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
    started = true;
    const result = work();
    db.exec(result.ok ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    if (!attempt || readOnly || !(error instanceof Error) ||
        !('errcode' in error) || error.errcode !== SQLITE_BUSY) throw error;
    if (started) {
      // Only retry an unambiguously rolled-back write. When a reader blocked COMMIT,
      // acquire the final lock before redoing any work to avoid repeated journal writes.
      if (!db.isTransaction) throw error;
      db.exec('ROLLBACK');
      attempt.exclusive = true;
    }
    throw new RetryLock();
  }
}
