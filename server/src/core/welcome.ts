import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ServixConfig } from '../config/types.ts';

/**
 * Default page for a hostname that has no server block — like nginx's
 * "Welcome to nginx!" page. It tells the operator that Servix is running and
 * links to the dashboard, instead of a bare 404.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Host without its port, lower-cased, validated for display. */
function cleanHost(req: IncomingMessage): string {
  const raw = String(req.headers.host ?? '').trim();
  const host = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0];
  return host.toLowerCase().replace(/[^a-z0-9.\-:[\]]/g, '');
}

export function sendWelcomePage(req: IncomingMessage, res: ServerResponse, config: ServixConfig): void {
  const host = cleanHost(req);
  // The dashboard path is intentionally NOT printed: this page is public (any
  // Host header), and exposing the admin URL helps an attacker find it.
  const domains = (config.servers ?? []).length;

  const html = `<!doctype html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Servix</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #0f172a; color: #e2e8f0;
    font-family: Inter, "Noto Sans Thai", system-ui, -apple-system, "Segoe UI", sans-serif;
    padding: 24px;
  }
  .card {
    width: 100%; max-width: 560px; border: 1px solid #334155; border-radius: 16px;
    background: #1e293b; padding: 32px; box-shadow: 0 25px 50px -12px rgba(0,0,0,.6);
  }
  .logo { display: flex; align-items: center; gap: 12px; margin-bottom: 20px; }
  .logo svg { width: 40px; height: 40px; color: #14b8a6; }
  h1 { margin: 0; font-size: 22px; letter-spacing: -.01em; }
  .sub { margin: 4px 0 0; color: #94a3b8; font-size: 13px; }
  p { color: #cbd5e1; font-size: 14px; line-height: 1.7; }
  code { background: #0b1220; border: 1px solid #334155; border-radius: 6px; padding: 2px 6px; font-size: 12px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin: 20px 0 0; }
  a.btn {
    display: inline-flex; align-items: center; gap: 8px; text-decoration: none;
    border-radius: 10px; padding: 10px 16px; font-size: 14px; font-weight: 600;
  }
  a.primary { background: #14b8a6; color: #0b1220; }
  a.primary:hover { background: #2dd4bf; }
  a.ghost { border: 1px solid #334155; color: #cbd5e1; }
  a.ghost:hover { border-color: #14b8a6; color: #14b8a6; }
  .meta { margin-top: 22px; padding-top: 16px; border-top: 1px solid #334155; font-size: 12px; color: #64748b; }
  .meta b { color: #94a3b8; font-weight: 600; }
</style>
</head>
<body>
  <main class="card">
    <div class="logo">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 2 3 7v10l9 5 9-5V7l-9-5Z"/><path d="m3 7 9 5 9-5"/><path d="M12 12v10"/>
      </svg>
      <div>
        <h1>Servix is running</h1>
        <p class="sub">Web server &amp; reverse proxy</p>
      </div>
    </div>
    <p>
      No site is configured for <code>${escapeHtml(host || 'this host')}</code> yet.
      Add a domain in the dashboard, then point DNS at this server.
    </p>
    <div class="actions">
      <a class="btn ghost" href="https://github.com/drocketxx/Servix" target="_blank" rel="noopener noreferrer">Documentation</a>
    </div>
    <p class="meta">
      <b>Configured domains:</b> ${domains}<br>
      <b>Admin dashboard:</b> open it from the server itself (localhost) or an SSH tunnel.
    </p>
  </main>
</body>
</html>`;

  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
  });
  res.end(html);
}
