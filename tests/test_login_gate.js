/**
 * Smoke test Login Gate — jalankan: npm run test:login-gate
 *
 * Default LOGIN_GATE_HOSTS kini kosong: situs publik The Founder tidak
 * dikunci. Uji ini memastikan (1) tanpa LOGIN_GATE_HOSTS tidak ada host yang
 * di-gate, dan (2) bila sebuah host didaftarkan, semua navigasi browser ke host
 * itu di-redirect ke /login, sementara integrasi mesin & host lain tidak terganggu.
 */
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.PORT = '8098';
process.env.LOGIN_GATE_ENABLED = 'true';
delete process.env.LOGIN_GATE_HOSTS;
process.env.LOGIN_USERS = 'admin@syordsitanala.com:Sup3rSecret!,ops@syordsitanala.com:OpsPass';
process.env.LOGIN_SESSION_SECRET = 'login-gate-smoke-test-secret';
delete process.env.GOOGLE_OAUTH_CLIENT_ID;
delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;

const { server } = await import('../src/index.js');
const { getLoginGateConfig } = await import('../src/services/authSessionService.js');

const GATED_HOST = 'ops.founder.test';
const PUBLIC_HOST = 'founder.syordsitanala.com';
const OPEN_HOST = '127.0.0.1:8098';

