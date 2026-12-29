import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import { OBSERVATION_ICONS, type ObservationType } from '../types.js';
import { validRepositoryPath } from './origin.js';

export const operationIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const key = { operationId: operationIdSchema };
export const verificationRecipes = {
  'npm-test': 'npm test', 'npm-build': 'npm run build',
  'pnpm-test': 'pnpm run test', 'pnpm-build': 'pnpm run build',
} as const;
export type VerificationRecipe = keyof typeof verificationRecipes;
const recipe = z.enum(Object.keys(verificationRecipes) as VerificationRecipe[]);
// One observation per project and recipe, even across sessions and devices.
export function captureRequest(recipe: VerificationRecipe) {
  return { action: 'capture' as const, recipe, operationId: 'hook-verification-v1-' + recipe };
}
const id = z.int().positive();
const text = (max: number) => z.string().min(1).max(max).regex(/^[^\0]+$/);
const fields = {
  title: text(1024), narrative: text(32768), entityName: text(256),
  type: z.enum((Object.keys(OBSERVATION_ICONS) as ObservationType[]).filter(type => type !== 'probe')),
  topicKey: text(512), facts: z.array(text(2048)).max(128), concepts: z.array(text(512)).max(128),
};
const check = { expectedRevision: z.int().nonnegative().optional() };
const ids = z.array(id).min(1).max(100);
const transition = { ...key, ...check, ids, dryRun: z.boolean().optional() };

// MCP tools require a top-level object. Validate the exact per-action shape on both ends.
export const operationInput = z.strictObject({
  ...key, action: z.enum(['store', 'resolve', 'archive', 'lookup', 'capture']), recipe: recipe.optional(), ...check,
  ...z.object(fields).partial().shape, ids: ids.optional(), dryRun: z.boolean().optional(),
});
export const operationSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('store'), ...key, ...check, ...fields }),
  z.strictObject({ action: z.enum(['resolve', 'archive']), ...transition }),
  z.strictObject({ action: z.literal('lookup'), ...key }),
  z.strictObject({ action: z.literal('capture'), ...key, recipe })
    .refine(input => input.operationId === captureRequest(input.recipe).operationId),
]);
export type RemoteOperation = z.infer<typeof operationSchema>;
export type Mutation = Exclude<RemoteOperation, { action: 'lookup' }>;

// Hash only the validated, fixed-order shape. The same key accepts no other payload.
export function operationDigest(request: Mutation): string {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

const change = z.strictObject({
  id, revisionCount: id, status: z.enum(['active', 'resolved', 'archived']),
  changed: z.boolean(), createdAt: z.string().min(1), updatedAt: z.string().min(1),
  historyRemoved: z.int().nonnegative(),
});
export const receiptSchema = z.strictObject({
  ...key, action: z.enum(['store', 'resolve', 'archive', 'capture']), committedAt: z.string().min(1),
  changes: z.array(change).min(1).max(100),
  retention: z.strictObject({
    currentBody: z.literal('retained'), topicHistory: z.enum(['bounded', 'cleared-on-transition']),
    expiresAt: z.null(), remoteRestore: z.literal(false), physicalDelete: z.literal(false),
  }),
});
export type RemoteReceipt = z.infer<typeof receiptSchema>;
const projectId = z.string().refine(validRepositoryPath);
export const operationResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), projectId, receipt: receiptSchema, replayed: z.boolean() }),
  z.strictObject({
    ok: z.literal(true), projectId, dryRun: z.literal(true), wouldResolve: z.array(id), unavailableIds: z.array(id),
  }),
  z.strictObject({ ok: z.literal(false), code: z.enum([
    'forbidden', 'not_found', 'revision_conflict', 'operation_conflict', 'unavailable', 'invalid_request', 'storage_error',
  ]) }),
]);
export type RemoteOperationResult = z.infer<typeof operationResultSchema>;
