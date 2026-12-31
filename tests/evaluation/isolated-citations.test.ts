import { describe, expect, it, vi } from 'vitest';
import { evaluateWorkset } from '../../src/evaluation/workset-evaluation.js';
import { evaluateCitedMemoryImpact, evaluateIsolatedCitations } from './citation-check.js';

const quote = 'It took six days.';
const citation = { sourceId: 'shared', quote };

function trial(id: string, visible = true) {
  const question = `How long did ${id} take?`;
  return {
    task: { id, question, evidence: ['private rubric'], withoutMemory: 'Unknown.' },
    fixture: {
      fixtureId: id,
      sources: [{ id: 'shared', text: quote }, { id: 'other', text: 'Not visible.' }],
      visibleIds: visible ? ['shared'] : [],
      required: [[citation]],
    },
    deterministic: evaluateWorkset({
      id, title: id, task: question, expectation: { maxTokens: 50 },
    }, { variant: 'candidate-workset', prompt: id, evidenceIds: [], startHere: [], cautions: [] }),
  };
}

describe('isolated citation selection', () => {
  it('rejects a stale response at the same position in another run', async () => {
    const judge = vi.fn(() => 'correct');
    let previous: unknown;
    await evaluateIsolatedCitations([trial('first')], ({ sources }) => {
      previous = [{ sourceId: sources[0].id, quote }];
      return previous;
    }, judge);
    judge.mockClear();
    const [result] = await evaluateIsolatedCitations([trial('second')], () => previous, judge);
    expect(result).toMatchObject({ citationCheck: 'out-of-scope', impact: null });
    expect(judge).not.toHaveBeenCalled();
  });

  it('keeps a partial answer ungraded and checks alternatives before accepting insufficiency', async () => {
    const a = trial('a');
    const b = trial('b');
    const c = trial('c');
    for (const item of [a, b, c]) {
      item.fixture.required.push([{ sourceId: 'other', quote: 'Not visible.' }]);
    }
    c.fixture.sources[0].text += ' Second fact.';
    c.fixture.required[1].push({ sourceId: 'shared', quote: 'Second fact.' });
    const judge = vi.fn(() => 'correct');
    const results = await evaluateIsolatedCitations([a, b, c], ({ question, sources }) =>
      question === a.task.question ? [{ sourceId: sources[0].id, quote }] : 'insufficient', judge);
    expect(results.map(r => r.citationCheck)).toEqual(['incomplete', 'insufficient', 'false-insufficiency']);
    expect(judge).toHaveBeenCalledTimes(2);
  });

  it('rejects a sibling response even when both questions use identical source IDs and quotes', async () => {
    const a = trial('packing');
    const b = trial('shipping');
    const judge = vi.fn((_q: string, _facts: readonly string[], text: string) =>
      text === quote ? 'correct' : 'wrong');
    // The single-case API cannot tell which call produced an unscoped selection.
    const baseline = evaluateCitedMemoryImpact({
      ...b.task, answers: { withoutMemory: b.task.withoutMemory, withMemory: [citation] },
    }, b.deterministic, judge, b.fixture);
    expect(baseline.impact).toBe('helped');
    judge.mockClear();

    const handles: string[] = [];
    const results = await evaluateIsolatedCitations([a, b], async input => {
      const id = input.sources[0].id;
      expect(input).toEqual({
        question: [a, b][handles.length].task.question, sources: [{ id, text: quote }],
      });
      expect(id).not.toBe('shared');
      handles.push(id);
      return [{ sourceId: handles[0], quote }];
    }, judge);
    expect(new Set(handles).size).toBe(2);
    expect(results[0]).toMatchObject({ citationCheck: 'supported', impact: 'helped' });
    expect(results[1]).toEqual({ deterministic: b.deterministic, citationCheck: 'out-of-scope', impact: null });
    expect(judge).toHaveBeenCalledTimes(2);
    expect(judge).toHaveBeenLastCalledWith(a.task.question, a.task.evidence, quote);
  });

  it('only grades an explicit shortage with a missing required group', async () => {
    const judge = vi.fn(() => 'abstain');
    const cases = [trial('hidden', false), trial('visible')];
    const [missing, complete] = await evaluateIsolatedCitations(cases, input => {
      if (input.question === cases[0].task.question) expect(input.sources).toEqual([]);
      return 'insufficient';
    }, judge);
    expect(missing).toMatchObject({
      citationCheck: 'insufficient', abstentions: ['withoutMemory', 'withMemory'], impact: null,
    });
    expect(complete).toMatchObject({ citationCheck: 'false-insufficiency', impact: null });
    expect(judge).toHaveBeenCalledTimes(2);
  });

  it.each([
    [[], 'invalid'], [[-1], 'invalid'], [['insufficient', 'insufficient'], 'invalid'],
    [{ status: 'insufficient' }, 'invalid'], [null, 'missing-selection'], [undefined, 'missing-selection'],
  ] as const)('does not grade %j', async (value, status) => {
    const judge = vi.fn();
    const [result] = await evaluateIsolatedCitations([trial('x', false)], () => value, judge);
    expect(result).toMatchObject({ citationCheck: status, impact: null });
    expect(judge).not.toHaveBeenCalled();
  });

  it('rejects mixed states and keeps selector failures local to one question', async () => {
    const judge = vi.fn(() => 'correct');
    const cases = ['mixed', 'extra', 'error', 'valid'].map(id => trial(id));
    const results = await evaluateIsolatedCitations(cases, async ({ question, sources }) => {
      const selected = { sourceId: sources[0].id, quote };
      if (question === cases[0].task.question) return [selected, 'insufficient'];
      if (question === cases[1].task.question) return [{ ...selected, status: 'insufficient' }];
      if (question === cases[2].task.question) throw new Error('selector unavailable');
      return [selected];
    }, judge);
    expect(results.map(r => r.citationCheck)).toEqual(['invalid', 'invalid', 'selection-failed', 'supported']);
    expect(judge).toHaveBeenCalledTimes(2);
  });

  it('validates the whole run before exposing any question', async () => {
    const a = trial('first');
    const b = trial('last');
    const select = vi.fn();
    const judge = vi.fn();
    await expect(evaluateIsolatedCitations([a, a], select, judge)).rejects.toThrow(/duplicate/i);
    await expect(evaluateIsolatedCitations([a, { ...b, deterministic: a.deterministic }], select, judge))
      .rejects.toThrow(/mismatch/i);
    b.fixture.visibleIds.push('unknown');
    await expect(evaluateIsolatedCitations([a, b], select, judge)).rejects.toThrow(/fixture/i);
    expect(select).not.toHaveBeenCalled();
    expect(judge).not.toHaveBeenCalled();
  });
});
