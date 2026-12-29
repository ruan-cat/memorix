import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readRemoteProfile } from '../../src/cli/remote-profile.js';

describe('remote hook profile', () => {
  let home: string;
  let dir: string;
  const endpoint = 'http://127.0.0.1:3211/mcp';
  const credential = 'a'.repeat(43);
  const origin = 'https://atlas.example.invalid/library/catalog';
  const config = (value: unknown) => writeFileSync(join(dir, 'remote.json'), JSON.stringify(value));
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mx-hook-profile-'));
    dir = join(home, '.memorix');
    mkdirSync(dir);
    writeFileSync(join(dir, 'remote.key'), credential, { mode: 0o600 });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('preserves the old profile shape and normalizes explicitly configured origins', () => {
    config({ enabled: true, endpoint });
    expect(readRemoteProfile(home)).toEqual({ endpoint, credential });
    config({ enabled: true, endpoint, hooks: { origins: ['git@ATLAS.example.invalid:library/catalog.git'] } });
    expect(readRemoteProfile(home)).toEqual({ endpoint, credential, hooks: { origins: [origin] } });
    config({ enabled: true, endpoint, write: true, personalContext: true, hooks: {
      origins: [origin, 'ssh://git@other.example.invalid/team/repo.git'], brief: true, verification: true, queue: true,
    } });
    expect(readRemoteProfile(home)).toEqual({ endpoint, credential, write: true, personalContext: true, hooks: {
      origins: [origin, 'https://other.example.invalid/team/repo'], brief: true, verification: true, queue: true,
    } });
    config({ enabled: true, endpoint, hooks: { origins: [origin], brief: true, verification: false, queue: false } });
    expect(readRemoteProfile(home)).toEqual({ endpoint, credential, hooks: { origins: [origin], brief: true } });
  });

  it('allows independently opted-in briefs and preserves explicit disabled selection', () => {
    config({ enabled: true, endpoint, hooks: { origins: [origin], brief: true } });
    expect(readRemoteProfile(home)?.hooks).toEqual({ origins: [origin], brief: true });
    config({ enabled: false, hooks: { origins: [origin], brief: true } });
    rmSync(join(dir, 'remote.key'));
    expect(readRemoteProfile(home)).toBeUndefined();
    config({ enabled: true, endpoint, hooks: { origins: [origin] } });
    expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
  });

  it.each([
    null, [], 'hooks', 1, {}, { origins: [] }, { origins: 'https://atlas.example.invalid/library/catalog' },
    { origins: Array(9).fill(origin) }, { origins: [null] }, { origins: ['../library/catalog'] },
    { origins: ['http://atlas.example.invalid/library/catalog'] }, { origins: [origin, origin] },
    { origins: [origin, 'git@atlas.example.invalid:library/catalog.git'] },
    { origins: [origin], unknown: true }, { origins: [origin], brief: 'true' },
    { origins: [origin], verification: null }, { origins: [origin], queue: 1 },
    { origins: [origin], verification: true }, { origins: [origin], queue: true },
  ])('rejects malformed, ambiguous or unauthorized hook configuration: %o', hooks => {
    for (const enabled of [true, false]) {
      config({ enabled, endpoint, hooks });
      expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
    }
  });

  it('requires verification for the queue even when writes are enabled', () => {
    config({ enabled: true, endpoint, write: true, hooks: { origins: [origin], queue: true } });
    expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
    config({ enabled: true, endpoint, write: true, hooks: { origins: [origin], verification: true } });
    expect(readRemoteProfile(home)?.hooks).toEqual({ origins: [origin], verification: true });
  });

  it('accepts the upper bound of eight distinct origins', () => {
    const origins = Array.from({ length: 8 }, (_, i) => `https://host${i}.example.invalid/team/repo`);
    config({ enabled: true, endpoint, hooks: { origins } });
    expect(readRemoteProfile(home)?.hooks).toEqual({ origins });
  });
});
