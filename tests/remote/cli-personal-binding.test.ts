import { afterEach, describe, expect, it, vi } from 'vitest';
import { readPersonalSelection } from '../../src/cli/remote-personal.js';
import * as transport from '../../src/cli/remote-transport.js';

const profile = { endpoint: 'https://example.invalid/mcp', credential: 'a'.repeat(43), personalContext: true };
const origin = 'https://example.invalid/library/catalog';
const projectId = 'library/catalog';
const task = 'Draft the weekly report';
const personal = { version: 1, read: true, write: false, context: true, binding: 'a'.repeat(64) };
const caps = { ok: true, projectId, action: 'capabilities', personal: { ...personal, context: false } };
const diagnostics = { status: 'empty', eligible: 0, selected: 0, lexical: 0, belowThreshold: 0, truncated: 0, suppressed: 0 };
const context = { ok: true, projectId, personal, task, selection: { items: [], diagnostics } };
const response = (structuredContent: unknown) => ({ jsonrpc: '2.0', id: 1, result: { structuredContent } });
const read = () => readPersonalSelection(profile, origin, projectId, task);

describe('verified personal context before CLI projection', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('verifies the authorized project and grant even when nothing matches', async () => {
    const send = vi.spyOn(transport, 'postRemoteMcp').mockResolvedValueOnce(response(caps)).mockResolvedValueOnce(response(context));
    await expect(read()).resolves.toEqual(context.selection);
    expect(send.mock.calls.map(call => call.slice(2))).toEqual([
      ['memorix_long_term', { action: 'capabilities' }], ['memorix_personal_context', { task }],
    ]);
  });

  it.each([
    ['missing tool', { jsonrpc: '2.0', id: 1, error: { code: -32601 } }, 'unsupported'],
    ['revoked grant', { jsonrpc: '2.0', id: 1, result: { isError: true, structuredContent: { ok: false, code: 'forbidden' } } }, 'forbidden'],
    ['invalid binding', response({ ...context, projectId: 'other/project' }), 'invalid_response'],
    ['inconsistent denial', response({ ok: false, code: 'forbidden' }), 'invalid_response'],
  ] as const)('identifies %s at preflight and selection without returning a partial brief', async (_label, reply, code) => {
    const send = vi.spyOn(transport, 'postRemoteMcp').mockResolvedValue(reply);
    await expect(read()).rejects.toMatchObject({ code });
    expect(send).toHaveBeenCalledOnce();
    send.mockResolvedValueOnce(response(caps));
    await expect(read()).rejects.toMatchObject({ code });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('does not send a task after an inconsistent preflight', async () => {
    const send = vi.spyOn(transport, 'postRemoteMcp').mockResolvedValue(response({ ...caps, projectId: 'other/project' }));
    await expect(read()).rejects.toThrow(/Unverified/);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    { ...response(context), id: 2 },
    { ...response(context), error: { code: -1 } },
    { ...response(context), result: { structuredContent: context, isError: true } },
    response({ ...context, task: 'Different task' }),
    response({ ...context, projectId: 'archive/catalog' }),
    response({ ...context, personal: { ...personal, binding: 'b'.repeat(64) } }),
    response({ ...context, personal: { ...personal, write: true } }),
    response({ ...context, personal: { ...personal, context: false } }),
    response({ ...context, selection: { items: [], diagnostics: { ...diagnostics, selected: 1 } } }),
    response({ ...context, selection: { items: [], diagnostics: { ...diagnostics, status: 'idle' } } }),
    response({ ...context, selection: { items: [{ ownerId: 'unexpected' }], diagnostics } }),
    response({ ok: false, code: 'forbidden' }),
  ])('stops on inconsistent or incomplete responses %#', async value => {
    vi.spyOn(transport, 'postRemoteMcp').mockResolvedValueOnce(response(caps)).mockResolvedValueOnce(value);
    await expect(read()).rejects.toThrow(/Unverified/);
  });

  it('does not contact the service without explicit opt-in or with an oversized task', async () => {
    const send = vi.spyOn(transport, 'postRemoteMcp').mockRejectedValue(new Error('unexpected request'));
    await expect(readPersonalSelection({ ...profile, personalContext: false }, origin, projectId, task)).rejects.toThrow(/opt-in/);
    await expect(readPersonalSelection(profile, origin, projectId, task.repeat(200))).rejects.toThrow(/4096/);
    expect(send).not.toHaveBeenCalled();
  });
});
