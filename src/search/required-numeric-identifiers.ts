// Only narrow the required-ID filter. Preserve the original query for ranking,
// exact titles and display. A cue must be attached to a specific mention.
const actions = ['查', '查询', '看', '问', '管', '说', '告诉我', '考虑', '关心', '回答', '解释'];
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
const inserts = ['麻烦', '顺带', '顺便', '另外', '特意', '再', '去', '帮我'];
function modifiedAction(text: string, modifiers: string[], verbs = actions): boolean {
  return verbs.some(verb => {
    if (!text.endsWith(verb)) return false;
    let prefix = text.slice(0, -verb.length);
    // Skip only adjacent request modifiers. A noun or another predicate breaks scope.
    for (let i = 0; i < 2; i++) {
      const insert = inserts.find(word => prefix.endsWith(word));
      if (!insert) break;
      prefix = prefix.slice(0, -insert.length);
    }
    return modifiers.some(mod => prefix.endsWith(mod));
  });
}

function role(before: string, after: string) {
  const tail = after.replace(/(?:在外|掉|了|啊|吧|吗|么)$/u, '');
  const negative = modifiedAction(before, negatives) || modifiedAction(tail, negatives) ||
    before.endsWith('不是') || before.endsWith('不是在问') || tail.endsWith('不需要') ||
    omissions.some(verb => before.endsWith(verb) || tail.endsWith(verb)) ||
    ['算了', '就算了', '先算了', '先放着', '先搁置', '回头再说', '暂时不管'].includes(after);
  const focus = modifiedAction(before, ['只', '仅', '单', '就']) || contains(before, ['只想', '只要']);
  // A question about an omission or a negated instruction is not an omission.
  const prohibit = [...negatives, '不能'];
  if ([before, tail].some(s => modifiedAction(s, prohibit, omissions)) ||
      (negative && modifiedAction(before, prohibit, ['把', '将'])) ||
      contains(before + after, ['不只', '别只', '不仅', '不是说', '不能不', '不得不', '并非不', '不是不', '没说']) ||
      (negative && (focus || contains(before, ['为什么', '为何', '怎么', '凭什么', '难道']) ||
        after.endsWith('吗') || after.endsWith('么'))) ||
      (before === '是' && after === '吗')) return 'ambiguous';
  if (negative) return 'excluded';
  if (focus) return 'focus';
  if (contains(after, ['清楚了', '知道了', '明白了', '查过了', '已知'])) return 'resolved';
  return 'subject';
}

