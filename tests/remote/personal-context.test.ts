import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { grantRemoteDevice, revokeRemoteDevice } from '../../src/remote/access.js';
import { runRemotePersonal, runRemotePersonalContext } from '../../src/remote/personal.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('selects only applicable, authorized and active personal preferences without writing history', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  const config = { ...f.config, allowPersonal: true, allowPersonalContext: true, allowWrites: true };
  const task = '给本周的周报拟一个标题，简短一些。';
  const marker = '星桥42';
  const write = (credential: string, request: unknown) => runRemotePersonal(config, credential, f.origin, request) as any;
  const context = async (credential: string, origin = f.origin, input: unknown = { task }, options = config) =>
    await runRemotePersonalContext(options, credential, origin, input as { task: string }) as any;
  const snapshot = () => {
    const db = new DatabaseSync(join(f.config.dataDir, 'memorix.db'), { readOnly: true });
    try {
      return {
        memories: db.prepare('SELECT * FROM long_term_memories ORDER BY id').all(),
        evidence: db.prepare('SELECT * FROM long_term_memory_evidence ORDER BY id').all(),
        events: db.prepare('SELECT * FROM long_term_memory_events ORDER BY id').all(),
        records: db.prepare('SELECT * FROM remote_personal_records ORDER BY memory_id').all(),
        operations: db.prepare('SELECT * FROM remote_personal_operations ORDER BY owner_id, operation_id').all(),
      };
    } finally { db.close(); }
  };
  try {
    const first = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin, f.otherOrigin], personal: { personId: 'person-one', access: 'write' },
    });
    const second = grantRemoteDevice(f.config.accessDir, {
      ...f.desktop, origins: [f.origin, f.otherOrigin], personal: { personId: 'person-one', access: 'read' },
    });
    const stranger = grantRemoteDevice(f.config.accessDir, {
      accountId: 'alice', deviceId: 'stranger', origins: [f.origin], personal: { personId: 'person-two', access: 'write' },
    });
    const projectOnly = grantRemoteDevice(f.config.accessDir, {
      accountId: 'alice', deviceId: 'project-only', origins: [f.origin], writeOrigins: [f.origin],
    });
    const add = (operationId: string, title: string, content: string, portability = 'portable') => {
      const result = write(first, { action: 'add', operationId, scope: 'user', kind: 'semantic', portability,
        title, content, applicability: '编写周报且标题未指定时' });
      expect(result).toMatchObject({ ok: true, memory: { id: expect.any(String) } });
      return result.memory;
    };
    const portable = add('context-portable-01', '周报标题', marker);
    const bound = add('context-bound-01', '周报标题', '仅限项目42', 'project-bound');
    const candidate = add('context-candidate-01', 'Maybe 周报标题', '候选不可见42');
    const other = write(stranger, { action: 'add', operationId: 'context-stranger-01', scope: 'user', kind: 'semantic',
      portability: 'portable', title: '周报标题', content: '雪松44', applicability: '编写周报且标题未指定时' });
    expect(other).toMatchObject({ ok: true, memory: { id: expect.any(String), state: 'qualified' } });
    expect(portable.state).toBe('qualified');
    expect(bound.state).toBe('qualified');
    expect(candidate.state).toBe('candidate');

    const beforeReads = snapshot();
    const found = await context(second, f.otherOrigin);
    expect(found).toMatchObject({ ok: true, projectId: 'archive/catalog', task,
      personal: { version: 1, read: true, write: false, context: true, binding: expect.any(String) },
      selection: { items: [expect.objectContaining({ id: portable.id, title: '周报标题', scope: 'user',
        portability: 'portable', kind: 'semantic', state: 'qualified', summary: expect.any(String), reason: expect.any(String) })],
        diagnostics: { status: expect.any(String), selected: 1 } } });
    expect(found.selection.items[0].summary).toContain(marker);
    expect(found.selection.items.map((item: any) => item.id)).not.toContain(bound.id);
    expect(found.selection.items.map((item: any) => item.id)).not.toContain(candidate.id);
    expect(JSON.stringify(found)).not.toContain('候选不可见42');
    expect(JSON.stringify(found)).not.toContain('雪松44');
    const otherContext = await context(stranger);
    expect(otherContext.selection.items).toEqual([expect.objectContaining({ id: other.memory.id, summary: expect.stringContaining('雪松44') })]);
    expect(JSON.stringify(otherContext)).not.toContain(marker);
    for (const query of ['本周周报标题指定为松果，把它原样交给我。', '检查会议室灯光。']) {
      const result = await context(second, f.otherOrigin, { task: query });
      expect(result).toMatchObject({ ok: true, selection: { items: [] } });
      expect(JSON.stringify(result)).not.toContain(marker);
    }
    const empty = await context(second, f.otherOrigin, { task: '  ' });
    if (empty.ok) expect(empty.selection.items).toEqual([]);
    else expect(empty).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(await context(projectOnly)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await context(second, f.origin, { task, ownerId: 'forged-owner' })).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(await context(second, f.origin, { task }, { ...config, allowPersonalContext: false }))
      .toMatchObject({ ok: false, code: 'unsupported' });
    expect(await context(second, f.origin, { task }, { ...config, allowPersonal: false }))
      .toMatchObject({ ok: false, code: 'unsupported' });
    expect(snapshot()).toEqual(beforeReads);

    const replacement = add('context-replacement-01', '周报标题', '云舟43');
    expect(replacement.state).toBe('qualified');
    expect(write(first, { action: 'supersede', id: portable.id, supersededBy: replacement.id,
      reason: '更新偏好', operationId: 'context-replace-01' })).toMatchObject({ ok: true, memory: { state: 'superseded' } });
    const afterChange = snapshot();
    const replaced = await context(second, f.otherOrigin);
    expect(replaced.selection.items).toEqual([expect.objectContaining({ id: replacement.id, summary: expect.stringContaining('云舟43') })]);
    expect(JSON.stringify(replaced)).not.toContain(marker);
    expect(snapshot()).toEqual(afterChange);
    expect(write(first, { action: 'archive', id: replacement.id, reason: '撤回偏好', operationId: 'context-archive-01' }))
      .toMatchObject({ ok: true, memory: { state: 'archived' } });
    const afterArchive = snapshot();
    expect((await context(second, f.otherOrigin)).selection.items).toEqual([]);
    expect(snapshot()).toEqual(afterArchive);

    const rotated = grantRemoteDevice(f.config.accessDir, {
      ...f.desktop, origins: [f.origin, f.otherOrigin], personal: { personId: 'person-one', access: 'read' },
    });
    expect(await context(second, f.origin)).toMatchObject({ ok: false, code: 'forbidden' });
    const renewed = await context(rotated, f.origin);
    expect(renewed).toMatchObject({ ok: true, personal: { binding: found.personal.binding },
      selection: { items: expect.arrayContaining([expect.objectContaining({ id: bound.id })]) } });
    expect(revokeRemoteDevice(f.config.accessDir, f.desktop)).toBe(true);
    expect(await context(rotated, f.origin)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await context(first, f.origin)).toMatchObject({ ok: true, personal: { binding: found.personal.binding } });
  } finally {
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
