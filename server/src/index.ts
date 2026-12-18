import { loadConfig, resolveConfigPath } from './config/load.ts';
import { createServixServer } from './core/server.ts';
import { createWizardApp, type WizardState } from './wizard/api.ts';
import { RequestLogStore } from './dashboard/store.ts';
import { Logger } from './logging/access.ts';
import { CertificateStore } from './ssl/store.ts';
import { AcmeManager, http01Challenges } from './ssl/acme.ts';
import { RenewScheduler } from './ssl/renew.ts';
import { CertIssuer } from './ssl/issuer.ts';
import { DeployManager } from './deploy/manager.ts';
import { diagnoseDocker } from './deploy/docker.ts';
import { createTlsServer } from './core/tls.ts';
import { serveUi } from './wizard/ui.ts';
import { broadcast, handleClusterMessage } from './wizard/events.ts';
import { decryptSecret, isEncrypted, initSecrets, loadRuntimeSecrets } from './security/secrets.ts';
import { isLoopback, normalizeIp, setTrustedProxies } from './security/trusted-proxy.ts';
import { invalidateServerIndex } from './core/matcher.ts';
import { WebhookHandler } from './webhook/handler.ts';
import type { ServixConfig } from './config/types.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { networkInterfaces, availableParallelism } from 'node:os';
import cluster from 'node:cluster';

const PORT = Number(process.env.SERVIX_PORT ?? 80);
const HTTPS_PORT = Number(process.env.SERVIX_HTTPS_PORT ?? 443);

/**
 * Number of worker processes to fork. `SERVIX_WORKERS=auto` (default) uses one
 * worker per CPU core; a positive integer fixes the count; 1 disables clustering
 * (single-process, the previous behavior).
 */
