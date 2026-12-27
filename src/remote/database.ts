import { accessSync, closeSync, constants, openSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

// Keep the mandatory node: prefix when bundling. The runtime build removes it
// from static imports, which would resolve an unrelated package named "sqlite".
const requireFromHere = createRequire(import.meta.url);
export const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
export type DatabaseSync = import('node:sqlite').DatabaseSync;

/** Even a read-only SQLite handle can create WAL sidecars or update the shared index. */
export function openReadOnly(file: string): DatabaseSync {
  // SQLite file format write/read versions at offsets 18/19 are 2 in WAL mode.
  const versions = Buffer.alloc(2);
  const fd = openSync(file, 'r');
  try {
    if (readSync(fd, versions, 0, 2, 18) !== 2) throw new Error('Incomplete database header');
  } finally {
    closeSync(fd);
  }
  if (versions.includes(2)) {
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
