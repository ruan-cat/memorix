import { z } from 'zod/v4';
import { operationResultSchema, operationSchema, type RemoteOperation, type RemoteReceipt } from '../remote/operation.js';
import { emitResult, resolveCliGitProject } from './commands/operator-shared.js';
import type { RemoteProfile } from './remote-profile.js';
import { postRemoteMcp, RemoteAccessDenied } from './remote-transport.js';
import { buildRemoteOperation } from './remote-write-args.js';

const envelope = z.object({
  jsonrpc: z.literal('2.0'), id: z.literal(1), error: z.never().optional(),
  result: z.object({ isError: z.boolean().optional(), structuredContent: operationResultSchema }),
});

function matches(request: RemoteOperation, receipt: RemoteReceipt): boolean {
  if (request.operationId !== receipt.operationId) return false;
  const { changes, action } = receipt;
  const created = action === 'store' || action === 'capture';
  const status = created ? 'active' : action === 'resolve' ? 'resolved' : 'archived';
  if (changes.some(row => row.status !== status) || new Set(changes.map(row => row.id)).size !== changes.length ||
      (created && changes.length !== 1)) return false;
  if (request.action === 'lookup') return true;
  if (request.action !== action) return false;
  return request.action === 'store' || request.action === 'capture' || (!request.dryRun && changes.length === request.ids.length &&
    changes.every((row, i) => row.id === request.ids[i]));
}

export async function runRemoteWrite(
  profile: RemoteProfile, action: string, args: Record<string, unknown>, positional: string[],
) {
  const parsed = operationSchema.safeParse(buildRemoteOperation(action, args, positional));
  if (!parsed.success) throw new Error('Invalid remote operation. Check field lengths and values.');
  const request = parsed.data;
  const { operationId } = request;
  const asJson = !!args.json;
  const { project: local } = resolveCliGitProject();
  if (!local.gitRemote) throw new Error('Remote operations require a Git repository with an origin.');

  function fail(error: string, outcome: 'unknown' | 'rejected' | 'not_found') {
    const retry = outcome === 'unknown'
      ? 'Check memory operation --operation-id ' + operationId + ' before retrying with the same ID.' : undefined;
    console.error(asJson ? JSON.stringify({ error, outcome, operationId, retry }, null, 2)
      : [error, 'Operation ' + operationId + ' (' + outcome + ').', retry].filter(Boolean).join(' '));
    process.exitCode = 1;
  }
  let wire: unknown;
  try {
    wire = await postRemoteMcp(profile, local.gitRemote, 'memorix_operation', request);
  } catch (error) {
    if (error instanceof RemoteAccessDenied) return fail('forbidden', 'rejected');
    return fail('Remote service unavailable or response lost.', 'unknown');
  }
  const result = envelope.safeParse(wire);
  if (!result.success) return fail('No valid remote receipt. Check the read-write endpoint.', 'unknown');
  const { isError, structuredContent: page } = result.data.result;
  if (!!isError === page.ok) return fail('Inconsistent remote response.', 'unknown');
  if (!page.ok) {
    const missing = request.action === 'lookup' && page.code === 'not_found';
    return fail(page.code, missing ? 'not_found' : page.code === 'storage_error' ? 'unknown' : 'rejected');
  }

  const project = { ...local, id: page.projectId };
  if ('dryRun' in page) {
    const { wouldResolve, unavailableIds } = page;
    const ids = [...wouldResolve, ...unavailableIds];
    if (!('ids' in request) || !request.dryRun || new Set(ids).size !== ids.length ||
        ids.some(id => !request.ids.includes(id))) return fail('Invalid remote preview.', 'unknown');
    const status = request.action === 'resolve' ? 'resolved' : 'archived';
    emitResult({ project, status, wouldResolve, unavailableIds, dryRun: true },
      `Would change ${wouldResolve.length} observation(s) to ${status}. Unavailable IDs: ${unavailableIds.join(', ') || 'none'}.`, asJson);
    return;
  }
  if (!matches(request, page.receipt)) return fail('Mismatched remote receipt.', 'unknown');
  const { receipt, replayed } = page;
  const common = { project, receipt, replayed };
  const summary = receipt.changes.map(row => `#${row.id} r${row.revisionCount} ${row.status}${row.changed ? '' : ' (unchanged)'}`).join(', ');
  const text = [replayed ? 'Recorded' : 'Committed', receipt.action, operationId, summary].join(' ');
  if (request.action === 'store') {
    const { id, revisionCount, status, createdAt, updatedAt, changed } = receipt.changes[0];
    const { title, narrative, entityName, topicKey, type, facts, concepts } = request;
    const observation = { id, projectId: project.id, revisionCount, status, createdAt, updatedAt, title, narrative, entityName, topicKey, type, facts, concepts };
    emitResult({ ...common, observation, upserted: revisionCount > 1 || !changed }, text, asJson);
    return;
  }
  const removed = receipt.changes.reduce((sum, row) => sum + row.historyRemoved, 0);
  const note = receipt.action === 'store' || receipt.action === 'capture' ? '' :
    ` Current body retained with no scheduled expiry. Removed ${removed} prior snapshot(s). No remote restore or physical deletion.`;
  if (request.action === 'lookup') {
    emitResult(common, text + note, asJson);
  } else {
    const result = { resolved: receipt.changes.map(row => row.id), notFound: [] };
    emitResult({ ...common, status: receipt.changes[0].status, result }, text + note, asJson);
  }
}
