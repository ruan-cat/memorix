import { expect, it, vi } from 'vitest';
import { grantRemoteDevice } from '../../src/remote/access.js';
import { runRemotePersonal, runRemotePersonalContext } from '../../src/remote/personal.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('finds old preferences past the list page, ranks at most three and preserves long conditions', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  const f = await makeRemoteMcpFixture();
  try {
    const credential = grantRemoteDevice(f.config.accessDir, {
      ...f.laptop, origins: [f.origin], personal: { personId: 'person-one', access: 'write' },
    });
    const config = { ...f.config, allowPersonal: true, allowPersonalContext: true, allowWrites: true };
    const write = (request: unknown) => runRemotePersonal(config, credential, f.origin, request) as any;
    const context = (task: string) => runRemotePersonalContext(config, credential, f.origin, { task }) as any;
    const add = (operationId: string, title: string, content: string) => {
      const result = write({ action: 'add', operationId, scope: 'user', kind: 'semantic',
        portability: 'portable', title, content });
      expect(result).toMatchObject({ ok: true, memory: { id: expect.any(String), state: 'qualified' } });
      return result.memory as { id: string; updatedAt: string };
    };

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const tentative = write({ action: 'add', operationId: 'rank-plan', scope: 'user', kind: 'semantic',
      portability: 'portable', title: '节能计划', content: '先检查灯具状态。' });
    expect(tentative).toMatchObject({ ok: true, memory: { state: 'candidate' } });
    expect(context('节能计划')).toMatchObject({ ok: true, selection: { items: [] } });
    const old = add('rank-old', '节能检查', '先检查灯具状态。');
    for (let index = 0; index < 55; index++) {
      vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, 0, index + 1)));
      add(`rank-unrelated-${index}`, `植物档案${index}`, `记录植物编号${index}。`);
    }
    const page = write({ action: 'list', limit: 50 });
    expect(page).toMatchObject({ ok: true, memories: expect.any(Array) });
    expect(page.memories).toHaveLength(50);
    expect(page.memories.map((entry: any) => entry.memory.id)).not.toContain(old.id);
    const found = context('节能检查');
    expect(found).toMatchObject({ ok: true, selection: { items: [expect.objectContaining({ id: old.id })],
      diagnostics: { eligible: 56, selected: 1 } } });

    const ranked = Array.from({ length: 4 }, (_, index) => add(`rank-match-${index}`, '周报标题', `使用简短标题${index}。`));
    const expected = [...ranked].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)).slice(0, 3);
    const top = context('周报标题');
    expect(top).toMatchObject({ ok: true, selection: { diagnostics: { lexical: 4, selected: 3, truncated: 1 } } });
    expect(top.selection.items.map((item: any) => item.id)).toEqual(expected.map(item => item.id));

    const longBody = '立即公开通知。' + '逐项核对发布材料和审批记录。'.repeat(45) + '只有所有审阅完成且未发现风险时才执行；发现异常必须停止。';
    const long = add('rank-long', '项目发布风险提示', longBody);
    const longResult = context('项目发布风险提示');
    expect(longResult).toMatchObject({ ok: true, selection: { items: [expect.objectContaining({ id: long.id })] } });
    const summary = longResult.selection.items[0].summary;
    expect(summary).toMatch(/Read ref/i);
    expect(longResult.selection.items[0]).toMatchObject({ referenceOnly: true, title: 'Read ref' });
    expect(summary).not.toContain('立即公开通知');
    expect(summary).not.toContain('只有所有审阅完成');
    expect(write({ action: 'show', id: long.id })).toMatchObject({ ok: true, memory: { content: longBody } });

    expect(context('周报标题'.repeat(1024) + '甲')).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(context('周报标题'.repeat(1024) + '但不要修改标题')).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(context('  ')).toMatchObject({ ok: true, task: '', selection: { items: [], diagnostics: { status: 'idle', selected: 0 } } });
  } finally {
    vi.useRealTimers();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});
