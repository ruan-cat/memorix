import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { callRemoteTool } from '../../src/remote/mcp-tools.js';
import { revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

function digestDirectory(dir: string): string {
  const hash = createHash('sha256');
  const visit = (root: string, prefix = '') => {
    for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = `${prefix}${entry.name}`;
      if (entry.isDirectory()) visit(join(root, entry.name), `${relative}/`);
      else if (entry.isFile()) hash.update(relative).update(readFileSync(join(root, entry.name)));
      else throw new Error('Unexpected fixture entry');
    }
  };
  visit(dir);
  return hash.digest('hex');
}

it('projects CLI views within the authorized project without changing data', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  let f: Awaited<ReturnType<typeof makeRemoteMcpFixture>> | undefined;
  try {
    f = await makeRemoteMcpFixture();
    const fixture = f;
    const before = digestDirectory(f.config.dataDir);
    const call = (name: string, input: Record<string, unknown>, origin = fixture.origin) =>
      callRemoteTool(fixture.config, fixture.credential, origin, name, input);

    for (const quality of ['fast', 'balanced', 'thorough']) {
      expect(call('memorix_search', { view: 'cli', query: 'Birch', quality })).toMatchObject({
        structuredContent: {
          ok: true, binding: { projectId: 'library/catalog' },
          data: [{ id: f.id, projectId: 'library/catalog', title: 'Birch 青岚书屋', matchedFields: ['title'] }],
          retrieval: { quality, resultCount: 1 },
        },
      });
    }
    expect(call('memorix_search', { view: 'cli', query: '青岚书屋' })).toMatchObject({
      structuredContent: { ok: true, data: [{ id: f.id, projectId: 'library/catalog', title: 'Birch 青岚书屋' }] },
    });
    const find = (query: string, quality?: string) =>
      call('memorix_search', { view: 'cli', query, quality }).structuredContent;
    expect(find('AzureFact23', 'fast')).toMatchObject({ ok: true, data: [] });
    expect(find('AzureFact23')).toMatchObject({
      data: [{ id: f.id, matchedFields: ['facts'] }], retrieval: { quality: 'balanced', mode: 'fts' },
    });
    expect(find('AzureFact')).toMatchObject({ ok: true, data: [] });
    expect(find('AzureFact', 'thorough')).toMatchObject({ data: [{ id: f.id, matchedFields: ['facts'] }] });
    expect(find('青岚书屋 待查')).toMatchObject({ data: [] });
    expect(find('青岚书屋 待查', 'thorough')).toMatchObject({
      data: [{ id: f.id, matchedFields: ['title'] }], retrieval: { quality: 'thorough', mode: 'literal' },
    });
    expect(call('memorix_search', { view: 'cli', query: '*', browse: true })).toMatchObject({
      structuredContent: { data: [{ id: f.id, matchedFields: [] }], retrieval: { mode: 'browse' } },
    });
    expect(call('memorix_search', { view: 'cli', query: 'Birch' }, f.otherOrigin)).toMatchObject({
      structuredContent: { ok: true, binding: { projectId: 'archive/catalog' }, data: [{ id: f.otherId, projectId: 'archive/catalog' }] },
    });
    const simple = call('memorix_search', { query: 'Birch' });
    expect(simple.structuredContent).toMatchObject({ ok: true, data: [{ id: f.id, narrative: 'second branch' }] });
    expect(simple.structuredContent).toMatchObject({ retrieval: { mode: 'fts', resultCount: 1 } });
    expect(simple.structuredContent).not.toHaveProperty('retrieval.quality');
    expect(simple.structuredContent).not.toHaveProperty('data.0.matchedFields');

    const detail = call('memorix_detail', { view: 'cli', ids: [f.id, f.otherId, f.id] });
    expect(detail.structuredContent).toMatchObject({ ok: true, binding: { projectId: 'library/catalog' } });
    expect(detail.structuredContent).toMatchObject({
      data: [{ observationId: f.id, projectId: 'library/catalog', type: 'decision', title: 'Birch 青岚书屋',
        narrative: 'second branch', facts: expect.any(String), createdAt: expect.any(String), status: 'active' }],
    });
    for (const field of ['embedding', 'sharedWithAgentIds', 'createdByAgentId', 'attachments']) {
      expect(detail.structuredContent).not.toHaveProperty('data.0.' + field);
    }
    expect(call('memorix_detail', { view: 'cli', topicKey: 'branch' })).toMatchObject({
      structuredContent: { ok: true, data: [{ observationId: f.id, projectId: 'library/catalog', narrative: 'second branch' }] },
    });
    expect(call('memorix_detail', { view: 'cli', topicKey: 'branch' }, f.otherOrigin)).toMatchObject({
      structuredContent: { ok: true, data: [{ observationId: f.otherId, projectId: 'archive/catalog', narrative: 'external branch' }] },
    });
    for (const [name, input] of [
      ['memorix_detail', { view: 'cli', ids: [f.id], topicKey: 'branch' }],
      ['memorix_detail', { view: 'cli', ids: [f.id], projectId: 'archive/catalog' }],
      ['memorix_search', { view: 'cli', query: 'Birch', projectId: 'archive/catalog' }],
      ['memorix_search', { view: 'cli', query: 'Birch', quality: 'invalid' }],
      ['memorix_search', { query: 'Birch', quality: 'fast' }],
      ['memorix_detail', { topicKey: 'branch' }],
      ['memorix_detail', { view: 'cli' }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect(call(name, input).isError).toBe(true);
    }
    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    expect(call('memorix_search', { view: 'cli', query: 'Birch' }).isError).toBe(true);
    expect(digestDirectory(f.config.dataDir)).toBe(before);
  } finally {
    try { f?.cleanup(); } finally { vi.unstubAllEnvs(); }
  }
});
