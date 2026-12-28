import { randomUUID } from 'node:crypto';
import { parseArgs } from 'citty';
import { z } from 'zod/v4';
import { sanitizeCredentials } from '../memory/secret-filter.js';
import { sessionRequest, sessionResult } from '../remote/session.js';
import { emitResult, resolveCliGitProject } from './commands/operator-shared.js';
import type { RemoteProfile } from './remote-profile.js';
import { postRemoteMcp } from './remote-transport.js';

const envelope = z.object({
  jsonrpc: z.literal('2.0'), id: z.literal(1), error: z.never().optional(),
  result: z.object({ isError: z.boolean().optional(), structuredContent: sessionResult }),
});

async function call(profile: RemoteProfile, origin: string, input: unknown) {
  const request = sessionRequest.safeParse(input);
  if (!profile.write || !request.success) throw new Error('Check the remote session arguments and write authorization.');
  const body = request.data;
  const wire = await postRemoteMcp(profile, origin, 'memorix_session', body).catch(() => null);
  const parsed = envelope.safeParse(wire);
  if (!parsed.success || !!parsed.data.result.isError === parsed.data.result.structuredContent.ok) {
    const hint = body.action === 'context' ? '' : ' Check before retrying the same session ID ' + body.sessionId + '.';
    throw new Error('No confirmed remote session result. Check the grant and --remote-sessions listener.' + hint);
  }
  const result = parsed.data.result.structuredContent;
  if (!result.ok) throw new Error('Remote session refused (' + result.code + ').');
  if ('stats' in result) {
    if (body.action !== 'context' || result.stats.total !== result.stats.active + result.stats.completed ||
        result.recent.length > Math.min(body.limit ?? 3, result.stats.completed) ||
        result.recent.some(s => s.projectId !== result.projectId || s.status !== 'completed' || !s.summary) ||
        result.context !== result.recent.map(s => s.summary).join('\n\n')) {
      throw new Error('Inconsistent remote handoff context.');
    }
  } else if (body.action === 'context' || result.session.id !== body.sessionId || result.session.projectId !== result.projectId ||
      (body.action === 'start' && result.session.agent !== body.agent) ||
      (body.action === 'end' && (result.session.status !== 'completed' || result.session.summary !== body.summary.trim()))) {
    throw new Error('Mismatched remote session receipt.');
  }
  return result;
}

export async function readHandoff(profile: RemoteProfile, origin: string, expectedProject: string) {
  const page = await call(profile, origin, { action: 'context', limit: 1 });
  if (!('stats' in page) || page.projectId !== expectedProject) throw new Error('Unexpected handoff project.');
  return page.context;
}

export async function runRemoteSessionCli(profile: RemoteProfile, raw: string[]) {
  const string = { type: 'string' as const };
  const args = parseArgs(raw, { sessionId: string, 'session-id': string, agent: string, summary: string, limit: string, json: { type: 'boolean' } });
  const [action] = args._;
  const flags = action === 'start' ? ['sessionId', 'session-id', 'agent'] :
    action === 'end' ? ['sessionId', 'session-id', 'summary'] : ['limit'];
  if (!['start', 'end', 'context'].includes(action) || args._.length !== 1 ||
      Object.keys(args).some(k => !['_', 'json', ...flags].includes(k) || (flags.includes(k) && typeof args[k] !== 'string')) ||
      args.sessionId !== args['session-id']) {
    throw new Error('Remote sessions support explicit start, end and context only. Team coordination is unavailable.');
  }
  const { project: local } = resolveCliGitProject();
  if (!local.gitRemote) throw new Error('Remote sessions require a Git origin.');
  const request = action === 'start' ? { action, sessionId: args.sessionId ?? randomUUID(), agent: args.agent } :
    action === 'end' ? { action, sessionId: args.sessionId, summary: sanitizeCredentials(typeof args.summary === 'string' ? args.summary : '').trim() } :
    { action, limit: args.limit === undefined ? 3 : Number(args.limit) };
  const result = await call(profile, local.gitRemote, request);
  const project = { ...local, id: result.projectId };
  if ('stats' in result) {
    const { stats, recent, context } = result;
    emitResult({ project, stats, recent, context }, [
      `Session stats: ${stats.active} active / ${stats.completed} completed`, context || 'No prior remote handoff.',
    ].join('\n'), !!args.json);
  } else {
    const { session, previousContext, replayed } = result;
    emitResult({ project, session, previousContext, replayed },
      [`Remote session ${session.id} (${session.status})`, previousContext].filter(Boolean).join('\n'), !!args.json);
  }
}
