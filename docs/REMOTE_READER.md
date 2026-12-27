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

Tool results include `structuredContent` and text. This mode does not provide stored business sessions, a dashboard, write tools or vector tools.

The listener checks device access before looking up any session. Missing credentials return HTTP 401. A revoked or replaced credential or a denied origin returns HTTP 403, even on a previously authorized connection. Check the device grant and origin before retrying.

Legacy clients initialize a session pinned to the device, normalized origin and historical project ID. An authorized request with an expired, terminated, mismatched or pre-restart session returns HTTP 404. Confirm the intended origin and initialize a fresh session for it. `MEMORIX_SESSION_TIMEOUT_MS` uses the same timeout parser as the normal listener. Modern protocol `2026-07-28` uses per-request metadata and does not issue session IDs or project handles.

`MEMORIX_MAX_HTTP_SESSIONS` limits concurrent legacy sessions. If the limit is reached, a new initialization can reclaim idle sessions whose device credentials were rotated or revoked. Live grants and in-flight requests are retained. The server responds with HTTP 429 if no slot is available.

`GET /health` reports the mode for liveness only. Use `memorix_session_start` to check the selected binding and capabilities.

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

Only eligible, project-visible current records and retained visible topic history are exposed. Search matches title and narrative lexically, newest ID first. CJK queries use literal matching. There is no global search, write, file, vector or maintenance access. An absent FTS table also selects literal matching. The response reports the actual method as `fts` or `literal`. An inaccessible observation and a missing observation have the same empty result. A binding receipt carries no authority for later reads.
