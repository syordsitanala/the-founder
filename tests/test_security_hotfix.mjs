/**
 * Security hotfix of 2026-12-19, checked against the running app (no network calls out).
 *
 *   - Telegram webhook registration and status need the internal token;
 *     a caller-supplied baseUrl can no longer redirect the bot.
 *   - Founder invoice, billboard and notification endpoints need an operator login or the admin token.
 *   - The public chat endpoint is rate limited.
 *   - Only the signal bot (TheFounderAI) has a webhook here: the main bot and
 *     the WhatsApp webhook stayed with TerunaConnect and answer 404.
 *
 *   node tests/test_security_hotfix.mjs
 */
import assert from 'node:assert/strict';

process.env.PORT = '8096';
process.env.CRON_AUTH_TOKEN = 'hotfix-test-cron-token';
process.env.FOUNDER_ADMIN_TOKEN = 'hotfix-test-admin-token';
process.env.LOGIN_GATE_ENABLED = 'false';
// no side effects on the real bots or schedules while testing
process.env.AUTO_REGISTER_TELEGRAM_WEBHOOK = 'false';
process.env.ENABLE_BACKGROUND_LOOPS = 'false';

const { server } = await import('../src/index.js');
const origin = `http://127.0.0.1:${process.env.PORT}`;

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}
const call = (path, init = {}) => fetch(`${origin}${path}`, {
  ...init,
  headers: { 'Content-Type': 'application/json', Connection: 'close', ...(init.headers || {}) },
});

try {
  await check('POST /webhook/telegram/register without a token is refused', async () => {
    const res = await call('/webhook/telegram/register', { method: 'POST', body: JSON.stringify({ baseUrl: 'https://attacker.example' }) });
    assert.equal(res.status, 401);
  });
  await check('POST /webhook/telegram/register with a wrong token is refused', async () => {
    const res = await call('/webhook/telegram/register', { method: 'POST', headers: { 'x-cron-token': 'nope' }, body: '{}' });
    assert.equal(res.status, 401);
  });
  await check('GET /webhook/telegram/status without a token is refused', async () => {
    const res = await call('/webhook/telegram/status');
    assert.equal(res.status, 401);
  });

  for (const [method, path] of [
    ['POST', '/api/founder/invoice/create'],
    ['POST', '/api/founder/billboard/sync'],
    ['POST', '/api/founder/notifications/test'],
    ['GET', '/api/founder/notifications/auto-detect-telegram'],
    ['POST', '/api/tenants/founder/notifications/test'],
  ]) {
    await check(`${method} ${path} without a login is refused`, async () => {
      const res = await call(path, { method, ...(method === 'POST' ? { body: '{}' } : {}) });
      assert.equal(res.status, 401);
    });
  }

  await check('the public chat is limited to 20 messages a minute per address', async () => {
    const statuses = [];
    for (let i = 0; i < 21; i += 1) {
      // an empty body is refused by the handler before any model call
      const res = await call('/api/founder/stream', { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.7' }, body: '{}' });
      statuses.push(res.status);
      await res.arrayBuffer();
    }
    assert.ok(statuses.slice(0, 20).every((s) => s !== 429), `first 20 not limited: ${statuses.slice(0, 20)}`);
    assert.equal(statuses[20], 429);
  });

  await check('the main bot and WhatsApp webhooks are gone (404)', async () => {
    for (const path of ['/webhook/telegram/main', '/webhook/telegram/timmy', '/webhook', '/webhook/some-token']) {
      const res = await call(path, { method: 'POST', body: JSON.stringify({ update_id: 1 }) });
      assert.equal(res.status, 404, path);
      await res.arrayBuffer();
    }
  });

  console.log(`\n${passed} checks passed`);
} catch (error) {
  // index.js memasang handler uncaughtException yang keluar dengan kode 0;
  // tangkap di sini supaya kegagalan tetap terbaca sebagai gagal.
  console.error(error);
  process.exitCode = 1;
} finally {
  server.close();
}
process.exit(process.exitCode || 0);
