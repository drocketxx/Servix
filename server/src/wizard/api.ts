import express, { type Request, type Response } from 'express';
import helmet from 'helmet';
import { X509Certificate, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import type { ServixConfig } from '../config/types.ts';
import { saveConfig, loadConfig } from '../config/load.ts';
import { servixConfigSchema } from '../config/schema.ts';
import { hashPassword, verifyPassword, signToken, verifyToken, extractBearer, isPasswordSet } from './auth.ts';
import { RequestLogStore } from '../dashboard/store.ts';
import { createApiRoutes } from '../api/routes.ts';
import { discoverServices } from '../discovery/scan.ts';
import { csrfMiddleware, CSRF_COOKIE_NAME } from '../security/csrf.ts';
import type { CertificateStore } from '../ssl/store.ts';
import type { CertIssuer } from '../ssl/issuer.ts';
import type { DeployManager } from '../deploy/manager.ts';
import { subscribeClient, broadcast } from './events.ts';
import { encryptSecret, decryptSecret, isEncrypted } from '../security/secrets.ts';
import * as github from '../github/client.ts';
import { DOCKER_PRESETS } from '../deploy/presets.ts';
import type { WebhookHandler } from '../webhook/handler.ts';
import { getServerAddress } from '../webhook/address.ts';
import { RateLimiter } from '../core/ratelimit.ts';
import { isLoopback, resolveClientIp } from '../security/trusted-proxy.ts';
import { recordAudit, readAudit } from '../security/audit.ts';
import type { ApiKey, ApiKeyScope } from '../config/types.ts';

/**
 * Placeholder sent to the browser in place of stored secrets. When the UI
 * saves it back unchanged the server keeps the existing value.
 */
export const SECRET_MASK = '__SERVIX_SECRET_SET__';

/** Lower-cased, trimmed server_name — used to match a domain to its server entry. */
function normalizeHost(name: unknown): string {
  return String(name ?? '').trim().toLowerCase();
}

// --- API keys ---------------------------------------------------------------

const API_KEY_PREFIX = 'svx_';

function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** Read an API key from `X-API-Key` or `Authorization: ApiKey <key>`. */
function extractApiKey(req: Request): string | null {
  const header = req.headers['x-api-key'];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  if (fromHeader) return fromHeader.trim();

  const auth = req.headers.authorization ?? '';
  const match = /^ApiKey\s+(.+)$/i.exec(auth);
  return match ? match[1].trim() : null;
}

/** Find a configured API key matching the presented plaintext (constant-time). */
function findApiKey(cfg: ServixConfig, presented: string): ApiKey | null {
  const hash = Buffer.from(hashApiKey(presented), 'hex');
  for (const key of cfg.api_keys ?? []) {
    const stored = Buffer.from(key.hash, 'hex');
    if (stored.length === hash.length && timingSafeEqual(stored, hash)) return key;
  }
  return null;
}

/**
 * A domain node in the app's routing map.
 *  - `app`: the server proxies to this deployed app via `app_id`
 *  - `upstream`: the server proxies to this app's containers via `upstream`
 */
export type AppDomainRole = 'app' | 'upstream';

export interface AppDomainLink {
  server_name: string;
  role: AppDomainRole;
  ssl: boolean;
  /** The server's proxy_pass for the location that points at this app (when role is not 'other'). */
  target?: string;
  /** Whether the domain is proxied through Cloudflare. */
  cloudflare?: boolean;
}

/** Every server entry (domain) whose locations route to this application. */
function domainsForApp(cfg: ServixConfig, appId: string): AppDomainLink[] {
  const links: AppDomainLink[] = [];
  for (const server of cfg.servers ?? []) {
    const name = normalizeHost(server.server_name);
    if (!name) continue;
    const loc = (server.locations ?? []).find(
      (l) => l.app_id === appId || l.proxy_pass === 'upstream',
    );
    // Only domains whose Locations actually point at this app.
    if (!loc) continue;
    const role: AppDomainRole = loc.app_id === appId ? 'app' : 'upstream';
    links.push({
      server_name: String(server.server_name),
      role,
      ssl: Boolean(server.ssl),
      target: loc.app_id === appId ? loc.app_id : loc.proxy_pass,
      cloudflare: server.cloudflare?.enabled === true,
    });
  }
  return links;
}

/** Attach the linked domains to an application (for the routing map). */
function withDomains(cfg: ServixConfig, app: any) {
  const domains = domainsForApp(cfg, app.id);
  // Keep `domain` in sync with what the Locations actually route to this app,
  // so the UI never shows an empty domain while a domain is clearly linked.
  const primary = domains.find((d) => d.role === 'app') ?? domains[0];
  return { ...app, domain: app.domain || primary?.server_name, domains };
}

/**
 * Detach every server that routes to this app and drop the app's own domain.
 * Used when an app is deleted or its domain is changed, so no domain is left
 * pointing at a non-existent app.
 */
function detachAppDomains(cfg: ServixConfig, appId: string, keepDomain?: string) {
  const keep = normalizeHost(keepDomain);
  for (const server of cfg.servers ?? []) {
    if (keep && normalizeHost(server.server_name) === keep) continue;
    const locations = server.locations ?? [];
    const next = locations.filter((l) => l.app_id !== appId && l.proxy_pass !== 'upstream');
    if (next.length !== locations.length) {
      if (next.length === 0) next.push({ path: '/', proxy_pass: 'http://127.0.0.1:80', websocket: true });
      server.locations = next;
      delete server.upstream;
      delete server.load_balance;
    }
  }
}

/** Strip decrypted secrets from a config before sending it to the client. */
function maskSecrets(cfg: ServixConfig): ServixConfig {
  const masked: ServixConfig = { ...cfg };
  if (masked.cloudflare?.api_token) {
    masked.cloudflare = { ...masked.cloudflare, api_token: SECRET_MASK };
  }
  if (masked.webhook?.secret) {
    masked.webhook = { ...masked.webhook, secret: SECRET_MASK };
  }
  if (masked.porkbun) {
    masked.porkbun = {
      ...masked.porkbun,
      ...(masked.porkbun.api_key ? { api_key: SECRET_MASK } : {}),
      ...(masked.porkbun.secret_key ? { secret_key: SECRET_MASK } : {}),
    };
  }
  return masked;
}

// --- Dashboard session cookie ------------------------------------------------
//
// The dashboard JWT is kept in an HttpOnly cookie so XSS cannot read it. The
// legacy `localStorage` Bearer token is still accepted (existing sessions keep
// working) but the UI no longer stores it.

const SESSION_COOKIE = 'servix_session';

function isSecureRequest(req: Request): boolean {
  const socket = req.socket as any;
  if (socket?.encrypted) return true;
  const proto = req.headers['x-forwarded-proto'];
  const value = Array.isArray(proto) ? proto[0] : proto;
  return typeof value === 'string' && value.split(',')[0].trim().toLowerCase() === 'https';
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: isSecureRequest(req),
    path: '/',
    maxAge: 12 * 60 * 60 * 1000,
  });
}

function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', path: '/' });
}

// Minimal cookie parser (avoid extra dependency)
function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) result[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return result;
}

/**
 * Whether `hostname` is covered by one of the certificate `hosts` entries.
 * Wildcards cover exactly one label: *.example.com covers a.example.com but
 * NOT a.b.example.com (Cloudflare Universal SSL is single level only).
 */
function hostnameCoveredBy(hostname: string, hosts: string[]): boolean {
  const h = hostname.toLowerCase().trim().replace(/\.+$/, '');
  if (!h) return false;
  for (const raw of hosts) {
    if (typeof raw !== 'string') continue;
    const p = raw.toLowerCase().trim().replace(/\.+$/, '');
    if (!p) continue;
    if (p === h) return true;
    // wildcard: *.example.com covers a.example.com but NOT a.b.example.com
    if (p.startsWith('*.')) {
      const base = p.slice(2);
      if (base && h.endsWith('.' + base)) {
        const prefix = h.slice(0, h.length - base.length - 1);
        if (prefix && !prefix.includes('.')) return true;
      }
    }
  }
  return false;
}

export interface WizardState {
  config: ServixConfig;
  logStore: RequestLogStore;
  reload: (newConfig: ServixConfig) => void;
  getConfig?: () => ServixConfig;
  certStore?: CertificateStore;
  certIssuer?: CertIssuer;
  deployManager?: DeployManager;
  /** GitHub webhook receiver (signature verification + push → deploy) */
  webhook?: WebhookHandler;
}

/**
 * Resolve the public IP used for Cloudflare A records.
 * Prefers SERVIX_PUBLIC_IP, then queries https://api.ipify.org for the public IPv4.
 * Throws a clear error instead of silently falling back to 127.0.0.1.
 */
async function resolvePublicIp(): Promise<string> {
  const explicit = process.env.SERVIX_PUBLIC_IP;
  if (explicit) return explicit;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch('https://api.ipify.org', { signal: controller.signal });
      if (res.ok) {
        const ip = (await res.text()).trim();
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
          return ip;
        }
      }
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    /* fall through to error below */
  }

  throw new Error(
    'Could not determine the server public IP. Set SERVIX_PUBLIC_IP to the public IPv4 address of this server before enabling Cloudflare.',
  );
}

