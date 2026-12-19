/**
 * ============================================================
 * test_group_commands_event_brief.mjs
 * Perintah grup per akun, /analisa khusus admin, Event Brief, /kalender,
 * briefing berbasis kalender, cadangan kalender.
 * ============================================================
 *   A. Modul murni: commandGuard, chatAccounts, macroCalendar,
 *      macroEventHistory, eventReactionStats, numberGuard
 *   B. Event Brief dengan data tiruan: kartu, narasi lolos/dibuang
 *   C. Briefing: jam nyata, akun milik chat, agenda FOMC, tanpa klaim mati
 *   D. Dispatcher end-to-end lewat axios tiruan (Telegram, bridge,
 *      kalender, AI): /help, /stats, /analisa, /technical, /kalender,
 *      perintah tak dikenal, chat bebas di grup, konsol admin di grup
 *   E. Cadangan kalender: salinan minggu lalu ditolak
 *
 * Tidak ada Telegram, broker, Firestore, atau AI asli yang disentuh.
 *   node tests/test_group_commands_event_brief.mjs
 * ============================================================
 */

import assert from 'node:assert/strict';
import axios from 'axios';

// ---------- Lingkungan tiruan (sebelum modul aplikasi diimpor) ----------
process.env.NODE_ENV = 'production';
process.env.LOG_LEVEL = 'fatal';
process.env.AI_PROVIDER = 'deepseek';
process.env.DEEPSEEK_API_KEY = 'test-key';
process.env.TELEGRAM_SIGNAL_BOT_TOKEN = '1234567:TESTTOKENtesttokenTESTTOKENtesttoken12';
process.env.TELEGRAM_SIGNAL_BOT_USERNAME = 'TestTimmyBot';
process.env.TELEGRAM_CHAT_ID = '777000111';
process.env.TELEGRAM_ADMIN_CHAT_ID = '777000111';
process.env.VM_BRIDGE_URL = 'https://bridge.test.local';
process.env.MT5_BRIDGE_TOKEN = 'bridge-token';
process.env.MT5_LOGIN = '11110001';
process.env.MT5_SERVER = 'TestBroker-Live';
process.env.GOLD_SYMBOL = 'XAUUSD.GK';
process.env.FOUNDER_ADMIN_CHAT_ID = '-100';
process.env.GOLD_REPORT_CHAT_ID = '-100;-200';
process.env.FOREX_REPORT_CHAT_ID = '-100;-300';
process.env.DESK_PERF_GOLD_CHAT_ID = '-100;-200';
process.env.DESK_PERF_FOREX_CHAT_ID = '-100;-300';
process.env.MT5_ORDER_NOTIFY_CHAT_ID = '-500';
process.env.MT5_ACC2_LOGIN = '22220002';
process.env.MT5_ACC2_BRIDGE_URL = 'https://bridge.test.local/acc2';
process.env.MT5_ACC2_BRIDGE_TOKEN = 'acc2-token';
process.env.MT5_ACC2_NOTIFY_CHAT_ID = '-400';
process.env.MT5_ACC2_MANUAL_TRADING_ENABLED = 'false';

const ADMIN_USER = 777000111; // whitelist (MASTER_CHAT_ID)
const GROUP_ADMIN_USER = 5550001; // admin grup investor, bukan whitelist bot
const MEMBER_USER = 5550002;
const INVESTOR_FOREX = -300;
const ACC2_GROUP = -400;
const ADMIN_GROUP = -100;

// ---------- Data pasar tiruan ----------
const H4 = 4 * 3600e3;
const D1 = 24 * 3600e3;
const NOW = Date.now();
const SERVER_OFFSET_MS = (() => {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Athens', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const p = Object.fromEntries(dtf.formatToParts(new Date(NOW)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(NOW / 60000) * 60000;
})();

const { getFomcStatementReleases, timeZoneOffsetMinutes } = await import('../src/config/macroEventHistory.js');
const releaseServerMs = getFomcStatementReleases().map((r) => r.utcMs + timeZoneOffsetMinutes(r.utcMs, 'Europe/Athens') * 60000);

