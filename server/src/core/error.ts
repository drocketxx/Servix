import type { ServerResponse } from 'node:http';

/**
 * Escape text for safe interpolation into the error page HTML.
 * The Host header is attacker-controlled, so it must never be reflected raw.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Render a styled HTML error page (dark theme, Servix branding).
 */
export function renderErrorPage(status: number, title: string, message: string): string {
  const statusColor = status >= 500 ? '#ff5555' : '#20E5D0';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${status} ${title} — Servix</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #010d25;
      color: #FFFFFF;
      font-family: 'Inter', 'Kanit', 'Noto Sans Thai', sans-serif;
      padding: 24px;
    }
    .card {
      text-align: center;
      background: #020B20;
      border: 1px solid #0a1a3a;
      border-radius: 16px;
      padding: 48px 40px;
      max-width: 480px;
      width: 100%;
    }
    .status {
      font-size: 72px;
      font-weight: 800;
      color: ${statusColor};
      line-height: 1;
      margin-bottom: 8px;
    }
    .title {
      font-size: 24px;
      font-weight: 700;
      margin-bottom: 12px;
    }
    .message {
      color: rgba(255,255,255,0.6);
      font-size: 15px;
      line-height: 1.6;
      margin-bottom: 24px;
    }
    .brand {
      font-size: 12px;
      color: rgba(255,255,255,0.35);
      letter-spacing: 2px;
      text-transform: uppercase;
    }
    .brand b { color: #087BFF; }
  </style>
</head>
<body>
  <div class="card">
    <div class="status">${status}</div>
    <div class="title">${title}</div>
    <div class="message">${message}</div>
    <div class="brand">Powered by <b>Servix</b></div>
  </div>
</body>
</html>`;
}

/**
 * Send an error page response.
 */
export function sendErrorPage(res: ServerResponse, status: number, title: string, message: string): void {
  const html = renderErrorPage(status, title, message);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
}

// Common error presets
//
// SECURITY: error pages are shown to the public internet, so they must never
// reveal internal details (upstream ports, internal hostnames, stack traces,
// ECONNREFUSED messages, app ids). Pass the technical detail as the second
// argument — it is logged server-side instead of being rendered.
export const ERRORS = {
  notFound: (host?: string) => {
    // Strip the port and escape: the Host header is attacker-controlled.
    const cleanHost = host ? escapeHtml(host.split(':')[0]) : host;
    return {
      status: 404,
      title: 'Not Found',
      message: cleanHost
        ? `No site is configured for <b>${cleanHost}</b>.`
        : 'The requested resource was not found.',
    };
  },
  badGateway: (detail?: string) => {
    logErrorDetail('502 Bad Gateway', detail);
    return {
      status: 502,
      title: 'Bad Gateway',
      message: 'The service is temporarily unavailable. Please try again in a moment.',
    };
  },
  gatewayTimeout: (detail?: string) => {
    logErrorDetail('504 Gateway Timeout', detail);
    return {
      status: 504,
      title: 'Gateway Timeout',
      message: 'The service took too long to respond. Please try again in a moment.',
    };
  },
  tooManyRequests: () => ({
    status: 429,
    title: 'Too Many Requests',
    message: 'You have sent too many requests. Please slow down and try again later.',
  }),
  forbidden: () => ({
    status: 403,
    title: 'Forbidden',
    message: 'Access to this resource has been temporarily blocked.',
  }),
  internalError: (detail?: string) => {
    logErrorDetail('500 Internal Server Error', detail);
    return {
      status: 500,
      title: 'Internal Server Error',
      message: 'Something went wrong. Please try again later.',
    };
  },
};

/** Log the technical cause server-side (never rendered to the client). */
function logErrorDetail(label: string, detail?: string): void {
  if (!detail) return;
  console.error(`[servix] ${label}: ${detail}`);
}
