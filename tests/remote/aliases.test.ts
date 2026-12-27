import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { acceptsRemoteAliasState } from '../../src/remote/aliases.js';

it('checks the live registry and never follows a legacy alias into another project', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mx-alias-'));
  const file = join(dir, '.project-aliases.json');
  const id = 'library/catalog';
  const origin = 'https://atlas.example.invalid/library/catalog';
  const group = { canonical: id, aliases: [id], rootPaths: [] };
  const other = { canonical: 'archive/catalog', aliases: ['archive/catalog'], rootPaths: [] };
  const check = () => acceptsRemoteAliasState(dir, id, origin);
  const set = (...groups: unknown[]) => writeFileSync(file, JSON.stringify({ version: 1, groups }));
  try {
    expect(check()).toBe(true);
    set({ ...group, gitRemote: 'git@atlas.example.invalid:library/catalog.git' }, other);
    expect(check()).toBe(true);
    for (const value of [
      { ...group, identityVerified: false },
      { ...group, aliases: [id, other.canonical] },
      { ...other, aliases: [id, other.canonical], identityVerified: true },
      { ...group, gitRemote: 'https://harbor.example.invalid/library/catalog' },
      { ...other, gitRemote: origin },
      { canonical: id },
    ]) {
      set(value);
      expect(check()).toBe(false);
    }
    set(group, group);
    expect(check()).toBe(false);
    writeFileSync(file, '{');
    expect(check()).toBe(false);
    set(group);
    expect(check()).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
