import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRemoteMaintain } from '../../src/cli/commands/remote-maintain.js';

const { maintain } = vi.hoisted(() => ({ maintain: vi.fn() }));
vi.mock('../../src/remote/maintenance.js', () => ({ runRemoteMaintenance: maintain }));

describe('remote-maintain CLI', () => {
  const args = ['--account-id', 'alice', '--project-id', 'team/catalog', '--origin', 'https://example.invalid/team/catalog.git'];
  const dataDir = resolve('synthetic', 'remote-data');
  const accessDir = resolve('synthetic', 'remote-access');
  const originalExit = process.exitCode;
  const stdout: string[] = [];
  const stderr: string[] = [];

  beforeEach(() => {
    process.exitCode = undefined;
    vi.stubEnv('MEMORIX_REMOTE_DATA_DIR', dataDir);
    vi.stubEnv('MEMORIX_REMOTE_ACCESS_DIR', accessDir);
    stdout.length = 0;
    stderr.length = 0;
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { stdout.push(String(chunk)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { stderr.push(String(chunk)); return true; });
    maintain.mockReset();
    maintain.mockReturnValue({ state: 'ready', processed: 0, pruned: 0, failed: 0 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    maintain.mockReset();
    process.exitCode = originalExit;
  });

  it('defaults to a dry run without pruning', async () => {
    await runRemoteMaintain(args);
    expect(maintain).toHaveBeenCalledTimes(1);
    const options = maintain.mock.calls[0][0];
    expect(options).toMatchObject({
      accountId: 'alice', projectId: 'team/catalog', apply: false,
      dataDir, accessDir,
    });
    expect(options).not.toHaveProperty('retainCompleted');
    expect(stdout).toHaveLength(1);
    expect(stderr).toHaveLength(0);
    expect(process.exitCode).toBeUndefined();
  });

  it('preserves an explicit zero retention with apply', async () => {
    await runRemoteMaintain([...args, '--apply', '--retain-completed', '0']);
    expect(maintain).toHaveBeenCalledTimes(1);
    expect(maintain.mock.calls[0][0]).toMatchObject({ apply: true, retainCompleted: 0 });
    expect(stderr).toHaveLength(0);
  });

  it.each([
    ['duplicate account', ['--account-id', 'bob']],
    ['unknown flag', ['--unknown']],
    ['inline boolean', ['--apply=false']],
    ['boolean value', ['--apply', 'true']],
    ['positional argument', ['extra']],
    ['watch without apply', ['--watch']],
    ['zero limit', ['--limit', '0']],
    ['excess limit', ['--limit', '101']],
    ['non-decimal limit', ['--limit', '0x10']],
  ])('rejects %s', async (_label, extra) => {
    await runRemoteMaintain([...args, ...extra]);
    expect(maintain).not.toHaveBeenCalled();
    expect(stdout).toHaveLength(0);
    expect(stderr).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  });

  it.each(['MEMORIX_REMOTE_DATA_DIR', 'MEMORIX_REMOTE_ACCESS_DIR'])('rejects an empty %s', async (name) => {
    vi.stubEnv(name, '  ');
    await runRemoteMaintain(args);
    expect(maintain).not.toHaveBeenCalled();
    expect(stderr).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  });

  it('does not expose sensitive diagnostics', async () => {
    const marker = 'SYNTHETIC_PRIVATE_MARKER';
    maintain.mockImplementation(() => { throw new Error(marker); });
    await runRemoteMaintain(args);
    expect(stdout).toHaveLength(0);
    expect(stderr).toHaveLength(1);
    expect([...stdout, ...stderr].join('')).not.toContain(marker);
    expect(process.exitCode).toBe(1);
  });

  it('returns a nonzero exit code for a busy single batch', async () => {
    maintain.mockReturnValue({ state: 'busy', processed: 0, pruned: 0, failed: 0 });
    await runRemoteMaintain(args);
    expect(maintain).toHaveBeenCalledTimes(1);
    expect(stdout).toHaveLength(1);
    expect(stderr).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });
});
