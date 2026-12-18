import { request as httpRequest, type IncomingMessage, type ServerResponse, Agent as HttpAgent } from 'node:http';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';
import type { Duplex } from 'node:stream';
import type { LocationConfig } from '../config/types.ts';
import { buildForwardHeaders } from './headers.ts';
import { sendErrorPage, ERRORS } from './error.ts';

export interface ProxyResult {
  status: number;
  duration: number;
}

// Shared keep-alive agents so connections to upstream backends are reused
// across requests. Without this, Node's default agent closes the socket after
// each response (because we no longer force `Connection: close`), and the
// default maxSockets (Infinity) would still open a new socket per request.
const httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 256, keepAliveMsecs: 1000 });
const httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 256, keepAliveMsecs: 1000 });

/** Upstream timeout (ms). A hung backend must not hold the client forever. */
const PROXY_TIMEOUT_MS = (() => {
  const value = Number(process.env.SERVIX_PROXY_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : 60_000;
})();

/**
 * Maximum request body forwarded upstream (bytes). Prevents a single client
 * from streaming an unbounded body into a backend. Disable with 0.
 */
const MAX_BODY_BYTES = (() => {
  const value = Number(process.env.SERVIX_MAX_BODY_BYTES);
  return Number.isFinite(value) && value >= 0 ? value : 100 * 1024 * 1024;
})();

/** A request that declares a body must use a single, well-formed framing. */
function hasAmbiguousFraming(req: IncomingMessage): boolean {
  const te = req.headers['transfer-encoding'];
  const cl = req.headers['content-length'];
  // Both framings at once is a request-smuggling vector.
  return Boolean(te) && Boolean(cl);
}

// `proxy_pass` targets are mostly static strings (e.g. http://127.0.0.1:3000),
// so re-parsing `new URL(target)` on every request is pure waste. Cache parsed
// URLs keyed by the target string. A Map is safe here because the set of
// distinct upstream URLs is small and bounded by the config.
const urlCache = new Map<string, URL>();

function parseTargetUrl(target: string): URL {
  let parsed = urlCache.get(target);
  if (!parsed) {
    parsed = new URL(target);
    // Bound the cache so a misbehaving config (many unique targets) cannot
    // grow it without limit.
    if (urlCache.size >= 1024) urlCache.clear();
    urlCache.set(target, parsed);
  }
  return parsed;
}

/**
 * Proxy an HTTP request to an upstream target.
 */
export function proxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  target: string,
  location: LocationConfig,
): Promise<ProxyResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    const targetUrl = parseTargetUrl(target);
    const path = req.url ?? '/';
    const isHttps = targetUrl.protocol === 'https:';
    const reqFn = isHttps ? httpsRequest : httpRequest;
    let settled = false;
    const finish = (status: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, duration: Date.now() - start });
    };

    if (hasAmbiguousFraming(req)) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      finish(400);
      return;
    }

    const declared = Number(req.headers['content-length']);
    if (MAX_BODY_BYTES > 0 && Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Payload Too Large');
      finish(413);
      return;
    }

    const headers = buildForwardHeaders(req, location.proxy_set_header);
    // Preserve websocket upgrade headers only when the location allows it.
    // A client-supplied upgrade on a plain HTTP location is dropped (the
    // header is already filtered as hop-by-hop) so it cannot reach the backend.
    if (location.websocket && req.headers.upgrade) {
      headers['connection'] = 'upgrade';
      headers['upgrade'] = req.headers.upgrade;
    }

    const proxyReq = reqFn(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        path,
        method: req.method,
        headers,
        // Without this, Node replaces the `host` header we set in
        // buildForwardHeaders with `${hostname}:${port}` (the upstream's own
        // address), so the backend never sees the client's original Host.
        setHost: false,
        // Reuse pooled keep-alive connections to the upstream.
        agent: isHttps ? httpsAgent : httpAgent,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
        proxyRes.on('end', () => {
          finish(proxyRes.statusCode ?? 502);
        });
      },
    );

    // Abort the upstream request if it does not answer in time.
    const timer = setTimeout(() => {
      if (settled) return;
      proxyReq.destroy();
      if (!res.headersSent) {
        const e = ERRORS.gatewayTimeout(`Upstream timed out after ${PROXY_TIMEOUT_MS}ms`);
        sendErrorPage(res, e.status, e.title, e.message);
      }
      finish(504);
    }, PROXY_TIMEOUT_MS);

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        const e = ERRORS.badGateway(err.message);
        sendErrorPage(res, e.status, e.title, e.message);
      }
      finish(502);
    });

    // Prevent unhandled socket errors from crashing the server
    req.on('error', () => {
      proxyReq.destroy();
      finish(502);
    });

    // Enforce the body cap for chunked uploads that declare no content-length.
    if (MAX_BODY_BYTES > 0) {
      let received = 0;
      let aborted = false;
      req.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (aborted || received <= MAX_BODY_BYTES) return;
        aborted = true;
        proxyReq.destroy();
        if (!res.headersSent) {
          res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Payload Too Large');
        }
        finish(413);
      });
    }

    req.pipe(proxyReq);
  });
}

/**
 * Proxy a WebSocket upgrade request (bidirectional raw tunnel).
 */
export function proxyUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  target: string,
  location: LocationConfig,
): void {
  const targetUrl = parseTargetUrl(target);
  const isHttps = targetUrl.protocol === 'https:';
  const reqFn = isHttps ? httpsRequest : httpRequest;

  const headers = buildForwardHeaders(req, location.proxy_set_header);
  headers['connection'] = 'upgrade';
  headers['upgrade'] = req.headers.upgrade ?? 'websocket';

  const proxyReq = reqFn({
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    path: req.url ?? '/',
    method: req.method,
    headers,
    // Preserve the client's original Host header (see proxyRequest).
    setHost: false,
    agent: isHttps ? httpsAgent : httpAgent,
  });

  proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\n');
    for (const [key, value] of Object.entries(proxyRes.headers)) {
      if (value !== undefined) {
        socket.write(`${key}: ${value}\r\n`);
      }
    }
    socket.write('\r\n');
    if (proxyHead && proxyHead.length) socket.write(proxyHead);
    proxySocket.pipe(socket);
    socket.pipe(proxySocket);
  });

  proxyReq.on('error', () => {
    socket.end();
  });

  // Prevent unhandled socket errors
  socket.on('error', () => {
    proxyReq.destroy();
  });

  proxyReq.end(head);
}
