import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice } from '../../src/remote/access.js';
import { runRemotePersonal, runRemotePersonalContext } from '../../src/remote/personal.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

const task = '给本周的周报拟一个标题，简短一些。';
const fields = { scope: 'user', kind: 'semantic', portability: 'portable',
  title: '周报标题', applicability: '编写周报且标题未指定时' };

async function withFixture(test: (helpers: {
  write: (device: string, origin: string, request: unknown) => any;
  selected: (device: string, origin: string) => any[];
  snapshot: () => unknown;
  first: string; second: string; a: string; b: string;
}) => void) {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  let f: Awaited<ReturnType<typeof makeRemoteMcpFixture>> | undefined;
  try {
    f = await makeRemoteMcpFixture();
    const config = { ...f.config, allowPersonal: true, allowPersonalContext: true, allowWrites: true };
    const first = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin, f.otherOrigin], personal: { personId: 'person-one', access: 'write' },
    });
    const second = grantRemoteDevice(f.config.accessDir, {
      ...f.desktop, origins: [f.origin, f.otherOrigin], personal: { personId: 'person-one', access: 'write' },
    });
    const write = (device: string, origin: string, request: unknown) => runRemotePersonal(config, device, origin, request) as any;
    const selected = (device: string, origin: string) => {
      const result = runRemotePersonalContext(config, device, origin, { task });
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) throw new Error('Expected context');
      return result.selection.items;
    };
    const snapshot = () => {
      const db = new DatabaseSync(join(config.dataDir, 'memorix.db'), { readOnly: true });
      try {
        return {
          memories: db.prepare('SELECT * FROM long_term_memories ORDER BY id').all(),
          evidence: db.prepare('SELECT * FROM long_term_memory_evidence ORDER BY id').all(),
          events: db.prepare('SELECT * FROM long_term_memory_events ORDER BY id').all(),
          records: db.prepare('SELECT * FROM remote_personal_records ORDER BY memory_id').all(),
          operations: db.prepare('SELECT * FROM remote_personal_operations ORDER BY owner_id,operation_id').all(),
        };
      } finally { db.close(); }
    };
    test({ write, selected, snapshot, first, second, a: f.origin, b: f.otherOrigin });
  } finally {
    f?.cleanup();
    vi.unstubAllEnvs();
  }
}

it('shows both eligible versions between separate add and supersede operations', async () => {
  await withFixture(({ write, selected, first, a }) => {
    const old = write(first, a, { action: 'add', operationId: 'separate-old', ...fields, content: '星桥42' });
    const next = write(first, a, { action: 'add', operationId: 'separate-new', ...fields, content: '云舟43' });
    expect(old).toMatchObject({ ok: true, memory: { id: expect.any(String), state: 'qualified' } });
    expect(next).toMatchObject({ ok: true, memory: { id: expect.any(String), state: 'qualified' } });
    expect(old.memory.id).not.toBe(next.memory.id);
    expect(selected(first, a).map(item => item.id).sort()).toEqual([old.memory.id, next.memory.id].sort());
    expect(write(first, a, { action: 'supersede', id: old.memory.id, supersededBy: next.memory.id,
      reason: '更新偏好', operationId: 'separate-supersede' })).toMatchObject({ ok: true, memory: { state: 'superseded' } });
    expect(selected(first, a)).toEqual([expect.objectContaining({ id: next.memory.id, summary: expect.stringContaining('云舟43') })]);
  });
});

it('replaces an active preference atomically across devices and projects, and replays without duplication', async () => {
  await withFixture(({ write, selected, snapshot, first, second, a, b }) => {
    const old = write(first, a, { action: 'add', operationId: 'atomic-old', ...fields, content: '星桥42' });
    expect(old).toMatchObject({ ok: true, memory: { id: expect.any(String), state: 'qualified' } });
    const id = old.memory.id;
    const request = { action: 'replace', id, ...fields, content: '云舟43', reason: '更新偏好', operationId: 'atomic-replace' };
    const replacement = write(second, b, request);
    expect(replacement).toMatchObject({ ok: true, action: 'replace', replayed: false,
      memory: { id: expect.any(String), state: 'qualified' },
      receipt: { operationId: request.operationId, action: 'replace', replaces: id, id: expect.any(String) } });
    const nextId = replacement.memory.id;
    expect(nextId).not.toBe(id);
    expect(replacement.receipt.id).toBe(nextId);
    for (const [device, origin] of [[first, a], [second, b]]) {
      expect(selected(device, origin)).toEqual([expect.objectContaining({ id: nextId, summary: expect.stringContaining('云舟43') })]);
      expect(write(device, origin, { action: 'show', id })).toMatchObject({ ok: true, memory: { id, state: 'superseded', supersededBy: nextId } });
    }
    const after = snapshot();
    expect(write(second, b, request)).toMatchObject({ ok: true, action: 'replace', replayed: true, receipt: replacement.receipt });
    expect(snapshot()).toEqual(after);
    expect(write(first, a, { ...request, operationId: 'stale-replace', content: '不应产生新版本' })).toMatchObject({ ok: false });
    expect(snapshot()).toEqual(after);
    expect(write(first, a, { action: 'archive', id: nextId, reason: '撤回偏好', operationId: 'atomic-archive' }))
      .toMatchObject({ ok: true, memory: { id: nextId, state: 'archived' } });
    expect(selected(first, a)).toEqual([]);
    expect(selected(second, b)).toEqual([]);
    expect(write(first, a, { action: 'show', id })).toMatchObject({ ok: true, memory: { state: 'superseded', supersededBy: nextId } });
  });
});
