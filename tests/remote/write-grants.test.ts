import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { authorizeRemoteRead, grantRemoteDevice, registerRemoteProject, revokeRemoteDevice, withRemoteWriteGrant } from '../../src/remote/access.js';

it('keeps write grants explicit, account scoped, and atomic across rotation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mx-write-grants-'));
  const a = 'https://atlas.example.invalid/library/catalog';
  const b = 'https://harbor.example.invalid/archive/catalog';
  const c = 'https://peer.example.invalid/other/catalog';
  const alice = { accountId: 'alice', deviceId: 'laptop' };
  const bob = { accountId: 'bob', deviceId: 'laptop' };
  const invoke = (credential: string, origin: string) => withRemoteWriteGrant(dir, credential, origin, grant => grant);
  try {
    registerRemoteProject(dir, { accountId: 'alice', origin: a, projectId: 'library/catalog' });
    registerRemoteProject(dir, { accountId: 'alice', origin: b, projectId: 'archive/catalog' });
    registerRemoteProject(dir, { accountId: 'bob', origin: c, projectId: 'other/catalog' });
    const readOnly = grantRemoteDevice(dir, { ...alice, origins: [a, b] });
    expect(authorizeRemoteRead(dir, readOnly, a)).toBe('library/catalog');
    expect(invoke(readOnly, a)).toBeNull();

    // A pre-upgrade registry remains readable and does not grant writes.
    const db = new DatabaseSync(join(dir, 'remote-access.sqlite'));
    try { db.exec('DROP TABLE write_grants'); } finally { db.close(); }
    expect(authorizeRemoteRead(dir, readOnly, a)).toBe('library/catalog');
    expect(invoke(readOnly, a)).toBeNull();

    const active = grantRemoteDevice(dir, { ...alice, origins: [a, b], writeOrigins: [a] });
    expect(invoke(active, a)).toEqual({ accountId: 'alice', projectId: 'library/catalog' });
    expect(invoke(active, b)).toBeNull();
    expect(invoke(readOnly, a)).toBeNull();
    expect(() => withRemoteWriteGrant(dir, active, a, () => { throw new Error('synthetic failure'); })).toThrow('synthetic failure');
    expect(() => grantRemoteDevice(dir, { ...alice, origins: [a], writeOrigins: [b] })).toThrow();
    expect(() => grantRemoteDevice(dir, { ...alice, origins: [a, c], writeOrigins: [a] })).toThrow();
    expect(invoke(active, a)).toEqual({ accountId: 'alice', projectId: 'library/catalog' });

    const peer = grantRemoteDevice(dir, { ...bob, origins: [c], writeOrigins: [c] });
    expect(invoke(peer, c)).toEqual({ accountId: 'bob', projectId: 'other/catalog' });
    expect(invoke(peer, a)).toBeNull();
    const rotated = grantRemoteDevice(dir, { ...alice, origins: [a] });
    expect(invoke(active, a)).toBeNull();
    expect(invoke(rotated, a)).toBeNull();
    expect(invoke(peer, c)).toEqual({ accountId: 'bob', projectId: 'other/catalog' });
    const writable = grantRemoteDevice(dir, { ...alice, origins: [a], writeOrigins: [a] });
    expect(revokeRemoteDevice(dir, alice)).toBe(true);
    expect(invoke(writable, a)).toBeNull();
    expect(invoke(peer, c)).toEqual({ accountId: 'bob', projectId: 'other/catalog' });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
