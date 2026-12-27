import { accessSync, closeSync, constants, lstatSync, openSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

// Keep the mandatory node: prefix when bundling. The runtime build removes it
// from static imports, which would resolve an unrelated package named "sqlite".
const requireFromHere = createRequire(import.meta.url);
export const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
export type DatabaseSync = import('node:sqlite').DatabaseSync;

function databaseVersions(file: string): Buffer {
  // SQLite file format write/read versions at offsets 18/19 are 2 in WAL mode.
  const versions = Buffer.alloc(2);
  const fd = openSync(file, 'r');
  try {
    if (readSync(fd, versions, 0, 2, 18) !== 2) throw new Error('Incomplete database header');
  } finally {
    closeSync(fd);
  }
  return versions;
}

/** Recover a hot rollback journal before the first read-only authorization query. */
export function assertWritableSnapshot(file: string): void {
  if (!lstatSync(file).isFile() || !databaseVersions(file).equals(Buffer.from([1, 1]))) {
    throw new Error('Remote writes require a prepared standalone rollback-journal database.');
  }
  accessSync(file, constants.W_OK);
  accessSync(dirname(file), constants.W_OK);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=4000; BEGIN IMMEDIATE');
    db.prepare('SELECT id, projectId, revisionCount FROM observations LIMIT 1').get();
    db.exec('ROLLBACK');
  } finally {
    db.close();
  }
}

/** Even a read-only SQLite handle can create WAL sidecars or update the shared index. */
export function openReadOnly(file: string): DatabaseSync {
  if (databaseVersions(file).includes(2)) {
    accessSync(file + '-wal', constants.R_OK);
    accessSync(file + '-shm', constants.R_OK);
    for (const path of [dirname(file), file + '-shm']) {
      try {
        accessSync(path, constants.W_OK);
      } catch (err) {
        if (['EACCES', 'EPERM', 'EROFS'].includes((err as NodeJS.ErrnoException).code ?? '')) continue;
        throw err;
      }
      throw new Error('Use a read-only WAL mount or a standalone snapshot');
    }
  }
  return new DatabaseSync(file, { readOnly: true });
}
