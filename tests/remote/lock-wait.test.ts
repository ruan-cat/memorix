import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { prepareRollbackStore, remoteTransaction, RetryLock, waitForRemoteLock, type HttpAttempt } from '../../src/remote/lock-wait.js';

describe('waitForRemoteLock', () => {
  it('returns the original result on the first attempt', async () => {
    const result = { ok: true };
    const work = vi.fn(() => result);
    expect(await waitForRemoteLock(new AbortController().signal, work)).toBe(result);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('reuses the attempt object when retrying a lock', async () => {
    const result = { ok: true };
    const attempts: object[] = [];
    const work = vi.fn((attempt: HttpAttempt) => {
      attempts.push(attempt);
      if (attempts.length < 3) throw new RetryLock();
      return result;
    });
    expect(await waitForRemoteLock(new AbortController().signal, work)).toBe(result);
    expect(work).toHaveBeenCalledTimes(3);
    expect(attempts[1]).toBe(attempts[0]);
    expect(attempts[2]).toBe(attempts[0]);
  });

  it('does not call work when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const work = vi.fn();
    expect(await waitForRemoteLock(controller.signal, work)).toEqual({ ok: false, code: 'storage_error' });
    expect(work).not.toHaveBeenCalled();
  });

  it('does not retry after work aborts the signal', async () => {
    const controller = new AbortController();
    const work = vi.fn(() => {
      controller.abort();
      throw new RetryLock();
    });
    expect(await waitForRemoteLock(controller.signal, work)).toEqual({ ok: false, code: 'storage_error' });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('propagates other errors without retrying', async () => {
    const error = new Error('unexpected');
    const work = vi.fn(() => { throw error; });
    await expect(waitForRemoteLock(new AbortController().signal, work)).rejects.toBe(error);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('stops retrying when the deadline has elapsed', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const work = vi.fn(() => {
        now += 4001;
        throw new RetryLock();
      });
      expect(await waitForRemoteLock(new AbortController().signal, work)).toEqual({ ok: false, code: 'storage_error' });
      expect(work).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });
});

it('releases a blocked commit and waits for the final lock before doing more work', () => {
  const root = mkdtempSync(join(tmpdir(), 'mx-rollback-'));
  const file = join(root, 'test.db');
  const db = new DatabaseSync(file);
  const other = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('CREATE TABLE entries(id INTEGER PRIMARY KEY)');
    expect(prepareRollbackStore(db)).toBe(true);
    expect(db.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(4000);
    const request = { exclusive: false };
    expect(prepareRollbackStore(db, request)).toBe(true);
    expect(db.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(0);
    other.exec('BEGIN');
    const count = () => other.prepare('SELECT COUNT(*) AS n FROM entries').get()?.n;
    expect(count()).toBe(0);
    const write = vi.fn(() => {
      db.exec('INSERT INTO entries(id) VALUES(1)');
      return { ok: true };
    });
    const run = () => remoteTransaction(db, false, request, write);
    expect(run).toThrow(RetryLock);
    expect(db.isTransaction).toBe(false);
    expect(count()).toBe(0);
    expect(run).toThrow(RetryLock);
    expect(write).toHaveBeenCalledTimes(1);
    other.exec('ROLLBACK');
    expect(run()).toEqual({ ok: true });
    expect(count()).toBe(1);
    expect(write).toHaveBeenCalledTimes(2);
  } finally {
    other.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
