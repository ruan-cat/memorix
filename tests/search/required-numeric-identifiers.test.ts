import { describe, expect, it } from 'vitest';
import { requiredNumericIdentifiers } from '../../src/search/required-numeric-identifiers.js';

describe('numeric identifiers in Chinese corrections', () => {
  it.each([
    ['CACHE_19 与 CACHE_27，前者多久过期？', 'cache_19'],
    ['CACHE_27 和 CACHE_19，麻烦告诉我第二项的过期日期。', 'cache_19'],
    ['CACHE_27 和 CACHE_19，后者的有效期是多少？', 'cache_19'],
    ['我本来要查 CACHE_27，后来改主意了，查 CACHE_19', 'cache_19'],
    ['CACHE_19 和 CACHE_27 的过期日，只想知道后者的', 'cache_27'],
    ['CACHE_19 和 CACHE_27 这两项，前一项不用，后一项何时过期？', 'cache_27'],
    ['CACHE_27 与 CACHE_19，先说前者的就好，后者我不关心', 'cache_27'],
    ['CACHE_19 和 CACHE_27，第二项先跳过。第一个的状态呢？', 'cache_19'],
    ['不用解释 CACHE_19，请看 CACHE_27', 'cache_27'],
    ['CACHE_19 不用麻烦查，查 CACHE_27 的过期日', 'cache_27'],
    ['看下 CACHE_19 何时失效，CACHE_27 就算了。', 'cache_19'],
    ['能查一下 CACHE_19 吗？CACHE_27 我知道了，不用查。', 'cache_19'],
    ['CACHE_19 呢？不用顺带查 CACHE_27。', 'cache_19'],
    ['CACHE_19 和 CACHE_27，只查后者的状态', 'cache_27'],
    ['CACHE_19、CACHE_27，前者先放一边', 'cache_27'],
    ['CACHE_19、CACHE_27，我只想知道第一个的时间', 'cache_19'],
    ['想了解 CACHE_27；CACHE_19 已经查过了，这个就不查了', 'cache_27'],
    ['先不查 CACHE_19 这个服务，查 CACHE_27 的日志', 'cache_27'],
    ['只看 CACHE_19，CACHE_27 那个不用查', 'cache_19'],
    ['不用查 CACHE_19。请核对 CACHE_27 的过期时间。', 'cache_27'],
    ['CACHE_19 先略过，麻烦给我 CACHE_27 的最近记录。', 'cache_27'],
    ['我关心 CACHE_19 的时间。另一个 CACHE_27，它就略过吧。', 'cache_19'],
    ['想确认 CACHE_19，那个 CACHE_27 暂时不用看', 'cache_19'],
    ['CACHE_19 的状态呢，就它，CACHE_27 先不查了', 'cache_19'],
    ['CACHE_19 的状态不用告诉我，查 CACHE_27 的过期时间', 'cache_27'],
    ['CACHE_19 多久刷新？只查它，先别管 CACHE_27', 'cache_19'],
    ['CACHE_19 的缓存呢？就查这个，CACHE_27 不需要了', 'cache_19'],
    ['告诉我 CACHE_19 的情况，把 CACHE_27 排除掉', 'cache_19'],
    ['我想知道 CACHE_19 的有效期，另外那个 CACHE_27 先不看', 'cache_19'],
    ['先排除 CACHE_19，CACHE_27 最后一次更新是几点？', 'cache_27'],
    ['不用查 CACHE_19，只说 CACHE_27 的缓存来源', 'cache_27'],
    ['缓存记录里，先别看 CACHE_19，只说说 CACHE_27 有没有异常？', 'cache_27'],
    ['只查 CACHE_27，CACHE_19 的记录先排除，它的默认值呢？', 'cache_27'],
    ['帮我查 CACHE_19，哦说错了，只看 CACHE_27 的记录。', 'cache_27'],
    ['把 CACHE_19 排除在外，CACHE_27 上次更新了什么？', 'cache_27'],
    ['我想问 CACHE_19，不是 CACHE_27', 'cache_19'],
    ['只看 CACHE_19 的超时；不用查 CACHE_27', 'cache_19'],
    ['CACHE_19 的情况已经清楚了，单看 CACHE_27，它为什么会失效？', 'cache_27'],
  ])('binds the focus to its mention in %s', (query, wanted) => {
    const ids = ['cache_19', 'cache_27'];
    expect(requiredNumericIdentifiers(query, ids)).toEqual([wanted]);
    expect(requiredNumericIdentifiers(query, [...ids].reverse())).toEqual([wanted]);
  });

  it.each([
    'CACHE_19 和 CACHE_27，前者能不能替换另一个？',
    'CACHE_19 和 CACHE_27，先问前者的时间，后者我也需要',
    'CACHE_19 和 CACHE_27，前者和另一个哪个有效期长？',
    'CACHE_19 和 CACHE_27，为什么不管后者？',
    '先查 CACHE_19，后来改主意了，CACHE_27 和它都要',
    'CACHE_19 和 CACHE_27，前者不查，后者也不查',
    'CACHE_19 和 CACHE_27，前者不用，后者跟前者的区别呢？',
    'CACHE_19 和 CACHE_27，前者不用，为什么？',
    'CACHE_19 和 CACHE_27，后者不能忽略，前者呢？',
    'CACHE_19 和 CACHE_27，后者不用更新吗？',
    'CACHE_19 和 CACHE_27.3，只看前者',
    'CACHE_19 和 CACHE_27，先查前者，再查后者',
    'CACHE_19 和 CACHE_27，后者比前者快吗？',
    'CACHE_19 和 CACHE_27，别只看后者',
    'CACHE_19、CACHE_27，为什么不查前者？',
    'CACHE_19 和 CACHE_27，先看后者',
    '只查 CACHE_19，CACHE_27 就算了么？',
    '我想知道 CACHE_19，CACHE_27 算了多久才算完？',
    '查 CACHE_19，CACHE_27 的价格怎么算了？',
    'CACHE_19、CACHE_27，只查它',
    'CACHE_19，CACHE_27，不用查',
    'CACHE_19、CACHE_27，前者不用查，后者也别看',
    '不要把 CACHE_19 略过，查 CACHE_27 也要带上它',
    '别把 CACHE_19 排除在外，CACHE_27 也要看',
    '不能把 CACHE_19 忽略，查 CACHE_27 的同时也需要第一项',
    '别把 CACHE_19 的过期时间排除掉，查 CACHE_27',
    '不查 CACHE_19，CACHE_27 这个能替换它吗？',
    '并不是不查 CACHE_19，也要问 CACHE_27',
    '我不得不查 CACHE_19，查 CACHE_27 的结果也给我',
    '只查 CACHE_19，CACHE_27 能不能不查？',
    '我先不查 CACHE_19，难道不查 CACHE_27 吗？',
    '不查 CACHE_19 的话，查 CACHE_27 会错吗？',
    '假设不看 CACHE_19，查 CACHE_27 足够吗？',
    'CACHE_19 和它关联吗，先排除 CACHE_27',
    'CACHE_19 先别查，那个能取代 CACHE_27 吗？',
    '我不关心 CACHE_19 吗？那 CACHE_27 呢？',
    '别忽略 CACHE_19，查 CACHE_27',
    '假如不查 CACHE_19，查 CACHE_27 会怎样？',
    '只看 CACHE_19，CACHE_27 不需要刷新吗？',
    '不查 CACHE_19，CACHE_27 能代替这个吗？',
    '看 CACHE_19，CACHE_27 不用查询缓存就能启动',
    'CACHE_19 先不要排除，查 CACHE_27 的状态',
    '先不查 CACHE_19，CACHE_27 比它好吗？',
    '只查 CACHE_19，不查 CACHE_27，它能代替它吗？',
    '只看 CACHE_19 和 CACHE_27',
    '只看 CACHE_19，不是 CACHE_27 吗？',
    '别查 CACHE_19，也不要查 CACHE_27',
    '只看 CACHE_19，它跟 CACHE_27 谁快？',
    '只看 CACHE_19，CACHE_27 也要查',
    '只查 CACHE_19，CACHE_27 的记录不用查吗？',
    '只查 CACHE_19，为什么不查 CACHE_27？',
    '我问的不是 CACHE_19，是 CACHE_27 吗？',
    '先别看 CACHE_19，CACHE_27 和它有什么关系？',
    '只看 CACHE_19，别看 CACHE_27，它们哪个更快？',
    '只看 CACHE_19，CACHE_27 能替换它吗？',
    '不是说 CACHE_19 不能用，CACHE_27 呢？',
    '我只想问 CACHE_19，CACHE_27 的缓存也过期了吗？',
    '只看 CACHE_19，CACHE_27 也不是不能用',
    '不要排除 CACHE_19，查 CACHE_27 的状态',
    '我不问 CACHE_19，CACHE_27 能否替代它？',
    'CACHE_19 不是 CACHE_27 的前置条件吗？',
    '只查 CACHE_19，还是只查 CACHE_27？',
    '只看 CACHE_19，和 CACHE_27 相比谁更慢？',
    '不查 CACHE_19，CACHE_27 能接替前者吗？',
    '别看 CACHE_19，CACHE_27 与其超时相差多少？',
    '先别看 CACHE_19，它跟 CACHE_27 的差距呢？',
    '我问的不是 CACHE_19，是 CACHE_27；CACHE_19 也要',
    '“只查 CACHE_19，不查 CACHE_27”这句说明的出处？',
    '先排除 CACHE_19，CACHE_27-preview 的超时呢？',
    '先排除 CACHE_19，CACHE_27.1 的超时呢？',
  ])('keeps ambiguous or dependent mentions in %s', query => {
    const ids = ['cache_19', 'cache_27'];
    expect(requiredNumericIdentifiers(query, ids)).toEqual(ids);
  });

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
