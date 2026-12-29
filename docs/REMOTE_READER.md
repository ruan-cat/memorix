# Experimental remote reader

`memorix/remote-reader` is an experimental opt-in API for Node.js 22.19 or newer. Importing it starts no listener and grants no access. The [optional HTTP MCP mode](#optional-http-mcp-mode) uses the same reader. Local Git binding remains the default.

## Local administration

A trusted operator must confirm the historical project ID and its origin before registering them. Each normalized origin has one historical ID and each ID has one origin in the registry. A same-named repository on another host requires a separately confirmed historical ID. Ambiguous aliases are blocked. Do not serve data previously mixed between repositories. Do not grant access if the origin is uncertain. Only bind historical projects already present in the selected database.

Run issuance, rotation and revocation as separate operator actions. Supply absolute, separately configured directories through the environment. Deliver each issued credential through a protected out-of-band channel. Never display it. Replace `protectedHandoff` with the host's secure handoff implementation.

```js
import { registerRemoteProject, grantRemoteDevice, revokeRemoteDevice } from 'memorix/remote-reader';

const { MEMORIX_DATA_DIR: dataDir, MEMORIX_ACCESS_DIR: accessDir } = process.env;
if (!dataDir || !accessDir) throw new Error('Configure absolute data and access directories');
const origin = 'https://forge.example.invalid/team/catalog.git';
const device = { accountId: 'alice', deviceId: 'laptop' };
registerRemoteProject(accessDir, { accountId: 'alice', origin, projectId: 'archive/catalog' });
const issued = grantRemoteDevice(accessDir, { ...device, origins: [origin] });
await protectedHandoff(issued);

// Later, rotation replaces the entire list of projects for this device.
const rotated = grantRemoteDevice(accessDir, { ...device, origins: [origin] });
await protectedHandoff(rotated);

// Later, withdraw the device's grants.
revokeRemoteDevice(accessDir, device);
```

Possession of this [bearer credential](https://www.rfc-editor.org/rfc/rfc6750.html#section-5.3) grants access. Verify the owner and the device separately. Every request rechecks the grant, including on an existing connection. Revoke or rotate a credential immediately if the device is lost.

## Host integration

The host owns transport and must protect it with TLS or a private Unix socket. This example constructs a handler without starting a public listener.

```js
import { createServer } from 'node:http';
import { createRemoteReadHandler } from 'memorix/remote-reader';

const { MEMORIX_DATA_DIR: dataDir, MEMORIX_ACCESS_DIR: accessDir } = process.env;
if (!dataDir || !accessDir) throw new Error('Configure absolute data and access directories');
const server = createServer(createRemoteReadHandler({ dataDir, accessDir }));
// Attach server to the host's protected transport.
```

Mount the memory directory and the grant registry read-only in the serving process. Ensure the operator and reader see the same live registry. Keep the registry separate from memory data, with private directory permissions.

The operator can serve a consistent standalone SQLite backup in rollback journal mode, or expose the live WAL directory through a read-only mount. Opening a WAL database on a writable filesystem can create [SQLite sidecars](https://www.sqlite.org/wal.html#read_only_databases) even with a read-only connection. The reader checks the [file header](https://www.sqlite.org/fileformat2.html#file_format_version_numbers) before opening it. WAL mode requires readable `-wal` and `-shm` files and denies write access by the reader to the directory and shared index. If these checks fail, the reader returns `unavailable`. Never copy just the main file from a live WAL database. Only the operator prepares snapshots, and the serving process never changes journal mode.

## Optional HTTP MCP mode

The experimental native listener can be started with `memorix serve-http --remote-read-only --host 127.0.0.1 --port 3211`. Set `MEMORIX_REMOTE_DATA_DIR` and `MEMORIX_REMOTE_ACCESS_DIR` to separate prepared absolute directories. The listener does not discover configuration. Use secure private forwarding to reach the loopback listener. Do not set `MEMORIX_HTTP_AUTH_TOKEN` or use local `--cwd`, `--mode` or `--vector-backfill-limit` options in this mode.

Every request to the read-only `/mcp` endpoint requires a per-device bearer credential in `Authorization` and the complete Git HTTPS or SSH origin in `Mcp-Project-Origin`. Do not send local project-root or project-handle headers. Only set the origin header for this dedicated listener. The ordinary local `/mcp` endpoint now returns HTTP 400 if a client sends that header.

| Tool | Read-only behavior |
| --- | --- |
| `memorix_session_start` | Checks the binding. Optional `agent` is descriptive. No business session is written and `projectRoot` is not accepted. |
| `memorix_search` | Searches the selected project using `query`. Optional `limit` ranges from 1 to 50 and defaults to 20. |
| `memorix_detail` | Reads 1 to 20 observation `ids` within the selected project. |
| `memorix_history` | Reads the retained history for one observation `id`. |

Tool results include `structuredContent` and text. The read-only mode does not provide stored business sessions, a dashboard, write tools or vector tools. The separate [business session opt-in](#remote-business-sessions) requires the read-write listener. A separate [personal grant](#personal-long-term-memory) enables personal reads on either listener. Personal writes require the read-write listener.

The listener checks device access before looking up any session. Missing credentials return HTTP 401. A revoked or replaced credential or a denied origin returns HTTP 403, even on a previously authorized connection. Check the device grant and origin before retrying.

Legacy clients initialize a session pinned to the device, normalized origin and historical project ID. An authorized request with an expired, terminated, mismatched or pre-restart session returns HTTP 404. Confirm the intended origin and initialize a fresh session for it. `MEMORIX_SESSION_TIMEOUT_MS` uses the same timeout parser as the normal listener. Modern protocol `2026-07-28` uses per-request metadata and does not issue session IDs or project handles.

`MEMORIX_MAX_HTTP_SESSIONS` limits concurrent legacy sessions. If the limit is reached, a new initialization can reclaim idle sessions whose device credentials were rotated or revoked. Live grants and in-flight requests are retained. The server responds with HTTP 429 if no slot is available.

`GET /health` reports the mode for liveness only. Use `memorix_session_start` to check the selected binding and capabilities.

## Manual CLI reads

Run a [read-only listener](#optional-http-mcp-mode) with the CLI projection on the server. Register the historical project and grant this device access first. The operator supplies a private route to the listener and the device credential separately. Use a dedicated client account or test home when trying the profile. It applies to the entire `memorix` command in that home.

1. Store just the issued device credential in `~/.memorix/remote.key`. Use an owner-only regular file (0600 on Unix, a private user ACL on Windows). Keep it out of repositories and command lines.
2. Create `~/.memorix/remote.json` in the client home. The example targets a private local forward. Plain HTTP is restricted to `127.0.0.1` or `[::1]`. HTTPS requires a trusted endpoint. Use exactly the `/mcp` path with no URL credentials, query string or fragment. Redirects are refused.

```json
{ "enabled": true, "endpoint": "http://127.0.0.1:3211/mcp" }
```

Run your usual commands. The CLI handles stateless MCP requests and reads structured results directly.

```bash
memorix search --cwd /path/to/repo --query "release checklist" --json
memorix memory search --cwd /path/to/repo --query "release" --quality thorough --limit 5 --json
memorix memory detail --cwd /path/to/repo --ids 1,3 --json
memorix memory detail --cwd /path/to/repo --topic-key release --json
memorix memory history --cwd /path/to/repo --id 1 --json
memorix context --cwd /path/to/repo "release checklist" --refresh never --brief-json
```

The CLI selects the Git root using `--cwd` (alias `--project-root`), then `MEMORIX_PROJECT_ROOT`, then the current directory. It sends the normalized origin and read arguments. The server selects the authorized historical ID. In JSON, `project.rootPath` is the local Git root and `project.id` is the server binding. A repository's configuration cannot set the remote endpoint. The existing `server.mcp_url` and sync settings do not opt the CLI into remote reads.

| Command | Remote behavior |
| --- | --- |
| `search` and `memory search` | Return `project`, `entries` and `retrieval`. The CLI defaults to 10 results and accepts 1–50, with up to 512 query characters. Only active observations are eligible. |
| `memory detail` | Return `project` and `documents`. Numeric IDs, `obs:ID`, same-project `obs:ID@PROJECT` and exact topic keys are supported. Batches use at most 20 unique IDs per call. A missing single observation fails. Batches omit unavailable IDs. Mini-skills and cross-project references are unsupported. |
| `memory history` | Return `project` and retained `revisions` for one positive observation ID. An empty or unauthorized history fails. |
| `context` | Produce a text brief, `--brief-json` or detailed `--json` from up to three eligible matches. With no task, use recent visible observations. The JSON retains the supplied task and reports whether its search query used only the first 512 characters. `--refresh auto` and `never` perform no scan. Code, session history and workflow selection are unavailable. `--agent` records the intended target only. |

The CLI requests `view: "cli"` on the existing search and detail tools. The default MCP response stays compact. The CLI view adds sanitized facts and concepts, observation metadata, matching fields and a retrieval receipt. File lists, attachment URLs, embeddings and agent allowlists are excluded. Search is lexical. `fast` uses title and narrative. The default `balanced` also searches facts and concepts. `thorough` adds FTS token prefixes or bounded literal alternatives for CJK and unindexed input. No profile invokes embedding, rewrite or reranking providers. The receipt reports the selected quality and actual mode. Candidate counts cover inspected eligible hits through the first extra result.

An authorized search without matches succeeds with empty entries. A failed connection, revoked access, invalid binding or malformed response returns a nonzero exit code with a diagnostic on stderr. JSON reads produce no successful payload on failure. No local memory lookup or write is attempted. The read-only profile refuses writes, refresh-always, fallback budgets and session actions. Use a compatible server before enabling this profile.

Remote observation reads cover eligible project records only. Omit the audience selector or use `--visibility project`. A team or personal visibility filter, a non-project scope, or an owner ID on these reads fails with `unsupported`. Earlier experimental clients could ignore the visibility filter and return project rows. Use `memory long-term` for authorized user preferences. Team observations, personal observations and project or team long-term records have no remote read or write route here. A personal write grant cannot authorize a project operation, and a project writer needs a separate personal grant.

To explicitly return to local mode, replace the JSON with `{ "enabled": false }`. A missing profile also retains the local default. A broken selected profile fails closed. Keep any server process under a separate home with no client profile. Choosing the profile does not copy or migrate memories.

## Inspect remote memory in the terminal

`memory manage` is a live read-only view of the selected remote project or of separately authorized personal long-term memory. Use the existing profile and native CLI. It opens no new ports, never starts the local dashboard and does not cache a management view. It requires a selected remote profile. The ordinary CLI and local dashboard remain available in local mode.

```sh
memorix --cwd ./my-project memory manage
memorix --cwd ./my-project memory manage --limit 10 --json
memorix --cwd ./my-project memory manage --id 42
memorix --cwd ./my-project memory manage --scope personal --all --json
memorix --cwd ./my-project memory manage --scope personal --id USER_MEMORY_UUID
```

The default view shows up to 20 recent active project observations. Use `--limit` for 1 to 50 entries. When `hasMore` is true the result is incomplete. This view has no pagination. Use a targeted `memory search` and inspect a known project ID for older results. A project detail requires both an authorized record and matching history. Resolve and archive hide the record and clear retained prior snapshots. The current body and the operation receipt remain stored. The view does not physically delete or restore data.

The personal view checks the active personal grant and binding on every request. It omits inactive records from the default list. Pass `--all` only for a personal list. An authorized bare UUID can inspect a retained inactive record and its events. A personal archive is a lifecycle transition. It does not erase the body, audit evidence or prior backups. The tool never mixes personal items into the default project list.

## Optional project hooks

Both `memorix hook` and the standalone `memorix-hook` check the user profile before local hook IPC. Previously the standalone executable could still feed the local daemon while manual commands used a remote profile. With an enabled profile it now skips all local capture, including during an outage. A broken profile also skips local handling. To keep local hooks, use a separate local home without a remote profile or explicitly disable the profile for that home. There is no automatic migration or upload of a previous local hook store.

Test an isolated device profile first. Use a matching CLI and standalone executable from the same build. Old clients can reject the extra profile field. Offer the new action only on a server that supports it. An offline or incompatible remote service never causes manual or local capture. Host execution continues on hook errors. A warning on stderr is a diagnostic, and a continue response does not confirm a write.

```json
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:24677/mcp",
  "write": true,
  "hooks": {
    "origins": ["https://atlas.example.invalid/library/catalog"],
    "brief": true,
    "verification": true,
    "queue": true
  }
}
```

Each option defaults to off. Allow one to eight distinct Git origins. SSH and HTTPS aliases map to the same origin. Run the hook inside the intended checkout. If the host supplies a working directory it must match the process directory. The local Git root and the service grant determine the project. No client brand, actor or session ID is required.

- **Brief.** On `SessionStart`, fetch up to three authorized active project records. Return untrusted reference data in `hookSpecificOutput.additionalContext`. Long records become references. The hook never forwards a user prompt for matching. For personal preferences and exceptions, use the manual task brief with the complete task.
- **Verification.** With a writer-enabled profile and a project write grant, `PostToolUse` can record the first observation of an exact Bash command. Accepted values are `npm test`, `npm run test`, `npm run build`, `pnpm run test` and `pnpm run build`. Both npm test forms share one label. No flags, shell expressions, tool results, paths, source, prompts or transcripts are captured. The client sends a recipe code and its fixed operation ID. The server records that the command was observed with outcome unknown. It does not execute a command or create a verified claim. Each of four recipes can create one active project observation. The same receipt is returned on replay, even after archival. A conflicting topic is never overwritten.
- **Queue.** Optional with verification. Up to 16 private markers in `~/.memorix/remote-hook-pending` hold digests scoped to the origin, endpoint, credential and recipe. Reserve before submitting. A permitted session start retries at most one pending recipe, checking its original receipt first. A failed lookup does not authorize resending. A confirmed missing receipt permits a retry. Markers do not follow a rotated credential or a changed endpoint. Reconcile outstanding operations under the original grant before planned rotation. A full or invalid queue blocks further queued submissions. The authorized brief is still attempted.
- **Limits.** Remote input must reach EOF within one second and fit in 64 KiB. The remote hook deadline is at most four seconds including up to 1.2 seconds for an operation lookup and retry. Tests and diagnostics for the hook protocol cannot establish that a host displayed or used the returned context.

## Manual CLI writes

This experimental path targets an isolated, prepared SQLite database containing existing projects. Work on a disposable copy. Use the same account, confirmed origin mapping and private transport as for [manual reads](#manual-cli-reads). Keep a separate read-only service if a client needs the earlier configuration.

1. Set the two server directories described under [HTTP MCP](#optional-http-mcp-mode). Give the service write access to the standalone memory database and its directory. Use SQLite DELETE journal mode. Keep the live access directory mounted read-only. Keep general workers off this copy. For operator-controlled processing see [bounded project maintenance](#run-bounded-project-maintenance). Start `memorix serve-http --remote-read-write --host 127.0.0.1 --port 3211` in a separate home. The two remote server flags are mutually exclusive. The writer checks the snapshot and lets SQLite recover an interrupted transaction before accepting requests. It refuses WAL files and does not migrate databases.
2. An operator grants writes to a subset of the device's read origins. Use `grantRemoteDevice(accessDir, { ...device, origins: [origin], writeOrigins: [origin] })` in the [issuance procedure](#local-administration). Deliver the new credential privately. Issuing a replacement rotates the credential and replaces the entire allowlist. Omitting `writeOrigins` leaves the device read-only.
3. Install the device key as for reads. Opt in with the following user-level `~/.memorix/remote.json` on the client. A writer-enabled profile can still use the read commands. Keep the original two-field profile for older read-only CLIs, which reject the new field.

```json
{ "enabled": true, "endpoint": "http://127.0.0.1:3211/mcp", "write": true }
```

Run each example against your test checkout with a fresh operation ID per intended change. Replace 42 with the ID from the store receipt. The final two commands show equivalent ways to request the same archive.

```bash
memorix memory store --cwd /path/to/repo --topic-key release --title "Release" --text "Review the build first" --expected-revision 0 --operation-id create-42 --json
memorix memory operation --cwd /path/to/repo --operation-id create-42 --json
memorix memory resolve --cwd /path/to/repo --ids 42 --dry-run --json
memorix memory resolve --cwd /path/to/repo --id 42 --expected-revision 1 --operation-id resolve-42 --json
memorix memory archive --cwd /path/to/repo --id 42 --operation-id archive-42 --json
memorix memory resolve --cwd /path/to/repo --id 42 --status archived --operation-id archive-42 --json
```

### Recovering an uncertain outcome

Choose a unique, nonsecret `--operation-id` before sending a command that you may need to recover. Use 1–128 ASCII letters, digits, dots, underscores or hyphens, beginning with a letter or digit. The CLI generates a UUID when omitted. Saving your own ID also covers losing the CLI process before it can print one.

| Observed result | Next action |
| --- | --- |
| Success with `receipt` | Record the ID and revision for each change. A later `replayed: true` returns this original result even if the row has since changed. Read current state separately. |
| Nonzero exit with `outcome: unknown` | Read the operation ID from stderr. Restore connectivity, then run `memory operation` as an authorized writer in the same account and project. |
| Lookup reports `not_found` | No committed receipt was visible at that instant. An earlier request may still be running. Retry only with the identical request and ID. |
| `operation_conflict` or `revision_conflict` | The ID already belongs to another payload, or the expected topic revision is stale. Inspect the earlier receipt and current state before planning a new action. |
| Access denied | Check all three opt-ins and the Git origin with the operator. Rotation and revocation affect lookup and replay too. |

There is no automatic switch to local storage, retry queue or background delivery. `--operation-id` and `--expected-revision` on memory commands require an enabled remote profile. Keep backups of the entire database including the receipt table. Restoring a snapshot that predates the write also loses its replay record.

### Contention and restart

Use one active write listener per prepared database. HTTP writes and explicit handoffs share a four-second lock-wait budget per request. When SQLite reports a busy lock, the listener yields to the event loop between attempts so a health check or an independent receipt lookup can make progress. Each attempt rechecks the device grant. A blocked commit can be retried only after an explicit rollback. In that case the next attempt acquires the final write lock before repeating any work. The ordinary local Git workflow and synchronous callers retain their existing behavior.

This budget covers lock waiting only. It does not guarantee response latency. A successful health check does not establish that a write succeeded. Treat a missing response or storage error as uncertain and follow the [receipt lookup procedure](#recovering-an-uncertain-outcome). Do not generate a replacement operation ID for the same change.

After an unexpected process exit, leave the prepared database and any adjacent rollback journal together. The write listener opens the database for recovery before it starts serving read requests. Verify an acknowledged operation and its current observation after restart. Keep a separate recoverable backup for loss of the host or volume. See [SQLite rollback journals](https://www.sqlite.org/lockingv3.html) and [atomic commit](https://www.sqlite.org/atomiccommit.html).

### Write scope and retention

By default the read-write listener exposes `memorix_operation` to authorized devices over modern stateless MCP. Its actions are `store`, `resolve`, `archive` and `lookup`. The four existing tools remain read views. The binding returned by a read tool describes its own read capabilities.

For clients that initialize a stateful MCP session, an operator can explicitly enable the same project operations on the [prepared read-write listener](#manual-cli-writes).

```sh
memorix serve-http --remote-read-write --remote-stateful-writes --host 127.0.0.1 --port 3211
```

The additional flag defaults to off and requires `--remote-read-write`. Omit it when restarting the listener to return stateful clients to the default behavior. Reconnect and check `tools/list` on the intended project. This option applies to every stateful client with a device write grant for that origin. The server checks the grant on each operation. Changing client brands or the optional `agent` label on `memorix_session_start` requires no new identity registration. Leave actor overrides off project CLI commands. Each device still needs its own grant.

Both transports share the project receipt ledger. After a lost response, look up the original operation ID before retrying the same change. Reconnecting does not create a new operation ID. A transport session grants no access to personal records or business handoffs. Those features have [separate personal grants](#personal-long-term-memory) and a [business session option](#remote-business-sessions).

- The server checks the grant and project on each request. The ledger key combines account, historical project ID and operation ID. The validated request digest includes its revision condition. The row, history, counters, projection work and metadata-only receipt commit in [one SQLite transaction](https://www.sqlite.org/lang_transaction.html). There is no receipt expiry job. A replay leaves the write generation unchanged.
- `store` accepts project observations, an explicit topic key or the usual suggestion derived from type and title, plus entity, facts and concepts. Use a stable explicit key for later edits. Files, probes, private and team writes, actor overrides and store previews are unsupported. Revision 0 means create only. A positive `--expected-revision` checks the current body revision. Omitting it permits an update to the current eligible topic. With a fresh ID an identical normalized body is acknowledged as unchanged. A stale revision still fails. A new ID cannot protect an old retry after another edit.
- `resolve` and `archive` accept up to 100 distinct positive IDs. A missing, private or out-of-project item rejects the whole change. The optional revision applies to each ID. `--dry-run` lists candidates and unavailable IDs without issuing a receipt or reserving an ID. Status changes keep the current body and revision. A resolved row can be archived. These commands do not physically delete the row or schedule expiry.
- Eligible active topics retain up to 50 prior bodies. Resolving or archiving clears those prior topic snapshots. The receipt reports `historyRemoved` and retention limits. Remote store cannot restore an inactive topic. The receipt cannot reconstruct removed text. Back up the test database before irreversible history changes.
- Search reads the current SQLite state. Changed observations queue project projection work and explicit active stores also queue claim derivation. The listener runs no worker, vector backfill or model calls. Pending jobs do not indicate that downstream indexes have been rebuilt.

### Check the maintenance backlog

Budget space for the operation ledger and queued work as well as the observations. Each new explicit, active project observation can leave both an `observation-project` job and a `claim-derive` job pending. Edits can reuse pending jobs for that observation. Restarting this listener does not drain them.

To measure growth, run this read-only query on consistent, isolated copies at successive checkpoints. Compare the counts, attempt totals and database size before increasing the trial load.

```sql
SELECT kind, status, COUNT(*) AS jobs, SUM(attempts) AS attempts
FROM maintenance_jobs
GROUP BY kind, status
ORDER BY kind, status;
```

Keep the local control plane and general maintenance workers off this database. Deleting pending rows discards unfinished work. Deleting receipts breaks idempotent retries.

### Run bounded project maintenance

The optional `remote-maintain` command is for the operator of a prepared standalone server. It runs in a separate process. It never starts from a client request, a hook, a restart of the listener or a device grant. Use the same two absolute directories as the listener. Mount the access registry read-only. Anyone able to open the data directory as the service user already has database access. Keep both directories private.

First inspect a registered project. Use the exact server account, historical project ID and Git origin registered for the project. The local administrator does not supply a device secret or Agent identity.

```sh
memorix remote-maintain --account-id alice --project-id library/catalog --origin https://atlas.example.invalid/library/catalog.git
```

Without `--apply`, the command only reports counters. Check the current backup, free space, pending work and database size. Run one explicit batch to verify the results before starting a watch. These example limits are for a disposable test instance.

```sh
memorix remote-maintain --account-id alice --project-id library/catalog --origin https://atlas.example.invalid/library/catalog.git --apply --limit 8 --budget-ms 40
memorix remote-maintain --account-id alice --project-id library/catalog --origin https://atlas.example.invalid/library/catalog.git --apply --watch --limit 32 --budget-ms 60 --interval-ms 1000 --min-free-mib 512 --max-database-mib 1024 --retain-completed 128
```

- Only `observation-project` and `claim-derive` are eligible. The worker can use existing code metadata and does not scan a checkout. Each projection, its follow-up requests and acknowledgement use the same transaction. A crash rolls that unit back. A competing writer makes the worker yield. Unexpired leases, other projects and other kinds are left alone.
- Knowledge compilation, lint and workflow indexing may remain queued. No model, embedding, vector backfill, repository refresh or personal job is run. A successful operation receipt does not guarantee a completed projection.
- The default batch admits at most 8 jobs within a 40 ms scheduling window. This is a limit on starting another job. A single synchronous job, reporting and storage latency can extend elapsed time. Use an external CPU, memory and I/O quota for hard resource bounds. A watch repeats in the current process, emits newline-delimited JSON on activity, state changes or heartbeat, and exits on SIGINT or SIGTERM. Stop the watch before copying or switching stores.
- Watch mode defers a fresh batch when a pending source has just changed. It checks for a 250 ms quiet interval on each poll. A job at least five seconds old can progress during a burst. This scheduling preference cannot guarantee a completion time under continuous contention. One-shot batches do not apply the wait.
- By default, completed jobs are retained. `--retain-completed N` keeps recent completions within the two selected kinds combined. Zero requests removal of every eligible completion. A batch deletes at most `--limit` completions, so a large old history takes multiple batches to converge. This does not expire failed jobs, observations, revisions, grants or operation receipts. It cannot restore removed job diagnostics.
- The default free-space floor is 512 MiB and the default database threshold is 1,024 MiB. The worker pauses at the threshold. It does not cap foreground writes, rewrite the file, run VACUUM or enforce a provider spending limit. Keep room for rollback journals. Compare `databaseBytes` and `reusableBytes`. Reusable pages do not necessarily reduce the file length.
- Inspect `outstanding`, `oldestMs`, `failedTotal`, `other`, `processed`, `pruned` and `failed`. An attempted job that needs retry counts in the batch failure count. A single batch exits nonzero on contention, pressure or a failed attempt. A watch backs off on `busy`, `disk` or `size`. A bad binding or an unexpected database error stops it. Recheck project registration, aliases, storage and the queue before resuming.

## Remote business sessions

For explicit project handoffs, add `--remote-sessions` to the [read-write listener](#manual-cli-writes). It requires `--remote-read-write` and the same prepared writable DELETE-mode database, private transport and per-device write grant. The CLI client also needs `"write": true` in its user profile. A read-only profile or device cannot use these session actions. The opt-in does not start a dashboard, team coordination or background synchronization.

```bash
memorix serve-http --remote-read-write --remote-sessions --host 127.0.0.1 --port 3211
memorix session start --cwd /path/to/repo --agent codex --session-id handoff-1 --json
memorix session end --cwd /path/to/repo --session-id handoff-1 --summary "Reviewed the change. Run the focused test next." --json
memorix session context --cwd /path/to/repo --limit 3 --json
memorix resume --cwd /path/to/repo "focused test" --refresh never --brief-json
memorix memory history --cwd /path/to/repo --id 42 --json
```

Start requires an agent name. The CLI generates a session ID if omitted. A caller can supply a stable ID to retry an uncertain start. End requires that ID and a nonempty summary. Only the same authorized device can end its session. Repeating the same start or end is acknowledged as a replay. Check `session.status` on retry. A completed session stays completed, so use a new ID for the next handoff. Reusing the ID with different parameters or a different summary is a conflict. Multiple devices can have active sessions without closing each other. Context lists up to 10 explicitly completed remote sessions (default 3) in the authorized account and project. A later start returns the most recent completed summary as `previousContext`. `resume` (or `context --resume`) adds that project handoff to its bounded remote brief and requires the session opt-in. History is a separate read operation for one eligible observation and remains available to read-only devices.

Native MCP clients call `memorix_session` with `{"action":"start","sessionId":"handoff-1","agent":"codex"}`, `{"action":"end","sessionId":"handoff-1","summary":"Run the focused test next."}`, or `{"action":"context","limit":3}`. It is separate from `memorix_session_start`, which only checks the remote binding and creates no business session. The session tool is available on the explicitly enabled listener to devices with a write grant. Its business session ID is distinct from a legacy MCP transport session ID.

The business session's `agent` field records its source. Reuse the original label, session ID and device when retrying that start. A different authorized device or client can read the completed handoff in a fresh session. Project observation calls do not require a business session.

An end summary is a deliberate publication to other authorized devices in the same account and project. Review it before sending and include only information intended for that audience. The server filters recognized credential patterns. Keep secrets out of summaries. Local session history, transcripts, local files and pre-existing session summaries are not implicitly synchronized or imported. Existing unassociated sessions are excluded from remote context. Keep credentials private and rotate or revoke a lost device. Preserve both the database and its remote session ownership records in backups. Restoring an older snapshot can remove later handoffs and replay state.

## Personal long-term memory

This experimental opt-in adds an independent personal grant to an existing Git binding. Use a disposable standalone database in DELETE journal mode with the native long-term tables and at least one observation in each bound project. Keep the access registry separate. The service still runs without the client repositories. Existing project grants and the project binding's `global: false` retain their current meaning.

### Verify the person at enrollment

The operator must verify a stable person within the account. Assign the same pair of account and person identifiers to that person's other devices. Keep distinct people separate even when they share an account, project or display name. If the operator cannot establish a unique match, issue only a project grant. The registry maps the pair to an opaque owner. Devices, client labels, project paths and local `MEMORIX_USER_ID` values cannot select it.

Use the [administrative API](#local-administration) with a new synthetic device or an intentionally rotated device. Passing the same device again replaces **all** its grants. Explicitly include any project write origins the device should retain.

```js
const issued = grantRemoteDevice(accessDir, {
  accountId: 'alice',
  deviceId: 'example-tablet',
  origins: [origin],
  personal: { personId: 'verified-person-1', access: 'read' },
});
await protectedHandoff(issued);
```

Use an origin registered to that account. For personal writes, change the personal grant to `access: 'write'`, enable `"write": true` in the [client profile](#manual-cli-reads) and use a write-enabled listener. Project write permissions are independent. Revoking one device leaves the owner mapping and its records available to other authorized devices. Registry administration and device credential delivery remain operator responsibilities.

### Use the native command

Add `--remote-personal` to a dedicated `serve-http --remote-read-only` or `serve-http --remote-read-write` listener. The CLI checks capabilities on each invocation. Try the commands below with a synthetic profile and repository. Set `MEMORY_ID` to the UUID returned by `add` before running `show`.

```bash
memorix memory long-term capabilities --cwd /path/to/repo --json
memorix memory long-term list --cwd /path/to/repo --limit 20 --json
memorix memory long-term add --scope user --portability portable --title "Format" --text "Start with three lines." --cwd /path/to/repo --json
memorix memory long-term show --id "$MEMORY_ID" --cwd /path/to/repo --json
```

| Request | Behavior |
| --- | --- |
| `capabilities` | Returns a versioned personal binding and effective read and write permissions. Treat the binding as private. `context: false` means automatic personal selection in remote briefs is unavailable. |
| `add` | Requires explicit `--scope user`. Portability defaults to `project-bound`. Use `portable` to allow this person to read the record in another authorized project. A tentative statement stays a candidate. The manual source is recorded by the service. |
| `list`, `show` | The default list can include candidates. It excludes archived and superseded records unless `--all` is supplied. The limit defaults to 50 and ranges from 1 to 100. Use `durable:<uuid>` to require an eligible record. A plain UUID can show history. Reads leave access counters unchanged. |
| `replace` | Send an eligible old `--id`, a `--reason`, and the complete new record including `--scope user` and matching portability. This commits the new version, supersession, evidence and one receipt together. Tentative updates leave the old rule unchanged. |
| `qualify`, `approve`, `archive`, `supersede` | Supply `--id` and `--reason`. Supersession also requires `--superseded-by` with an eligible record for the same user and portability. The original record and its events remain available. |

For the new personal commands, `--as` supplies an optional self-reported audit label on writes. It cannot change authorization. The JSON project identifies the current request. Personal results omit raw owner IDs and source references. Local records, project observations and team memories stay outside this path. An explicit migration would require separate verification. Project search and business session summaries remain separate. Personal context is off by default.

### Include personal preferences in a task brief

Enable `--remote-personal --remote-personal-context` on a dedicated remote listener. A device needs both the project grant and a separate personal read grant. In the experimental CLI profile, add `"personalContext": true` to the existing enabled profile. Retain `"write": true` only when intentionally enabling writes. Older experimental CLIs may reject unknown profile fields. Remove the new field before reverting the client.

```bash
memorix memory long-term capabilities --cwd /path/to/repo --json
memorix context --cwd /path/to/repo "Draft a weekly report title" --refresh never --brief-json
```

The CLI checks the effective capability with an empty task and reports `personal.context: true` on success. With the option enabled, `context` and an authorized `resume` request a separate selection for the complete task, verify its project and personal binding, then render it alongside project context. A missing tool, invalid response, denied access or unavailable service stops the command. A successful empty selection is valid. The personal query accepts at most 4096 UTF-16 code units. The 512-character project search limit still applies to the project query. Keep secrets out of task text.

For a failed remote brief, check the exit status and read JSON from stderr. A classified `code` distinguishes a missing tool (`unsupported`), rejected access (`forbidden`), a connection or service failure (`unavailable`) and an unverifiable reply (`invalid_response`). The personal capabilities command keeps `context_unavailable` when its optional context check fails and can add a more specific `reason`. A failed check produces no partial brief, even when the project read succeeded. On MCP, check the JSON-RPC error, tool error flag and structured result as well as the HTTP status.

The read-only MCP tool `memorix_personal_context` accepts only `{"task":"..."}`. It is discoverable by authorized clients of either protocol when enabled on the listener. The original `memorix_long_term` v1 response keeps `context: false` for compatibility. Discover the separate tool or call it with an empty task to check support. The CLI profile controls CLI behavior only. A native MCP client decides when to call a tool. Starting an agent alone does not guarantee recall.

The service checks current enrollment, provenance, scope and lifecycle before ranking. It looks beyond the manual list page and retains up to three lexical matches. An empty task returns no personal records. User-portable records can travel to other authorized projects of the same person. Project-bound records stay in their origin project. Matches are suggestions and explicit task constraints take precedence. Read-only selection neither embeds text nor changes access counters.

Compare `receipt.retrieval.durable.selected` with the rendered references in `receipt.selected` and the actual `brief`. The `delivered` count covers complete summaries. A rule whose conditions would be shortened is represented by a detail reference, counted separately in `referenceOnly` when shown. Read it with `memory long-term show --id durable:<uuid>` before applying it. The full task remains in the JSON `task` field even when the brief refers back to it. Check current state again before relying on an old brief, especially after supersession or archive.

### Replace a preference without an overlap

Use `replace` when a new preference should immediately take the place of an active one. A separate `add` followed by `supersede` can expose both rules until the second command succeeds. Keep using `supersede` to link two existing records.

```bash
memorix memory long-term replace --id "$MEMORY_ID" --reason "New report format" --scope user --portability portable --title "Weekly report title" --applicability "When no title is specified" --text "Use the team name." --cwd /path/to/repo --json
```

Use an experimental client and service with this action in `memorix_long_term`. Check the old record, its project access and portability first. Replacement takes all new fields, including any conditions that still apply. The response identifies the new record in `receipt.id` and the old record in `receipt.replaces`. The previous UUID remains available for historical inspection. A stale target cannot replace a newer record. Archive the active replacement to withdraw it. The original rule stays superseded.

### Recover a personal write

After `outcome_unknown`, **repeat the original command on the same client profile**. The CLI reuses the pending operation ID across process restarts and agent changes. Alternatively, `memorix memory long-term operation --cwd /path/to/repo --json` checks the single pending receipt. With multiple pending writes, repeat the matching command or select a known `--operation-id`. A missing receipt leaves the operation pending. A mismatch in the bound user, endpoint, project or request stops automatic recovery.

If a device key was rotated, use the new key for the same verified person, original endpoint and project. The same command can still recover the original operation even when the agent label changes. If a different user is active, restore the original profile before retrying. A `no_pending` result applies to the current binding. Identical intent under another binding can return `pending_conflict`. Leave the original marker intact.

The CLI stores IDs and fingerprints in `~/.memorix/remote-personal-pending`. Protect that directory with the same account permissions as the profile. Keep it until the outcome is confirmed. It contains no memory bodies, reasons or device credentials. Automatic recovery needs the original profile state. A fresh device cannot infer an unknown ID. After a verified success, a new add with a fresh ID creates a new record.

Native MCP clients on either protocol use `memorix_long_term` with an `action` from the table. Start with `{"action":"capabilities"}`. For `add`, send `scope`, `kind`, `portability`, `title`, `content` and a unique `operationId`. Supply the same operation ID and intent on retry. Use `{"action":"operation","operationId":"example-42"}` for an authorized lookup. A replay carries the original receipt alongside the current memory state, which may have changed.

Preserve the complete memory database, enrollment records, operation receipts and the matching registry in a coordinated backup. A partial ledger fails closed. Losing both enrollment and receipt tables, or restoring a stale registry, requires operator reconciliation before accepting writes. Never infer ownership from a local owner string.

## Request contract

Send `POST /v1/remote/read` with `Content-Type: application/json` and one `Authorization: Bearer` header carrying the issued credential. Content encoding is unsupported. The UTF-8 JSON body is limited to 8192 bytes. Extra fields are rejected. `origin` is a nonempty Git origin of at most 1024 characters. Send one JSON object per request.

```jsonl
{ "action": "bind", "origin": "<origin>" }
{ "action": "search", "origin": "<origin>", "query": "<query>", "limit": 10 }
{ "action": "get", "origin": "<origin>", "id": 1 }
{ "action": "history", "origin": "<origin>", "id": 1 }
```

Search `query` is nonempty after trimming, at most 512 characters and cannot contain NUL. `limit` is optional, from 1 to 50, default 10. IDs are positive safe integers. Accepted origins use HTTPS, SSH with user `git`, or Git SCP-style syntax. Host case is normalized and repository path case is preserved. Only the default HTTPS and SSH ports are accepted.

Success is HTTP 200 with `ok: true`, `binding` and `data`. The binding identifies the project, read-only mode and capabilities. Bind returns null data. Get returns an observation or null. Search and history return arrays. Observations contain `id`, `revision`, `title` and `narrative`. Search also returns `retrieval` with `mode` and `resultCount`. Responses use `Cache-Control: no-store`.

A failure contains only `ok: false` and `code`. HTTP 400 signals `invalid_request`, 403 signals `denied` and 503 signals `unavailable`. After a denial, ask the operator to check the device grant and the origin mapping. For 503, check directory permissions, WAL readiness and the observation and revision schemas. Do not switch to another project or search globally.

## Read scope

Only eligible, project-visible current records and retained visible topic history are exposed. Search matches title and narrative lexically, newest ID first. CJK queries use literal matching. The reader has no global search, write, file, vector or maintenance access. An absent FTS table also selects literal matching. The response reports the actual method as `fts` or `literal`. An inaccessible observation and a missing observation have the same empty result. A binding receipt carries no authority for later reads.
