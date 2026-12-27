import type { IncomingMessage, ServerResponse } from 'node:http';

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === 'localhost'
    || normalized === '127.0.0.1'
    || normalized === '::1'
    || normalized === '[::1]';
}

const LOCAL_AUTHORITY = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

export function isLocalOrigin(origin: string): boolean {
  const match = /^https?:\/\/(.+)$/i.exec(origin);
  return !!match && LOCAL_AUTHORITY.test(match[1]);
}

export function isLocalHttpRequest(authority: string | undefined, origin: string | undefined): boolean {
  return authority !== undefined && LOCAL_AUTHORITY.test(authority)
    && (origin === undefined || isLocalOrigin(origin));
}

export class HttpPayloadTooLargeError extends Error {
  readonly statusCode = 413;

  constructor(limitBytes: number) {
    super(`Request body exceeds the ${limitBytes} byte limit.`);
    this.name = 'HttpPayloadTooLargeError';
  }
}

export function parseJsonBody(req: IncomingMessage, limitBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isSafeInteger(contentLength) && contentLength > limitBytes) {
      req.resume();
      reject(new HttpPayloadTooLargeError(limitBytes));
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) {
        req.removeAllListeners('data');
        req.resume();
        fail(new HttpPayloadTooLargeError(limitBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const body = Buffer.concat(chunks).toString('utf-8');
        resolve(body ? JSON.parse(body) : undefined);
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', fail);
  });
}

/**
 * Patch ServerResponse for MCP compatibility with strict HTTP clients (rmcp/reqwest).
 *
 * Fixes three Hono/Node.js response issues that cause "error decoding response body" in Codex:
 * 1. Empty 202 responses get Transfer-Encoding:chunked instead of Content-Length:0
 * 2. SSE responses (text/event-stream) get Content-Length when the stream completes
 *    quickly, which confuses SSE parsers expecting a streaming response.
 * 3. JSON responses with multi-byte UTF-8 (emoji) get wrong Content-Length because
 *    Hono's listener.js calculates it via value.length (character count) instead of
 *    Buffer.byteLength (byte count). This makes rmcp/reqwest choke on search results.
 */
