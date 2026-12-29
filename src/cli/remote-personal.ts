import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { normalizeRemoteOrigin } from '../remote/origin.js';
import {
  personalDigest, personalRequest, personalResult, type PersonalMutation,
  type PersonalRequest, type PersonalResult,
} from '../remote/personal-contract.js';
import { personalContextInput, personalContextResult } from '../remote/personal-context-contract.js';
import { emitResult, resolveCliGitProject } from './commands/operator-shared.js';
import { buildPersonalRequest } from './remote-personal-args.js';
import {
  findPending, personalScope, releasePersonal, reservePersonal, type PendingPersonal,
} from './remote-personal-pending.js';
import { RemoteCliError } from './remote-error.js';
import type { RemoteProfile } from './remote-profile.js';
import { postRemoteMcp, RemoteAccessDenied } from './remote-transport.js';

const envelope = z.object({
  jsonrpc: z.literal('2.0'), id: z.literal(1), error: z.never().optional(),
  result: z.object({ isError: z.boolean().optional(), structuredContent: personalResult }),
});
const contextEnvelope = envelope.extend({
  result: z.object({ isError: z.boolean().optional(), structuredContent: personalContextResult }),
});
const missingTool = z.object({
  jsonrpc: z.literal('2.0'), id: z.literal(1), result: z.never().optional(),
  error: z.object({ code: z.union([z.literal(-32601), z.literal(-32602)]) }),
});
type Page = Extract<PersonalResult, { ok: true }>;

/** Recheck the same project and personal binding before rendering a separate context response. */
export async function readPersonalSelection(
  profile: RemoteProfile, remote: string, projectId: string, task: string, verified?: Page['personal'],
) {
  if (!profile.personalContext || !personalContextInput.safeParse({ task }).success) {
    throw new Error('Personal context requires opt-in and a task of at most 4096 characters.');
  }
  const invalid = () => new RemoteCliError('invalid_response', 'Unverified personal context. No project-only or local fallback was used.');
  const unsupported = () => new RemoteCliError('unsupported', 'Personal context is not available on this service.');
  const refusal = (code: string, isError?: boolean) => {
    if (!isError) return invalid();
    if (code === 'forbidden') return new RemoteCliError('forbidden', 'Personal access denied. Check the device grant.');
    if (code === 'unsupported') return unsupported();
    if (code === 'storage_error') return new RemoteCliError('unavailable', 'Personal service unavailable.');
    return invalid();
  };
  let expected = verified;
  if (!expected) {
    const capabilities = await postRemoteMcp(profile, remote, 'memorix_long_term', { action: 'capabilities' });
    if (missingTool.safeParse(capabilities).success) throw unsupported();
    const preflight = envelope.safeParse(capabilities);
    if (!preflight.success) throw invalid();
    const { isError, structuredContent: page } = preflight.data.result;
    if (!page.ok) throw refusal(page.code, isError);
    if (isError || page.action !== 'capabilities' || page.projectId !== projectId) throw invalid();
    expected = page.personal;
  }
  const response = await postRemoteMcp(profile, remote, 'memorix_personal_context', { task });
  if (missingTool.safeParse(response).success) throw unsupported();
  const parsed = contextEnvelope.safeParse(response);
  if (!parsed.success) throw invalid();
  const { isError, structuredContent: page } = parsed.data.result;
  if (!page.ok) throw refusal(page.code, isError);
  if (isError || page.projectId !== projectId || page.task !== task.trim() ||
      page.personal.binding !== expected.binding || page.personal.write !== expected.write) throw invalid();
  return page.selection;
}

function mutation(request: PersonalRequest): request is PersonalMutation {
  return 'operationId' in request && request.action !== 'operation';
}

