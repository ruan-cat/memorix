import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote/access.js';
import { runRemotePersonal } from '../../src/remote/personal.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('isolates personal records and receipts across people while preserving portable access', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const config = { ...f.config, allowPersonal: true, allowWrites: true };
  const run = (credential: string, origin: string, request: unknown) => runRemotePersonal(config, credential, origin, request) as any;
  const count = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return Number(db.prepare('SELECT COUNT(*) AS n FROM long_term_memories').get()?.n); }
    finally { db.close(); }
  };
  try {
    const snapshot = join(f.config.dataDir, 'memorix.db');
    const seed = join(f.config.dataDir, '..', 'memorix.db');
    const db = new DatabaseSync(snapshot, { readOnly: true });
    try {
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('long_term_memories','long_term_memory_evidence','long_term_memory_events')").all();
      expect(names).toHaveLength(3);
    } finally { db.close(); }
    const seedCount = count(seed);
    const writer = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin, f.otherOrigin], personal: { personId: 'person-one', access: 'write' },
    });
    const reader = grantRemoteDevice(f.config.accessDir, {
      ...f.desktop, origins: [f.origin, f.otherOrigin], personal: { personId: 'person-one', access: 'read' },
    });
    const otherWriter = grantRemoteDevice(f.config.accessDir, {
      accountId: 'alice', deviceId: 'other-writer', origins: [f.origin], personal: { personId: 'person-one', access: 'write' },
    });
    const stranger = grantRemoteDevice(f.config.accessDir, {
      accountId: 'alice', deviceId: 'stranger', origins: [f.origin], personal: { personId: 'person-two', access: 'write' },
    });
    const projectOnly = grantRemoteDevice(f.config.accessDir, {
      accountId: 'alice', deviceId: 'project-only', origins: [f.origin], writeOrigins: [f.origin],
    });
    expect(run(writer, f.origin, { action: 'capabilities' })).toMatchObject({
      ok: true, projectId: 'library/catalog', personal: { version: 1, read: true, write: true, context: false },
    });
    expect(run(reader, f.origin, { action: 'capabilities' })).toMatchObject({
      ok: true, personal: { version: 1, read: true, write: false, context: false },
    });
    const add = {
      action: 'add', scope: 'user', kind: 'semantic', portability: 'portable',
      title: 'Synthetic preference', content: 'Use the compact format.', operationId: 'personal-add-01', agent: 'codex-laptop',
    };
    const created = run(writer, f.origin, add);
    expect(created).toMatchObject({ ok: true, projectId: 'library/catalog', replayed: false,
      memory: { id: expect.any(String), scope: 'user', portability: 'portable', title: add.title, content: add.content, state: 'qualified' },
      receipt: { operationId: add.operationId, action: 'add', id: expect.any(String), state: 'qualified' } });
    const id = created.memory.id;
    expect(created.receipt.id).toBe(id);
    expect(created.receipt.agent).toBe('codex-laptop');
    expect(created.receipt.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(run(reader, f.otherOrigin, { action: 'show', id })).toMatchObject({
      ok: true, projectId: 'archive/catalog', memory: { id, content: add.content }, evidence: expect.any(Array), events: expect.any(Array),
    });
    expect(run(reader, f.otherOrigin, { action: 'list' })).toMatchObject({
      ok: true, memories: expect.arrayContaining([expect.objectContaining({ memory: expect.objectContaining({ id }) })]),
    });
    expect(run(reader, f.origin, add)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(run(writer, f.origin, add)).toMatchObject({ ok: true, replayed: true, receipt: created.receipt });
    expect(run(otherWriter, f.origin, { ...add, agent: 'claude-desktop' })).toMatchObject({ ok: true, replayed: true, receipt: created.receipt });
    expect(run(reader, f.origin, { action: 'operation', operationId: add.operationId })).toMatchObject({
      ok: true, replayed: true, receipt: created.receipt,
    });
    expect(run(writer, f.origin, { ...add, content: 'A different payload.' })).toMatchObject({ ok: false, code: 'conflict' });
    expect(run(writer, f.origin, { ...add, operationId: 'forged-owner-01', ownerId: 'another-owner' }))
      .toMatchObject({ ok: false, code: 'invalid_request' });
    for (const request of [
      { action: 'show', id },
      { action: 'archive', id, reason: 'not mine', operationId: 'stranger-archive-01' },
      { action: 'operation', operationId: add.operationId },
    ]) {
      expect(run(stranger, f.origin, request)).toMatchObject({ ok: false });
      expect(run(projectOnly, f.origin, request)).toMatchObject({ ok: false });
    }
    expect(run(projectOnly, f.origin, { action: 'capabilities' })).toMatchObject({ ok: false, code: 'forbidden' });

    const bound = run(writer, f.origin, { ...add, operationId: 'personal-bound-01', portability: 'project-bound', title: 'Project preference' });
    expect(bound).toMatchObject({ ok: true, memory: { id: expect.any(String), portability: 'project-bound' } });
    expect(run(reader, f.origin, { action: 'show', id: bound.memory.id })).toMatchObject({ ok: true, memory: { id: bound.memory.id } });
    expect(run(reader, f.otherOrigin, { action: 'show', id: bound.memory.id })).toMatchObject({ ok: false });

    const hidden = run(stranger, f.origin, { ...add, operationId: 'stranger-add-01', title: 'Other person preference' });
    expect(hidden).toMatchObject({ ok: true, memory: { id: expect.any(String) } });
    const edit = new DatabaseSync(snapshot);
    try { edit.prepare("UPDATE long_term_memories SET updatedAt='2999-01-01T00:00:00.000Z' WHERE id=?").run(hidden.memory.id); }
    finally { edit.close(); }
    const limited = run(reader, f.origin, { action: 'list', limit: 1 });
    expect(limited).toMatchObject({ ok: true, memories: [expect.objectContaining({ memory: expect.objectContaining({ id: expect.any(String) }) })] });
    expect(limited.memories[0].memory.id).not.toBe(hidden.memory.id);

    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    expect(run(writer, f.origin, { action: 'show', id })).toMatchObject({ ok: false, code: 'forbidden' });
    expect(run(writer, f.origin, add)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(run(reader, f.origin, { action: 'show', id })).toMatchObject({ ok: true, memory: { id } });
    const archive = { action: 'archive', id, reason: 'withdrawn', operationId: 'personal-archive-01' };
    const archived = run(otherWriter, f.origin, archive);
    expect(archived).toMatchObject({ ok: true, replayed: false, receipt: { operationId: archive.operationId, action: 'archive', id, state: 'archived' } });
    expect(run(otherWriter, f.origin, archive)).toMatchObject({ ok: true, replayed: true, receipt: archived.receipt });
    expect(run(reader, f.origin, { action: 'show', id, activeOnly: true })).toMatchObject({ ok: false });
    expect(run(otherWriter, f.origin, { ...add, agent: 'another-agent' })).toMatchObject({
      ok: true, replayed: true, memory: { id, state: 'archived' }, receipt: created.receipt,
    });
    expect(count(seed)).toBe(seedCount);
    expect(count(snapshot)).toBeGreaterThan(seedCount);
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
