import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('checks the remote profile before entering local stdio or resource shortcuts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memorix-launch-profile-'));
  try {
    const entry = join(root, 'index.mjs');
    await copyFile(new URL('../../src/cli/launcher.ts', import.meta.url), entry);
    for (const name of ['index-runtime', 'stdio-entry', 'resources-entry']) {
      await writeFile(join(root, name + '.js'), `console.log('${name}')`);
    }
    const launch = (args: string[]) => execFileSync(process.execPath, [entry, ...args], {
      cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root }, encoding: 'utf8',
    }).trim();
    expect(launch(['serve'])).toBe('stdio-entry');
    expect(launch([])).toBe('stdio-entry');
    expect(launch(['resources'])).toBe('resources-entry');
    await mkdir(join(root, '.memorix'));
    for (const config of ['{"enabled":true}', '{']) {
      await writeFile(join(root, '.memorix', 'remote.json'), config);
      for (const args of [['serve'], [], ['resources']]) expect(launch(args)).toBe('index-runtime');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
