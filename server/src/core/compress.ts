import { gzipSync, brotliCompressSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml)|image\/svg\+xml)/;

/**
 * Small LRU cache of compressed payloads. Static assets are served repeatedly,
 * so re-compressing the same bytes on every request wastes CPU and blocks the
 * event loop (the sync zlib calls). Cache key is content length + a cheap hash.
 */
const MAX_CACHE_ENTRIES = 256;
const compressionCache = new Map<string, { gzip?: Buffer; br?: Buffer }>();

function cacheKey(len: number, body: Buffer): string {
  // FNV-1a over the first 64 bytes + length is enough to distinguish assets in
  // practice, and avoids hashing the whole body on every request.
  let h = 0x811c9dc5;
  const n = Math.min(body.length, 64);
  for (let i = 0; i < n; i++) {
    h ^= body[i];
    h = (h * 0x01000193) >>> 0;
  }
  return `${len}:${h}`;
}

function getCached(key: string, algo: 'gzip' | 'br'): Buffer | undefined {
  return compressionCache.get(key)?.[algo];
}

function setCached(key: string, algo: 'gzip' | 'br', data: Buffer): void {
  if (compressionCache.size >= MAX_CACHE_ENTRIES && !compressionCache.has(key)) {
    // Evict the oldest entry (Map preserves insertion order).
    const oldest = compressionCache.keys().next().value;
    if (oldest !== undefined) compressionCache.delete(oldest);
  }
  const entry = compressionCache.get(key) ?? {};
  entry[algo] = data;
  compressionCache.set(key, entry);
}

/**
 * Apply gzip or brotli compression to a response based on Accept-Encoding.
 */
export function compressResponse(req: IncomingMessage, res: ServerResponse, body: Buffer): Buffer {
  const acceptEncoding = req.headers['accept-encoding'] ?? '';
  const contentType = String(res.getHeader('content-type') ?? '');

  if (!COMPRESSIBLE.test(contentType)) return body;
  if (body.length < 1024) return body; // skip small bodies

  const key = cacheKey(body.length, body);

  if (acceptEncoding.includes('br')) {
    res.setHeader('content-encoding', 'br');
    const cached = getCached(key, 'br');
    if (cached) return cached;
    const compressed = brotliCompressSync(body);
    setCached(key, 'br', compressed);
    return compressed;
  }
  if (acceptEncoding.includes('gzip')) {
    res.setHeader('content-encoding', 'gzip');
    const cached = getCached(key, 'gzip');
    if (cached) return cached;
    const compressed = gzipSync(body);
    setCached(key, 'gzip', compressed);
    return compressed;
  }
  return body;
}
