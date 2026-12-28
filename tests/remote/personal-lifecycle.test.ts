import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice } from '../../src/remote/access.js';
import { runRemotePersonal } from '../../src/remote/personal.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('preserves review and ownership boundaries through personal lifecycle changes', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const config = { ...f.config, allowPersonal: true, allowWrites: true };
  const run = (credential: string, request: unknown) => runRemotePersonal(config, credential, f.origin, request) as any;
  const file = join(f.config.dataDir, 'memorix.db');
  const snapshot = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return {
        memories: db.prepare('SELECT id, state, supersededBy FROM long_term_memories ORDER BY id').all(),
        events: db.prepare('SELECT memoryId, kind, fromState, toState FROM long_term_memory_events ORDER BY rowid').all(),
        operations: db.prepare('SELECT owner_id, operation_id FROM remote_personal_operations ORDER BY owner_id, operation_id').all(),
      };
    } finally { db.close(); }
  };
  try {
    const alice = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin], personal: { personId: 'person-one', access: 'write' },
    });
    const second = grantRemoteDevice(f.config.accessDir, {
      ...f.desktop, origins: [f.origin], personal: { personId: 'person-one', access: 'write' },
    });
    const stranger = grantRemoteDevice(f.config.accessDir, {
      accountId: 'alice', deviceId: 'stranger', origins: [f.origin], personal: { personId: 'person-two', access: 'write' },
    });
    const add = (credential: string, operationId: string, title: string, portability = 'portable') => {
      const result = run(credential, {
        action: 'add', operationId, scope: 'user', kind: 'semantic', portability,
        title, content: 'Use compact synthetic output.',
      });
      expect(result).toMatchObject({ ok: true, replayed: false, memory: { id: expect.any(String) } });
      return result.memory.id as string;
    };
    const first = add(alice, 'lifecycle-add-01', 'Maybe use compact output');
    expect(run(alice, { action: 'show', id: first })).toMatchObject({ ok: true, memory: { state: 'candidate' } });
    expect(run(alice, { action: 'show', id: first, activeOnly: true })).toMatchObject({ ok: false, code: 'not_found' });
    const beforeEarlyApproval = snapshot();
    expect(run(alice, { action: 'approve', id: first, reason: 'not yet qualified', operationId: 'lifecycle-early-approve' }))
      .toMatchObject({ ok: false, code: 'invalid_transition' });
    expect(snapshot()).toEqual(beforeEarlyApproval);
    expect(run(alice, { action: 'qualify', id: first, reason: 'confirmed', operationId: 'lifecycle-qualify-01' }))
      .toMatchObject({ ok: true, memory: { state: 'qualified' }, replayed: false });
    expect(run(alice, { action: 'approve', id: first, reason: 'reviewed', operationId: 'lifecycle-approve-01' }))
      .toMatchObject({ ok: true, memory: { state: 'approved' }, replayed: false });

    const replacement = add(second, 'lifecycle-add-02', 'Use compact display');
    expect(run(second, { action: 'show', id: replacement })).toMatchObject({ ok: true, memory: { state: 'qualified' } });
    const tentative = add(alice, 'lifecycle-add-03', 'Maybe use a different format');
    const bound = add(alice, 'lifecycle-add-04', 'Use project formatting', 'project-bound');
    const otherOwner = add(stranger, 'lifecycle-add-05', 'Use another person format');
    const unadmitted = randomUUID();
    const edit = new DatabaseSync(file);
    try {
      edit.prepare(`INSERT INTO long_term_memories
        (id, originProjectId, ownerId, scope, kind, state, portability, title, content,
         factsJson, tagsJson, origin, createdAt, updatedAt, accessCount)
        SELECT ?, originProjectId, ownerId, scope, kind, 'candidate', portability, title, content,
         factsJson, tagsJson, origin, createdAt, updatedAt, 0
        FROM long_term_memories WHERE id=?`).run(unadmitted, first);
    } finally { edit.close(); }

    const rejectUnchanged = (credential: string, request: unknown, code: string) => {
      const before = snapshot();
      expect(run(credential, request)).toMatchObject({ ok: false, code });
      expect(snapshot()).toEqual(before);
    };
    const supersede = (id: string, supersededBy: string, operationId: string) => ({
      action: 'supersede', id, supersededBy, reason: 'reviewed replacement', operationId,
    });
    rejectUnchanged(alice, supersede(first, first, 'lifecycle-self'), 'invalid_transition');
    rejectUnchanged(alice, supersede(first, tentative, 'lifecycle-candidate'), 'invalid_transition');
    rejectUnchanged(alice, supersede(first, bound, 'lifecycle-bound'), 'invalid_transition');
    rejectUnchanged(alice, supersede(bound, replacement, 'lifecycle-portable'), 'invalid_transition');
    rejectUnchanged(alice, supersede(first, otherOwner, 'lifecycle-other-owner'), 'not_found');
    rejectUnchanged(alice, supersede(otherOwner, replacement, 'lifecycle-other-old'), 'not_found');
    rejectUnchanged(alice, supersede(unadmitted, replacement, 'lifecycle-unadmitted'), 'not_found');
    expect(run(alice, { action: 'show', id: tentative })).toMatchObject({ ok: true, memory: { state: 'candidate' } });
    const stillUnadmitted = new DatabaseSync(file, { readOnly: true });
    try {
      expect(stillUnadmitted.prepare('SELECT state FROM long_term_memories WHERE id=?').get(unadmitted)).toMatchObject({ state: 'candidate' });
    } finally { stillUnadmitted.close(); }

    const change = supersede(first, replacement, 'lifecycle-supersede');
    const retired = run(second, change);
    expect(retired).toMatchObject({ ok: true, replayed: false, memory: { id: first, state: 'superseded', supersededBy: replacement } });
    const afterChange = snapshot();
    expect(run(alice, change)).toMatchObject({ ok: true, replayed: true, receipt: retired.receipt });
    expect(snapshot()).toEqual(afterChange);
    expect(run(alice, { action: 'show', id: first, activeOnly: true })).toMatchObject({ ok: false, code: 'not_found' });
    expect(run(alice, { action: 'show', id: first })).toMatchObject({
      ok: true, memory: { id: first, state: 'superseded', supersededBy: replacement },
      events: expect.arrayContaining([expect.objectContaining({ kind: 'superseded' })]),
    });
    const visible = run(alice, { action: 'list' });
    expect(visible.ok).toBe(true);
    expect(visible.memories.map((entry: any) => entry.memory.id)).not.toContain(first);
    expect(visible.memories.map((entry: any) => entry.memory.id)).toContain(replacement);
    const all = run(alice, { action: 'list', all: true });
    expect(all.memories.map((entry: any) => entry.memory.id)).toContain(first);

    const archive = { action: 'archive', id: replacement, reason: 'withdrawn', operationId: 'lifecycle-archive' };
    const archived = run(second, archive);
    expect(archived).toMatchObject({ ok: true, replayed: false, memory: { id: replacement, state: 'archived' } });
    const afterArchive = snapshot();
    expect(run(alice, archive)).toMatchObject({ ok: true, replayed: true, receipt: archived.receipt });
    expect(snapshot()).toEqual(afterArchive);
    expect(run(alice, { action: 'show', id: replacement, activeOnly: true })).toMatchObject({ ok: false, code: 'not_found' });
    expect(run(alice, { action: 'show', id: replacement })).toMatchObject({ ok: true, memory: { state: 'archived' } });
    expect(run(alice, { action: 'list' }).memories.map((entry: any) => entry.memory.id)).not.toContain(replacement);
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
