import { describe, expect, it } from 'vitest';
import { createAuthorizedLongTermMatcher } from '../../src/memory/long-term.js';
import type { LongTermMemory } from '../../src/memory/long-term-types.js';

const base: LongTermMemory = {
  id: 'synthetic-rule', originProjectId: 'synthetic/project', ownerId: 'synthetic-owner',
  scope: 'user', kind: 'semantic', state: 'qualified', portability: 'portable',
  title: '周报标题', applicability: '编写周报且标题未指定时', content: '使用简短标题。',
  facts: [], tags: [], origin: 'manual', createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z', accessCount: 0,
};

describe('authorized long-term lexical matching', () => {
  it('matches an applicable task and honors explicit values, exclusions and unrelated tasks', () => {
    const match = (task: string) => createAuthorizedLongTermMatcher(task)(base);
    expect(match('给本周的周报拟一个标题，简短一些。')).toMatchObject({ score: expect.any(Number), reason: expect.any(String) });
    expect(match('本周周报标题指定为松果，把它原样交给我。')).toBeUndefined();
    expect(match('检查会议室灯光。')).toBeUndefined();
    expect(match('不要改周报标题只处理别的任务。')).toBeUndefined();
    expect(match('  ')).toBeUndefined();
  });

  it('matches English instructions and does not replace an explicitly supplied value', () => {
    const memory: LongTermMemory = {
      ...base, title: 'weekly report title', applicability: 'when no title is specified',
      content: 'Use a concise title.',
    };
    expect(createAuthorizedLongTermMatcher('draft a weekly report title')(memory)).toBeDefined();
    expect(createAuthorizedLongTermMatcher('set the weekly report title to Pine')(memory)).toBeUndefined();
    expect(createAuthorizedLongTermMatcher('do not change the weekly report title, only check dates')(memory)).toBeUndefined();
    expect(createAuthorizedLongTermMatcher('check the weekly report title, do not change the weekly report title')(memory)).toBeUndefined();
    expect(createAuthorizedLongTermMatcher('check the meeting room lights')(memory)).toBeUndefined();
  });

  it('does not apply a preference when the same subject is explicitly excluded', () => {
    for (const task of [
      '不要改周报标题，只检查周报标题是否存在。',
      '只检查周报标题是否存在，不要改周报标题。',
    ]) {
      expect(createAuthorizedLongTermMatcher(task)(base), task).toBeUndefined();
    }
  });

  it('keeps a matching preference when the excluded subject is unrelated', () => {
    expect(createAuthorizedLongTermMatcher('不要改周报正文，但给本周的周报拟一个标题。')(base)).toBeDefined();
    const task = '给本周的周报拟一个标题，不要修改会议室灯光。';
    expect(createAuthorizedLongTermMatcher(task)(base)).toBeDefined();
  });

  it('does not apply a default if a value is explicitly supplied at the end', () => {
    const prefix = '给本周的周报拟一个标题，';
    for (const task of [
      prefix + '标题指定为松果。',
      prefix + '补充背景，'.repeat(230) + '标题指定为松果。',
    ]) {
      expect(createAuthorizedLongTermMatcher(task)(base), `task length ${task.length}`).toBeUndefined();
    }
  });

  it('accepts only eligible user records, without changing the input', () => {
    const match = createAuthorizedLongTermMatcher('给本周的周报拟一个标题，简短一些。');
    const before = structuredClone(base);
    expect(match({ ...base, state: 'approved' })).toBeDefined();
    for (const state of ['candidate', 'archived', 'superseded'] as const) {
      expect(match({ ...base, state })).toBeUndefined();
    }
    expect(match({ ...base, scope: 'project' })).toBeUndefined();
    expect(match({ ...base, scope: 'team' })).toBeUndefined();
    expect(match(base)).toBeDefined();
    expect(base).toEqual(before);
  });
});
