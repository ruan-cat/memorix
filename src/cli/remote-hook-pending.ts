import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { effectiveHomeDirectory } from '../project/launch-root.js';
import { verificationRecipes } from '../remote/operation.js';

const invalid = () => new Error('Hook pending markers are unavailable or unsafe.');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hex = /^[a-f0-9]{64}$/;

export function hookScope(endpoint: string, canonicalOrigin: string, credential: string): string {
  return hash(['memorix-hook-scope-v1', endpoint, canonicalOrigin, credential]);
}

function identity(scope: string, recipe: string): string {
  if (!hex.test(scope) || !Object.hasOwn(verificationRecipes, recipe)) throw invalid();
  return hash(['memorix-hook-marker-v1', scope, recipe]);
}

function directory(path: string, create: boolean, privateMode: boolean): boolean {
  let stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    stat = lstatSync(path, { throwIfNoEntry: false });
  }
  if (!stat) return false;
  if (!stat.isDirectory() || (privateMode && process.platform !== 'win32' && (stat.mode & 0o077))) throw invalid();
  return true;
}

function rootFor(home: string, create: boolean): string | undefined {
  const profile = join(home, '.memorix');
  if (!directory(profile, create, false)) return;
  const root = join(profile, 'remote-hook-pending');
  return directory(root, create, true) ? root : undefined;
}

type Marker = { slot: string; file: string; key: string };
function readMarkers(root: string): Marker[] {
  const result: Marker[] = [];
  for (const name of readdirSync(root)) {
    if (!/^slot-(?:0[0-9]|1[0-5])$/.test(name)) throw invalid();
    const slot = join(root, name);
    if (!directory(slot, false, true)) continue;
    const names = readdirSync(slot);
    // Removing the nonce completes acknowledgement. A crash may leave the empty slot.
    if (!names.length) continue;
    if (names.length !== 1 || !uuid.test(names[0])) throw invalid();
    const file = join(slot, names[0]), stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 || (process.platform !== 'win32' && (stat.mode & 0o177))) throw invalid();
    let value: unknown;
    try { value = JSON.parse(readFileSync(file, 'utf8')); } catch { throw invalid(); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    const marker = value as Record<string, unknown>;
    if (Object.keys(marker).sort().join(',') !== 'key,version' || marker.version !== 1 || typeof marker.key !== 'string' || !hex.test(marker.key)) throw invalid();
    result.push({ slot, file, key: marker.key });
  }
  return result;
}

export function pendingHook(scope: string, recipe: string, home = effectiveHomeDirectory()): boolean {
  const key = identity(scope, recipe), root = rootFor(home, false);
  return !!root && readMarkers(root).some(item => item.key === key);
}

export function reserveHook(scope: string, recipe: string, home = effectiveHomeDirectory()): void {
  const key = identity(scope, recipe), root = rootFor(home, true)!;
  // Atomic directory installation cannot replace a non-empty slot. A process
  // exiting at any point holds no lock over this or another device's queue.
  for (let attempt = 0; attempt < 16; attempt++) {
    const markers = readMarkers(root);
    if (markers.some(item => item.key === key)) return;
    const occupied = new Set(markers.map(item => item.slot));
    const slot = Array.from({ length: 16 }, (_, i) => join(root, 'slot-' + String(i).padStart(2, '0')))
      .find(path => !occupied.has(path));
    if (!slot) throw invalid();
    const stage = join(home, '.memorix', 'hook-stage-' + randomUUID());
    const file = join(stage, randomUUID());
    mkdirSync(stage, { mode: 0o700 });
    try {
      writeFileSync(file, JSON.stringify({ version: 1, key }), { flag: 'wx', mode: 0o600, flush: true });
      if (process.platform === 'win32' && directory(slot, false, true) && !readdirSync(slot).length) rmdirSync(slot);
      renameSync(stage, slot);
      return;
    } catch (error) {
      try { unlinkSync(file); } catch { /* The write may not have created a file. */ }
      rmdirSync(stage);
      if (!directory(slot, false, true) || !readdirSync(slot).length) throw error;
    }
  }
  throw invalid();
}

export function releaseHook(scope: string, recipe: string, home = effectiveHomeDirectory()): void {
  const key = identity(scope, recipe), root = rootFor(home, false);
  if (!root) return;
  for (const marker of readMarkers(root)) {
    if (marker.key !== key) continue;
    try {
      // A delayed acknowledgement cannot unlink a replacement nonce.
      unlinkSync(marker.file);
      rmdirSync(marker.slot);
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
}