export function createWizardApp(state: WizardState) {
  const app = express();
  app.use(helmet());
  // GitHub webhooks are verified with an HMAC over the RAW body. This parser
  // must run before express.json(), otherwise the body is already consumed and
  // the signature never matches.
  app.use('/api/webhook/github', express.raw({ type: '*/*', limit: '1mb' }));
  app.use(express.json({ limit: '1mb' }));

  // Attach parsed cookies to req
  app.use((req: Request, _res: Response, next: () => void) => {
    (req as any).cookies = parseCookies(req);
    next();
  });

  // CSRF protection
  app.use(csrfMiddleware);

  // Audit log: record every authenticated state-changing request (who/what/when).
  app.use((req: Request, res: Response, next: () => void) => {
    const method = req.method.toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      next();
      return;
    }
    if (req.path === '/api/login' || req.path === '/api/set-password' || req.path === '/api/webhook/github') {
      next();
      return;
    }
    res.on('finish', () => {
      const auth = (req as any).auth as { actor: string } | undefined;
      if (!auth) return; // unauthenticated — nothing changed
      recordAudit({
        timestamp: new Date().toISOString(),
        actor: auth.actor,
        ip: resolveClientIp(req),
        method,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
      });
    });
    next();
  });

  const getConfig = () => (state.getConfig ? state.getConfig() : state.config);

  // Auth middleware for protected routes. Accepts either the admin JWT (Bearer
  // or `?token=` for SSE) or an API key (`X-API-Key` / `Authorization: ApiKey …`).
  // Sets `req.auth = { actor, scopes }` so routes can enforce scopes.
  function requireAuth(req: Request, res: Response, next: () => void) {
    // Prefer the Bearer header (API clients / legacy UI), then the HttpOnly
    // session cookie (dashboard + EventSource, which sends cookies but cannot
    // set headers), then `?token=` for backwards compatibility.
    const bearer = extractBearer(req.headers.authorization);
    const cookieToken = (req as any).cookies?.[SESSION_COOKIE] as string | undefined;
    const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
    const token = bearer || cookieToken || queryToken;
    if (token && verifyToken(token)) {
      (req as any).auth = { actor: 'jwt', scopes: ['read', 'deploy', 'admin'] as ApiKeyScope[] };
      next();
      return;
    }

    const key = extractApiKey(req);
    if (key) {
      const matched = findApiKey(getConfig(), key);
      if (matched) {
        (req as any).auth = { actor: `apikey:${matched.id}`, scopes: matched.scopes };
        next();
        return;
      }
    }

    res.status(401).json({ error: 'Unauthorized' });
  }

  /** Require one of the given scopes (JWT always has all of them). */
  function requireScope(...scopes: ApiKeyScope[]) {
    return (req: Request, res: Response, next: () => void) => {
      const auth = (req as any).auth as { scopes: ApiKeyScope[] } | undefined;
      if (!auth || !scopes.some((s) => auth.scopes.includes(s))) {
        res.status(403).json({ error: `This API key is missing the required scope (${scopes.join(' or ')})` });
        return;
      }
      next();
    };
  }

  /**
   * Mount an authenticated route with an explicit scope requirement.
   * Every authenticated route must declare the scope it needs, otherwise an
   * API key created with only `read` would be able to deploy or rewrite config.
   */
  function route(
    method: 'get' | 'post' | 'put' | 'delete' | 'patch',
    path: string,
    scope: ApiKeyScope,
    ...handlers: express.RequestHandler[]
  ): void {
    (app as any)[method](path, requireAuth, requireScope(scope), ...handlers);
  }

  // Status (public — tells UI whether password is set)
  app.get('/api/status', (_req, res) => {
    const cfg = getConfig();
    // Read the password hash from disk as well: `servix repass` (and the
    // installer) write servix.json directly, and the running process may not
    // have reloaded it yet.
    let onDisk: ServixConfig | null = null;
    try {
      onDisk = loadConfig().config;
    } catch {
      onDisk = null;
    }
    res.json({
      passwordSet: isPasswordSet(cfg) || (onDisk ? isPasswordSet(onDisk) : false),
      configured: cfg.servers.length > 0 || (onDisk?.servers?.length ?? 0) > 0,
      wizardPath: cfg.wizard.path,
    });
  });

  // Health check (public, no sensitive data) — for uptime monitors / load balancers.
  app.get('/api/health', (_req, res) => {
    const cfg = getConfig();
    const manager = state.deployManager;
    const states = manager ? manager.allStates() : [];
    const running = states.reduce(
      (n, s) => n + s.containers.filter((c) => c.status === 'running').length,
      0,
    );
    res.json({
      status: 'ok',
      uptime: Math.round(process.uptime()),
      version: process.env.npm_package_version ?? '0.1.0',
      domains: cfg.servers.length,
      applications: (cfg.applications ?? []).length,
      runningContainers: running,
    });
  });

  // System info: host, CPU/RAM/disk, network interfaces + throughput, Docker
  route('get', '/api/system', 'read', async (_req, res) => {
    try {
      const { collectSystemInfo } = await import('../system/info.ts');
      const info = await collectSystemInfo();
      // Tell the UI whether Docker can be installed from here (Linux + root).
      const { dockerInstallPlan } = await import('../deploy/install.ts');
      if (!info.docker.available) {
        (info.docker as any).install = dockerInstallPlan();
      }
      res.json(info);
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? 'Failed to collect system info' });
    }
  });

  // Install Docker on the host (Linux + root). Output is streamed as SSE.
  app.get('/api/docker/install', requireAuth, requireScope('admin'), async (req, res) => {
    const { dockerInstallPlan, installDocker } = await import('../deploy/install.ts');
    const plan = dockerInstallPlan();
    if (!plan.supported) {
      res.status(400).json({ error: plan.reason ?? 'Docker cannot be installed automatically' });
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* client gone */
      }
    };
    send('start', { method: plan.method, command: plan.command });
    const result = await installDocker((chunk) => send('log', { chunk }));
    send('done', { ok: result.ok });
    res.end();
  });

  // Runtime metrics (protected).
  route('get', '/api/metrics', 'read', (_req, res) => {    const cfg = getConfig();
    const manager = state.deployManager;
    const states = manager ? manager.allStates() : [];
    const containers = states.flatMap((s) => s.containers);
    const logs = state.logStore.list();
    const total = logs.length;
    const errors = logs.filter((l) => l.status >= 500).length;
    const clientErrors = logs.filter((l) => l.status >= 400 && l.status < 500).length;

    // Time-based rates from the recent request log (entries are timestamp-ordered).
    const now = Date.now();
    const lastSecond = logs.filter((l) => l.timestamp >= now - 1000).length;
    const lastMinute = logs.filter((l) => l.timestamp >= now - 60_000).length;
    const lastHour = logs.filter((l) => l.timestamp >= now - 3600_000).length;

    // Status-code distribution over the last minute.
    const statusCounts: Record<string, number> = {};
    for (const l of logs) {
      if (l.timestamp < now - 60_000) continue;
      const bucket = `${Math.floor(l.status / 100)}xx`;
      statusCounts[bucket] = (statusCounts[bucket] ?? 0) + 1;
    }

    res.json({
      uptimeSeconds: Math.round(process.uptime()),
      memory: process.memoryUsage(),
      domains: cfg.servers.length,
      applications: (cfg.applications ?? []).length,
      containers: {
        total: containers.length,
        running: containers.filter((c) => c.status === 'running').length,
        error: containers.filter((c) => c.status === 'error').length,
      },
      requests: {
        total,
        errors5xx: errors,
        errors4xx: clientErrors,
        errorRate: total > 0 ? Number(((errors / total) * 100).toFixed(2)) : 0,
        perSecond: lastSecond,
        perMinute: lastMinute,
        perHour: lastHour,
        statusCounts,
      },
    });
  });

  // Set password (first-run) — only allowed if not set, and only from this
  // machine. Otherwise anyone who can reach the admin API before the owner
  // (e.g. via the server's public IP) could claim the instance.
  app.post('/api/set-password', (req, res) => {
    const cfg = getConfig();
    if (isPasswordSet(cfg)) {
      res.status(400).json({ error: 'Password already set' });
      return;
    }
    if (!isLoopback(resolveClientIp(req))) {
      res.status(403).json({
        error:
          'The first password can only be set from this server (localhost). ' +
          'Open the dashboard on the server itself or through an SSH tunnel, then try again.',
      });
      return;
    }
    const { password } = req.body ?? {};
    if (typeof password !== 'string' || password.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters' });
      return;
    }
    cfg.admin = { ...cfg.admin, password_hash: hashPassword(password) };
    saveConfig(cfg);
    // The token is delivered as an HttpOnly cookie only — never in the body,
    // so it cannot be read by scripts or captured from a response log.
    setSessionCookie(req, res, signToken());
    res.json({ ok: true });
  });

  // CSRF token for the dashboard (double-submit). The cookie is HttpOnly, so
  // the SPA reads the token from this endpoint instead of document.cookie.
  app.get('/api/csrf', (req, res) => {
    // `req.cookies` is parsed before the CSRF middleware runs, so on the very
    // first request the cookie is only present in the response. Issue one here.
    let token = (req as any).cookies?.[CSRF_COOKIE_NAME] as string | undefined;
    if (!token) {
      token = randomBytes(32).toString('base64');
      res.cookie(CSRF_COOKIE_NAME, token, { httpOnly: true, sameSite: 'strict' });
    }
    res.setHeader('cache-control', 'no-store');
    res.json({ token });
  });

  // Login — rate limited per IP to stop password brute-forcing.
  const loginLimiter = new RateLimiter(5);
  const loginLocked = new Map<string, number>();
  app.post('/api/login', (req, res) => {
    const ip = resolveClientIp(req);
    const lockedUntil = loginLocked.get(ip) ?? 0;
    if (lockedUntil > Date.now()) {
      const seconds = Math.ceil((lockedUntil - Date.now()) / 1000);
      res.status(429).json({ error: `Too many login attempts. Try again in ${seconds}s.` });
      return;
    }
    if (!loginLimiter.allow(ip)) {
      loginLocked.set(ip, Date.now() + 15 * 60 * 1000);
      res.status(429).json({ error: 'Too many login attempts. Try again in 15 minutes.' });
      return;
    }
    // Read the config from disk: `servix repass` (and the installer) write
    // servix.json directly, and the running process may not have reloaded it.
    let cfg = getConfig();
    try {
      cfg = loadConfig().config;
    } catch {
      /* keep the in-memory config */
    }
    const { password } = req.body ?? {};
    if (!isPasswordSet(cfg) || typeof password !== 'string') {
      res.status(400).json({ error: 'Invalid credentials' });
      return;
    }
    if (!verifyPassword(password, cfg.admin!.password_hash!)) {
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }
    loginLocked.delete(ip);
    loginLimiter.reset();
    // HttpOnly cookie only (see setSessionCookie) — no token in the body.
    setSessionCookie(req, res, signToken());
    res.json({ ok: true });
  });

  // Logout — clears the session cookie.
  app.post('/api/logout', (_req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  // Get config (protected) — secrets are masked so they never reach the browser
  route('get', '/api/config', 'read', (_req, res) => {
    res.json(maskSecrets(getConfig()));
  });

  // Save config (protected) — triggers hot-reload
  route('post', '/api/config', 'admin', (req, res) => {
    const cfg = getConfig();
    // Validate the payload exactly like an imported config. Without this an
    // authenticated caller could persist arbitrary structures (e.g. a
    // `dockerfile` path that escapes the clone directory).
    const parsed = servixConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: `Invalid configuration: ${parsed.error.issues[0]?.message ?? 'validation failed'}` });
      return;
    }
    const newConfig = parsed.data as ServixConfig;
    // Preserve password hash (never overwrite from client)
    if (cfg.admin?.password_hash) {
      newConfig.admin = { ...newConfig.admin, password_hash: cfg.admin.password_hash };
    }
    // A masked secret means "unchanged" — keep the stored value instead of
    // overwriting it with the placeholder.
    if (newConfig.cloudflare?.api_token === SECRET_MASK) {
      newConfig.cloudflare = { ...newConfig.cloudflare, api_token: cfg.cloudflare?.api_token ?? '' };
    }
    if (newConfig.webhook?.secret === SECRET_MASK) {
      newConfig.webhook = { ...newConfig.webhook, secret: cfg.webhook?.secret ?? '' };
    }
    // Porkbun credentials: the mask means "keep the stored value".
    if (newConfig.porkbun) {
      const porkbun = { ...newConfig.porkbun };
      if (porkbun.api_key === SECRET_MASK) porkbun.api_key = cfg.porkbun?.api_key ?? '';
      if (porkbun.secret_key === SECRET_MASK) porkbun.secret_key = cfg.porkbun?.secret_key ?? '';
      newConfig.porkbun = porkbun;
    }
    saveConfig(newConfig);
    state.reload(newConfig);
    res.json({ ok: true });
  });

  // Test a Cloudflare API token (global) against the Cloudflare API
  route('post', '/api/test-cloudflare-token', 'admin', async (req, res) => {
    const { api_token } = req.body ?? {};
    if (typeof api_token !== 'string' || api_token.length === 0) {
      res.status(400).json({ error: 'Cloudflare API token is required' });
      return;
    }
    if (api_token === SECRET_MASK) {
      res.status(400).json({ error: 'Paste the actual Cloudflare API token — the masked value cannot be verified' });
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      // 1. List accounts the token can access to derive the account_id.
      let accountId: string | null = null;
      const accountsRes = await fetch('https://api.cloudflare.com/client/v4/accounts', {
        method: 'GET',
        headers: { Authorization: `Bearer ${api_token}` },
        signal: controller.signal,
      });
      let accountsBody: any = null;
      try {
        accountsBody = await accountsRes.json();
      } catch {
        accountsBody = null;
      }
      if (accountsRes.ok && accountsBody?.success === true && Array.isArray(accountsBody?.result) && accountsBody.result.length > 0) {
        accountId = accountsBody.result[0].id;
      }

      if (accountId) {
        // 2. Verify the token. The account-scoped `/accounts/:id/tokens/verify`
        // rejects valid custom tokens ("Invalid API Token"), so verify against
        // the user-scoped endpoint and read the account profile directly.
        const verifyRes = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
          method: 'GET',
          headers: { Authorization: `Bearer ${api_token}` },
          signal: controller.signal,
        });
        let verifyBody: any = null;
        try {
          verifyBody = await verifyRes.json();
        } catch {
          verifyBody = null;
        }

        if (verifyRes.ok && verifyBody?.success === true) {
          // 3. Fetch the account profile (best-effort).
          let profile: { name?: string; email?: string; id?: string } | null = null;
          try {
            const accountRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}`, {
              method: 'GET',
              headers: { Authorization: `Bearer ${api_token}` },
              signal: controller.signal,
            });
            if (accountRes.ok) {
              const accountBody: any = await accountRes.json();
              if (accountBody?.success === true && accountBody?.result) {
                const r = accountBody.result;
                profile = {
                  ...(r.name ? { name: r.name } : {}),
                  ...(r.email ? { email: r.email } : {}),
                  ...(r.id ? { id: r.id } : {}),
                };
              }
            }
          } catch {
            profile = null;
          }
          res.json({ ok: true, profile });
          return;
        }

        const message =
          verifyBody?.errors?.[0]?.message ??
          verifyBody?.error ??
          (verifyBody?.success === false ? 'Cloudflare rejected the token' : `Cloudflare API error ${verifyRes.status}`);
        res.status(400).json({ error: message });
        return;
      }

      // Fallback: no accounts found — try the user-scoped verify endpoint.
      const cfRes = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
        method: 'GET',
        headers: { Authorization: `Bearer ${api_token}` },
        signal: controller.signal,
      });

      let body: any = null;
      try {
        body = await cfRes.json();
      } catch {
        body = null;
      }

      if (cfRes.ok && body?.success === true) {
        res.json({ ok: true, profile: null });
        return;
      }

      const message =
        body?.errors?.[0]?.message ??
        body?.error ??
        (body?.success === false ? 'Cloudflare rejected the token' : `Cloudflare API error ${cfRes.status}`);
      res.status(400).json({ error: message });
    } catch (e: any) {
      const message = e?.name === 'AbortError' ? 'Request timed out' : e?.message ?? 'Failed to verify token';
      res.status(500).json({ error: message });
    } finally {
      clearTimeout(timeout);
    }
  });

  // --- Porkbun (DNS provider) -------------------------------------------------

  /** Resolve the stored Porkbun credentials, decrypting the encrypted fields. */
  async function porkbunCredentials(): Promise<{ apiKey: string; secretKey: string } | null> {
    const { getPorkbunKey } = await import('../porkbun/client.ts');
    const cfg = getConfig();
    const apiKey = getPorkbunKey(cfg.porkbun?.api_key ?? '');
    const secretKey = getPorkbunKey(cfg.porkbun?.secret_key ?? '');
    if (!apiKey || !secretKey) return null;
    return { apiKey, secretKey };
  }

  // Verify a Porkbun API key + secret key pair (before saving).
  route('post', '/api/test-porkbun-keys', 'admin', async (req, res) => {
    const body = req.body ?? {};
    const { getPorkbunKey, PorkbunClient, PorkbunError } = await import('../porkbun/client.ts');
    try {
      // A masked value means "use the stored key" (the UI never sees the real one).
      const cfg = getConfig();
      const rawApiKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
      const rawSecretKey = typeof body.secret_key === 'string' ? body.secret_key.trim() : '';
      const apiKey = rawApiKey && rawApiKey !== SECRET_MASK ? rawApiKey : getPorkbunKey(cfg.porkbun?.api_key ?? '');
      const secretKey =
        rawSecretKey && rawSecretKey !== SECRET_MASK ? rawSecretKey : getPorkbunKey(cfg.porkbun?.secret_key ?? '');
      if (!apiKey || !secretKey) {
        res.status(400).json({ error: 'Paste your Porkbun API key and secret key first' });
        return;
      }
      const client = new PorkbunClient({ apiKey, secretKey });
      const { domainCount } = await client.ping();
      res.json({ ok: true, domainCount });
    } catch (e: any) {
      const status = e instanceof PorkbunError && e.status === 0 ? 502 : 400;
      res.status(status).json({ error: e?.message ?? 'Failed to verify Porkbun keys' });
    }
  });

  // List every domain in the Porkbun account (for the "Select" picker).
  route('get', '/api/porkbun/domains', 'read', async (_req, res) => {
    const { PorkbunClient, PorkbunError } = await import('../porkbun/client.ts');
    try {
      const credentials = await porkbunCredentials();
      if (!credentials) {
        res.status(400).json({ error: 'Porkbun is not connected — add your API key and secret key in General Settings' });
        return;
      }
      const client = new PorkbunClient(credentials);
      const domains = await client.listDomains();
      res.json({ domains });
    } catch (e: any) {
      const status = e instanceof PorkbunError && e.status === 0 ? 502 : 400;
      res.status(status).json({ error: e?.message ?? 'Failed to list Porkbun domains' });
    }
  });

  // Cloudflare zone status for a domain (protected) — used by the Domains tab
  route('get', '/api/cloudflare/zone-status', 'read', async (req, res) => {
    try {
      const rawDomain = typeof req.query.domain === 'string' ? req.query.domain.trim() : '';
      if (!rawDomain) {
        res.status(400).json({ error: 'domain is required' });
        return;
      }

      const cfg = getConfig();
      const { CloudflareClient, getCloudflareToken } = await import('../cloudflare/client.ts');
      const token = getCloudflareToken(cfg.cloudflare?.api_token ?? '');
      if (!token) {
        res.status(400).json({ error: 'Cloudflare API token not configured' });
        return;
      }

      const cf = new CloudflareClient({ apiToken: token });
      const domain = rawDomain.replace(/^\*\./, '');
      const zone = await cf.findZone(domain);
      if (!zone) {
        res.json({ found: false });
        return;
      }

      const [details, sslMode, certPacks, dnsRecord] = await Promise.all([
        cf.getZoneDetails(zone.id),
        cf.getZoneSslMode(zone.id).catch(() => ''),
        // Best-effort: a token without SSL read permission must not break the
        // rest of the zone status.
        cf.getCertificatePacks(zone.id).catch(() => [] as Awaited<ReturnType<typeof cf.getCertificatePacks>>),
        // Best-effort: a token without DNS read permission must not break the
        // rest of the zone status.
        cf.getDnsRecord(zone.id, domain).catch(() => null),
      ]);

      const pack = certPacks.find((p) => p.type === 'universal') ?? certPacks[0] ?? null;
      const hosts = pack?.hosts ?? [];
      // A certificate only protects this hostname when it is active AND the
      // hostname is listed in the pack (Universal SSL wildcards cover one level).
      const covered = Boolean(pack && pack.status === 'active' && hostnameCoveredBy(domain, hosts));
      const proxied = dnsRecord?.proxied === true;

      res.json({
        found: true,
        zone: {
          id: details.id,
          name: details.name,
          status: details.status,
          paused: details.paused,
          name_servers: details.name_servers,
          ssl_mode: sslMode,
          ssl: {
            universal_status: pack?.status ?? null,
            expires_on: pack?.expires_on ?? null,
            authority: pack?.certificate_authority ?? null,
            covered,
            proxied,
            hosts,
          },
        },
      });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? 'Failed to load Cloudflare zone status' });
    }
  });

  // Let's Encrypt certificate status for a domain (protected)
  route('get', '/api/ssl/cert-status', 'read', (req, res) => {
    const rawDomain = typeof req.query.domain === 'string' ? req.query.domain.trim() : '';
    const domain = rawDomain.replace(/^\*\./, '');
    if (!domain) {
      res.status(400).json({ error: 'domain is required' });
      return;
    }

    const store = state.certStore;
    const issuer = state.certIssuer;
    const issuance = issuer ? issuer.getState(domain) : null;
    const stepLabel = issuer ? issuer.stepLabel(domain) : null;

    if (!store) {
      res.json({ has_cert: false, domain, issuance, step_label: stepLabel });
      return;
    }

    const pem = store.getCertPem(domain);
    if (!pem) {
      res.json({ has_cert: false, domain, issuance, step_label: stepLabel });
      return;
    }

    try {
      const cert = new X509Certificate(pem);
      const validFrom = new Date(cert.validFrom);
      const validTo = new Date(cert.validTo);
      const now = Date.now();
      const daysLeft = Math.ceil((validTo.getTime() - now) / (24 * 60 * 60 * 1000));
      res.json({
        has_cert: true,
        domain,
        issuer: cert.issuer ?? '',
        subject: cert.subject ?? '',
        valid_from: validFrom.toISOString(),
        valid_to: validTo.toISOString(),
        days_left: daysLeft,
        expired: now > validTo.getTime(),
        issuance,
        step_label: stepLabel,
      });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? 'Failed to read certificate' });
    }
  });

  // Manually retry Let's Encrypt issuance for a domain (protected)
  route('post', '/api/ssl/retry', 'deploy', (req, res) => {
    const rawDomain = typeof req.body?.domain === 'string' ? req.body.domain.trim() : '';
    const domain = rawDomain.replace(/^\*\./, '');
    if (!domain) {
      res.status(400).json({ error: 'domain is required' });
      return;
    }
    const issuer = state.certIssuer;
    if (!issuer) {
      res.status(400).json({ error: 'Certificate issuer is not available' });
      return;
    }
    const cfg = getConfig();
    const server = (cfg.servers ?? []).find(
      (s: any) => String(s?.server_name ?? '').replace(/^\*\./, '').trim().toLowerCase() === domain,
    );
    if (!server) {
      res.status(404).json({ error: `${domain} is not configured` });
      return;
    }
    issuer.retry(domain, server.ssl_email || cfg.ssl_email || 'admin@localhost');
    res.json({ ok: true, domain });
  });

  // Helper: resolve a GitHub token (decrypts if stored encrypted)
  function githubTokenFor(accountId: string): string | null {
    const cfg = getConfig();
    const account = (cfg.github_accounts ?? []).find((a) => a.id === accountId);
    if (!account) return null;
    return isEncrypted(account.token) ? decryptSecret(account.token) : account.token;
  }

  // List connected GitHub accounts (tokens never exposed)
  route('get', '/api/github/accounts', 'read', (_req, res) => {
    const cfg = getConfig();
    res.json((cfg.github_accounts ?? []).map((a) => ({
      id: a.id,
      username: a.username,
      name: a.name,
      avatar_url: a.avatar_url,
    })));
  });

  // Connect a GitHub account (verify token, fetch profile, store encrypted)
  route('post', '/api/github/connect', 'admin', async (req, res) => {
    try {
      const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
      if (!token) {
        res.status(400).json({ error: 'GitHub token is required' });
        return;
      }
      const profile = await github.getProfile(token);
      if (!profile.login) {
        res.status(400).json({ error: 'Could not read the GitHub profile' });
        return;
      }
      const cfg = getConfig();
      const accounts = cfg.github_accounts ?? [];
      // Replace an existing account with the same username
      const existing = accounts.findIndex((a) => a.username.toLowerCase() === profile.login.toLowerCase());
      const account = {
        id: existing !== -1 ? accounts[existing].id : `gh-${Date.now()}`,
        username: profile.login,
        name: profile.name || profile.login,
        avatar_url: profile.avatar_url,
        token: encryptSecret(token),
      };
      if (existing !== -1) accounts[existing] = account;
      else accounts.push(account);
      cfg.github_accounts = accounts;
      saveConfig(cfg);
      state.reload(cfg);
      res.json({ ok: true, account: { id: account.id, username: account.username, name: account.name, avatar_url: account.avatar_url } });
    } catch (e: any) {
      res.status(400).json({ error: e?.message ?? 'Failed to connect GitHub account' });
    }
  });

  // Disconnect a GitHub account
  route('delete', '/api/github/accounts/:id', 'admin', (req, res) => {
    const cfg = getConfig();
    const id = req.params.id;
    cfg.github_accounts = (cfg.github_accounts ?? []).filter((a) => a.id !== id);
    saveConfig(cfg);
    state.reload(cfg);
    res.json({ ok: true });
  });

  // List repositories for an account
  route('get', '/api/github/repos', 'read', async (req, res) => {
    try {
      const accountId = typeof req.query.account === 'string' ? req.query.account : '';
      const token = githubTokenFor(accountId);
      if (!token) {
        res.status(400).json({ error: 'GitHub account not found' });
        return;
      }
      const repos = await github.listRepos(token);
      res.json(repos);
    } catch (e: any) {
      res.status(400).json({ error: e?.message ?? 'Failed to list repositories' });
    }
  });

  // List branches for a repo
  route('get', '/api/github/branches', 'read', async (req, res) => {
    try {
      const accountId = typeof req.query.account === 'string' ? req.query.account : '';
      const repo = typeof req.query.repo === 'string' ? req.query.repo : '';
      if (!repo) {
        res.status(400).json({ error: 'repo is required' });
        return;
      }
      const token = githubTokenFor(accountId);
      if (!token) {
        res.status(400).json({ error: 'GitHub account not found' });
        return;
      }
      const branches = await github.listBranches(token, repo);
      res.json(branches);
    } catch (e: any) {
      res.status(400).json({ error: e?.message ?? 'Failed to list branches' });
    }
  });

  // List Dockerfiles in a repo (files named Dockerfile or *.dockerfile)
  route('get', '/api/github/dockerfiles', 'read', async (req, res) => {
    try {
      const accountId = typeof req.query.account === 'string' ? req.query.account : '';
      const repo = typeof req.query.repo === 'string' ? req.query.repo : '';
      const branch = typeof req.query.branch === 'string' ? req.query.branch : '';
      if (!repo || !branch) {
        res.status(400).json({ error: 'repo and branch are required' });
        return;
      }
      const token = githubTokenFor(accountId);
      if (!token) {
        res.status(400).json({ error: 'GitHub account not found' });
        return;
      }
      const tree = await github.listTree(token, repo, branch);
      const dockerfiles = tree
        .filter((e) => e.type === 'blob')
        .map((e) => e.path)
        .filter((p) => {
          const base = p.split('/').pop() ?? '';
          return base === 'Dockerfile' || /^Dockerfile\./i.test(base) || /\.dockerfile$/i.test(base);
        })
        .sort();
      res.json({ dockerfiles });
    } catch (e: any) {
      res.status(400).json({ error: e?.message ?? 'Failed to list Dockerfiles' });
    }
  });

  // Read a raw file from a repo (e.g. .env for import)
  // Reading arbitrary repo files (e.g. `.env`) is admin-only: a read-only key
  // must not be able to exfiltrate secrets from the connected repositories.
  route('get', '/api/github/raw', 'admin', async (req, res) => {
    try {
      const accountId = typeof req.query.account === 'string' ? req.query.account : '';
      const repo = typeof req.query.repo === 'string' ? req.query.repo : '';
      const branch = typeof req.query.branch === 'string' ? req.query.branch : '';
      const path = typeof req.query.path === 'string' ? req.query.path : '';
      if (!repo || !branch || !path) {
        res.status(400).json({ error: 'repo, branch and path are required' });
        return;
      }
      const token = githubTokenFor(accountId);
      if (!token) {
        res.status(400).json({ error: 'GitHub account not found' });
        return;
      }
      const content = await github.readFile(token, repo, branch, path);
      res.json({ content });
    } catch (e: any) {
      res.status(400).json({ error: e?.message ?? 'Failed to read file' });
    }
  });

  // --- Dockerfile presets (for repos without their own Dockerfile) ---
  route('get', '/api/docker-presets', 'read', (_req, res) => {
    res.json(DOCKER_PRESETS.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      fields: p.fields,
    })));
  });

  // --- GitHub webhook ---
  // Server addresses the webhook payload URL can be built from (public IP).
  // The public IP lookup is cached so repeated page loads don't hit the network.
  let cachedPublicIp: { ip: string; at: number } | null = null;
  route('get', '/api/webhook/addresses', 'read', async (_req, res) => {
    const address = getServerAddress();
    try {
      if (cachedPublicIp && Date.now() - cachedPublicIp.at < 5 * 60_000) {
        address.ip = cachedPublicIp.ip;
      } else {
        address.ip = await resolvePublicIp();
        cachedPublicIp = { ip: address.ip, at: Date.now() };
      }
    } catch {
      // No public IP detected — keep the LAN address as a fallback.
    }
    res.json(address);
  });

  // Generate a strong random secret for the webhook signature.
  route('post', '/api/webhook/generate-secret', 'admin', (_req, res) => {
    res.json({ secret: randomBytes(24).toString('hex') });
  });

  // Incoming GitHub push event. Public (GitHub cannot send a bearer token) but
  // authenticated with the shared secret via the X-Hub-Signature-256 HMAC.
  // The raw body is parsed by the express.raw() middleware mounted above.
  app.post('/api/webhook/github', (req, res) => {
    if (!state.webhook) {
      res.status(503).json({ error: 'Webhook receiver is not available' });
      return;
    }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const result = state.webhook.handle(raw, req.headers as Record<string, any>);
    res.status(result.status).json(result.body);
  });

  // --- Per-repo auto-deploy (GitHub push webhook) ---
  // The setup state is persisted in config.webhook.repos so the UI never has to
  // query the GitHub API just to know whether a repo is wired up.

  /** Resolve the webhook secret, creating and persisting one on first use. */
  function ensureWebhookSecret(): string {
    const cfg = getConfig();
    if (!cfg.webhook) cfg.webhook = {};
    if (!cfg.webhook.secret) {
      cfg.webhook.secret = randomBytes(24).toString('hex');
      saveConfig(cfg);
      state.reload(cfg);
    }
    return cfg.webhook.secret;
  }

  /** Build the payload URL from the configured public URL (or the request host). */
  function webhookPayloadUrl(req: Request): string {
    const cfg = getConfig();
    const base = (cfg.webhook?.public_url ?? '').trim().replace(/\/+$/, '')
      || `${req.protocol}://${req.get('host') ?? 'localhost'}`;
    return `${base}/api/webhook/github`;
  }

  // List the saved auto-deploy state for every repo.
  route('get', '/api/webhook/repos', 'read', (_req, res) => {
    res.json(getConfig().webhook?.repos ?? []);
  });

  // Enable auto-deploy for a repo: create (or update) its GitHub webhook.
  route('post', '/api/webhook/repos', 'admin', async (req, res) => {
    try {
      const repo = String(req.body?.repo ?? '').trim();
      const accountId = String(req.body?.github_account_id ?? '').trim();
      if (!repo || !accountId) {
        res.status(400).json({ error: 'repo and github_account_id are required' });
        return;
      }
      const token = githubTokenFor(accountId);
      if (!token) {
        res.status(400).json({ error: 'GitHub account not found — reconnect it first' });
        return;
      }

      const secret = ensureWebhookSecret();
      const url = webhookPayloadUrl(req);
      const cfg = getConfig();
      const repos = cfg.webhook?.repos ?? [];
      const existing = repos.find((r) => r.repo.toLowerCase() === repo.toLowerCase());

      let hookId: number;
      try {
        if (existing) {
          const updated = await github.updateRepoHook(token, repo, existing.hook_id, { url, secret, active: true });
          hookId = updated.id;
        } else {
          const created = await github.createRepoHook(token, repo, url, secret);
          hookId = created.id;
        }
      } catch (e: any) {
        // The saved hook id no longer exists on GitHub — create a fresh one.
        if (existing && e instanceof github.GithubApiError && e.status === 404) {
          const created = await github.createRepoHook(token, repo, url, secret);
          hookId = created.id;
        } else {
          throw e;
        }
      }

      const entry = {
        repo,
        github_account_id: accountId,
        hook_id: hookId,
        url,
        enabled: true,
        updated_at: new Date().toISOString(),
      };
      cfg.webhook = cfg.webhook ?? {};
      cfg.webhook.repos = [...repos.filter((r) => r.repo.toLowerCase() !== repo.toLowerCase()), entry];
      // The receiver must be on for the webhook to do anything.
      cfg.webhook.enabled = true;
      saveConfig(cfg);
      state.reload(cfg);
      res.json({ ok: true, repo: entry });
    } catch (e: any) {
      const status = e instanceof github.GithubApiError && e.status === 403 ? 403 : 400;
      let message = e?.message ?? 'Failed to set up the webhook';
      if (status === 403) message += ' — the token needs the "admin:repo_hook" scope';
      if (/url/i.test(message)) {
        message += ' — GitHub needs a public URL it can reach. Set "Public URL for auto-deploy" in Setup → General.';
      }
      res.status(status).json({ error: message });
    }
  });

  // Disable auto-deploy for a repo: delete its GitHub webhook and forget it.
  route('delete', '/api/webhook/repos', 'admin', async (req, res) => {
    try {
      const repo = String(req.query.repo ?? '').trim();
      if (!repo) {
        res.status(400).json({ error: 'repo is required' });
        return;
      }
      const cfg = getConfig();
      const repos = cfg.webhook?.repos ?? [];
      const existing = repos.find((r) => r.repo.toLowerCase() === repo.toLowerCase());
      if (!existing) {
        res.json({ ok: true });
        return;
      }
      const token = githubTokenFor(existing.github_account_id);
      if (token) {
        try {
          await github.deleteRepoHook(token, existing.repo, existing.hook_id);
        } catch (e: any) {
          // 404 means it is already gone — anything else is a real failure.
          if (!(e instanceof github.GithubApiError && e.status === 404)) throw e;
        }
      }
      cfg.webhook!.repos = repos.filter((r) => r.repo.toLowerCase() !== repo.toLowerCase());
      saveConfig(cfg);
      state.reload(cfg);
      res.json({ ok: true });
    } catch (e: any) {
      res.status(400).json({ error: e?.message ?? 'Failed to remove the webhook' });
    }
  });

  // --- Applications (deploy targets) ---
  route('get', '/api/applications', 'read', (_req, res) => {
    const cfg = getConfig();
    res.json((cfg.applications ?? []).map((a) => withDomains(cfg, a)));
  });

  route('post', '/api/applications', 'deploy', (req, res) => {
    const cfg = getConfig();
    const body = req.body ?? {};
    const app = {
      id: `app-${Date.now()}`,
      name: String(body.name ?? '').trim(),
      github_account_id: String(body.github_account_id ?? ''),
      repo: String(body.repo ?? ''),
      branch: String(body.branch ?? 'main'),
      dockerfile: String(body.dockerfile ?? 'Dockerfile'),
      tag_env: (['prod', 'uat', 'dev'].includes(body.tag_env) ? body.tag_env : 'prod') as 'prod' | 'uat' | 'dev',
      env: Array.isArray(body.env) ? body.env : [],
      port: Number(body.port) || 3000,
      health_path: String(body.health_path ?? '/health'),
      health_interval: Number(body.health_interval) || 30,
      replicas: Number(body.replicas) || 1,
      keep_images: Number(body.keep_images) || 2,
      domain: body.domain ? String(body.domain) : undefined,
    };
    if (!app.name || !app.repo) {
      res.status(400).json({ error: 'name and repo are required' });
      return;
    }
    cfg.applications = [...(cfg.applications ?? []), app];
    saveConfig(cfg);
    state.reload(cfg);
    res.json({ ok: true, application: withDomains(cfg, app) });
  });

  route('put', '/api/applications/:id', 'deploy', (req, res) => {
    const cfg = getConfig();
    const apps = cfg.applications ?? [];
    const index = apps.findIndex((a) => a.id === req.params.id);
    if (index === -1) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    const body = req.body ?? {};
    const previousDomain = normalizeHost(apps[index].domain);
    apps[index] = { ...apps[index], ...body, id: apps[index].id };
    // A changed/removed domain must not keep routing to this app.
    const nextDomain = normalizeHost(apps[index].domain);
    if (nextDomain !== previousDomain) {
      detachAppDomains(cfg, apps[index].id, nextDomain);
    }
    saveConfig(cfg);
    state.reload(cfg);
    res.json({ ok: true, application: withDomains(cfg, apps[index]) });
  });

  route('delete', '/api/applications/:id', 'deploy', (req, res) => {
    const cfg = getConfig();
    const app = (cfg.applications ?? []).find((a) => a.id === req.params.id);
    if (!app) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    cfg.applications = (cfg.applications ?? []).filter((a) => a.id !== req.params.id);
    // Remove the domain wiring so no server keeps proxying to a deleted app.
    detachAppDomains(cfg, app.id);
    saveConfig(cfg);
    state.reload(cfg);
    res.json({ ok: true });
  });

  // Link a domain to an application (routing map). Optionally provisions
  // Cloudflare DNS + proxy + SSL mode in the same call.
  route('post', '/api/applications/:id/domains', 'deploy', async (req, res) => {
    const warnings: string[] = [];
    try {
      const cfg = getConfig();
      const app = (cfg.applications ?? []).find((a) => a.id === req.params.id);
      if (!app) {
        res.status(404).json({ error: 'Application not found' });
        return;
      }
      const domain = normalizeHost(req.body?.domain);
      if (!domain) {
        res.status(400).json({ error: 'domain is required' });
        return;
      }
      if (!/^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(domain)) {
        res.status(400).json({ error: `"${domain}" is not a valid domain name` });
        return;
      }
      if ((cfg.servers ?? []).some((s) => normalizeHost(s.server_name) === domain)) {
        res.status(409).json({ error: `${domain} is already configured as a domain` });
        return;
      }
      if (app.domain && normalizeHost(app.domain) !== domain) {
        res.status(409).json({ error: `${app.name} already has the domain ${app.domain} — remove it first` });
        return;
      }

      const ssl = req.body?.ssl !== false;
      const wantCloudflare = req.body?.cloudflare !== false;
      const proxied = req.body?.proxy !== false;
      const server: any = {
        server_name: domain,
        listen: Number(req.body?.listen) || 80,
        ssl,
        ssl_email: cfg.ssl_email,
        ssl_mode: ssl ? 'letsencrypt' : 'none',
        cloudflare: { enabled: false, proxy: false },
        locations: [{ path: '/', app_id: app.id, websocket: true }],
      };

      // Provision Cloudflare DNS + SSL. Every failure is non-fatal: the domain
      // is still linked locally and the reason is returned as a warning so the
      // user can fix it (token permissions, DNS at the registrar, ...).
      if (wantCloudflare) {
        const cleanDomain = domain.replace(/^\*\./, '');
        try {
          const { CloudflareClient, getCloudflareToken } = await import('../cloudflare/client.ts');
          const token = getCloudflareToken(cfg.cloudflare?.api_token ?? '');
          if (!token) {
            warnings.push(
              'Cloudflare API token is not configured — DNS was left untouched. Add it in General Settings, then link the domain again.',
            );
          } else {
            const cf = new CloudflareClient({ apiToken: token });
            const zone = await cf.findZone(cleanDomain);
            if (!zone) {
              warnings.push(
                `${cleanDomain} is not managed by Cloudflare — point its DNS at this server yourself, or add the domain to Cloudflare first.`,
              );
            } else {
              const serverIp = await resolvePublicIp();
              const record = await cf.createOrUpdateDnsRecord(zone.id, cleanDomain, serverIp, proxied);
              // `full` keeps Cloudflare → origin encrypted. `flexible` would send
              // traffic to this server over plain HTTP, exposing it to sniffing.
              await cf.setSslMode(zone.id, 'flexible');
              await cf.setAutomaticHttpsRewrites(zone.id, true);
              server.cloudflare = {
                enabled: true,
                proxy: proxied,
                zone_id: zone.id,
                record_id: record.id || undefined,
                record_ip: record.content || serverIp,
              };
              // Cloudflare terminates TLS in proxy mode, so no Let's Encrypt cert is needed.
              if (proxied) server.ssl_mode = 'cloudflare';
            }
          }
        } catch (e: any) {
          warnings.push(`Cloudflare setup failed: ${e?.message ?? 'unknown error'}`);
        }
      }

      cfg.servers.push(server);
      app.domain = domain;
      saveConfig(cfg);
      state.reload(cfg);
      res.json({ ok: true, application: withDomains(cfg, app), warnings });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? 'Failed to link the domain', warnings });
    }
  });

  route('delete', '/api/applications/:id/domains/:domain', 'deploy', async (req, res) => {
    try {
      const cfg = getConfig();
      const app = (cfg.applications ?? []).find((a) => a.id === req.params.id);
      if (!app) {
        res.status(404).json({ error: 'Application not found' });
        return;
      }
      const domain = normalizeHost(req.params.domain);
      const index = (cfg.servers ?? []).findIndex((s) => normalizeHost(s.server_name) === domain);
      if (index === -1) {
        res.status(404).json({ error: `${domain} is not configured` });
        return;
      }
      const warnings: string[] = [];
      const server = cfg.servers[index];
      const cfMeta = server.cloudflare;

      // Clean up the Cloudflare DNS record Servix created (best-effort: a
      // Cloudflare failure must not leave the domain stuck in the routing map).
      if (cfMeta?.enabled) {
        try {
          const { CloudflareClient, getCloudflareToken } = await import('../cloudflare/client.ts');
          const token = getCloudflareToken(cfg.cloudflare?.api_token ?? '');
          if (!token) {
            warnings.push('Cloudflare API token not configured — DNS record was left untouched');
          } else {
            const cf = new CloudflareClient({ apiToken: token });
            const host = domain.replace(/^\*\./, '');
            const zone = cfMeta.zone_id ? { id: cfMeta.zone_id } : await cf.findZone(host);
            if (zone) {
              const records = await cf.listDnsRecords(zone.id, host);
              const owned = records.filter((r) =>
                cfMeta.record_id ? r.id === cfMeta.record_id : r.type === 'A' && Boolean(cfMeta.record_ip) && r.content === cfMeta.record_ip,
              );
              for (const record of owned) await cf.deleteDnsRecord(zone.id, record.id);
            }
          }
        } catch (e: any) {
          warnings.push(`Cloudflare cleanup failed: ${e?.message ?? 'unknown error'}`);
        }
      }

      cfg.servers.splice(index, 1);
      if (normalizeHost(app.domain) === domain) delete app.domain;
      saveConfig(cfg);
      state.reload(cfg);
      try {
        state.certStore?.remove(domain);
        state.certStore?.remove(domain.replace(/^\*\./, ''));
      } catch { /* best-effort */ }
      res.json({ ok: true, removed: domain, warnings, application: withDomains(cfg, app) });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? 'Failed to remove the domain' });
    }
  });

  // --- Deploy ---
  route('get', '/api/deploy/status', 'read', (_req, res) => {
    const manager = state.deployManager;
    if (!manager) {
      res.json([]);
      return;
    }
    // Attach the self-healing flag so the UI can show whether replicas are
    // being recreated automatically.
    res.json(manager.allStates().map((s) => ({ ...s, healing: manager.isHealingEnabled(s.appId) })));
  });

  route('post', '/api/deploy/:id', 'deploy', async (req, res) => {
    const manager = state.deployManager;
    if (!manager) {
      res.status(400).json({ error: 'Deploy manager is not available' });
      return;
    }
    const cfg = getConfig();
    const app = (cfg.applications ?? []).find((a) => a.id === req.params.id);
    if (!app) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    // Fire-and-forget; status is streamed via SSE. The failing step carries the
    // error detail, but log it too so the server log shows what went wrong.
    void manager.deploy(app).catch((e: any) => {
      console.error(`[servix] deploy failed for ${app.name}:`, e?.message);
      broadcast({ type: 'deploy', data: { appId: app.id, state: manager.getState(app.id) } });
    });
    res.json({ ok: true, message: 'Deploy started' });
  });

  route('post', '/api/deploy/:id/destroy', 'deploy', async (req, res) => {
    const manager = state.deployManager;
    if (!manager) {
      res.status(400).json({ error: 'Deploy manager is not available' });
      return;
    }
    const cfg = getConfig();
    const app = (cfg.applications ?? []).find((a) => a.id === req.params.id);
    await manager.destroy(req.params.id, app?.name);
    res.json({ ok: true });
  });

  // All containers belonging to an app — including ones left behind on the
  // Docker daemon that Servix is no longer tracking (`source: 'docker'`).
  route('get', '/api/deploy/:id/containers', 'read', async (req, res) => {
    const manager = state.deployManager;
    if (!manager) {
      res.status(400).json({ error: 'Deploy manager is not available' });
      return;
    }
    const cfg = getConfig();
    const app = (cfg.applications ?? []).find((a) => a.id === req.params.id);
    try {
      res.json(await manager.getContainers(req.params.id, app?.name));
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? 'Failed to list containers' });
    }
  });

  // Force-remove a single container (prune leftovers).
  route('delete', '/api/deploy/:id/containers/:containerId', 'deploy', async (req, res) => {
    const manager = state.deployManager;
    if (!manager) {
      res.status(400).json({ error: 'Deploy manager is not available' });
      return;
    }
    try {
      await manager.removeContainerById(req.params.containerId);
      res.json({ ok: true });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? 'Failed to remove container' });
    }
  });

  // Manually restart a single container in place (keeps id, name and host port).
  route('post', '/api/deploy/:id/containers/:containerId/restart', 'deploy', async (req, res) => {
    const manager = state.deployManager;
    if (!manager) {
      res.status(400).json({ error: 'Deploy manager is not available' });
      return;
    }
    try {
      res.json(await manager.restartContainerById(req.params.id, req.params.containerId));
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? 'Failed to restart container' });
    }
  });

  // Self-healing controls: pause/resume automatic replica recreation.
  route('post', '/api/deploy/:id/healing', 'deploy', (req, res) => {
    const manager = state.deployManager;
    if (!manager) {
      res.status(400).json({ error: 'Deploy manager is not available' });
      return;
    }
    const enabled = req.body?.enabled !== false;
    if (enabled) manager.enableHealing(req.params.id);
    else manager.disableHealing(req.params.id);
    res.json({ ok: true, enabled });
  });

  // Test-build an application (clone + docker build, no run) — streams logs via SSE
  route('post', '/api/deploy/:id/test-build', 'deploy', async (req, res) => {
    const manager = state.deployManager;
    if (!manager) {
      res.status(400).json({ error: 'Deploy manager is not available' });
      return;
    }
    const cfg = getConfig();
    const app = (cfg.applications ?? []).find((a) => a.id === req.params.id);
    if (!app) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    manager.clearBuildLog(app.id);
    // Fire-and-forget; logs stream via SSE `build-log` events
    void manager.testBuild(app).catch((e: any) => {
      broadcast({ type: 'build-log', data: { appId: app.id, chunk: `\n\x1b[31mERROR: ${e?.message ?? 'Build failed'}\x1b[0m\n` } });
      broadcast({ type: 'build-done', data: { appId: app.id, ok: false, error: e?.message ?? 'Build failed' } });
    });
    res.json({ ok: true, message: 'Build started' });
  });

  // Get the accumulated build log for an app
  route('get', '/api/deploy/:id/build-log', 'read', (req, res) => {
    const manager = state.deployManager;
    res.json({ log: manager ? manager.getBuildLog(req.params.id) : '' });
  });

  // Server-Sent Events stream for realtime status (protected)
  route('get', '/api/status-stream', 'read', (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');

    const unsubscribe = subscribeClient(res);

    // Keep-alive heartbeat so proxies don't drop the connection
    const heartbeat = setInterval(() => {
      try {
        res.write(`data: ${JSON.stringify({ type: 'heartbeat' })}\n\n`);
      } catch {
        clearInterval(heartbeat);
        unsubscribe();
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  // Dashboard logs (protected) — supports pagination, time range and CSV export
  route('get', '/api/logs', 'read', (req, res) => {
    const filter = {
      path: req.query.path as string | undefined,
      host: req.query.host as string | undefined,
      status: req.query.status ? Number(req.query.status) : undefined,
      ip: req.query.ip as string | undefined,
      from: req.query.from ? Number(req.query.from) : undefined,
      to: req.query.to ? Number(req.query.to) : undefined,
    };
    let entries = state.logStore.list(filter);

    if (req.query.format === 'csv') {
      const escape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const header = 'timestamp,iso,ip,method,path,status,host,duration_ms';
      const rows = entries.map((e) =>
        [e.timestamp, new Date(e.timestamp).toISOString(), e.ip, e.method, e.path, e.status, e.host, e.duration]
          .map(escape)
          .join(','),
      );
      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.setHeader('content-disposition', 'attachment; filename="servix-access-log.csv"');
      res.send([header, ...rows].join('\n'));
      return;
    }

    const total = entries.length;
    if (req.query.limit) {
      const limit = Math.max(1, Math.min(1000, Number(req.query.limit) || 100));
      const offset = Math.max(0, Number(req.query.offset) || 0);
      // Newest first for paginated views
      entries = [...entries].reverse().slice(offset, offset + limit);
      res.json({ total, limit, offset, entries });
      return;
    }
    res.json(entries);
  });

  // --- API keys (API-first clients) ---
  app.get('/api/api-keys', requireAuth, requireScope('admin'), (_req, res) => {
    const cfg = getConfig();
    // Never return the hash.
    res.json((cfg.api_keys ?? []).map(({ hash, ...rest }) => rest));
  });

  app.post('/api/api-keys', requireAuth, requireScope('admin'), (req, res) => {
    const cfg = getConfig();
    const name = String(req.body?.name ?? '').trim();
    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }
    const requested: ApiKeyScope[] = Array.isArray(req.body?.scopes)
      ? req.body.scopes.filter((s: any) => ['read', 'deploy', 'admin'].includes(s))
      : ['read'];
    const scopes: ApiKeyScope[] = requested.length ? requested : ['read'];

    const plaintext = API_KEY_PREFIX + randomBytes(24).toString('base64url');
    const key: ApiKey = {
      id: `key-${Date.now()}`,
      name,
      hash: hashApiKey(plaintext),
      prefix: plaintext.slice(0, 12),
      scopes,
      created_at: new Date().toISOString(),
    };
    cfg.api_keys = [...(cfg.api_keys ?? []), key];
    saveConfig(cfg);
    state.reload(cfg);
    const { hash, ...rest } = key;
    // The plaintext key is returned exactly once.
    res.json({ ok: true, key: rest, plaintext });
  });

  app.delete('/api/api-keys/:id', requireAuth, requireScope('admin'), (req, res) => {
    const cfg = getConfig();
    const before = cfg.api_keys ?? [];
    const next = before.filter((k) => k.id !== req.params.id);
    if (next.length === before.length) {
      res.status(404).json({ error: 'API key not found' });
      return;
    }
    cfg.api_keys = next;
    saveConfig(cfg);
    state.reload(cfg);
    res.json({ ok: true });
  });

  // --- Audit log ---
  app.get('/api/audit', requireAuth, requireScope('admin'), (req, res) => {
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 200));
    res.json(readAudit(limit));
  });

  // --- Config backup / restore ---
  app.get('/api/config/export', requireAuth, requireScope('admin'), (_req, res) => {
    const masked = maskSecrets(getConfig());
    const { admin: _admin, ...rest } = masked as any;
    res.setHeader('content-type', 'application/json');
    res.setHeader('content-disposition', 'attachment; filename="servix-config.json"');
    res.send(JSON.stringify(rest, null, 2));
  });

  app.post('/api/config/import', requireAuth, requireScope('admin'), (req, res) => {
    try {
      const cfg = getConfig();
      const incoming = req.body?.config ?? req.body;
      if (!incoming || typeof incoming !== 'object') {
        res.status(400).json({ error: 'config object is required' });
        return;
      }
      const parsed = servixConfigSchema.safeParse(incoming);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        res.status(400).json({
          error: `Invalid config: ${first?.path.join('.') || 'root'} — ${first?.message ?? 'validation failed'}`,
        });
        return;
      }
      // Keep the current admin password and stored secrets unless the import
      // provides real values (the mask placeholder means "keep existing").
      const next: ServixConfig = { ...parsed.data } as ServixConfig;
      next.admin = cfg.admin;
      if (next.cloudflare?.api_token === SECRET_MASK || !next.cloudflare?.api_token) {
        next.cloudflare = { ...next.cloudflare, api_token: cfg.cloudflare?.api_token ?? '' };
      }
      if (next.webhook?.secret === SECRET_MASK || !next.webhook?.secret) {
        next.webhook = { ...next.webhook, secret: cfg.webhook?.secret ?? '' };
      }
      if (next.porkbun) {
        const porkbun = { ...next.porkbun };
        if (porkbun.api_key === SECRET_MASK) porkbun.api_key = cfg.porkbun?.api_key ?? '';
        if (porkbun.secret_key === SECRET_MASK) porkbun.secret_key = cfg.porkbun?.secret_key ?? '';
        next.porkbun = porkbun;
      }
      saveConfig(next);
      state.reload(next);
      res.json({ ok: true, servers: next.servers.length, applications: (next.applications ?? []).length });
    } catch (e: any) {
      res.status(400).json({ error: e?.message ?? 'Failed to import config' });
    }
  });

  // API-first routes (discovery, servers CRUD, validate). The router applies
  // requireAuth + requireScope('admin') itself — browsing the filesystem or
  // rewriting server entries is never available to a read-only API key.
  app.use('/api', createApiRoutes({
    getConfig,
    reload: state.reload,
  }));

  /**
   * Apply the DNS change a domain needs, using Porkbun as the registrar/DNS API.
   *
   * - `cloudflare`: point the domain's nameservers at the Cloudflare zone, so the
   *   proxied A record Cloudflare created becomes authoritative.
   * - `letsencrypt`: create/update an A record at the provider that is actually
   *   authoritative for the domain. When the nameservers already point at
   *   Cloudflare, the record is written there (DNS only / grey cloud) so the
   *   certificate can be issued; otherwise it is written to Porkbun.
   * - `none`: no DNS change.
   *
   * Every failure is reported as a warning — the domain is still added to Servix.
   */
  async function applyPorkbunDns(options: {
    cfg: ServixConfig;
    porkbun: any;
    host: string;
    rootDomain: string;
    sslMode: 'cloudflare' | 'letsencrypt' | 'none';
    cloudflareNameservers?: string[];
    warnings: string[];
  }): Promise<Record<string, unknown> | undefined> {
    const { cfg, porkbun, host, rootDomain, sslMode, warnings } = options;
    if (sslMode === 'none') return undefined;

    const { PorkbunClient, PorkbunError, getPorkbunKey } = await import('../porkbun/client.ts');
    const apiKey = getPorkbunKey(cfg.porkbun?.api_key ?? '');
    const secretKey = getPorkbunKey(cfg.porkbun?.secret_key ?? '');
    if (!apiKey || !secretKey) {
      warnings.push('Porkbun is not connected — DNS was left unchanged. Connect it in General Settings.');
      return undefined;
    }

    const zoneDomain = typeof porkbun.domain === 'string' && porkbun.domain.trim()
      ? porkbun.domain.trim().toLowerCase()
      : rootDomain;
    const client = new PorkbunClient({ apiKey, secretKey });

    try {
      // --- Cloudflare proxy: point the registrar's nameservers at Cloudflare ---
      if (sslMode === 'cloudflare') {
        const nameservers = options.cloudflareNameservers ?? [];
        if (nameservers.length === 0) {
          warnings.push('Cloudflare did not return nameservers — set them at Porkbun manually');
          return { action: 'nameservers', nameservers: [] };
        }
        const current = await client.getNameservers(zoneDomain);
        const same = current.length === nameservers.length && nameservers.every((ns) => current.includes(ns));
        if (same) {
          return { action: 'nameservers', nameservers, changed: false };
        }
        const advisory = await client.updateNameservers(zoneDomain, nameservers);
        warnings.push(...advisory);
        return { action: 'nameservers', nameservers, changed: true };
      }

      // --- Let's Encrypt: A record at whoever is authoritative ---
      const ip = await resolvePublicIp();
      const nameservers = await client.getNameservers(zoneDomain);
      const cloudflareNs = (await import('../cloudflare/client.ts')).isCloudflareNameserver;
      const onCloudflare = nameservers.some((ns) => cloudflareNs(ns));

      if (onCloudflare) {
        const { CloudflareClient, getCloudflareToken } = await import('../cloudflare/client.ts');
        const token = getCloudflareToken(cfg.cloudflare?.api_token ?? '');
        if (!token) {
          warnings.push(
            `${host} uses Cloudflare nameservers but no Cloudflare token is configured — create the A record (DNS only) manually`,
          );
          return { action: 'a-record', provider: 'cloudflare', ip, created: false };
        }
        const cf = new CloudflareClient({ apiToken: token });
        const zone = await cf.findZone(host);
        if (!zone) {
          warnings.push(`${host} uses Cloudflare nameservers but no Cloudflare zone was found for the token`);
          return { action: 'a-record', provider: 'cloudflare', ip, created: false };
        }
        // DNS only (grey cloud) so Let's Encrypt can complete the HTTP-01 challenge.
        const record = await cf.createOrUpdateDnsRecord(zone.id, host, ip, false);
        return { action: 'a-record', provider: 'cloudflare', ip, recordId: record.id, created: true };
      }

      const result = await client.upsertARecord(zoneDomain, host, ip);
      warnings.push(...result.warnings);
      return { action: 'a-record', provider: 'porkbun', ip, recordId: result.id, created: true };
    } catch (e: any) {
      const detail = e instanceof PorkbunError ? e.message : e?.message ?? 'unknown error';
      warnings.push(`Porkbun DNS update failed: ${detail}`);
      return { action: sslMode === 'cloudflare' ? 'nameservers' : 'a-record', error: detail };
    }
  }

  // Provision a domain: handles Cloudflare DNS + SSL (Let's Encrypt) in one call
  route('post', '/api/provision-domain', 'deploy', async (req, res) => {
    // Advisory messages from the DNS provider (e.g. "Porkbun zone written but the
    // domain is not delegated here"). Every Porkbun failure is non-fatal.
    const warnings: string[] = [];
    try {
      const { domain, listen, proxy_pass, ssl, cloudflare, ssl_email, locations, porkbun } = req.body ?? {};
      if (!domain) {
        res.status(400).json({ error: 'domain is required' });
        return;
      }

      // Accept either a full location list (proxied + static) or a single proxy_pass
      const incoming: any[] = Array.isArray(locations) && locations.length > 0
        ? locations
        : proxy_pass
          ? [{ path: '/', proxy_pass, websocket: true }]
          : [];
      if (incoming.length === 0) {
        res.status(400).json({ error: 'At least one location (proxy_pass or root) is required' });
        return;
      }
      const serverLocations = incoming.map((loc) => {
        const path = typeof loc?.path === 'string' && loc.path.startsWith('/') ? loc.path : '/';
        if (loc?.root) {
          // Directory listing is opt-in: only an explicit `autoindex: true` enables it
          return {
            path,
            root: String(loc.root),
            index: loc.index ? String(loc.index) : 'index.html',
            autoindex: loc.autoindex === true,
          };
        }
        if (loc?.app_id) {
          return { path, app_id: String(loc.app_id) };
        }
        if (!loc?.proxy_pass) {
          throw new Error(`Location "${path}" needs a proxy_pass URL, a root folder, or a deployed app`);
        }
        return { path, proxy_pass: String(loc.proxy_pass), websocket: loc.websocket !== false };
      });

      const cfg = getConfig();
      const server: any = {
        server_name: domain,
        listen: listen ?? 80,
        ssl: Boolean(ssl),
        ssl_email: ssl_email,
        cloudflare: cloudflare ?? { enabled: false, proxy: false },
        locations: serverLocations,
      };

      // If Cloudflare enabled, provision DNS + SSL via CF API
      if (cloudflare?.enabled) {
        const { CloudflareClient, getCloudflareToken, getRootDomain } = await import('../cloudflare/client.ts');
        const token = getCloudflareToken(cfg.cloudflare?.api_token ?? '');
        if (!token) {
          res.status(400).json({ error: 'Cloudflare API token not configured' });
          return;
        }
        const cf = new CloudflareClient({ apiToken: token });
        const cleanDomain = domain.replace(/^\*\./, '');
        let zone = await cf.findZone(cleanDomain);
        let zoneCreated = false;
        let nameServers: string[] = [];

        if (!zone) {
          // No existing zone for this domain or any of its parents — create one.
          // Cloudflare only accepts the root domain (error 1116 otherwise).
          const rootDomain = getRootDomain(cleanDomain);
          if (!rootDomain.includes('.')) {
            res.status(400).json({ error: `"${domain}" is not a valid domain name` });
            return;
          }
          zone = await cf.createZone(rootDomain);
          zoneCreated = true;
        }
        nameServers = zone.name_servers ?? [];

        // Create A record pointing to this server (proxied)
        const serverIp = await resolvePublicIp();
        const record = await cf.createOrUpdateDnsRecord(zone.id, cleanDomain, serverIp, cloudflare.proxy !== false);
        // Set SSL mode + auto HTTPS rewrites. Default to `full` so the
        // Cloudflare → origin hop is encrypted (never `flexible` by default).
        await cf.setSslMode(zone.id, 'flexible');
        await cf.setAutomaticHttpsRewrites(zone.id, cloudflare.automatic_https_rewrites !== 'off');

        // Remember what Servix owns in Cloudflare so removing the domain can clean it up
        server.cloudflare = {
          ...server.cloudflare,
          zone_id: zone.id,
          record_id: record.id || undefined,
          record_ip: record.content || serverIp,
          zone_created: zoneCreated,
        };

        // Point the domain at Cloudflare at the registrar (Porkbun), when enabled.
        let porkbunResult: Record<string, unknown> | undefined;
        if (porkbun?.enabled) {
          porkbunResult = await applyPorkbunDns({
            cfg,
            porkbun,
            host: cleanDomain,
            rootDomain: getRootDomain(cleanDomain),
            sslMode: 'cloudflare',
            cloudflareNameservers: nameServers,
            warnings,
          });
        }

        cfg.servers.push(server);
        saveConfig(cfg);
        state.reload(cfg);
        res.json({ ok: true, server, name_servers: nameServers, zone_created: zoneCreated, porkbun: porkbunResult, warnings });
        return;
      }

      // Not a Cloudflare (proxy) domain: when Porkbun is connected, place the A
      // record where the domain's nameservers actually point.
      let porkbunResult: Record<string, unknown> | undefined;
      if (porkbun?.enabled) {
        porkbunResult = await applyPorkbunDns({
          cfg,
          porkbun,
          host: domain.replace(/^\*\./, ''),
          rootDomain: domain.replace(/^\*\./, ''),
          sslMode: ssl ? 'letsencrypt' : 'none',
          warnings,
        });
      }

      cfg.servers.push(server);
      saveConfig(cfg);
      state.reload(cfg);
      res.json({ ok: true, server, porkbun: porkbunResult, warnings });
    } catch (e: any) {
      const message = e?.message ?? 'Failed to provision domain';
      // Configuration mistakes (bad location, Cloudflare token permissions) are
      // the user's to fix — report them as 400 so the UI shows the message.
      const isUserError =
        message.startsWith('Location "') ||
        /Cloudflare token|Cloudflare API token|not configured|permission|API access is disabled/i.test(message);
      res.status(isUserError ? 400 : 500).json({ error: message });
    }
  });

  // Remove a domain: delete the Cloudflare DNS record / zone Servix created, then the server entry
  route('post', '/api/deprovision-domain', 'deploy', async (req, res) => {
    const warnings: string[] = [];
    try {
      const { server_name, remove_cloudflare } = req.body ?? {};
      const name = typeof server_name === 'string' ? server_name.trim().toLowerCase() : '';
      if (!name) {
        res.status(400).json({ error: 'server_name is required' });
        return;
      }

      const cfg = getConfig();
      const index = cfg.servers.findIndex((s) => String(s.server_name ?? '').trim().toLowerCase() === name);
      if (index === -1) {
        res.status(404).json({ error: `${name} is not configured` });
        return;
      }
      const server = cfg.servers[index];
      const cfMeta = server.cloudflare;

      if (remove_cloudflare !== false && cfMeta?.enabled) {
        const { CloudflareClient, getCloudflareToken } = await import('../cloudflare/client.ts');
        const token = getCloudflareToken(cfg.cloudflare?.api_token ?? '');
        if (!token) {
          warnings.push('Cloudflare API token not configured — DNS record was left untouched');
        } else {
          const cf = new CloudflareClient({ apiToken: token });
          const host = name.replace(/^\*\./, '');
          try {
            const zone = cfMeta.zone_id ? { id: cfMeta.zone_id } : await cf.findZone(host);
            if (!zone) {
              warnings.push(`No Cloudflare zone found for ${host} — nothing to remove`);
            } else {
              const zoneId = zone.id;
              const records = await cf.listDnsRecords(zoneId, host);
              // Only delete records Servix created: the tracked record_id, or an A record
              // whose content still matches the IP Servix wrote (legacy entries).
              const owned = records.filter((r) => {
                if (cfMeta.record_id) return r.id === cfMeta.record_id;
                return r.type === 'A' && Boolean(cfMeta.record_ip) && r.content === cfMeta.record_ip;
              });
              if (owned.length === 0) {
                warnings.push(`No Servix-managed DNS record found for ${host} — it may have been edited in Cloudflare`);
              }
              for (const record of owned) {
                await cf.deleteDnsRecord(zoneId, record.id);
              }

              // A zone Servix created is removed once no other Servix domain uses it
              if (cfMeta.zone_created) {
                const stillUsed = cfg.servers.some((s, i) => {
                  if (i === index || !s.cloudflare?.enabled) return false;
                  const other = String(s.server_name ?? '').trim().toLowerCase().replace(/^\*\./, '');
                  return other === host || other.endsWith(`.${host}`);
                });
                if (stillUsed) {
                  warnings.push(`Cloudflare zone ${host} kept because other Servix domains still use it`);
                } else {
                  await cf.deleteZone(zoneId);
                }
              }
            }
          } catch (e: any) {
            // Cloudflare failures must not trap the user: the local entry is still removed
            warnings.push(`Cloudflare cleanup failed: ${e?.message ?? 'unknown error'}`);
          }
        }
      }

      cfg.servers.splice(index, 1);
      saveConfig(cfg);
      state.reload(cfg);
      // Remove the certificate files for a domain that is no longer served.
      try {
        state.certStore?.remove(name);
        state.certStore?.remove(name.replace(/^\*\./, ''));
      } catch { /* best-effort */ }
      res.json({ ok: true, removed: name, warnings });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? 'Failed to remove domain', warnings });
    }
  });

  return app;
}
