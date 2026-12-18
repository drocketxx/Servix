import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readdirSync, readFileSync, statSync, readFile, stat } from 'node:fs';
import { promisify } from 'node:util';
import { join, extname } from 'node:path';
import type { ServixConfig, ServerConfig, LocationConfig } from '../config/types.ts';
import { safeJoin } from '../security/pathguard.ts';
import { findMatchingServer } from './matcher.ts';
import { sendWelcomePage } from './welcome.ts';
import { proxyRequest, proxyUpgrade } from './proxy.ts';
import { LoadBalancer } from './balancer.ts';
import { RateLimiter } from './ratelimit.ts';
import { redirectToHttps } from './redirect.ts';
import { AdaptiveRateLimiter } from '../adaptive/ratelimit.ts';
import { compressResponse } from './compress.ts';
import { sendErrorPage, ERRORS } from './error.ts';
import { http01Challenges } from '../ssl/acme.ts';
import { resolveClientIp } from '../security/trusted-proxy.ts';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
};

function getMimeType(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}`;
  const units = ['K', 'M', 'G', 'T'];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size < 10 ? size.toFixed(1) : Math.round(size)}${units[unit]}`;
}

function formatDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Inline SVG icons for the directory listing. They are embedded as data URIs so
 * the listing never depends on files that may not exist under the static root.
 */
const LISTING_ICONS: Record<string, string> = {
  folder:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="#e8b339" d="M1 3.5A1.5 1.5 0 0 1 2.5 2h3.2l1.4 1.5h5.4A1.5 1.5 0 0 1 14 5v7.5A1.5 1.5 0 0 1 12.5 14h-10A1.5 1.5 0 0 1 1 12.5z"/></svg>',
  back:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="none" stroke="#6b7280" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M9.5 3.5 5 8l4.5 4.5"/></svg>',
  html:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="#e8b339" d="M3 1h7l3 3v11H3z"/><path fill="#fff" d="M5 6h6v1.2H5zm0 2.4h6v1.2H5zm0 2.4h4v1.2H5z"/></svg>',
  image:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="1.5" fill="#4a9de0"/><circle cx="5.5" cy="6.5" r="1.2" fill="#fff"/><path fill="#fff" d="m3 12 3.5-4 2.5 3 2-2.5L13 12z"/></svg>',
  archive:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="#a78bfa" d="M3 1h10v14H3z"/><path fill="#fff" d="M7.2 2h1.6v1.6H7.2zm0 2.4h1.6v1.6H7.2zm0 2.4h1.6v1.6H7.2zM7 9.4h2v2.4H7z"/></svg>',
  text:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="#9ca3af" d="M3 1h7l3 3v11H3z"/><path fill="#fff" d="M5 6h6v1.1H5zm0 2.2h6v1.1H5zm0 2.2h6v1.1H5z"/></svg>',
  unknown:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="#cbd5e1" d="M3 1h7l3 3v11H3z"/><path fill="#64748b" d="M10 1v3h3z"/></svg>',
};

function iconSrc(kind: keyof typeof LISTING_ICONS): string {
  const svg = LISTING_ICONS[kind] ?? LISTING_ICONS.unknown;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf-8').toString('base64')}`;
}

function fileIcon(name: string, isDir: boolean): { src: string; alt: string } {
  if (isDir) return { src: iconSrc('folder'), alt: '[DIR]' };
  const ext = extname(name).toLowerCase();
  if (['.html', '.htm'].includes(ext)) return { src: iconSrc('html'), alt: '[HTM]' };
  if (['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.avif'].includes(ext)) {
    return { src: iconSrc('image'), alt: '[IMG]' };
  }
  if (['.zip', '.gz', '.tar', '.7z', '.rar'].includes(ext)) return { src: iconSrc('archive'), alt: '[ZIP]' };
  if (['.txt', '.md', '.csv', '.log', '.json', '.yml', '.yaml'].includes(ext)) return { src: iconSrc('text'), alt: '[TXT]' };
  return { src: iconSrc('unknown'), alt: '[   ]' };
}

