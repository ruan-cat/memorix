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
const corrections = ['改主意', '说错', '说反', '说岔', '找错', '口误', '改口', '更正', '收回这个问题'];
const separators = /[,;。!?]/u;
// Positional words are meaningful only inside a known two-item list.
const ordinal = /[左右]边|[前后]者|(?:[前后]面的?[那这]|前一|后一|第一|第二|头一)[个项条单张份台组位]|(?:前面|后面|最先|最后|先|后)(?:提|说|列)(?:到)?的那一?个/gu;

// Resolve the list's coordinate system first. Left/right have no implicit
// meaning in a text query. Two explicit assignments must be complementary.
function listOrder(prefix: string, joiner: string, suffix: string) {
  const stated = (['再', '后'].includes(joiner[0]) && ['提', '说', '列', '看'].includes(joiner.slice(1)) &&
    prefix.includes('先')) || ['、', '和', '与', '跟', '及', '对比'].includes(joiner);
  if (stated) {
    const left = prefix.includes('左往右') ? 0 : prefix.includes('右往左') ? 1 : undefined;
    return { first: 0, left };
  }
  for (const [a, b] of [['在前', '在后'], ['排前面', '排后面'], ['排第一', '排第二'],
    ['放左边', '放右边'], ['在左边', '在右边']]) {
    const slot = joiner === a ? 0 : joiner === b ? 1 : undefined;
    if (slot === undefined || !suffix.startsWith(slot === 0 ? b : a)) continue;
    return a.endsWith('左边') ? { first: 0, left: slot } : { first: slot, left: undefined };
  }
  return undefined;
}

function correctsRequest(text: string): boolean {
  return ['哦不', '不对', '改一下', '换一个', '算了'].includes(text) ||
    corrections.some(cue => text.includes(cue) &&
    !contains(text, ['没' + cue, '没有' + cue, '不' + cue, '别' + cue, '不要' + cue]));
}

function redirects(before: string): boolean {
  return (modifiedAction(before, ['改', '换']) || before.endsWith('换成') || before.endsWith('改成')) &&
    !contains(before, [...negatives, '为什么', '怎么']);
}

// A pause keeps the first request live. A retraction waits for an explicit
// replacement. A cancellation or a second retraction leaves no safe binding.
type Revision = 'initial' | 'paused' | 'withdrawn' | 'replaced' | 'uncertain';

