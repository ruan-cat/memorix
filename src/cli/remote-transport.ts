import { z } from 'zod/v4';
import { normalizeRemoteOrigin, validRepositoryPath } from '../remote/origin.js';
import { MCP_MODERN_PROTOCOL_VERSION as version } from '../server/mcp-discovery.js';
import { OBSERVATION_ICONS, type ObservationType, type RetrievalQuality } from '../types.js';
import { RemoteCliError } from './remote-error.js';
import type { RemoteProfile } from './remote-profile.js';
import { getCliVersion } from './version.js';

const count = z.int().nonnegative();
const id = z.int().positive();
const type = z.enum(Object.keys(OBSERVATION_ICONS) as ObservationType[]);
const text = z.string();
const binding = z.object({
  version: z.literal(1), kind: z.literal('git'), mode: z.literal('read-only'),
  projectId: text.refine(validRepositoryPath),
  capabilities: z.object({ search: z.literal('lexical'), detail: z.literal(true), write: z.literal(false), global: z.literal(false) }),
});
const envelope = z.object({
  jsonrpc: z.literal('2.0'), id: z.literal(1), error: z.never().optional(),
  result: z.object({ isError: z.literal(false).optional(), structuredContent: z.object({
    ok: z.literal(true), view: z.literal('cli'), binding, data: z.array(z.unknown()), retrieval: z.unknown().optional(),
  }) }),
});
const entries = z.array(z.object({
  id, type, projectId: text, time: text, icon: text, title: text, tokens: count, matchedFields: z.array(text),
}));
const documents = z.array(z.object({
  id: text, observationId: id, projectId: text, type, entityName: text, title: text, narrative: text,
  facts: text, concepts: text, filesModified: z.literal(''), createdAt: text, tokens: count, source: text,
  status: z.literal('active'), visibility: z.literal('project'), accessCount: count, lastAccessedAt: text,
}));
const retrieval = z.object({
  version: z.literal('1'), quality: z.enum(['fast', 'balanced', 'thorough']), mode: z.enum(['fts', 'literal', 'browse']),
  resultCount: count, selectedCount: count, candidateCount: count, omittedCount: count, omittedByLimit: count,
  omittedByRelevance: count, omittedByTokenBudget: count, omittedByFeedback: count, fallbackUsed: z.literal(false),
  derivedViews: z.object({
    fts: z.object({ freshness: z.literal('unknown'), rebuildStatus: z.enum(['idle', 'unavailable']) }),
    embedding: z.object({ freshness: z.literal('unknown'), rebuildStatus: z.literal('disabled') }),
  }),
  tokenCount: count, elapsedMs: count,
});

function invalid() {
  return new RemoteCliError('invalid_response', 'Invalid remote CLI response. Check the read-only MCP endpoint and project binding.');
}

export class RemoteAccessDenied extends RemoteCliError {
  constructor(message: string) { super('forbidden', message); }
}

/** Send one stateless MCP call without interpreting its JSON envelope. */
export async function postRemoteMcp(
  profile: RemoteProfile, remote: string, name: string, input: Record<string, unknown>,
  signal = AbortSignal.timeout(10_000),
): Promise<unknown> {
  const origin = normalizeRemoteOrigin(remote);
  if (!origin) throw new Error('Remote reads require a supported Git origin.');
  const response = await fetch(profile.endpoint, {
    method: 'POST', redirect: 'error', signal,
    headers: {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      authorization: 'Bearer ' + profile.credential, 'mcp-project-origin': origin,
      'mcp-protocol-version': version, 'mcp-method': 'tools/call', 'mcp-name': name,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name, arguments: input,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': { name: 'memorix-cli', version: getCliVersion() },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    } }),
  }).catch(() => { throw new RemoteCliError('unavailable', 'Remote memory service unavailable. Check the connection.'); });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      throw new RemoteAccessDenied('Remote access denied. Check the device grant and Git origin.');
    }
    throw new RemoteCliError('unavailable', `Remote memory service unavailable (HTTP ${response.status}).`);
  }
  if (!/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '') ||
      response.headers.has('mcp-session-id') || response.headers.has('mcp-project-handle')) {
    await response.body?.cancel().catch(() => {});
    throw invalid();
  }
  return response.json().catch(() => null);
}

/** One CLI invocation. Stateless MCP checks the grant on every call, including follow-up detail pages. */
export function createRemoteCliReader(profile: RemoteProfile, remote: string) {
  const origin = normalizeRemoteOrigin(remote);
  if (!origin) throw new Error('Remote reads require a supported Git origin.');
  let projectId: string | undefined;
  async function call(name: string, input: Record<string, unknown>) {
    const parsed = envelope.safeParse(await postRemoteMcp(profile, remote, name, { ...input, view: 'cli' }));
    if (!parsed.success) throw invalid();
    const page = parsed.data.result.structuredContent;
    projectId ??= page.binding.projectId;
    if (page.binding.projectId !== projectId) throw invalid();
    return { projectId, page };
  }

  return {
    async history(observationId: number) {
      const history = z.object({
        jsonrpc: z.literal('2.0'), id: z.literal(1), error: z.never().optional(),
        result: z.object({ isError: z.literal(false).optional(), structuredContent: z.object({
          ok: z.literal(true), binding,
          data: z.array(z.object({ id: z.literal(observationId), revision: id, title: text, narrative: text })),
        }) }),
      });
      const response = history.safeParse(await postRemoteMcp(profile, remote, 'memorix_history', { id: observationId }));
      if (!response.success) throw invalid();
      const page = response.data.result.structuredContent;
      projectId ??= page.binding.projectId;
      if (projectId !== page.binding.projectId || page.data.some((row, i) => i && row.revision <= page.data[i - 1].revision)) throw invalid();
      return { projectId, revisions: page.data.map(({ id, ...row }) => ({ observationId: id, ...row })) };
    },
    async search(query: string, quality: RetrievalQuality, limit: number, browse = false) {
      const { projectId, page } = await call('memorix_search', { query, quality, limit, browse, scope: 'project' });
      const rows = entries.safeParse(page.data);
      const info = retrieval.safeParse(page.retrieval);
      if (!rows.success || !info.success || info.data.quality !== quality || (info.data.mode === 'browse') !== browse ||
          rows.data.length > limit || rows.data.length !== info.data.resultCount || rows.data.length !== info.data.selectedCount ||
          info.data.candidateCount !== info.data.selectedCount + info.data.omittedCount ||
          new Set(rows.data.map(item => item.id)).size !== rows.data.length || rows.data.some(item => item.projectId !== projectId)) {
        throw invalid();
      }
      return { projectId, entries: rows.data, retrieval: info.data };
    },
    async detail(refs: number[] | string) {
      const { projectId, page } = await call('memorix_detail', typeof refs === 'string' ? { topicKey: refs } : { ids: refs });
      const rows = documents.safeParse(page.data);
      if (!rows.success || (typeof refs === 'string' && rows.data.length > 1) ||
          new Set(rows.data.map(doc => doc.observationId)).size !== rows.data.length ||
          rows.data.some(doc => doc.projectId !== projectId || (Array.isArray(refs) && !refs.includes(doc.observationId)))) {
        throw invalid();
      }
      return { projectId, documents: rows.data };
    },
  };
}
