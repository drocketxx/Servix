import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ServixConfig } from '../config/types.ts';

/**
 * Default page for a hostname that has no server block — like nginx's
 * "Welcome to nginx!" page. It tells the operator that Servix is running and
 * links to the docs, instead of a bare 404.
 *
 * The page is PUBLIC (any attacker-controlled Host header reaches it), so it
 * must never print the dashboard path, config paths, versions, or any
 * configured domain names — only the number of configured domains.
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
  const domains = (config.servers ?? []).length;
  const hostLabel = escapeHtml(host || 'this host');
  const domainWord = domains === 1 ? 'domain' : 'domains';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="robots" content="noindex, nofollow">
<title>Servix is running</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0f172a;
    --card: #1e293b;
    --border: #334155;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #14b8a6;
    --accent-soft: rgba(20, 184, 166, .12);
    --code-bg: #0b1220;
    --shadow: 0 30px 60px -20px rgba(0, 0, 0, .65);
  }
  @media (prefers-color-scheme: light) {
    :root {
      color-scheme: light;
      --bg: #f1f5f9;
      --card: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #52627a;
      --accent: #0f766e;
      --accent-soft: rgba(15, 118, 110, .10);
      --code-bg: #f1f5f9;
      --shadow: 0 24px 48px -24px rgba(15, 23, 42, .25);
    }
  }
  *, *::before, *::after { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0; min-height: 100vh;
    display: flex; align-items: center; justify-content: center;
    background:
      radial-gradient(1100px 520px at 50% -10%, var(--accent-soft), transparent 70%),
      var(--bg);
    color: var(--text);
    font: 15px/1.6 Inter, "Noto Sans Thai", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
    padding: clamp(16px, 4vw, 40px);
  }
  .card {
    width: 100%; max-width: 640px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 18px;
    box-shadow: var(--shadow);
    padding: clamp(22px, 5vw, 40px);
  }
  .brand { display: flex; align-items: center; gap: 14px; }
  .mark {
    flex: none; width: 52px; height: 52px; border-radius: 14px;
    display: grid; place-items: center;
    background: var(--accent-soft);
    border: 1px solid var(--border);
    color: var(--accent);
  }
  .mark svg { width: 30px; height: 30px; }
  h1 { margin: 0; font-size: clamp(20px, 4.5vw, 26px); line-height: 1.2; letter-spacing: -.02em; font-weight: 700; }
  .sub { margin: 4px 0 0; color: var(--muted); font-size: 13.5px; }
  .lead { margin: 20px 0 0; color: var(--text); opacity: .9; font-size: 14.5px; }
  .features {
    list-style: none; margin: 22px 0 0; padding: 0;
    display: grid; gap: 10px;
    grid-template-columns: 1fr;
  }
  .features li {
    display: flex; align-items: center; gap: 10px;
    padding: 11px 13px;
    border: 1px solid var(--border); border-radius: 11px;
    font-size: 13.5px; font-weight: 500;
  }
  .features svg { flex: none; width: 18px; height: 18px; color: var(--accent); }
  .status {
    margin: 22px 0 0; padding: 13px 15px;
    border-radius: 11px; border: 1px solid var(--border);
    background: var(--code-bg);
    font-size: 13.5px; color: var(--muted);
  }
  .status code {
    font: inherit; font-weight: 600; color: var(--text);
    word-break: break-all;
  }
  .status .host { color: var(--accent); }
  .status .count { display: block; margin-top: 4px; font-size: 12.5px; }
  h2 { margin: 26px 0 10px; font-size: 12px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--muted); }
  ol.steps { margin: 0; padding: 0 0 0 20px; color: var(--text); opacity: .92; font-size: 14px; }
  ol.steps li { padding: 3px 0; }
  ol.steps li::marker { color: var(--accent); font-weight: 700; }
  footer {
    margin-top: 28px; padding-top: 16px; border-top: 1px solid var(--border);
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
    font-size: 12.5px; color: var(--muted);
  }
  footer a { color: var(--accent); text-decoration: none; font-weight: 600; }
  footer a:hover { text-decoration: underline; }
  a:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 6px; }
  @media (min-width: 560px) {
    .features { grid-template-columns: repeat(3, 1fr); }
    .features li { flex-direction: column; align-items: flex-start; gap: 8px; padding: 14px; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
  }
</style>
</head>
<body>
  <main class="card" aria-labelledby="title">
    <header class="brand">
      <div class="mark" aria-hidden="true">
        <svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M16 2.5 28 9v14L16 29.5 4 23V9Z"/>
          <rect x="10.5" y="11" width="11" height="4" rx="1.2"/>
          <rect x="10.5" y="17" width="11" height="4" rx="1.2"/>
          <path d="M13 13h.01M13 19h.01"/>
        </svg>
      </div>
      <div>
        <h1 id="title">Servix is running</h1>
        <p class="sub">Self-hosted web server &amp; reverse proxy</p>
      </div>
    </header>

    <p class="lead">
      Servix is an open-source alternative to nginx and Apache for self-hosting.
      It combines a reverse proxy, automatic HTTPS via Let's Encrypt or Cloudflare,
      and one-click app deploys from GitHub — all managed from a single dashboard.
    </p>

    <ul class="features" aria-label="Features">
      <li>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h11"/><path d="m12 4 3 3-3 3"/><path d="M20 17H9"/><path d="m12 14-3 3 3 3"/></svg>
        <span>Reverse proxy</span>
      </li>
      <li>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><path d="M12 14v2"/></svg>
        <span>Automatic HTTPS</span>
      </li>
      <li>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>
        <span>Deploy from GitHub</span>
      </li>
    </ul>

    <p class="status" role="status">
      No site is configured for <code class="host">${hostLabel}</code>.
      <span class="count">${domains} ${domainWord} currently configured on this server.</span>
    </p>

    <section aria-labelledby="next">
      <h2 id="next">Next steps</h2>
      <ol class="steps">
        <li>Open the dashboard from the server itself or through an SSH tunnel.</li>
        <li>Add a domain and point it at your application.</li>
        <li>Point your DNS records at this server.</li>
      </ol>
    </section>

    <footer>
      <span>Servix — self-hosted web server</span>
      <a href="https://github.com/drocketxx/Servix" target="_blank" rel="noopener noreferrer">Documentation</a>
    </footer>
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