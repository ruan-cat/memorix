import { z } from 'zod/v4';
import { readRemoteProject, type RemoteObservation, type RemoteReadConfig, type RemoteReadResponse } from './reader.js';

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
    }),
  },
  memorix_detail: {
    description: 'Read up to 20 observation IDs from the authorized project. Hidden and missing IDs are omitted.',
    schema: z.strictObject({ ids: z.array(id).min(1).max(20) }),
  },
  memorix_history: {
    description: 'Read retained visible topic revisions, including the current revision, oldest first.',
    schema: z.strictObject({ id }),
  },
};

function result(value: RemoteReadResponse) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: { ...value },
    isError: !value.ok,
  };
}

export function callRemoteTool(
  config: RemoteReadConfig, credential: string, origin: string, name: string, input: unknown,
) {
  const invalid = () => result({ ok: false, code: 'invalid_request' });
  const read = (request: Record<string, unknown>) => readRemoteProject(config, credential, { ...request, origin });
  switch (name) {
    case 'memorix_session_start':
      // Agent names are descriptive only. Authority comes from the current request.
      if (!remoteTools[name].schema.safeParse(input).success) return invalid();
      return result(read({ action: 'bind' }));
    case 'memorix_search': {
      const parsed = remoteTools[name].schema.safeParse(input);
      if (!parsed.success) return invalid();
      const { query, limit } = parsed.data;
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
      const data: RemoteObservation[] = [];
      let binding;
      for (const id of new Set(parsed.data.ids)) {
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
