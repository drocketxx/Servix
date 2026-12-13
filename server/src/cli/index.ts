#!/usr/bin/env node
/**
 * Servix CLI
 *
 *   servix start | stop | restart | status | logs
 *   servix ls
 *   servix repass
 *   servix config path|show|edit
 *   servix domain list|add|rm
 *   servix check
 *   servix version | help
 *
 * The CLI reads `servix.json` and the runtime state next to it, so it works
 * whether or not the server is running.
 */
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { createConnection } from 'node:net';
import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import bcrypt from 'bcryptjs';
import { resolveConfigPath, loadConfig, saveConfig } from '../config/load.ts';
import { servixConfigSchema } from '../config/schema.ts';
import type { ServixConfig } from '../config/types.ts';

const PKG_VERSION = '0.1.0';

// --- output helpers ----------------------------------------------------------
const useColor = stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string, s: string) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : s);
const bold = (s: string) => c('1', s);
const dim = (s: string) => c('2', s);
const red = (s: string) => c('31', s);
const green = (s: string) => c('32', s);
const yellow = (s: string) => c('33', s);
const cyan = (s: string) => c('36', s);

const info = (s: string) => console.log(`${cyan('==>')} ${s}`);
const ok = (s: string) => console.log(`${green('[ok]')} ${s}`);
const warn = (s: string) => console.log(`${yellow('[!]')} ${s}`);
const fail = (s: string): never => {
  console.error(`${red('[x]')} ${s}`);
  process.exit(1);
};

// --- paths -------------------------------------------------------------------
const CONFIG_PATH = resolveConfigPath();
const STATE_DIR = join(dirname(CONFIG_PATH), '.servix-state');
const PID_FILE = join(STATE_DIR, 'servix.pid');
const LOG_FILE = join(STATE_DIR, 'servix.log');

function serverEntry(): string {
  // dist/cli/index.js -> dist/index.js (built) or src/cli/index.ts -> src/index.ts (dev)
  const here = dirname(fileURLToPath(import.meta.url));
  const isDist = here.split(/[\\/]/).slice(-2).join('/') === 'dist/cli';
  const serverRoot = isDist ? resolve(here, '..', '..') : resolve(here, '..', '..');
  const entry = join(serverRoot, isDist ? 'dist' : 'src', isDist ? 'index.js' : 'index.ts');
  if (!existsSync(entry)) {
    fail(`server entry not found: ${entry} - run "npm run build" first`);
  }
  return entry;
}

