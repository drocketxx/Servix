// Comprehensive end-to-end test for Servix
const http = require('http');

// Read port from env or default to 80
const PORT = Number(process.env.SERVIX_TEST_PORT ?? 80);
const BASE = `http://localhost:${PORT}`;
let token = '';
let pass = 0;
let fail = 0;

function assert(name, cond) {
  if (cond) { pass++; console.log(`  PASS: ${name}`); }
  else { fail++; console.log(`  FAIL: ${name}`); }
}

function req(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const opts = {
      method,
      hostname: '127.0.0.1',
      port: PORT,
      path,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers,
      },
    };
    const r = http.request(opts, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, body: json ?? buf, headers: res.headers });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function main() {
  console.log('== Servix E2E Test ==\n');

  // 1. Status (no password yet)
  let s = await req('GET', '/api/status');
  assert('status returns 200', s.status === 200);
  assert('passwordSet=false initially', s.body.passwordSet === false);

  // 2. Set password
  let r = await req('POST', '/api/set-password', { password: 'testpass123' });
  assert('set-password returns token', r.status === 200 && !!r.body.token);
  token = r.body.token;

  // 3. Set password again should fail
  r = await req('POST', '/api/set-password', { password: 'testpass123' });
  assert('set-password again fails (already set)', r.status === 400);

  // 4. Login
  r = await req('POST', '/api/login', { password: 'testpass123' });
  assert('login works', r.status === 200 && !!r.body.token);
  const loginToken = r.body.token;

  // 5. Login wrong password
  r = await req('POST', '/api/login', { password: 'wrongpass' });
  assert('login wrong password fails', r.status === 401);

  // 6. Get config without token (should 401)
  r = await req('GET', '/api/config');
  assert('get config without token = 401', r.status === 401);

  // 7. Get config with token
  r = await req('GET', '/api/config', null, { Authorization: `Bearer ${loginToken}` });
  assert('get config with token = 200', r.status === 200);
  assert('password_hash is set', !!r.body.admin?.password_hash);

  // 8. Save config with proxy + wildcard
  const config = {
    wizard: { path: '/c0nfig' },
    dashboard: { retention_hours: 24 },
    servers: [{
      server_name: '*.test.com',
      listen: 80,
      locations: [{ path: '/', proxy_pass: 'http://127.0.0.1:3000', websocket: true }],
    }],
  };
  r = await req('POST', '/api/config', config, { Authorization: `Bearer ${loginToken}` });
  assert('save config = 200', r.status === 200 && r.body.ok === true);

  // 9. Proxy request with wildcard host
  r = await req('GET', '/hello/world', null, { Host: 'foo.test.com' });
  assert('proxy wildcard host works', r.status === 200);
  assert('proxy forwards path', r.body && r.body.path === '/hello/world');

  // 10. Proxy non-matching host = 404
  r = await req('GET', '/x', null, { Host: 'other.com' });
  assert('non-matching host = 404', r.status === 404);

  // 11. Dashboard logs
  r = await req('GET', '/api/logs', null, { Authorization: `Bearer ${loginToken}` });
  assert('logs endpoint works', r.status === 200 && Array.isArray(r.body));
  assert('logs contain proxy request', r.body.some((l) => l.path === '/hello/world'));

  // 12. API-first: discovery
  r = await req('GET', '/api/discovery', null, { Authorization: `Bearer ${loginToken}` });
  assert('discovery endpoint works', r.status === 200 && Array.isArray(r.body));

  // 13. API-first: validate config
  r = await req('POST', '/api/validate', { wizard: { path: '/x' }, servers: [] }, { Authorization: `Bearer ${loginToken}` });
  assert('validate valid config', r.status === 200 && r.body.valid === true);

  r = await req('POST', '/api/validate', { wizard: { path: 'bad' }, servers: [] }, { Authorization: `Bearer ${loginToken}` });
  assert('validate invalid config = 400', r.status === 400 && r.body.valid === false);

  console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error('E2E error:', e); process.exit(1); });