function request(pathname, { method = 'GET', host = GATED_HOST, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: 8098,
      path: pathname,
      method,
      agent: false,
      headers: {
        Host: host,
        Connection: 'close',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const browser = { Accept: 'text/html,application/xhtml+xml', 'Sec-Fetch-Dest': 'document' };
const cookieFrom = (res) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');

let passed = 0;
const check = (label, fn) => { fn(); passed += 1; console.log(`  ✓ ${label}`); };

try {
  console.log('\nLogin Gate smoke test');

  // ---- Default: LOGIN_GATE_HOSTS kosong, situs publik terbuka ----
  check('Tanpa LOGIN_GATE_HOSTS tidak ada host yang di-gate', () => {
    assert.deepEqual(getLoginGateConfig().hosts, []);
  });

  const publicHome = await request('/', { host: PUBLIC_HOST, headers: browser });
  check('GET / di domain publik (default) → 200 halaman depan, tanpa redirect', () => {
    assert.equal(publicHome.status, 200);
    assert.match(publicHome.body, /Market data/);
  });

  const publicApi = await request('/api/founder/mt5/accounts', { host: PUBLIC_HOST, headers: { Accept: 'application/json' } });
  check('API operator tetap 401 tanpa sesi walau situs terbuka', () => assert.equal(publicApi.status, 401));

  // ---- Host yang sengaja didaftarkan ----
  process.env.LOGIN_GATE_HOSTS = GATED_HOST;

  const root = await request('/', { headers: browser });
  check('GET / (browser) → 302 /login?next=%2F', () => {
    assert.equal(root.status, 302);
    assert.equal(root.headers.location, '/login?next=%2F');
  });

  const terminal = await request('/terminal?tab=x', { headers: browser });
  check('GET /terminal (browser) → redirect membawa next', () => {
    assert.equal(terminal.status, 302);
    assert.equal(terminal.headers.location, '/login?next=%2Fterminal%3Ftab%3Dx');
  });

  const founder = await request('/founder', { headers: browser });
  check('GET /founder (browser) → 302', () => assert.equal(founder.status, 302));

  const login = await request('/login', { headers: browser });
  check('GET /login → 200 halaman login The Founder', () => {
    assert.equal(login.status, 200);
    assert.match(login.body, /Enter the Void/i);
    assert.match(login.body, /The Founder/);
    assert.doesNotMatch(login.body, /GovTech/i);
  });

  const loginNoSlash = await request('/login?next=%2Fterminal', { headers: browser });
  check('GET /login?next=... → 200 (tidak loop)', () => assert.equal(loginNoSlash.status, 200));

  const health = await request('/healthz', { headers: browser });
  check('GET /healthz → 200 JSON, tidak di-redirect', () => {
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).status, 'ok');
  });

  const webhook = await request('/webhook/telegram/signal', { method: 'POST', body: {}, headers: { Accept: '*/*' } });
  check('POST /webhook/telegram/signal tidak di-redirect', () => assert.notEqual(webhook.status, 302));

  const apiNonStrict = await request('/api/monitoring/apis', { headers: { Accept: 'application/json' } });
  check('fetch API tanpa sesi (non-strict) tidak di-redirect', () => assert.notEqual(apiNonStrict.status, 302));

  const openHost = await request('/login', { host: OPEN_HOST, headers: browser });
  check('Host lain (127.0.0.1) tetap bisa buka /login', () => assert.equal(openHost.status, 200));
  const openTerminal = await request('/terminal/', { host: OPEN_HOST, headers: browser });
  check('Host lain (127.0.0.1) tidak di-gate', () => assert.notEqual(openTerminal.status, 302));

  const badLogin = await request('/auth/login', { method: 'POST', body: { email: 'admin@syordsitanala.com', password: 'salah' } });
  check('POST /auth/login password salah → 401', () => assert.equal(badLogin.status, 401));

  const unknownUser = await request('/auth/login', { method: 'POST', body: { email: 'nobody@x.com', password: 'Sup3rSecret!' } });
  check('POST /auth/login user tidak dikenal → 401', () => assert.equal(unknownUser.status, 401));

  const goodLogin = await request('/auth/login', {
    method: 'POST',
    body: { email: 'Admin@SyordSitanala.com', password: 'Sup3rSecret!', remember: true, next: '/terminal?tab=x' }
  });
  const cookie = cookieFrom(goodLogin);
  check('POST /auth/login benar → 200 + cookie gtv_session + redirect next', () => {
    assert.equal(goodLogin.status, 200);
    assert.match(cookie, /gtv_session=/);
    assert.equal(JSON.parse(goodLogin.body).redirect, '/terminal?tab=x');
    assert.match((goodLogin.headers['set-cookie'] || []).join(';'), /HttpOnly/i);
  });

  const openRedirect = await request('/auth/login', {
    method: 'POST',
    body: { email: 'admin@syordsitanala.com', password: 'Sup3rSecret!', next: '//evil.example.com' }
  });
  check('next = //evil → dipaksa ke /terminal (anti open-redirect)', () => {
    assert.equal(JSON.parse(openRedirect.body).redirect, '/terminal');
  });

  const withSession = await request('/terminal/', { headers: { ...browser, Cookie: cookie } });
  check('GET /terminal dengan sesi → 200', () => assert.equal(withSession.status, 200));

  const rootWithSession = await request('/', { headers: { ...browser, Cookie: cookie } });
  check('GET / dengan sesi → 200 halaman depan (bukan /login)', () => {
    assert.equal(rootWithSession.status, 200);
    assert.match(rootWithSession.body, /Market data/);
  });

  const me = await request('/auth/me', { headers: { Cookie: cookie, Accept: 'application/json' } });
  check('GET /auth/me dengan sesi → authenticated', () => {
    assert.equal(me.status, 200);
    assert.equal(JSON.parse(me.body).email, 'admin@syordsitanala.com');
  });

  const tampered = await request('/terminal/', { headers: { ...browser, Cookie: cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) } });
  check('Cookie yang dimanipulasi → tetap di-redirect', () => assert.equal(tampered.status, 302));

  const logout = await request('/auth/logout', { headers: { ...browser, Cookie: cookie } });
  check('GET /auth/logout → 302 /login dan cookie dihapus', () => {
    assert.equal(logout.status, 302);
    assert.equal(logout.headers.location, '/login');
    assert.match((logout.headers['set-cookie'] || []).join(';'), /gtv_session=;/);
  });

  const google = await request('/auth/google', { headers: browser });
  check('GET /auth/google tanpa konfigurasi → /login?error=google_unavailable', () => {
    assert.equal(google.status, 302);
    assert.equal(google.headers.location, '/login?error=google_unavailable');
  });

  const status = await request('/auth/status', { headers: { Accept: 'application/json' } });
  check('GET /auth/status → passwordLogin true, googleLogin false', () => {
    const json = JSON.parse(status.body);
    assert.equal(json.passwordLogin, true);
    assert.equal(json.googleLogin, false);
  });

  // ---- Google OAuth wiring (kredensial palsu, tanpa memanggil Google) ----
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'fake-client-id.apps.googleusercontent.com';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'fake-secret';
  process.env.LOGIN_ALLOWED_EMAILS = '@syordsitanala.com';

  const { isEmailAllowed } = await import('../src/services/authSessionService.js');
  check('Whitelist Google: email LOGIN_USERS & domain diizinkan, lainnya ditolak', () => {
    const cfg = getLoginGateConfig();
    assert.equal(isEmailAllowed('Admin@syordsitanala.com', cfg), true);
    assert.equal(isEmailAllowed('siapa@syordsitanala.com', cfg), true);
    assert.equal(isEmailAllowed('orang@gmail.com', cfg), false);
  });

  const statusGoogle = await request('/auth/status', { headers: { Accept: 'application/json' } });
  check('GET /auth/status dengan kredensial Google → googleLogin true', () => {
    assert.equal(JSON.parse(statusGoogle.body).googleLogin, true);
  });

  const start = await request('/auth/google?next=%2Fterminal%2F', { headers: { ...browser, 'X-Forwarded-Proto': 'https' } });
  const stateCookie = cookieFrom(start);
  check(`GET /auth/google → 302 ke accounts.google.com dengan redirect_uri https://${GATED_HOST}/auth/google/callback`, () => {
    assert.equal(start.status, 302);
    const url = new URL(start.headers.location);
    assert.equal(url.hostname, 'accounts.google.com');
    assert.equal(url.searchParams.get('redirect_uri'), `https://${GATED_HOST}/auth/google/callback`);
    assert.equal(url.searchParams.get('client_id'), 'fake-client-id.apps.googleusercontent.com');
    assert.match(url.searchParams.get('scope') || '', /email/);
    assert.ok(url.searchParams.get('state'));
    assert.match(stateCookie, /gtv_oauth_state=/);
    assert.match((start.headers['set-cookie'] || []).join(';'), /Secure/i);
  });

  const badState = await request('/auth/google/callback?state=wrong&code=abc', { headers: { ...browser, Cookie: stateCookie } });
  check('Callback dengan state salah → /login?error=google_state', () => {
    assert.equal(badState.status, 302);
    assert.equal(badState.headers.location, '/login?error=google_state');
  });

  const denied = await request('/auth/google/callback?error=access_denied', { headers: browser });
  check('Callback dibatalkan user → /login?error=google_denied', () => {
    assert.equal(denied.headers.location, '/login?error=google_denied');
  });

  const noCookie = await request('/auth/google/callback?state=abc&code=abc', { headers: browser });
  check('Callback tanpa cookie state → /login?error=google_state', () => {
    assert.equal(noCookie.headers.location, '/login?error=google_state');
  });

  console.log(`\n✅ ${passed} pemeriksaan lolos\n`);
} catch (error) {
  console.error('\n❌ Login gate smoke test gagal:', error);
  process.exitCode = 1;
} finally {
  await new Promise((resolve) => server.close(resolve));
  process.exit(process.exitCode || 0);
}
