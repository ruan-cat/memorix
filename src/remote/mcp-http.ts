import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod/v4';
import {
  ensureMcpAccept, HttpPayloadTooLargeError, isLocalHttpRequest, parseJsonBody, patchMcpResponse,
} from '../cli/commands/http-mcp-transport.js';
import { createMcpStartupDiscoverResult, getMcpServerInfo, MCP_MODERN_PROTOCOL_VERSION } from '../server/mcp-discovery.js';
import { activeDeviceDigests, deviceDigest, withRemotePersonalGrant, withRemoteWriteGrant } from './access.js';
import { callRemoteHttpTool, remoteTools } from './mcp-tools.js';
import { waitForRemoteLock, withRemoteLockBudget } from './lock-wait.js';
import { operationInput } from './operation.js';
import { normalizeRemoteOrigin } from './origin.js';
import { personalContextInput } from './personal-context-contract.js';
import { personalInput } from './personal-contract.js';
import { readRemoteProject, type RemoteReadConfig } from './reader.js';
import { runRemoteSession, sessionInput } from './session.js';
import { runRemoteOperation } from './write.js';

const tools: Tool[] = Object.entries(remoteTools).map(([name, { description, schema }]) => ({
  name, description, annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }) as Tool['inputSchema'],
}));

interface Options extends RemoteReadConfig {
  timeoutMs: number;
  maxSessions: number;
  now?: () => number;
  allowWrites?: boolean;
  allowStatefulWrites?: boolean;
  allowSessions?: boolean;
  allowPersonal?: boolean;
  allowPersonalContext?: boolean;
}

const operationTool: Tool = {
  name: 'memorix_operation',
  description: 'Store, resolve or archive project observations, or look up a committed operation by ID. Reuse the same operationId when retrying. Capture is reserved for opted-in verification hooks.',
  inputSchema: z.toJSONSchema(operationInput, { target: 'draft-7', io: 'input' }) as Tool['inputSchema'],
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
};

async function operationCall(config: Options, token: string, origin: string, args: unknown, signal: AbortSignal) {
  // Both transports recheck the device write grant inside each operation, including lock retries.
  const result = await waitForRemoteLock(signal, attempt => runRemoteOperation(config, token, origin, args, attempt));
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    structuredContent: { ...result }, isError: !result.ok,
  };
}

const personalTool: Tool = {
  name: 'memorix_long_term',
  description: 'Personal user records only. Check capabilities first. Use list and show for reading. Use replace with an active id, complete new fields and reason to change a preference atomically. Keep the same operationId when retrying any write. Use operation to verify the receipt.',
  inputSchema: z.toJSONSchema(personalInput, { target: 'draft-7', io: 'input' }) as Tool['inputSchema'],
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
};

const personalContextTool: Tool = {
  name: 'memorix_personal_context',
  description: 'Before answering a task that may depend on user preferences, look up applicable personal rules. Pass the complete task with its exceptions. Explicit instructions take precedence. An empty task checks availability only.',
  inputSchema: z.toJSONSchema(personalContextInput, { target: 'draft-7', io: 'input' }) as Tool['inputSchema'],
  annotations: { readOnlyHint: true, openWorldHint: false },
};

async function personalContextCall(config: Options, token: string, origin: string, args: unknown, signal: AbortSignal) {
  const { runRemotePersonalContext } = await import('./personal.js');
  const page = await waitForRemoteLock(signal, attempt => runRemotePersonalContext(config, token, origin, args, attempt));
  return { content: [{ type: 'text' as const, text: JSON.stringify(page) }], structuredContent: { ...page }, isError: !page.ok };
}

function personalEnabled(config: Options, token: string, origin: string) {
  return config.allowPersonal && withRemotePersonalGrant(config.accessDir, token, origin, () => true);
}

async function personalCall(config: Options, token: string, origin: string, args: unknown, signal: AbortSignal) {
  const { runRemotePersonal } = await import('./personal.js');
  const page = await waitForRemoteLock(signal, attempt => runRemotePersonal(config, token, origin, args, attempt));
  return { content: [{ type: 'text' as const, text: JSON.stringify(page) }], structuredContent: { ...page }, isError: !page.ok };
}

