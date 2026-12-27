import { parseArgs } from 'citty';
import { normalizeMemoryBrowseQuery } from '../compact/engine.js';
import { formatIndexTable, formatObservationDetail } from '../compact/index-format.js';
import { parseMemoryRef } from '../memory/refs.js';
import { validateTopicKey } from '../memory/topic-detail.js';
import type { MemorixDocument } from '../types.js';
import contextCommand, { coerceAgentTarget, coerceRefreshMode } from './commands/context.js';
import memoryCommand, { getIdArg, getStringArg } from './commands/memory.js';
import {
  asStringArg, coerceObservationStatus, coerceRetrievalQuality, emitResult,
  lastStringArg, parseCsvList, parsePositiveInt, resolveCliGitProject,
} from './commands/operator-shared.js';
import { getCliInvocation } from './invocation.js';
import { projectRemoteContext } from './remote-context.js';
import type { RemoteProfile } from './remote-profile.js';
import { createRemoteCliReader } from './remote-transport.js';

const unsupported = () => new Error('Remote read-only mode supports search, memory detail and context only. No local operation was performed.');

/** Use the native option definitions, but never enter their local storage handlers. */
export async function runRemoteCli(profile: RemoteProfile, argv: string[]) {
  const [command, ...raw] = argv;
  if (!['search', 'memory', 'context'].includes(command) || getCliInvocation().actorId) throw unsupported();
  const definition = command === 'context' ? contextCommand.args : memoryCommand.args;
  const options = (typeof definition === 'function' ? await definition() : await definition) ?? {};
  // Citty coerces undeclared numeric-looking flags before its camelCase proxy runs.
  const string = { type: 'string' as const };
  const args = parseArgs(raw, command === 'memory' ? {
    ...options, operationId: string, 'operation-id': string, expectedRevision: string, 'expected-revision': string,
    'topic-key': string,
  } : options);
  const positional = args._;
  const action = command === 'memory' ? positional.shift() : command;
  if (command === 'memory' && action && ['store', 'resolve', 'archive', 'operation'].includes(action)) {
    if (!profile.write) throw unsupported();
    const { runRemoteWrite } = await import('./remote-write.js');
    return runRemoteWrite(profile, action, args, positional);
  }
  if (!(action === 'search' || (command === 'memory' && action === 'detail') || command === 'context')) throw unsupported();
  if (args.scope && args.scope !== 'project') throw unsupported();
  const { project: local } = resolveCliGitProject();
  if (!local.gitRemote) throw new Error('Remote reads require a Git repository with an origin.');
  const reader = createRemoteCliReader(profile, local.gitRemote);
  // The historical project ID comes from the service, while rootPath belongs to this client.
  const project = (id: string) => ({ ...local, id });

  if (action === 'search') {
    const query = getStringArg(args.query, positional);
    if (!query) throw new Error('query is required for "memorix memory search"');
    const quality = coerceRetrievalQuality(args.quality);
    const limit = parsePositiveInt(lastStringArg(args.limit), 10);
    if (limit > 50 || query.length > 512) throw new Error('Remote search accepts up to 50 results and 512 query characters.');
    if (args.status && coerceObservationStatus(args.status) !== 'active') {
      throw new Error('Remote read-only search supports active observations only.');
    }
    const normalized = normalizeMemoryBrowseQuery(query);
    const { projectId, entries, retrieval } = await reader.search(query, quality, limit, !normalized);
    emitResult({ project: project(projectId), entries, retrieval }, formatIndexTable(entries, normalized, false, 'cli'), !!args.json);
    return;
  }

  if (action === 'detail') {
    const rawIds = getIdArg(args, positional);
    let projectId: string;
    let documents: MemorixDocument[] = [];
    if (args.topicKey != null) {
      if (rawIds) throw new Error('Use either --topic-key or observation IDs.');
      const key = validateTopicKey(asStringArg(args.topicKey) ?? '');
      ({ projectId, documents } = await reader.detail(key));
      if (!documents.length) throw new Error('No readable active memory found for this topic.');
    } else {
      const refs = parseCsvList(rawIds).map(parseMemoryRef);
      if (!refs.length) throw new Error('Provide --id <n>, --ids 1,2,3, or typed refs like obs:42@org/project for "memorix memory detail"');
      if (refs.some(ref => ref.kind !== 'obs' || !Number.isSafeInteger(ref.id) || ref.id <= 0)) {
        throw new Error('Remote detail requires positive observation IDs.');
      }
      const ids = [...new Set(refs.map(ref => ref.id))];
      const first = await reader.detail(ids.slice(0, 20));
      projectId = first.projectId;
      if (refs.some(ref => ref.projectId !== undefined && ref.projectId !== projectId)) {
        throw new Error('Observation reference does not belong to the authorized project.');
      }
      documents = first.documents;
      for (let offset = 20; offset < ids.length; offset += 20) {
        documents.push(...(await reader.detail(ids.slice(offset, offset + 20))).documents);
      }
      if (refs.length === 1 && !documents.length) throw new Error(`No readable memory found for obs:${ids[0]}@${projectId}.`);
    }
    const text = documents.map(doc => formatObservationDetail(doc)).join('\n\n' + '═'.repeat(50) + '\n\n');
    emitResult({ project: project(projectId), documents }, text, !!args.json);
    return;
  }

  const startedAt = Date.now();
  const task = asStringArg(args.task) || asStringArg(args.input);
  const refresh = coerceRefreshMode(lastStringArg(args.refresh));
  const agent = coerceAgentTarget(lastStringArg(args.agent));
  if (refresh === 'always' || args.taskId || args.conditions || args.resume || args.fallback) {
    throw new Error('Remote read-only context cannot refresh files, open a task ledger or claim a fallback budget.');
  }
  const query = task?.slice(0, 512) || '*';
  const { projectId, entries } = await reader.search(query, 'thorough', 3, !task || !normalizeMemoryBrowseQuery(query));
  const ids = entries.map(row => row.id);
  const documents = ids.length ? (await reader.detail(ids)).documents : [];
  const result = projectRemoteContext({
    project: project(projectId), documents, task, agent, refresh,
    elapsedMs: Date.now() - startedAt, queryTruncated: !!task && task.length > query.length,
  });
  emitResult(args.briefJson ? result.bounded : result.detailed, result.text, !!args.json || !!args.briefJson);
}
