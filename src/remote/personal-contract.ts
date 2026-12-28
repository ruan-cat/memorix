import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import {
  LONG_TERM_MEMORY_KINDS, LONG_TERM_MEMORY_PORTABILITIES, LONG_TERM_MEMORY_STATES,
} from '../memory/long-term-types.js';
import { operationIdSchema } from './operation.js';
import { validRepositoryPath } from './origin.js';

const id = z.uuid();
const text = (max: number) => z.string().min(1).max(max).regex(/^[^\0]+$/);
const kind = z.enum(LONG_TERM_MEMORY_KINDS);
const portability = z.enum(LONG_TERM_MEMORY_PORTABILITIES);
const state = z.enum(LONG_TERM_MEMORY_STATES);
const terms = z.array(text(500)).max(40);
const fields = {
  scope: z.literal('user'), kind, portability, title: text(500), content: text(12_000),
  facts: terms, tags: terms, applicability: text(1000).optional(),
};
const key = { operationId: operationIdSchema };
const audit = { agent: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/).optional() };
const transition = { ...key, ...audit, id, reason: text(1000) };
const actions = ['add', 'replace', 'qualify', 'approve', 'archive', 'supersede'] as const;

// Both MCP SDKs require an object schema. The same strict per-action schema is
// then checked in the CLI and on the server. No principal is accepted as input.
export const personalInput = z.strictObject({
  action: z.enum(['capabilities', 'list', 'show', 'operation', ...actions]),
  ...z.object({ ...fields, ...transition, supersededBy: id }).partial().shape,
  all: z.boolean().optional(), limit: z.int().min(1).max(100).optional(), activeOnly: z.boolean().optional(),
});
export const personalRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('capabilities') }),
  z.strictObject({ action: z.literal('list'), all: z.boolean().default(false), limit: z.int().min(1).max(100).default(50) }),
  z.strictObject({ action: z.literal('show'), id, activeOnly: z.boolean().default(false) }),
  z.strictObject({ action: z.literal('operation'), ...key }),
  z.strictObject({ action: z.literal('add'), ...key, ...audit, ...fields, facts: terms.default([]), tags: terms.default([]) }),
  z.strictObject({ action: z.literal('replace'), ...transition, ...fields, facts: terms.default([]), tags: terms.default([]) }),
  z.strictObject({ action: z.enum(['qualify', 'approve', 'archive']), ...transition }),
  z.strictObject({ action: z.literal('supersede'), ...transition, supersededBy: id }),
]);
export type PersonalRequest = z.infer<typeof personalRequest>;
export type PersonalMutation = Extract<PersonalRequest, { action: typeof actions[number] }>;

// Hash only the validated intent. An agent label is an audit hint, never a
// principal or a reason to change the identity of a retry.
export function personalDigest({ agent: _hint, ...intent }: PersonalMutation): string {
  return createHash('sha256').update(JSON.stringify(intent)).digest('hex');
}

export const personalReceipt = z.strictObject({
  ...key, ...audit, action: z.enum(actions), id, state, committedAt: z.iso.datetime(),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/), replaces: id.optional(),
}).refine(receipt => receipt.action === 'replace'
  ? !!receipt.replaces && receipt.replaces !== receipt.id && receipt.state === 'qualified'
  : receipt.replaces === undefined);
const entry = {
  memory: z.strictObject({
    ...fields, id, state, createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
    origin: z.literal('manual'), supersededBy: id.optional(),
  }),
  evidence: z.array(z.strictObject({
    kind: z.literal('user'), relation: z.literal('user-confirmed'), createdAt: z.iso.datetime(),
  })).length(1),
};
const event = z.strictObject({
  kind: z.enum(['created', 'qualified', 'approved', 'superseded', 'archived']),
  fromState: state.optional(), toState: state, detail: text(1000).optional(), createdAt: z.iso.datetime(),
});
const success = {
  ok: z.literal(true), projectId: z.string().refine(validRepositoryPath),
  personal: z.strictObject({
    version: z.literal(1), read: z.literal(true), write: z.boolean(), context: z.literal(false),
    binding: z.string().regex(/^[a-f0-9]{64}$/),
  }),
};
export const personalFailure = z.strictObject({
  ok: z.literal(false),
  code: z.enum(['forbidden', 'invalid_request', 'not_found', 'conflict', 'invalid_transition', 'unsupported', 'storage_error']),
});
export const personalResult = z.discriminatedUnion('action', [
  z.strictObject({ ...success, action: z.literal('capabilities') }),
  z.strictObject({ ...success, action: z.literal('list'), memories: z.array(z.strictObject(entry)).max(100) }),
  z.strictObject({ ...success, action: z.literal('show'), ...entry, events: z.array(event) }),
  z.strictObject({ ...success, action: z.literal('operation'), receipt: personalReceipt, replayed: z.literal(true) }),
  z.strictObject({ ...success, action: z.enum(actions), ...entry, receipt: personalReceipt, replayed: z.boolean() }),
]).or(personalFailure);
export type PersonalResult = z.infer<typeof personalResult>;