function matches(request: PersonalRequest, page: Page, pending?: PendingPersonal): boolean {
  if (request.action !== page.action) return false;
  if (request.action === 'list' && page.action === 'list') {
    return page.memories.length <= request.limit &&
      new Set(page.memories.map(item => item.memory.id)).size === page.memories.length &&
      (request.all || page.memories.every(({ memory }) => !['archived', 'superseded'].includes(memory.state)));
  }
  if (request.action === 'show' && page.action === 'show') {
    return page.memory.id === request.id && (!request.activeOnly || ['qualified', 'approved'].includes(page.memory.state));
  }
  if (!('receipt' in page) || !('operationId' in request)) return false;
  const { receipt } = page;
  if (receipt.operationId !== request.operationId || (pending && receipt.requestHash !== pending.requestHash)) return false;
  const states = { add: ['candidate', 'qualified'], replace: ['qualified'], qualify: ['qualified'], approve: ['approved'],
    archive: ['archived'], supersede: ['superseded'] };
  if (!states[receipt.action].includes(receipt.state)) return false;
  if (request.action === 'operation') return true;
  if (page.action === 'operation' || receipt.action !== request.action ||
      receipt.requestHash !== personalDigest(request) || page.memory.id !== receipt.id) return false;
  // Replays include the original receipt alongside the current record.
  if (!page.replayed && (page.memory.state !== receipt.state || page.memory.updatedAt !== receipt.committedAt)) return false;
  if (request.action === 'add' || request.action === 'replace') {
    if (request.action === 'replace' && (receipt.replaces !== request.id || receipt.id === request.id)) return false;
    return request.portability === page.memory.portability && request.kind === page.memory.kind &&
      request.title.replace(/\s+/g, ' ').trim() === page.memory.title &&
      request.content.replace(/\s+/g, ' ').trim() === page.memory.content;
  }
  return receipt.id === request.id && (request.action !== 'supersede' || request.supersededBy === page.memory.supersededBy);
}

function describe(page: Page) {
  if (page.action === 'capabilities') return 'Personal long-term memory ' + (page.personal.write ? '(read/write)' : '(read only)') +
    '. Automatic personal context is unavailable.';
  if (page.action === 'list') return page.memories.map(({ memory }) =>
    memory.id + ' [' + memory.state + '/' + memory.portability + '] ' + memory.title).join('\n') || 'No visible personal records.';
  if (page.action === 'show') return [page.memory.id + ' [' + page.memory.state + ']', page.memory.title,
    page.memory.applicability, page.memory.content, 'Audit events: ' + page.events.length].filter(Boolean).join('\n');
  return [page.replayed ? 'Recorded' : 'Committed', page.receipt.action, page.receipt.id, '(' + page.receipt.state + ')',
    ...('memory' in page && page.memory.state !== page.receipt.state ? ['Current state: ' + page.memory.state] : [])].join(' ');
}

