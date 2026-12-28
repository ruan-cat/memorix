import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveLocalMemoryOwner } from '../../src/memory/owner.js';
import { LongTermMemoryStore } from '../../src/memory/long-term-store.js';
import {
  archiveLongTermInStore,
  prepareLongTermCandidate,
  prepareLongTermSupersession,
  prepareLongTermTransition,
} from '../../src/memory/long-term.js';
import { closeDatabase, getDatabase } from '../../src/store/sqlite-db.js';

vi.mock('../../src/memory/owner.js', () => ({
  resolveLocalMemoryOwner: vi.fn(() => { throw new Error('Local owner must not be resolved'); }),
}));

let root: string;
let dir: string;
let db: DatabaseSync;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memorix-long-term-transaction-'));
  dir = join(root, 'data');
  const setup = getDatabase(dir);
  setup.pragma('journal_mode = DELETE');
  closeDatabase(dir);
  db = new DatabaseSync(join(dir, 'memorix.db'));
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE');
  vi.mocked(resolveLocalMemoryOwner).mockClear();
});

afterEach(() => {
  if (db.isTransaction) db.exec('ROLLBACK');
  db.close();
  closeDatabase(dir);
  rmSync(root, { recursive: true, force: true });
});

function candidate(title: string) {
  return prepareLongTermCandidate({
    originProjectId: 'synthetic/project',
    ownerId: 'account:synthetic',
    scope: 'user',
    kind: 'semantic',
    portability: 'portable',
    title,
    content: `Synthetic preference: ${title}`,
    origin: 'manual',
    evidence: [{ kind: 'user', referenceId: 'account:synthetic', relation: 'user-confirmed' }],
  });
}

function qualify(store: LongTermMemoryStore, id: string) {
  return prepareLongTermTransition({
    id, expected: 'candidate', next: 'qualified', event: 'qualified', reason: 'confirmed',
  })(store);
}

describe('long-term memory borrowed transaction', () => {
  it('requires an outer transaction and invalidates the store after its callback', () => {
    expect(() => LongTermMemoryStore.withTransaction(db, () => undefined)).toThrow(/active transaction/i);
    db.exec('BEGIN IMMEDIATE');
    let escaped: LongTermMemoryStore | undefined;
    LongTermMemoryStore.withTransaction(db, store => {
      escaped = store;
      expect(store.get('missing')).toBeUndefined();
    });
    expect(db.isTransaction).toBe(true);
    expect(() => escaped!.get('missing')).toThrow(/no longer active/i);
    db.exec('COMMIT; BEGIN IMMEDIATE');
    expect(() => escaped!.get('missing')).toThrow(/no longer active/i);
    db.exec('ROLLBACK');
  });

  it('rejects asynchronous callbacks and unavailable operations', () => {
    db.exec('BEGIN IMMEDIATE');
    let escaped: LongTermMemoryStore | undefined;
    expect(() => LongTermMemoryStore.withTransaction(db, store => {
      escaped = store;
      return Promise.resolve();
    })).toThrow(/synchronous/i);
    expect(() => escaped!.get('missing')).toThrow(/no longer active/i);
    LongTermMemoryStore.withTransaction(db, store => {
      expect(() => store.feedback).toThrow(/unavailable/i);
      expect(() => store.markAccess([])).toThrow(/unavailable/i);
      expect(() => store.transaction(() => undefined)).toThrow(/unavailable/i);
    });
    expect(db.isTransaction).toBe(true);
    db.exec('ROLLBACK');
  });

  it('lets the caller roll back memory, evidence and event writes together', () => {
    db.exec('BEGIN IMMEDIATE');
    expect(() => LongTermMemoryStore.withTransaction(db, store => {
      const created = candidate('rollback')(store);
      expect(created.evidence).toHaveLength(1);
      throw new Error('forced failure');
    })).toThrow('forced failure');
    expect(db.isTransaction).toBe(true);
    for (const table of ['long_term_memories', 'long_term_memory_evidence', 'long_term_memory_events']) {
      expect(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count).toBe(1);
    }
    db.exec('ROLLBACK');
    for (const table of ['long_term_memories', 'long_term_memory_evidence', 'long_term_memory_events']) {
      expect(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count).toBe(0);
    }
    expect(resolveLocalMemoryOwner).not.toHaveBeenCalled();
  });

  it('preserves candidate, qualification, supersession, archive and their audit records', () => {
    db.exec('BEGIN IMMEDIATE');
    const ids = LongTermMemoryStore.withTransaction(db, store => {
      const first = candidate('first')(store);
      const second = candidate('replacement')(store);
      expect(first.created).toBe(true);
      expect(second.created).toBe(true);
      expect(qualify(store, first.memory.id).state).toBe('qualified');
      expect(qualify(store, second.memory.id).state).toBe('qualified');
      const retired = prepareLongTermSupersession({
        id: first.memory.id, supersededBy: second.memory.id, reason: 'replaced',
      })(store);
      expect(retired).toMatchObject({ state: 'superseded', supersededBy: second.memory.id });
      expect(archiveLongTermInStore(store, second.memory.id, 'withdrawn').state).toBe('archived');
      return { first: first.memory.id, second: second.memory.id };
    });
    expect(db.isTransaction).toBe(true);
    db.exec('COMMIT');
    db.exec('BEGIN');
    LongTermMemoryStore.withTransaction(db, store => {
      expect(store.get(ids.first)).toMatchObject({ ownerId: 'account:synthetic', state: 'superseded', supersededBy: ids.second });
      expect(store.get(ids.second)).toMatchObject({ ownerId: 'account:synthetic', state: 'archived' });
      expect(store.listEvidence(ids.first)).toEqual([expect.objectContaining({ kind: 'user', relation: 'user-confirmed' })]);
      expect(store.listEvidence(ids.second)).toHaveLength(1);
      expect(store.listEvents(ids.first).map(event => event.kind)).toEqual(['created', 'qualified', 'superseded']);
      expect(store.listEvents(ids.second).map(event => event.kind)).toEqual(['created', 'qualified', 'archived']);
    });
    db.exec('COMMIT');
    expect(resolveLocalMemoryOwner).not.toHaveBeenCalled();
  });
});
