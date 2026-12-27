import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync, openReadOnly } from './database.js';
import { normalizeRemoteOrigin, validRepositoryPath } from './origin.js';

interface Device { accountId: string; deviceId: string }

function identifier(value: string): void {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) {
    throw new Error('Expected an account or device identifier');
  }
}

function registryPath(directory: string): string {
  if (!isAbsolute(directory)) throw new Error('Use an absolute access directory');
  return join(directory, 'remote-access.sqlite');
}

// Only a local administrator opens the grant registry for writing. There is no
// administration operation in the remote reader and no write to memorix.db.
function administer<T>(directory: string, run: (db: DatabaseSync) => T): T {
  const path = registryPath(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA foreign_keys=ON;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS projects (
        origin TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS devices (
        account_id TEXT NOT NULL, device_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
        PRIMARY KEY (account_id, device_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS grants (
        account_id TEXT NOT NULL, device_id TEXT NOT NULL, origin TEXT NOT NULL REFERENCES projects(origin),
        PRIMARY KEY (account_id, device_id, origin),
        FOREIGN KEY (account_id, device_id) REFERENCES devices(account_id, device_id) ON DELETE CASCADE
      ) STRICT;
    `);
    const result = run(db);
    db.exec('COMMIT');
    return result;
  } finally {
    // Closing an uncommitted connection rolls back the entire grant change.
    db.close();
  }
}

/** Local only. Each source and historical Git ID belongs to one account in this store. */
export function registerRemoteProject(directory: string, input: {
  accountId: string; origin: string; projectId: string;
}): void {
  identifier(input.accountId);
  const origin = normalizeRemoteOrigin(input.origin);
  if (!origin || !validRepositoryPath(input.projectId) || /^(local|untracked|device|workspace)\//.test(input.projectId)) {
    throw new Error('Expected an unambiguous Git origin and existing Git project ID');
  }
  administer(directory, db => {
    db.prepare('INSERT INTO projects (origin, project_id, account_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .run(origin, input.projectId, input.accountId);
    if (!db.prepare('SELECT 1 FROM projects WHERE origin=? AND project_id=? AND account_id=?')
      .get(origin, input.projectId, input.accountId)) {
      throw new Error('Conflicting project registration');
    }
  });
}

export function deviceDigest(credential: string): string {
  return createHash('sha256').update(credential).digest('hex');
}

/** At the session limit, check just the bounded set of previously admitted devices. */
export function activeDeviceDigests(directory: string, digests: string[]): Set<string> {
  const db = openReadOnly(registryPath(directory));
  try {
    const rows = db.prepare('SELECT digest FROM devices WHERE digest IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(digests));
    return new Set(rows.map(row => String(row.digest)));
  } finally {
    db.close();
  }
}

/** Issue once or rotate a device credential, replacing its complete allowlist atomically. */
export function grantRemoteDevice(directory: string, input: Device & { origins: readonly string[] }): string {
  const { accountId, deviceId } = input;
  identifier(accountId);
  identifier(deviceId);
  if (!Array.isArray(input.origins) || !input.origins.length) throw new Error('A project grant is required');
  const origins = new Set(input.origins.map(normalizeRemoteOrigin));
  return administer(directory, db => {
    const credential = randomBytes(32).toString('base64url');
    db.prepare('DELETE FROM devices WHERE account_id=? AND device_id=?').run(accountId, deviceId);
    db.prepare('INSERT INTO devices (account_id, device_id, digest) VALUES (?, ?, ?)')
      .run(accountId, deviceId, deviceDigest(credential));
    const grant = db.prepare(`
      INSERT INTO grants (account_id, device_id, origin)
      SELECT account_id, ?, origin FROM projects WHERE account_id=? AND origin=?
    `);
    for (const origin of origins) {
      if (!origin || grant.run(deviceId, accountId, origin).changes !== 1) {
        throw new Error('Every granted origin must already belong to the account');
      }
    }
    return credential;
  });
}

export function revokeRemoteDevice(directory: string, device: Device): boolean {
  identifier(device.accountId);
  identifier(device.deviceId);
  return administer(directory, db => db.prepare('DELETE FROM devices WHERE account_id=? AND device_id=?')
    .run(device.accountId, device.deviceId).changes === 1);
}

/** Resolve from trusted records on every request. Never take an ID or device claim from the wire. */
export function authorizeRemoteRead(directory: string, credential: string, remote: string): string | null {
  const origin = normalizeRemoteOrigin(remote);
  if (!origin || typeof credential !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(credential)) return null;
  const db = openReadOnly(registryPath(directory));
  try {
    const row = db.prepare(`
      SELECT p.project_id FROM devices d
      JOIN grants g ON g.account_id=d.account_id AND g.device_id=d.device_id
      JOIN projects p ON p.origin=g.origin AND p.account_id=g.account_id
      WHERE d.digest=? AND g.origin=?
    `).get(deviceDigest(credential), origin);
    return typeof row?.project_id === 'string' ? row.project_id : null;
  } finally {
    db.close();
  }
}
