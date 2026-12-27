import { randomUUID } from 'node:crypto';
import { sanitizeCredentials } from '../memory/secret-filter.js';
import { suggestTopicKey } from '../memory/observations.js';
import { validateTopicKey } from '../memory/topic-detail.js';
import { coerceObservationType } from './commands/operator-shared.js';
import { operationIdSchema, type RemoteOperation } from '../remote/operation.js';

export function buildRemoteOperation(action: string, args: Record<string, unknown>, positional: string[]): RemoteOperation {
  const get = (camel: string, kebab = camel): unknown => {
    const a = args[camel];
    const b = args[kebab];
    if (camel !== kebab && a != null && b != null && a !== b) throw new Error(`Conflicting ${kebab}`);
    return a ?? b;
  };
  const string = (value: unknown): string | undefined => {
    if (value == null) return undefined;
    if (typeof value !== 'string') throw new Error('Expected a single string argument');
    return value.trim();
  };
  const common = ['_', 'json', 'cwd', 'as', 'operationId', 'operation-id', 'expectedRevision', 'expected-revision'];
  const allowed = action === 'store'
    ? [...common, 'text', 'title', 'entity', 'type', 'topicKey', 'topic-key', 'facts', 'concepts', 'visibility', 'scope', 'dryRun', 'dry-run']
    : action === 'resolve' || action === 'archive'
      ? [...common, 'id', 'ids', 'status', 'scope', 'visibility', 'dryRun', 'dry-run']
      : action === 'operation' ? common : [];
  if (!allowed.length) throw new Error('Unsupported remote action');
  for (const [key, value] of Object.entries(args)) {
    if (!allowed.includes(key) && value !== undefined && value !== null && value !== false) throw new Error(`Unsupported remote argument: ${key}`);
  }
  for (const key of ['scope', 'visibility']) {
    const value = string(args[key]);
    if (value !== undefined && value !== 'project') throw new Error('Only project scope is supported');
  }
  const suppliedId = string(get('operationId', 'operation-id'));
  if (action === 'operation' && !suppliedId) throw new Error('operation-id is required');
  const operationId = suppliedId ?? randomUUID();
  if (!operationIdSchema.safeParse(operationId).success) throw new Error('Invalid operation-id');
  const revisionText = string(get('expectedRevision', 'expected-revision'));
  let expectedRevision: number | undefined;
  if (revisionText !== undefined) {
    if (!/^(0|[1-9]\d*)$/.test(revisionText) || !Number.isSafeInteger(Number(revisionText))) throw new Error('Invalid expected-revision');
    expectedRevision = Number(revisionText);
  }
  const revision = expectedRevision === undefined ? {} : { expectedRevision };
  if (action === 'operation') {
    if (positional.length || expectedRevision !== undefined) throw new Error('Unsupported lookup arguments');
    return { action: 'lookup', operationId };
  }
  const dryRun = get('dryRun', 'dry-run');
  if (dryRun !== undefined && typeof dryRun !== 'boolean') throw new Error('Invalid dry-run');
  if (action === 'store') {
    if (dryRun) throw new Error('Store dry-run is unsupported');
    const clean = (value: string) => sanitizeCredentials(value).trim();
    const narrative = clean(string(args.text) || positional.join(' ').trim());
    if (!narrative) throw new Error('text is required');
    const title = clean(string(args.title) || narrative.slice(0, 80));
    const entityName = clean(string(args.entity) || 'general');
    const type = coerceObservationType(string(args.type));
    if (type === 'probe') throw new Error('Probes cannot be stored remotely.');
    const rawTopic = get('topicKey', 'topic-key');
    const topicKey = rawTopic == null ? suggestTopicKey(type, title) : validateTopicKey(string(rawTopic) ?? '');
    if (!title || !entityName || !topicKey) throw new Error('A title, entity and topic key are required');
    const list = (value: unknown) => {
      const text = string(value);
      return text ? text.split(',').map(clean).filter(Boolean) : [];
    };
    return { action: 'store', operationId, ...revision, title, narrative, entityName, type, topicKey, facts: list(args.facts), concepts: list(args.concepts) };
  }
  const status = string(args.status);
  if (status !== undefined && status !== 'resolved' && status !== 'archived') throw new Error('Unsupported status');
  if (action === 'archive' && status !== undefined && status !== 'archived') throw new Error('Conflicting status');
  const idSources = [string(args.ids), string(args.id), positional.length ? positional.join(',') : undefined].filter(value => value !== undefined);
  if (idSources.length !== 1) throw new Error('Provide IDs in exactly one form');
  const idValue = idSources[0] ?? '';
  const pieces = idValue.split(',').map(value => value.trim());
  if (!idValue || pieces.some(value => !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))) throw new Error('Invalid observation IDs');
  const ids = pieces.map(Number);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate observation IDs');
  return { action: action === 'archive' || status === 'archived' ? 'archive' : 'resolve', operationId, ids, ...revision, ...(dryRun ? { dryRun: true } : {}) };
}
