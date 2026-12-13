import express, { type Request, type Response } from 'express';
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve, dirname, parse } from 'node:path';
import { platform, networkInterfaces } from 'node:os';
import net from 'node:net';
import type { ServixConfig } from '../config/types.ts';
import { saveConfig } from '../config/load.ts';
import { verifyToken, extractBearer } from '../wizard/auth.ts';
import { discoverServices } from '../discovery/scan.ts';
import { validateConfig } from '../reload/validate.ts';

export interface ApiState {
  getConfig: () => ServixConfig;
  reload: (config: ServixConfig) => void;
}

/**
 * List available drive letters on Windows (C:\, D:\, ...).
 */
function listWindowsDrives(): string[] {
  const drives: string[] = [];
  for (let i = 65; i <= 90; i++) {
    const letter = String.fromCharCode(i) + ':\\';
    try {
      if (existsSync(letter)) drives.push(letter);
    } catch {
      /* ignore inaccessible drives */
    }
  }
  return drives;
}

/**
 * API-first: full REST API to control Servix programmatically.
 * Auth uses the same admin password (Bearer token).
 */
export function createApiRoutes(state: ApiState) {
  const router = express.Router();

  /**
   * Admin-only guard. These routes browse the filesystem / scan the network /
   * rewrite server entries, so they require the dashboard session — either the
   * HttpOnly session cookie or a Bearer JWT. API keys (even with `deploy`) are
   * rejected here.
   */
  function requireAdmin(req: Request, res: Response, next: () => void) {
    // `req.cookies` is attached by the wizard app before this router runs.
    const cookieToken = (req as any).cookies?.servix_session as string | undefined;
    const token = extractBearer(req.headers.authorization) || cookieToken || '';
    if (!token || !verifyToken(token)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  }

  // Discover services (auto-discovery)
  router.get('/discovery', requireAdmin, (_req, res) => {
    res.json(discoverServices());
  });

  // List directories for the folder picker
  router.get('/browse', requireAdmin, (req, res) => {
    const os = platform();
    const requested = typeof req.query.path === 'string' ? req.query.path : '';
    let target: string;

    if (!requested) {
      // Default: start at cwd (or drive root on Windows)
      target = os === 'win32' ? parse(process.cwd()).root : '/';
    } else {
      target = resolve(requested);
    }

    try {
      if (!existsSync(target)) {
        res.status(404).json({ error: 'Path not found', path: target });
        return;
      }
      if (!statSync(target).isDirectory()) {
        res.status(400).json({ error: 'Not a directory', path: target });
        return;
      }

      const entries = readdirSync(target, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => ({ name: e.name, path: join(target, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));

      const parent = dirname(target);
      const isRoot = parent === target;

      res.json({
        path: target,
        parent: isRoot ? null : parent,
        drives: os === 'win32' ? listWindowsDrives() : null,
        entries,
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Scan open ports (for reverse proxy suggestions)
  router.get('/scan-ports', requireAdmin, async (_req, res) => {
    const own = Number(process.env.SERVIX_PORT ?? 80);
    // Common app/dev/web ports worth suggesting
    const candidates = [
      3000, 3001, 3005, 4000, 4200, 5000, 5001, 5050, 5173, 5174, 6000,
      7000, 7001, 7860, 8000, 8001, 8008, 8080, 8081, 8082, 8085, 8090,
      8443, 8888, 9000, 9090, 9229, 10000,
    ].filter((p) => p !== own);

    // Active probe: try to connect to each candidate
    const results = await Promise.all(
      candidates.map(
        (port) =>
          new Promise<{ port: number; host: string; url: string } | null>((resolve) => {
            const socket = new net.Socket();
            const done = (ok: boolean) => {
              socket.destroy();
              resolve(ok ? { port, host: '127.0.0.1', url: `http://127.0.0.1:${port}` } : null);
            };
            socket.setTimeout(250);
            socket.once('connect', () => done(true));
            socket.once('timeout', () => done(false));
            socket.once('error', () => done(false));
            socket.connect(port, '127.0.0.1');
          }),
      ),
    );

    res.json(results.filter(Boolean));
  });

  // Discover the local IPv4 subnets (e.g. 192.168.1.0/24)
  function localSubnets(): { base: string; prefix: number }[] {
    const subnets: { base: string; prefix: number }[] = [];
    for (const ifaces of Object.values(networkInterfaces())) {
      for (const iface of ifaces ?? []) {
        if (iface.family !== 'IPv4' || iface.internal) continue;
        const cidr = iface.cidr;
        if (!cidr) continue;
        const [addr, prefixStr] = cidr.split('/');
        const prefix = Number(prefixStr);
        if (!addr || !Number.isFinite(prefix)) continue;
        // Compute the network base address (host bits zeroed)
        const octets = addr.split('.').map(Number);
        if (octets.length !== 4 || octets.some((o) => !Number.isFinite(o))) continue;
        const mask = ~((1 << (32 - prefix)) - 1) >>> 0;
        const ipNum = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
        const baseNum = (ipNum & mask) >>> 0;
        const base = `${(baseNum >>> 24) & 255}.${(baseNum >>> 16) & 255}.${(baseNum >>> 8) & 255}.${baseNum & 255}`;
        if (!subnets.some((s) => s.base === base && s.prefix === prefix)) {
          subnets.push({ base, prefix });
        }
      }
    }
    return subnets;
  }

  // Enumerate host addresses in a CIDR subnet
  function enumerateHosts(base: string, prefix: number): string[] {
    const octets = base.split('.').map(Number);
    const baseNum = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
    const hostCount = 2 ** (32 - prefix);
    const hosts: string[] = [];
    // Skip network (.0) and broadcast (.255); cap at 254 hosts for /24 (or full range for larger)
    const start = baseNum + 1;
    const end = Math.min(baseNum + hostCount - 1, baseNum + 254);
    for (let n = start; n <= end; n++) {
      hosts.push(`${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`);
    }
    return hosts;
  }

  // Scan the local network for open ports on other hosts (LAN scan)
  router.get('/scan-lan', requireAdmin, async (_req, res) => {
    const own = Number(process.env.SERVIX_PORT ?? 80);
    const ports = [80, 443, 3000, 5000, 8000, 8080, 8081, 8443, 8888, 9000].filter((p) => p !== own);

    const subnets = localSubnets();
    if (subnets.length === 0) {
      res.json({ subnets: [], hosts: [] });
      return;
    }

    // Collect all hosts across subnets (dedupe)
    const hostSet = new Set<string>();
    for (const { base, prefix } of subnets) {
      for (const host of enumerateHosts(base, prefix)) hostSet.add(host);
    }

    const probe = (host: string, port: number): Promise<{ host: string; port: number; url: string } | null> =>
      new Promise((resolve) => {
        const socket = new net.Socket();
        const done = (ok: boolean) => {
          socket.destroy();
          resolve(ok ? { host, port, url: `http://${host}:${port}` } : null);
        };
        socket.setTimeout(200);
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
        socket.connect(port, host);
      });

    const results: { host: string; port: number; url: string }[] = [];
    // Scan with limited concurrency to avoid overwhelming the network
    const CONCURRENCY = 64;
    const queue = [...hostSet].flatMap((host) => ports.map((port) => ({ host, port })));
    let cursor = 0;
    const workers = Array.from({ length: CONCURRENCY }, async () => {
      while (cursor < queue.length) {
        const { host, port } = queue[cursor++];
        const found = await probe(host, port);
        if (found) results.push(found);
      }
    });
    await Promise.all(workers);

    res.json({
      subnets: subnets.map((s) => `${s.base}/${s.prefix}`),
      hosts: results,
    });
  });

  // List servers
  router.get('/servers', requireAdmin, (_req, res) => {
    res.json(state.getConfig().servers);
  });

  // Add a server
  router.post('/servers', requireAdmin, (req, res) => {
    const cfg = state.getConfig();
    cfg.servers.push(req.body);
    saveConfig(cfg);
    state.reload(cfg);
    res.json({ ok: true });
  });

  // Update a server
  router.put('/servers/:index', requireAdmin, (req, res) => {
    const cfg = state.getConfig();
    const index = Number(req.params.index);
    if (!cfg.servers[index]) {
      res.status(404).json({ error: 'Server not found' });
      return;
    }
    cfg.servers[index] = req.body;
    saveConfig(cfg);
    state.reload(cfg);
    res.json({ ok: true });
  });

  // Delete a server
  router.delete('/servers/:index', requireAdmin, (req, res) => {
    const cfg = state.getConfig();
    const index = Number(req.params.index);
    if (!cfg.servers[index]) {
      res.status(404).json({ error: 'Server not found' });
      return;
    }
    cfg.servers.splice(index, 1);
    saveConfig(cfg);
    state.reload(cfg);
    res.json({ ok: true });
  });

  // Validate config without applying
  router.post('/validate', requireAdmin, (req, res) => {
    try {
      validateConfig(req.body);
      res.json({ valid: true });
    } catch (e: any) {
      res.status(400).json({ valid: false, error: e.message });
    }
  });

  return router;
}
