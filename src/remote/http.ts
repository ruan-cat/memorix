import type { RequestListener } from 'node:http';
import { readRemoteProject, type RemoteReadConfig, type RemoteReadResponse } from './reader.js';

const MAX_BODY = 8192;

/** Mount only behind a protected transport. The host owns the listener and TLS. */
export function createRemoteReadHandler(config: RemoteReadConfig): RequestListener {
  return (req, res) => {
    const send = (result: RemoteReadResponse) => {
      const status = result.ok ? 200 : result.code === 'denied' ? 403
        : result.code === 'invalid_request' ? 400 : 503;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
    };
    const invalid = { ok: false, code: 'invalid_request' } as const;
    if (req.method !== 'POST' || req.url !== '/v1/remote/read' ||
        req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
        req.headers['content-encoding']) {
      req.resume();
      return send(invalid);
    }
    const auth = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(req.headers.authorization ?? '');
    if (!auth || req.headersDistinct.authorization?.length !== 1) {
      req.resume();
      return send({ ok: false, code: 'denied' });
    }

    let size = 0;
    const chunks: Buffer[] = [];
    req.on('error', () => { if (!res.headersSent) send(invalid); });
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
      else if (!res.headersSent) send(invalid);
    });
    req.on('end', () => {
      if (res.headersSent) return;
      let input: unknown;
      try {
        input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      } catch {
        return send(invalid);
      }
      send(readRemoteProject(config, auth[1], input));
    });
  };
}