function makeBars(barMs, count, baseRange, spikeRange) {
  const serverNow = NOW + SERVER_OFFSET_MS;
  const lastOpen = Math.floor(serverNow / barMs) * barMs;
  const bars = [];
  for (let i = count - 1; i >= 0; i--) {
    const t = lastOpen - i * barMs;
    const mid = 3760 + 25 * Math.sin(t / (barMs * 9));
    const spiked = releaseServerMs.some((s) => s >= t && s < t + barMs);
    const r = spiked ? spikeRange : baseRange;
    bars.push({ time: Math.floor(t / 1000), open: mid - r * 0.2, high: mid + r / 2, low: mid - r / 2, close: mid + (spiked ? -r * 0.3 : r * 0.1), tick_volume: 100 });
  }
  return bars;
}
const CANDLES = {
  H4: makeBars(H4, 1000, 20, 70),
  D1: makeBars(D1, 1000, 100, 160),
  M15: makeBars(15 * 60e3, 30, 4, 4),
  H1: makeBars(3600e3, 400, 10, 10)
};

const iso = (ms) => new Date(ms).toISOString();
const FOMC_AT = NOW + 6 * 3600e3;
const CALENDAR = [
  { title: 'Official Cash Rate', country: 'NZD', date: iso(NOW - 10 * 3600e3), impact: 'High', forecast: '3.00%', previous: '2.75%' },
  { title: 'Federal Funds Rate', country: 'USD', date: iso(FOMC_AT), impact: 'High', forecast: '4.25%', previous: '4.00%' },
  { title: 'FOMC Statement', country: 'USD', date: iso(FOMC_AT), impact: 'High', forecast: '', previous: '' },
  { title: 'FOMC Economic Projections', country: 'USD', date: iso(FOMC_AT), impact: 'High', forecast: '', previous: '' },
  { title: 'FOMC Press Conference', country: 'USD', date: iso(FOMC_AT + 30 * 60e3), impact: 'High', forecast: '', previous: '' },
  { title: 'CPI y/y', country: 'USD', date: iso(FOMC_AT + 18.5 * 3600e3), impact: 'High', forecast: '3.7%', previous: '3.7%' },
  { title: 'Crude Oil Inventories', country: 'USD', date: iso(NOW + 2 * 3600e3), impact: 'Medium', forecast: '', previous: '' }
];

// ---------- axios tiruan ----------
const calls = { telegram: [], llm: [], bridge: [], chatMember: [] };
let nextMessageId = 1000;
let llmReply = 'Menjelang FOMC, harga bergerak dalam rentang hari ini. Konsensus 4.25% dari 4.00%. Waspadai spread melebar di sekitar jam rilis.';
const chatMemberStatus = new Map([[`${INVESTOR_FOREX}:${GROUP_ADMIN_USER}`, 'administrator'], [`${INVESTOR_FOREX}:${MEMBER_USER}`, 'member']]);

const LIVE_PRIMARY = {
  success: true,
  account: { login: '11110001', server: 'TestBroker-Live', balance: 9945.93, equity: 9945.58, initialDeposit: 9999, netProfit: -53.07, winRate: 53.4 },
  positions: [{ ticket: 1, symbol: 'XAUUSD.GK', profit: -0.35 }],
  tick: { symbol: 'XAUUSD.GK', bid: 3771.64, ask: 3771.91, time: NOW }
};
const LIVE_ACC2 = {
  success: true,
  account: { login: '22220002', server: 'TestBroker-Live', balance: 10012.5, equity: 10020.1, initialDeposit: 10000, netProfit: 12.5, winRate: 60 },
  positions: [],
  pendingOrders: [],
  deals: []
};

axios.get = async (url, cfg = {}) => {
  const u = String(url);
  if (u.includes('/getChatMember')) {
    const key = `${cfg.params?.chat_id}:${cfg.params?.user_id}`;
    calls.chatMember.push(key);
    return { data: { ok: true, result: { status: chatMemberStatus.get(key) || 'member' } } };
  }
  if (u.includes('faireconomy')) return { data: CALENDAR };
  if (u.startsWith('https://bridge.test.local/acc2/api/mt5/live')) {
    calls.bridge.push('acc2-live');
    return { data: LIVE_ACC2 };
  }
  if (u.startsWith('https://bridge.test.local/api/mt5/live')) {
    calls.bridge.push('live');
    return { data: LIVE_PRIMARY };
  }
  if (u.startsWith('https://bridge.test.local/api/mt5/candles')) {
    const tf = String(cfg.params?.timeframe || 'M15').toUpperCase();
    calls.bridge.push(`candles:${tf}`);
    const bars = (CANDLES[tf] || CANDLES.M15).slice(-Math.min(Number(cfg.params?.count) || 300, 1000));
    return { data: { success: true, symbol: cfg.params?.symbol, timeframe: tf, source: 'MT5_LIVE', candles: bars } };
  }
  throw new Error(`GET tak terduga di test: ${u}`);
};

