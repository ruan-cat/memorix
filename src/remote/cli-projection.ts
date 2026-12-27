import { countTextTokens } from '../compact/token-budget.js';
import type { CompactSearchReceipt } from '../compact/engine.js';
import { sanitizeCredentials } from '../memory/secret-filter.js';
import { makeOramaObservationId } from '../store/orama-store.js';
import { buildFtsQuery, containsCjk, parseCjkQueryTerms } from '../store/sqlite-fts.js';
import { OBSERVATION_ICONS, type IndexEntry, type MemorixDocument, type Observation, type RetrievalQuality } from '../types.js';
import type { DatabaseSync } from './database.js';
import { visibleRow } from './reader.js';

// Only the project-visible observation fields required for native CLI reads.
// Device audiences, file names, attachment URLs and embeddings stay on the host.
function document(item: Observation): MemorixDocument {
  return {
    id: makeOramaObservationId(item.projectId, item.id),
    observationId: item.id, projectId: item.projectId, type: item.type, status: 'active',
    entityName: sanitizeCredentials(item.entityName),
    title: sanitizeCredentials(item.title), narrative: sanitizeCredentials(item.narrative),
    facts: sanitizeCredentials(item.facts.join('\n')), concepts: sanitizeCredentials(item.concepts.join(', ')),
    filesModified: '', tokens: item.tokens, createdAt: item.createdAt,
    accessCount: 0, lastAccessedAt: '', visibility: 'project', source: item.source ?? 'agent',
  };
}

export function detailForCli(db: DatabaseSync, projectId: string, input: { ids?: number[]; topicKey?: string }) {
  const data: MemorixDocument[] = [];
  const byTopic = input.topicKey !== undefined;
  const select = db.prepare(`SELECT * FROM observations WHERE projectId=? AND status='active'
    AND ${byTopic ? 'topicKey' : 'id'}=? ORDER BY id DESC LIMIT 1`);
  const refs = byTopic ? [input.topicKey!] : new Set(input.ids);
  for (const ref of refs) {
    const item = visibleRow(select.get(projectId, ref), projectId);
    if (item) data.push(document(item));
  }
  return { view: 'cli' as const, data };
}

type Search = { query: string; quality?: RetrievalQuality; limit?: number; browse?: boolean };

export function searchForCli(db: DatabaseSync, projectId: string, input: Search) {
  const startedAt = Date.now();
  const { quality = 'balanced', limit = 10 } = input;
  const query = input.browse ? '' : input.query.trim();
  const fields = quality === 'fast' ? ['title', 'narrative'] as const
    : ['title', 'narrative', 'facts', 'concepts'] as const;
  const fts = query && !containsCjk(query) && buildFtsQuery(query);
  const indexed = fts && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='observations_fts'").get();
  const mode = !query ? 'browse' : indexed ? 'fts' : 'literal';
  const params: string[] = [projectId];
  let from = 'observations o';
  let where = "o.projectId=? AND o.status='active'";
  let terms = [query];
  if (fts && indexed) {
    // The query builder already quotes each token. Only the thorough profile
    // also accepts token prefixes, never raw user-supplied FTS syntax.
    const expression = quality === 'thorough' ? fts.replace(/"([^"]+)"/g, '"$1"*') : fts;
    from += ' JOIN observations_fts ON o.id=observations_fts.rowid';
    where += ' AND observations_fts MATCH ?';
    params.push('{' + fields.join(' ') + '} : (' + expression + ')');
    terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [query];
  } else if (query) {
    // No index synchronization on a read-only mount. Keep a full phrase match
    // and add bounded word alternatives for mixed and CJK tasks in thorough mode.
    if (quality === 'thorough') {
      // Preserve explicit terms first. ICU may split a place or product name
      // entirely into single characters, which are too broad in isolation.
      const words = new Intl.Segmenter('zh', { granularity: 'word' }).segment(query);
      for (const term of parseCjkQueryTerms(query)) {
        if (term.length >= 2 && !terms.includes(term)) terms.push(term);
        if (terms.length === 9) break;
      }
      for (const word of words) {
        if (terms.length === 9) break;
        if (word.isWordLike && word.segment.length >= 2 && !terms.includes(word.segment)) terms.push(word.segment);
      }
    }
    const clauses = terms.flatMap(term => fields.map(field => {
      params.push(term);
      return 'instr(lower(o.' + field + '), lower(?))';
    }));
    where += ' AND (' + clauses.join(' OR ') + ')';
  }

  // Select by relevance before the limit. Only eligible rows enter counts.
  const order = query ? 'instr(lower(o.title), lower(?)) > 0 DESC, o.id DESC' : 'o.id DESC';
  if (query) params.push(query);
  const rows = db.prepare('SELECT o.* FROM ' + from + ' WHERE ' + where + ' ORDER BY ' + order).iterate(...params);
  const data: IndexEntry[] = [];
  let candidateCount = 0;
  for (const row of rows) {
    const item = visibleRow(row, projectId);
    if (!item) continue;
    candidateCount++;
    if (data.length === limit) break;
    const match = fields.filter(field => {
      const value = String(item[field]).toLowerCase();
      return terms.some(term => value.includes(term.toLowerCase()));
    });
    data.push({
      id: item.id, projectId, title: sanitizeCredentials(item.title), type: item.type,
      time: new Date(item.createdAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }),
      icon: OBSERVATION_ICONS[item.type] ?? '[UNKNOWN]', tokens: item.tokens,
      matchedFields: !query ? [] : match.length ? match : ['fts'],
    });
  }
  const retrieval: CompactSearchReceipt & { quality: RetrievalQuality } = {
    version: '1', quality, mode, resultCount: data.length, candidateCount, selectedCount: data.length,
    omittedCount: candidateCount - data.length, omittedByLimit: candidateCount - data.length,
    omittedByTokenBudget: 0, omittedByFeedback: 0, omittedByRelevance: 0,
    tokenCount: countTextTokens(data.map(row => row.title).join('\n')),
    elapsedMs: Date.now() - startedAt, fallbackUsed: false,
    derivedViews: {
      fts: { freshness: 'unknown', rebuildStatus: indexed ? 'idle' : 'unavailable' },
      embedding: { freshness: 'unknown', rebuildStatus: 'disabled' },
    },
  };
  return { view: 'cli' as const, data, retrieval };
}
