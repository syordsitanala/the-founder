/**
 * ============================================================
 * test_live_stats_no_fabrication.mjs
 * Keputusan 12 Des 2026: /stats semua akun selalu live dari MT5, tanpa
 * angka dummy/karangan; rekap akun batal bila data live gagal; webhook
 * Telegram memulihkan diri lewat cron.
 * ============================================================
 *   A. summarizeLiveAccount — hanya angka yang dikirim MT5
 *   B. Teks kartu /stats — tanpa "Modal Awal", gagal = tanpa angka
 *   C. loadChatAccount — akun utama & akun kedua selalu tembak live
 *   D. Rekap harian/mingguan — tanpa $10,000 karangan, batal bila MT5 gagal
 *   E. ensureTelegramWebhooks — daftar ulang hanya bila perlu
 *
 * Tidak ada Telegram, bridge, Firestore, atau AI asli yang disentuh.
 *   node tests/test_live_stats_no_fabrication.mjs
 * ============================================================
 */
import assert from 'node:assert/strict';

// ---------- Lingkungan tiruan (sebelum modul aplikasi diimpor) ----------
process.env.NODE_ENV = 'production';
process.env.LOG_LEVEL = 'fatal';
process.env.AI_PROVIDER = 'deepseek';
process.env.DEEPSEEK_API_KEY = 'test-key';
process.env.TELEGRAM_SIGNAL_BOT_TOKEN = '1234567:TESTTOKENtesttokenTESTTOKENtesttoken12';
process.env.TELEGRAM_CHAT_ID = '777000111';
process.env.TELEGRAM_ADMIN_CHAT_ID = '777000111';
process.env.VM_BRIDGE_URL = 'https://bridge.test.local';
process.env.MT5_BRIDGE_TOKEN = 'bridge-token';
process.env.MT5_LOGIN = '11110001';
process.env.MT5_SERVER = 'TestBroker-Live';
process.env.FOUNDER_ADMIN_CHAT_ID = '-100';
process.env.DESK_PERF_FOREX_CHAT_ID = '-100;-300';
process.env.MT5_ORDER_NOTIFY_CHAT_ID = '-500';
process.env.MT5_ACC2_LOGIN = '22220002';
process.env.MT5_ACC2_BRIDGE_URL = 'https://bridge.test.local/acc2';
process.env.MT5_ACC2_BRIDGE_TOKEN = 'acc2-token';
process.env.MT5_ACC2_NOTIFY_CHAT_ID = '-400';
process.env.MT5_ACC2_MANUAL_TRADING_ENABLED = 'false';
delete process.env.K_SERVICE;

const stats = await import('../src/services/liveAccountStats.js');
const { __test: dispatcher } = await import('../src/services/telegramBotDispatcher.js');
const monitor = await import('../src/services/mt5OrderMonitorService.js');
const { ensureTelegramWebhooks } = await import('../src/services/telegramService.js');

let passed = 0;
async function ok(name, fn) {
  await fn();
  passed++;
  console.log(`  ✅ ${name}`);
}

const FETCHED = Date.UTC(2026, 11, 12, 15, 41, 5); // 22:41:05 WIB
const deal = (profit, swap = 0, commission = 0) => ({ ticket: Math.random(), symbol: 'XAUUSD.GK', profit, swap, commission, volume: 0.1 });
const live = (account, extra = {}) => ({ success: true, account: { login: '11110001', server: 'TestBroker-Live', ...account }, positions: [], pendingOrders: [], deals: [], ...extra });

// ============================================================
console.log('\nA. summarizeLiveAccount');
// ============================================================

await ok('deal lengkap: P/L bersih = profit + swap + komisi, hitung profit/rugi/impas', () => {
  const s = stats.summarizeLiveAccount(live(
    { balance: 10028.5, equity: 10028.5, closedTradesCount: 3, netProfit: 30 },
    { deals: [deal(50, -1), deal(-20, 0, -0.5), deal(0)] }
  ), { fetchedAtMs: FETCHED });
  assert.equal(s.ok, true);
  assert.equal(s.closed.pnl, 28.5);
  assert.equal(s.closed.includesCosts, true);
  assert.deepEqual([s.closed.wins, s.closed.losses, s.closed.breakevens], [1, 1, 1]);
  assert.equal(s.closed.winRatePct, 33.33);
});

