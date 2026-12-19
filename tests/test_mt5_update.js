import { updateAccountCredentials, getAccountByLogin } from '../src/services/mt5Service.js';
import { getActiveMt5Account } from '../src/config/mt5Account.js';

async function runTest() {
  const active = getActiveMt5Account();
  console.log(`=== TEST UPDATE CREDENTIALS untuk #${active.login} ===`);

  const login = active.login;
  const newPassword = active.password;

  if (!newPassword) {
    console.error('Lewati: password belum diset. Isi MT5_PASSWORD / ROBOFOREX_PASSWORD di env.');
    return;
  }
  
  // Update credentials and verify
  const verifyResult = await updateAccountCredentials(login, newPassword);
  console.log('\n--- VERIFY RESULT ---');
  console.log(JSON.stringify(verifyResult, null, 2));
  
  // Get full account details
  const account = await getAccountByLogin(login);
  console.log('\n--- ACCOUNT DATA RETRIEVED ---');
  console.log('Login:', account.login);
  console.log('Server:', account.server);
  console.log('Broker:', account.broker);
  console.log('Account Type:', account.accountType);
  console.log('Access Level:', account.accessLevel);
  console.log('Status:', account.status);
  console.log('Auth Status:', account.authStatus);
  console.log('Currency:', account.currency);
  console.log('Leverage:', account.leverage);
  console.log('Balance:', account.balance);
  console.log('Equity:', account.equity);
  console.log('Free Margin:', account.freeMargin);
  console.log('Initial Deposit:', account.initialDeposit);
  console.log('Net Profit:', account.netProfit);
  console.log('Win Rate:', account.winRate + '%');
  console.log('Total Closed Trades in History:', account.tradeHistory?.length);
  console.log('\n--- LATEST 3 TRADES ---');
  console.log(account.tradeHistory?.slice(0, 3));
  console.log('\n--- STRATEGY TESTER AUDIT REPORT METRICS ---');
  console.log('History Quality:', account.report?.historyQualityLabel);
  console.log('Bars:', account.report?.bars);
  console.log('Ticks:', account.report?.ticks);
  console.log('Total Trades:', account.report?.totalTrades);
  console.log('Total Deals:', account.report?.totalDeals);
  console.log('Profit Factor:', account.report?.profitFactor);
  console.log('Sharpe Ratio:', account.report?.sharpeRatio);
  console.log('Recovery Factor:', account.report?.recoveryFactor);
  console.log('Max Balance Drawdown:', account.report?.maxBalanceDrawdownPercent + '%');
  console.log('\n--- TERMINAL JOURNAL LOGS ---');
  account.journalLogs?.forEach((log) => console.log(log));

  console.log('\n=== TEST COMPLETED SUCCESSFULLY ===');
}

runTest().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
