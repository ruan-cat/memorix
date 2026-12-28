import { describe, expect, it } from 'vitest';
import { projectRemoteContext } from '../../src/cli/remote-context.js';
import type { MemorixDocument } from '../../src/types.js';

const project = { id: 'library/catalog', name: 'catalog', gitRemote: 'git@example.invalid:library/catalog.git', rootPath: '/private/path' };
const document: MemorixDocument = { id: '1', observationId: 1, entityName: 'catalog', type: 'decision',
  title: 'Birch', narrative: 'Project detail', facts: '', filesModified: '', concepts: '', tokens: 1,
  createdAt: '', projectId: project.id, accessCount: 0, lastAccessedAt: '', status: 'active', source: 'manual' };
const item = { id: 'fa5f0b1b-2ed3-4b66-82cf-032da958ea65', kind: 'semantic', scope: 'user',
  portability: 'portable', state: 'qualified', title: 'Personal preference', summary: 'Use a compact summary.',
  reason: 'Task match' } as const;
const diagnostics = { status: 'lexical', eligible: 1, lexical: 1, belowThreshold: 0, truncated: 0, selected: 1, suppressed: 0 } as const;

describe('remote personal context projection', () => {
  it('renders project, handoff and personal selection together with matching receipt references', () => {
    const result = projectRemoteContext({ project, task: 'review', documents: [document], elapsedMs: 1,
      handoff: 'Continue the project review', personal: { items: [item], diagnostics } });
    const ref = `durable:${item.id}`;
    expect(result.bounded.brief).toContain('Project detail');
    expect(result.bounded.brief).toContain('Continue the project review');
    expect(result.bounded.brief).toContain('Use a compact summary.');
    expect(result.bounded.brief).toContain(ref);
    expect(result.bounded.receipt.selected).toContainEqual(expect.objectContaining({ kind: 'durable-memory', id: ref }));
    expect(result.bounded.receipt.retrieval.durable).toEqual({ ...diagnostics, delivered: 1 });
    expect(result.bounded.remote.personal).toEqual({ enabled: true, mode: 'lexical', delivered: 1 });
    expect(result.detailed.workset.evidenceIds).toContain(ref);
    expect(result.detailed.project).toEqual(project);
    expect(result.bounded.brief).toBe(result.text);
    expect(JSON.stringify(result)).not.toContain('ownerId');
  });

  it('preserves the old shape when personal is absent and reports empty matches explicitly', () => {
    const base = { project, task: 'review', documents: [document], elapsedMs: 1 };
    const old = projectRemoteContext(base);
    expect(projectRemoteContext({ ...base, personal: undefined })).toEqual(old);
    expect(old.bounded.remote).not.toHaveProperty('personal');
    expect(old.bounded.receipt.retrieval).not.toHaveProperty('durable');
    const empty = projectRemoteContext({ ...base, personal: { items: [], diagnostics: {
      status: 'empty', eligible: 0, lexical: 0, belowThreshold: 0, truncated: 0, selected: 0, suppressed: 0,
    } } });
    expect(empty.bounded.remote.personal).toEqual({ enabled: true, mode: 'lexical', delivered: 0 });
    expect(empty.bounded.receipt.retrieval.durable).toMatchObject({ status: 'empty', selected: 0, delivered: 0 });
    expect(empty.bounded.brief).toContain('Project detail');
    expect(empty.bounded.receipt.selected.some(row => row.kind === 'durable-memory')).toBe(false);
  });

  it('distinguishes references from complete instructions and accounts for ranking limits', () => {
    const items = ['a', 'b', 'c'].map(prefix => ({ ...item, id: prefix + item.id.slice(1) }));
    const task = 'Please check the report. '.repeat(32) + 'Keep the current title unchanged.';
    const result = projectRemoteContext({ project, task, documents: [], elapsedMs: 1,
      personal: { items: [{ ...items[0], referenceOnly: true, title: 'Read ref',
        summary: 'Read ref for the complete preference and its conditions.' },
        { ...items[1], state: 'approved' }, items[2]],
        diagnostics: { ...diagnostics, eligible: 5, lexical: 4, selected: 3, truncated: 1, suppressed: 1 } } });
    expect(result.bounded.task).toBe(task);
    expect(result.bounded.brief).toContain('Read the full user task');
    expect(result.bounded.brief).not.toContain('Please check the report');
    expect(result.bounded.brief).toContain('Read ref');
    expect(result.bounded.remote.personal).toMatchObject({ delivered: 2, referenceOnly: 1 });
    expect(result.bounded.receipt.retrieval).toMatchObject({ candidateCount: 4, selectedCount: 3, omittedCount: 1,
      durable: { selected: 3, delivered: 2, referenceOnly: 1, truncated: 1 } });
    expect(result.bounded.receipt.omitted).toContainEqual({ kind: 'durable-memory', reason: 'unavailable', count: 1 });
    expect(result.detailed.workset.durableMemory[1].quality).toBe('verified');
  });

  it('does not expose omitted personal content or ids when the whole item exceeds budget', () => {
    const huge = { ...item, summary: 'oversized-private-detail '.repeat(5000) };
    const result = projectRemoteContext({ project, task: 'review', documents: [document], elapsedMs: 1,
      personal: { items: [huge], diagnostics } });
    const ref = `durable:${huge.id}`;
    expect(result.bounded.receipt.retrieval.durable).toMatchObject({ selected: 1, delivered: 0 });
    expect(result.bounded.receipt.omitted).toContainEqual({ kind: 'durable-memory', reason: 'token-budget', count: 1 });
    expect(result.bounded.remote.personal?.delivered).toBe(0);
    expect(JSON.stringify(result)).not.toContain(ref);
    expect(JSON.stringify(result)).not.toContain(huge.id);
    expect(JSON.stringify(result)).not.toContain('oversized-private-detail');
    expect(result.bounded.brief).toContain('Project detail');
  });
});
