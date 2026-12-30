// Keep the heap-selecting parent small. A URL keeps the runtime out of this
// bundle and resolves it next to the launcher even when --cwd changes.
import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

// Keep this standalone launcher in sync with effectiveHomeDirectory. The
// runtime validates the profile, including explicit opt-out and read errors.
function needsProfileCheck() {
  const home = process.platform === 'win32'
    ? process.env.USERPROFILE?.trim() || process.env.HOME?.trim()
    : process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  try {
    return !!lstatSync(resolve(home || homedir(), '.memorix', 'remote.json'), { throwIfNoEntry: false });
  } catch {
    return true;
  }
}

const stdio = new URL('./stdio-entry.js', import.meta.url);
const resources = new URL('./resources-entry.js', import.meta.url);
const piped = process.argv.length === 2 && (!process.stdin.isTTY || !process.stdout.isTTY);
const serves = process.argv[2] === 'serve' && !process.argv.some(a => a === '-h' || a === '--help');
const shortcut = process.argv[2] === 'resources' ? resources : (serves || piped) ? stdio : null;
const target = shortcut && existsSync(shortcut) && !needsProfileCheck()
  ? shortcut : new URL('./index-runtime.js', import.meta.url);
await import(target.href);
