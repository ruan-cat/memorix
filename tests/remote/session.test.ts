import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote-reader.js';
import { runRemoteSession } from '../../src/remote/session.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('keeps remote sessions device-owned, project-scoped and replayable', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const first = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin, f.otherOrigin], writeOrigins: [f.origin, f.otherOrigin],
    });
    const second = grantRemoteDevice(f.config.accessDir, {
      ...f.desktop, origins: [f.origin], writeOrigins: [f.origin],
    });
    const dbPath = join(f.config.dataDir, 'memorix.db');
    const query = <T>(fn: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(dbPath);
      try { return fn(db); } finally { db.close(); }
    };
    query(db => db.prepare(`INSERT INTO sessions (id, projectId, startedAt, endedAt, status, summary, agent)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run('legacy-session', 'library/catalog', '2026-01-01T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z', 'completed', 'legacy summary must stay hidden', 'legacy'));
    const unrelatedState = () => query(db => ({
      observations: db.prepare('SELECT * FROM observations ORDER BY id').all(),
      revisions: db.prepare('SELECT * FROM observation_revisions ORDER BY observation_id, revision').all(),
      jobs: db.prepare('SELECT * FROM maintenance_jobs ORDER BY rowid').all(),
    }));
    const before = unrelatedState();
    const run = (credential: string, input: unknown, origin = f.origin) =>
      runRemoteSession(f.config, credential, origin, input);
    const startA = { action: 'start', sessionId: 'device-a-session', agent: 'agent-a' };
    const startB = { action: 'start', sessionId: 'device-b-session', agent: 'agent-b' };
    expect(run(first, startA)).toMatchObject({ ok: true, projectId: 'library/catalog',
      session: { id: startA.sessionId, projectId: 'library/catalog', status: 'active', agent: 'agent-a' } });
    expect(run(first, startA)).toMatchObject({ ok: true, replayed: true, session: { id: startA.sessionId, status: 'active' } });
    expect(run(second, startB)).toMatchObject({ ok: true, projectId: 'library/catalog',
      session: { id: startB.sessionId, status: 'active', agent: 'agent-b' } });
    const active = run(first, { action: 'context', limit: 10 });
    expect(active).toMatchObject({ ok: true, projectId: 'library/catalog', stats: { active: 2, completed: 0, total: 2 } });
    expect(JSON.stringify(active)).not.toContain('legacy summary must stay hidden');
    expect(run(second, { action: 'end', sessionId: startA.sessionId, summary: 'wrong owner' }))
      .toMatchObject({ ok: false, code: 'forbidden' });
    const finish = { action: 'end', sessionId: startA.sessionId, summary: 'Synthetic handoff for next agent' };
    expect(run(first, finish)).toMatchObject({ ok: true, projectId: 'library/catalog',
      session: { id: startA.sessionId, status: 'completed', summary: finish.summary } });
    expect(run(first, finish)).toMatchObject({ ok: true, replayed: true,
      session: { id: startA.sessionId, status: 'completed', summary: finish.summary } });
    expect(run(first, { ...finish, summary: 'Different synthetic summary' }))
      .toMatchObject({ ok: false, code: 'session_conflict' });
    const context = run(second, { action: 'context', limit: 10 });
    expect(context).toMatchObject({ ok: true, projectId: 'library/catalog', stats: { active: 1, completed: 1, total: 2 },
      recent: expect.arrayContaining([expect.objectContaining({ id: startA.sessionId, summary: finish.summary })]) });
    expect(JSON.stringify(context)).not.toContain('legacy summary must stay hidden');
    const next = run(second, { action: 'start', sessionId: 'device-b-next', agent: 'agent-b' });
    expect(next).toMatchObject({ ok: true, projectId: 'library/catalog', previousContext: expect.stringContaining(finish.summary) });

    const other = run(first, { action: 'context', limit: 10 }, f.otherOrigin);
    expect(other).toMatchObject({ ok: true, projectId: 'archive/catalog', stats: { active: 0, completed: 0, total: 0 } });
    expect(JSON.stringify(other)).not.toContain(finish.summary);
    expect(run(first, { action: 'end', sessionId: startA.sessionId, summary: finish.summary }, f.otherOrigin))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    expect(run(first, { action: 'context' })).toMatchObject({ ok: false, code: 'forbidden' });
    expect(run(first, { action: 'start', sessionId: 'revoked-session', agent: 'agent-a' }))
      .toMatchObject({ ok: false, code: 'forbidden' });
    expect(unrelatedState()).toEqual(before);
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