const quoted = /["“”「」\x60]/u;
const valueQuestions = ['多少', '多久', '几秒', '几天', '几分钟', '多长', '何时', '什么时候'];
const corrections = ['改主意了', '说错了', '改口', '更正'];

function correctsRequest(text: string): boolean {
  return corrections.some(cue => text.includes(cue) && !contains(text, ['没' + cue, '不' + cue]));
}
// Bind ordinal references to a coordinated list in mention order. Each
// reference must identify a distinct side; a comparison still needs both.
function selectFromList(text: string, ids: string[]): string | undefined {
  const [list, ...parts] = text.split(/[,;。!?]/u).map(s => s.trim()).filter(Boolean);
  if (!parts.length || parts.length > 2) return;
  const matches = [...list.matchAll(/[a-z0-9_]+/g)];
  if (matches.length !== 2 || !ids.every(id => matches.some(m => m[0] === id))) return;
  const [left, right] = matches;
  const joiner = list.slice(left.index! + left[0].length, right.index!).trim();
  if (!['、', '和', '与', '跟', '及'].includes(joiner) || /[.-]/.test(list) ||
      contains(list, [...dependencies, ...negatives, ...omissions])) return;

  const roles = new Map<number, ReturnType<typeof role>>();
  for (const part of parts) {
    const refs = [...part.matchAll(/前者|后者|(?:前一|后一|第一|第二)[个项条单张份台组]/gu)];
    if (refs.length !== 1) return;
    const [ref] = refs;
    const side = ref[0].startsWith('前') || ref[0].startsWith('第一') ? 0 : 1;
    const before = part.slice(0, ref.index).trim();
    const after = part.slice(ref.index! + ref[0].length).trim();
    if (roles.has(side) || contains(before + after, [...dependencies, ...ids, '它', '也', '都', '为什么', '另一个', '哪个'])) return;
    const intent = after === '不用' ? 'excluded' : role(before, after);
    if (intent === 'ambiguous') return;
    if (parts.length === 1 && intent === 'subject' &&
        !contains(part, [...negatives, '先', '再']) &&
        (contains(after, valueQuestions) || contains(before, actions))) return matches[side][0];
    roles.set(side, intent);
  }
  for (const [side, intent] of roles) {
    const other = roles.get(1 - side);
    if (intent === 'excluded' && other !== 'excluded') return matches[1 - side][0];
    if (intent === 'focus' && !other) return matches[side][0];
  }
}

// A pair is a fallback for explicit requests for both values, never a
// general relaxation of AND to OR. A version or a repeated ID is ambiguous.
export function requestsNumericPair(query: string, ids: string[]): boolean {
  if (ids.length !== 2 || query.length > 1024) return false;
  const text = query.normalize('NFKC').toLowerCase();
  if (quoted.test(text) || contains(text, ['或者', '还是', '如果', '假如', '假设'])) return false;
  const joint = contains(text, ['一起', '一并', '各自', '分别', '都要', '也要', '也给']);
  // "别只看" rejects a restriction. It still needs a positive pair cue below.
  const restricted = text.replaceAll('别只', '').replaceAll('不要只', '');
  if (!joint && contains(restricted, ['只查', '只看', '只问', '只要'])) return false;
  const pairActions = ['比较', '对比', '分别', '一起', '都', '比'];
  if (pairActions.some(action => text.split(action).slice(0, -1).some(prefix =>
    modifiedAction(prefix.trimEnd() + action, negatives, [action])))) return false;
  const words = text.match(/[a-z0-9_.-]+/g) ?? [];
  if (!ids.every(id => words.filter(word => word === id).length === 1)) return false;
  const clauses = text.split(/[,;。!?]/u).map(s => s.trim()).filter(Boolean);
  if (clauses.length === 2 && clauses.every(c => ids.some(id => c.includes(id))) &&
      contains(clauses[0], valueQuestions) && !contains(text, [...negatives, ...omissions]) &&
      (contains(clauses[1], valueQuestions) || ids.some(id => clauses[1].replaceAll(' ', '') === id + '呢'))) return true;
  return joint || contains(text, ['各是', '各有', '各多', '各要', '都查', '都看', '都报', '都是',
    '两者', '对比', '比较', '差异', '区别', '相差', '哪个', '谁更', '一样']) ||
    (text.includes('比') && contains(text, ['更', '多', '少', '长', '短', '快', '慢']));
}

export function requiredNumericIdentifiers(query: string, ids: string[]): string[] {
  if (ids.length !== 2 || query.length > 1024) return ids;
  const text = query.normalize('NFKC').toLowerCase().trim();
  if (!/[,;。!?]/u.test(text) || quoted.test(text)) return ids;
  const selected = selectFromList(text, ids);
  if (selected) return [selected];
  if (contains(text, dependencies)) return ids;

  const mentions: { id: string; role: ReturnType<typeof role> }[] = [];
  let needsFocus = false;
  let corrected = false;
  for (const part of text.split(/[,;。!?]/u)) {
    const clause = part.trim();
    const matches = [...clause.matchAll(/[a-z0-9_]+/g)].filter(m => ids.includes(m[0]));
    if (!matches.length) {
      if (mentions.length === 1 && correctsRequest(clause) &&
          !contains(clause, [...negatives, '没'])) corrected = true;
      // Bind an adjacent continuation only to an unambiguous antecedent.
      // After two mentions a trailing question needs explicit focus.
      const last = mentions.at(-1);
      // A resolved topic can license an omitted subject in the next clause.
      // With two live subjects a bare "不用查" remains ambiguous.
      if (last?.role === 'resolved' && role('', clause) === 'excluded') {
        last.role = 'excluded';
        continue;
      }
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
    if (mentions.length === 1 && correctsRequest(before)) corrected = true;
    const replacement = corrected && intent === 'subject' && contains(before, actions);
    mentions.push({ id: match[0], role: replacement ? 'focus' : intent });
  }
  if (mentions.length !== 2 || mentions[0].id === mentions[1].id ||
      mentions.some(m => m.role === 'ambiguous')) return ids;

  const focus = mentions.find(m => m.role === 'focus');
  if (focus && (mentions.some(m => m.role === 'resolved') ||
      (focus === mentions[1] && corrected))) return [focus.id];
  if (needsFocus && !focus) return ids;
  if (mentions.filter(m => m.role === 'excluded').length !== 1) return ids;
  const subject = focus ?? mentions.find(m => m.role === 'subject');
  return subject ? [subject.id] : ids;
}
