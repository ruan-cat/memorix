import { parseArgs, stripVTControlCharacters } from 'node:util';
import { emitResult, resolveCliGitProject } from './commands/operator-shared.js';
import type { RemoteProfile } from './remote-profile.js';
import { createRemoteCliReader } from './remote-transport.js';
import { RemoteCliError } from './remote-error.js';

const invalid = () => new RemoteCliError('unsupported',
  'Use memory manage [--scope project|personal] [--id ID | --limit 1..50] [--all (personal list only)] [--json].');
const line = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').trim();
const listNote = (n: number, more: boolean) => 'Showing ' + n + (more ? ' entries. More are available.' : ' entries.');

/** Live, read-only terminal views. Reuse the CLI and personal authorization paths. */
export async function runRemoteManage(profile: RemoteProfile, args: string[]) {
  const { values, tokens } = parseArgs({
    args, strict: true, allowPositionals: false, tokens: true,
    options: { scope: { type: 'string' }, id: { type: 'string' }, limit: { type: 'string' },
      json: { type: 'boolean' }, all: { type: 'boolean' } },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option' || seen.has(token.name)) throw invalid();
    seen.add(token.name);
  }
  const { id, json, scope = 'project' } = values;
  if (id !== undefined && (!id || values.limit !== undefined || values.all)) throw invalid();
  if (values.limit !== undefined && !/^[1-9]\d?$/.test(values.limit)) throw invalid();
  const limit = Number(values.limit ?? 20);
  if (limit > 50 || (scope !== 'personal' && (scope !== 'project' || values.all))) throw invalid();
  const view = { scope, readOnly: true };
  if (scope === 'personal') {
    const { runRemotePersonalCli } = await import('./remote-personal.js');
    const input = id ? ['show', '--id', id] : ['list', '--limit', String(limit + 1), ...(values.all ? ['--all'] : [])];
    return runRemotePersonalCli(profile, input, page => {
      const header = 'Personal memory  /  read only';
      const base = { ...view, projectId: page.projectId };
      if (page.action === 'show') {
        const { memory, events } = page;
        const text = [header, memory.id + '  [' + memory.state + '] ' + line(memory.title),
          line(memory.content), memory.applicability && 'Applies when ' + line(memory.applicability),
          memory.supersededBy && 'Replaced by ' + memory.supersededBy, 'Events: ' + events.length,
          'Archiving hides the item from active results and retains the record.'].filter(Boolean).join('\n');
        return emitResult({ ...base, memory, events, physicalDelete: false }, text, json);
      }
      const entries = page.memories.slice(0, limit).map(({ memory }) => ({
        id: memory.id, title: memory.title, state: memory.state, portability: memory.portability,
        updatedAt: memory.updatedAt, supersededBy: memory.supersededBy,
      }));
      const hasMore = page.memories.length > limit;
      const text = [header, values.all ? 'Including archived and replaced records' : 'Active records',
        ...entries.map(row => row.id + '  [' + row.state + '] ' + line(row.title)),
        listNote(entries.length, hasMore), 'Inspect with memory manage --scope personal --id ID'].join('\n');
      emitResult({ ...base, entries, limit, hasMore, all: !!values.all }, text, json);
    });
  }

  const { project } = resolveCliGitProject();
  if (!project.gitRemote) throw new Error('Remote management requires a Git origin.');
  const reader = createRemoteCliReader(profile, project.gitRemote);
  if (!id) {
    const { entries, projectId, retrieval } = await reader.search('*', 'fast', limit, true);
    const hasMore = retrieval.omittedByLimit > 0;
    const text = ['Project ' + projectId + '  /  active records  /  read only',
      ...entries.map(item => '#' + item.id + '  [' + item.type + '] ' + line(item.title)),
      listNote(entries.length, hasMore), 'Inspect the current record and history with memory manage --id ID'].join('\n');
    return emitResult({ ...view, projectId, entries, limit, hasMore }, text, json);
  }

  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw invalid();
  const { documents, projectId } = await reader.detail([Number(id)]);
  const document = documents[0];
  if (!document) throw new RemoteCliError('unavailable', 'No readable active project record.');
  const { revisions } = await reader.history(Number(id));
  const latest = revisions.at(-1);
  if (!latest || latest.title !== document.title || latest.narrative !== document.narrative) {
    throw new RemoteCliError('invalid_response', 'The record and its history could not be verified together. Refresh the view.');
  }
  const retention = { currentBody: 'retained', topicHistory: 'cleared-on-transition', physicalDelete: false, remoteRestore: false };
  const text = ['Project ' + projectId + '  /  read only', '#' + id + '  r' + latest.revision + '  ' + line(document.title),
    line(document.narrative), 'History (retained versions only)',
    ...revisions.slice(0, -1).map(row => 'r' + row.revision + '  ' + line(row.title) + '  ' + line(row.narrative)),
    'Resolving or archiving clears prior snapshots and retains the current body.',
    'No remote restore or physical deletion.'].join('\n');
  emitResult({ ...view, projectId, document, revisions, retention }, text, json);
}