/**
 * Apache-style directory listing (autoindex) shown when a directory has no
 * index file. Entries are sorted directories-first, then by name.
 */
function renderDirectoryListing(dir: string, urlPath: string, indexName: string): string {
  // Work on the encoded segments so links stay valid for names with spaces,
  // but show the decoded path in the title.
  const segments = urlPath.split('/').filter(Boolean);
  const base = '/' + segments.map((s) => encodeURIComponent(s) + '/').join('');
  const titlePath = '/' + segments.join('/') + (segments.length ? '/' : '');
  let entries: { name: string; isDir: boolean; mtime: Date; size: number }[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.'))
      .map((e) => {
        let isDir = e.isDirectory();
        let size = 0;
        let mtime = new Date(0);
        try {
          const stat = statSync(join(dir, e.name));
          isDir = stat.isDirectory();
          size = isDir ? 0 : stat.size;
          mtime = stat.mtime;
        } catch {
          /* unreadable entry — still list it */
        }
        return { name: e.name, isDir, mtime, size };
      })
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  } catch {
    entries = [];
  }

  const rows = entries
    .map((entry) => {
      const href = base + encodeURIComponent(entry.name) + (entry.isDir ? '/' : '');
      const icon = fileIcon(entry.name, entry.isDir);
      const name = escapeHtml(entry.name) + (entry.isDir ? '/' : '');
      return `      <tr>
        <td></td>
        <td><a href="${escapeHtml(href)}"><img class="ico" src="${icon.src}" alt="${icon.alt}" title="${icon.alt}">${name}</a></td>
        <td>${formatDate(entry.mtime)}</td>
        <td>${entry.isDir ? '-' : formatSize(entry.size)}</td>
        <td></td>
      </tr>`;
    })
    .join('\n');

  const parentRow = base !== '/'
    ? `      <tr>
        <td><img src="${iconSrc('back')}" alt="[PARENTDIR]" title="[PARENTDIR]"></td>
        <td><a href="${escapeHtml(base.replace(/[^/]+\/$/, ''))}">Parent Directory</a></td>
        <td>&nbsp;</td>
        <td>-</td>
        <td></td>
      </tr>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Index of ${escapeHtml(titlePath)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 16px; background: #fff; color: #000; font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    h1 { font-size: 18px; font-weight: 400; margin: 0 0 4px; }
    hr { border: 0; border-top: 1px solid #999; margin: 8px 0; }
    table { border-collapse: collapse; }
    th, td { text-align: left; padding: 0 16px 0 0; white-space: nowrap; }
    th { font-weight: 400; color: #444; }
    td img { vertical-align: middle; border: 0; width: 16px; height: 16px; }
    td a { display: inline-flex; align-items: center; gap: 6px; }
    td a .ico { width: 16px; height: 16px; flex: none; }    a { color: #0000ee; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .addr { color: #333; margin-top: 8px; }
    @media (prefers-color-scheme: dark) {
      body { background: #1e1e1e; color: #ddd; }
      th { color: #aaa; }
      a { color: #6ea8fe; }
      hr { border-top-color: #555; }
      .addr { color: #aaa; }
    }
  </style>
</head>
<body>
  <h1>Index of ${escapeHtml(titlePath)}</h1>
  <hr>
  <table>
    <thead>
      <tr><th></th><th>Name</th><th>Last modified</th><th>Size</th><th>Description</th></tr>
    </thead>
    <tbody>
${parentRow}
${rows}
    </tbody>
  </table>
  <hr>
  <div class="addr">Powered by <b>Servix</b>${indexName ? ` &middot; no ${escapeHtml(indexName)} in this directory` : ''}</div>
</body>
</html>`;
}

export interface ServerContext {
  config: ServixConfig;
  onRequest?: (log: RequestLogEntry) => void;
  beforeHandler?: (req: IncomingMessage, res: ServerResponse) => boolean;
  getConfig?: () => ServixConfig;
  /** Resolve a deployed app id → a proxy target URL (dynamic random port). */
  resolveAppTarget?: (appId: string) => string | null;
}

export interface RequestLogEntry {
  timestamp: number;
  method: string;
  path: string;
  status: number;
  host: string;
  /** Real client IP (resolved through trusted proxies). */
  ip: string;
  duration: number;
}

