import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizeRemoteOrigin } from '../remote/origin.js';

export interface RemoteProfile {
  endpoint: string;
  credential: string;
  write?: boolean;
  personalContext?: boolean;
  hooks?: { origins: string[]; brief?: boolean; verification?: boolean; queue?: boolean };
}

// Keep the selection independent of project files, dotenv and MEMORIX_DATA_DIR.
// Only a genuinely absent profile or an explicit opt-out selects local mode.
export function readRemoteProfile(home = homedir()): RemoteProfile | undefined {
  const dir = join(home, '.memorix');
  const config = join(dir, 'remote.json');
  const invalid = () => new Error('Invalid or inaccessible remote profile.');
  try {
    let file;
    try { file = lstatSync(config); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!file.isFile() || file.size > 4096 || !lstatSync(dir).isDirectory()) throw invalid();
    const value: unknown = JSON.parse(readFileSync(config, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    const profile = value as Record<string, unknown>;
    if (Object.keys(profile).some(key => key !== 'enabled' && key !== 'endpoint' && key !== 'write' && key !== 'personalContext' && key !== 'hooks')
      || typeof profile.enabled !== 'boolean'
      || (profile.write !== undefined && typeof profile.write !== 'boolean')
      || (profile.personalContext !== undefined && typeof profile.personalContext !== 'boolean')) throw invalid();
    let hooks: RemoteProfile['hooks'];
    if (profile.hooks !== undefined) {
      if (!profile.hooks || typeof profile.hooks !== 'object' || Array.isArray(profile.hooks)
          || Object.getPrototypeOf(profile.hooks) !== Object.prototype) throw invalid();
      const rawHooks = profile.hooks as Record<string, unknown>;
      if (Object.keys(rawHooks).some(key => !['origins', 'brief', 'verification', 'queue'].includes(key))
          || !Array.isArray(rawHooks.origins) || rawHooks.origins.length < 1 || rawHooks.origins.length > 8
          || ['brief', 'verification', 'queue'].some(key => rawHooks[key] !== undefined && typeof rawHooks[key] !== 'boolean')
          || (rawHooks.verification === true && profile.write !== true)
          || (rawHooks.queue === true && rawHooks.verification !== true)) throw invalid();
      const origins = rawHooks.origins.map(value => typeof value === 'string' ? normalizeRemoteOrigin(value) : null);
      if (origins.some(value => value === null) || new Set(origins).size !== origins.length) throw invalid();
      hooks = { origins: origins as string[], ...(rawHooks.brief === true ? { brief: true } : {}),
        ...(rawHooks.verification === true ? { verification: true } : {}), ...(rawHooks.queue === true ? { queue: true } : {}) };
    }
    let endpoint: string | undefined;
    if (profile.endpoint !== undefined) {
      if (typeof profile.endpoint !== 'string') throw invalid();
      const url = new URL(profile.endpoint);
      const authority = /^https?:\/\/([^/?#@\\\s]+)\/mcp$/i.exec(profile.endpoint)?.[1];
      if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]')))
        || !authority || url.port === '0'
        || (url.protocol === 'http:' && !/^(?:127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority))
        || url.username || url.password || url.search || url.hash || url.pathname !== '/mcp') throw invalid();
      endpoint = profile.endpoint;
    }
    if (!profile.enabled) return undefined;
    if (!endpoint) throw invalid();
    const key = join(dir, 'remote.key');
    if (!lstatSync(key).isFile()) throw invalid();
    const fd = openSync(key, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 45 || (process.platform !== 'win32' && (stat.mode & 0o177) !== 0)) throw invalid();
      const raw = readFileSync(fd, 'utf8');
      if (!/^[A-Za-z0-9_-]{43}(?:\r?\n)?$/.test(raw)) throw invalid();
      return { endpoint, credential: raw.trimEnd(), ...(profile.write === true ? { write: true } : {}),
        ...(profile.personalContext === true ? { personalContext: true } : {}), ...(hooks ? { hooks } : {}) };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw invalid();
  }
}
