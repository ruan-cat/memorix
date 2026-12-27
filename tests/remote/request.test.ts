import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readRemoteProject } from '../../src/remote-reader.js';

describe('remote read request validation', () => {
  it('rejects invalid requests before creating files', () => {
    const root = mkdtempSync(join(tmpdir(), 'mx-request-'));
    try {
      const options = { dataDir: join(root, 'data'), accessDir: join(root, 'access') };
      const credential = randomBytes(32).toString('base64url');
      const origin = 'https://forge.invalid/library/catalog';
      const bind = { action: 'bind', origin };
      const invalid: unknown[] = [
        ...['cwd', 'projectId', 'agentId', 'deviceId', 'accountId', 'scope', 'binding', 'limit'].map(key => ({ ...bind, [key]: 'unexpected' })),
        ...['store', 'resolve', 'archive', 'delete', 'global', 'rebuild', 'grant', 'revoke'].map(action => ({ action, origin })),
        null,
        [],
        { action: 'search', origin, query: '' },
        { action: 'search', origin, query: 'x'.repeat(513) },
        ...[0, 51, 1.5].map(limit => ({ action: 'search', origin, query: 'test', limit })),
        { action: 'get', origin },
        ...[-1, 0, '1'].map(id => ({ action: 'get', origin, id })),
        { action: 'history', origin, id: Number.MAX_SAFE_INTEGER + 1 },
      ];
      for (const body of invalid) {
        expect(readRemoteProject(options, credential, body)).toEqual({ ok: false, code: 'invalid_request' });
        expect(readdirSync(root)).toEqual([]);
      }
      expect(readRemoteProject(options, '', bind)).toEqual({ ok: false, code: 'denied' });
      expect(readRemoteProject(options, credential, { action: 'bind', origin: 'library/catalog' })).toEqual({ ok: false, code: 'denied' });
      expect(readRemoteProject(options, credential, bind)).toEqual({ ok: false, code: 'unavailable' });
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
