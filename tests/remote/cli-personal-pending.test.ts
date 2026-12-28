import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findPending, personalScope, releasePersonal, reservePersonal } from '../../src/cli/remote-personal-pending.js';
import { personalDigest, personalRequest, type PersonalMutation } from '../../src/remote/personal-contract.js';

const endpoint = 'https://example.invalid/synthetic-credential';
const binding = 'a'.repeat(64);
const project = 'synthetic/project';
const scope = personalScope(endpoint, binding, project);

function request(operationId: string, overrides: Record<string, unknown> = {}): PersonalMutation {
  return personalRequest.parse({
    action: 'add', operationId, agent: 'synthetic-agent', scope: 'user', kind: 'semantic',
    portability: 'portable', title: 'synthetic-title', content: 'synthetic-body',
    tags: ['synthetic-label'], ...overrides,
  }) as PersonalMutation;
}

describe('personal pending recovery markers', () => {
  let root: string;
  let home: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mx-personal-pending-'));
    home = join(root, 'home');
    mkdirSync(join(home, '.memorix'), { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('resumes identical intent with the original ID even if the agent changes', () => {
    const first = reservePersonal(scope, request('operation-first'), false);
    const resumed = reservePersonal(scope, request('operation-next', { agent: 'other-agent' }), false);
    expect(first.resumed).toBe(false);
    expect(resumed.resumed).toBe(true);
    expect(resumed.request.operationId).toBe('operation-first');
    expect(resumed.pending.file).toBe(first.pending.file);
    expect(resumed.pending.requestHash).toBe(personalDigest(request('operation-first')));
    expect(findPending(scope, 'operation-first')).toEqual(first.pending);
  });

  it('rejects changed endpoint, binding, project, and an explicit different ID', () => {
    const first = reservePersonal(scope, request('operation-first'), false);
    for (const changed of [
      personalScope('https://other.invalid/mcp', binding, project),
      personalScope(endpoint, 'b'.repeat(64), project),
      personalScope(endpoint, binding, 'synthetic/other'),
    ]) {
      expect(() => reservePersonal(changed, request('operation-next'), false)).toThrow(/recovery/i);
    }
    expect(() => reservePersonal(scope, request('operation-next'), true)).toThrow(/recovery/i);
    expect(findPending(scope, 'operation-first')).toEqual(first.pending);
  });

  it('keeps different intents separate and refuses an ambiguous unqualified lookup', () => {
    const first = reservePersonal(scope, request('operation-first'), false);
    const second = reservePersonal(scope, request('operation-second', { content: 'another synthetic intent' }), false);
    expect(second.resumed).toBe(false);
    expect(second.pending.directory).not.toBe(first.pending.directory);
    expect(findPending(scope, 'operation-first')).toEqual(first.pending);
    expect(findPending(scope, 'operation-second')).toEqual(second.pending);
    expect(() => findPending(scope)).toThrow(/recovery/i);
  });

  it('does not let an old acknowledgement remove a later identical intent', () => {
    const old = reservePersonal(scope, request('operation-old'), false);
    expect(releasePersonal(old.pending)).toBe(true);
    const next = reservePersonal(scope, request('operation-new'), false);
    expect(next.pending.directory).toBe(old.pending.directory);
    expect(next.pending.file).not.toBe(old.pending.file);
    expect(releasePersonal(old.pending)).toBe(true);
    expect(findPending(scope, 'operation-new')).toEqual(next.pending);
  });

  it('persists only opaque marker fields, never content, credentials or agent labels', () => {
    const item = reservePersonal(scope, request('operation-first'), false);
    const relativeFile = relative(root, item.pending.file);
    expect(relativeFile.startsWith('..')).toBe(false);
    const saved = readFileSync(item.pending.file, 'utf8');
    const diskNames = readdirSync(item.pending.directory).join(' ') + ' ' + relativeFile;
    expect(JSON.parse(saved)).toEqual({
      version: 1, scope, operationId: 'operation-first', requestHash: personalDigest(request('operation-first')),
    });
    for (const secret of ['synthetic-body', 'synthetic-title', 'synthetic-label', 'synthetic-agent', 'synthetic-credential', endpoint]) {
      expect(saved + diskNames).not.toContain(secret);
    }
    const transition = personalRequest.parse({
      action: 'archive', operationId: 'operation-archive', agent: 'synthetic-auditor',
      id: 'fa5f0b1b-2ed3-4b66-82cf-032da958ea65', reason: 'synthetic-reason',
    }) as PersonalMutation;
    const audit = reservePersonal(scope, transition, false);
    const auditDisk = readFileSync(audit.pending.file, 'utf8') + relative(root, audit.pending.file);
    expect(auditDisk).not.toContain('synthetic-reason');
    expect(auditDisk).not.toContain('synthetic-auditor');
  });

  it('rejects corrupted and unexpected marker contents', () => {
    const item = reservePersonal(scope, request('operation-first'), false);
    writeFileSync(item.pending.file, '{broken', { mode: 0o600 });
    expect(() => findPending(scope)).toThrow();
    expect(() => reservePersonal(scope, request('operation-next'), false)).toThrow();
    writeFileSync(item.pending.file, JSON.stringify({
      version: 1, scope, operationId: 'operation-first', requestHash: personalDigest(request('operation-first')),
      content: 'unexpected',
    }), { mode: 0o600 });
    expect(() => findPending(scope)).toThrow();
  });
});
