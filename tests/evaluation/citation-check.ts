import { randomUUID } from 'node:crypto';
import type { WorksetEvaluationResult } from '../../src/evaluation/workset-evaluation.js';
import { evaluateMemoryImpact, type AnswerJudge, type ImpactCase } from './memory-impact.js';

interface Citation {
  sourceId: string;
  quote: string;
}

export interface CitationFixture {
  fixtureId: string;
  sources: readonly { id: string; text: string }[];
  visibleIds: readonly string[];
  // One group per required fact. Any one authorized excerpt in that group suffices.
  required: readonly (readonly Citation[])[];
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isCitation(value: unknown): value is Citation {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && 'sourceId' in value && nonempty(value.sourceId) && 'quote' in value && nonempty(value.quote);
}

const key = ({ sourceId, quote }: Citation) => JSON.stringify([sourceId, quote]);

// Fixture mistakes are setup errors. Malformed model output is an ungraded trial.
function prepareFixture(fixture: CitationFixture) {
  const sources = new Map<string, string>();
  for (const { id, text } of fixture.sources) {
    if (!nonempty(id) || !nonempty(text) || sources.has(id)) throw new Error('Invalid or duplicate source');
    sources.set(id, text);
  }
  const visible = new Set(fixture.visibleIds);
  if (!nonempty(fixture.fixtureId) || !fixture.required.length
    || visible.size !== fixture.visibleIds.length || fixture.visibleIds.some(id => !sources.has(id))) {
    throw new Error('Invalid citation fixture');
  }
  const groups = new Map<string, number>();
  let missing = false;
  for (const [index, alternatives] of fixture.required.entries()) {
    if (!alternatives.length) throw new Error('Empty citation group');
    for (const citation of alternatives) {
      if (!isCitation(citation) || !sources.get(citation.sourceId)?.includes(citation.quote)
        || groups.has(key(citation))) {
        throw new Error('Invalid or duplicate required citation');
      }
      groups.set(key(citation), index);
    }
    if (!alternatives.some(c => visible.has(c.sourceId))) missing = true;
  }

  return { sources, visible, groups, missing };
}

function inspectCitations(fixture: CitationFixture, selection: unknown) {
  const { sources, visible, groups, missing } = prepareFixture(fixture);
  if (selection === 'insufficient') {
    return missing
      ? { status: 'insufficient', answer: 'Insufficient evidence.' } as const
      : { status: 'false-insufficiency' } as const;
  }
  if (!Array.isArray(selection) || !selection.length || !Array.from(selection).every(isCitation)) {
    return { status: 'invalid' } as const;
  }
  const covered = new Set<number>();
  const quotes: string[] = [];
  for (const citation of selection) {
    if (!visible.has(citation.sourceId)) return { status: 'out-of-scope' } as const;
    if (!sources.get(citation.sourceId)?.includes(citation.quote)) return { status: 'quote-mismatch' } as const;
    const group = groups.get(key(citation));
    if (group === undefined) return { status: 'unexpected-quote' } as const;
    if (covered.has(group)) return { status: 'invalid' } as const;
    covered.add(group);
    quotes.push(citation.quote);
  }
  if (covered.size !== fixture.required.length) return { status: 'incomplete' } as const;
  return { status: 'supported', answer: quotes.join('\n') } as const;
}

export function checkCitations(fixture: CitationFixture, selection: unknown) {
  return inspectCitations(fixture, selection).status;
}

type ExtractiveCase = Omit<ImpactCase, 'answers'> & {
  answers: { withoutMemory: string; withMemory: unknown };
};

export function evaluateCitedMemoryImpact(
  task: ExtractiveCase,
  deterministic: WorksetEvaluationResult,
  judge: AnswerJudge,
  fixture: CitationFixture,
  reverse = false,
) {
  if (fixture.fixtureId !== task.id || deterministic.fixtureId !== task.id) {
    throw new Error('Citation fixture mismatch');
  }
  const check = inspectCitations(fixture, task.answers.withMemory);
  const citationCheck = check.status;
  if (check.answer === undefined) return { deterministic, citationCheck, impact: null };

  // No independent prose can contradict the checked excerpts. Keep IDs and the key out of the judge input.
  const answers = { withoutMemory: task.answers.withoutMemory, withMemory: check.answer };
  const result = evaluateMemoryImpact({ ...task, answers }, deterministic, judge, reverse);
  return { ...result, citationCheck };
}

interface CitationTrial {
  task: Omit<ImpactCase, 'answers'> & { withoutMemory: string };
  deterministic: WorksetEvaluationResult;
  fixture: CitationFixture;
}

interface SelectionInput {
  question: string;
  sources: readonly { id: string; text: string }[];
}

// Resolve only handles issued for this question, even on a repeated run of the same fixture.
function decodeSelection(value: unknown, handles: Map<string, string>) {
  if (value == null) return { error: 'missing-selection' } as const;
  if (value === 'insufficient') return { selection: value } as const;
  if (!Array.isArray(value) || !value.length) return { error: 'invalid' } as const;
  const selection: Citation[] = [];
  for (const item of value) {
    if (!isCitation(item) || Object.keys(item).length !== 2
      || !Object.hasOwn(item, 'sourceId') || !Object.hasOwn(item, 'quote')) {
      return { error: 'invalid' } as const;
    }
    const sourceId = handles.get(item.sourceId);
    if (sourceId === undefined) return { error: 'out-of-scope' } as const;
    selection.push({ sourceId, quote: item.quote });
  }
  return { selection };
}

export async function evaluateIsolatedCitations(
  trials: readonly CitationTrial[],
  select: (input: SelectionInput) => unknown,
  judge: AnswerJudge,
) {
  // Reject fixture mistakes before running even the first selector.
  const seen = new Set<string>();
  const prepared = trials.map(({ task, deterministic, fixture }) => {
    if (task.id !== fixture.fixtureId || task.id !== deterministic.fixtureId) {
      throw new Error('Citation fixture mismatch');
    }
    if (seen.has(task.id)) throw new Error('Duplicate citation trial');
    seen.add(task.id);
    const { sources } = prepareFixture(fixture);
    const handles = new Map<string, string>();
    const visible = fixture.visibleIds.map(sourceId => {
      const id = randomUUID();
      handles.set(id, sourceId);
      return { id, text: sources.get(sourceId)! };
    });
    return { task, deterministic, fixture, handles, visible };
  });

  const results = [];
  for (const { task, deterministic, fixture, handles, visible } of prepared) {
    let value: unknown;
    try {
      value = await select({ question: task.question, sources: visible });
    } catch {
      results.push({ deterministic, citationCheck: 'selection-failed' as const, impact: null });
      continue;
    }
    const decoded = decodeSelection(value, handles);
    if (decoded.error) {
      results.push({ deterministic, citationCheck: decoded.error, impact: null });
      continue;
    }
    const answers = { withoutMemory: task.withoutMemory, withMemory: decoded.selection };
    results.push(evaluateCitedMemoryImpact({ ...task, answers }, deterministic, judge, fixture));
  }
  return results;
}
