import { describe, expect, it } from 'vitest';
import { buildPersonalRequest } from '../../src/cli/remote-personal-args.js';
import { personalInput, personalRequest } from '../../src/remote/personal-contract.js';

const id = 'fa5f0b1b-2ed3-4b66-82cf-032da958ea65';
const replacement = 'e65e08b9-2b3e-4af0-8d10-a1d4371405d8';
const operationId = 'synthetic-op-1';

describe('remote personal CLI arguments and request contract', () => {
  it('defaults to list, supports bounds and consumes JSON as an output flag', () => {
    expect(buildPersonalRequest([])).toEqual({ action: 'list', all: false, limit: 50 });
    const request = buildPersonalRequest(['--json', '--all', '--limit', '100']);
    expect(request).toEqual({ action: 'list', all: true, limit: 100 });
    expect(personalRequest.safeParse(request).success).toBe(true);
    expect(buildPersonalRequest(['capabilities', '--json'])).toEqual({ action: 'capabilities' });
    for (const limit of ['0', '101', '1.5', '-1', '9007199254740992']) {
      expect(() => buildPersonalRequest(['list', `--limit=${limit}`])).toThrow();
    }
  });

  it('preserves show active-only semantics for durable references', () => {
    const active = buildPersonalRequest(['show', '--id', `durable:${id}`]);
    expect(active).toEqual({ action: 'show', id, activeOnly: true });
    expect(personalRequest.safeParse(active).success).toBe(true);
    expect(buildPersonalRequest(['show', id])).toEqual({ action: 'show', id, activeOnly: false });
    expect(() => buildPersonalRequest(['show', '--id', 'durable:'])).toThrow();
    expect(personalRequest.safeParse(buildPersonalRequest(['show', 'not-a-uuid'])).success).toBe(false);
  });

  it('defaults a user add to project-bound and supports explicitly portable data', () => {
    const local = buildPersonalRequest(['add', '--scope', 'user', 'first', 'rule']);
    expect(local).toEqual({ action: 'add', scope: 'user', kind: 'semantic', portability: 'project-bound',
      content: 'first rule', title: 'first rule', facts: [], tags: [] });
    expect(local).not.toHaveProperty('operationId');
    expect(personalRequest.safeParse({ ...local, operationId }).success).toBe(true);
    const portable = buildPersonalRequest(['add', '--scope', 'user', '--portability', 'portable', '--kind', 'procedural',
      '--text', 'Use focused checks', '--title', 'Checks', '--facts', 'one, two', '--tags', 'a,b',
      '--applicability', 'when reviewing', '--operation-id', operationId]);
    expect(portable).toEqual({ action: 'add', scope: 'user', portability: 'portable', kind: 'procedural',
      content: 'Use focused checks', title: 'Checks', facts: ['one', 'two'], tags: ['a', 'b'],
      applicability: 'when reviewing', operationId });
    expect(personalRequest.safeParse(portable).success).toBe(true);
    expect((buildPersonalRequest(['add', '--scope', 'user', '--text', 'x'.repeat(120)]).title as string)).toHaveLength(100);
  });

  it('supports lifecycle operations and both operation-id aliases without generating an ID', () => {
    for (const action of ['qualify', 'approve', 'archive']) {
      const request = buildPersonalRequest([action, id, '--reason', 'reviewed', '--operationId', operationId]);
      expect(request).toEqual({ action, id, reason: 'reviewed', operationId });
      expect(personalRequest.safeParse(request).success).toBe(true);
    }
    for (const flag of ['--superseded-by', '--supersededBy']) {
      const request = buildPersonalRequest(['supersede', '--id', id, '--reason', 'replaced', flag, replacement,
        '--operation-id', operationId]);
      expect(request).toEqual({ action: 'supersede', id, reason: 'replaced', supersededBy: replacement, operationId });
      expect(personalRequest.safeParse(request).success).toBe(true);
    }
    const pending = buildPersonalRequest(['operation']);
    expect(pending).toEqual({ action: 'operation' });
    expect(personalRequest.safeParse(pending).success).toBe(false);
    expect(personalRequest.safeParse({ ...pending, operationId }).success).toBe(true);
    expect(buildPersonalRequest(['operation', '--operationId', operationId])).toEqual({ action: 'operation', operationId });
  });

  it('rejects extra, duplicate, ambiguous, unsupported and unauthorized arguments', () => {
    const rejected = [
      ['unknown'], ['capabilities', '--scope', 'user'], ['capabilities', '--limit', '1'],
      ['list', '--id', id], ['show', id, '--all'], ['operation', '--reason', 'x'],
      ['add', '--scope', 'project', '--text', 'x'], ['add', '--scope', 'team', '--text', 'x'],
      ['add', '--text', 'x'], ['add', '--scope', 'user', '--portability', 'global', '--text', 'x'],
      ['add', '--scope', 'user', '--kind', 'other', '--text', 'x'],
      ['add', '--scope', 'user', '--text', 'x', 'other'], ['show', id, '--id', id], ['show', id, replacement],
      ['list', '--all', '--all'], ['list', '--limit', '2', '--limit', '2'],
      ['operation', '--operation-id', operationId, '--operationId', operationId],
      ['supersede', id, '--reason', 'x', '--superseded-by', replacement, '--supersededBy', replacement],
      ['add', '--scope', 'user', '--text', 'x', '--ownerId', 'self'],
      ['add', '--scope', 'user', '--text', 'x', '--agentId', 'self'],
      ['operation', '--operation-id', 'bad id'], ['archive', '--id', id],
    ];
    for (const args of rejected) expect(() => buildPersonalRequest(args), args.join(' ')).toThrow();
  });

  it('enforces strict action schemas, UUIDs and bounded content after parsing', () => {
    expect(personalInput.safeParse({ action: 'capabilities', ownerId: 'self' }).success).toBe(false);
    expect(personalRequest.safeParse({ action: 'capabilities', scope: 'user' }).success).toBe(false);
    expect(personalRequest.safeParse({ action: 'show', id: 'bad', activeOnly: true }).success).toBe(false);
    expect(personalRequest.safeParse({ action: 'supersede', id, supersededBy: 'bad', reason: 'x', operationId }).success).toBe(false);
    const excessive = buildPersonalRequest(['add', '--scope', 'user', '--text', 'x'.repeat(12_001), '--operation-id', operationId]);
    expect(personalRequest.safeParse(excessive).success).toBe(false);
  });
});
