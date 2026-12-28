import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface RemoteProfile {
  endpoint: string;
  credential: string;
  write?: boolean;
  personalContext?: boolean;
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
    if (Object.keys(profile).some(key => key !== 'enabled' && key !== 'endpoint' && key !== 'write' && key !== 'personalContext')
      || typeof profile.enabled !== 'boolean'
      || (profile.write !== undefined && typeof profile.write !== 'boolean')
      || (profile.personalContext !== undefined && typeof profile.personalContext !== 'boolean')) throw invalid();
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
        ...(profile.personalContext === true ? { personalContext: true } : {}) };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw invalid();
  }
}
