import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createSecureContext } from 'node:tls';
import { createSecureServer, type Http2SecureServer } from 'node:http2';
import { CertificateStore } from '../ssl/store.ts';
import type { ServixConfig } from '../config/types.ts';

export interface TlsContext {
  getConfig: () => ServixConfig;
  store: CertificateStore;
  onRequest?: (req: any, res: any) => void;
}

/**
 * Create an HTTPS server with SNI support for multiple domains.
 * When HTTP/2 is available, uses node:http2; otherwise falls back to HTTPS.
 * Certificates are resolved dynamically on each TLS handshake so that certs
 * issued *after* startup (e.g. via Let's Encrypt) are picked up immediately.
 */
export function createTlsServer(context: TlsContext): HttpsServer | Http2SecureServer {
  // Build a SecureContext for a domain (Node 20+ requires a SecureContext,
  // not a plain { key, cert } object, in the SNI callback).
  const contextFor = (domain: string): ReturnType<typeof createSecureContext> | null => {
    const certPem = context.store.getCertPem(domain);
    const keyPem = context.store.getKeyPem(domain);
    if (!certPem || !keyPem) return null;
    try {
      return createSecureContext({ cert: certPem, key: keyPem });
    } catch {
      return null;
    }
  };

  const sniCallback = (servername: string, cb: (err: Error | null, ctx?: any) => void) => {
    const domain = String(servername ?? '').trim().toLowerCase();
    const ctx = contextFor(domain);
    if (ctx) {
      cb(null, ctx);
      return;
    }

    // Fall back to any available cert (e.g. the first SSL domain)
    const config = context.getConfig();
    for (const server of config.servers ?? []) {
      if (!server.ssl && server.ssl_mode !== 'letsencrypt') continue;
      const d = (server.server_name ?? '').replace(/^\*\./, '');
      const fallback = contextFor(d);
      if (fallback) {
        cb(null, fallback);
        return;
      }
    }

    cb(new Error('No certificate available for ' + (domain || 'unknown host')));
  };

  const useHttp2 = process.env.SERVIX_HTTP2 === '1';

  if (useHttp2) {
    const server = createSecureServer({
      allowHTTP1: true,
      SNICallback: sniCallback,
    });

    server.on('request', (req, res) => {
      context.onRequest?.(req, res);
    });

    return server;
  }

  const server = createHttpsServer({
    SNICallback: sniCallback,
  });

  server.on('request', (req, res) => {
    context.onRequest?.(req, res);
  });

  return server;
}