function readPid(): number | null {
  try {
    const pid = Number(readFileSync(PID_FILE, 'utf8').trim());
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isRunning(pid: number | null): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runningPid(): number | null {
  const pid = readPid();
  return isRunning(pid) ? pid : null;
}

function loadCfg(): ServixConfig {
  if (!existsSync(CONFIG_PATH)) fail(`config not found: ${CONFIG_PATH}`);
  return loadConfig().config;
}

// --- commands ----------------------------------------------------------------

/**
 * True when something already listens on `port`.
 *
 * Connects to the port instead of binding it: on Windows a host supports
 * SO_REUSEADDR semantics, so a second listener would succeed even when the
 * port is taken.
 */
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (busy: boolean) => {
      socket.destroy();
      resolvePromise(busy);
    };
    socket.setTimeout(1500);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** The server process already running for this config (tracked or not). */
async function findRunningServer(cfg: ServixConfig): Promise<number | null> {
  const tracked = runningPid();
  if (tracked) return tracked;
  const ports = [Number(process.env.SERVIX_PORT ?? 80), Number(process.env.SERVIX_HTTPS_PORT ?? 443)];
  for (const port of ports) {
    if (await portInUse(port)) return -1; // running, but not started by this CLI
  }
  return null;
}

async function cmdStart(): Promise<void> {
  const pid = runningPid();
  if (pid) {
    ok(`Servix is already running (pid ${pid})`);
    return;
  }
  const cfg = loadCfg();
  // Refuse to start a second instance: the ports are already taken by another
  // Servix (or any other process), which would otherwise fail silently in the
  // background log.
  const httpPort = Number(process.env.SERVIX_PORT ?? 80);
  const httpsPort = Number(process.env.SERVIX_HTTPS_PORT ?? 443);
  for (const port of [httpPort, httpsPort]) {
    if (await portInUse(port)) {
      fail(
        `port ${port} is already in use - Servix may already be running (systemd: "systemctl status servix"). ` +
          `Use "servix status" to check, or set SERVIX_PORT/SERVIX_HTTPS_PORT to use different ports.`,
      );
    }
  }
  mkdirSync(STATE_DIR, { recursive: true });
  const out = openSync(LOG_FILE, 'a');
  // Prefer the Node runtime bundled by the installer so the server keeps
  // running even if the system Node is removed or upgraded.
  const bundled = [join(INSTALL_ROOT, 'runtime', 'bin', 'node'), join(INSTALL_ROOT, 'runtime', 'node')].find((p) => existsSync(p));
  const nodeBin = bundled ?? process.execPath;
  const child = spawn(nodeBin, [serverEntry()], {
    cwd: dirname(CONFIG_PATH),
    detached: true,
    stdio: ['ignore', out, out],
    env: { ...process.env, SERVIX_CONFIG: CONFIG_PATH },
  });
  child.unref();
  if (!child.pid) fail('could not start the server');
  writeFileSync(PID_FILE, String(child.pid));
  ok(`Servix started (pid ${child.pid})`);
  console.log(`  ${dim('logs:')} ${LOG_FILE}`);
  console.log(`  ${dim('dashboard:')} ${cyan(`http://localhost${cfg.wizard.path}`)}`);
}

function cmdStop(): void {
  const pid = runningPid();
  if (!pid) {
    ok('Servix is not running');
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
  const deadline = Date.now() + 10_000;
  const wait = () => {
    if (!isRunning(pid)) {
      if (existsSync(PID_FILE)) writeFileSync(PID_FILE, '');
      ok(`Servix stopped (pid ${pid})`);
      return;
    }
    if (Date.now() > deadline) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
      warn(`Servix did not stop gracefully - killed (pid ${pid})`);
      return;
    }
    setTimeout(wait, 200);
  };
  wait();
}

/**
 * Stop every Servix instance for this install: the tracked PID, and (on Linux)
 * a systemd unit. Used by `update` so the new build always runs.
 */
/**
 * Stop every Servix instance for this install: the systemd unit (when present)
 * and the tracked PID. Used by `update` so the new build always runs.
 */
async function stopEverything(): Promise<'systemd' | 'cli'> {
  if (process.platform === 'linux' && process.getuid?.() === 0) {
    const { execFileSync } = await import('node:child_process');
    try {
      // Verify the unit exists before handing control to systemd.
      execFileSync('systemctl', ['cat', 'servix.service'], { stdio: 'ignore' });
      execFileSync('systemctl', ['stop', 'servix.service'], { stdio: 'ignore' });
      // systemd is authoritative here; do not start a second instance.
      return 'systemd' as const;
    } catch {
      /* not installed as a service - fall through */
    }
  }
  const pid = runningPid();
  if (pid) {
    cmdStop();
    await new Promise((r) => setTimeout(r, 1200));
  }
  return 'cli' as const;
}

async function cmdRestart(): Promise<void> {
  if (runningPid()) {
    cmdStop();
    setTimeout(() => { void cmdStart(); }, 800);
  } else {
    await cmdStart();
  }
}

async function cmdStatus(): Promise<void> {
  const pid = runningPid();
  const cfg = existsSync(CONFIG_PATH) ? loadConfig().config : null;
  const httpPort = Number(process.env.SERVIX_PORT ?? 80);
  const httpsPort = Number(process.env.SERVIX_HTTPS_PORT ?? 443);
  // Detect an instance that is not tracked by this CLI (e.g. systemd).
  const busy: number[] = [];
  if (!pid) {
    for (const port of [httpPort, httpsPort]) {
      if (await portInUse(port)) busy.push(port);
    }
  }
  console.log(bold('Servix'));
  if (pid) {
    console.log(`  state:      ${green('running')} ${dim(`(pid ${pid})`)}`);
  } else if (busy.length > 0) {
    console.log(`  state:      ${green('running')} ${dim(`(not started by this CLI - port ${busy.join(', ')} in use)`)}`);
  } else {
    console.log(`  state:      ${yellow('stopped')}`);
  }
  console.log(`  config:     ${CONFIG_PATH}`);
  console.log(`  version:    ${PKG_VERSION}`);
  if (cfg) {
    console.log(`  dashboard:  ${cyan(`http://localhost${cfg.wizard.path}`)}`);
    console.log(`  domains:    ${(cfg.servers ?? []).length}`);
    console.log(`  apps:       ${(cfg.applications ?? []).length}`);
    console.log(`  password:   ${cfg.admin?.password_hash ? green('set') : yellow('not set')}`);
  }
}

function cmdLogs(): void {
  if (!existsSync(LOG_FILE)) {
    console.log(dim('no log file yet - start Servix first'));
    return;
  }
  const size = statSync(LOG_FILE).size;
  const start = Math.max(0, size - 64 * 1024);
  console.log(readFileSync(LOG_FILE).subarray(start).toString('utf8'));
}

function readDeployState(): Record<string, { containers?: { status: string }[] }> {
  try {
    const file = join(STATE_DIR, 'deploy-state.json');
    if (!existsSync(file)) return {};
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function cmdLs(): void {
  const cfg = loadCfg();
  const servers = cfg.servers ?? [];
  const apps = cfg.applications ?? [];

  console.log(bold(`Domains (${servers.length})`));
  if (servers.length === 0) {
    console.log(dim('  none'));
  } else {
    for (const s of servers) {
      const ssl = s.cloudflare?.enabled
        ? s.cloudflare.proxy
          ? 'cloudflare(proxy)'
          : 'cloudflare(dns)'
        : s.ssl || s.ssl_mode === 'letsencrypt'
          ? "let's encrypt"
          : 'http';
      const target = (s.locations ?? [])
        .map((l) => l.proxy_pass ?? l.app_id ?? l.root ?? '')
        .filter(Boolean)
        .join(', ');
      console.log(`  ${cyan(String(s.server_name).padEnd(32))} ${dim(`:${s.listen}`)}  ${ssl}  ${dim(target)}`);
    }
  }

  console.log('');
  console.log(bold(`Apps (${apps.length})`));
  if (apps.length === 0) {
    console.log(dim('  none'));
  } else {
    const states = readDeployState();
    for (const app of apps) {
      const state = states[app.id];
      const running = state?.containers?.filter((ct) => ct.status === 'running').length ?? 0;
      const total = state?.containers?.length ?? 0;
      const health =
        running > 0 ? green(`${running}/${Math.max(total, app.replicas)} running`) : dim('stopped');
      console.log(`  ${cyan(app.name.padEnd(24))} ${dim(`${app.repo}@${app.branch}`)}  ${health}`);
    }
  }
}

/**
 * Read one line from stdin without echo when a TTY is attached, so the
 * password never shows in the terminal or shell history.
 */
function readSecret(prompt: string): Promise<string> {
  return new Promise((resolvePromise) => {
    const input = stdin as NodeJS.ReadStream & { isRaw?: boolean; setRawMode?: (m: boolean) => void };
    stdout.write(prompt);
    if (!input.isTTY || !input.setRawMode) {
      // Piped input (scripts/CI): read a line as-is.
      const rl = createInterface({ input: stdin });
      rl.once('line', (line) => {
        rl.close();
        resolvePromise(line.trim());
      });
      return;
    }
    input.setRawMode(true);
    input.resume();
    let value = '';
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') {
          input.setRawMode?.(false);
          input.pause();
          input.removeListener('data', onData);
          stdout.write('\n');
          resolvePromise(value);
          return;
        }
        if (ch === '\u0003') {
          // Ctrl+C
          input.setRawMode?.(false);
          stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        value += ch;
        stdout.write('*');
      }
    };
    input.on('data', onData);
  });
}
/** A readable but strong random password (no ambiguous characters). */
function generatePassword(length = 16): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

/** Hash and persist a new admin password. */
function setAdminPassword(password: string): void {
  const cfg = loadCfg();
  cfg.admin = { ...cfg.admin, password_hash: bcrypt.hashSync(password, 12) };
  saveConfig(cfg);
}

async function cmdRepass(args: string[] = []): Promise<void> {
  if (args.includes('--generate') || args.includes('-g')) {
    const password = generatePassword();
    setAdminPassword(password);
    ok('Admin password reset');
    console.log('');
    console.log(`  Username: ${bold('admin')}`);
    console.log(`  Password: ${bold(cyan(password))}`);
    console.log('');
    console.log(dim('  Save it now - it will not be shown again. Log in at the dashboard.'));
    return;
  }
  const first = await readSecret('New admin password: ');
  if (first.length < 8) fail('password must be at least 8 characters');
  const second = await readSecret('Confirm password: ');
  if (first !== second) fail('passwords do not match');
  setAdminPassword(first);
  ok('Admin password updated');
  if (runningPid()) {
    console.log(dim('  The running server reads the config on each login, so no restart is needed.'));
  }
}
function cmdConfig(args: string[]): void {
  const sub = args[0] ?? 'path';
  if (sub === 'path') {
    console.log(CONFIG_PATH);
    return;
  }
  if (sub === 'show') {
    const cfg = loadCfg();
    const masked: ServixConfig = JSON.parse(JSON.stringify(cfg));
    if (masked.cloudflare?.api_token) masked.cloudflare.api_token = '***';
    if (masked.webhook?.secret) masked.webhook.secret = '***';
    if (masked.porkbun?.api_key) masked.porkbun.api_key = '***';
    if (masked.porkbun?.secret_key) masked.porkbun.secret_key = '***';
    console.log(JSON.stringify(masked, null, 2));
    return;
  }
  if (sub === 'edit') {
    const editor =
      process.env.EDITOR || process.env.VISUAL || (process.platform === 'win32' ? 'notepad' : 'vi');
    const child = spawn(editor, [CONFIG_PATH], { stdio: 'inherit' });
    child.on('exit', (code) => {
      if (code !== 0) fail(`editor exited with code ${code}`);
      try {
        const parsed = servixConfigSchema.safeParse(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')));
        if (!parsed.success) fail(`invalid config: ${parsed.error.issues[0]?.message ?? 'validation failed'}`);
        ok('config saved and valid');
      } catch (e: any) {
        fail(`config is not valid JSON: ${e?.message}`);
      }
    });
    return;
  }
  fail(`unknown "config" subcommand: ${sub} (use path|show|edit)`);
}

function cmdDomain(args: string[]): void {
  const sub = args[0] ?? 'list';
  const cfg = loadCfg();
  if (sub === 'list') {
    cmdLs();
    return;
  }
  if (sub === 'rm') {
    const name = String(args[1] ?? '').trim().toLowerCase();
    if (!name) fail('usage: servix domain rm <domain>');
    const before = cfg.servers.length;
    cfg.servers = cfg.servers.filter((s) => String(s.server_name).trim().toLowerCase() !== name);
    if (cfg.servers.length === before) fail(`${name} is not configured`);
    saveConfig(cfg);
    ok(`removed ${name} (DNS records were left untouched)`);
    if (runningPid()) warn('restart the server to apply: servix restart');
    return;
  }
  if (sub === 'add') {
    const name = String(args[1] ?? '').trim().toLowerCase();
    const target = String(args[2] ?? '').trim();
    if (!name || !target) fail('usage: servix domain add <domain> <proxy_pass-url>');
    if (cfg.servers.some((s) => String(s.server_name).trim().toLowerCase() === name)) {
      fail(`${name} is already configured`);
    }
    cfg.servers.push({
      server_name: name,
      listen: 80,
      ssl: false,
      ssl_mode: 'none',
      locations: [{ path: '/', proxy_pass: target, websocket: true }],
    });
    saveConfig(cfg);
    ok(`added ${name} -> ${target}`);
    if (runningPid()) warn('restart the server to apply: servix restart');
    return;
  }
  fail(`unknown "domain" subcommand: ${sub} (use list|add|rm)`);
}

// --- update ------------------------------------------------------------------
const REPO = 'drocketxx/Servix';
const INSTALL_ROOT = resolve(dirname(CONFIG_PATH));

/** Compare `v1.2.3` style tags; returns >0 when a is newer than b. */
function compareVersions(a: string, b: string): number {
  const parse = (v: string) => v.replace(/^v/i, '').split(/[.-]/).slice(0, 3).map((n) => Number(n) || 0);
  const [a1, a2, a3] = parse(a);
  const [b1, b2, b3] = parse(b);
  return a1 - b1 || a2 - b2 || a3 - b3;
}

async function fetchLatestRelease(): Promise<{ tag: string; url: string }> {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'servix-cli' },
  });
  if (res.status === 404) {
    // No releases yet — fall back to the main branch.
    return { tag: 'main', url: `https://github.com/${REPO}/archive/refs/heads/main.zip` };
  }
  if (!res.ok) fail(`could not check for updates (HTTP ${res.status})`);
  const body = (await res.json()) as { tag_name?: string };
  const tag = body.tag_name ?? 'main';
  return { tag, url: `https://github.com/${REPO}/archive/refs/tags/${tag}.zip` };
}

async function cmdUpdate(args: string[]): Promise<void> {
  const checkOnly = args.includes('--check');
  const force = args.includes('--force');
  const { tag, url } = await fetchLatestRelease();
  const current = `v${PKG_VERSION}`;

  if (tag !== 'main' && compareVersions(tag, current) <= 0 && !force) {
    ok(`Servix is up to date (${current})`);
    return;
  }
  console.log(`  current: ${current}`);
  console.log(`  latest:  ${tag}`);
  if (checkOnly) {
    warn(`update available — run "servix update" to install`);
    return;
  }

  info(`Downloading Servix ${tag}...`);
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const temp = mkdtempSync(join(tmpdir(), 'servix-update-'));
  try {
    const zip = join(temp, 'servix.zip');
    const res = await fetch(url);
    if (!res.ok) fail(`download failed (HTTP ${res.status})`);
    writeFileSync(zip, Buffer.from(await res.arrayBuffer()));

    // Extract: PowerShell on Windows, unzip elsewhere.
    if (process.platform === 'win32') {
      execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${temp}' -Force`], { stdio: 'inherit' });
    } else {
      execFileSync('unzip', ['-q', zip, '-d', temp], { stdio: 'inherit' });
    }
    const { readdirSync } = await import('node:fs');
    const srcDir = readdirSync(temp, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('Servix-'))
      .map((e) => join(temp, e.name))[0];
    if (!srcDir) fail('unexpected archive layout');

    // Keep user data; replace only the code.
    const { cpSync } = await import('node:fs');
    const keep = new Set(['servix.json', '.servix-state', 'certs', '.acme', 'logs', 'node_modules', 'server', 'ui']);
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (keep.has(entry.name)) continue;
      const target = join(INSTALL_ROOT, entry.name);
      rmSync(target, { recursive: true, force: true });
      cpSync(join(srcDir, entry.name), target, { recursive: true, force: true });
    }
    // server/ and ui/ contain both source and build output: copy code, keep dist.
    for (const sub of ['server', 'ui']) {
      const from = join(srcDir, sub);
      const to = join(INSTALL_ROOT, sub);
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (entry.name === 'dist' || entry.name === 'node_modules') continue;
        cpSync(join(from, entry.name), join(to, entry.name), { recursive: true, force: true });
      }
    }

    // npm is a .cmd shim on Windows (needs cmd.exe) and lives next to the
    // bundled Node on Linux, where it is not always on PATH.
    const runNpm = (args: string[]) => {
      if (process.platform === 'win32') {
        execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `npm ${args.join(' ')}`], {
          cwd: INSTALL_ROOT,
          stdio: 'inherit',
        });
        return;
      }
      // npm ships as runtime/bin/npm (tarball) or runtime/npm (copied layout).
      // Both are shell scripts starting with `#!/usr/bin/env node`, so run the
      // real npm-cli.js with the bundled Node.
      const npmCandidates = [
        join(INSTALL_ROOT, 'runtime', 'bin', 'npm'),
        join(INSTALL_ROOT, 'runtime', 'npm'),
      ];
      const bundledNpm = npmCandidates.find((p) => existsSync(p));
      const nodeBin =
        [join(INSTALL_ROOT, 'runtime', 'bin', 'node'), join(INSTALL_ROOT, 'runtime', 'node')].find((p) =>
          existsSync(p),
        ) ?? process.execPath;
      const env = { ...process.env, PATH: `${dirname(nodeBin)}:${process.env.PATH ?? ''}` };
      if (bundledNpm) {
        // Resolve the symlink (runtime/npm -> ../lib/node_modules/npm/bin/npm-cli.js).
        const npmCli = join(INSTALL_ROOT, 'runtime', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
        const entry = existsSync(npmCli) ? npmCli : bundledNpm;
        execFileSync(nodeBin, [entry, ...args], { cwd: INSTALL_ROOT, stdio: 'inherit', env });
        return;
      }
      execFileSync('npm', args, { cwd: INSTALL_ROOT, stdio: 'inherit', env });
    };
    info('Installing dependencies...');
    runNpm(['ci', '--no-audit', '--no-fund']);
    info('Building...');
    runNpm(['run', 'build']);
    ok(`Servix updated to ${tag}`);

    // Always end with a fresh process: stop whatever is running (tracked or
    // not - e.g. systemd) and start the new build.
    info('Restarting the server...');
    const mode = await stopEverything();
    if (mode === 'systemd') {
      // systemd owns the process: start it again through the unit.
      const { execFileSync } = await import('node:child_process');
      try {
        execFileSync('systemctl', ['start', 'servix.service'], { stdio: 'ignore' });
        ok('systemd service started');
      } catch (e: any) {
        fail(`could not start servix.service: ${e?.message ?? e}`);
      }
    } else {
      await cmdStart();
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function cmdCheck(): void {
  // Strip a UTF-8 BOM (Windows editors add one) before parsing.
  const raw = readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
  const parsed = servixConfigSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    fail(`invalid config: ${parsed.error.issues[0]?.path.join('.')} - ${parsed.error.issues[0]?.message}`);
  }
  ok('servix.json is valid');
}

function usage(): void {
  console.log(`${bold('Servix')} ${dim(`v${PKG_VERSION}`)} - web server / reverse proxy

${bold('Usage')}  servix <command> [options]

${bold('Service')}
  start                 Start the server in the background
  stop                  Stop the server gracefully
  restart               Restart the server
  status                Show running state, config path and counts
  logs                  Print the last ~64 KB of the server log
  update [--check]      Update to the latest release (keeps config + state)

${bold('Manage')}
  ls                    List domains and deployed apps with their state
  repass [--generate]   Change the admin password (--generate prints a random one)
  check                 Validate servix.json
  config path           Print the config file path
  config show           Print the config (secrets masked)
  config edit           Open the config in $EDITOR and validate it
  domain list           List domains
  domain add <d> <url>  Add a domain proxying to <url>
  domain rm <d>         Remove a domain (DNS is left untouched)

${bold('Other')}
  version               Print the version
  help                  Show this help

${dim('Config:')} ${CONFIG_PATH}`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'start':
      return cmdStart();
    case 'stop':
      return cmdStop();
    case 'restart':
      return cmdRestart();
    case 'update':
      return cmdUpdate(rest);
    case 'status':
      return cmdStatus();
    case 'logs':
      return cmdLogs();
    case 'ls':
      return cmdLs();
    case 'repass':
      return cmdRepass(rest);
    case 'config':
      return cmdConfig(rest);
    case 'domain':
      return cmdDomain(rest);
    case 'check':
      return cmdCheck();
    case 'version':
    case '--version':
    case '-v':
      console.log(PKG_VERSION);
      return;
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      return usage();
    default:
      fail(`unknown command: ${cmd} (run "servix help")`);
  }
}

main().catch((e) => fail(e?.message ?? String(e)));
