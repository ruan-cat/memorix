import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { grantRemoteDevice } from '../../src/remote/access.js';
import type { ClaimRecord, ClaimReview } from '../../src/remote/personal-claims.js';
import { applyPersonalImport, previewPersonalImport, readClaimSnapshot } from '../../src/remote/personal-import.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

const at = '2026-01-01T00:00:00.000Z';
const qualifiedAt = '2026-01-02T00:00:00.000Z';
const identity = { accountId: 'alice', personId: 'person-one' };

function record(index: number): ClaimRecord {
  const suffix = String(index + 1);
  const id = `00000000-0000-4000-8000-00000000000${suffix}`;
  const owner = `legacy-${index}`;
  return {
    source: `source-${index}`,
    memory: {
      id, ownerId: owner, originProjectId: 'library/catalog', scope: 'user', kind: 'semantic',
      state: 'qualified', portability: 'portable', title: `Preference ${suffix}`,
      content: `Synthetic preference ${suffix}`, facts: [`fact ${suffix}`], tags: ['style'],
      applicability: 'For summaries', origin: 'manual', createdAt: at, updatedAt: qualifiedAt,
      qualifiedAt, accessCount: 0,
    },
    evidence: [{ id: `10000000-0000-4000-8000-00000000000${suffix}`, memoryId: id,
      kind: 'user', referenceId: owner, relation: 'user-confirmed', createdAt: at }],
    events: [
      { id: `20000000-0000-4000-8000-00000000000${suffix}`, memoryId: id, kind: 'created', toState: 'candidate', createdAt: at },
      { id: `30000000-0000-4000-8000-00000000000${suffix}`, memoryId: id, kind: 'qualified', fromState: 'candidate', toState: 'qualified', createdAt: qualifiedAt },
    ],
  };
}

const review: ClaimReview = { owners: [0, 1].map(index => ({
  source: `source-${index}`, legacyOwner: `legacy-${index}`, ...identity, confirmed: true,
})) };

async function fixture(run: (f: Awaited<ReturnType<typeof makeRemoteMcpFixture>>) => void) {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  let f: Awaited<ReturnType<typeof makeRemoteMcpFixture>> | undefined;
  try {
    f = await makeRemoteMcpFixture();
    grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], personal: { personId: identity.personId, access: 'write' } });
    run(f);
  } finally {
    f?.cleanup();
    vi.unstubAllEnvs();
  }
}

