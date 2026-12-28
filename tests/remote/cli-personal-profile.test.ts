import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readRemoteProfile } from '../../src/cli/remote-profile.js';

describe('personal context profile setting', () => {
  let home: string;
  let dir: string;
  const endpoint = 'http://127.0.0.1:3211/mcp';
  const credential = 'a'.repeat(43);
  const config = (value: unknown) => writeFileSync(join(dir, 'remote.json'), JSON.stringify(value));
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mx-personal-profile-'));
    dir = join(home, '.memorix');
    mkdirSync(dir);
    writeFileSync(join(dir, 'remote.key'), credential, { mode: 0o600 });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('enables only an explicit true and preserves the legacy shape otherwise', () => {
    config({ enabled: true, endpoint, personalContext: true, write: true });
    expect(readRemoteProfile(home)).toEqual({ endpoint, credential, write: true, personalContext: true });
    config({ enabled: true, endpoint, personalContext: false });
    expect(readRemoteProfile(home)).toEqual({ endpoint, credential });
    config({ enabled: true, endpoint });
    expect(readRemoteProfile(home)).toEqual({ endpoint, credential });
    config({ enabled: false, personalContext: true });
    expect(readRemoteProfile(home)).toBeUndefined();
  });

  it.each([null, 'true', 'false', 0, 1, [], {}])('rejects a non-boolean value even when disabled: %o', personalContext => {
    for (const enabled of [true, false]) {
      config({ enabled, endpoint, personalContext });
      expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
    }
  });
});