axios.post = async (url, payload = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.telegram.org/')) {
    const method = u.split('/').pop();
    calls.telegram.push({ method, payload });
    return { data: { ok: true, result: { message_id: nextMessageId++, chat: { id: payload.chat_id } } } };
  }
  if (/deepseek/i.test(u)) {
    calls.llm.push(payload);
    return { data: { choices: [{ message: { content: llmReply } }], usage: { prompt_tokens: 10, completion_tokens: 10 } } };
  }
  throw new Error(`POST tak terduga di test: ${u}`);
};

// ---------- Modul aplikasi ----------
const guard = await import('../src/services/commandGuard.js');
const chatAccounts = await import('../src/config/chatAccounts.js');
const cal = await import('../src/services/macroCalendarService.js');
const stats = await import('../src/services/eventReactionStats.js');
const numberGuard = await import('../src/services/numberGuard.js');
const eventBrief = await import('../src/services/eventBriefService.js');
const briefing = await import('../src/services/morningBriefingService.js');
const economicNews = await import('../src/services/economicNewsService.js');
const dispatcherMod = await import('../src/services/telegramBotDispatcher.js');
const dispatcher = dispatcherMod.default;

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ❌ ${name}\n     ${err.stack?.split('\n').slice(0, 4).join('\n     ')}`);
  }
}

const RECIPE = /\b(rsi|adx|ema\d*|ma\s?\d{2,3}|moving average|atr|vwap|fibonacci|order block|skor|score)\b/i;

// ============================================================
console.log('\nA. Modul murni');
// ============================================================

await test('parseBotCommand: @bot ini dinormalkan, @bot lain ditandai', () => {
  const a = guard.parseBotCommand('/analisa@TestTimmyBot gimana fomc', 'TestTimmyBot');
  assert.equal(a.command, '/analisa');
  assert.equal(a.args, 'gimana fomc');
  assert.equal(a.addressedToOther, false);
  assert.equal(guard.normalizeCommandText(a, ''), '/analisa gimana fomc');
  assert.equal(guard.parseBotCommand('/help@OtherBot', 'TestTimmyBot').addressedToOther, true);
  assert.equal(guard.parseBotCommand('halo bot', 'TestTimmyBot').isCommand, false);
  assert.equal(guard.parseBotCommand('/HELP', '').command, '/help');
});

await test('rate limiter: batas per jendela', () => {
  const rl = guard.createRateLimiter();
  assert.equal(rl.take('k', 2, 1000, 0).ok, true);
  assert.equal(rl.take('k', 2, 1000, 10).ok, true);
  const third = rl.take('k', 2, 1000, 20);
  assert.equal(third.ok, false);
  assert.equal(third.retryInMs, 980);
  assert.equal(rl.take('k', 2, 1000, 1001).ok, true);
});

await test('chatAccounts: grup akun kedua → akun kedua, grup lain → akun utama', () => {
  assert.equal(chatAccounts.resolveChatAccount(ACC2_GROUP).kind, 'acc2');
  assert.equal(chatAccounts.resolveChatAccount(ACC2_GROUP).login, '22220002');
  for (const id of [INVESTOR_FOREX, -200, ADMIN_GROUP, -500, ADMIN_USER, -999]) {
    const acc = chatAccounts.resolveChatAccount(id);
    assert.equal(acc.kind, 'primary', String(id));
    assert.equal(acc.login, '11110001');
  }
});

await test('chatAccounts: audiens ditentukan chat, bukan penanya', () => {
  const A = chatAccounts.AUDIENCE;
  assert.equal(chatAccounts.classifyChat({ chatId: ADMIN_GROUP, chatType: 'supergroup', isWhitelistAdmin: true }).audience, A.ADMIN_GROUP);
  assert.equal(chatAccounts.classifyChat({ chatId: INVESTOR_FOREX, chatType: 'supergroup', isWhitelistAdmin: true }).audience, A.INVESTOR_GROUP);
  assert.equal(chatAccounts.classifyChat({ chatId: INVESTOR_FOREX, chatType: 'supergroup' }).desk, 'FOREX');
  assert.equal(chatAccounts.classifyChat({ chatId: ACC2_GROUP, chatType: 'group' }).audience, A.ACCOUNT_GROUP);
  assert.equal(chatAccounts.classifyChat({ chatId: ADMIN_USER, chatType: 'private', isWhitelistAdmin: true }).audience, A.ADMIN_PRIVATE);
  assert.equal(chatAccounts.isFullRecipeAudience(A.INVESTOR_GROUP), false);
  assert.equal(chatAccounts.isFullRecipeAudience(A.ADMIN_GROUP), true);
  assert.deepEqual(chatAccounts.getInvestorGroups(), { gold: ['-200'], forex: ['-300'] });
});

await test('macroCalendar: klaster FOMC + konpers, jendela jeda digabung', () => {
  const events = cal.normalizeCalendarEvents(CALENDAR);
  assert.equal(events.find((e) => e.title === 'FOMC Statement').type, 'FOMC');
  assert.equal(events.find((e) => e.title === 'CPI y/y').type, 'CPI');
  assert.equal(events.find((e) => e.title === 'Official Cash Rate').type, 'OTHER');
  const usd = cal.currenciesForSymbol('XAUUSD');
  assert.ok(usd.has('USD') && !usd.has('XAU'));
  const clusters = cal.clusterHighImpactEvents(events, { currencies: usd });
  assert.equal(clusters.length, 2);
  assert.equal(clusters[0].primaryType, 'FOMC');
  assert.equal(clusters[0].events.length, 4);
  const windows = cal.computeFreezeWindows(events, { currencies: usd });
  assert.equal(windows.length, 2);
  assert.equal(windows[0].endMs - windows[0].startMs, 60 * 60e3); // -15m … +30m+15m
  assert.equal(cal.findFocusCluster(events, { type: 'CPI', nowMs: NOW, currencies: usd }).primaryType, 'CPI');
  assert.equal(cal.findFocusCluster(events, { type: 'NFP', nowMs: NOW, currencies: usd }), null);
});

await test('macroCalendar: deteksi jenis event dari pertanyaan', () => {
  assert.equal(cal.detectEventTypeInQuestion('bagaiman market XAUUSD menjelang data FOMC'), 'FOMC');
  assert.equal(cal.detectEventTypeInQuestion('efek suku bunga ke emas'), 'FOMC');
  assert.equal(cal.detectEventTypeInQuestion('inflasi besok gimana'), 'CPI');
  assert.equal(cal.detectEventTypeInQuestion('nfp jumat'), 'NFP');
  assert.equal(cal.detectEventTypeInQuestion('ada berita apa hari ini'), 'ANY');
  assert.equal(cal.detectEventTypeInQuestion('level xau h4'), null);
});

await test('kartu /kalender: hanya high-impact, ada jendela jeda, jujur saat feed mati', () => {
  const snapshot = { available: true, source: 'LIVE', fetchedAt: iso(NOW), error: null, events: cal.normalizeCalendarEvents(CALENDAR) };
  const card = cal.formatKalenderCard(snapshot, { nowMs: NOW });
  assert.match(card, /Federal Funds Rate/);
  assert.match(card, /f 4\.25% · p 4\.00%/);
  assert.match(card, /jeda entri baru/);
  assert.doesNotMatch(card, /Crude Oil/);
  const dead = cal.formatKalenderCard({ available: false, error: 'HTTP 429', events: [] }, { nowMs: NOW });
  assert.match(dead, /tidak terbaca/);
  assert.match(dead, /bukan<\/b> berarti tidak ada agenda/);
});

await test('macroEventHistory: jam rilis FOMC benar lintas DST', () => {
  const rel = Object.fromEntries(getFomcStatementReleases().map((r) => [r.date, iso(r.utcMs)]));
  assert.equal(rel['2026-12-09'], '2026-12-09T19:00:00.000Z'); // EST
  assert.equal(rel['2026-10-28'], '2026-10-28T18:00:00.000Z'); // EDT
  assert.equal(rel['2026-03-18'], '2026-03-18T18:00:00.000Z'); // EDT mulai 8 Mar
  assert.equal(rel['2025-01-29'], '2025-01-29T19:00:00.000Z');
  assert.equal(getFomcStatementReleases().length, 16);
});

await test('eventReactionStats: lonjakan di bar rilis terukur, bar berjalan dilewati', () => {
  const offsetAt = stats.makeBrokerOffsetResolver({ liveOffsetMinutes: null, nowMs: NOW });
  const candles = CANDLES.H4.map((b) => ({ time: iso(b.time * 1000), open: b.open, high: b.high, low: b.low, close: b.close }));
  const rows = stats.computeReleaseReactions(candles, getFomcStatementReleases(), { barMs: H4, baselineBars: 30, offsetAt, nowMs: NOW });
  assert.ok(rows.length >= 3, `baris ${rows.length}`);
  for (const r of rows) assert.ok(r.ratio > 2.5 && r.ratio < 4.5, `rasio ${r.ratio}`);
  assert.ok(rows.every((r) => r.utcMs < NOW));
  const s = stats.summarizeReactions(rows);
  assert.equal(s.count, rows.length);
  assert.equal(stats.calibrateOffsetFromLatestBar([{ time: iso(NOW + SERVER_OFFSET_MS - 5 * 60e3) }], NOW, 15), SERVER_OFFSET_MS / 60000);
  assert.equal(stats.calibrateOffsetFromLatestBar([{ time: iso(NOW - 3 * D1) }], NOW, 15), null);
});

await test('numberGuard: pembulatan boleh, angka & jam karangan ditolak', () => {
  const allowed = numberGuard.collectAllowed({ price: 3771.64, f: '4.25%', win: '01:45–02:45', count: 15 });
  assert.equal(numberGuard.validateNarrativeNumbers('Harga 3771.64 (≈3772), konsensus 4.25%, 15 rapat, jeda 01:45 sampai 02:45.', allowed).ok, true);
  assert.deepEqual(numberGuard.validateNarrativeNumbers('target 3800', allowed).unknownNumbers, ['3800']);
  assert.deepEqual(numberGuard.validateNarrativeNumbers('rilis 03:00', allowed).unknownTimes, ['03:00']);
  assert.equal(numberGuard.containsRecipeTerms('RSI jenuh beli'), true);
  assert.equal(numberGuard.containsRecipeTerms('zona atas dan bawah'), false);
});

// ============================================================
console.log('\nB. Event Brief (data tiruan)');
// ============================================================

const briefDeps = (ask) => ({
  noCache: true,
  getCalendarSnapshot: async () => ({ available: true, source: 'LIVE', fetchedAt: iso(NOW), error: null, events: cal.normalizeCalendarEvents(CALENDAR) }),
  getCandles: async (sym, tf, count) => ({
    source: 'MT5_LIVE',
    symbol: sym,
    candles: (CANDLES[tf] || CANDLES.M15).slice(-count).map((b) => ({ time: iso(b.time * 1000), open: b.open, high: b.high, low: b.low, close: b.close, volume: 1 }))
  }),
  getLiveQuote: async () => ({ bid: 3771.64, ask: 3771.91 }),
  ask
});

await test('Event Brief FOMC grup investor: agenda, riwayat, jeda, tanpa resep', async () => {
  const r = await eventBrief.buildBrief({ question: 'gimana menjelang FOMC', eventType: 'FOMC', fullRecipe: false, nowMs: NOW, deps: briefDeps(async () => llmReply) });
  assert.equal(r.ok, true, r.error);
  assert.match(r.html, /FOMC · XAUUSD/);
  assert.match(r.html, /konsensus 4\.25% · sebelumnya 4\.00%/);
  assert.match(r.html, /konpers/);
  assert.match(r.html, /Berikutnya: <b>CPI<\/b>/);
  assert.match(r.html, /Harga <code>3771\.64<\/code> · spread <code>0\.27<\/code>/);
  assert.match(r.html, /Reaksi \d+ FOMC terakhir/);
  assert.match(r.html, /entri baru dijeda/);
  assert.match(r.html, /Pandangan TheFounderAI/);
  assert.equal(r.narrativeStatus, 'OK');
  assert.doesNotMatch(r.html, RECIPE);
  assert.ok(r.html.length < 4096, `panjang ${r.html.length}`);
});

await test('Event Brief: narasi dengan level karangan dibuang, kartu tetap terkirim', async () => {
  const r = await eventBrief.buildBrief({ question: 'fomc', eventType: 'FOMC', fullRecipe: false, nowMs: NOW, deps: briefDeps(async () => 'Target berikutnya 3850 setelah FOMC.') });
  assert.equal(r.ok, true);
  assert.equal(r.narrativeStatus, 'REJECTED_NUMBERS');
  assert.doesNotMatch(r.html, /3850/);
  assert.doesNotMatch(r.html, /Pandangan TheFounderAI/);
});

await test('Event Brief: istilah resep di grup investor dibuang, di admin boleh', async () => {
  const say = async () => 'RSI dan zona atas menunjukkan tekanan menjelang rilis.';
  const inv = await eventBrief.buildBrief({ question: 'fomc', eventType: 'FOMC', fullRecipe: false, nowMs: NOW, deps: briefDeps(say) });
  assert.equal(inv.narrativeStatus, 'REJECTED_RECIPE');
  const adm = await eventBrief.buildBrief({ question: 'fomc', eventType: 'FOMC', fullRecipe: true, nowMs: NOW, deps: briefDeps(say) });
  assert.equal(adm.narrativeStatus, 'OK');
});

await test('Event Brief: AI gagal → kartu saja; candle kurang → gagal jujur', async () => {
  const r = await eventBrief.buildBrief({ question: 'fomc', eventType: 'FOMC', nowMs: NOW, deps: briefDeps(async () => { throw new Error('timeout'); }) });
  assert.equal(r.ok, true);
  assert.equal(r.narrativeStatus, 'FAILED');
  const deps = briefDeps(async () => llmReply);
  deps.getCandles = async () => ({ source: 'MT5_LIVE', candles: [] });
  const bad = await eventBrief.buildBrief({ question: 'fomc', eventType: 'FOMC', nowMs: NOW, deps });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /tidak cukup/);
});

await test('Gambaran pasar tanpa event: agenda 48 jam, tanpa riwayat', async () => {
  const r = await eventBrief.buildBrief({ question: '', eventType: null, nowMs: NOW, deps: briefDeps(async () => llmReply) });
  assert.equal(r.ok, true);
  assert.match(r.html, /gambaran pasar/);
  assert.match(r.html, /48 jam ke depan/);
  assert.doesNotMatch(r.html, /Reaksi \d+/);
});

// ============================================================
console.log('\nC. Briefing');
// ============================================================

await test('briefing: jam nyata, akun milik chat, agenda FOMC + jeda, tanpa klaim mati', async () => {
  const content = await briefing.buildBriefingContent({
    nowMs: NOW,
    accountLabel: '#22220002',
    accountLoader: async () => ({ equity: 10020.1, label: '#22220002' }),
    calendarLoader: async () => ({ available: true, source: 'LIVE', fetchedAt: iso(NOW), events: cal.normalizeCalendarEvents(CALENDAR) }),
    quoteLoader: async () => ({ bid: 3771.64 })
  });
  assert.match(content.telegramCaption, /Ekuitas akun #22220002:<\/b> \$10,020/);
  assert.match(content.telegramCaption, new RegExp(`\\| ${cal.wibTime(NOW)} WIB`));
  assert.match(content.telegramCaption, /FOMC/);
  assert.match(content.telegramCaption, /jeda entri/);
  assert.doesNotMatch(content.telegramCaption, /Zero Drawdown/);
  assert.match(content.spokenScript, /FOMC Amerika pukul/);
});

await test('briefing: kalender mati dikatakan mati', async () => {
  const content = await briefing.buildBriefingContent({
    nowMs: NOW,
    accountLoader: async () => ({ equity: null }),
    calendarLoader: async () => ({ available: false, error: 'HTTP 429', events: [] }),
    quoteLoader: async () => null
  });
  assert.match(content.telegramCaption, /Kalender ekonomi tidak terbaca/);
  assert.match(content.telegramCaption, /tidak tersedia/);
});

// ============================================================
console.log('\nD. Dispatcher end-to-end');
// ============================================================

let updateId = 1;
function groupMsg(chatId, userId, text, extra = {}) {
  return {
    update_id: updateId++,
    message: { message_id: 500 + updateId, chat: { id: chatId, type: chatId === ACC2_GROUP ? 'group' : 'supergroup', title: 'Grup Test' }, from: { id: userId, first_name: 'Tester' }, text, ...extra }
  };
}
function privateMsg(userId, text) {
  return { update_id: updateId++, message: { message_id: 900 + updateId, chat: { id: userId, type: 'private' }, from: { id: userId, first_name: 'Admin' }, text } };
}
async function run(update) {
  calls.telegram.length = 0;
  calls.llm.length = 0;
  await dispatcher.dispatchUpdate(update);
  return calls.telegram.map((c) => ({ ...c }));
}
const sent = (out) => out.filter((c) => c.method === 'sendMessage');

await test('/help di grup investor: daftar grup, akun utama, tanpa "ketik pertanyaan apapun", reply ke penanya', async () => {
  const out = sent(await run(groupMsg(INVESTOR_FOREX, MEMBER_USER, '/help')));
  assert.equal(out.length, 1);
  const p = out[0].payload;
  assert.match(p.text, /PERINTAH THEFOUNDERAI DI GRUP INI/);
  assert.match(p.text, /#11110001/);
  assert.match(p.text, /khusus admin/);
  assert.doesNotMatch(p.text, /Ketik pertanyaan apapun/);
  assert.doesNotMatch(p.text, /\/o<\/b>/);
  assert.ok(p.reply_parameters?.message_id, 'harus membalas pesan penanya');
});

await test('/help di grup akun kedua: akun kedua + perintah order manual', async () => {
  const p = sent(await run(groupMsg(ACC2_GROUP, MEMBER_USER, '/help')))[0].payload;
  assert.match(p.text, /#22220002/);
  assert.match(p.text, /\/o<\/b>/);
});

await test('/help@TestTimmyBot dijawab, /help@OtherBot diabaikan', async () => {
  assert.equal(sent(await run(groupMsg(INVESTOR_FOREX, MEMBER_USER, '/help@TestTimmyBot'))).length, 1);
  assert.equal((await run(groupMsg(INVESTOR_FOREX, MEMBER_USER, '/help@OtherBot'))).length, 0);
});

await test('/stats grup investor: akun utama, tombol URL (bukan web_app), tanpa tombol menu', async () => {
  const p = sent(await run(groupMsg(INVESTOR_FOREX, MEMBER_USER, '/stats')))[0].payload;
  assert.match(p.text, /Akun #11110001 • Server TestBroker-Live/);
  const buttons = (p.reply_markup?.inline_keyboard || []).flat();
  assert.ok(buttons.length > 0);
  assert.ok(buttons.every((b) => !b.web_app), 'web_app ditolak Telegram di grup');
  assert.ok(buttons.every((b) => b.callback_data !== 'menu_back_main'));
});

await test('/stats grup akun kedua: angka dari bridge akun kedua, tanpa tombol akun utama', async () => {
  const p = sent(await run(groupMsg(ACC2_GROUP, MEMBER_USER, '/stats')))[0].payload;
  assert.match(p.text, /Akun #22220002/);
  assert.match(p.text, /\$10,012\.50/);
  assert.match(p.text, /\$10,020\.10/);
  assert.match(p.text, /\+\$12\.50/);
  assert.equal(p.reply_markup, undefined);
});

await test('/stats chat pribadi: tombol web_app tetap dipakai', async () => {
  const p = sent(await run(privateMsg(ADMIN_USER, '/stats')))[0].payload;
  assert.ok((p.reply_markup?.inline_keyboard || []).flat().some((b) => b.web_app || b.url));
});

await test('/analisa oleh member grup investor: ditolak sekali, lalu diam (anti-spam)', async () => {
  const first = sent(await run(groupMsg(INVESTOR_FOREX, MEMBER_USER, '/analisa gimana fomc')));
  assert.equal(first.length, 1);
  assert.match(first[0].payload.text, /khusus admin/);
  assert.equal(calls.llm.length, 0);
  const second = await run(groupMsg(INVESTOR_FOREX, MEMBER_USER, '/analisa lagi dong'));
  assert.equal(second.length, 0);
});

await test('/analisa + pertanyaan FOMC oleh admin grup investor: ⏳ lalu diedit jadi Event Brief tanpa resep', async () => {
  eventBrief.clearBriefCache();
  const out = await run(groupMsg(INVESTOR_FOREX, GROUP_ADMIN_USER, '/analisa bagaiman market XAUUSD menjelang data FOMC'));
  const waiting = out.find((c) => c.method === 'sendMessage');
  assert.match(waiting.payload.text, /Menyusun Event Brief FOMC/);
  assert.ok(waiting.payload.reply_parameters?.message_id);
  const edit = out.find((c) => c.method === 'editMessageText');
  assert.ok(edit, 'pesan ⏳ harus diedit menjadi jawaban');
  assert.match(edit.payload.text, /FOMC · XAUUSD/);
  assert.match(edit.payload.text, /Reaksi \d+ FOMC terakhir/);
  assert.doesNotMatch(edit.payload.text, RECIPE);
  assert.equal(out.filter((c) => c.method === 'sendPhoto').length, 0, 'tidak ada gambar AI');
});

await test('/technical oleh admin grup di grup investor: ditolak (resep), tidak dijalankan', async () => {
  const out = sent(await run(groupMsg(INVESTOR_FOREX, GROUP_ADMIN_USER, '/technical')));
  assert.equal(out.length, 1);
  assert.match(out[0].payload.text, /detail indikator internal/);
  assert.equal(calls.llm.length, 0);
});

await test('/kalender di grup: kartu kalender sebagai balasan', async () => {
  const p = sent(await run(groupMsg(INVESTOR_FOREX, MEMBER_USER, '/kalender')))[0].payload;
  assert.match(p.text, /KALENDER HIGH-IMPACT/);
  assert.match(p.text, /Federal Funds Rate/);
});

await test('perintah tak dikenal di grup: petunjuk sekali per menit, tanpa AI', async () => {
  dispatcherMod.__test.resetCommandLimiter();
  const a = sent(await run(groupMsg(INVESTOR_FOREX, MEMBER_USER, '/foo')));
  assert.equal(a.length, 1);
  assert.match(a[0].payload.text, /tidak dikenal/);
  assert.equal((await run(groupMsg(INVESTOR_FOREX, MEMBER_USER, '/bar'))).length, 0);
  assert.equal(calls.llm.length, 0);
});

await test('chat bebas (balasan ke bot) di grup: tidak dilempar ke AI', async () => {
  const out = await run(groupMsg(INVESTOR_FOREX, MEMBER_USER, 'harga emas besok ke mana?', { reply_to_message: { message_id: 1, from: { id: 1234567, is_bot: true } } }));
  assert.equal(calls.llm.length, 0);
  assert.equal(out.length, 0);
});

await test('konsol admin di grup investor oleh admin whitelist: ditolak dengan alasan', async () => {
  const out = sent(await run(groupMsg(INVESTOR_FOREX, ADMIN_USER, '/status')));
  assert.equal(out.length, 1);
  assert.match(out[0].payload.text, /hanya dijalankan di chat pribadi/);
});

await test('helper: tombol web_app hanya di chat pribadi', () => {
  const b1 = dispatcherMod.__test.createWebAppButton('x', '/founder/portal', 'supergroup');
  assert.equal(b1.web_app, undefined);
  assert.ok(b1.url);
});

await test('sendTelegramMessage silent → disable_notification (rekap jam tenang)', async () => {
  const telegramService = await import('../src/services/telegramService.js');
  calls.telegram.length = 0;
  await telegramService.sendTelegramMessage(INVESTOR_FOREX, 'uji', { silent: true });
  await telegramService.sendTelegramMessage(INVESTOR_FOREX, 'uji');
  assert.equal(calls.telegram[0].payload.disable_notification, true);
  assert.equal(calls.telegram[1].payload.disable_notification, undefined);
});

// ============================================================
console.log('\nE. Cadangan kalender');
// ============================================================

await test('salinan kalender minggu lalu ditolak, minggu berjalan diterima', () => {
  const lastWeek = [{ date: iso(NOW - 3 * D1) }, { date: iso(NOW - 2 * D1) }];
  const thisWeek = [{ date: iso(NOW - 2 * D1) }, { date: iso(NOW + D1) }];
  assert.equal(economicNews.isPersistedWeekCurrent(lastWeek, NOW), false);
  assert.equal(economicNews.isPersistedWeekCurrent(thisWeek, NOW), true);
  assert.equal(economicNews.isPersistedWeekCurrent([], NOW), false);
});

console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} lulus, ${failed} gagal`);
process.exit(failed === 0 ? 0 : 1);
