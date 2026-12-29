import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { hookScope, pendingHook, releaseHook, reserveHook } from '../../src/cli/remote-hook-pending.js';

const homes: string[] = [];
function home() {
  const dir = mkdtempSync(join(tmpdir(), 'memorix-hook-pending-'));
  homes.push(dir);
  mkdirSync(join(dir, '.memorix'), { mode: 0o700 });
  return dir;
}
afterEach(() => { for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('reserves one idempotent marker scoped by endpoint, origin and credential without storing secrets', () => {
  const dir = home();
  const scope = hookScope('https://example.invalid', 'origin-a', 'private-credential');
  const otherProject = hookScope('https://example.invalid', 'origin-b', 'private-credential');
  const otherCredential = hookScope('https://example.invalid', 'origin-a', 'different-credential');
  expect(new Set([scope, otherProject, otherCredential]).size).toBe(3);
  expect(pendingHook(scope, 'npm-test', dir)).toBe(false);
  reserveHook(scope, 'npm-test', dir);
  reserveHook(scope, 'npm-test', dir);
  expect(pendingHook(scope, 'npm-test', dir)).toBe(true);
  expect(pendingHook(otherProject, 'npm-test', dir)).toBe(false);
  expect(pendingHook(otherCredential, 'npm-test', dir)).toBe(false);
  const root = join(dir, '.memorix', 'remote-hook-pending');
  expect(readdirSync(root)).toHaveLength(1);
  const slot = join(root, readdirSync(root)[0]);
  const body = readFileSync(join(slot, readdirSync(slot)[0]), 'utf8');
  expect(body).not.toContain('private-credential');
  expect(body).not.toContain('example.invalid');
  expect(body).not.toContain('origin-a');
  releaseHook(scope, 'npm-test', dir);
  releaseHook(scope, 'npm-test', dir);
  expect(pendingHook(scope, 'npm-test', dir)).toBe(false);
});

it('bounds all scopes and preserves unrelated slots on release', () => {
  const dir = home();
  const scopes = Array.from({ length: 17 }, (_, i) => hookScope('endpoint', 'origin-' + i, 'credential'));
  for (const scope of scopes.slice(0, 16)) reserveHook(scope, 'pnpm-build', dir);
  expect(() => reserveHook(scopes[16], 'pnpm-build', dir)).toThrow();
  reserveHook(scopes[0], 'pnpm-build', dir);
  releaseHook(scopes[0], 'pnpm-build', dir);
  expect(pendingHook(scopes[1], 'pnpm-build', dir)).toBe(true);
  reserveHook(scopes[16], 'pnpm-build', dir);
});

it('rejects invalid recipes and unexpected or malformed marker contents', () => {
  const dir = home(), scope = hookScope('endpoint', 'origin', 'credential');
  expect(() => reserveHook(scope, 'rm -rf /', dir)).toThrow();
  reserveHook(scope, 'npm-test', dir);
  const root = join(dir, '.memorix', 'remote-hook-pending');
  writeFileSync(join(root, 'unexpected'), 'unsafe');
  expect(() => pendingHook(scope, 'npm-test', dir)).toThrow();
  expect(() => releaseHook(scope, 'npm-test', dir)).toThrow();
});

it('can use the remaining slots after a release stops between unlink and rmdir', () => {
  const dir = home(), scope = hookScope('endpoint', 'origin', 'credential');
  const root = join(dir, '.memorix', 'remote-hook-pending');
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(join(root, 'slot-00'), { mode: 0o700 });
  reserveHook(scope, 'pnpm-build', dir);
  expect(pendingHook(scope, 'pnpm-build', dir)).toBe(true);
  expect(readdirSync(root)).not.toContain('.lock');
  releaseHook(scope, 'pnpm-build', dir);
  expect(pendingHook(scope, 'pnpm-build', dir)).toBe(false);
});

it.skipIf(process.platform === 'win32')('rejects a symlink in place of a slot', () => {
  const dir = home(), scope = hookScope('endpoint', 'origin', 'credential');
  const root = join(dir, '.memorix', 'remote-hook-pending');
  mkdirSync(root, { mode: 0o700 });
  symlinkSync(dir, join(root, 'slot-00'));
  expect(() => reserveHook(scope, 'npm-test', dir)).toThrow();
});
