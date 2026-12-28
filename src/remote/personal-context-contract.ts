import { z } from 'zod/v4';
import { LONG_TERM_MEMORY_KINDS, LONG_TERM_MEMORY_PORTABILITIES } from '../memory/long-term-types.js';
import { validRepositoryPath } from './origin.js';
import { personalFailure } from './personal-contract.js';

// Never discard the end of a task. A trailing exception can change eligibility.
export const personalContextInput = z.strictObject({ task: z.string().max(4096).regex(/^[^\0]*$/) });
const count = z.int().nonnegative();
export const personalReference = 'Read ref for the complete preference and its conditions.';
const item = z.strictObject({
  id: z.uuid(), kind: z.enum(LONG_TERM_MEMORY_KINDS), scope: z.literal('user'),
  portability: z.enum(LONG_TERM_MEMORY_PORTABILITIES), state: z.enum(['qualified', 'approved']),
  referenceOnly: z.literal(true).optional(),
  title: z.string().min(1).max(500), summary: z.string().min(1).max(1600), reason: z.string().min(1).max(512),
}).refine(value => !!value.referenceOnly === (value.summary === personalReference));
export const personalSelection = z.strictObject({
  items: z.array(item).max(3),
  diagnostics: z.strictObject({
    status: z.enum(['idle', 'empty', 'lexical']), eligible: count, lexical: count, belowThreshold: z.literal(0),
    truncated: count, selected: count, suppressed: count,
  }),
}).refine(({ items, diagnostics: d }) => {
  return items.length === d.selected && new Set(items.map(i => i.id)).size === d.selected &&
    d.selected === Math.min(3, d.lexical) && d.lexical === d.selected + d.truncated && d.suppressed + d.lexical === d.eligible &&
    (d.status === 'lexical' ? d.eligible > 0 : d.eligible === 0);
});
export type PersonalSelection = z.infer<typeof personalSelection>;

export const personalContextResult = z.strictObject({
  ok: z.literal(true), projectId: z.string().refine(validRepositoryPath), task: personalContextInput.shape.task,
  personal: z.strictObject({
    version: z.literal(1), read: z.literal(true), write: z.boolean(), context: z.literal(true),
    binding: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  selection: personalSelection,
}).refine(({ task, selection }) => (!task.trim()) === (selection.diagnostics.status === 'idle')).or(personalFailure);
export type PersonalContextResult = z.infer<typeof personalContextResult>;
