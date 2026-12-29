import { lstatSync, realpathSync, statfsSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod/v4';
import { bindObservationToCodeInTransaction } from '../codegraph/binder.js';
import { CodeGraphStore } from '../codegraph/store.js';
import { ClaimStore } from '../knowledge/claim-store.js';
import { deriveLowRiskClaimsFromObservation } from '../knowledge/claims.js';
import { enqueueKnowledgeFollowups } from '../runtime/lifecycle.js';
import { createDatabase } from '../store/bun-sqlite-compat.js';
import { EvidenceCardStore } from '../store/evidence-store.js';
import { enqueueMaintenanceInTransaction, rowToObs } from '../store/sqlite-store.js';
import { acceptsRemoteAliasState } from './aliases.js';
import { openReadOnly } from './database.js';
import { normalizeRemoteOrigin, validRepositoryPath } from './origin.js';
import { visibleRow } from './reader.js';

const MiB = 1024 * 1024;
const integer = (max: number) => z.number().int().min(1).max(max);
const options = z.strictObject({
  dataDir: z.string().refine(isAbsolute), accessDir: z.string().refine(isAbsolute),
  accountId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  projectId: z.string().refine(validRepositoryPath), origin: z.string().max(1024),
  apply: z.boolean().default(false),
  limit: integer(100).default(8), budgetMs: integer(250).default(40),
  quietMs: z.number().int().min(0).max(1000).default(0),
  retainCompleted: z.number().int().min(0).max(100_000).optional(),
  minFreeMiB: integer(1_000_000_000).default(512), maxDatabaseMiB: integer(1_000_000_000).default(1024),
});
type Options = z.output<typeof options>;
type Connection = ReturnType<typeof createDatabase>;
type Job = { id: string; kind: 'observation-project' | 'claim-derive'; payload_json: string;
  dedupe_key: string; attempts: number; max_attempts: number; rerun_requested: number; status: string;
  created_at: number; updated_at: number };
const supported = "kind IN ('observation-project','claim-derive')";
const unfinished = "status IN ('pending','retry','running')";
const payload = z.strictObject({ observationId: z.number().int().positive().safe() });
class LimitReached extends Error {}
class InvalidJob extends Error {}

function locked(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as Error & { code?: string; errcode?: number };
  return e.code === 'SQLITE_BUSY' || e.code === 'SQLITE_LOCKED' || e.errcode === 5 || e.errcode === 6;
}

function stats(db: Connection, project: string) {
  const row = db.prepare(`
    SELECT
      count(*) FILTER (WHERE ${supported} AND ${unfinished}) AS outstanding,
      min(created_at) FILTER (WHERE ${supported} AND ${unfinished}) AS oldest,
      count(*) FILTER (WHERE ${supported} AND status = 'failed') AS failedTotal,
      count(*) FILTER (WHERE ${supported} AND status = 'completed') AS completed,
      count(*) FILTER (WHERE NOT (${supported}) AND ${unfinished}) AS other
    FROM maintenance_jobs WHERE project_id = ?
  `).get(project);
  const pageSize = db.prepare('PRAGMA page_size').get().page_size;
  return {
    outstanding: Number(row.outstanding), other: Number(row.other), failedTotal: Number(row.failedTotal),
    completed: Number(row.completed), oldestMs: row.oldest == null ? null : Math.max(0, Date.now() - row.oldest),
    databaseBytes: db.prepare('PRAGMA page_count').get().page_count * pageSize,
    reusableBytes: db.prepare('PRAGMA freelist_count').get().freelist_count * pageSize,
  };
}

// One short transaction owns the job and its derived writes. There is no new
// lease to repair after a crash, and no interval between projection and ack.
function processor(db: Connection, arg: Options) {
  const { projectId, dataDir } = arg;
  const evidence = new EvidenceCardStore(db);
  const claims = new ClaimStore(db);
  const graph = new CodeGraphStore(db, dataDir);
  // The (project_id, status, run_after) index can seek each status separately.
  // The global first row must be the first row of one of these three groups.
  const first = (condition: string) => `(SELECT rowid FROM maintenance_jobs
    WHERE project_id=? AND ${supported} AND ${condition}
    ORDER BY run_after, created_at, rowid LIMIT 1)`;
  const next = db.prepare(`
    SELECT id, kind, dedupe_key, payload_json, attempts, max_attempts, rerun_requested, status, created_at, updated_at
    FROM maintenance_jobs WHERE rowid IN (
      ${first("status='pending' AND run_after <= ?")},
      ${first("status='retry' AND run_after <= ?")},
      ${first("status='running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?")}
    ) ORDER BY run_after, created_at, rowid LIMIT 1
  `);
  const source = db.prepare('SELECT * FROM observations WHERE projectId=? AND id=?');
  const ack = db.prepare(`
    UPDATE maintenance_jobs SET status=?, attempts=?, updated_at=?, completed_at=?,
      last_error=?, run_after=?, lease_owner=NULL, lease_expires_at=NULL, rerun_requested=0
    WHERE id=? AND project_id=? AND ${supported}
  `);
  const pageSize = db.prepare('PRAGMA page_size').get().page_size;
  const pages = db.prepare('PRAGMA page_count');
  const project = db.transaction((job: Job) => {
    let input: unknown;
    try { input = JSON.parse(job.payload_json); } catch { throw new InvalidJob(); }
    const decoded = payload.safeParse(input);
    if (!decoded.success || job.dedupe_key !== job.kind + ':' + decoded.data.observationId) throw new InvalidJob();
    const id = decoded.data.observationId;
    const row = source.get(projectId, id);
    const terminal = row && (row.status === 'resolved' || row.status === 'archived');
    // Never project a private record, a foreign ID or an ambiguous audience.
    if (!visibleRow(terminal ? { ...row, status: 'active', validUntil: null } : row, projectId)) {
      throw new InvalidJob();
    }
    const obs = rowToObs(row);
    bindObservationToCodeInTransaction(graph, obs);
    if (job.kind === 'observation-project') {
      evidence.upsertObservation(obs);
    } else if (deriveLowRiskClaimsFromObservation(claims, obs, graph).length) {
      enqueueKnowledgeFollowups({
        projectId, dataDir, source: 'claim-derive:' + id, includeCompile: true,
        queue: { enqueue(input) {
          enqueueMaintenanceInTransaction(db, {
            projectId, kind: input.kind, dedupeKey: input.dedupeKey ?? input.kind, payload: input.payload,
          });
        } },
      });
    }
  });

  // The queue already records create and edit times. While watching, let a
  // foreground burst finish before projecting its intermediate revisions.
  // Old work must make progress even under a continuous stream of writes.
  const latest = db.prepare(`
    SELECT updated_at FROM maintenance_jobs WHERE project_id=? AND status='pending' AND ${supported}
    ORDER BY run_after DESC LIMIT 1
  `);
  function candidate(): Job | undefined {
    const now = Date.now();
    const job: Job | undefined = next.get(projectId, now, projectId, now, projectId, now);
    if (job && arg.quietMs && job.status === 'pending' && now - job.created_at < 5000) {
      const changed = Math.max(job.updated_at, latest.get(projectId)?.updated_at ?? 0);
      if (now - changed < arg.quietMs) return;
    }
    return job;
  }

  // Keep the history budget independent of the time left at the end of a
  // full batch. Only the operator-selected project and completed kinds qualify.
  const expired = db.prepare(`
    SELECT id FROM maintenance_jobs WHERE project_id=? AND ${supported}
      AND status='completed' AND completed_at IS NOT NULL AND lease_owner IS NULL
    ORDER BY completed_at DESC, rowid DESC LIMIT ? OFFSET ?
  `);
  function prune(limit: number): number {
    if (arg.retainCompleted === undefined || limit < 1) return 0;
    const rows = expired.all(projectId, limit, arg.retainCompleted) as { id: string }[];
    if (!rows.length) return 0;
    return Number(db.prepare(`
      DELETE FROM maintenance_jobs WHERE project_id=? AND ${supported}
        AND status='completed' AND completed_at IS NOT NULL AND lease_owner IS NULL
        AND id IN (SELECT value FROM json_each(?))
    `).run(projectId, JSON.stringify(rows.map(r => r.id))).changes);
  }

  const advance = db.transaction((pruneLimit: number) => {
    const job = candidate();
    if (!job) return;
    const now = Date.now();
    const attempts = job.status === 'running' && job.rerun_requested && job.attempts >= job.max_attempts
      ? 0 : job.attempts;
    let outcome = 'completed';
    let count = attempts;
    if (attempts >= job.max_attempts) {
      outcome = 'failed';
    } else {
      count++;
      try {
        project(job);
      } catch (e) {
        // A bad source must not block every later job. Never persist a raw
        // exception. Leave storage errors and contention to the outer rollback.
        if (!(e instanceof InvalidJob)) throw e;
        outcome = count >= job.max_attempts ? 'failed' : 'retry';
      }
    }
    const success = outcome === 'completed';
    const delay = outcome === 'retry' ? Math.min(60_000, 1000 * 2 ** (count - 1)) : 0;
    if (ack.run(outcome, count, now, success ? now : null, success ? null : 'projection unavailable',
      now + delay, job.id, projectId).changes !== 1) throw new Error('Job was not acknowledged');
    const removed = success ? prune(pruneLimit) : 0;
    if (pages.get().page_count * pageSize > arg.maxDatabaseMiB * MiB) throw new LimitReached();
    return { outcome, removed };
  });
  return { candidate, prune, advance: advance.immediate };
}

function freeSpace(dir: string): number {
  const { bavail, bsize } = statfsSync(dir);
  return bavail * bsize;
}

/** Operator-only. Never exposed as a remote tool or called by a foreground request. */
export function runRemoteMaintenance(input: z.input<typeof options>) {
  const arg = options.parse(input);
  const { projectId, accountId, dataDir, accessDir } = arg;
  const origin = normalizeRemoteOrigin(arg.origin);
  const file = join(dataDir, 'memorix.db');
  const grants = join(accessDir, 'remote-access.sqlite');
  if (!origin || realpathSync(dataDir) === realpathSync(accessDir)
      || !lstatSync(grants).isFile() || !lstatSync(file).isFile()) {
    throw new Error('Expected a registered project and standalone database');
  }
  const start = performance.now();
  let processed = 0, failed = 0, pruned = 0;
  const report = (state: 'ready' | 'busy' | 'disk' | 'size', snapshot?: ReturnType<typeof stats>) => ({
    state, processed, failed, pruned, ...snapshot, elapsedMs: Math.round(performance.now() - start),
  });
  const registry = openReadOnly(grants);
  try {
    registry.exec('PRAGMA busy_timeout=0; BEGIN');
    if (registry.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete'
        || !registry.prepare('SELECT 1 FROM projects WHERE origin=? AND project_id=? AND account_id=?')
          .get(origin, projectId, accountId) || !acceptsRemoteAliasState(dataDir, projectId, origin)) {
      throw new Error('Unverified remote project');
    }
    const preview = openReadOnly(file);
    try {
      if (preview.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete'
          || !preview.prepare('SELECT 1 FROM observations WHERE projectId=? LIMIT 1').get(projectId)) {
        throw new Error('Expected a prepared remote database with this project');
      }
      if (!arg.apply) return report('ready', stats(preview, projectId));
    } finally { preview.close(); }

    if (freeSpace(dataDir) < arg.minFreeMiB * MiB) return report('disk');
    if (statSync(file).size >= arg.maxDatabaseMiB * MiB) return report('size');
    // Never call getDatabase here: the local singleton enables WAL, migrates
    // schemas and can register unrelated work. Use the existing store only.
    const db = createDatabase(file, { fileMustExist: true });
    try {
      db.exec('PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON');
      if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') throw new Error('Expected DELETE mode');
      const { candidate, prune, advance } = processor(db, arg);
      const withinBudget = () => performance.now() - start < arg.budgetMs;
      while (processed + failed < arg.limit && withinBudget() && candidate()) {
        if (freeSpace(dataDir) < arg.minFreeMiB * MiB) return report('disk');
        const result = advance(arg.limit - pruned);
        if (!result) break;
        pruned += result.removed;
        if (result.outcome === 'completed') processed++;
        else failed++;
      }
      if (!processed && withinBudget()) pruned += prune(arg.limit);
      return report('ready', stats(db, projectId));
    } finally { db.close(); }
  } catch (e) {
    if (locked(e)) return report('busy');
    if (e instanceof LimitReached) return report('size');
    throw e;
  } finally {
    registry.close();
  }
}
