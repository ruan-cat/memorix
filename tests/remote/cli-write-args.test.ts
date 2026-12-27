import { describe, expect, it } from 'vitest';
import { buildRemoteOperation } from '../../src/cli/remote-write-args.js';

describe('remote write CLI arguments', () => {
  it('maps sanitized store values and explicit or suggested topic keys', () => {
    const operation = buildRemoteOperation('store', { text: 'synthetic narrative', title: 'Synthetic title', type: 'decision', entity: 'catalog', facts: 'one,two', concepts: 'alpha,beta', 'topic-key': 'binding', 'operation-id': 'client.1', 'expected-revision': '0', visibility: 'project' }, []);
    expect(operation).toEqual({ action: 'store', operationId: 'client.1', expectedRevision: 0, title: 'Synthetic title', narrative: 'synthetic narrative', entityName: 'catalog', type: 'decision', topicKey: 'binding', facts: ['one', 'two'], concepts: ['alpha', 'beta'] });
    expect(buildRemoteOperation('store', {}, ['Synthetic', 'decision'])).toMatchObject({ action: 'store', narrative: 'Synthetic decision', topicKey: expect.any(String), operationId: expect.any(String) });
    const synthetic = 'ghp_' + 'a'.repeat(36);
    const redacted = buildRemoteOperation('store', { title: 'Safe title', text: synthetic, facts: synthetic }, []);
    expect(JSON.stringify(redacted)).not.toContain(synthetic);
  });
  it('maps resolve, archive, dry-run and lookup without discarding IDs', () => {
    expect(buildRemoteOperation('resolve', { ids: '1,2', operationId: 'op-1', expectedRevision: '2', dryRun: true }, [])).toEqual({ action: 'resolve', operationId: 'op-1', ids: [1, 2], expectedRevision: 2, dryRun: true });
    expect(buildRemoteOperation('resolve', { status: 'archived', 'dry-run': true }, ['1', '3'])).toMatchObject({ action: 'archive', ids: [1, 3], dryRun: true });
    expect(buildRemoteOperation('archive', { id: '4' }, [])).toMatchObject({ action: 'archive', ids: [4] });
    expect(buildRemoteOperation('operation', { 'operation-id': 'client_2' }, [])).toEqual({ action: 'lookup', operationId: 'client_2' });
  });
  it('rejects unsupported or incomplete inputs before constructing an operation', () => {
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ['store', { text: 'x', files: 'foo' }, []],
      ['store', { text: 'x', 'dry-run': true }, []],
      ['store', { text: 'x', visibility: 'personal' }, []],
      ['store', { text: 'x', scope: 'global' }, []],
      ['store', { text: 'x', 'topic-key': '' }, []],
      ['resolve', { ids: '1,invalid,2' }, []],
      ['resolve', { ids: '1,,2' }, []],
      ['resolve', { ids: '1,0' }, []],
      ['resolve', { ids: '1,9007199254740992' }, []],
      ['resolve', { ids: '1,1' }, []],
      ['store', { type: 'probe', text: 'synthetic' }, []],
      ['resolve', { id: '1', ids: '2' }, []],
      ['resolve', { id: '1' }, ['2']],
      ['resolve', { id: '1', status: 'active' }, []],
      ['resolve', { id: '1', 'expected-revision': '-1' }, []],
      ['resolve', { id: '1', 'expected-revision': '1.5' }, []],
      ['resolve', { id: '1', 'operation-id': 'bad/id' }, []],
      ['operation', {}, []],
      ['operation', { operationId: 'x', 'operation-id': 'y' }, []],
    ];
    for (const [action, args, positional] of cases) expect(() => buildRemoteOperation(action, args, positional)).toThrow();
  });
});
