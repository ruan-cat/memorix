import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Observation } from '../../src/types.js';

const mocked = vi.hoisted(() => ({
  enabled: false,
  vectorHits: [] as Array<{ observationId: number; projectId: string; distance: number }>,
  vectorSearch: vi.fn(),
  provider: { name: 'exact-fixture', dimensions: 2, embed: async () => [1, 0] },
}));

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => mocked.enabled ? mocked.provider : null,
  isEmbeddingExplicitlyDisabled: () => !mocked.enabled,
  resetProvider: () => {},
}));
vi.mock('../../src/search/semantic-index.js', () => ({
  semanticVectorKey: (project: string, id: number) => project + ':' + id,
  createSemanticIndexProfile: () => ({ key: 'fixture:2', provider: 'fixture', dimensions: 2 }),
  searchSemanticVectors: (...args: unknown[]) => mocked.vectorSearch(...args),
  upsertSemanticVectors: async () => {},
}));

import { compactSearch } from '../../src/compact/engine.js';
import { evaluateWorkset } from '../../src/evaluation/workset-evaluation.js';
import { evaluateMemoryImpact } from '../evaluation/memory-impact.js';
import { MemoryFeedbackStore } from '../../src/memory/feedback.js';
import { initObservations, resetObservationRuntime } from '../../src/memory/observations.js';
import { getObservationStore, initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { resetDb } from '../../src/store/orama-store.js';

const projectId = 'example/project';
const title = '完整标题：构建和发布的隔离规则';
const reader = { projectId, agentId: 'reader' };

function row(id: number, overrides: Partial<Observation> = {}): Observation {
  return {
    id, projectId, entityName: 'fixture', type: 'decision', title,
    narrative: 'A synthetic test record.', facts: [], filesModified: [], concepts: [],
    tokens: 10, createdAt: '2020-01-01T00:00:00.000Z', status: 'active', source: 'agent',
    ...overrides,
  };
}

describe('explicit exact observation title', () => {
  let dataDir = '';

  beforeEach(async () => {
    mocked.enabled = false;
    mocked.vectorHits = [];
    mocked.vectorSearch.mockReset().mockImplementation(async () => mocked.vectorHits);
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', '1');
    vi.stubEnv('MEMORIX_RETRIEVAL_CJK', 'hybrid');
    vi.stubEnv('MEMORIX_RETRIEVAL_ASCII', 'hybrid');
    dataDir = await mkdtemp(path.join(tmpdir(), 'exact-title-'));
    await initObservationStore(dataDir);
  });

  afterEach(async () => {
    await resetDb();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    vi.unstubAllEnvs();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function prepare(records: Observation[]) {
    const store = getObservationStore();
    for (const record of records) await store.insert(record);
    await initObservations(dataDir);
    await resetDb();
    return store;
  }

  it.each(['fast', 'balanced'] as const)(
    'keeps a readable exact title when %s candidates miss the lexical and vector windows',
    async (quality) => {
      mocked.enabled = quality === 'balanced';
      const target = row(1);
      const distractions = Array.from({ length: 45 }, (_, i) => row(i + 2, {
        title: `相近主题 ${i}`, narrative: title, createdAt: '2026-01-01T00:00:00.000Z',
      }));
      const store = await prepare([target, ...distractions]);
      vi.spyOn(store, 'searchLexical').mockImplementation(async (options) =>
        distractions.slice(0, options.limit).map(observation => ({ observation, score: 10 })));
      mocked.vectorHits = distractions.map(observation => ({ observationId: observation.id, projectId, distance: 0.01 }));

      const found = await compactSearch({ query: title, projectId, reader, limit: 10, quality, trackAccess: false }, 'cli');
      expect(found.entries[0]?.id).toBe(target.id);
      expect(found.entries[0]?.matchedFields).toContain('title');
      if (quality === 'balanced') expect(mocked.vectorSearch).toHaveBeenCalled();
    },
  );

  it('seeks by title instead of scanning every active row on a miss', () => {
    const plan = getDatabase(dataDir).prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM observations WHERE title = ? AND projectId IN (?) AND status = ? ORDER BY id DESC LIMIT ? OFFSET ?',
    ).all('absent title', projectId, 'active', 40, 0);
    expect(plan.some((step: { detail: string }) =>
      step.detail.includes('idx_observations_exact_title') && step.detail.includes('title=?'))).toBe(true);
  });

  it('prioritizes an exact lexical hit over newer dual-lane matches without changing partial queries', async () => {
    mocked.enabled = true;
    const target = row(1);
    const distractions = Array.from({ length: 12 }, (_, i) => row(i + 2, {
      title: `其他构建规则 ${i}`, narrative: title, createdAt: '2026-01-01T00:00:00.000Z',
    }));
    const store = await prepare([target, ...distractions]);
    vi.spyOn(store, 'searchLexical').mockImplementation(async () =>
      [target, ...distractions].map(observation => ({ observation, score: 10 })));
    mocked.vectorHits = distractions.map(observation => ({ observationId: observation.id, projectId, distance: 0.01 }));

    const exact = await compactSearch({ query: title, projectId, reader, limit: 10, quality: 'balanced', trackAccess: false }, 'cli');
    expect(exact.entries[0]?.id).toBe(target.id);
    expect(mocked.vectorSearch).toHaveBeenCalled();
    const partialOptions = { query: '构建规则', projectId, reader, limit: 10, quality: 'balanced' as const, trackAccess: false };
    const partial = await compactSearch(partialOptions, 'cli');
    vi.spyOn(store, 'findExactTitle').mockResolvedValue([]);
    const baseline = await compactSearch(partialOptions, 'cli');
    expect(partial.entries.map(entry => entry.id)).toEqual(baseline.entries.map(entry => entry.id));
  });

  it('keeps a visible literal title ahead of supplementary lexical scores in a vector search', async () => {
    vi.stubEnv('MEMORIX_RETRIEVAL_CJK', 'vector');
    mocked.enabled = true;
    const target = row(1);
    const neighbor = row(2, { title: '构建和发布的版本规则' });
    const store = await prepare([target, neighbor]);
    vi.spyOn(store, 'searchLexical').mockResolvedValue([{ observation: neighbor, score: 100 }]);
    mocked.vectorHits = [{ observationId: target.id, projectId, distance: 0.01 }];
    const result = await compactSearch({ query: title, projectId, reader, limit: 10, quality: 'balanced', trackAccess: false }, 'cli');
    expect(result.receipt.mode).toBe('vector');
    expect(result.entries.some(e => e.id === neighbor.id)).toBe(true);
    expect(result.entries[0]?.id).toBe(target.id);
  });

  it('recovers both named records beyond the candidate window without exposing a private title', async () => {
    const first = row(1, { title: 'site22缓存清理方案' });
    const second = row(2, { title: 'site22令牌刷新方案' });
    const secret = row(3, { title: 'site22密钥轮换方案', visibility: 'personal', createdByAgentId: 'other' });
    const store = await prepare([first, second, secret]);
    vi.spyOn(store, 'searchLexical').mockResolvedValue([{ observation: first, score: 1 }]);
    const ask = (subject: string) => compactSearch({
      query: '比较' + first.title + '与' + subject, projectId, reader, limit: 2, quality: 'balanced', trackAccess: false,
    }, 'cli');
    expect((await ask(second.title)).entries.map(item => item.id).sort()).toEqual([1, 2]);
    expect((await ask(secret.title)).entries.map(item => item.id)).not.toContain(3);
  });

  it('compares two different identifiers in Chinese without admitting neighboring IDs', async () => {
    const first = row(1, { title: 'site22缓存策略' });
    const second = row(2, { title: 'site23缓存策略' });
    const near = row(3, { title: 'site21缓存策略' });
    const store = await prepare([first, second, near]);
    vi.spyOn(store, 'searchLexical').mockResolvedValue([{ observation: near, score: 1 }]);
    const result = await compactSearch({
      query: '比较site22缓存策略与site23缓存策略', projectId, reader, limit: 3, quality: 'balanced', trackAccess: false,
    }, 'cli');
    expect(result.entries.map(item => item.id).sort()).toEqual([1, 2]);
  });

  it('checks retrieved comparison evidence before accepting an offline judge verdict', async () => {
    const records = [
      row(1, { title: 'zone31 缓存', narrative: 'zone31 缓存为 8 分钟。' }),
      row(2, { title: 'zone42 缓存', narrative: 'zone42 缓存为 3 分钟。' }),
    ];
    await prepare(records);
    const question = 'zone31 和 zone42 缓存分别有多久？';
    const id = 'cache-duration';
    const facts = records.map(r => r.narrative);
    const fixture = { id, title: id, task: question, expectation: {
      requiredEvidenceIds: records.map(r => String(r.id)), maxTokens: 128,
    } };
    const search = async (limit: number) => {
      const { entries } = await compactSearch({
        query: question, projectId, reader, quality: 'fast', limit, trackAccess: false,
      }, 'cli');
      const selected = records.filter(r => entries.some(e => e.id === r.id && e.matchedFields?.includes('title')));
      const prompt = selected.map(r => r.narrative).join(' ');
      const gate = evaluateWorkset(fixture, { variant: 'candidate-workset', prompt,
        evidenceIds: selected.map(r => String(r.id)), startHere: [], cautions: [] });
      const task = { id, question, evidence: facts, answers: {
        withoutMemory: '没有证据。', withMemory: prompt || '没有证据。',
      } };
      // A fixed rubric tests the wiring without contacting a model.
      const judge = (_q: string, _facts: readonly string[], answer: string) =>
        answer === facts.join(' ') ? 'correct' : 'incomplete';
      const verdict = evaluateMemoryImpact(task, gate, judge);
      expect(evaluateMemoryImpact(task, gate, judge, true)).toEqual(verdict);
      return verdict;
    };
    expect((await search(2)).impact).toBe('helped');
    expect((await search(1)).impact).toBeNull();
  });

  it.each(['fast', 'balanced'] as const)('recovers a complete scoped pair only (%s)', async quality => {
    const store = await prepare([
      row(1, { title: 'task38 重试间隔' }),
      row(2, { title: 'task49 重试间隔' }),
      row(3, { title: 'task490 重试间隔' }),
      row(4, { title: 'task50 重试间隔', visibility: 'personal', createdByAgentId: 'other' }),
      row(5, { title: 'task51 重试间隔', status: 'archived' }),
      row(6, { title: 'task52 重试间隔', validUntil: '2021-01-01T00:00:00Z' }),
      row(7, { title: 'task53 重试间隔', type: 'probe' }),
      row(8, { title: 'task54 重试间隔', projectId: 'other/project' }),
    ]);
    const lookup = async (query: string, extra = {}) => (await compactSearch({
      query, projectId, reader, quality, limit: 2, trackAccess: false, ...extra,
    }, 'cli')).entries;
    const query = 'task38和task49的重试间隔分别是多少？';
    const hits = await lookup(query);
    expect(hits.map(h => h.id).sort()).toEqual([1, 2]);
    expect(hits.every(h => h.matchedFields?.includes('title'))).toBe(true);
    expect(await lookup(query, { limit: 1 })).toEqual([]);
    expect(await lookup(query, { maxTokens: 10 })).toEqual([]);
    expect(await lookup('不要比较 task38 和 task49 的重试间隔')).toEqual([]);
    expect(await lookup('别对比 task38 和 task49')).toEqual([]);
    expect(await lookup('不用分别查 task38 和 task49')).toEqual([]);
    expect(await lookup('只比较 task38 和 task49 的重试间隔')).toHaveLength(2);
    expect(await lookup('task38 和 task49 都报一下重试间隔')).toHaveLength(2);
    expect(await lookup('task38 的重试间隔是多少，task49 呢？')).toHaveLength(2);
    expect(await lookup('task38 和 task49 都不用查')).toEqual([]);
    expect(await lookup('task38 隔多久，task49 又是多少？')).toHaveLength(2);
    expect(await lookup('别只查 task38，task49 的间隔也要')).toHaveLength(2);
    expect(await lookup('task38 和 task49 的间隔，别只看其中一项，都是多少？')).toHaveLength(2);
    expect(await lookup('task38 和 task49，别只看其中一项')).toEqual([]);
    expect(await lookup('只看 task38，task49 的间隔，都是事故线索')).toEqual([]);
    expect(await lookup('只要 task38 和 task49 各自的间隔')).toHaveLength(2);
    expect(await lookup('只问 task38，task49 是多久不重要')).toEqual([]);
    expect(await lookup('task38 和 task49 的重试间隔，只查前者')).toMatchObject([{ id: 1 }]);
    expect(await lookup('task49、task38 中前者要等几秒？')).toMatchObject([{ id: 2 }]);
    expect(await lookup('先看 task49，再看 task38，后面那个呢，重试隔多久？')).toMatchObject([{ id: 1 }]);
    expect(await lookup('查 task38，先等等，实际要 task49 的重试间隔')).toMatchObject([{ id: 2 }]);
    expect(await lookup('查 task38，哦说反了，要 task50 的')).toEqual([]);
    expect(await lookup('task38 和 task49，它多久重试？')).toEqual([]);
    expect(await lookup('先说 task38 再说 task49，后者的间隔呢？')).toMatchObject([{ id: 2 }]);
    expect(await lookup('task49，哦不，task38 的间隔是多少？')).toMatchObject([{ id: 1 }]);
    expect((await lookup('task38 与 task49 各等几秒？')).map(h => h.id).sort()).toEqual([1, 2]);
    expect(await lookup('task38 和 task50 各等几秒？')).toEqual([]);
    expect(await lookup(query, { automaticRecall: true })).toEqual([]);
    expect(await lookup(query, { type: 'bugfix' })).toEqual([]);
    expect(await lookup(query, { since: '2025-01-01' })).toEqual([]);
    for (const other of ['task50', 'task51', 'task52', 'task53', 'task54', 'task4']) {
      expect(await lookup('task38和' + other + '分别多久重试？')).toEqual([]);
    }
    expect(await lookup('task38 或者 task49 的重试间隔')).toEqual([]);
    expect(await lookup('task38 与 task49.2 分别多久重试？')).toEqual([]);
    expect(await lookup('“task38和task49的重试间隔分别是多少”在哪里？')).toEqual([]);
    const feedback = new MemoryFeedbackStore();
    await feedback.init(dataDir);
    for (let i = 0; i < 2; i++) feedback.record({ projectId, candidateKind: 'observation',
      candidateId: '2', signal: 'user-correction', sourceRef: `pair:${i}` });
    expect(await lookup(query)).toEqual([]);
    await store.insert(row(9, { title: 'task49 另一种重试策略' }));
    expect(await lookup(query, { status: 'all' })).toEqual([]);
  });

  it.each(['fast', 'balanced'] as const)(
    'requires the requested identifier after an explicit Chinese correction (%s)',
    async quality => {
      await prepare([
        row(1, { title: 'APP_17 登录策略' }),
        row(2, { title: 'APP_23 登录策略' }),
        row(3, { title: 'APP_230 登录策略' }),
        row(4, { title: 'APP_23 登录策略草稿', visibility: 'personal', createdByAgentId: 'other' }),
      ]);
      const lookup = async (query: string) => {
        const result = await compactSearch({ query, projectId, reader, limit: 5, quality, trackAccess: false }, 'cli');
        return result.entries.map(entry => entry.id);
      };
      expect(await lookup('我问的不是 APP_17，是 APP_23 的登录策略')).toEqual([2]);
      expect(await lookup('我想查 APP_23 的登录策略，不是 APP_17')).toEqual([2]);
      const attached = await compactSearch({
        query: 'APP_17先略过。APP_23多久更新一次？', projectId, reader, limit: 5, quality, trackAccess: false,
      }, 'cli');
      expect(attached.entries.map(entry => entry.id)).toEqual([2]);
      expect(attached.entries[0].matchedFields).toContain('title');
      expect(await lookup('只查 APP_23，APP_17 的不用查，它的登录策略呢？')).toEqual([2]);
      expect(await lookup('只查 APP_23，为什么不查 APP_17？')).toEqual([]);
      expect(await lookup('我问的不是 APP_17，是 APP_24 的登录策略')).toEqual([]);
      expect((await lookup('APP_17 和 APP_23 的登录策略有什么差异？')).sort()).toEqual([1, 2]);
      expect(await lookup('先别看 APP_17，我想知道 APP_23 和它相比怎样？')).toEqual([]);
      expect(await lookup('我说的是 APP_17，它的登录策略呢？')).toEqual([1]);
    },
  );

  it('uses the second result slot for complementary Chinese evidence under a short budget', async () => {
    vi.stubEnv('MEMORIX_RETRIEVAL_CJK', 'vector');
    mocked.enabled = true;
    const query = '比较前端缓存清理方案与后端令牌刷新方案';
    const first = row(1, { title: '前端缓存清理方案' });
    const nearDuplicate = row(2, { title: '前端缓存清理方案细节后端方案' });
    const complementary = row(3, { title: '后端令牌刷新方案' });
    const store = await prepare([first, nearDuplicate, complementary]);
    vi.spyOn(store, 'searchLexical').mockResolvedValue([]);
    mocked.vectorHits = [
      { observationId: first.id, projectId, distance: 0.01 },
      { observationId: nearDuplicate.id, projectId, distance: 0.02 },
      { observationId: complementary.id, projectId, distance: 0.1 },
    ];

    const result = await compactSearch({ query, projectId, reader, limit: 2, quality: 'balanced', trackAccess: false }, 'cli');

    expect(result.entries.map((entry) => entry.id)).toEqual([first.id, complementary.id]);
  });

  it.each(['candidate', 'ephemeral'] as const)(
    'does not promote %s literals over qualified supplementary evidence',
    async (admissionState) => {
      vi.stubEnv('MEMORIX_RETRIEVAL_CJK', 'vector');
      mocked.enabled = true;
      const target = row(1, { admissionState });
      const neighbor = row(2, { title: '构建和发布的版本规则', admissionState: 'qualified' });
      const store = await prepare([target, neighbor]);
      const lexical = vi.spyOn(store, 'searchLexical').mockResolvedValue([{ observation: neighbor, score: 100 }]);
      mocked.vectorHits = [{ observationId: target.id, projectId, distance: 0.01 }];
      const options = { query: title, projectId, reader, limit: 10, quality: 'balanced' as const, trackAccess: false };
      const current = await compactSearch(options, 'cli');
      expect(current.entries.map(e => e.id)).toEqual([neighbor.id]);
      lexical.mockResolvedValue([]);
      const fallback = await compactSearch(options, 'cli');
      expect(fallback.entries.map(e => e.id)).toEqual([target.id]);
    },
  );

  it('preserves session demotion after prioritizing an exact title', async () => {
    vi.stubEnv('MEMORIX_RETRIEVAL_CJK', 'vector');
    mocked.enabled = true;
    const target = row(1);
    const neighbor = row(2, { title: '构建和发布的版本规则' });
    const store = await prepare([target, neighbor]);
    vi.spyOn(store, 'searchLexical').mockResolvedValue([{ observation: neighbor, score: 100 }]);
    mocked.vectorHits = [{ observationId: target.id, projectId, distance: 0.01 }];
    const options = { query: title, projectId, reader, limit: 10, quality: 'balanced' as const, trackAccess: false };
    const initial = await compactSearch(options, 'cli');
    const seen = await compactSearch({ ...options, surfacedIds: [target.id] }, 'cli');
    expect(initial.entries.map(e => e.id)).toEqual([target.id, neighbor.id]);
    expect(seen.entries.map(e => e.id)).toEqual([neighbor.id, target.id]);
    expect(seen.entries[1]?.score).toBeCloseTo(initial.entries[0]!.score! * 0.5);
  });

  it('continues past a page of unreadable identical titles and does not alter automatic recall', async () => {
    const target = row(1);
    const privateRows = Array.from({ length: 60 }, (_, i) => row(i + 2, {
      visibility: 'personal', createdByAgentId: 'other-agent',
    }));
    const store = await prepare([target, ...privateRows]);
    vi.spyOn(store, 'searchLexical').mockResolvedValue([]);
    const options = { query: title, projectId, reader, quality: 'fast' as const, limit: 5, trackAccess: false };
    const explicit = await compactSearch(options, 'cli');
    expect(explicit.entries.map(entry => entry.id)).toEqual([target.id]);
    const automatic = await compactSearch({ ...options, automaticRecall: true }, 'cli');
    expect(automatic.entries).toEqual([]);
  });

  it('does not bypass project, visibility, lifecycle, time or feedback when exact titles match', async () => {
    const records = [
      row(1),
      row(2, { visibility: 'personal', createdByAgentId: 'someone-else' }),
      row(3, { projectId: 'example/other' }),
      row(4, { status: 'archived' }),
      row(5, { createdAt: '1990-01-01T00:00:00.000Z', validUntil: '2000-01-01T00:00:00.000Z' }),
      row(6, { type: 'probe' }),
      row(7, { createdAt: '2000-01-01T00:00:00.000Z' }),
    ];
    const store = await prepare(records);
    vi.spyOn(store, 'searchLexical').mockResolvedValue([]);
    const query = { query: title, projectId, reader, quality: 'fast' as const, limit: 10, trackAccess: false };
    const current = await compactSearch({ ...query, since: '2010-01-01T00:00:00.000Z' }, 'cli');
    expect(current.entries.map(entry => entry.id)).toEqual([1]);
    const history = await compactSearch({ ...query, asOf: '1999-01-01T00:00:00.000Z' }, 'cli');
    expect(history.entries.map(entry => entry.id)).toContain(5);
    const archived = await compactSearch({ ...query, status: 'archived' }, 'cli');
    expect(archived.entries.map(entry => entry.id)).toEqual([4]);
    expect((await compactSearch({ ...query, type: 'gotcha' }, 'cli')).entries).toEqual([]);
    expect((await compactSearch({ ...query, source: 'git' }, 'cli')).entries).toEqual([]);
    const global = await compactSearch({ ...query, projectId: undefined, reader: { agentId: 'reader' } }, 'cli');
    expect(global.entries.map(entry => entry.id).sort()).toEqual([1, 3, 7]);

    const feedback = new MemoryFeedbackStore();
    await feedback.init(dataDir);
    for (let i = 0; i < 2; i++) feedback.record({ projectId, candidateKind: 'observation',
      candidateId: '1', signal: 'user-correction', sourceRef: `test:${i}` });
    const afterFeedback = await compactSearch({ ...query, since: '2010-01-01T00:00:00.000Z' }, 'cli');
    expect(afterFeedback.entries.map(entry => entry.id)).not.toContain(1);
  });

  it('limits a global search after demoting a previously surfaced partial match', async () => {
    await prepare([row(1, { title: 'Cache migration' }), row(2, { title: 'Cache migration' })]);
    const query = { query: 'cache', quality: 'fast' as const, limit: 1, trackAccess: false };
    const first = await compactSearch(query);
    expect(first.entries).toHaveLength(1);

    const seen = first.entries[0].id;
    const next = await compactSearch({ ...query, surfacedIds: [seen] });
    expect(next.entries).toHaveLength(1);
    expect(next.entries[0].id).not.toBe(seen);
  });

  it('keeps the global result limit when a literal hit is added after lexical truncation', async () => {
    const target = row(1);
    const neighbor = row(2, { title: 'A related record', narrative: title });
    const store = await prepare([target, neighbor]);
    vi.spyOn(store, 'searchLexical').mockResolvedValue([{ observation: neighbor, score: 20 }]);
    const result = await compactSearch({
      query: title, reader: { agentId: 'reader' }, quality: 'fast', limit: 1, trackAccess: false,
    }, 'cli');
    expect(result.entries.map(entry => entry.id)).toEqual([target.id]);
  });

  it('uses the canonical title when an existing derived hit for the same id is stale', async () => {
    const target = row(1);
    const store = await prepare([target]);
    vi.spyOn(store, 'searchLexical').mockResolvedValue([{
      observation: { ...target, title: 'Old title' }, score: 10,
    }]);
    const found = await compactSearch({ query: title, projectId, reader, quality: 'fast', limit: 5, trackAccess: false }, 'cli');
    expect(found.entries).toHaveLength(1);
    expect(found.entries[0]).toMatchObject({ id: 1, title, matchedFields: expect.arrayContaining(['title']) });
  });
});
