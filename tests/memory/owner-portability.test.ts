import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveLocalMemoryOwner } from '../../src/memory/owner.js';

let root: string;
let originalOwner: string | undefined;

beforeEach(async () => {
  originalOwner = process.env.MEMORIX_USER_ID;
  delete process.env.MEMORIX_USER_ID;
  root = await mkdtemp(path.join(tmpdir(), 'memorix-owner-contract-'));
});

afterEach(async () => {
  if (originalOwner === undefined) delete process.env.MEMORIX_USER_ID;
  else process.env.MEMORIX_USER_ID = originalOwner;
  if (root) await rm(root, { recursive: true, force: true });
});

describe('local memory owner across isolated devices', () => {
  it('keeps read-only uninitialized devices empty, persists separate owners, and reloads them', async () => {
    const a = path.join(root, 'device-a', 'data');
    const b = path.join(root, 'device-b', 'custom');
    const empty = path.join(root, 'device-c', 'data');

    for (const dir of [a, b, empty]) expect(await resolveLocalMemoryOwner(dir)).toBeUndefined();
    expect(await readdir(root)).toEqual([]);

    const first = await resolveLocalMemoryOwner(a, { create: true });
    const second = await resolveLocalMemoryOwner(b, { create: true });
    expect(first).toMatchObject({ id: expect.stringMatching(/^local-/), source: 'local-file' });
    expect(second).toMatchObject({ id: expect.stringMatching(/^local-/), source: 'local-file' });
    expect(first!.id).not.toBe(second!.id);
    expect(await resolveLocalMemoryOwner(a, { create: true })).toEqual(first);
    expect(await resolveLocalMemoryOwner(b, { create: true })).toEqual(second);
    expect(JSON.parse(await readFile(path.join(root, 'device-a', 'memorix-user.json'), 'utf8')).id).toBe(first!.id);
    expect(JSON.parse(await readFile(path.join(b, 'memorix-user.json'), 'utf8')).id).toBe(second!.id);

    vi.resetModules();
    const reloaded = await import('../../src/memory/owner.js');
    expect(await reloaded.resolveLocalMemoryOwner(a)).toEqual(first);
    expect(await reloaded.resolveLocalMemoryOwner(b)).toEqual(second);
    expect(await reloaded.resolveLocalMemoryOwner(empty)).toBeUndefined();

    const moduleUrl = new URL('../../src/memory/owner.ts', import.meta.url).href;
    const script = `const { resolveLocalMemoryOwner } = await import(process.argv[1]);
      console.log(JSON.stringify(await Promise.all(process.argv.slice(2).map(dir => resolveLocalMemoryOwner(dir)))));`;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script, moduleUrl, a, b, empty]);
    expect(JSON.parse(stdout)).toEqual([first, second, null]);
  });

  it('uses an explicit owner on both devices without replacing their local owners', async () => {
    const a = path.join(root, 'device-a', 'data');
    const b = path.join(root, 'device-b', 'custom');
    const first = await resolveLocalMemoryOwner(a, { create: true });
    const second = await resolveLocalMemoryOwner(b, { create: true });
    process.env.MEMORIX_USER_ID = '  synthetic-user-123  ';
    const explicit = { id: 'synthetic-user-123', source: 'environment' };
    expect(await resolveLocalMemoryOwner(a)).toEqual(explicit);
    expect(await resolveLocalMemoryOwner(b, { create: true })).toEqual(explicit);
    delete process.env.MEMORIX_USER_ID;
    expect(await resolveLocalMemoryOwner(a)).toEqual(first);
    expect(await resolveLocalMemoryOwner(b)).toEqual(second);
  });

  it('does not treat invalid environment values as an owner', async () => {
    const a = path.join(root, 'device-a', 'data');
    const empty = path.join(root, 'device-c', 'custom');
    const local = await resolveLocalMemoryOwner(a, { create: true });
    for (const invalid of [' ', 'ab', 'invalid owner', 'x'.repeat(161)]) {
      process.env.MEMORIX_USER_ID = invalid;
      expect(await resolveLocalMemoryOwner(a)).toEqual(local);
      expect(await resolveLocalMemoryOwner(empty)).toBeUndefined();
    }
  });

  it('uses a configured identity even for a fresh read-only profile', async () => {
    const dir = path.join(root, 'device-c', 'data');
    process.env.MEMORIX_USER_ID = 'synthetic-person';
    expect(await resolveLocalMemoryOwner(dir)).toEqual({ id: 'synthetic-person', source: 'environment' });
    expect(await readdir(root)).toEqual([]);
    delete process.env.MEMORIX_USER_ID;
    expect(await resolveLocalMemoryOwner(dir)).toBeUndefined();
  });
});
