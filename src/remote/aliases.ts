import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeRemoteOrigin } from './origin.js';

// A local alias is useful for discovery, but never establishes remote ownership.
// Re-read the registry rather than sharing the local alias cache across requests.
export function acceptsRemoteAliasState(dataDir: string, projectId: string, origin: string): boolean {
  try {
    const registry = JSON.parse(readFileSync(join(dataDir, '.project-aliases.json'), 'utf8'));
    if (registry?.version !== 1 || !Array.isArray(registry.groups)) return false;
    let found = false;
    for (const group of registry.groups) {
      if (typeof group?.canonical !== 'string' || !Array.isArray(group.aliases) ||
          !group.aliases.every((id: unknown) => typeof id === 'string')) return false;
      const remote = group.gitRemote === undefined ? undefined : normalizeRemoteOrigin(group.gitRemote);
      if (group.canonical !== projectId && !group.aliases.includes(projectId) && remote !== origin) continue;
      if (found || group.identityVerified === false || group.canonical !== projectId ||
          group.aliases.length !== 1 || group.aliases[0] !== projectId) return false;
      if (remote !== undefined && remote !== origin) return false;
      found = true;
    }
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
