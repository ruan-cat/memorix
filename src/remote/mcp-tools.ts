import { z } from 'zod/v4';
import { containsCredential } from '../memory/secret-filter.js';
import { detailForCli, searchForCli } from './cli-projection.js';
import { readRemoteProject, withRemotePage, type RemoteObservation, type RemoteReadConfig } from './reader.js';
import { waitForRemoteLock, type HttpAttempt } from './lock-wait.js';

const id = z.number().int().positive();

// Both transport versions expose the same small surface. Local memory and
// session tools can mutate state and must never be registered on this host.
export const remoteTools = {
  memorix_session_start: {
    description: 'Check the selected Git project and return read-only capabilities. No business session is saved.',
    schema: z.strictObject({ agent: z.string().min(1).max(128).optional() }),
  },
  memorix_search: {
    description: 'Search titles and narratives in the authorized project (lexical, newest ID first).',
    schema: z.strictObject({
      query: z.string().min(1).max(512),
      limit: z.number().int().min(1).max(50).optional(),
      scope: z.literal('project').optional(),
      view: z.literal('cli').optional(),
      quality: z.enum(['fast', 'balanced', 'thorough']).optional(),
      browse: z.boolean().optional(),
    }),
  },
  memorix_detail: {
    description: 'Read up to 20 observation IDs from the authorized project. Hidden and missing IDs are omitted.',
    schema: z.strictObject({
      ids: z.array(id).min(1).max(20).optional(),
      view: z.literal('cli').optional(),
      topicKey: z.string().min(1).max(512).optional(),
    }),
  },
  memorix_history: {
    description: 'Read retained visible topic revisions, including the current revision, oldest first.',
    schema: z.strictObject({ id }),
  },
};

function result<T extends { ok: boolean }>(value: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: { ...value },
    isError: !value.ok,
  };
}

export async function callRemoteHttpTool(
  config: RemoteReadConfig, credential: string, origin: string, name: string, input: unknown, signal: AbortSignal,
) {
  const value = await waitForRemoteLock(signal, attempt => callRemoteTool(config, credential, origin, name, input, attempt));
  return 'structuredContent' in value ? value : result({ ok: false, code: 'unavailable' });
}

export function callRemoteTool(
  config: RemoteReadConfig, credential: string, origin: string, name: string, input: unknown, attempt?: HttpAttempt,
) {
  const invalid = () => result({ ok: false, code: 'invalid_request' });
  const read = (request: Record<string, unknown>) => readRemoteProject(config, credential, { ...request, origin }, attempt);
  switch (name) {
    case 'memorix_session_start':
      // Agent names are descriptive only. Authority comes from the current request.
      if (!remoteTools[name].schema.safeParse(input).success) return invalid();
      return result(read({ action: 'bind' }));
    case 'memorix_search': {
      const parsed = remoteTools[name].schema.safeParse(input);
      if (!parsed.success) return invalid();
      const { query, limit } = parsed.data;
      if (!query.trim() || query.includes('\0')) return invalid();
      if (parsed.data.view === 'cli') {
        return result(withRemotePage(config, credential, origin, (db, project) => searchForCli(db, project, parsed.data), attempt));
      }
      if (parsed.data.quality !== undefined || parsed.data.browse !== undefined) return invalid();
      return result(read({ action: 'search', query, limit: limit ?? 20 }));
    }
    case 'memorix_history': {
      const parsed = remoteTools[name].schema.safeParse(input);
      if (!parsed.success) return invalid();
      return result(read({ action: 'history', id: parsed.data.id }));
    }
    case 'memorix_detail': {
      const parsed = remoteTools[name].schema.safeParse(input);
      if (!parsed.success) return invalid();
      const { ids, topicKey } = parsed.data;
      if (parsed.data.view === 'cli') {
        if (!!ids === !!topicKey || (topicKey && (topicKey.trim() !== topicKey || /[\r\n\0]/.test(topicKey) || containsCredential(topicKey)))) {
          return invalid();
        }
        return result(withRemotePage(config, credential, origin, (db, project) => detailForCli(db, project, parsed.data), attempt));
      }
      if (!ids || topicKey !== undefined) return invalid();
      const data: RemoteObservation[] = [];
      let binding;
      for (const id of new Set(ids)) {
        const item = read({ action: 'get', id });
        if (!item.ok) return result(item);
        if (binding && binding.projectId !== item.binding.projectId) return result({ ok: false, code: 'denied' });
        binding = item.binding;
        if (item.data && !Array.isArray(item.data)) data.push(item.data);
      }
      return binding ? result({ ok: true, binding, data }) : invalid();
    }
    default: return invalid();
  }
}