// Cache of pre-sorted locations keyed by the locations array identity. The
// array is replaced (not mutated) whenever locations change (`server.locations
// = next`), so keying on the array itself means the cache is rebuilt exactly
// when the list changes and reused otherwise.
const locationCache = new WeakMap<LocationConfig[], LocationConfig[]>();

function sortedLocations(server: ServerConfig): LocationConfig[] {
  const locations = server.locations ?? [];
  let cached = locationCache.get(locations);
  if (!cached) {
    cached = [...locations].sort((a, b) => b.path.length - a.path.length);
    locationCache.set(locations, cached);
  }
  return cached;
}

function findLocation(server: ServerConfig, path: string): LocationConfig | undefined {
  // Longest prefix match. Locations are pre-sorted by path length (descending)
  // once in the server cache, so this is a single scan with no per-request
  // sort/allocation — the previous `.filter().sort()` allocated and sorted an
  // array on every request.
  const locations = sortedLocations(server);
  for (const l of locations) {
    if (path === l.path) return l;
    if (l.path === '/') continue; // fallback, checked last
    if (path.startsWith(l.path.endsWith('/') ? l.path : l.path + '/')) return l;
  }
  // Fallback: the "/" location (if any).
  return locations.find((l) => l.path === '/');
}

const readFileAsync = promisify(readFile);
const statAsync = promisify(stat);

// Cache of recently-read static file contents keyed by path + mtime + size, so
// a burst of requests for the same asset reads the file from disk once instead
// of on every request. Bounded to avoid unbounded memory growth.
const MAX_FILE_CACHE_ENTRIES = 512;
const fileCache = new Map<string, { mtimeMs: number; size: number; data: Buffer }>();

async function readFileCached(path: string): Promise<Buffer> {
  const st = await statAsync(path);
  const key = `${path}::${st.mtimeMs}::${st.size}`;
  const hit = fileCache.get(key);
  if (hit) return hit.data;

  const data = await readFileAsync(path);
  if (fileCache.size >= MAX_FILE_CACHE_ENTRIES) {
    const oldest = fileCache.keys().next().value;
    if (oldest !== undefined) fileCache.delete(oldest);
  }
  fileCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, data });
  return data;
}

async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  location: LocationConfig,
): Promise<{ status: number }> {
  const root = location.root ?? '.';
  let urlPath = (req.url ?? '/').split('?')[0];

  // Path traversal guard: resolve inside root and reject escapes (also blocks
  // Windows drive-absolute paths such as "/C:/Windows/...")
  const decoded = decodeURIComponent(urlPath.split('#')[0] || '/');
  const filePath = safeJoin(root, decoded);
  if (!filePath) {
    sendErrorPage(res, 403, 'Forbidden', 'Access to this path is not allowed.');
    return { status: 403 };
  }

  let target = filePath;
  if (existsSync(target) && statSync(target).isDirectory()) {
    const indexName = location.index ?? 'index.html';
    const indexFile = join(target, indexName);
    if (existsSync(indexFile) && statSync(indexFile).isFile()) {
      target = indexFile;
    } else if (location.autoindex !== true) {
      // Directory listing is opt-in; disabled unless explicitly enabled
      sendErrorPage(res, 403, 'Forbidden', 'Directory listing is disabled and no index file was found.');
      return { status: 403 };
    } else {
      // No index file — render an Apache-style directory listing
      const html = renderDirectoryListing(target, decoded.split('?')[0], indexName);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(html),
      });
      res.end(html);
      return { status: 200 };
    }
  }

  if (!existsSync(target) || !statSync(target).isFile()) {
    sendErrorPage(res, 404, 'Not Found', 'The requested file was not found.');
    return { status: 404 };
  }

  const contentType = getMimeType(target);
  res.setHeader('content-type', contentType);

  // Read + compress asynchronously so a static-asset burst (e.g. a page loading
  // several scripts) never blocks the event loop. The previous sync
  // readFileSync + *CompressSync stalled every concurrent request.
  const raw = await readFileCached(target);
  const compressed = await compressResponse(req, res, raw);
  res.setHeader('content-length', compressed.length);
  res.writeHead(200);
  res.end(compressed);
  return { status: 200 };
}

