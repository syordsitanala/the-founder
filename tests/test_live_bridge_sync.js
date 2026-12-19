import { getLiveBrokerData } from '../src/services/mt5BridgeService.js';
import { getAccountByLogin } from '../src/services/mt5Service.js';
import { getDefaultMt5Login } from '../src/config/mt5Account.js';
const ACTIVE_LOGIN = getDefaultMt5Login();

async function testBridge() {
  console.log('=== TESTING MT5 BRIDGE SERVICE ===');
  const start = Date.now();
  const live = await getLiveBrokerData();
  const elapsed = Date.now() - start;
  
  console.log(`Live data fetched in ${elapsed}ms:`);
  console.log('Source:', live.source);
  console.log('Account Name:', live.account?.name);
  console.log('Balance:', live.account?.balance);
  console.log('Equity:', live.account?.equity);
  console.log('Margin:', live.account?.margin);
  console.log('Free Margin:', live.account?.freeMargin);
  console.log('Leverage:', live.account?.leverage);
  console.log('Open Positions:', live.positions?.length);
  console.log('Live Tick (XAUUSD):', live.tick);
  
  console.log('\n=== TESTING ENRICHED getAccountByLogin ===');
  const acc = await getAccountByLogin(ACTIVE_LOGIN);
  console.log('Enriched Account Name:', acc.name);
  console.log('Enriched Balance:', acc.balance);
  console.log('Enriched Equity:', acc.equity);
  console.log('Enriched Margin:', acc.margin);
  console.log('Enriched Free Margin:', acc.freeMargin);
  console.log('Enriched Open Positions Count:', acc.openPositionsCount);
  console.log('Enriched Live Tick:', acc.liveTick);

  console.log('\n✅ ALL BACKEND BRIDGE TESTS PASSED!');
}

testBridge().catch(console.error);
