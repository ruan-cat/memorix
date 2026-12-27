import { createRequire } from 'node:module';

// Keep the mandatory node: prefix when bundling. The runtime build removes it
// from static imports, which would resolve an unrelated package named "sqlite".
const requireFromHere = createRequire(import.meta.url);
export const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
export type DatabaseSync = import('node:sqlite').DatabaseSync;