await ok('daftar deal terpotong (50 dari 60): pakai netProfit bridge + tandai tanpa swap/komisi', () => {
  const deals = Array.from({ length: 50 }, () => deal(1));
  const s = stats.summarizeLiveAccount(live({ balance: 1, equity: 1, closedTradesCount: 60, netProfit: 42.42, winRate: 55 }, { deals }));
  assert.equal(s.closed.pnl, 42.42);
  assert.equal(s.closed.includesCosts, false);
  assert.equal(s.closed.count, 60);
  assert.equal(s.closed.winRatePct, 55);
});

await ok('closedTradesCount tidak dikirim = tidak diketahui, BUKAN nol', () => {
  const s = stats.summarizeLiveAccount(live({ balance: 10012.5, equity: 10020.1, netProfit: 12.5, winRate: 60 }));
  assert.equal(s.closed.count, null);
  assert.equal(s.closed.pnl, 12.5);
  const text = stats.buildLiveStatsText(s, {});
  assert.match(text, /\+\$12\.50/);
  assert.doesNotMatch(text, /belum ada transaksi tertutup/);
});

await ok('saldo null ditolak (null tidak pernah dianggap $0)', () => {
  const s = stats.summarizeLiveAccount(live({ balance: null, equity: 10 }));
  assert.equal(s.ok, false);
  assert.match(s.error, /saldo atau ekuitas/);
});

await ok('bridge gagal / terminal putus / akun lain → ditolak dengan sebab', () => {
  assert.match(stats.summarizeLiveAccount({ success: false, error: 'MT5 initialize failed' }).error, /initialize failed/);
  assert.match(stats.summarizeLiveAccount(live({ balance: 1, equity: 1, connected: false })).error, /tidak terhubung ke server broker/);
  const wrong = stats.summarizeLiveAccount(live({ login: '99990009', balance: 1, equity: 1 }), { expectedLogin: '11110001' });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /#99990009.*#11110001/);
});

await ok('P/L berjalan: pakai floatingProfit MT5; tanpa itu equity − balance', () => {
  assert.equal(stats.summarizeLiveAccount(live({ balance: 100, equity: 90, floatingProfit: -9.5 })).floatingPnl, -9.5);
  assert.equal(stats.summarizeLiveAccount(live({ balance: 100, equity: 90 })).floatingPnl, -10);
});

// ============================================================
console.log('\nB. Teks kartu /stats');
// ============================================================

const SNAP = stats.summarizeLiveAccount(live(
  { balance: 9890.94, equity: 9890.94, floatingProfit: 0, closedTradesCount: 2, netProfit: -108.06, initialDeposit: 9999 },
  { deals: [deal(-54.99), deal(-53.07, -1)] }
), { fetchedAtMs: FETCHED });