export function patchMcpResponse(res: ServerResponse): void {
  const origWriteHead = res.writeHead;
  const origWrite = res.write;
  const origEnd = res.end;

  // JSON buffering state — needed because the MCP transport pipes Response body
  // via write(chunk)+end(), and we must set byte-accurate Content-Length before
  // the first byte is sent (chunked encoding confuses rmcp/reqwest in Codex).
  let isJsonResponse = false;
  let deferredWriteHeadArgs: [number, ...any[]] | null = null;
  let bufferedChunks: Buffer[] = [];

  (res as any).writeHead = function (statusCode: number, ...rest: any[]): ServerResponse {
    // Locate headers object in overloaded writeHead(status, headers) or writeHead(status, msg, headers)
    let headers: Record<string, any> | undefined;
    for (let i = rest.length - 1; i >= 0; i--) {
      if (rest[i] && typeof rest[i] === 'object' && !Array.isArray(rest[i])) {
        headers = rest[i];
        break;
      }
    }

    // Fix 1: Empty-body responses (202/204) — set Content-Length: 0, remove chunked
    if (statusCode === 202 || statusCode === 204) {
      if (headers) {
        headers['content-length'] = '0';
        delete headers['transfer-encoding'];
      }
      this.setHeader('content-length', '0');
      this.removeHeader('transfer-encoding');
      return origWriteHead.apply(this, [statusCode, ...rest] as any);
    }

    // Fix 2: SSE responses — must NOT have Content-Length (forces chunked streaming)
    const ct = headers?.['content-type'] ?? headers?.['Content-Type'] ?? this.getHeader('content-type');
    if (typeof ct === 'string' && ct.includes('text/event-stream')) {
      if (headers) {
        delete headers['content-length'];
        delete headers['Content-Length'];
      }
      this.removeHeader('content-length');
      return origWriteHead.apply(this, [statusCode, ...rest] as any);
    }

    // Fix 3: JSON responses — defer writeHead AND buffer body via write().
    // The MCP transport pipes the Web Response body as write(chunk)+end().
    // Without buffering, chunked Transfer-Encoding is used (no Content-Length),
    // which rmcp/reqwest fails to decode. We accumulate chunks and flush
    // everything atomically in end() with byte-accurate Content-Length.
    if (typeof ct === 'string' && ct.includes('application/json')) {
      isJsonResponse = true;
      deferredWriteHeadArgs = [statusCode, ...rest];
      return this; // defer — flushed in end()
    }

    return origWriteHead.apply(this, [statusCode, ...rest] as any);
  };

  // Buffer write() calls for JSON responses
  (res as any).write = function (chunk: any, ...args: any[]): boolean {
    if (isJsonResponse) {
      if (chunk != null) {
        bufferedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      // Call the callback if provided (write(chunk, encoding, cb) or write(chunk, cb))
      const cb = args.length > 0 ? args[args.length - 1] : undefined;
      if (typeof cb === 'function') cb();
      return true;
    }
    return origWrite.apply(this, [chunk, ...args] as any);
  };

  // Flush buffered JSON body with correct Content-Length
  (res as any).end = function (chunk?: any, ...args: any[]): ServerResponse {
    if (isJsonResponse && deferredWriteHeadArgs) {
      // Collect final chunk
      if (chunk != null && typeof chunk !== 'function') {
        bufferedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const body = Buffer.concat(bufferedChunks);

      // Set byte-accurate Content-Length in writeHead headers
      const [status, ...whRest] = deferredWriteHeadArgs;
      for (let i = whRest.length - 1; i >= 0; i--) {
        if (whRest[i] && typeof whRest[i] === 'object' && !Array.isArray(whRest[i])) {
          whRest[i]['content-length'] = String(body.length);
          delete whRest[i]['Content-Length'];
          delete whRest[i]['transfer-encoding'];
          break;
        }
      }
      this.setHeader('content-length', String(body.length));
      this.removeHeader('transfer-encoding');

      // Flush atomically: writeHead then end(body)
      origWriteHead.apply(this, [status, ...whRest] as any);
      deferredWriteHeadArgs = null;
      bufferedChunks = [];

      // Resolve the callback from end() args
      const cb = args.length > 0 ? args[args.length - 1] : undefined;
      return origEnd.call(this, body, typeof cb === 'function' ? cb : undefined);
    }

    // Non-JSON: pass through
    if (deferredWriteHeadArgs) {
      origWriteHead.apply(this, deferredWriteHeadArgs as any);
      deferredWriteHeadArgs = null;
    }
    return origEnd.apply(this, [chunk, ...args] as any);
  };
}

export function ensureMcpAccept(req: IncomingMessage): void {
  // Ensure Accept header includes both application/json and text/event-stream.
  // Some MCP clients (e.g. rmcp) omit text/event-stream, causing the SDK's
  // StreamableHTTPServerTransport to reject with 406 Not Acceptable.
  // Hono's node-server reads rawHeaders (not req.headers), so we must patch both.
  const accept = req.headers['accept'] || '';
  const needs: string[] = [];
  if (!accept.includes('application/json')) needs.push('application/json');
  if (!accept.includes('text/event-stream')) needs.push('text/event-stream');
  if (needs.length > 0) {
    const patched = accept ? `${accept}, ${needs.join(', ')}` : needs.join(', ');
    req.headers['accept'] = patched;
    // Patch rawHeaders array (Hono reads this for Web Standard Request conversion)
    let found = false;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i].toLowerCase() === 'accept') {
        req.rawHeaders[i + 1] = patched;
        found = true;
        break;
      }
    }
    if (!found) {
      req.rawHeaders.push('Accept', patched);
    }
  }
}