function transact<T>(f: Awaited<ReturnType<typeof makeRemoteMcpFixture>>, records: ClaimRecord[], write: boolean,
  run: (input: { target: DatabaseSync; registry: DatabaseSync; records: ClaimRecord[]; review: ClaimReview }) => T): T {
  const registry = new DatabaseSync(join(f.config.accessDir, 'remote-access.sqlite'), { readOnly: true });
  const target = new DatabaseSync(join(f.config.dataDir, 'memorix.db'), { readOnly: !write });
  try {
    registry.exec('BEGIN');
    target.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const result = run({ target, registry, records, review });
    target.exec('COMMIT');
    registry.exec('COMMIT');
    return result;
  } catch (error) {
    try { target.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    try { registry.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    throw error;
  } finally {
    target.close();
    registry.close();
  }
}

function snapshot(db: DatabaseSync) {
  const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
  return {
    memories: rows('long_term_memories'),
    evidence: rows('long_term_memory_evidence'),
    events: rows('long_term_memory_events'),
  };
}

describe('personal import transactions', () => {
  it('previews read-only without schema changes and replays the same batch without new data', async () => {
    await fixture(f => {
      const records = [record(0), record(1)];
      const plan = transact(f, records, false, input => {
        const before = input.target.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
        const result = previewPersonalImport(input);
        expect(input.target.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(before);
        return result;
      });
      const options = { ...identity, batchId: 'batch-one', previewDigest: plan.digest };
      const first = transact(f, records, true, input => applyPersonalImport(input, options));
      const after = transact(f, records, false, input => snapshot(input.target));
      const replay = transact(f, records, true, input => applyPersonalImport(input, options));
      expect(first).toMatchObject({ batchId: options.batchId, created: 2, sources: 2, replayed: false });
      expect(replay).toMatchObject({ batchId: options.batchId, digest: first.digest, replayed: true });
      const fresh = transact(f, records, false, input => previewPersonalImport(input));
      expect(fresh.counts.replay).toBe(2);
      const resumed = transact(f, [...records].reverse(), true, input =>
        applyPersonalImport(input, { ...options, previewDigest: fresh.digest }));
      expect(resumed).toEqual(replay);
      expect(transact(f, records, false, input => snapshot(input.target))).toEqual(after);
    });
  });

  it('rejects changed source content or a stale preview without modifying business data', async () => {
    await fixture(f => {
      const records = [record(0)];
      const plan = transact(f, records, false, input => previewPersonalImport(input));
      const before = transact(f, records, false, input => snapshot(input.target));
      const changed = structuredClone(records);
      changed[0].memory.content = 'Changed at the same source version';
      expect(() => transact(f, changed, true, input => applyPersonalImport(input, { ...identity, batchId: 'stale', previewDigest: plan.digest }))).toThrow();
      expect(transact(f, records, false, input => snapshot(input.target))).toEqual(before);
      transact(f, records, true, input => applyPersonalImport(input, { ...identity, batchId: 'original', previewDigest: plan.digest }));
      const imported = transact(f, records, false, input => snapshot(input.target));
      const changedPlan = transact(f, changed, false, input => previewPersonalImport(input));
      expect(() => transact(f, changed, true, input => applyPersonalImport(input, { ...identity, batchId: 'changed', previewDigest: changedPlan.digest }))).toThrow();
      expect(transact(f, records, false, input => snapshot(input.target))).toEqual(imported);
    });
  });

  it('does not create a second active copy from a different snapshot submitted on its own', async () => {
    await fixture(f => {
      const initial = record(0);
      const another = record(1);
      Object.assign(another.memory, { content: initial.memory.content, title: initial.memory.title, facts: initial.memory.facts });
      const apply = (records: ClaimRecord[], batchId: string) => transact(f, records, true, input =>
        applyPersonalImport(input, { ...identity, batchId, previewDigest: previewPersonalImport(input).digest }));
      apply([initial], 'first');
      expect(() => apply([another], 'second')).toThrow();
      const confirmed = transact(f, [initial, another], true, input => {
        const check = previewPersonalImport(input);
        const selected = { ...input, review: { ...review, duplicates: [check.rows.map(row => row.digest)] } };
        return applyPersonalImport(selected, { ...identity, batchId: 'confirmed', previewDigest: previewPersonalImport(selected).digest });
      });
      expect(confirmed).toMatchObject({ created: 0, sources: 1 });
      expect(transact(f, [], false, input => snapshot(input.target)).memories).toHaveLength(1);
    });
  });

  it.each(['sources', 'created'])('rejects a damaged %s count instead of returning a successful retry', async field => {
    await fixture(f => {
      const records = [record(0)];
      const plan = transact(f, records, false, input => previewPersonalImport(input));
      const ticket = { ...identity, batchId: 'lost', previewDigest: plan.digest };
      transact(f, records, true, input => applyPersonalImport(input, ticket));
      transact(f, [], true, input => input.target.exec(`UPDATE remote_personal_batches SET ${field}=2`));
      expect(() => transact(f, records, true, input => applyPersonalImport(input, ticket))).toThrow();
      expect(transact(f, [], false, input => snapshot(input.target)).memories).toHaveLength(1);
    });
  });

  it('reads an explicit frozen snapshot and rejects a malformed list without changing it', async () => {
    await fixture(f => {
      const records = [record(0)];
      transact(f, records, true, input => applyPersonalImport(input, {
        ...identity, batchId: 'original', previewDigest: previewPersonalImport(input).digest,
      }));
      transact(f, records, false, input => {
        const [row] = readClaimSnapshot(input.target, 'frozen-west');
        expect(row.memory.title).toBe(records[0].memory.title);
        expect(row.events.map(e => e.kind)).toEqual(['created', 'qualified']);
        expect(row.evidence[0].referenceId).toBe(row.memory.ownerId);
      });
      transact(f, records, true, input => {
        input.target.exec(`UPDATE long_term_memories SET tagsJson='[7]'`);
        expect(() => readClaimSnapshot(input.target, 'invalid')).toThrow();
      });
    });
  });

  it('rejects a removed personal write grant', async () => {
    await fixture(f => {
      const records = [record(0)];
      const plan = transact(f, records, false, input => previewPersonalImport(input));
      const before = transact(f, records, false, input => snapshot(input.target));
      grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], personal: { personId: identity.personId, access: 'read' } });
      expect(() => transact(f, records, true, input => applyPersonalImport(input, { ...identity, batchId: 'revoked', previewDigest: plan.digest }))).toThrow();
      expect(transact(f, records, false, input => snapshot(input.target))).toEqual(before);
    });
  });

  it('rolls back all imported records when the second record event fails', async () => {
    await fixture(f => {
      const records = [record(0), record(1)];
      const plan = transact(f, records, false, input => previewPersonalImport(input));
      const before = transact(f, records, false, input => snapshot(input.target));
      transact(f, records, true, input => {
        input.target.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON long_term_memory_events
          WHEN (SELECT COUNT(*) FROM long_term_memory_events) >= 2
          BEGIN SELECT RAISE(ABORT, 'synthetic second record failure'); END`);
        expect(() => applyPersonalImport(input, { ...identity, batchId: 'atomic', previewDigest: plan.digest }))
          .toThrow('synthetic second record failure');
        expect(snapshot(input.target)).toEqual(before);
        expect(input.target.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'remote_personal_%'").all()).toEqual([]);
      });
      expect(transact(f, records, false, input => snapshot(input.target))).toEqual(before);
    });
  });
});
