#!/usr/bin/env node
/**
 * Cross-platform CLI smoke test.
 *
 *   node scripts/cli-test.mjs                 # test this checkout
 *   node scripts/cli-test.mjs --remote        # also test the Linux server over SSH
 *
 * Every command runs against a throwaway install directory so the real config
 * is never touched. Uses only Node built-ins + ssh2 (dev-only, optional).
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'server', 'dist', 'cli', 'index.js');
const IS_WIN = process.platform === 'win32';
const REMOTE = process.argv.includes('--remote');

const results = [];
const record = (scope, label, ok, detail = '') =>
  results.push({ scope, label, ok, detail: String(detail ?? '').split('\n')[0].slice(0, 160) });

function run(args, { cwd = ROOT, env = {}, input } = {}) {
  try {
    const out = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, ...env },
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

const freePort = () =>
  new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

async function waitFor(url, tries = 30) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function testLocal() {
  const dir = mkdtempSync(join(tmpdir(), 'servix-cli-'));
  const config = join(dir, 'servix.json');
  const port = await freePort();
  const httpsPort = await freePort();
  const env = { SERVIX_CONFIG: config, SERVIX_PORT: String(port), SERVIX_HTTPS_PORT: String(httpsPort) };
  writeFileSync(
    config,
    JSON.stringify({ wizard: { path: '/c0nfig' }, dashboard: { retention_hours: 24 }, servers: [] }, null, 2),
  );

  try {
    // --- read-only commands ---------------------------------------------------
    let r = run(['version'], { env });
    record('local', 'version', r.code === 0 && /^\d+\.\d+\.\d+$/.test(r.out.trim()), r.out.trim());

    r = run(['help'], { env });
    record('local', 'help', r.code === 0 && r.out.includes('Usage'), '');

    r = run(['status'], { env });
    record('local', 'status (stopped)', r.code === 0 && /stopped/.test(r.out), '');

    r = run(['check'], { env });
    record('local', 'check (valid)', r.code === 0 && /valid/.test(r.out), r.out.trim());

    r = run(['config', 'path'], { env });
    record('local', 'config path', r.code === 0 && r.out.trim() === config, r.out.trim());

    r = run(['config', 'show'], { env });
    record('local', 'config show', r.code === 0 && r.out.includes('"wizard"'), '');

    r = run(['ls'], { env });
    record('local', 'ls (empty)', r.code === 0 && r.out.includes('Domains (0)'), '');

    r = run(['domain', 'add', 'cli-test.local', 'http://127.0.0.1:4000'], { env });
    record('local', 'domain add', r.code === 0 && /added/.test(r.out), r.out.trim());

    r = run(['domain', 'list'], { env });
    record('local', 'domain list', r.code === 0 && r.out.includes('cli-test.local'), '');

    r = run(['domain', 'add', 'cli-test.local', 'http://127.0.0.1:4001'], { env });
    record('local', 'domain add duplicate rejected', r.code !== 0, '');

    r = run(['domain', 'rm', 'cli-test.local'], { env });
    record('local', 'domain rm', r.code === 0 && /removed/.test(r.out), r.out.trim());

    r = run(['domain', 'rm', 'missing.local'], { env });
    record('local', 'domain rm missing rejected', r.code !== 0, '');

    r = run(['repass', '--generate'], { env });
    const cfgAfter = JSON.parse(readFileSync(config, 'utf8'));
    const generated = (/Password:\s*(\S+)/.exec(r.out) ?? [])[1] ?? '';
    record(
      'local',
      'repass --generate',
      r.code === 0 && Boolean(generated) && Boolean(cfgAfter.admin?.password_hash),
      '',
    );

    r = run(['bogus-command'], { env });
    record('local', 'unknown command exits 1', r.code === 1 && /unknown command/.test(r.out), '');

    // --- service lifecycle ----------------------------------------------------
    r = run(['start'], { env });
    record('local', 'start', r.code === 0 && /started/.test(r.out), r.out.trim());

    const up = await waitFor(`http://127.0.0.1:${port}/api/status`);
    record('local', 'server answers /api/status', up, '');

    r = run(['status'], { env });
    record('local', 'status (running)', r.code === 0 && /running/.test(r.out), '');

    r = run(['start'], { env });
    record('local', 'start twice is refused', r.code === 0 && /already running/.test(r.out), r.out.trim());

    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    record('local', 'passwordSet after repass', status.passwordSet === true, JSON.stringify(status));

    // The password printed by `repass` must work on the running server, and a
    // wrong password must still be rejected.
    const login = async (password) => {
      const csrf = await fetch(`http://127.0.0.1:${port}/api/csrf`);
      const token = (await csrf.json()).token;
      const cookie = csrf.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
      const res = await fetch(`http://127.0.0.1:${port}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': token, cookie },
        body: JSON.stringify({ password }),
      });
      return res.status;
    };
    record('local', 'login with repass password', (await login(generated)) === 200, '');
    record('local', 'login rejects a wrong password', (await login('definitely-wrong') === 401), '');

    r = run(['logs'], { env });
    record('local', 'logs', r.code === 0 && /servix/.test(r.out), '');

    r = run(['stop'], { env });
    record('local', 'stop', r.code === 0 && /stopped/.test(r.out), r.out.trim());

    r = run(['status'], { env });
    record('local', 'status after stop', r.code === 0 && /stopped/.test(r.out), '');

    r = run(['stop'], { env });
    record('local', 'stop when not running', r.code === 0 && /not running/.test(r.out), '');

    // --- update (uses the network) --------------------------------------------
    r = run(['update', '--check'], { env });
    record('local', 'update --check', r.code === 0 && /current:|up to date/.test(r.out), r.out.trim());
  } finally {
    run(['stop'], { env });
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testRemote() {
  const host = process.env.SERVIX_TEST_HOST;
  const password = process.env.SERVIX_TEST_PASS;
  if (!host || !password) {
    record('remote', 'ssh2 available', false, 'set SERVIX_TEST_HOST / SERVIX_TEST_PASS');
    return;
  }
  let Client;
  try {
    ({ Client } = await import('ssh2'));
  } catch {
    record('remote', 'ssh2 installed', false, 'npm install --no-save ssh2');
    return;
  }
  const conn = new Client();
  const exec = (cmd) =>
    new Promise((res, rej) => {
      conn.exec(cmd, (err, stream) => {
        if (err) return rej(err);
        let out = '';
        stream.on('data', (d) => (out += d));
        stream.stderr.on('data', (d) => (out += d));
        stream.on('close', (code) => res({ code, out }));
      });
    });
  await new Promise((res, rej) => {
    conn.on('ready', res);
    conn.on('error', rej);
    conn.connect({ host, port: 22, username: 'root', password, readyTimeout: 20000 });
  });
  try {
    const S = 'PATH=/usr/local/bin:/root/.local/bin:$PATH; servix';
    const cases = [
      ['version', `${S} version`, (o) => /^\d+\.\d+\.\d+$/m.test(o)],
      ['status', `${S} status`, (o) => /state:/.test(o)],
      ['ls', `${S} ls`, (o) => /Domains \(/.test(o)],
      ['config path', `${S} config path`, (o) => o.includes('servix.json')],
      ['config show', `${S} config show`, (o) => o.includes('"wizard"')],
      ['check', `${S} check`, (o) => /valid/.test(o)],
      ['logs', `${S} logs`, (o) => o.length > 0],
      ['update --check', `${S} update --check`, (o) => /current:|up to date/.test(o)],
      ['api/status', 'curl -s --max-time 5 http://127.0.0.1/api/status', (o) => o.includes('"passwordSet"')],
      ['dashboard', 'curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1/c0nfig', (o) => o.trim() === '200'],
      ['systemd active', 'systemctl is-active servix', (o) => o.trim() === 'active'],
      ['single server process', "pgrep -fc 'server/dist/index.js'", (o) => o.trim() === '1'],
    ];
    for (const [label, cmd, check] of cases) {
      const r = await exec(cmd);
      record('remote', label, r.code === 0 && check(r.out), r.out.trim());
    }
  } finally {
    conn.end();
  }
}

const started = Date.now();
await testLocal();
if (REMOTE) await testRemote();

const pad = (s) => s.padEnd(7);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${pad(r.scope)} ${r.label}${r.ok || !r.detail ? '' : `  → ${r.detail}`}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed in ${((Date.now() - started) / 1000).toFixed(1)}s (${IS_WIN ? 'windows' : process.platform})`);
process.exit(failed === 0 ? 0 : 1);
