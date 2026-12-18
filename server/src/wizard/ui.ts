import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/**
 * Resolve the UI dist directory (relative to server/src or server/dist).
 */
function getUiDist(): string {
  const srcDir = dirname(fileURLToPath(import.meta.url));
  // From server/src/wizard/ui.ts or server/dist/wizard/ui.js:
  // wizard -> src|dist -> server -> projectRoot
  const wizardDir = srcDir;
  const srcOrDist = resolve(wizardDir, '..');
  const serverDir = resolve(srcOrDist, '..');
  const projectRoot = resolve(serverDir, '..');
  const candidates = [
    join(projectRoot, 'ui', 'dist'),
    join(serverDir, '..', 'ui', 'dist'),
    join(process.cwd(), 'ui', 'dist'),
    join(process.cwd(), '..', 'ui', 'dist'),
  ];
  for (const c of candidates) {
    if (existsSync(join(c, 'index.html'))) return c;
  }
  return candidates[0];
}

const UI_DIST = getUiDist();

/**
 * Serve the Servix UI (Vue build) — SPA with fallback to index.html.
 */
export function serveUi(req: IncomingMessage, res: ServerResponse, basePath: string): boolean {
  if (!existsSync(join(UI_DIST, 'index.html'))) {
    // UI not built yet — return a helpful message
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html><body style="background:#010d25;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh"><div style="text-align:center"><h1>Servix</h1><p>UI not built yet. Run <code>npm run build</code>.</p></div></body></html>');
    return true;
  }

  let urlPath = (req.url ?? '/').split('?')[0];

  // Strip the base path prefix (e.g. /c0nfig)
  if (urlPath === basePath) urlPath = '/';
  else if (urlPath.startsWith(basePath + '/')) urlPath = urlPath.slice(basePath.length);
  else if (urlPath.startsWith(basePath)) urlPath = urlPath.slice(basePath.length) || '/';

  // Serve assets (css/js/images) - support both base-path-relative and absolute
  if (urlPath.startsWith('/assets/') || /^\/[a-z0-9_-]+\.(png|ico|svg)$/i.test(urlPath)) {
    // Normalize: strip base path and leading slash
    let assetPath = urlPath;
    if (assetPath.startsWith(basePath)) assetPath = assetPath.slice(basePath.length);
    assetPath = assetPath.replace(/^\/+/, '');
    const filePath = join(UI_DIST, assetPath);
    if (existsSync(filePath)) {
      const ext = extname(filePath).toLowerCase();
      const mime = MIME[ext] ?? 'application/octet-stream';
      // Vite emits content-hashed filenames, so assets can be cached forever.
      res.writeHead(200, {
        'content-type': mime,
        'content-length': statSync(filePath).size,
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(readFileSync(filePath));
      return true;
    }
  }

  // SPA fallback: serve index.html for any other path. Never cache it, so a
  // `servix update` (which changes the hashed asset filenames) is picked up on
  // the next reload instead of serving a stale bundle.
  const indexPath = join(UI_DIST, 'index.html');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': statSync(indexPath).size,
    'cache-control': 'no-cache',
  });
  res.end(readFileSync(indexPath));
  return true;
}
