import assert from 'node:assert/strict';
import { getDefaultMt5Login, getActiveMt5Account } from '../src/config/mt5Account.js';
const ACTIVE_LOGIN = getDefaultMt5Login();
const ACTIVE_NAME = getActiveMt5Account().name;

process.env.PORT = '8098';

const { server } = await import('../src/index.js');
const origin = 'http://127.0.0.1:8098';

async function runTests() {
  console.log('=== RUNNING END-TO-END SYSTEM TESTS ===\n');

  // 1. Test GET /founder/terminal page returns 200 and contains new live elements
  console.log('1. Testing GET /founder/terminal UI page...');
  const pageRes = await fetch(`${origin}/founder/terminal`);
  assert.equal(pageRes.status, 200, 'Page /founder/terminal should return 200');
  const pageHtml = await pageRes.text();
  assert.ok(pageHtml.includes('POSISI TERBUKA AKTIF (LIVE BROKER TRADES)'), 'Page should include Live Open Positions panel');
  assert.ok(pageHtml.includes('ticker-quote-gold'), 'Page should include Live Gold Quote widget');
  assert.ok(pageHtml.includes(ACTIVE_NAME), `Page should include ${ACTIVE_NAME} as account owner`);
  console.log('✅ UI page verification passed!');

  // 2. Test GET /api/tenants/founder/mt5/live endpoint
  console.log('\n2. Testing GET /api/tenants/founder/mt5/live endpoint...');
  const liveRes = await fetch(`${origin}/api/tenants/founder/mt5/live`);
  assert.equal(liveRes.status, 200, 'Live endpoint should return 200');
  const liveData = await liveRes.json();
  assert.equal(liveData.success, true, 'Live response should be success: true');
  assert.equal(liveData.source, 'PHYSICAL_BROKER_MT5', 'Source should be PHYSICAL_BROKER_MT5');
  assert.equal(liveData.account.login, ACTIVE_LOGIN, `Account login should be ${ACTIVE_LOGIN}`);
  assert.equal(liveData.account.name, ACTIVE_NAME, `Account owner should be ${ACTIVE_NAME}`);
  assert.equal(liveData.account.server, 'RoboForex-Pro', 'Server should be RoboForex-Pro');
  assert.ok(liveData.account.balance > 0, 'Balance should be positive');
  assert.ok(liveData.positions.length > 0, 'Positions should include active trade');
  console.log('Live Account Data:', {
    login: liveData.account.login,
    name: liveData.account.name,
    balance: liveData.account.balance,
    equity: liveData.account.equity,
    margin: liveData.account.margin,
    freeMargin: liveData.account.freeMargin,
    leverage: liveData.account.leverage,
    openPositionsCount: liveData.positions.length,
    activeTicket: liveData.positions[0].ticket,
    activeTrade: `${liveData.positions[0].type} ${liveData.positions[0].volume} ${liveData.positions[0].symbol}`,
    liveProfit: liveData.positions[0].profit,
    liveTick: liveData.tick
  });
  console.log('✅ Live broker endpoint verification passed!');

  // 3. Test GET /api/tenants/founder/mt5/accounts/akun aktif endpoint
  console.log(`\n3. Testing GET /api/tenants/founder/mt5/accounts/${ACTIVE_LOGIN} endpoint...`);
  const accRes = await fetch(`${origin}/api/tenants/founder/mt5/accounts/${ACTIVE_LOGIN}`);
  assert.equal(accRes.status, 200, 'Account endpoint should return 200');
  const accData = await accRes.json();
  assert.equal(accData.success, true, 'Account response should be success: true');
  assert.equal(accData.account.name, ACTIVE_NAME, `Account name should be ${ACTIVE_NAME}`);
  assert.equal(accData.account.status, 'CONNECTED', 'Status should be CONNECTED');
  assert.equal(accData.account.authStatus, 'AUTHORIZED', 'Auth status should be AUTHORIZED');
  assert.ok(accData.account.openPositions.length > 0, 'Account should have open positions attached');
  console.log('✅ Account retrieval with live bridge enrichment passed!');

  console.log('\n🎉 ALL SYSTEM TESTS PASSED SUCCESSFULLY!');
}

try {
  await runTests();
} catch (err) {
  console.error('❌ Test failed:', err);
  process.exitCode = 1;
} finally {
  server.close();
  server.closeAllConnections?.();
  process.exit(process.exitCode || 0);
}
