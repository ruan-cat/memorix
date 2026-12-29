// Only narrow the required-ID filter. Preserve the original query for ranking,
// exact titles and display. A cue must be attached to a specific mention.
const actions = ['查', '查询', '看', '问', '管', '说', '报', '告诉我', '考虑', '关心', '回答', '解释'];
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
const separators = /[,;。!?]/u;
// Positional words are meaningful only inside a known two-item list.
const ordinal = /[前后](?:者|面那个)|(?:前一|后一|第一|第二|头一)[个项条单张份台组]|(?:前面|后面|最先|最后|先|后)(?:提|说|列)(?:到)?的那个/gu;

function ordinalSide(word: string): number {
  return ['后', '最后', '第二'].some(prefix => word.startsWith(prefix)) ? 1 : 0;
}

function correctsRequest(text: string): boolean {
  return ['哦不', '不对', '改一下', '换一个', '算了'].includes(text) ||
    corrections.some(cue => text.includes(cue) &&
    !contains(text, ['没' + cue, '没有' + cue, '不' + cue, '别' + cue, '不要' + cue]));
}

function redirects(before: string): boolean {
  return (modifiedAction(before, ['改', '换']) || before.endsWith('换成')) &&
    !contains(before, [...negatives, '为什么', '怎么']);
}
// Bind ordinal references to a coordinated list in mention order. Each
// reference must identify a distinct side; a comparison still needs both.
function selectFromList(text: string, matches: RegExpMatchArray[]): string | undefined {
  const [left, right] = matches;
  const end = right.index! + right[0].length;
  const joiner = text.slice(left.index! + left[0].length, right.index!).replace(/[,;\s]/g, '');
  const ordered = (['再提', '再说', '再列'].includes(joiner) && text.slice(0, left.index).includes('先')) ||
    (joiner === '在前' && text.slice(end).trimStart().startsWith('在后'));
  if (!ordered && !['、', '和', '与', '跟', '及'].includes(joiner)) return;
  // The first ordinal may immediately follow the list or start a later clause.
  const tail = text.slice(end);
  const refStart = tail.search(ordinal);
  if (refStart < 0) return;
  const boundary = tail.search(separators);
  // "A 和 B 的第一个版本" counts versions, not the listed subjects.
  if ((boundary < 0 || refStart < boundary) && !['中', '里', '里面'].includes(tail.slice(0, refStart).trim())) return;
  const offset = end + (boundary < 0 ? refStart : Math.min(refStart, boundary));
  const list = text.slice(0, offset);
  if (/[.-]/.test(list) || contains(list, [...dependencies, ...negatives, ...omissions])) return;
  const parts = text.slice(offset).split(separators).map(s => s.trim()).filter(Boolean);
  if (!parts.length || parts.length > 2) return;

  const roles = new Map<number, ReturnType<typeof role>>();
  for (const part of parts) {
    const refs = [...part.matchAll(ordinal)];
    if (refs.length !== 1) return;
    const [ref] = refs;
    const side = ordinalSide(ref[0]);
    const before = part.slice(0, ref.index).trim();
    const after = part.slice(ref.index! + ref[0].length).trim();
    if (roles.has(side) || contains(before + after, [...dependencies, '它', '也', '都', '为什么', '另一个', '哪个'])) return;
    const intent = after === '不用' ? 'excluded' : role(before, after);
    if (intent === 'ambiguous' || (intent === 'excluded' && text.includes(part + '?'))) return;
    if (parts.length === 1 && intent === 'subject' &&
        !contains(before + after, [...negatives, '先', '再']) &&
        (contains(after, valueQuestions) || after.endsWith('呢') || contains(before, actions))) return matches[side][0];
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
  const pairActions = ['比较', '对比', '分别', '一起', '都', '比', '按顺序', '依次'];
  if (pairActions.some(action => text.split(action).slice(0, -1).some(prefix =>
    modifiedAction(prefix.trimEnd() + action, negatives, [action])))) return false;
  const words = text.match(/[a-z0-9_.-]+/g) ?? [];
  if (!ids.every(id => words.filter(word => word === id).length === 1)) return false;
  const clauses = text.split(separators).map(s => s.trim()).filter(Boolean);
  if (clauses.some(c => contains(c, ['别把', '不要把', '不用把']) && c.includes('都'))) return false;
  // A distributive scopes over its following predicate, not an unrelated
  // question in another clause or the first character of a noun like 各种.
  if (clauses.some(clause => {
    const i = clause.indexOf('各');
    if (i < 0 || contains(clause, ['各种', '各类', '各个'])) return false;
    const predicate = clause.slice(i + 1);
    return !contains(predicate, negatives) && contains(predicate, valueQuestions);
  })) return true;
  if (contains(text, ['按顺序', '依次']) && contains(text, actions)) return true;
  // Compare the two subject clauses, not the total clause count. A pause
  // or follow-up instruction is fine, but a correction cancels the first ask.
  const subjects = clauses.filter(c => c.match(/[a-z0-9_]+/g)?.some(id => ids.includes(id)));
  if (subjects.length === 2 && contains(subjects[0], valueQuestions) &&
      (contains(subjects[1], valueQuestions) || subjects[1].endsWith('呢')) &&
      !contains(text, [...negatives, ...omissions]) && !clauses.some(correctsRequest) &&
      !redirects(subjects[1].split(/[a-z0-9_]+/)[0].trim())) return true;
  return joint || contains(text, ['各是', '各有', '各多', '各要', '都查', '都看', '都报', '都列', '都是',
    '两者', '对比', '比较', '差异', '区别', '相差', '哪个', '谁更', '一样']) ||
    clauses.some(c => c.includes('比') && contains(c.slice(c.indexOf('比') + 1),
      ['更', '多几', '少几', '多了', '少了', '长', '短', '快', '慢']));
}

export function requiredNumericIdentifiers(query: string, ids: string[]): string[] {
  if (ids.length !== 2 || query.length > 1024) return ids;
  const text = query.normalize('NFKC').toLowerCase().trim();
  if (quoted.test(text)) return ids;
  const operands = [...text.matchAll(/[a-z0-9_]+/g)].filter(m => ids.includes(m[0]));
  if (operands.length !== 2 || operands[0][0] === operands[1][0]) return ids;
  const selected = selectFromList(text, operands);
  if (selected) return [selected];
  // "还是" between alternatives is ambiguous. An imperative ending in 吧
  // can instead revise the preceding request.
  const clauses = text.split(separators).map(s => s.trim()).filter(Boolean);
  const revised = clauses.map((c, i) => i > 0 && c.endsWith('吧') && c.includes(operands[1][0]) &&
    actions.some(verb => c.startsWith('还是' + verb)) ? '改' + c.slice(2) : c);
  if (clauses.length < 2 || contains(revised.join(','), dependencies) || requestsNumericPair(text, ids)) return ids;

  const mentions: { id: string; role: ReturnType<typeof role> }[] = [];
  let needsFocus = false;
  let corrected = false;
  for (const clause of revised) {
    const matches = [...clause.matchAll(/[a-z0-9_]+/g)].filter(m => ids.includes(m[0]));
    if (!matches.length) {
      if (mentions.length === 1 && correctsRequest(clause)) corrected = true;
      // Bind an adjacent continuation only to an unambiguous antecedent.
      // After two mentions a trailing question needs explicit focus.
      const last = mentions.at(-1);
      if (mentions.length === 1 && last?.role === 'subject' && clause.endsWith('它') &&
          role(clause.slice(0, -1), '') === 'excluded') {
        last.role = 'excluded';
        continue;
      }
      if (corrected && last?.role === 'focus' && clause.includes('这个') &&
          !contains(clause, [...negatives, '它', '那个'])) continue;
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
    const intent = before === '不用' && !after ? 'excluded' : role(before, after);
    if (/[.-]$/.test(before) || /^[.-]/.test(after) || clause.includes('它') ||
        ['这个', '那个'].some(cue => (before.includes(cue) && !before.endsWith(cue)) ||
          (after.includes(cue) && !(intent === 'excluded' && after.startsWith(cue))))) return ids;
    const redirect = redirects(before);
    if (mentions.length === 1 && (correctsRequest(before) || redirect)) corrected = true;
    // A question about switching, or a rejected replacement, does not
    // reinstate the original subject or establish a new one.
    if (corrected && (intent === 'excluded' || after.endsWith('吗') || contains(after, ['原因', '理由']))) return ids;
    const replacement = corrected && intent === 'subject' &&
      (redirect || contains(before, actions) || before === '是' || contains(after, valueQuestions) || after.endsWith('呢'));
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
