import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import type { LocationConfig } from '../config/types.ts';
import { buildForwardHeaders } from './headers.ts';
import { sendErrorPage, ERRORS } from './error.ts';

export interface ProxyResult {
  status: number;
  duration: number;
}

/** Upstream timeout (ms). A hung backend must not hold the client forever. */
const PROXY_TIMEOUT_MS = (() => {
  const value = Number(process.env.SERVIX_PROXY_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : 60_000;
})();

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
    const targetUrl = new URL(target);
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

    const headers = buildForwardHeaders(req, location.proxy_set_header);
    // Preserve websocket upgrade headers if needed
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
  const targetUrl = new URL(target);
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
