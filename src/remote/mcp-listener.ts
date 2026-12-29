import { existsSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { isLoopbackHost } from '../cli/commands/http-mcp-transport.js';
import { parseTcpPort } from '../cli/port.js';
import { assertWritableSnapshot } from './database.js';
import { createRemoteMcpHandler } from './mcp-http.js';

interface RemoteListenerOptions {
  host: string;
  port?: string;
  timeoutMs: number;
  maxSessions: number;
  allowWrites?: boolean;
  allowStatefulWrites?: boolean;
  allowSessions?: boolean;
  allowPersonal?: boolean;
  allowPersonalContext?: boolean;
}

export async function startRemoteMcp({ host, port: rawPort, timeoutMs, maxSessions, allowWrites, allowStatefulWrites, allowSessions, allowPersonal, allowPersonalContext }: RemoteListenerOptions) {
  if (allowStatefulWrites && !allowWrites) throw new Error('Stateful writes require remote writes.');
  if (allowPersonalContext && !allowPersonal) throw new Error('Remote personal context requires personal access.');
  if (allowSessions && !allowWrites) throw new Error('Remote sessions require remote writes.');
  if (!isLoopbackHost(host)) throw new Error('Remote reads require a loopback listener and protected forwarding.');
  if (process.env.MEMORIX_HTTP_AUTH_TOKEN?.trim()) {
    throw new Error('Remote reads require per-device credentials. Use a separate process without MEMORIX_HTTP_AUTH_TOKEN.');
  }
  const dataDir = process.env.MEMORIX_REMOTE_DATA_DIR;
  const accessDir = process.env.MEMORIX_REMOTE_ACCESS_DIR;
  if (!dataDir || !accessDir || !isAbsolute(dataDir) || !isAbsolute(accessDir)
      || !existsSync(join(dataDir, 'memorix.db')) || !existsSync(join(accessDir, 'remote-access.sqlite'))
      || realpathSync(dataDir) === realpathSync(accessDir)) {
    throw new Error('Set MEMORIX_REMOTE_DATA_DIR and MEMORIX_REMOTE_ACCESS_DIR to separate, prepared absolute directories.');
  }
  const port = parseTcpPort(rawPort, 3211);
  if (allowWrites) assertWritableSnapshot(join(dataDir, 'memorix.db'));
  const remote = createRemoteMcpHandler({
    dataDir, accessDir, timeoutMs, maxSessions,
    ...(allowWrites ? { allowWrites: true } : {}),
    ...(allowStatefulWrites === true ? { allowStatefulWrites: true } : {}),
    ...(allowSessions ? { allowSessions: true } : {}),
    ...(allowPersonal ? { allowPersonal: true } : {}),
    ...(allowPersonalContext ? { allowPersonalContext: true } : {}),
  });
  const http = createServer(remote.handle);
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(port, host === '[::1]' ? '::1' : host, () => {
        http.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await remote.close();
    throw error;
  }
  console.error(`[memorix] Remote ${allowWrites ? 'read-write' : 'read-only'} MCP listening on port ${port}`);
  const stop = () => {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    http.close(() => { void remote.close(); });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
