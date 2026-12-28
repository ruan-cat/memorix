import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import {
  authorizeRemoteRead, deviceDigest, grantRemoteDevice, registerRemoteProject,
  revokeRemoteDevice, withRemotePersonalGrant, withRemoteWriteGrant,
} from '../../src/remote/access.js';

const a = 'https://atlas.example.invalid/library/catalog';
const b = 'https://harbor.example.invalid/archive/catalog';
const c = 'https://peer.example.invalid/other/catalog';
const laptop = { accountId: 'alice', deviceId: 'laptop' };
const desktop = { accountId: 'alice', deviceId: 'desktop' };

it('separates personal and project grants and keeps a stable, account-scoped owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mx-personal-grants-'));
  const invoke = (credential: string, origin: string) => withRemotePersonalGrant(dir, credential, origin, grant => grant);
  try {
    registerRemoteProject(dir, { accountId: 'alice', origin: a, projectId: 'library/catalog' });
    registerRemoteProject(dir, { accountId: 'alice', origin: b, projectId: 'archive/catalog' });
    registerRemoteProject(dir, { accountId: 'bob', origin: c, projectId: 'other/catalog' });

    const projectWriter = grantRemoteDevice(dir, { ...laptop, origins: [a], writeOrigins: [a] });
    expect(withRemoteWriteGrant(dir, projectWriter, a, grant => grant)).toEqual({ accountId: 'alice', projectId: 'library/catalog' });
    expect(invoke(projectWriter, a)).toBeNull();

    const first = grantRemoteDevice(dir, { ...laptop, origins: [a], personal: { personId: 'person-one', access: 'write' } });
    const second = grantRemoteDevice(dir, { ...desktop, origins: [b], personal: { personId: 'person-one', access: 'read' } });
    const otherPerson = grantRemoteDevice(dir, { accountId: 'alice', deviceId: 'tablet', origins: [a], personal: { personId: 'person-two', access: 'read' } });
    const otherAccount = grantRemoteDevice(dir, { accountId: 'bob', deviceId: 'laptop', origins: [c], personal: { personId: 'person-one', access: 'read' } });
    const owner = invoke(first, a);
    expect(owner).toEqual({ accountId: 'alice', projectId: 'library/catalog', deviceId: 'laptop', ownerId: expect.any(String), canWrite: true });
    expect(owner!.ownerId).not.toBe('person-one');
    expect(owner!.ownerId).not.toBe('alice');
    expect(owner!.ownerId.length).toBeGreaterThan(0);
    expect(invoke(second, b)).toEqual({ accountId: 'alice', projectId: 'archive/catalog', deviceId: 'desktop', ownerId: owner!.ownerId, canWrite: false });
    expect(invoke(otherPerson, a)!.ownerId).not.toBe(owner!.ownerId);
    expect(invoke(otherAccount, c)!.ownerId).not.toBe(owner!.ownerId);
    expect(invoke(first, b)).toBeNull();
    expect(invoke(first, c)).toBeNull();
    expect(invoke(projectWriter, a)).toBeNull();
    expect(withRemoteWriteGrant(dir, first, a, grant => grant)).toBeNull();
    expect(() => withRemotePersonalGrant(dir, first, a, () => Promise.resolve('not synchronous'))).toThrow();

    const invalid = [
      { personId: '', access: 'read' },
      { personId: 'invalid person!', access: 'read' },
      { personId: 'person-one', access: 'admin' },
      { personId: 'person-one', access: 'read', ownerId: 'forged-owner' },
    ];
    for (const personal of invalid) {
      expect(() => grantRemoteDevice(dir, { ...laptop, origins: [a], personal } as Parameters<typeof grantRemoteDevice>[1])).toThrow();
      expect(invoke(first, a)).toEqual(owner);
      expect(authorizeRemoteRead(dir, first, a)).toBe('library/catalog');
    }
    expect(() => grantRemoteDevice(dir, {
      ...laptop, origins: [a], personal: { personId: 'person-one', access: 'read' }, ownerId: 'forged-owner',
    } as Parameters<typeof grantRemoteDevice>[1])).toThrow();
    expect(invoke(first, a)).toEqual(owner);

    const rotated = grantRemoteDevice(dir, { ...laptop, origins: [a], personal: { personId: 'person-one', access: 'read' } });
    expect(invoke(first, a)).toBeNull();
    expect(invoke(rotated, a)).toMatchObject({ ownerId: owner!.ownerId, canWrite: false });
    expect(invoke(second, b)).toMatchObject({ ownerId: owner!.ownerId, canWrite: false });
    expect(revokeRemoteDevice(dir, laptop)).toBe(true);
    expect(invoke(rotated, a)).toBeNull();
    expect(invoke(second, b)).toMatchObject({ ownerId: owner!.ownerId });
    const restored = grantRemoteDevice(dir, { ...laptop, origins: [a], personal: { personId: 'person-one', access: 'write' } });
    expect(invoke(restored, a)).toMatchObject({ ownerId: owner!.ownerId, canWrite: true });
    expect(invoke(rotated, a)).toBeNull();
    expect(invoke(otherAccount, c)).not.toBeNull();

    // The principal survives a replacement of every device for this person.
    expect(revokeRemoteDevice(dir, laptop)).toBe(true);
    expect(revokeRemoteDevice(dir, { accountId: 'alice', deviceId: 'desktop' })).toBe(true);
    const replacement = grantRemoteDevice(dir, {
      accountId: 'alice', deviceId: 'replacement', origins: [a],
      personal: { personId: 'person-one', access: 'read' },
    });
    expect(invoke(replacement, a)).toMatchObject({ ownerId: owner!.ownerId, canWrite: false });
    const projectOnly = grantRemoteDevice(dir, { accountId: 'alice', deviceId: 'replacement', origins: [a] });
    expect(invoke(projectOnly, a)).toBeNull();
    expect(invoke(replacement, a)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

it('denies personal access for a pre-upgrade registry while retaining project reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mx-personal-legacy-'));
  const credential = 'A'.repeat(43);
  try {
    const db = new DatabaseSync(join(dir, 'remote-access.sqlite'));
    try {
      db.exec(`
        CREATE TABLE projects (origin TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL) STRICT;
        CREATE TABLE devices (account_id TEXT NOT NULL, device_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, PRIMARY KEY (account_id, device_id)) STRICT;
        CREATE TABLE grants (account_id TEXT NOT NULL, device_id TEXT NOT NULL, origin TEXT NOT NULL, PRIMARY KEY (account_id, device_id, origin)) STRICT;
        CREATE TABLE write_grants (account_id TEXT NOT NULL, device_id TEXT NOT NULL, origin TEXT NOT NULL, PRIMARY KEY (account_id, device_id, origin)) STRICT;
      `);
      db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(a, 'library/catalog', 'alice');
      db.prepare('INSERT INTO devices VALUES (?, ?, ?)').run('alice', 'laptop', deviceDigest(credential));
      db.prepare('INSERT INTO grants VALUES (?, ?, ?)').run('alice', 'laptop', a);
    } finally {
      db.close();
    }
    expect(authorizeRemoteRead(dir, credential, a)).toBe('library/catalog');
    expect(withRemotePersonalGrant(dir, credential, a, grant => grant)).toBeNull();
    expect(authorizeRemoteRead(dir, credential, a)).toBe('library/catalog');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