export async function runRemotePersonalCli(
  profile: RemoteProfile, raw: string[],
  view?: (page: Extract<Page, { action: 'list' | 'show' }>) => void,
) {
  const json = raw.includes('--json');
  const fail = (code: string, error: string, reason?: RemoteCliError['code']) => {
    if (view) {
      const kind = code === 'forbidden' || code === 'unsupported' || code === 'unavailable' ? code : 'invalid_response';
      throw new RemoteCliError(kind, error);
    }
    process.exitCode = 1;
    console.error(json ? JSON.stringify({ error, code, reason }) : 'Error (' + code + '): ' + error);
  };
  const unknown = () => fail('outcome_unknown',
    'No verified receipt. Repeat the same command or run memory long-term operation. The original operation ID is retained.');
  let parsed: Record<string, unknown>;
  let local: ReturnType<typeof resolveCliGitProject>;
  try {
    parsed = buildPersonalRequest(raw);
    local = resolveCliGitProject();
  } catch {
    return fail('invalid_request', 'Check the personal command arguments and Git project.');
  }
  const remote = local.project.gitRemote;
  if (!remote || !normalizeRemoteOrigin(remote)) return fail('invalid_project', 'A supported Git origin is required.');
  if (view && parsed.action !== 'list' && parsed.action !== 'show') return fail('unsupported', 'Read-only view.');
  const writing = ['add', 'replace', 'qualify', 'approve', 'supersede', 'archive'].includes(String(parsed.action));
  const explicit = parsed.operationId !== undefined;
  if (writing && !profile.write) return fail('forbidden', 'Remote writes are disabled in this profile.');
  if (writing && local.invocation.actorId) parsed.agent = local.invocation.actorId;
  if (!explicit && writing) parsed.operationId = randomUUID();
  if (!explicit && parsed.action === 'operation') parsed.operationId = 'pending';
  const valid = personalRequest.safeParse(parsed);
  if (!valid.success || Buffer.byteLength(JSON.stringify(valid.data)) > 62 * 1024) {
    return fail('invalid_request', 'Invalid or oversized personal command.');
  }
  let request = valid.data;
  const call = (input: PersonalRequest) => postRemoteMcp(profile, remote, 'memorix_long_term', input);
  const denied = () => fail('forbidden', 'Personal access denied. Check the device, user grant and Git origin.');
  const unsupported = () => fail('unsupported', 'The remote service does not support personal long-term memory.');
  let response: unknown;
  try { response = await call({ action: 'capabilities' }); }
  catch (error) {
    return error instanceof RemoteAccessDenied ? denied() : fail('unavailable', 'Personal service unavailable.');
  }
  const preflight = envelope.safeParse(response);
  if (!preflight.success) {
    return missingTool.safeParse(response).success ? unsupported() : fail('invalid_response', 'Invalid personal capabilities.');
  }
  const caps = preflight.data.result.structuredContent;
  if (!caps.ok) return caps.code === 'unsupported' ? unsupported() : fail(caps.code, 'Personal access unavailable.');
  if (preflight.data.result.isError || caps.action !== 'capabilities') return fail('invalid_response', 'Invalid personal capabilities.');
  const output = (page: Page) => {
    if (view) {
      if (page.action !== 'list' && page.action !== 'show') return fail('invalid_response', 'Invalid personal view.');
      return view(page);
    }
    const result = { ...page, personal: { ...page.personal, write: !!profile.write && page.personal.write } };
    emitResult({ project: { ...local.project, id: page.projectId }, ...result }, describe(result), json);
  };
  if (request.action === 'capabilities') {
    if (!profile.personalContext) return output(caps);
    try {
      await readPersonalSelection(profile, remote, caps.projectId, '', caps.personal);
    } catch (error) {
      return error instanceof RemoteAccessDenied ? denied() :
        fail('context_unavailable', 'Personal context was requested but could not be verified.',
          error instanceof RemoteCliError ? error.code : undefined);
    }
    const personal = { ...caps.personal, write: !!profile.write && caps.personal.write, context: true };
    return emitResult({ project: { ...local.project, id: caps.projectId }, ...caps, personal },
      'Personal long-term memory ' + (personal.write ? '(read/write)' : '(read only)') + '. Personal task context enabled.', json);
  }
  const scope = personalScope(profile.endpoint, caps.personal.binding, caps.projectId);
  let pending: PendingPersonal | undefined;
  let resumed = false;
  try {
    if (mutation(request)) {
      if (!caps.personal.write) return denied();
      ({ request, pending, resumed } = reservePersonal(scope, request, explicit));
    } else if (request.action === 'operation') {
      pending = findPending(scope, explicit ? request.operationId : undefined);
      if (!explicit && !pending) return fail('no_pending', 'No pending personal operation for this user and project.');
      if (pending) request = { action: 'operation', operationId: pending.operationId };
    }
  } catch {
    return fail('pending_conflict', 'Cannot safely match a pending operation. Check the original profile, project and command.');
  }
  try { response = await call(request); }
  catch (error) {
    if (error instanceof RemoteAccessDenied) {
      if (pending && writing && !resumed) releasePersonal(pending);
      return denied();
    }
    return writing ? unknown() : fail('unavailable', 'Personal service unavailable.');
  }
  const received = envelope.safeParse(response);
  const mismatch = () => writing ? unknown() : fail('invalid_response', 'Unverified personal response.');
  if (!received.success) return mismatch();
  const { isError, structuredContent: page } = received.data.result;
  if (!!isError === page.ok) return mismatch();
  if (!page.ok) {
    if (writing && page.code === 'storage_error') return unknown();
    if (pending && writing && !resumed) releasePersonal(pending);
    return fail(page.code, 'No personal result for this request.');
  }
  if (page.projectId !== caps.projectId || page.personal.binding !== caps.personal.binding ||
      page.personal.write !== caps.personal.write || !matches(request, page, pending)) return mismatch();
  if (pending && !releasePersonal(pending)) {
    return fail('cleanup_failed', 'The receipt was verified but the local pending marker could not be cleared.');
  }
  return output(page);
}
