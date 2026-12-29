import { defineCommand } from 'citty';
import { runRemoteMaintenance } from '../../remote/maintenance.js';

const HELP = `Usage: memorix remote-maintain --account-id ID --project-id ID --origin SSH_OR_HTTPS [options]

Runs a bounded remote maintenance batch; defaults to a dry run.
Uses MEMORIX_REMOTE_DATA_DIR and MEMORIX_REMOTE_ACCESS_DIR.
  --apply                    Apply changes
  --watch                    Repeat in this process (requires --apply)
  --limit N                  Maximum jobs per batch (1..100)
  --budget-ms N              Batch time budget (1..250)
  --interval-ms N            Watch interval (250..60000; default 1000)
  --retain-completed N       Retain completed jobs; explicit value enables pruning (0..100000)
  --min-free-mib N           Minimum free disk space (1..1000000000)
  --max-database-mib N       Maximum database size (1..1000000000)
  --help                     Show this help
`;

const VALUE_FLAGS = new Set([
  'account-id', 'project-id', 'origin', 'limit', 'budget-ms', 'interval-ms',
  'retain-completed', 'min-free-mib', 'max-database-mib',
]);
const BOOLEAN_FLAGS = new Set(['apply', 'watch']);

function parseArguments(argv: string[]) {
  if (argv.length === 1 && argv[0] === '--help') return { help: true as const };
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!match) throw new Error('Invalid arguments');
    const [, name, inline] = match;
    if (values.has(name) || flags.has(name)) throw new Error('Invalid arguments');
    if (BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) throw new Error('Invalid arguments');
      flags.add(name);
    } else if (VALUE_FLAGS.has(name)) {
      const value = inline === undefined ? argv[++i] : inline;
      if (value === undefined || !value.trim() || value.startsWith('-')) throw new Error('Invalid arguments');
      values.set(name, value);
    } else {
      throw new Error('Invalid arguments');
    }
  }
  const required = (name: string) => {
    const value = values.get(name);
    if (!value || !value.trim()) throw new Error('Invalid arguments');
    return value;
  };
  const number = (name: string, min: number, max: number): number | undefined => {
    const value = values.get(name);
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value)) throw new Error('Invalid arguments');
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error('Invalid arguments');
    return parsed;
  };
  const apply = flags.has('apply');
  const watch = flags.has('watch');
  if (watch && !apply) throw new Error('Invalid arguments');
  return {
    help: false as const,
    dataDir: process.env.MEMORIX_REMOTE_DATA_DIR ?? '',
    accessDir: process.env.MEMORIX_REMOTE_ACCESS_DIR ?? '',
    accountId: required('account-id'), projectId: required('project-id'), origin: required('origin'),
    apply, watch,
    limit: number('limit', 1, 100), budgetMs: number('budget-ms', 1, 250),
    intervalMs: number('interval-ms', 250, 60_000) ?? 1000,
    retainCompleted: number('retain-completed', 0, 100_000),
    minFreeMiB: number('min-free-mib', 1, 1_000_000_000),
    maxDatabaseMiB: number('max-database-mib', 1, 1_000_000_000),
  };
}

export async function runRemoteMaintain(argv: string[]): Promise<void> {
  try {
    const parsed = parseArguments(argv);
    if (parsed.help) { process.stdout.write(HELP); return; }
    const { watch, intervalMs, help: _help, ...rawOptions } = parsed;
    const options = Object.fromEntries(Object.entries(rawOptions).filter(([, value]) => value !== undefined)) as typeof rawOptions;
    if (!options.dataDir.trim() || !options.accessDir.trim()) throw new Error('Missing directories');
    let previousState: string | undefined;
    let lastOutput = 0;
    const runBatch = () => {
      const result = runRemoteMaintenance({ ...options, quietMs: watch ? 250 : 0 });
      const { state, processed, pruned, failed } = result;
      const now = Date.now();
      if (!watch || previousState === undefined || state !== previousState || processed || pruned || failed || now - lastOutput >= 60_000) {
        process.stdout.write(JSON.stringify(result) + '\n');
        lastOutput = now;
      }
      previousState = state;
      if (!watch && (state !== 'ready' || failed > 0)) process.exitCode = 1;
      return state;
    };
    const initialState = runBatch();
    if (!watch) return;
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let stopped = false;
      const cleanup = () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        process.off('SIGTERM', stop);
        process.off('SIGINT', stop);
      };
      const stop = () => {
        cleanup();
        resolve();
      };
      const schedule = (state: string) => {
        // Offset a busy retry from periodic writers. Only capacity alarms need a long pause.
        const pause = state === 'busy' ? intervalMs + 100 : state === 'ready' ? intervalMs : Math.max(intervalMs, 5000);
        timer = setTimeout(() => {
          if (stopped) return;
          try { schedule(runBatch()); } catch { cleanup(); reject(new Error('Maintenance failed')); }
        }, pause);
      };
      process.on('SIGTERM', stop);
      process.on('SIGINT', stop);
      schedule(initialState);
    });
  } catch {
    process.stderr.write('Remote maintenance failed. Check the arguments and administrator access.\n');
    process.exitCode = 1;
  }
}

export default defineCommand({
  meta: { name: 'remote-maintain', description: 'Run bounded remote maintenance as an administrator' },
  async run({ rawArgs }) { await runRemoteMaintain(rawArgs); },
});