await ok('kartu sukses: saldo, ekuitas, P/L, win rate, jam WIB — tanpa Modal Awal/ROI', () => {
  const text = stats.buildLiveStatsText(SNAP, { identity: { login: '11110001', server: 'TestBroker-Live' } });
  assert.match(text, /Akun #11110001 • Server TestBroker-Live/);
  assert.match(text, /Saldo:<\/b> <b>\$9,890\.94/);
  assert.match(text, /Ekuitas \(Equity\):<\/b> <b>\$9,890\.94/);
  assert.match(text, /P\/L Transaksi Tertutup:<\/b> 🔴 <b>-\$109\.06<\/b> <i>\(2 transaksi\)/);
  assert.match(text, /Win Rate:<\/b> 🎯 <b>0\.00%<\/b> <i>\(0 profit · 2 rugi\)/);
  assert.match(text, /Data live dari MetaTrader 5 • 12 Des 2026, 22:41:05 WIB/);
  assert.doesNotMatch(text, /Modal Awal|9,999|ROI/);
});

await ok('kartu gagal: sebab disebut, tidak ada satu pun angka uang', () => {
  const text = stats.buildLiveStatsText(null, { identity: { login: '11110001', server: null }, error: 'bridge MT5 tidak menjawab dalam batas waktu' });
  assert.match(text, /tidak menjawab dalam batas waktu/);
  assert.match(text, /Tidak ada angka cadangan/);
  assert.doesNotMatch(text, /\$\d/);
});

await ok('akun kedua: tanpa rujukan Web Terminal/Portal akun utama', () => {
  assert.doesNotMatch(stats.buildLiveStatsText(SNAP, { isSecondary: true }), /Web Terminal/);
});

await ok('jam WIB diformat tetap', () => {
  assert.equal(stats.formatWibTimestamp(FETCHED), '12 Des 2026, 22:41:05 WIB');
});

// ============================================================
console.log('\nC. loadChatAccount — selalu live');
// ============================================================

const investorCtx = dispatcher.buildRequestContext({ id: -300, type: 'supergroup' }, { id: 5550002 });
const acc2Ctx = dispatcher.buildRequestContext({ id: -400, type: 'supergroup' }, { id: 5550002 });

await ok('akun utama: angka dari panggilan live MT5, bukan cache', async () => {
  let calls = 0;
  const loaded = await dispatcher.loadChatAccount(investorCtx, {
    fetchPrimaryLive: async () => { calls++; return live({ balance: 9890.94, equity: 9890.94, closedTradesCount: 0 }); },
    nowMs: () => FETCHED
  });
  assert.equal(calls, 1);
  assert.equal(loaded.error, null);
  assert.equal(loaded.account.balance, 9890.94);
  const { repText } = dispatcher.formatTrackRecordCard(loaded.account, { chatType: 'supergroup', identity: loaded.identity, error: loaded.error });
  assert.match(repText, /\$9,890\.94/);
  assert.doesNotMatch(repText, /Modal Awal/);
});

await ok('akun utama: bridge timeout → tanpa angka, sebab manusiawi', async () => {
  const err = Object.assign(new Error('timeout of 45000ms exceeded'), { code: 'ECONNABORTED' });
  const loaded = await dispatcher.loadChatAccount(investorCtx, { fetchPrimaryLive: async () => { throw err; } });
  assert.equal(loaded.account, null);
  assert.equal(loaded.error, 'bridge MT5 tidak menjawab dalam batas waktu');
  const { repText } = dispatcher.formatTrackRecordCard(loaded.account, { chatType: 'supergroup', identity: loaded.identity, error: loaded.error });
  assert.doesNotMatch(repText, /\$\d/);
});

await ok('akun utama: bridge melayani akun lain → ditolak', async () => {
  const loaded = await dispatcher.loadChatAccount(investorCtx, { fetchPrimaryLive: async () => live({ login: '99990009', balance: 1, equity: 1 }) });
  assert.equal(loaded.account, null);
  assert.match(loaded.error, /#99990009/);
});

await ok('akun kedua: getLive({force:true}) — cache dilewati', async () => {
  let forced = null;
  const loaded = await dispatcher.loadChatAccount(acc2Ctx, {
    getSecondaryConfig: () => ({ isConfigured: true, problems: [] }),
    getSecondaryClient: () => ({ getLive: async (o) => { forced = o?.force; return live({ login: '22220002', balance: 10000, equity: 10000, closedTradesCount: 0 }); } }),
    nowMs: () => FETCHED
  });
  assert.equal(forced, true);
  assert.equal(loaded.account.balance, 10000);
  assert.equal(loaded.account.closed.count, 0);
});

await ok('akun kedua: bridge gagal → sebab dari klien, tanpa angka', async () => {
  const loaded = await dispatcher.loadChatAccount(acc2Ctx, {
    getSecondaryConfig: () => ({ isConfigured: true, problems: [] }),
    getSecondaryClient: () => ({ getLive: async () => { throw new Error('Bridge akun #22220002 gagal: HTTP 502'); } })
  });
  assert.equal(loaded.account, null);
  assert.match(loaded.error, /HTTP 502/);
});

// ============================================================
console.log('\nD. Rekap akun — tanpa angka karangan');
// ============================================================

const recapOpts = (extra) => ({ force: true, chatIds: ['-500'], ...extra });

await ok('MT5 gagal → rekap DIBATALKAN, tidak ada pesan terkirim', async () => {
  const sent = [];
  const r = await monitor.sendAutoTradingAccountRecap('WEEKLY', null, recapOpts({
    liveFetcher: async () => { throw new Error('timeout'); },
    customSender: async (cid, html) => sent.push(html)
  }));
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'MT5_LIVE_UNAVAILABLE');
  assert.equal(sent.length, 0);
});

await ok('payload tanpa saldo / success:false → dibatalkan', async () => {
  const sent = [];
  const sender = async (cid, html) => sent.push(html);
  const r1 = await monitor.sendAutoTradingAccountRecap('DAILY', null, recapOpts({ mockLive: { success: false, error: 'x' }, customSender: sender }));
  const r2 = await monitor.sendAutoTradingAccountRecap('DAILY', null, recapOpts({ mockLive: live({ balance: null, equity: null }), customSender: sender }));
  assert.equal(r1.sent, false);
  assert.equal(r2.sent, false);
  assert.equal(sent.length, 0);
});

await ok('rekap mingguan dengan data asli: saldo asli, tanpa Modal Awal', async () => {
  const sent = [];
  const r = await monitor.sendAutoTradingAccountRecap('WEEKLY', null, recapOpts({
    mockLive: live({ balance: 9890.94, equity: 9890.94, initialDeposit: 9999 }),
    customSender: async (cid, html) => sent.push(html)
  }));
  assert.equal(r.sent, true);
  assert.match(sent[0], /Saldo Saat Ini:<\/b> <b>\$9,890\.94/);
  assert.doesNotMatch(sent[0], /Modal Awal|\$9,999|\$10,000\.00/);
});

await ok('formatter dipanggil tanpa data: "—", bukan $10,000.00', () => {
  const weekly = monitor.formatAutoTradingWeeklyRecap({ account: {} });
  const daily = monitor.formatAutoTradingDailyRecap({ account: {} });
  for (const html of [weekly, daily]) {
    assert.doesNotMatch(html, /\$10,000\.00|NaN/);
    assert.match(html, /—/);
  }
});

// ============================================================
console.log('\nE. ensureTelegramWebhooks');
// ============================================================

const TARGETS = [
  { key: 'signal', token: 't1', url: 'https://bot.test/webhook/telegram/signal' },
  { key: 'main', token: 't2', url: 'https://bot.test/webhook/telegram/main' }
];
const CR_ENV = { K_SERVICE: 'terunaconnectbot', TELEGRAM_WEBHOOK_SECRET: 'sek' };
const NOW = Date.UTC(2026, 11, 12, 16, 0, 0);

function hooks(infoByToken, setResult = { success: true, detail: 'Webhook was set' }) {
  const sets = [];
  return {
    sets,
    deps: {
      env: CR_ENV,
      targets: TARGETS,
      nowMs: NOW,
      getInfo: async (token) => infoByToken[token],
      setWebhook: async (url, token, secret) => { sets.push({ url, token, secret }); return setResult; }
    }
  };
}

await ok('keduanya sehat → tidak ada setWebhook', async () => {
  const h = hooks({ t1: { url: TARGETS[0].url, pending_update_count: 0 }, t2: { url: TARGETS[1].url, pending_update_count: 2 } });
  const r = await ensureTelegramWebhooks(h.deps);
  assert.deepEqual([r.signal.status, r.main.status], ['OK', 'OK']);
  assert.equal(h.sets.length, 0);
});

await ok('url kosong (token baru di-revoke) / url lain → daftar ulang dengan secret', async () => {
  const h = hooks({ t1: { url: '' }, t2: { url: 'https://lain.test/hook' } });
  const r = await ensureTelegramWebhooks(h.deps);
  assert.deepEqual([r.signal.reason, r.main.reason], ['URL_EMPTY', 'URL_MISMATCH']);
  assert.deepEqual(h.sets, [
    { url: TARGETS[0].url, token: 't1', secret: 'sek' },
    { url: TARGETS[1].url, token: 't2', secret: 'sek' }
  ]);
});

await ok('401 dari kita ≤30 menit lalu → daftar ulang; 401 lama → dibiarkan', async () => {
  const fresh = { url: TARGETS[0].url, last_error_date: (NOW - 5 * 60e3) / 1000, last_error_message: 'Wrong response from the webhook: 401 Unauthorized' };
  const old = { url: TARGETS[1].url, last_error_date: (NOW - 2 * 3600e3) / 1000, last_error_message: 'Wrong response from the webhook: 401 Unauthorized' };
  const h = hooks({ t1: fresh, t2: old });
  const r = await ensureTelegramWebhooks(h.deps);
  assert.equal(r.signal.reason, 'RECENT_401');
  assert.equal(r.main.status, 'OK');
  assert.equal(h.sets.length, 1);
});

await ok('di luar Cloud Run / dimatikan → tidak menyentuh Telegram', async () => {
  const explode = async () => { throw new Error('tidak boleh dipanggil'); };
  const local = await ensureTelegramWebhooks({ env: { TELEGRAM_WEBHOOK_SECRET: 'sek' }, targets: TARGETS, getInfo: explode, setWebhook: explode });
  const off = await ensureTelegramWebhooks({ env: { ...CR_ENV, AUTO_REGISTER_TELEGRAM_WEBHOOK: 'false' }, targets: TARGETS, getInfo: explode, setWebhook: explode });
  assert.equal(local.skipped, 'NOT_CLOUD_RUN');
  assert.equal(off.skipped, 'DISABLED');
});

await ok('getWebhookInfo gagal / setWebhook gagal → dilaporkan, tidak melempar', async () => {
  const h = hooks({ t1: { ok: false, error: 'Unauthorized' }, t2: { url: '' } }, { success: false, detail: 'Bad Request' });
  const r = await ensureTelegramWebhooks(h.deps);
  assert.equal(r.signal.status, 'INFO_FAILED');
  assert.equal(r.main.status, 'REREGISTER_FAILED');
  assert.equal(r.main.detail, 'Bad Request');
});

// ============================================================
console.log('\nF. Modal asli dari bridge baru (deal BALANCE)');
// ============================================================

const FUNDED = (acc) => live(
  { balance: 9890.94, equity: 9890.94, closedTradesCount: 2, netProfit: -108.06, ...acc },
  { deals: [deal(-54.99), deal(-53.07)] }
);

await ok('setoran asli → Modal, Total P/L & %, biaya non-trading; saldo cocok', () => {
  const s = stats.summarizeLiveAccount(FUNDED({ totalDeposits: 10000, totalWithdrawals: 0, netDeposits: 10000, tradingNetPnl: -108.06, nonTradeAdjustments: -1 }), { fetchedAtMs: FETCHED });
  assert.equal(s.funding.totalPnl, -109.06);
  assert.equal(s.funding.totalPnlPct, -1.09);
  assert.equal(s.funding.unexplained, null);
  assert.equal(s.closed.pnl, -108.06);
  const text = stats.buildLiveStatsText(s, {});
  assert.match(text, /Modal \(setoran bersih\):<\/b> <b>\$10,000\.00<\/b>\n/);
  assert.match(text, /Total P\/L:<\/b> 🔴 <b>-\$109\.06 \(-1\.09%\)<\/b>/);
  assert.match(text, /Biaya\/penyesuaian non-trading:<\/b> -\$1\.00/);
  assert.doesNotMatch(text, /selisih/);
});

await ok('komisi entry ikut: P/L tertutup memakai tradingNetPnl bridge', () => {
  const s = stats.summarizeLiveAccount(FUNDED({ netDeposits: 10000, totalDeposits: 10000, totalWithdrawals: 0, tradingNetPnl: -109.06, nonTradeAdjustments: 0 }));
  assert.equal(s.closed.pnl, -109.06);
  assert.equal(s.closed.includesCosts, true);
  assert.doesNotMatch(stats.buildLiveStatsText(s, {}), /non-trading/);
});

await ok('saldo tidak cocok dengan riwayat → selisih disebut terus terang', () => {
  const s = stats.summarizeLiveAccount(FUNDED({ netDeposits: 10000, totalDeposits: 10000, totalWithdrawals: 0, tradingNetPnl: -100, nonTradeAdjustments: 0 }));
  assert.equal(s.funding.unexplained, -9.06);
  assert.match(stats.buildLiveStatsText(s, {}), /selisih -\$9\.06 antara saldo dan riwayat MT5/);
});

await ok('ada penarikan → rincian setor & tarik', () => {
  const s = stats.summarizeLiveAccount(FUNDED({ netDeposits: 9800, totalDeposits: 10000, totalWithdrawals: 200, tradingNetPnl: 90.94, nonTradeAdjustments: 0 }));
  assert.match(stats.buildLiveStatsText(s, {}), /Modal \(setoran bersih\):<\/b> <b>\$9,800\.00<\/b> <i>\(setor \$10,000\.00, tarik \$200\.00\)/);
});

await ok('bridge lama / setoran tidak ketemu (null) → tanpa baris Modal', () => {
  const s = stats.summarizeLiveAccount(FUNDED({ netDeposits: null, initialDeposit: 9999 }));
  assert.equal(s.funding, null);
  assert.doesNotMatch(stats.buildLiveStatsText(s, {}), /Modal|Total P\/L/);
});

await ok('rekap mingguan: pertumbuhan hanya bila setoran asli ada', () => {
  const withFunding = monitor.formatAutoTradingWeeklyRecap({ account: { balance: 9890.94, equity: 9890.94, netDeposits: 10000 } });
  assert.match(withFunding, /Modal \(setoran bersih MT5\):<\/b> \$10,000\.00 → <b>Equity:<\/b> <b>\$9,890\.94<\/b> \(-1\.09%\)/);
  const without = monitor.formatAutoTradingWeeklyRecap({ account: { balance: 9890.94, equity: 9890.94, initialDeposit: 9999 } });
  assert.doesNotMatch(without, /Modal/);
});

console.log(`\n✅ ${passed} uji lulus`);
process.exit(0);