function workerCount(): number {
  const raw = process.env.SERVIX_WORKERS ?? 'auto';
  if (raw === 'auto') return Math.max(1, availableParallelism());
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

/** Strip the port from a Host header (`example.com:8080` → `example.com`). */
function hostnameOf(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    // IPv6 literal: [::1]:8080
    const end = trimmed.indexOf(']');
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  return trimmed.split(':')[0];
}

/**
 * Whether an /api/* request may reach the admin API.
 *
 * Allowed when the Host header is localhost/127.0.0.1, this machine's own IP, or
 * an explicitly configured `dashboard.api_hosts` entry. Everything else gets a
 * 404 so a customer domain pointing at this server cannot brute-force the admin
 * password.
 */
function isAdminHost(req: IncomingMessage, config: ServixConfig): boolean {
  const host = hostnameOf(req.headers.host ?? '');
  if (!host) return false;
  if (host === 'localhost' || isLoopback(host)) return true;

  const allowed = new Set((config.dashboard?.api_hosts ?? []).map((h) => hostnameOf(h)));
  if (allowed.has(host)) return true;

  // The machine's own addresses (e.g. http://192.168.1.10/api/... from the LAN).
  const localIps = new Set<string>();
  for (const ifaces of Object.values(networkInterfaces())) {
    for (const iface of ifaces ?? []) localIps.add(normalizeIp(iface.address));
  }
  return localIps.has(normalizeIp(host));
}

function main() {
  // Global handlers to prevent crashes on unexpected errors
  process.on('uncaughtException', (err) => {
    console.error('[servix] uncaughtException:', err.message);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[servix] unhandledRejection:', reason);
  });

  // In cluster mode, only the primary runs stateful singletons (deploy
  // supervisor, renew scheduler, cert issuer) and owns the single request-log
  // + SSE broadcast hub. Workers run the proxy hot path and forward log lines
  // and broadcasts to the primary over IPC.
  const isPrimary = !cluster.isWorker;

  const { config } = loadConfig();
  initSecrets(loadRuntimeSecrets());
  setTrustedProxies(config.trusted_proxies);

  // Runtime state (request log, deploy state, pid) lives next to the config so
  // it survives restarts and `servix update`.
  const resolveStateDir = () => join(dirname(resolveConfigPath()), '.servix-state');

  const logStore = new RequestLogStore(config.dashboard?.retention_hours ?? 24, resolveStateDir());
  const logger = new Logger('logs');
  const certStore = new CertificateStore('certs');
  const acme = new AcmeManager(certStore);

  let currentConfig: ServixConfig = config;

  // Cluster IPC: route log entries (worker -> primary), broadcast events
  // (primary <-> workers), HTTP-01 challenge tokens (primary -> workers), and
  // config reloads (worker -> primary -> all workers) so the dashboard, ACME
  // issuance, and routing stay consistent across processes.
  if (cluster.isWorker) {
    process.on('message', (msg: any) => {
      if (msg?.type === 'servix:broadcast') {
        handleClusterMessage(msg);
      } else if (msg?.type === 'servix:http01') {
        // A challenge token from the primary — serve it locally so Let's
        // Encrypt's request (which may hit any worker) finds it.
        if (msg.action === 'set') http01Challenges.set(msg.token, msg.value);
        else if (msg.action === 'delete') http01Challenges.delete(msg.token);
      } else if (msg?.type === 'servix:config') {
        // A config reload from the primary — apply it so every worker routes
        // with the same (new) config instead of a stale copy.
        currentConfig = msg.config;
        setTrustedProxies(currentConfig.trusted_proxies);
        invalidateServerIndex();
      }
    });
  } else {
    cluster.on('message', (worker, msg: any) => {
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'servix:log') {
        // A worker completed a request; aggregate into the single log store.
        logStore.add(msg.entry);
      } else if (msg.type === 'servix:broadcast') {
        // A worker broadcast an event; fan out to every worker (the origin
        // worker will emit it locally via handleClusterMessage).
        for (const id in cluster.workers) {
          cluster.workers[id]?.send({ type: 'servix:broadcast', event: msg.event });
        }
      } else if (msg.type === 'servix:http01') {
        // Fan the challenge token out to every worker so the HTTP-01 request
        // is served no matter which worker receives it.
        for (const id in cluster.workers) {
          cluster.workers[id]?.send({ type: 'servix:http01', action: msg.action, token: msg.token, value: msg.value });
        }
      } else if (msg.type === 'servix:config') {
        // A worker reloaded the config (e.g. via POST /api/config) — update the
        // primary's own copy (used by the renew scheduler) and fan the new
        // config out to every worker so they all drop their stale copy.
        currentConfig = msg.config;
        setTrustedProxies(currentConfig.trusted_proxies);
        invalidateServerIndex();
        for (const id in cluster.workers) {
          cluster.workers[id]?.send({ type: 'servix:config', config: msg.config });
        }
      }
    });
  }

  const renewScheduler = new RenewScheduler(certStore, acme, () => currentConfig);
  const certIssuer = new CertIssuer(certStore, acme);

  // Deploy manager: bridges GitHub tokens + domain proxy wiring
  const deployManager = new DeployManager({
    getToken: (accountId) => {
      const account = (currentConfig.github_accounts ?? []).find((a) => a.id === accountId);
      if (!account) return null;
      return isEncrypted(account.token) ? decryptSecret(account.token) : account.token;
    },
    getDomainServers: () => currentConfig.servers,
    getApplications: () => currentConfig.applications ?? [],
    getStateDir: () => resolveStateDir(),
    updateDomainUpstream: async (domain, upstreams) => {
      const server = currentConfig.servers.find(
        (s) => String(s.server_name ?? '').trim().toLowerCase() === domain.trim().toLowerCase(),
      );
      if (!server) return;
      server.upstream = upstreams;
      server.load_balance = 'round-robin';
      // Replace the proxy location's target with 'upstream' so the balancer is used
      const loc = (server.locations ?? []).find((l) => l.proxy_pass);
      if (loc) loc.proxy_pass = 'upstream';
      // NOTE: do NOT saveConfig() here. Container ports are ephemeral (random on
      // every deploy), so persisting them would write dead ports into servix.json
      // and leave a stale upstream after a restart. The in-memory config is
      // enough — the supervisor repopulates it on the next reconcile.
      broadcast({ type: 'reload' });
    },
  });

  const wizardState: WizardState = {
    config: currentConfig,
    getConfig: () => currentConfig,
    logStore,
    certStore,
    certIssuer,
    deployManager,
    webhook: new WebhookHandler({
      getConfig: () => currentConfig,
      getDeployManager: () => deployManager,
      onTriggered: (appId) => broadcast({ type: 'deploy', data: { appId, state: deployManager.getState(appId) } }),
    }),
    reload: (newConfig) => {
      currentConfig = newConfig;
      setTrustedProxies(newConfig.trusted_proxies);
      logStore.setRetention(newConfig.dashboard?.retention_hours ?? 24);
      // Domains are added/removed by mutating the servers array in place, so
      // drop the cached hostname index to avoid serving a stale domain list.
      invalidateServerIndex();
      console.log('[servix] config reloaded');
      // In cluster mode, propagate the new config to every worker so they all
      // route with it (otherwise only this worker sees the change and other
      // workers keep serving the stale config).
      if (cluster.isWorker) {
        process.send?.({ type: 'servix:config', config: newConfig });
      } else {
        for (const id in cluster.workers) {
          cluster.workers[id]?.send({ type: 'servix:config', config: newConfig });
        }
      }
      // Notify connected UI clients so they refresh their domain list + statuses
      broadcast({ type: 'reload' });
      // Kick off Let's Encrypt issuance for any domain that now needs a cert
      void certIssuer.ensureAllIssued(newConfig);
    },
  };

  const wizardApp = createWizardApp(wizardState);

  // Delegate: if path is wizard/api, route to wizard app; else serve UI.
  const wizardHandler = (req: IncomingMessage, res: ServerResponse): boolean => {
    const wizardPath = currentConfig.wizard.path;
    const url = req.url ?? '/';
    const pathOnly = url.split('?')[0];

    // API routes → Express app. Only requests that reach the admin API on a
    // trusted host are handled here; a customer domain pointing at this server
    // must have its own /api/* requests forwarded to its backend, so anything
    // that is not an admin request falls through to the normal proxy routing.
    if (url.startsWith('/api/')) {
      // The GitHub webhook is authenticated by its HMAC signature and must be
      // reachable on the public domain, so it bypasses the admin-host guard.
      const isWebhook = pathOnly === '/api/webhook/github';
      if (isWebhook || isAdminHost(req, currentConfig)) {
        wizardApp(req, res);
        return true;
      }
      // Not an admin host: fall through so the customer's /api/* request is
      // proxied to its upstream backend instead of being swallowed here.
      return false;
    }

    // Wizard path → serve UI (SPA). The dashboard is reachable on any host via
    // its base path (e.g. /c0nfig), so this takes priority over domain routing.
    const isWizardPath = pathOnly === wizardPath || pathOnly.startsWith(wizardPath + '/');
    if (isWizardPath) {
      return serveUi(req, res, wizardPath);
    }

    // UI assets (css/js/images) are only served from the Servix UI dist when the
    // request targets the dashboard itself (admin host). A customer domain proxied
    // by Servix must have its own /assets/* requests forwarded to its backend
    // instead of being swallowed by the Servix SPA, so anything that is not an
    // admin request falls through to the normal proxy routing.
    const isUiAsset = pathOnly.startsWith('/assets/') || /^\/[a-z0-9_-]+\.(png|ico|svg)$/i.test(pathOnly);
    if (isUiAsset && isAdminHost(req, currentConfig)) {
      return serveUi(req, res, wizardPath);
    }

    return false;
  };

  // Throttled realtime request feed for the dashboard: broadcast a `request`
  // event at most once per second so connected clients can update their stats
  // live without being flooded on every single request.
  let lastRequestBroadcast = 0;

  const proxyServer = createServixServer({
    config: currentConfig,
    getConfig: () => currentConfig,
    onRequest: (entry) => {
      logger.access(`${entry.method} ${entry.path} ${entry.status} ${entry.host} ${entry.ip} ${entry.duration}ms`);
      if (isPrimary) {
        logStore.add(entry);
        const now = Date.now();
        if (now - lastRequestBroadcast >= 1000) {
          lastRequestBroadcast = now;
          broadcast({ type: 'request' });
        }
      } else {
        // Workers forward entries to the primary, which owns the single
        // request-log store and flushes it to disk (avoids interleaved writes).
        process.send?.({ type: 'servix:log', entry });
      }
    },
    beforeHandler: wizardHandler,
    resolveAppTarget: (appId) => deployManager.resolveAppTarget(appId),
  });

  // In cluster mode the primary only manages workers and owns shared state;
  // workers are the ones that bind the listening socket.
  const shouldListen = !(cluster.isPrimary && workers > 1);

  if (shouldListen) {
    proxyServer.listen(PORT, () => {
      console.log(`[servix] proxy listening on :${PORT}`);
      console.log(`[servix] wizard at ${currentConfig.wizard.path}`);
    });
  }

  // HTTPS server (SNI + optional HTTP/2). Always listen so certificates issued
  // after startup (Let's Encrypt) are served immediately; the SNI callback
  // resolves certs dynamically from the store.
  const tlsServer = createTlsServer({
    getConfig: () => currentConfig,
    store: certStore,
    onRequest: (req, res) => {
      // Route HTTPS requests through the same proxy handler
      if (wizardHandler(req, res)) return;
      proxyServer.emit('request', req, res);
    },
  });

  if (shouldListen) {
    tlsServer.listen(HTTPS_PORT, () => {
      console.log(`[servix] https listening on :${HTTPS_PORT}`);
    });
  }

  // Start auto-renew scheduler (daily check) — primary only, so a cluster does
  // not run N competing schedulers.
  if (isPrimary) {
    renewScheduler.start();
    console.log('[servix] renew scheduler started');

    // Start the deploy self-healing supervisor: recreates containers that were
    // removed or died so the running replica count always matches the app config.
    deployManager.startSupervisor(Number(process.env.SERVIX_HEAL_INTERVAL_MS ?? 5000));
    console.log('[servix] deploy supervisor started');

    // Request any missing Let's Encrypt certs on startup.
    void certIssuer.ensureAllIssued(currentConfig);

    // Surface Docker environment problems at startup instead of at the first
    // deploy, where they show up as a confusing "docker build" failure.
    void diagnoseDocker().then((warnings) => {
      for (const w of warnings) console.warn(`[servix] docker: ${w}`);
      if (warnings.length === 0) console.log('[servix] docker environment OK');
    });
  }

  // Graceful shutdown: stop accepting requests, flush runtime state, then exit.
  // Containers are intentionally left running — the supervisor adopts them on
  // the next start.
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[servix] ${signal} received — shutting down`);
    try {
      deployManager.stopSupervisor();
      deployManager.persistNow();
      // Flush any buffered request-log lines so nothing is lost on shutdown.
      logStore.flushSync();
      // In cluster mode, terminate all workers (they exit and are not
      // restarted because we are already shutting down).
      if (cluster.isPrimary && workers > 1) {
        for (const id in cluster.workers) {
          cluster.workers[id]?.kill();
        }
      }
    } catch (e: any) {
      console.error('[servix] shutdown cleanup failed:', e?.message);
    }
    const forceExit = setTimeout(() => process.exit(0), 10_000);
    forceExit.unref?.();
    if (!shouldListen) {
      // Primary in cluster mode does not listen; nothing to close.
      process.exit(0);
      return;
    }
    let pending = 2;
    const done = () => {
      if (--pending <= 0) process.exit(0);
    };
    proxyServer.close(done);
    tlsServer.close(done);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// --- cluster orchestration ---------------------------------------------------
// Fork N worker processes (one per CPU core by default) so Servix uses all
// cores and handles far more concurrent requests, like nginx's worker model.
// Workers share the listening socket via Node's cluster module; the primary
// owns the stateful singletons and aggregates the request log + SSE broadcast.
const workers = workerCount();
let primaryShuttingDown = false;

if (workers > 1 && cluster.isPrimary) {
  console.log(`[servix] primary ${process.pid} — forking ${workers} workers`);
  for (let i = 0; i < workers; i++) cluster.fork();

  cluster.on('exit', (worker, code, signal) => {
    if (primaryShuttingDown) return;
    const why = signal ? `signal ${signal}` : `code ${code}`;
    console.warn(`[servix] worker ${worker.process.pid} died (${why}) — restarting`);
    cluster.fork();
  });

  process.on('SIGTERM', () => { primaryShuttingDown = true; });
  process.on('SIGINT', () => { primaryShuttingDown = true; });

  // The primary also runs main() to own the shared state (log store, deploy
  // supervisor, SSE fan-out); it does not bind the listening socket.
  main();
} else if (cluster.isPrimary) {
  // Single-process mode (SERVIX_WORKERS=1): no forking.
  main();
} else {
  // Worker process.
  main();
}
