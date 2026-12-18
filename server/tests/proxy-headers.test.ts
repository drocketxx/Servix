import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { proxyRequest } from '../src/core/proxy.ts';

/**
 * Verifies that Servix forwards the client's original Host (and other
 * nginx-equivalent headers) to the upstream, instead of letting Node replace
 * them with the upstream's own address.
 *
 * The test drives a real HTTP request through proxyRequest by acting as a
 * client server: it sends a request to itself, hands the real IncomingMessage
 * and ServerResponse to proxyRequest, and the upstream records what it saw.
 */
describe('proxyRequest header forwarding', () => {
  let upstream: http.Server;
  let clientServer: http.Server;
  let captured: Record<string, string | string[] | undefined> = {};
  let upstreamUrl = '';

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      captured = req.headers;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as AddressInfo).port;
    upstreamUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    if (clientServer) await new Promise<void>((resolve) => clientServer.close(() => resolve()));
  });

  /** Send a real request to the client server and proxy it to the upstream. */
  function drive(headers: Record<string, string>, location: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      clientServer = http.createServer((req, res) => {
        proxyRequest(req, res, upstreamUrl, { path: '/', ...location } as any)
          .then(() => resolve())
          .catch(reject);
      });
      clientServer.listen(0, '127.0.0.1', () => {
        const p = (clientServer.address() as AddressInfo).port;
        const r = http.request({ hostname: '127.0.0.1', port: p, path: '/hello', headers }, () => {});
        r.on('error', reject);
        r.end();
      });
    });
  }

  it('forwards the client Host header, not the upstream address', async () => {
    await drive({ host: 'example.com' }, {});
    expect(captured.host).toBe('example.com');
  });

  it('forwards X-Real-IP and X-Forwarded-* headers', async () => {
    await drive({ host: 'example.com' }, {});
    expect(captured['x-real-ip']).toBe('127.0.0.1');
    expect(captured['x-forwarded-for']).toBe('127.0.0.1');
    expect(captured['x-forwarded-proto']).toBe('http');
  });

  it('resolves $http_upgrade through proxy_set_header', async () => {
    await drive(
      { host: 'example.com', upgrade: 'websocket' },
      { proxy_set_header: { Upgrade: '$http_upgrade', Connection: '$connection_upgrade' } },
    );
    expect(captured.upgrade).toBe('websocket');
    expect(captured.connection).toBe('upgrade');
  });
});
