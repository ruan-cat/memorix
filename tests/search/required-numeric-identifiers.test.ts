import { describe, expect, it } from 'vitest';
import { requiredNumericIdentifiers } from '../../src/search/required-numeric-identifiers.js';

describe('numeric identifiers in Chinese corrections', () => {
  it.each([
    '我问的不是 APP_17，是 APP_23 的登录策略',
    '我问的不是ＡＰＰ＿１７,而是APP_23的登录策略',
    '先别看 APP_17，我想知道 APP_23 的登录策略',
    '先跳过 APP_17，我只想知道 APP_23 的登录策略',
    '这次不用查 APP_17，帮我看下 APP_23 的登录策略',
    'APP_17 的情况先放一边，帮我查查 APP_23 的登录策略',
    'APP_17 先放一边，APP_23 的登录策略呢？',
    '不是在问 APP_17 啊，APP_23 的登录策略呢？',
  ])('keeps the explicitly requested identifier in %s', query => {
    const ids = ['app_17', 'app_23'];
    expect(requiredNumericIdentifiers(query, ids)).toEqual(['app_23']);
    expect(ids).toEqual(['app_17', 'app_23']);
  });

  it.each([
    'APP_17 与 APP_23 的区别',
    '不用查 APP_17，也不用查 APP_23',
    '先跳过 APP_17，别查 APP_23 的策略',
    '先跳过 APP_17，我只想知道它与 APP_23 的关系',
    '我说的是 APP_23，APP_17 不用查，它的策略呢？',
    '我问的不是 APP_17，是不是 APP_23？',
    '我问的不是 APP_17，是它与 APP_23 的区别',
    '我问的不是 APP_17，是 APP_23 比它快吗？',
    '我问的不是 APP_17，是 APP_23 与前一个有何不同',
    '我问的不是 APP_17，是 APP_23 和原来的差别',
    '先别看 APP_17，我想知道 APP_23 与上一个相比如何',
    '我问的不是 APP_17，是 APP_23 和 APP_17 的区别',
    '我问的不是 APP_17，是 APP_23 或者其他版本？',
    '我问的不是 APP_17，是 APP_23-preview 的登录策略',
    '我问的不是 APP_17，是 APP_23.1 的登录策略',
    '我问的不是 APP_17，是 APP_23，还是旧版？',
    '我问的不是 APP_17，是 APP_23 迁移前后的对比',
    '我问的不是 APP_17 还是 APP_23？',
    '“我问的不是 APP_17，是 APP_23”这句话在哪？',
  ])('preserves all constraints for %s', query => {
    const ids = ['app_17', 'app_23'];
    expect(requiredNumericIdentifiers(query, ids)).toEqual(ids);
  });

  it('does not guess a missing subject or choose among multiple alternatives', () => {
    expect(requiredNumericIdentifiers('我问的不是 APP_17，是它的旧值', ['app_17'])).toEqual(['app_17']);
    const ids = ['app_17', 'app_23', 'app_24'];
    expect(requiredNumericIdentifiers('我不问 APP_17，APP_23 和 APP_24 呢？', ids)).toEqual(ids);
  });
});