export function createServixServer(context: ServerContext) {
  const rateLimiters = new Map<string, RateLimiter>();
  const adaptiveLimiter = new AdaptiveRateLimiter();
  // Cache one LoadBalancer per server so round-robin state (and failure
  // tracking) persists across requests. Previously a new LoadBalancer was
  // constructed on every request, which discarded the round-robin index and
  // made it always pick the first upstream.
  const balancers = new Map<string, LoadBalancer>();

  const getBalancer = (serverConfig: ServerConfig): LoadBalancer | null => {
    if (!serverConfig.upstream?.length) return null;
    let balancer = balancers.get(serverConfig.server_name);
    if (!balancer) {
      balancer = new LoadBalancer(serverConfig.upstream);
      balancers.set(serverConfig.server_name, balancer);
    }
    return balancer;
  };

  const server = createServer(async (req, res) => {
    const start = Date.now();
    const host = req.headers.host ?? '';
    const config = context.getConfig ? context.getConfig() : context.config;
    const clientIp = resolveClientIp(req);

    // If a before-handler (e.g. wizard) handled the request, stop.
    if (context.beforeHandler && context.beforeHandler(req, res)) {
      return;
    }

    // Serve ACME HTTP-01 challenge responses (Let's Encrypt) before any routing,
    // so certificate issuance works even while a domain redirects to HTTPS.
    const urlPath = (req.url ?? '/').split('?')[0];
    if (urlPath.startsWith('/.well-known/acme-challenge/')) {
      const token = urlPath.slice('/.well-known/acme-challenge/'.length);
      const keyAuthorization = http01Challenges.get(token);
      if (keyAuthorization) {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(keyAuthorization) });
        res.end(keyAuthorization);
        context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: 200, host, ip: clientIp, duration: Date.now() - start });
        return;
      }
      // Unknown token — fall through to normal routing (which will 404).
    }

    // Adaptive rate limit: check if IP is blocked from prior attack detection
    if (adaptiveLimiter.isBlocked(clientIp)) {
      const e = ERRORS.forbidden();
      sendErrorPage(res, e.status, e.title, e.message);
      return;
    }

    // Record request for adaptive detection
    adaptiveLimiter.recordRequest(clientIp);

    // Helper to record error + evaluate adaptive block
    const recordError = (status: number) => {
      if (status >= 400) {
        adaptiveLimiter.recordError(clientIp);
        adaptiveLimiter.evaluate(clientIp);
      }
    };

    // Route to wizard if not configured (handled externally via middleware)
    const serverMatch = findMatchingServer(config.servers, host);

    if (!serverMatch) {
      // Like nginx's default page: a friendly welcome (HTTP 404) so the operator
      // can see Servix is up, without making an unconfigured hostname look like a
      // real resource to crawlers or clients.
      sendWelcomePage(req, res, config);
      context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: 404, host, ip: clientIp, duration: Date.now() - start });
      return;
    }

    const serverConfig = serverMatch as ServerConfig;
    const location = findLocation(serverConfig, req.url ?? '/');

    if (!location) {
      recordError(404);
      const e = ERRORS.notFound(host);
      sendErrorPage(res, e.status, e.title, e.message);
      context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: 404, host, ip: clientIp, duration: Date.now() - start });
      return;
    }

    // Rate limiting (cache limiters per server_name)
    if (serverConfig.rate_limit?.requests_per_minute) {
      const limiterKey = serverConfig.server_name;
      let limiter = rateLimiters.get(limiterKey);
      if (!limiter) {
        limiter = new RateLimiter(serverConfig.rate_limit.requests_per_minute);
        rateLimiters.set(limiterKey, limiter);
      }
      if (!limiter.allow(clientIp)) {
        const e = ERRORS.tooManyRequests();
        sendErrorPage(res, e.status, e.title, e.message);
        context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: 429, host, ip: clientIp, duration: Date.now() - start });
        return;
      }
    }

    // HTTP -> HTTPS redirect
    // Never redirect the ACME challenge path: Let's Encrypt's HTTP-01 validation
    // must receive the token over plain HTTP. Redirecting it (because `ssl` is
    // on) broke issuance for new domains — the challenge got a 301 to HTTPS,
    // which had no cert yet.
    if (serverConfig.ssl && !(req.socket as any).encrypted && !urlPath.startsWith('/.well-known/acme-challenge/')) {
      redirectToHttps(req, res);
      context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: 301, host, ip: clientIp, duration: Date.now() - start });
      return;
    }

    // Static file serving
    if (location.root) {
      try {
        const result = await serveStatic(req, res, location);
        context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: result.status, host, ip: clientIp, duration: Date.now() - start });
      } catch (err: any) {
        // e.g. a malformed %-escape in the URL — never let it crash the server
        const e = ERRORS.internalError(err?.message);
        sendErrorPage(res, e.status, e.title, e.message);
        context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: 500, host, ip: clientIp, duration: Date.now() - start });
      }
      return;
    }

    // Reverse proxy (with optional load balancing / deployed-app resolution)
    let target: string | null = null;
    if (location.app_id && context.resolveAppTarget) {
      // Deployed app: resolve the current container's random port dynamically
      target = context.resolveAppTarget(location.app_id);
      if (!target) {
        const e = ERRORS.badGateway(`Deployed app "${location.app_id}" is not running`);
        sendErrorPage(res, e.status, e.title, e.message);
        context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: 502, host, ip: clientIp, duration: Date.now() - start });
        return;
      }
    } else if (location.proxy_pass) {
      target = location.proxy_pass;
      if (location.proxy_pass === 'upstream' && serverConfig.upstream?.length) {
        target = getBalancer(serverConfig)?.getTarget() ?? '';
      }
    }

    // An `upstream` target that resolves to nothing means every container is
    // down. Fail fast with 502 instead of proxying to the literal "upstream"
    // hostname (which produced a confusing DNS/502 error).
    if (target === 'upstream' || (location.proxy_pass === 'upstream' && !target)) {
      const e = ERRORS.badGateway(`No healthy upstream for "${host}" — the deployed app is not running`);
      sendErrorPage(res, e.status, e.title, e.message);
      context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: 502, host, ip: clientIp, duration: Date.now() - start });
      return;
    }

    if (target) {
      try {
        const result = await proxyRequest(req, res, target, location);
        context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: result.status, host, ip: clientIp, duration: result.duration });
      } catch (err: any) {
        recordError(500);
        const e = ERRORS.internalError(err.message);
        sendErrorPage(res, e.status, e.title, e.message);
        context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: 500, host, ip: clientIp, duration: Date.now() - start });
      }
      return;
    }

    const e = ERRORS.notFound(host);
    sendErrorPage(res, e.status, e.title, e.message);
    context.onRequest?.({ timestamp: Date.now(), method: req.method ?? '', path: req.url ?? '/', status: 404, host, ip: clientIp, duration: Date.now() - start });
  });

  // WebSocket upgrade handler
  server.on('upgrade', (req, socket, head) => {
    const config = context.getConfig ? context.getConfig() : context.config;
    const host = req.headers.host ?? '';
    const serverMatch = findMatchingServer(config.servers, host) as ServerConfig | undefined;
    if (!serverMatch) {
      socket.end();
      return;
    }
    const location = findLocation(serverMatch, req.url ?? '/');
    if (!location?.websocket) {
      socket.end();
      return;
    }
    // Deployed apps resolve their container port dynamically (same as HTTP).
    let target: string | null = null;
    if (location.app_id && context.resolveAppTarget) {
      target = context.resolveAppTarget(location.app_id);
    } else if (location.proxy_pass) {
      target = location.proxy_pass;
      if (location.proxy_pass === 'upstream' && serverMatch.upstream?.length) {
        target = getBalancer(serverMatch)?.getTarget() ?? '';
      }
    }
    if (!target || target === 'upstream') {
      socket.end();
      return;
    }
    proxyUpgrade(req, socket, head, target, location);
  });

  return server;
}
