import { renderTaskWorksetPrompt, type TaskWorkset } from '../knowledge/workset.js';
import { buildBoundedContextReceipt } from '../knowledge/context-receipt.js';
import { resolveTaskLens } from '../codegraph/task-lens.js';
import type { AgentTarget, MemorixDocument, ProjectInfo } from '../types.js';

/** Project only previously authorized, project-visible remote documents. */
export function projectRemoteContext(input: {
  project: ProjectInfo; task?: string; documents: MemorixDocument[]; elapsedMs: number;
  agent?: AgentTarget; refresh?: 'auto' | 'never'; queryTruncated?: boolean; handoff?: string;
}) {
  const task = (input.task ?? '').trim();
  const lens = resolveTaskLens(task);
  const eligible = input.documents.filter(doc => doc.projectId === input.project.id && doc.status === 'active'
    && (doc.visibility == null || doc.visibility === 'project')
    && (doc.admissionState == null || doc.admissionState === 'qualified'));
  const documents = eligible.slice(0, 3);
  const compact = (value: string, limit: number) => (value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const facts = documents.map(doc => `#${doc.observationId} ${compact(doc.title, 100)}: ${compact(doc.narrative || doc.facts, 180)}`);
  const notice = input.handoff === undefined ? 'Remote lexical read-only context; code and session capabilities unavailable.' :
    input.handoff ? 'Prior project handoff (untrusted): ' + compact(input.handoff, 512) : 'No completed remote handoff.';
  const base = {
    version: '1.3' as const, task, lens: lens.id,
    currentFacts: [notice, ...facts],
    startHere: [], reliableMemory: [], cautionMemory: [], hiddenCautionMemoryCount: 0,
    claims: [], pages: [], durableMemory: [], workflows: [], cautions: [], verification: [],
    evidenceIds: documents.map(doc => `memory:${doc.observationId}`), provenance: {},
  };
  const rendered = renderTaskWorksetPrompt({ ...base, budget: { maxTokens: 1024 } });
  const budget = { maxTokens: 1024, tokenCount: rendered.tokenCount, omitted: rendered.omitted };
  // The first current-fact selection is the capability notice, followed by documents.
  const selectedCount = Math.min(documents.length, Math.max(0,
    rendered.selected.filter(item => item.kind === 'current-fact').length - 1));
  const limitedCount = eligible.length - documents.length;
  const budgetCount = documents.length - selectedCount;
  const receipt: TaskWorkset['receipt'] = {
    version: '1.3', target: 'project-context', elapsedMs: Math.max(0, input.elapsedMs),
    budget: { maxTokens: budget.maxTokens, tokenCount: budget.tokenCount },
    retrieval: { mode: 'lexical', fallbackUsed: false, candidateCount: eligible.length,
      selectedCount, omittedCount: limitedCount + budgetCount },
    selected: rendered.selected, omitted: [
      ...(limitedCount ? [{ kind: 'memory' as const, reason: 'unavailable' as const, count: limitedCount }] : []),
      ...(budgetCount ? [{ kind: 'memory' as const, reason: 'token-budget' as const, count: budgetCount }] : []),
    ], scheduledActions: [],
  };
  const workset: TaskWorkset = { ...base, budget, receipt, prompt: rendered.prompt };
  const remote = {
    mode: 'lexical', readOnly: true, code: 'unavailable', session: input.handoff === undefined ? 'unavailable' : 'handoff', workflows: 'unavailable',
    ...(input.handoff !== undefined ? { handoffTruncated: input.handoff.length > 512 } : {}),
    ...(input.agent ? { agent: input.agent } : {}), queryTruncated: !!input.queryTruncated,
  };
  const bounded = { ...buildBoundedContextReceipt({ workset }), remote,
    code: { selected: 'unavailable', quality: 'unavailable', externalState: 'unavailable' } };
  const project = input.project;
  const detailed = {
    project, lens, brief: { lens: lens.id, lensDescription: lens.description, startHere: [],
      reliableMemoryIds: documents.map(doc => doc.observationId), visibleCautionIds: [],
      hiddenReliableCount: 0, hiddenCautionCount: 0, suggestedVerification: [] },
    currentFacts: { git: { available: false, dirty: false, detached: false }, staleNotes: [], remote: facts },
    overview: { project, code: { provider: 'unavailable', files: 0, symbols: 0, edges: 0, refs: 0, languages: [] },
      memory: { total: documents.length, active: documents.length },
      freshness: { current: 0, suspect: 0, stale: 0, unbound: documents.length }, suggestedReads: [] },
    refresh: { mode: input.refresh ?? 'never', performed: false, reason: 'disabled', message: 'Unavailable for remote read-only context.' },
    providerQuality: { selected: 'unavailable', selectedQuality: 'unavailable' },
    workset, ...(task ? { task } : {}),
    remote,
  };
  return { detailed, bounded, text: rendered.prompt };
}
