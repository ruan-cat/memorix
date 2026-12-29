/**
 * An explicit correction names the old ID only to set it aside. Keep the
 * original query for ranking and exact titles. Never infer a replacement
 * from a pronoun, an unnumbered description or an ordinary comparison.
 */
export function requiredNumericIdentifiers(query: string, ids: string[]): string[] {
  if (ids.length !== 2) return ids;
  const text = query.normalize('NFKC').toLowerCase().trim();
  const comma = text.indexOf(',');
  if (comma < 0) return ids;

  const first = text.slice(0, comma).trim();
  const rest = text.slice(comma + 1).trim();
  const excluded = first.match(/^(?:我问的不是|不是在问|我不问|(?:这次)?先?(?:别看|跳过|不用查))\s*([a-z][a-z0-9_]*)\s*(?:啊|了)?$/u)
    ?? first.match(/^([a-z][a-z0-9_]*)\s*(?:(?:的情况)?先放在?一边|的?不用查)$/u);
  if (!excluded || excluded[1] !== ids[0]) return ids;

  // A comparison or an indirect reference can still need both subjects.
  const refersBack = /它|前者|前一|上一|两者|二者|上述|那个|原来|原先/u.test(rest);
  const compares = /对比|比较|相比|相同|一样|区别|差异|不同|差别|分别|还是|或者|是不是|是否/u.test(rest);
  if (refersBack || compares) return ids;
  const requested = rest.match(/^(?:而?是|我问的是|我只?想知道|帮我(?:看下|查查))?\s*([a-z][a-z0-9_]*)(?=$|[\s,\p{Unified_Ideograph}?!。])/u);
  if (requested?.[1] !== ids[1]) return ids;
  // If the first ID occurs again it may still be part of a comparison.
  if (rest.match(/[a-z0-9_]+/g)?.includes(ids[0])) return ids;
  return [ids[1]];
}
