import assert from 'node:assert/strict';
import http from 'node:http';

process.env.PORT = '8099';
process.env.FOUNDER_DOMAINS = 'founder.local';
process.env.FOUNDER_ADMIN_TOKEN = 'route-smoke-test-token';

const { getTenantByHostname } = await import('../src/config/tenants.js');
const { server } = await import('../src/index.js');

const origin = 'http://127.0.0.1:8099';

async function expectPage(pathname, expectedText, headers = {}) {
  const response = await fetch(`${origin}${pathname}`, {
    headers: { Connection: 'close', ...headers }
  });
  assert.equal(response.status, 200, `${pathname} should return 200`);
  assert.match(await response.text(), new RegExp(expectedText), `${pathname} should contain ${expectedText}`);
}

function requestWithHost(pathname, host) {
  return new Promise((resolve, reject) => {
    const request = http.get({
      hostname: '127.0.0.1',
      port: 8099,
      path: pathname,
      agent: false,
      headers: { Host: host, Connection: 'close' }
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    request.on('error', reject);
  });
}

try {
  await expectPage('/founder', 'Market data');
  await expectPage('/founder/chat', 'THEFOUNDERAI');
  await expectPage('/founder/robots', 'Robot arsenal');
  await expectPage('/founder/robots/gold-momentum', 'Gold Momentum');
  await expectPage('/founder/robots/martingale-trailing', 'Martingale Trailing');
  await expectPage('/founder/performance', 'Performance, with context');
  await expectPage('/founder/research', 'Ideas behind the systems');
  await expectPage('/founder/about', 'Build the process');
  assert.equal(getTenantByHostname('founder.local')?.id, 'founder');
  assert.equal(getTenantByHostname('founder.local:443')?.id, 'founder');
  const customDomainHome = await requestWithHost('/', 'founder.local');
  assert.equal(customDomainHome.status, 200);
  assert.match(customDomainHome.body, /Market data/);
  const customDomainChat = await requestWithHost('/chat', 'founder.local');
  assert.equal(customDomainChat.status, 200);
  assert.match(customDomainChat.body, /THEFOUNDERAI/);

  // Layanan berdiri sendiri: situs menjawab di root pada host mana pun
  // (URL Cloud Run, localhost), bukan hanya di FOUNDER_DOMAINS.
  await expectPage('/', 'Market data');
  await expectPage('/robots', 'Robot arsenal');
  await expectPage('/performance', 'Performance, with context');
  const plainHostHome = await requestWithHost('/', 'the-founder-abc123.a.run.app');
  assert.equal(plainHostHome.status, 200);
  assert.match(plainHostHome.body, /Market data/);

  // Health check JSON pindah ke /healthz (dan alias /health).
  for (const healthPath of ['/healthz', '/health']) {
    const health = await fetch(`${origin}${healthPath}`, { headers: { Connection: 'close' } });
    assert.equal(health.status, 200, `${healthPath} should return 200`);
    assert.equal((await health.json()).status, 'ok');
  }

  // Bot utama TerunaConnect tidak dilayani di sini.
  const mainBotWebhook = await fetch(`${origin}/webhook/telegram/main`, {
    method: 'POST',
    headers: { Connection: 'close', 'Content-Type': 'application/json' },
    body: JSON.stringify({ update_id: 1 })
  });
  assert.equal(mainBotWebhook.status, 404);

  // Slug kanonik tunggal: 'founder'. Varian 'the-founder' sengaja tidak
  // dilayani — pemindahan merek dilakukan tanpa jalur warisan.
  const removed = await fetch(`${origin}/chat/the-founder`, {
    headers: { Connection: 'close' },
    redirect: 'manual'
  });
  assert.equal(removed.status, 404);

  const legacyFounder = await fetch(`${origin}/chat/founder`, {
    headers: { Connection: 'close' },
    redirect: 'manual'
  });
  assert.equal(legacyFounder.status, 308);
  assert.equal(legacyFounder.headers.get('location'), '/founder/chat');

  const legacyFounderSlash = await fetch(`${origin}/chat/founder/`, {
    headers: { Connection: 'close' },
    redirect: 'manual'
  });
  assert.equal(legacyFounderSlash.status, 308);
  assert.equal(legacyFounderSlash.headers.get('location'), '/founder/chat');

  const models = await fetch(`${origin}/api/tenants/founder/models`, {
    headers: { Connection: 'close' }
  }).then((response) => response.json());
  assert.equal(models.success, true);
  assert.ok(models.models.length > 0);

  const protectedBrain = await fetch(`${origin}/api/tenants/founder/brain`, {
    headers: { Connection: 'close' }
  });
  assert.equal(protectedBrain.status, 401);

  console.log('The Founder tenant route smoke test passed.');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
  process.exit(process.exitCode || 0);
}
