import { readHookStdin, resolveHookStdinTimeoutMs, resolveHookTimeoutMs, runHookWithDeadline } from '../hooks/lifecycle.js';
import { effectiveHomeDirectory } from '../project/launch-root.js';
import { readRemoteProfile, type RemoteProfile } from './remote-profile.js';

/** Select the remote route before any local hook IPC, runtime or project initialization. */
export async function routeRemoteHook(args: string[]): Promise<boolean> {
  let profile: RemoteProfile | undefined;
  try {
    profile = readRemoteProfile(effectiveHomeDirectory());
    if (!profile) return false;
  } catch {
    // An unreadable profile cannot select local capture.
  }
  await runHookWithDeadline({
    timeoutMs: Math.min(resolveHookTimeoutMs(), 4000),
    run: async () => {
      try {
        const input = await readHookStdin(process.stdin, Math.min(resolveHookStdinTimeoutMs(), 1000), 65536);
        if (!profile) throw new Error();
        let output: { continue: true } = { continue: true };
        if (profile.hooks?.brief || profile.hooks?.verification) {
          const payload = JSON.parse(input);
          const index = args.indexOf('--event');
          const event = index >= 0 ? args[index + 1] : args.find(arg => arg.startsWith('--event='))?.slice(8);
          const name = event ?? payload?.hook_event_name;
          if (name === 'SessionStart' || name === 'PostToolUse') {
            // The separate bundle keeps the normal hook fast path lightweight.
            const url = new URL('./remote-hook.js', import.meta.url);
            const { handleRemoteHook } = await import(url.href) as typeof import('./remote-hook.js');
            output = await handleRemoteHook(profile, payload, event);
          }
        }
        await new Promise<void>(resolve => process.stdout.write(JSON.stringify(output), () => resolve()));
      } catch {
        throw new Error('Remote hook did not complete. No local fallback was used.');
      }
    },
  });
  return true;
}
