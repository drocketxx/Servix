import { gzipSync, brotliCompressSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml)|image\/svg\+xml)/;

/**
 * Apply gzip or brotli compression to a response based on Accept-Encoding.
 */
export function compressResponse(req: IncomingMessage, res: ServerResponse, body: Buffer): Buffer {
  const acceptEncoding = req.headers['accept-encoding'] ?? '';
  const contentType = String(res.getHeader('content-type') ?? '');

  if (!COMPRESSIBLE.test(contentType)) return body;
  if (body.length < 1024) return body; // skip small bodies

  if (acceptEncoding.includes('br')) {
    res.setHeader('content-encoding', 'br');
    return brotliCompressSync(body);
  }
  if (acceptEncoding.includes('gzip')) {
    res.setHeader('content-encoding', 'gzip');
    return gzipSync(body);
  }
  return body;
}
