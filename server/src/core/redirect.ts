import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Redirect HTTP -> HTTPS (301) for a domain with SSL enabled.
 */
export function redirectToHttps(req: IncomingMessage, res: ServerResponse): void {
  const host = req.headers.host ?? '';
  const path = req.url ?? '/';
  res.writeHead(301, { location: `https://${host}${path}` });
  res.end();
}
