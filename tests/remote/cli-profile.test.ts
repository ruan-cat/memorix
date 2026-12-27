import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readRemoteProfile } from '../../src/cli/remote-profile.js';

describe('user remote profile', () => {
  let home: string;
  let dir: string;
  const credential = 'a'.repeat(43);
  const endpoint = 'http://127.0.0.1:3211/mcp';
  const config = (value: unknown) => writeFileSync(join(dir, 'remote.json'), JSON.stringify(value));
  const key = (value = credential) => writeFileSync(join(dir, 'remote.key'), value, { mode: 0o600 });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mx-profile-'));
    dir = join(home, '.memorix');
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('returns undefined only for absent or explicitly disabled profiles', () => {
    expect(readRemoteProfile(home)).toBeUndefined();
    mkdirSync(dir);
    expect(readRemoteProfile(home)).toBeUndefined();
    config({ enabled: false });
    expect(readRemoteProfile(home)).toBeUndefined();
    config({ enabled: false, endpoint });
    expect(readRemoteProfile(home)).toBeUndefined();
  });

  it.each([endpoint, 'http://[::1]:3211/mcp', 'https://reader.example.invalid/mcp'])(
    'loads an enabled profile with an accepted endpoint', address => {
      mkdirSync(dir);
      config({ enabled: true, endpoint: address });
      key(credential + '\r\n');
      expect(readRemoteProfile(home)).toEqual({ endpoint: address, credential });
    },
  );

  it.each([
    { enabled: true, write: undefined, expected: { endpoint, credential } },
    { enabled: true, write: false, expected: { endpoint, credential } },
    { enabled: true, write: true, expected: { endpoint, credential, write: true } },
    { enabled: false, write: false, expected: undefined },
    { enabled: false, write: true, expected: undefined },
  ])('requires an explicit enabled write grant: $enabled / $write', ({ enabled, write, expected }) => {
    mkdirSync(dir);
    config({ enabled, endpoint, ...(write === undefined ? {} : { write }) });
    key();
    expect(readRemoteProfile(home)).toEqual(expected);
  });

  it.each([null, 'true', 'false', 0, 1, [], {}])('rejects an invalid write value: %o', write => {
    mkdirSync(dir);
    for (const enabled of [true, false]) {
      config({ enabled, endpoint, write });
      expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
    }
  });

  it.each([
    {}, { enabled: true }, { enabled: 'true', endpoint }, { enabled: false, extra: true },
    { enabled: true, endpoint, write: true, extra: true },
    { enabled: false, endpoint: 'http://example.invalid/mcp' },
    { enabled: true, endpoint: 'http://127.1/mcp' },
    { enabled: true, endpoint: 'http://localhost/mcp' },
    { enabled: true, endpoint: 'https://operator@example.invalid/mcp' },
    { enabled: true, endpoint: 'https://example.invalid/mcp?' },
    { enabled: true, endpoint: 'https://example.invalid/mcp#' },
    { enabled: true, endpoint: 'https://example.invalid/other' },
    { enabled: true, endpoint: 'https://example.invalid/other/../mcp' },
    { enabled: true, endpoint: 'http://127.0.0.1:0/mcp' },
  ])('rejects invalid selected configuration', value => {
    mkdirSync(dir);
    config(value);
    expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
  });

  it('rejects malformed JSON, missing or malformed keys without exposing values', () => {
    mkdirSync(dir);
    writeFileSync(join(dir, 'remote.json'), '{');
    expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
    config({ enabled: true, endpoint });
    expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
    key(credential + '\n\n');
    expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
  });

  it.skipIf(process.platform === 'win32')('leaves an existing symlinked data directory without a remote profile local', () => {
    const target = join(home, 'existing');
    mkdirSync(target);
    symlinkSync(target, dir, 'dir');
    expect(readRemoteProfile(home)).toBeUndefined();
    config({ enabled: true, endpoint });
    expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
  });

  it.skipIf(process.platform === 'win32')('rejects permissive key modes and symbolic links', () => {
    mkdirSync(dir);
    config({ enabled: true, endpoint });
    key();
    chmodSync(join(dir, 'remote.key'), 0o644);
    expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
    rmSync(join(dir, 'remote.key'));
    writeFileSync(join(home, 'target'), credential, { mode: 0o600 });
    symlinkSync(join(home, 'target'), join(dir, 'remote.key'));
    expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
    rmSync(join(dir, 'remote.json'));
    symlinkSync(join(home, 'target'), join(dir, 'remote.json'));
    expect(() => readRemoteProfile(home)).toThrow('Invalid or inaccessible remote profile.');
  });
});
