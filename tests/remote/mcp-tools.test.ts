import { expect, it, vi } from 'vitest';
import { callRemoteTool } from '../../src/remote/mcp-tools.js';
import { revokeRemoteDevice } from '../../src/remote-reader.js';
import { makeRemoteMcpFixture } from './mcp-fixture.js';

it('limits MCP tools to the bound read-only project', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  let f: Awaited<ReturnType<typeof makeRemoteMcpFixture>> | undefined;
  try {
    f = await makeRemoteMcpFixture();
    const fixture = f;
    const call = (name: string, input: Record<string, unknown>) =>
      callRemoteTool(fixture.config, fixture.credential, fixture.origin, name, input);

    expect(call('memorix_session_start', { agent: 'client-a' })).toMatchObject({
      structuredContent: { ok: true, binding: { kind: 'git', projectId: 'library/catalog', mode: 'read-only' }, data: null },
    });
    expect(call('memorix_search', { query: '青岚书屋', scope: 'project' })).toMatchObject({
      structuredContent: { data: [{ id: f.id, narrative: 'second branch' }] },
    });
    expect(call('memorix_detail', { ids: [f.id, f.otherId] })).toMatchObject({
      structuredContent: { data: [{ id: f.id }] },
    });
    expect(call('memorix_history', { id: f.otherId })).toMatchObject({ structuredContent: { data: [] } });

    const invalid: Array<[string, Record<string, unknown>]> = [
      ['memorix_store', {}],
      ['memorix_session_start', { projectRoot: 'untrusted' }],
      ['memorix_session_start', { joinTeam: true }],
      ['memorix_search', { query: 'x', scope: 'global' }],
      ['memorix_search', { query: 'x', projectId: 'archive/catalog' }],
      ['memorix_search', { query: 'x', limit: 51 }],
      ['memorix_detail', { ids: [] }],
      ['memorix_detail', { ids: [1.5] }],
      ['memorix_detail', { ids: Array(21).fill(1) }],
      ['memorix_history', { id: 0 }],
    ];
    for (const [name, input] of invalid) {
      const result = call(name, input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).not.toHaveProperty('binding');
      expect(result.structuredContent).not.toHaveProperty('data');
      expect(JSON.stringify(result.content)).not.toContain('second branch');
      expect(JSON.stringify(result.content)).not.toContain('external branch');
    }

    expect(revokeRemoteDevice(f.config.accessDir, f.laptop)).toBe(true);
    expect(call('memorix_search', { query: '青岚书屋', scope: 'project' }).isError).toBe(true);
  } finally {
    if (f) await f.cleanup();
    vi.unstubAllEnvs();
  }
});