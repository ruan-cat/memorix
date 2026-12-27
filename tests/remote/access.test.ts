import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authorizeRemoteRead, grantRemoteDevice, registerRemoteProject, revokeRemoteDevice } from '../../src/remote/access.js';

const a = 'https://atlas.example.invalid/library/catalog.git';
const b = 'https://harbor.example.invalid/library/catalog.git';
const laptop = { accountId: 'alice', deviceId: 'laptop' };
const desktop = { accountId: 'alice', deviceId: 'desktop' };
const project = { accountId: 'alice', origin: a, projectId: 'library/catalog' };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mx-access-'));
  registerRemoteProject(dir, project);
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

describe('local administration of read grants', () => {
  it('rechecks scopes, rotation and revocation without affecting another device', () => {
    registerRemoteProject(dir, { ...project, origin: b, projectId: 'archive/catalog' });
    const first = grantRemoteDevice(dir, { ...laptop, origins: [a] });
    const other = grantRemoteDevice(dir, { ...desktop, origins: [a, b] });
    expect(authorizeRemoteRead(dir, first, 'git@atlas.example.invalid:library/catalog.git')).toBe(project.projectId);
    expect(authorizeRemoteRead(dir, first, b)).toBeNull();
    expect(authorizeRemoteRead(dir, other, b)).toBe('archive/catalog');
    const replacement = grantRemoteDevice(dir, { ...laptop, origins: [b] });
    expect(replacement).not.toBe(first);
    expect(authorizeRemoteRead(dir, first, a)).toBeNull();
    expect(authorizeRemoteRead(dir, replacement, a)).toBeNull();
    expect(authorizeRemoteRead(dir, replacement, b)).toBe('archive/catalog');
    expect(revokeRemoteDevice(dir, laptop)).toBe(true);
    expect(revokeRemoteDevice(dir, laptop)).toBe(false);
    expect(authorizeRemoteRead(dir, replacement, b)).toBeNull();
    expect(authorizeRemoteRead(dir, other, a)).toBe(project.projectId);
    const bytes = readFileSync(join(dir, 'remote-access.sqlite'));
    for (const secret of [first, other, replacement]) expect(bytes.includes(secret)).toBe(false);
  });

  it('rejects ambiguous registrations and rolls back an invalid grant change', () => {
    const current = grantRemoteDevice(dir, { ...laptop, origins: [a] });
    expect(() => registerRemoteProject(dir, { ...project, origin: b })).toThrow();
    expect(() => registerRemoteProject(dir, { ...project, projectId: 'other/catalog' })).toThrow();
    expect(() => grantRemoteDevice(dir, { ...laptop, origins: [] })).toThrow();
    expect(() => grantRemoteDevice(dir, { ...laptop, origins: [a, b] })).toThrow();
    expect(() => grantRemoteDevice(dir, { ...laptop, accountId: 'bob', origins: [a] })).toThrow();
    expect(authorizeRemoteRead(dir, current, a)).toBe(project.projectId);
    expect(authorizeRemoteRead(dir, current, b)).toBeNull();
    expect(authorizeRemoteRead(dir, '', a)).toBeNull();
  });
});
