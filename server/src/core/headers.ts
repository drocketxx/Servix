import type { IncomingMessage } from 'node:http';
import type { ProxySetHeader } from '../config/types.ts';
import { resolveClientIp } from '../security/trusted-proxy.ts';

export interface RequestVars {
  host: string;
  remote_addr: string;
  scheme: string;
  request_uri: string;
  proxy_add_x_forwarded_for: string;
}

export function buildRequestVars(req: IncomingMessage): RequestVars {
  const host = req.headers.host ?? '';
  const remote_addr = resolveClientIp(req);
  const scheme = (req.socket as any).encrypted ? 'https' : 'http';
  const request_uri = req.url ?? '/';

  let proxy_add_x_forwarded_for = req.headers['x-forwarded-for'] as string | undefined;
  if (proxy_add_x_forwarded_for) {
    proxy_add_x_forwarded_for = `${proxy_add_x_forwarded_for}, ${remote_addr}`;
  } else {
    proxy_add_x_forwarded_for = remote_addr;
  }

  return { host, remote_addr, scheme, request_uri, proxy_add_x_forwarded_for };
}

/**
 * Resolve nginx-style variables ($host, $remote_addr, $scheme, etc.)
 */
export function resolveHeaderValue(value: string, vars: RequestVars): string {
  const map: Record<string, string> = {
    $host: vars.host,
    $remote_addr: vars.remote_addr,
    $scheme: vars.scheme,
    $request_uri: vars.request_uri,
    $proxy_add_x_forwarded_for: vars.proxy_add_x_forwarded_for,
    $http_host: vars.host,
  };
  return value.replace(/\$[a-z_]+/gi, (m) => map[m] ?? m);
}

/**
 * Build the headers to forward to upstream based on proxy_set_header config.
 */
export function buildForwardHeaders(
  req: IncomingMessage,
  proxySetHeader?: ProxySetHeader,
): Record<string, string> {
  const vars = buildRequestVars(req);
  const headers: Record<string, string> = {};

  // Default sensible headers (like nginx defaults)
  headers['host'] = vars.host;
  headers['connection'] = 'close';
  headers['x-forwarded-for'] = vars.proxy_add_x_forwarded_for;
  headers['x-forwarded-proto'] = vars.scheme;
  headers['x-forwarded-host'] = vars.host;

  if (proxySetHeader) {
    for (const [key, value] of Object.entries(proxySetHeader)) {
      headers[key.toLowerCase()] = resolveHeaderValue(value, vars);
    }
  }

  // Copy remaining original headers (except hop-by-hop)
  const hopByHop = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', 'host',
  ]);
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lk = key.toLowerCase();
    if (hopByHop.has(lk)) continue;
    if (!(lk in headers)) {
      headers[lk] = Array.isArray(value) ? value.join(', ') : value;
    }
  }

  return headers;
}
