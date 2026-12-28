import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice } from '../../src/remote-reader.js';
import { runRemoteSession } from '../../src/remote/session.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('preserves native sessions, validates requests and orders redacted handoffs', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const oldKey = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
    const file = join(f.config.dataDir, 'memorix.db');
    const query = <T>(fn: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(file);
      try { return fn(db); } finally { db.close(); }
    };
    const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex');
    const run = (key: string, input: unknown) => runRemoteSession(f.config, key, f.origin, input);
    query(db => db.prepare('INSERT INTO sessions (id,projectId,startedAt,endedAt,status,summary,agent) VALUES (?,?,?,?,?,?,?)')
      .run('legacy-original', 'library/catalog', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'completed', 'unshared synthetic summary', 'legacy'));
    const before = hash();
    expect(run(oldKey, { action: 'context' })).toMatchObject({ ok: true, stats: { active: 0, completed: 0, total: 0 }, recent: [] });
    expect(hash()).toBe(before);
    expect(query(db => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_session_owners'").get())).toBeUndefined();
    expect(run(oldKey, { action: 'start', sessionId: 'legacy-original', agent: 'legacy' })).toMatchObject({ ok: false, code: 'session_conflict' });
    expect(run(oldKey, { action: 'end', sessionId: 'legacy-original', summary: 'forged' })).toMatchObject({ ok: false, code: 'not_found' });
    expect(query(db => db.prepare('SELECT summary,status FROM sessions WHERE id=?').get('legacy-original'))).toMatchObject({ summary: 'unshared synthetic summary', status: 'completed' });

    expect(run(oldKey, { action: 'start', sessionId: 'shared-one', agent: 'agent-a' })).toMatchObject({ ok: true });
    expect(run(oldKey, { action: 'start', sessionId: 'shared-one', agent: 'agent-b' })).toMatchObject({ ok: false, code: 'session_conflict' });
    const newKey = grantRemoteDevice(f.config.accessDir, { ...f.laptop, origins: [f.origin], writeOrigins: [f.origin] });
    expect(run(oldKey, { action: 'end', sessionId: 'shared-one', summary: 'first summary' })).toMatchObject({ ok: false, code: 'forbidden' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-03T00:00:00.123Z'));
    const ended = run(newKey, { action: 'end', sessionId: 'shared-one', summary: 'first summary' });
    expect(ended).toMatchObject({ ok: true, replayed: false });
    const replay = run(newKey, { action: 'end', sessionId: 'shared-one', summary: 'first summary' });
    expect(replay).toMatchObject({ ok: true, replayed: true });
    if (!ended.ok || !('session' in ended) || !replay.ok || !('session' in replay)) throw new Error('Expected completed sessions');
    expect(replay.session.endedAt).toBe(ended.session.endedAt);
    const afterEnd = hash();
    expect(run(newKey, { action: 'start', sessionId: 'shared-one', agent: 'agent-a' }))
      .toMatchObject({ ok: true, replayed: true, session: ended.session });
    expect(run(newKey, { action: 'end', sessionId: 'shared-one', summary: 'changed on retry' }))
      .toMatchObject({ ok: false, code: 'session_conflict' });
    expect(hash()).toBe(afterEnd);

    const syntheticSecret = 'ghp_' + 'x'.repeat(36);
    expect(run(newKey, { action: 'start', sessionId: 'shared-two', agent: 'agent-a' })).toMatchObject({ ok: true });
    expect(run(newKey, { action: 'end', sessionId: 'shared-two', summary: `token=${syntheticSecret}` })).toMatchObject({ ok: true });
    const stored = query(db => db.prepare('SELECT summary FROM sessions WHERE id=?').get('shared-two'));
    expect(JSON.stringify(stored)).not.toContain(syntheticSecret);
    const context = run(newKey, { action: 'context', limit: 1 });
    expect(context).toMatchObject({ ok: true, stats: { active: 0, completed: 2, total: 2 },
      recent: [expect.objectContaining({ id: 'shared-two', endedAt: ended.session.endedAt })] });
    expect(JSON.stringify(context)).not.toContain(syntheticSecret);
    const beforeInvalid = hash();
    for (const input of [{ action: 'context', limit: 0 }, { action: 'context', limit: 11 }, { action: 'context', extra: true }, { action: 'start', sessionId: 'bad', agent: 'a', projectId: 'archive/catalog' }]) {
      expect(run(newKey, input)).toMatchObject({ ok: false, code: 'invalid_request' });
    }
    expect(hash()).toBe(beforeInvalid);
    writeFileSync(join(f.config.dataDir, '.project-aliases.json'), JSON.stringify({ version: 1, groups: [{ canonical: 'library/catalog', aliases: ['library/catalog', 'archive/catalog'] }] }));
    expect(run(newKey, { action: 'context' })).toMatchObject({ ok: false, code: 'forbidden' });
  } finally {
    vi.useRealTimers();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