const sessionTool: Tool = {
  name: 'memorix_session',
  description: 'Use context to read completed project handoffs. Explicit start requires sessionId and agent. End on the original device with sessionId and a project-visible summary.',
  inputSchema: z.toJSONSchema(sessionInput, { target: 'draft-7', io: 'input' }) as Tool['inputSchema'],
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

function sessionEnabled(config: Options, token: string, origin: string) {
  return config.allowWrites && config.allowSessions && withRemoteWriteGrant(config.accessDir, token, origin, () => true);
}

async function sessionCall(config: Options, token: string, origin: string, args: unknown, signal: AbortSignal) {
  const page = await waitForRemoteLock(signal, attempt => runRemoteSession(config, token, origin, args, attempt));
  return { content: [{ type: 'text' as const, text: JSON.stringify(page) }], structuredContent: { ...page }, isError: !page.ok };
}

interface Session {
  transport: StreamableHTTPServerTransport;
  device: string;
  origin: string;
  projectId: string;
  touched: number;
  active: number;
}

function fail(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message } }));
}

// The legacy transport retains the origin. Each call supplies its own device grant.
function legacyServer(config: Options, origin: string) {
  const server = new Server(getMcpServerInfo(), { capabilities: { tools: {} } });
  const statefulWrites = config.allowWrites === true && config.allowStatefulWrites === true;
  server.setRequestHandler(ListToolsRequestSchema, (_, extra) => {
    const token = extra.authInfo?.token ?? '';
    const available = [...tools];
    if (statefulWrites && withRemoteWriteGrant(config.accessDir, token, origin, () => true)) available.push(operationTool);
    if (sessionEnabled(config, token, origin)) available.push(sessionTool);
    if (personalEnabled(config, token, origin)) {
      available.push(personalTool);
      if (config.allowPersonalContext) available.push(personalContextTool);
    }
    return { tools: available };
  });
  server.setRequestHandler(CallToolRequestSchema, ({ params }, extra) => {
    const token = extra.authInfo?.token ?? '';
    if (params.name === operationTool.name && statefulWrites) {
      return operationCall(config, token, origin, params.arguments, extra.signal);
    }
    if (params.name === personalContextTool.name && config.allowPersonal && config.allowPersonalContext) {
      return personalContextCall(config, token, origin, params.arguments, extra.signal);
    }
    if (params.name === personalTool.name && config.allowPersonal) {
      return personalCall(config, token, origin, params.arguments, extra.signal);
    }
    if (params.name === sessionTool.name && config.allowSessions && config.allowWrites) {
      return sessionCall(config, token, origin, params.arguments, extra.signal);
    }
    return callRemoteHttpTool(config, token, origin, params.name, params.arguments ?? {}, extra.signal);
  });
  return server;
}

