import { parseArgs } from 'node:util';

/** Parse only the explicit remote personal long-term command contract. */
export function buildPersonalRequest(raw: string[]): Record<string, unknown> {
  const { values, positionals, tokens } = parseArgs({
    args: raw,
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      json: { type: 'boolean' },
      all: { type: 'boolean' },
      limit: { type: 'string' },
      id: { type: 'string' },
      scope: { type: 'string' },
      kind: { type: 'string' },
      portability: { type: 'string' },
      text: { type: 'string' },
      title: { type: 'string' },
      facts: { type: 'string' },
      tags: { type: 'string' },
      applicability: { type: 'string' },
      reason: { type: 'string' },
      supersededBy: { type: 'string' },
      'superseded-by': { type: 'string' },
      operationId: { type: 'string' },
      'operation-id': { type: 'string' },
    },
  });

  const aliases: Record<string, string> = { 'operation-id': 'operationId', 'superseded-by': 'supersededBy' };
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    const name = aliases[token.name] ?? token.name;
    if (seen.has(name)) throw new Error(`Duplicate option: ${name}`);
    seen.add(name);
  }
  const action = positionals.shift() ?? 'list';
  const creation = ['json', 'scope', 'kind', 'portability', 'text', 'title', 'facts', 'tags', 'applicability', 'operationId'];
  const allowed: Record<string, string[]> = {
    list: ['json', 'all', 'limit'],
    show: ['json', 'id'],
    capabilities: ['json'],
    add: creation,
    replace: [...creation, 'id', 'reason'],
    qualify: ['json', 'id', 'reason', 'operationId'],
    approve: ['json', 'id', 'reason', 'operationId'],
    archive: ['json', 'id', 'reason', 'operationId'],
    supersede: ['json', 'id', 'reason', 'supersededBy', 'operationId'],
    operation: ['json', 'operationId'],
  };
  if (!Object.hasOwn(allowed, action)) throw new Error(`Unsupported personal action: ${action}`);
  for (const name of seen) {
    if (!allowed[action].includes(name)) throw new Error(`Unsupported option for ${action}: ${name}`);
  }
  const string = (value: string | undefined, name: string): string | undefined => {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (!trimmed) throw new Error(`${name} must not be empty`);
    return trimmed;
  };
  const required = (value: string | undefined, name: string): string => {
    const result = string(value, name);
    if (result === undefined) throw new Error(`${name} is required`);
    return result;
  };
  const operationId = string(values.operationId ?? values['operation-id'], 'operation-id');
  if (operationId !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(operationId)) {
    throw new Error('Invalid operation-id');
  }
  const operation = operationId === undefined ? {} : { operationId };
  const noPositionals = () => {
    if (positionals.length) throw new Error(`Unexpected positional argument for ${action}`);
  };
  const id = () => {
    if (positionals.length > 1 || (values.id !== undefined && positionals.length)) {
      throw new Error('Provide exactly one ID');
    }
    return required(values.id ?? positionals[0], 'id');
  };

  if (action === 'list') {
    noPositionals();
    const value = string(values.limit, 'limit');
    if (value !== undefined && !/^\d+$/.test(value)) throw new Error('Invalid limit');
    const limit = value === undefined ? 50 : Number(value);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Limit must be between 1 and 100');
    return { action, all: !!values.all, limit };
  }
  if (action === 'show') {
    const ref = id();
    const stripped = ref.replace(/^durable:/i, '');
    if (!stripped) throw new Error('id is required');
    return { action, id: stripped, activeOnly: ref !== stripped };
  }
  if (action === 'capabilities' || action === 'operation') {
    noPositionals();
    return { action, ...operation };
  }
  if (action === 'add' || action === 'replace') {
    const change = action === 'replace' ? { id: required(values.id, 'id'), reason: required(values.reason, 'reason') } : {};
    if (values.text !== undefined && positionals.length) throw new Error('Provide text in exactly one form');
    const content = required(values.text ?? positionals.join(' '), 'text');
    const scope = required(values.scope, 'scope').toLowerCase();
    if (scope !== 'user') throw new Error('Only user scope is supported');
    const kind = (string(values.kind, 'kind') ?? 'semantic').toLowerCase();
    if (!['episodic', 'semantic', 'procedural'].includes(kind)) throw new Error('Invalid kind');
    const portability = (string(values.portability, 'portability') ?? 'project-bound').toLowerCase();
    if (!['project-bound', 'portable'].includes(portability)) throw new Error('Invalid portability');
    const title = string(values.title, 'title') ?? content.slice(0, 100);
    const list = (value: string | undefined, name: string) => {
      const text = string(value, name);
      return text === undefined ? [] : text.split(',').map(item => item.trim()).filter(Boolean);
    };
    const applicability = string(values.applicability, 'applicability');
    return { action, ...change, scope, kind, portability, content, title, facts: list(values.facts, 'facts'),
      tags: list(values.tags, 'tags'), ...(applicability === undefined ? {} : { applicability }), ...operation };
  }
  const memoryId = id();
  const reason = required(values.reason, 'reason');
  if (action === 'supersede') {
    const supersededBy = required(values.supersededBy ?? values['superseded-by'], 'superseded-by');
    return { action, id: memoryId, reason, supersededBy, ...operation };
  }
  return { action, id: memoryId, reason, ...operation };
}
