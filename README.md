# Servix

**Servix** is a Web Server / HTTP Server + Reverse Proxy inspired by Apache/Nginx, built with Node.js + TypeScript. It runs on both **Windows** and **Linux**.

## Features

### Core (Nginx-equivalent)
- ✅ Reverse Proxy (HTTP/HTTPS upstream)
- ✅ WebSocket upgrade (`Connection: Upgrade`)
- ✅ `proxy_set_header` (nginx-style variables: `$host`, `$remote_addr`, `$scheme`, `$proxy_add_x_forwarded_for`, etc.)
- ✅ Wildcard `server_name` (`*.test.com`)
- ✅ Static file serving (with path-traversal guard)
- ✅ HTTP → HTTPS redirect (301)
- ✅ Load balancing (round-robin + failover)
- ✅ Rate limiting (per-IP)
- ✅ Custom error pages (404/502/504)
- ✅ Persist access.log / error.log

### SSL
- ✅ Let's Encrypt (ACME) — one-click SSL + auto-renew (real ACME client, HTTP-01 + DNS-01)
- ✅ Cloudflare integration (token + DNS record + proxy mode + SSL "Flexible" + Automatic HTTPS Rewrites)
- ✅ DNS-01 challenge for wildcard certs via Cloudflare
- ✅ `POST /api/provision-domain` — one-call domain provisioning (DNS + SSL)
- ✅ HTTPS server with SNI + HTTP/2 (optional)
- ✅ gzip/brotli compression

### Differentiators (better than Nginx)
- ✅ Web UI setup wizard (dark theme, Navy/Blue/Cyan palette)
- ✅ Dashboard — realtime request log (retention configurable, default 24h) with pagination + CSV export
- ✅ API-first — full REST API (admin JWT **or scoped API keys** via `X-API-Key`)
- ✅ Hot-reload zero-downtime + rollback + config version history
- ✅ Auto-discovery (scan listening ports)
- ✅ Adaptive rate limit (attack pattern detection + auto-block)
- ✅ Deploy apps from GitHub → Docker with self-healing replicas
- ✅ Routing Map — link a domain to an app and **auto-provision Cloudflare DNS + proxy + SSL**
- ✅ Standalone Domains view (SSL status, expiring certs, linked app)
- ✅ Config backup / restore (export & import JSON)
- ✅ Audit log of every configuration change
- ✅ Health (`/api/health`) and metrics (`/api/metrics`) endpoints
- ✅ Dark / light theme + English / ไทย (i18n)

### Security (100% hardening)
- ✅ bcrypt password hashing + JWT session
- ✅ Runtime secrets auto-generated and persisted (`.servix-state/secrets.json`, mode 0600) — **refuses to start in production without `SERVIX_JWT_SECRET` + `SERVIX_MASTER_KEY`**
- ✅ AES-256-GCM secret encryption (Cloudflare token, webhook secret)
- ✅ Admin API (`/api/*`) only reachable on localhost / own IP / `dashboard.api_hosts`
- ✅ Real client IP resolved from `CF-Connecting-IP` / `X-Forwarded-For` only from trusted proxies
- ✅ Login rate limit (5/min → 15 min lockout)
- ✅ helmet security headers
- ✅ zod input validation
- ✅ CSRF protection (cookie-based, Bearer-token exempt)
- ✅ SSRF guard, path traversal guard
- ✅ Upstream timeout (default 60s → 504)
- ✅ Graceful shutdown (flush runtime state on SIGTERM/SIGINT)

## Quick Start

```bash
# Install
npm install

# Build (required — builds UI to ui/dist for the /c0nfig wizard)
npm run build

# Run (dev)
npm run dev          # server (port 80)
npm run dev:ui       # UI dev server (Vite, port 5173)

# Run (production)
npm run start
```

> **Note**: The wizard UI at `/c0nfig` is served from `ui/dist/`, so run `npm run build` first (or `npm run dev:ui` for hot-reload during development).

## Configuration

Config is stored in `servix.json` (next to the server working directory).

```json
{
  "admin": { "password_hash": "$2b$12$..." },
  "cloudflare": { "api_token": "..." },
  "wizard": { "path": "/c0nfig" },
  "dashboard": { "retention_hours": 24 },
  "servers": [
    {
      "server_name": "*.test.com",
      "listen": 80,
      "ssl": true,
      "ssl_email": "admin@test.com",
      "cloudflare": { "enabled": true, "proxy": true, "ssl_mode": "flexible", "automatic_https_rewrites": "on" },
      "locations": [
        {
          "path": "/",
          "proxy_pass": "http://127.0.0.1:3000",
          "proxy_set_header": {
            "Host": "$host",
            "X-Real-IP": "$remote_addr",
            "X-Forwarded-For": "$proxy_add_x_forwarded_for",
            "X-Forwarded-Proto": "$scheme"
          },
          "websocket": true
        }
      ]
    }
  ]
}
```

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `SERVIX_PORT` | `80` | Proxy/HTTP listen port |
| `SERVIX_HTTPS_PORT` | `443` | HTTPS listen port |
| `SERVIX_HTTP2` | (off) | Set `1` to enable HTTP/2 |
| `SERVIX_JWT_SECRET` | auto | JWT signing secret (**required in production**) |
| `SERVIX_MASTER_KEY` | auto | AES-256 key for secret encryption, 64 hex chars (**required in production**) |
| `SERVIX_CSRF_SECRET` | JWT secret | CSRF HMAC secret (optional) |
| `SERVIX_PROXY_TIMEOUT_MS` | `60000` | Upstream timeout before returning 504 |
| `SERVIX_HEAL_INTERVAL_MS` | `5000` | Self-healing supervisor tick interval |
| `SERVIX_ACME_URL` | Let's Encrypt | ACME directory URL (for testing use staging) |
| `SERVIX_PUBLIC_IP` | auto (ipify) | Public IP for Cloudflare DNS A record |
| `SERVIX_CONFIG` | auto | Explicit config file path |

> In development, missing secrets are generated once and stored in `.servix-state/secrets.json`.
> With `NODE_ENV=production` the server refuses to start until `SERVIX_JWT_SECRET` and `SERVIX_MASTER_KEY` are set.

## Testing

```bash
npm test          # vitest (server: core + security)
npm run check     # type-check server + UI
npm run build     # build server + UI
```

CI runs all three on every push (`.github/workflows/ci.yml`).

## Project Structure

```
Servix/
├── package.json          # root workspace
├── servix.json           # config (generated on first run)
├── server/               # core server (Node + TypeScript)
│   └── src/
│       ├── index.ts      # entrypoint
│       ├── config/       # config types + load + zod schema
│       ├── core/         # proxy, matcher, headers, balancer, ratelimit, static, redirect
│       ├── wizard/       # setup wizard API + auth
│       ├── dashboard/    # request log store
│       ├── ssl/          # cert store + renew scheduler
│       ├── cloudflare/   # CF API client + DNS-01
│       ├── security/     # secrets, pathguard, ssrf
│       ├── discovery/    # auto-discovery
│       ├── reload/       # validate + rollback
│       ├── adaptive/     # adaptive rate limit
│       └── api/          # API-first routes
└── ui/                   # Web UI (Vue 3 + Tailwind)
    └── src/
        ├── views/        # LoginView, SetupWizard, DashboardView
        └── api.ts        # API client
```

## License

MIT