export function createRemoteMcpHandler(options: Options) {
  const { timeoutMs, maxSessions, now = Date.now } = options;
  const sessions = new Map<string, Session>();
  const pending = new Set<Session>();

  function retireIdle(expired: (session: Session) => boolean) {
    for (const [id, session] of sessions) {
      if (session.active || !expired(session)) continue;
      sessions.delete(id);
      void session.transport.close().catch(() => {});
    }
  }
  function expireIdle() {
    if (timeoutMs) {
      const cutoff = now() - timeoutMs;
      retireIdle(session => session.touched <= cutoff);
    }
  }
  const sweep = timeoutMs ? setInterval(expireIdle, Math.min(timeoutMs, 60_000)).unref() : undefined;

  // Compiling a fresh schema per request retains a validator per call in the SDK.
  // Share only the static input validator, never the server, handler or grant.
  let personalContextSchema: ReturnType<typeof fromJsonSchema> | undefined;
  let personalSchema: ReturnType<typeof fromJsonSchema> | undefined;
  let operationSchema: ReturnType<typeof fromJsonSchema> | undefined;

  // The modern SDK builds one server per request. There is no project cache,
  // session, file-system binding or persistent handle in this mode.
  const modern = toNodeHandler(createMcpHandler(({ requestInfo }) => {
    const server = new McpServer(getMcpServerInfo());
    const token = requestInfo?.headers.get('authorization')?.slice(7) ?? '';
    const origin = requestInfo?.headers.get('mcp-project-origin') ?? '';
    for (const tool of tools) {
      server.registerTool(tool.name, {
        description: tool.description, inputSchema: fromJsonSchema(tool.inputSchema),
        annotations: tool.annotations,
      }, (args, request) => callRemoteHttpTool(options, token, origin, tool.name, args, request.mcpReq.signal));
    }
    if (personalEnabled(options, token, origin)) {
      if (options.allowPersonalContext) {
        personalContextSchema ??= fromJsonSchema(personalContextTool.inputSchema);
        server.registerTool(personalContextTool.name, {
          description: personalContextTool.description, inputSchema: personalContextSchema,
          annotations: personalContextTool.annotations,
        }, async (args, request) => personalContextCall(options, token, origin, args, request.mcpReq.signal));
      }
      personalSchema ??= fromJsonSchema(personalTool.inputSchema);
      server.registerTool(personalTool.name, {
        description: personalTool.description, inputSchema: personalSchema,
        annotations: personalTool.annotations,
      }, async (args, request) => personalCall(options, token, origin, args, request.mcpReq.signal));
    }
    if (options.allowWrites && withRemoteWriteGrant(options.accessDir, token, origin, () => true)) {
      if (options.allowSessions) {
        server.registerTool(sessionTool.name, {
          description: sessionTool.description, inputSchema: fromJsonSchema(sessionTool.inputSchema),
          annotations: sessionTool.annotations,
        }, async (args, request) => sessionCall(options, token, origin, args, request.mcpReq.signal));
      }
      operationSchema ??= fromJsonSchema(operationTool.inputSchema);
      server.registerTool(operationTool.name, {
        description: operationTool.description,
        inputSchema: operationSchema,
        annotations: operationTool.annotations,
      }, async (args, request) => operationCall(options, token, origin, args, request.mcpReq.signal));
    }
    return server;
  }, { legacy: 'reject', responseMode: 'auto' }));

  async function route(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    if (!isLocalHttpRequest(req.headers.host, req.headers.origin)) return fail(res, 403, 'Local transport required');
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', mode: options.allowWrites ? 'remote-read-write' : 'remote-read-only' }));
      return;
    }
    if (req.url !== '/mcp') return fail(res, 404, 'Not found');
    if (req.method !== 'POST' && req.method !== 'DELETE') {
      res.setHeader('Allow', 'POST, DELETE');
      return fail(res, 405, 'Method not allowed');
    }
    const headers = req.headersDistinct;
    const credential = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!credential || headers.authorization?.length !== 1) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return fail(res, 401, 'Device credential required');
    }
    if (headers['mcp-project-root'] || headers['mcp-project-handle'] ||
        (headers['mcp-session-id'] && headers['mcp-session-id'].length !== 1)) {
      return fail(res, 400, 'Unsupported project or session selector');
    }
    const origins = headers['mcp-project-origin'];
    const origin = origins?.length === 1 && normalizeRemoteOrigin(origins[0]);
    if (!origin) return fail(res, 403, 'Access denied');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    const binding = await waitForRemoteLock(controller.signal, attempt =>
      readRemoteProject(options, credential, { action: 'bind', origin }, attempt))
      .finally(() => res.off('close', cancel));
    if (controller.signal.aborted || res.destroyed) return;
    if (!binding.ok) {
      if (binding.code === 'unavailable' || binding.code === 'storage_error') return fail(res, 503, 'Read store unavailable');
      return fail(res, 403, 'Access denied');
    }
    const device = deviceDigest(credential);
    const projectId = binding.binding.projectId;
    const sessionId = headers['mcp-session-id']?.[0];
    ensureMcpAccept(req);
    const body = req.method === 'POST' ? await parseJsonBody(req, 64 * 1024) : undefined;
    expireIdle();
    if (sessionId !== undefined) {
      const session = sessions.get(sessionId);
      if (!session || session.device !== device || session.origin !== origin || session.projectId !== projectId) {
        return fail(res, 404, 'Initialize a new MCP session');
      }
      if (req.headers['mcp-protocol-version'] === MCP_MODERN_PROTOCOL_VERSION || req.headers['mcp-stateless'] === 'true') {
        return fail(res, 400, 'Stateless MCP cannot use a session');
      }
      session.active++;
      try {
        patchMcpResponse(res);
        const request = Object.assign(req, { auth: { token: credential, clientId: 'remote-reader', scopes: ['project:read'] } });
        await session.transport.handleRequest(request, res, body);
      } finally {
        session.touched = now();
        session.active--;
      }
      return;
    }
    if (req.method !== 'POST') return fail(res, 400, 'Session ID required');
    const message = body as { method?: string; params?: { name?: string; _meta?: unknown }; id?: unknown } | undefined;
    const discover = message?.method === 'server/discover';
    if (discover && !req.headers['mcp-protocol-version'] && !req.headers['mcp-method'] &&
        req.headers['mcp-stateless'] !== 'true' && !message?.params?._meta) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message?.id ?? null, result: createMcpStartupDiscoverResult(getMcpServerInfo()) }));
      return;
    }
    if (discover || req.headers['mcp-protocol-version'] === MCP_MODERN_PROTOCOL_VERSION ||
        req.headers['mcp-stateless'] === 'true') {
      // An explicit denial is distinguishable from a lost commit acknowledgement.
      if (options.allowPersonal && message?.method === 'tools/call' &&
          (message.params?.name === personalTool.name || (options.allowPersonalContext && message.params?.name === personalContextTool.name)) &&
          !personalEnabled(options, credential, origin)) return fail(res, 403, 'Personal access denied');
      if (message?.method === 'tools/call' && message.params?.name === sessionTool.name &&
          !sessionEnabled(options, credential, origin)) return fail(res, 403, 'Session access denied');
      if (message?.method === 'tools/call' && message.params?.name === operationTool.name &&
          (!options.allowWrites || !withRemoteWriteGrant(options.accessDir, credential, origin, () => true))) {
        return fail(res, 403, 'Write access denied');
      }
      await modern(req, res, body);
      return;
    }
    if (!isInitializeRequest(body)) return fail(res, 400, 'Initialize an MCP session first');
    if (sessions.size + pending.size >= maxSessions) {
      // A retired device may never contact the server again, even when idle
      // expiry is disabled. Never displace a live grant to admit another one.
      const devices = [...new Set([...sessions.values()].map(session => session.device))];
      const current = activeDeviceDigests(options.accessDir, devices);
      retireIdle(session => !current.has(session.device));
      if (sessions.size + pending.size >= maxSessions) return fail(res, 429, 'Session limit reached');
    }
    const server = legacyServer(options, origin);
    const session: Session = {
      device, origin, projectId, touched: now(), active: 1,
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID, enableJsonResponse: true,
        onsessioninitialized: id => {
          pending.delete(session);
          sessions.set(id, session);
        },
      }),
    };
    const transport = session.transport;
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    pending.add(session);
    try {
      await server.connect(transport);
      patchMcpResponse(res);
      await transport.handleRequest(req, res, body);
    } finally {
      pending.delete(session);
      session.active--;
      if (!transport.sessionId) await transport.close();
    }
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse) {
      try {
        await withRemoteLockBudget(() => route(req, res));
      } catch (error) {
        if (res.headersSent) res.destroy();
        else if (error instanceof HttpPayloadTooLargeError) fail(res, 413, 'Payload too large');
        else if (error instanceof SyntaxError) fail(res, 400, 'Invalid JSON');
        else fail(res, 500, 'MCP request failed');
      }
    },
    async close() {
      clearInterval(sweep);
      await Promise.allSettled([...sessions.values()].map(entry => entry.transport.close()));
      sessions.clear();
    },
  };
}
