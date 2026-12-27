import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

/** Operator-side setup. The reader never prepares or alters a live SDK database. */
export async function prepareReaderSnapshot(seedDir: string): Promise<string> {
  const dataDir = join(seedDir, 'reader');
  mkdirSync(dataDir);
  const target = join(dataDir, 'memorix.db');
  const source = new DatabaseSync(join(seedDir, 'memorix.db'));
  try {
    await backup(source, target);
  } finally {
    source.close();
  }
  const snapshot = new DatabaseSync(target);
  try {
    if (snapshot.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') {
      throw new Error('Could not prepare test snapshot');
    }
  } finally {
    snapshot.close();
  }
  return dataDir;
}
