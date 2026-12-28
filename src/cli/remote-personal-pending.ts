import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { effectiveHomeDirectory } from '../project/launch-root.js';
import { operationIdSchema } from '../remote/operation.js';
import { personalDigest, type PersonalMutation } from '../remote/personal-contract.js';

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const marker = z.strictObject({ version: z.literal(1), scope: hex, operationId: operationIdSchema, requestHash: hex });
export type PendingPersonal = z.infer<typeof marker> & { directory: string; file: string };
const invalid = () => new Error('Personal operation needs recovery.');

export function personalScope(endpoint: string, binding: string, projectId: string) {
  return createHash('sha256').update(JSON.stringify([endpoint, binding, projectId])).digest('hex');
}

// The profile holds only opaque operation IDs and fingerprints. A device key,
// memory, reason or actor label must never be copied here.
function pendingRoot(create: boolean) {
  const profile = join(effectiveHomeDirectory(), '.memorix');
  if (!lstatSync(profile).isDirectory()) throw invalid();
  const root = join(profile, 'remote-personal-pending');
  if (create) mkdirSync(root, { mode: 0o700, recursive: true });
  const info = lstatSync(root, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077))) throw invalid();
  return root;
}

function load(directory: string): PendingPersonal | undefined {
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory()) throw invalid();
  const names = readdirSync(directory);
  if (names.length !== 1 || !z.uuid().safeParse(names[0]).success) throw invalid();
  const file = join(directory, names[0]);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 || (process.platform !== 'win32' && (stat.mode & 0o177))) throw invalid();
  return { ...marker.parse(JSON.parse(readFileSync(file, 'utf8'))), directory, file };
}

export function findPending(scope: string, operationId?: string): PendingPersonal | undefined {
  const root = pendingRoot(false);
  if (!root) return;
  const matches: PendingPersonal[] = [];
  for (const name of readdirSync(root)) {
    if (!hex.safeParse(name).success) continue;
    const item = load(join(root, name));
    if (item && item.scope === scope && (!operationId || item.operationId === operationId)) matches.push(item);
  }
  if (matches.length > 1) throw invalid();
  return matches[0];
}

export function reservePersonal(scope: string, request: PersonalMutation, explicit: boolean) {
  const root = pendingRoot(true)!;
  // Different requests can proceed concurrently. Identical retries must match
  // the previous endpoint, project and verified user, even after key rotation.
  const directory = join(root, personalDigest({ ...request, operationId: 'intent-v1' }));
  let existing = load(directory);
  if (!existing) {
    const stage = join(root, randomUUID());
    const nonce = randomUUID();
    const data = { version: 1, scope, operationId: request.operationId, requestHash: personalDigest(request) } as const;
    mkdirSync(stage, { mode: 0o700 });
    try {
      writeFileSync(join(stage, nonce), JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true });
      // A non-empty destination cannot be replaced. Only a complete marker
      // becomes visible, and a racing writer must use the winning ID.
      renameSync(stage, directory);
      return { request, pending: { ...data, directory, file: join(directory, nonce) }, resumed: false };
    } catch (error) {
      try { unlinkSync(join(stage, nonce)); } catch { /* May not have been created. */ }
      rmdirSync(stage);
      existing = load(directory);
      if (!existing) throw error;
    }
  }
  if (existing.scope !== scope || (explicit && existing.operationId !== request.operationId)) throw invalid();
  const retry = { ...request, operationId: existing.operationId };
  if (personalDigest(retry) !== existing.requestHash) throw invalid();
  return { request: retry, pending: existing, resumed: true };
}

// A late acknowledgement can remove only its exact nonce. It cannot remove a
// later operation even if the user intentionally adds identical content again.
export function releasePersonal(item: PendingPersonal): boolean {
  try {
    unlinkSync(item.file);
    rmdirSync(item.directory);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
