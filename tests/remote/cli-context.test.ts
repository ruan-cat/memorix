import { describe, expect, it } from 'vitest';
import { projectRemoteContext } from '../../src/cli/remote-context.js';
import type { MemorixDocument } from '../../src/types.js';

const project = { id: 'library/catalog', name: 'catalog', gitRemote: 'git@example.invalid:library/catalog.git', rootPath: '/private/path' };
const document = (overrides: Partial<MemorixDocument> = {}): MemorixDocument => ({
  id: '1', observationId: 1, entityName: 'catalog', type: 'decision', title: 'Birch',
  narrative: 'A useful decision', facts: '', filesModified: '', concepts: '', tokens: 1,
  createdAt: '', projectId: project.id, accessCount: 0, lastAccessedAt: '', status: 'active',
  source: 'manual', ...overrides,
});

describe('remote context projection', () => {
  it('projects only active visible records from the bound project in all formats', () => {
    const result = projectRemoteContext({ project, task: 'review', elapsedMs: 12, documents: [
      document(), document({ observationId: 2, title: 'Foreign secret', projectId: 'other/project' }),
      document({ observationId: 3, title: 'Archived secret', status: 'archived' }),
      document({ observationId: 4, title: 'Private secret', visibility: 'private' }),
    ] });
    expect(Object.keys(result.detailed)).toEqual(expect.arrayContaining([
      'project', 'lens', 'brief', 'currentFacts', 'overview', 'refresh', 'providerQuality', 'workset',
    ]));
    expect(result.bounded).toMatchObject({ schemaVersion: '1', task: 'review',
      receipt: { target: 'project-context', retrieval: { mode: 'lexical' } },
      code: { selected: 'unavailable' } });
    expect(result.text).toContain('Birch');
    expect(result.text).toContain('A useful decision');
    expect(result.text).toContain('read-only');
    expect(result.bounded.brief).toBe(result.text);
    const output = JSON.stringify(result);
    expect(output).not.toContain('secret');
    expect(output).not.toContain('other/project');
    expect(result.detailed.project).toEqual(project);
    expect(result.text).not.toContain('/private/path');
    expect(result.bounded.brief).not.toContain('/private/path');
    expect(result.detailed.refresh).toMatchObject({ mode: 'never', performed: false });
  });

  it('renders all three selected documents and preserves the trimmed task', () => {
    const documents = [1, 2, 3].map(n => document({ observationId: n, title: `Title ${n}`, narrative: `Body ${n}` }));
    const result = projectRemoteContext({ project, task: '  review release  ', documents, elapsedMs: 5 });
    expect(result.bounded.task).toBe('review release');
    expect(result.bounded.receipt.retrieval).toMatchObject({ candidateCount: 3, selectedCount: 3, omittedCount: 0 });
    for (const n of [1, 2, 3]) {
      expect(result.text).toContain(`Title ${n}`);
      expect(result.text).toContain(`Body ${n}`);
      expect(result.bounded.brief).toContain(`Title ${n}`);
      expect(result.bounded.brief).toContain(`Body ${n}`);
    }
  });

  it('handles empty input and bounds document count and content length', () => {
    const empty = projectRemoteContext({ project, documents: [], elapsedMs: 0 });
    expect(empty.detailed.overview.memory.active).toBe(0);
    expect(empty.text).toContain('unavailable');
    expect(empty.text).toContain('read-only');
    expect(empty.bounded.task).toBe('');
    expect(empty.bounded.receipt.retrieval).toMatchObject({ candidateCount: 0, selectedCount: 0, omittedCount: 0 });
    expect(empty.detailed.refresh.performed).toBe(false);
    const documents = Array.from({ length: 20 }, (_, index) => document({
      observationId: index + 1, title: 'T'.repeat(1000), narrative: 'N'.repeat(1000),
    }));
    const result = projectRemoteContext({ project, documents, elapsedMs: 1 });
    expect(result.detailed.overview.memory.active).toBe(3);
    expect(result.bounded.receipt.retrieval).toMatchObject({ candidateCount: 20, selectedCount: 3, omittedCount: 17 });
    expect(result.text.length).toBeLessThan(2000);
    expect(JSON.stringify(result).length).toBeLessThan(15000);
  });
});
