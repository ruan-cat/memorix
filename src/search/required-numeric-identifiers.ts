// Only narrow the required-ID filter. Preserve the original query for ranking,
// exact titles and display. A cue must be attached to a specific mention.
const actions = ['查', '查询', '看', '问', '管', '说', '告诉我', '考虑', '关心', '回答'];
const negatives = ['不', '别', '不要', '不用', '不必', '无需', '不需要'];
const omissions = ['排除', '跳过', '忽略', '略过', '放一边', '放在一边'];
const dependencies = ['前者', '前一', '上一', '两者', '二者', '它们', '上述', '原来', '原先', '与其',
  '比', '一样', '相同', '不同', '区别', '差别', '差异', '相差', '差距', '分别', '还是', '或者',
  '是不是', '是否', '如果', '假如', '假设', '要是', '的话', '关系', '代替', '替代', '取代'];

function contains(text: string, cues: string[]): boolean {
  return cues.some(cue => text.includes(cue));
}

// Match a verb and its immediately preceding modifier, in either word order
// relative to the ID. "不用查" is a directive, "不用查询缓存就能启动" is not.
function modifiedAction(text: string, modifiers: string[], verbs = actions): boolean {
  return verbs.some(verb => text.endsWith(verb) &&
    modifiers.some(mod => text.slice(0, -verb.length).endsWith(mod)));
}

function role(before: string, after: string) {
  const tail = after.replace(/(?:在外|掉|了|啊|吧|吗|么)$/u, '');
  const negative = modifiedAction(before, negatives) || modifiedAction(tail, negatives) ||
    before.endsWith('不是') || before.endsWith('不是在问') || tail.endsWith('不需要') ||
    omissions.some(verb => before.endsWith(verb) || tail.endsWith(verb));
  const focus = modifiedAction(before, ['只', '仅', '单', '就']) || contains(before, ['只想', '只要']);
  // A question about an omission or a negated instruction is not an omission.
  const prohibit = [...negatives, '不能'];
  if ([before, tail].some(s => modifiedAction(s, prohibit, omissions)) ||
      (negative && modifiedAction(before, prohibit, ['把', '将'])) ||
      contains(before + after, ['不只', '不仅', '不是说', '不能不', '不得不', '并非不', '不是不', '没说']) ||
      (negative && (focus || contains(before, ['为什么', '为何', '怎么', '凭什么', '难道']) ||
        after.endsWith('吗') || after.endsWith('么'))) ||
      (before === '是' && after === '吗')) return 'ambiguous';
  if (negative) return 'excluded';
  if (focus) return 'focus';
  if (contains(after, ['清楚了', '知道了', '明白了'])) return 'resolved';
  return 'subject';
}

export function requiredNumericIdentifiers(query: string, ids: string[]): string[] {
  if (ids.length !== 2) return ids;
  const text = query.normalize('NFKC').toLowerCase().trim();
  if (!/[,;。!?]/u.test(text) || /["“”「」\x60]/u.test(text) || contains(text, dependencies)) return ids;

  const mentions: { id: string; role: ReturnType<typeof role> }[] = [];
  let needsFocus = false;
  for (const part of text.split(/[,;。!?]/u)) {
    const clause = part.trim();
    const matches = [...clause.matchAll(/[a-z0-9_]+/g)].filter(m => ids.includes(m[0]));
    if (!matches.length) {
      // Bind an adjacent continuation only to an unambiguous antecedent.
      // After two mentions a trailing question needs explicit focus.
      const last = mentions.at(-1);
      if (last && clause.startsWith('它') && !contains(clause.slice(1), ['它', '这个', '那个'])) {
        const continuation = role('', clause.slice(1));
        if (continuation === 'excluded') {
          if (last.role !== 'subject' || mentions.some(m => m.role === 'focus')) return ids;
          last.role = 'excluded';
        } else if (continuation === 'ambiguous') return ids;
        else if (mentions.length === 2) needsFocus = true;
      } else if (contains(clause, ['它', '这个', '那个'])) {
        if (mentions.length !== 1 || last?.role !== 'subject' || contains(clause, negatives) ||
            !contains(clause, [...actions, '就'])) return ids;
        last.role = 'focus';
      }
      continue;
    }
    if (matches.length > 1) return ids;
    const [match] = matches;
    const before = clause.slice(0, match.index).trim();
    const after = clause.slice(match.index + match[0].length).trim();
    // A demonstrative directly modifying an ID does not point across clauses.
    const intent = role(before, after);
    if (/[.-]$/.test(before) || /^[.-]/.test(after) || clause.includes('它') ||
        ['这个', '那个'].some(cue => (before.includes(cue) && !before.endsWith(cue)) ||
          (after.includes(cue) && !(intent === 'excluded' && after.startsWith(cue))))) return ids;
    mentions.push({ id: match[0], role: intent });
  }
  if (mentions.length !== 2 || mentions[0].id === mentions[1].id ||
      mentions.some(m => m.role === 'ambiguous')) return ids;

  const focus = mentions.find(m => m.role === 'focus');
  if (focus && (mentions.some(m => m.role === 'resolved') ||
      (focus === mentions[1] && contains(text, ['说错了', '改口', '更正'])))) return [focus.id];
  if (needsFocus && !focus) return ids;
  if (mentions.filter(m => m.role === 'excluded').length !== 1) return ids;
  const subject = focus ?? mentions.find(m => m.role === 'subject');
  return subject ? [subject.id] : ids;
}
