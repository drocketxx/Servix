# Servix

**Servix** is a Web Server / HTTP Server + Reverse Proxy inspired by Apache/Nginx, built with Node.js + TypeScript. It runs on both **Windows** and **Linux**.

## Features

### Core (Nginx-equivalent)
- ✅ Reverse Proxy (HTTP/HTTPS upstream)
- ✅ WebSocket upgrade (`Connection: Upgrade`)
- ✅ `proxy_set_header` (nginx-style variables: `$host`, `$remote_addr`, `$scheme`, `$proxy_add_x_forwarded_for`, `$http_upgrade`, `$connection_upgrade`, etc.)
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

### One-line install (Linux / macOS)

```bash
curl -fsSL https://raw.githubusercontent.com/drocketxx/Servix/main/install.sh | bash
# or
wget -qO- https://raw.githubusercontent.com/drocketxx/Servix/main/install.sh | bash
```

The script checks Node.js 22+, downloads Servix, installs dependencies, builds the
server + dashboard, creates `servix.json`, adds a `servix` launcher to
`~/.local/bin`, and (when run as root on Linux) installs and starts a systemd
service.

| Variable | Default | Purpose |
|---|---|---|
| `SERVIX_VERSION` | `main` | Install a specific tag (`v0.1.0`) |
| `SERVIX_DIR` | `~/.servix` | Install directory |
| `SERVIX_BIN_DIR` | `~/.local/bin` | Where the `servix` launcher goes |
| `SERVIX_NO_SERVICE` | unset | `1` skips the systemd unit |

```bash
# Pin a version and install elsewhere
SERVIX_VERSION=v0.1.0 SERVIX_DIR=/opt/servix sudo -E bash -c \
  'curl -fsSL https://raw.githubusercontent.com/drocketxx/Servix/main/install.sh | bash'
```

### One-line install (Windows)

```powershell
irm https://raw.githubusercontent.com/drocketxx/Servix/main/install.ps1 | iex
```

Installs to `%LOCALAPPDATA%\Servix`, builds everything, creates `servix.json` and
adds a `servix` launcher to your user PATH (open a new terminal afterwards).

```powershell
# Pin a version / custom directory
$env:SERVIX_VERSION = 'v0.1.0'
$env:SERVIX_DIR = 'C:\servix'
irm https://raw.githubusercontent.com/drocketxx/Servix/main/install.ps1 | iex
```

> **Ports 80/443** need root (Linux) or an elevated terminal (Windows). To try
> Servix without privileges: `SERVIX_PORT=8080 SERVIX_HTTPS_PORT=8443 servix`.

> **Security note:** piping a remote script into a shell runs it with your
> permissions. Review it first: `curl -fsSL .../install.sh | less`, or download
> and run it locally. The installers never touch an existing `servix.json`,
> `certs/`, `.servix-state/` or `logs/`.

### From source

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

## CLI

The installer puts a `servix` command on your PATH. It works on Windows, Linux
and macOS and reads the same `servix.json` as the dashboard.

```bash
servix start                 # start the server in the background
servix stop                  # stop it gracefully (10s, then force)
servix restart
servix status                # running state, config path, domain/app counts
servix logs                  # last ~64 KB of the server log
servix update                # update to the latest release, then restart
servix update --check        # only report whether an update is available

servix ls                    # domains + deployed apps with their state
servix repass                # change the admin password (input is hidden)
servix repass --generate     # reset it to a random password and print it
servix check                 # validate servix.json

servix config path           # print the config file path
servix config show           # print the config with secrets masked
servix config edit           # open it in $EDITOR and validate on save

servix domain list
servix domain add app.example.com http://127.0.0.1:3000
servix domain rm app.example.com   # DNS records are left untouched
```

Run it from a source checkout with `npm run cli -- <command>`.

The CLI keeps its state next to the config:

| File | Purpose |
|---|---|
| `.servix-state/servix.pid` | PID of the background server started by `servix start` |
| `.servix-state/servix.log` | stdout/stderr of that server (see `servix logs`) |
| `.servix-state/deploy-state.json` | container state per app (read by `servix ls`) |

> When Servix is installed as a **systemd service** (Linux, root install), use
> `systemctl start|stop|status servix` — `servix start` is for the
> foreground/background CLI mode and refuses to start a second instance only
> when it owns the PID file.

## Configuration

Config is stored in `servix.json` (next to the server working directory).

```json
{
  "admin": { "password_hash": "$2b$12$..." },
  "cloudflare": { "api_token": "..." },
  "porkbun": { "api_key": "...", "secret_key": "..." },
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

### Porkbun (DNS provider)

Connect Porkbun in **General Settings** (API key + secret key from
[porkbun.com/account/api](https://porkbun.com/account/api)). Both values are
encrypted at rest with AES-256-GCM, like the Cloudflare token.

With Porkbun connected:

| Domain SSL mode | What Servix does at Porkbun |
|---|---|
| **Cloudflare (proxy + SSL)** | Points the domain's nameservers at the Cloudflare zone (`POST /domain/updateNs`) |
| **Let's Encrypt** | Creates/updates an A record to the server's public IP — at Porkbun, or at Cloudflare in **DNS-only (grey cloud)** mode when the nameservers already point at Cloudflare, so the certificate can be issued |
| **No SSL** | No DNS change |

The **Select** button next to *Add Domain* lists every domain in the Porkbun
account so you can pick one instead of typing it. Removing a domain from Servix
never touches DNS or nameservers.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `SERVIX_PORT` | `80` | Proxy/HTTP listen port |
| `SERVIX_HTTPS_PORT` | `443` | HTTPS listen port |
| `SERVIX_WORKERS` | `auto` | Number of worker processes (`auto` = one per CPU core, `1` = single-process) |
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