function advanceRevision(state: Revision, clause: string, hasTarget: boolean): Revision {
  if (state === 'uncertain') return state;
  if (contains(clause, ['别改', '不要改', '不改了', '改回', '撤回'])) return 'uncertain';
  const correction = correctsRequest(clause) || redirects(clause);
  if (state === 'replaced') return correction ? 'uncertain' : state;
  if (correction) return hasTarget ? 'replaced' : 'withdrawn';
  if (!hasTarget) {
    if (state === 'initial' && contains(clause, ['等下', '等等', '等一下', '稍等'])) return 'paused';
    return state;
  }
  const explicit = contains(clause, ['实际', '其实', '现在', '真正', '问的是', '查的是']);
  const request = contains(clause, [...actions, '要', '想知道']);
  if (state === 'withdrawn' || (explicit && request && (state === 'paused' || clause.includes('不过')))) {
    return 'replaced';
  }
  return 'initial';
}
// Bind ordinal references to a coordinated list in mention order. Each
// reference must identify a distinct side; a comparison still needs both.
function selectFromList(text: string, matches: RegExpMatchArray[]): string | undefined {
  const [left, right] = matches;
  const end = right.index! + right[0].length;
  const joiner = text.slice(left.index! + left[0].length, right.index!).replace(/[,;\s]/g, '');
  const order = listOrder(text.slice(0, left.index), joiner, text.slice(end).trimStart());
  if (!order) return;
  // The first ordinal may immediately follow the list or start a later clause.
  const tail = text.slice(end);
  const boundary = tail.search(separators);
  // Position assignments attached to the second ID belong to the list.
  const refStart = order.left !== undefined && boundary >= 0 ? boundary : tail.search(ordinal);
  if (refStart < 0) return;
  // "A 和 B 的第一个版本" counts versions, not the listed subjects.
  if ((boundary < 0 || refStart < boundary) && !['中', '里', '里面'].includes(tail.slice(0, refStart).trim())) return;
  const offset = end + (boundary < 0 ? refStart : Math.min(refStart, boundary));
  // "分别是 A 和 B" introduces a list; "A 和 B 分别多久" asks for both.
  const list = text.slice(0, left.index).replace(/分别是\s*$/u, '') +
    (joiner === '对比' ? text.slice(end, offset) : text.slice(left.index, offset));
  if (/[.-]/.test(list) || contains(list, [...dependencies, ...negatives, ...omissions])) return;
  const parts = text.slice(offset).split(separators).map(s => s.trim())
    .filter(part => part && !['按这个顺序', '按顺序', '按上述顺序', '我改一下主意'].includes(part) &&
      !(part.endsWith('放一起') && !contains(part, [...negatives, ...valueQuestions])));
  if (!parts.length || parts.length > 3) return;

  const roles = new Map<number, ReturnType<typeof role>>();
  for (const [i, part] of parts.entries()) {
    const refs = [...part.matchAll(ordinal)];
    if (i === parts.length - 1 && refs.length === 0 && roles.size === 1) {
      // A value question can complete the preceding, explicitly bound topic.
      const [side, intent] = [...roles][0];
      if ((intent === 'focus' || intent === 'subject') && contains(part, valueQuestions) &&
          !contains(part, [...dependencies, ...negatives, '另', '也', '都', '哪个', '那个'])) return matches[side][0];
    }
    if (refs.length !== 1) return;
    const [ref] = refs;
    const spatial = ref[0] === '左边' || ref[0] === '右边';
    const origin = spatial ? order.left : order.first;
    if (origin === undefined) return;
    const second = ['后', '最后', '第二', '右'].some(prefix => ref[0].startsWith(prefix));
    const side = second ? 1 - origin : origin;
    const before = part.slice(0, ref.index).trim().replace(/^它们里面/u, '');
    const after = part.slice(ref.index! + ref[0].length).trim();
    if (roles.has(side) || contains(before + after, [...dependencies, '它', '也', '都', '为什么', '另一个', '哪个', '哪一个'])) return;
    const replace = roles.size === 1 && redirects(before);
    if (replace) roles.clear();
    const intent = after === '不用' ? 'excluded' : role(before, after);
    if (intent === 'ambiguous' || (intent === 'excluded' && text.includes(part + '?'))) return;
    if (parts.length === 1 && intent === 'subject' &&
        !contains(before + after, [...negatives, '先', '再']) &&
        (contains(after, valueQuestions) || after.endsWith('呢') || contains(before, actions) ||
         before.endsWith('我要') || (after.endsWith('吗') && contains(after, actions)))) return matches[side][0];
    roles.set(side, replace && intent === 'subject' ? 'focus' : intent);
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
  const revised = clauses.map((clause, i) => {
    if (!i || !clause.endsWith('吧') || !clause.includes(operands[1][0])) return clause;
    const c = clause.replace(/^[嗯哎呃\s]+/u, '');
    if (!c.startsWith('还是')) return clause;
    const rest = c.slice(2);
    if (rest.startsWith('换成')) return rest;
    return actions.some(verb => rest.startsWith(verb)) ? '改' + rest : clause;
  });
  // "原先要问 A" describes an earlier request. Preserve "原先" elsewhere
  // because it may refer to historical facts needed alongside the new ones.
  const context = revised.map((c, i) => i === 0 && contains(c, ['要问', '想问', '想查', '找'])
    ? c.replace('原先', '').replace('原来', '') : c);
  if (clauses.length < 2 || contains(context.join(','), dependencies) || requestsNumericPair(text, ids)) return ids;

  const mentions: { id: string; role: ReturnType<typeof role> }[] = [];
  let needsFocus = false;
  let revision: Revision = 'initial';
  for (const clause of revised) {
    const matches = [...clause.matchAll(/[a-z0-9_]+/g)].filter(m => ids.includes(m[0]));
    if (!matches.length) {
      if (mentions.length) {
        revision = advanceRevision(revision, clause, false);
        if (revision === 'uncertain') return ids;
      }
      // Bind an adjacent continuation only to an unambiguous antecedent.
      // After two mentions a trailing question needs explicit focus.
      const last = mentions.at(-1);
      if (mentions.length === 1 && last?.role === 'resolved' && clause === '那个') continue;
      if (mentions.length === 1 && last?.role === 'subject' && omissions.includes(clause.replace(/^先/u, ''))) {
        last.role = 'excluded';
        continue;
      }
      const pronoun = ['它', '这个'].find(word => clause.endsWith(word));
      if (mentions.length === 1 && last?.role === 'subject' && pronoun &&
          role(clause.slice(0, -pronoun.length), '') === 'excluded') {
        last.role = 'excluded';
        continue;
      }
      if (mentions.length === 2 && !clause.startsWith('它') &&
          clause.match(/它|这个/gu)?.length === 1 &&
          !contains(clause, [...negatives, ...omissions, '那个', '另', '都', '也'])) {
        needsFocus = true;
        continue;
      }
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
    if (mentions.length === 1) {
      if (mentions[0].role === 'resolved' && contains(before, ['其实', '想知道', '要问'])) revision = 'withdrawn';
      revision = advanceRevision(revision, before, true);
    }
    // A question about switching, or a rejected replacement, does not
    // reinstate the original subject or establish a new one.
    if (revision === 'uncertain') return ids;
    if (revision === 'replaced') {
      if (intent === 'excluded' || intent === 'resolved' || after.endsWith('吗') ||
          contains(after, ['原因', '理由', '之后', '以后'])) return ids;
      // A correction followed by a statement is not itself a new question.
      const request = redirects(before) || contains(before, [...actions, '要', '是', '想知道']) ||
        contains(after, valueQuestions) || after.endsWith('呢') || ['', '的', '吧'].includes(after);
      if (!request) return ids;
    }
    mentions.push({ id: match[0], role: intent });
  }
  if (mentions.length !== 2 || mentions[0].id === mentions[1].id ||
      mentions.some(m => m.role === 'ambiguous')) return ids;

  if (revision === 'withdrawn') return ids;
  if (revision === 'replaced') return [mentions[1].id];
  const focus = mentions.find(m => m.role === 'focus');
  if (focus && mentions.some(m => m.role === 'resolved')) return [focus.id];
  if (needsFocus && !focus) return ids;
  if (mentions.filter(m => m.role === 'excluded').length !== 1) return ids;
  const subject = focus ?? mentions.find(m => m.role === 'subject');
  return subject ? [subject.id] : ids;
}
