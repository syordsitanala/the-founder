/**
 * ============================================================
 * test_macro_event_recap.mjs
 * Uji rekap otomatis pasca-rilis makro (FOMC / CPI)
 * ============================================================
 *   A. Konfigurasi & jadwal (belum jatuh tempo, jatuh tempo, basi)
 *   B. Reaksi harga dari candle M5 jam server broker (+2 jam)
 *   C. Tick penuh: kirim sekali, tujuan per akun, kegagalan jujur
 *   D. Penyimpanan klaim (memori & Firestore tiruan) + cronRoutes
 *
 * Tidak ada broker, Firestore, atau Telegram asli yang disentuh.
 * Nomor akun di sini fiktif.
 *   node tests/test_macro_event_recap.mjs
 * ============================================================
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.LOG_LEVEL = 'silent';
process.env.MT5_LOGIN = '11110001';
process.env.MT5_SERVER = 'Test-Server';
delete process.env.IS_ROBOFOREX;
process.env.GOLD_SYMBOL = 'XAUUSD.GK';

const recap = await import('../src/services/macroEventRecapService.js');
const { normalizeCalendarEvents } = await import('../src/services/macroCalendarService.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let passed = 0;
function ok(label) {
  console.log(`  ✅ [PASS] ${label}`);
  passed++;
}
function section(title) {
  console.log(`\n${title}`);
}

// ---------------------------------------------------------------- fixtures --
const PRIMARY = '11110001';
const ACC2 = '22220002';
const ADMIN_CHAT = '-100';
const ACC2_CHAT = '-200';
const GOLD_CHAT = '-300';
const FOREX_CHAT = '-400';

const BASE_ENV = Object.freeze({
  MT5_LOGIN: PRIMARY,
  VM_BRIDGE_URL: 'https://bridge.example.test',
  MT5_ACC2_LOGIN: ACC2,
  MT5_ACC2_BRIDGE_URL: 'https://bridge.example.test/acc2',
  MT5_ACC2_BRIDGE_TOKEN: 'test-token',
  MT5_ACC2_NOTIFY_CHAT_ID: ACC2_CHAT,
  FOUNDER_ADMIN_CHAT_ID: ADMIN_CHAT,
  GOLD_REPORT_CHAT_ID: `${ADMIN_CHAT};${GOLD_CHAT}`,
  FOREX_REPORT_CHAT_ID: `${ADMIN_CHAT};${FOREX_CHAT}`
});

const RAW_CALENDAR = [
  { title: 'Federal Funds Rate', country: 'USD', date: '2026-12-09T14:00:00-05:00', impact: 'High', forecast: '4.25%', previous: '4.00%' },
  { title: 'FOMC Economic Projections', country: 'USD', date: '2026-12-09T14:00:00-05:00', impact: 'High', forecast: '', previous: '' },
  { title: 'FOMC Statement', country: 'USD', date: '2026-12-09T14:00:00-05:00', impact: 'High', forecast: '', previous: '' },
  { title: 'FOMC Press Conference', country: 'USD', date: '2026-12-09T14:30:00-05:00', impact: 'High', forecast: '', previous: '' },
  { title: 'SNB Policy Rate', country: 'CHF', date: '2026-12-10T03:30:00-05:00', impact: 'High', forecast: '0.00%', previous: '0.00%' },
  { title: 'Unemployment Claims', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'Medium', forecast: '230K', previous: '228K' },
  { title: 'Core CPI m/m', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'High', forecast: '0.2%', previous: '0.3%' },
  { title: 'Core CPI y/y', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'High', forecast: '2.9%', previous: '2.6%' },
  { title: 'CPI m/m', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'High', forecast: '-0.1%', previous: '0.4%' },
  { title: 'CPI y/y', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'High', forecast: '3.7%', previous: '3.7%' }
];

const SNAPSHOT = Object.freeze({
  available: true,
  source: 'LIVE',
  fetchedAt: '2026-12-09T12:00:00.000Z',
  error: null,
  events: normalizeCalendarEvents(RAW_CALENDAR)
});

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const SERVER_OFFSET = 2 * HOUR; // EET musim dingin
const FOMC_MS = Date.parse('2026-12-09T19:00:00Z'); // 02:00 WIB
const FOMC_END_MS = Date.parse('2026-12-09T19:30:00Z'); // konpers 02:30 WIB
const CPI_MS = Date.parse('2026-12-10T13:30:00Z'); // 20:30 WIB

const serverIso = (realMs) => new Date(realMs + SERVER_OFFSET).toISOString();

/**
 * Bar M5 XAUUSD berlabel jam server (+2 jam):
 *   sebelum rilis: rentang tiap jam tepat 1.70, close bar terakhir 3775.00
 *   sesudah rilis: lonjakan → tertinggi 30 mnt 3793.10, terendah 3768.25,
 *                  lalu tenang di sekitar 3780.00
 */
function goldBars(releaseMs, nowMs) {
  const bars = [];
  for (let k = 108; k >= 1; k--) {
    const openMs = releaseMs - k * 5 * MIN;
    const close = 3775.0 + ((k % 12) - 1) * 0.1;
    bars.push({ time: serverIso(openMs), open: close, high: close + 0.3, low: close - 0.3, close, volume: 10 });
  }
  const post = [
    { open: 3775.0, high: 3792.4, low: 3774.8, close: 3790.0 },
    { open: 3790.0, high: 3793.1, low: 3786.0, close: 3788.0 },
    { open: 3788.0, high: 3789.0, low: 3768.25, close: 3770.0 },
    { open: 3770.0, high: 3772.5, low: 3771.5, close: 3772.0 },
    { open: 3772.0, high: 3772.5, low: 3771.5, close: 3772.0 },
    { open: 3772.0, high: 3772.5, low: 3771.5, close: 3772.0 }
  ];
  for (let j = 0; ; j++) {
    const openMs = releaseMs + j * 5 * MIN;
    if (openMs > nowMs) break;
    let b = post[j];
    if (!b) {
      const close = 3780.0 + (j % 3) * 0.2;
      b = { open: close, high: close + 0.4, low: close - 0.4, close };
    }
    bars.push({ time: serverIso(openMs), ...b, volume: 10 });
  }
  return bars;
}

function pairBars(releaseMs, nowMs, pre, postClose) {
  const bars = [];
  for (let k = 24; k >= 1; k--) {
    const openMs = releaseMs - k * 5 * MIN;
    bars.push({ time: serverIso(openMs), open: pre, high: pre, low: pre, close: pre, volume: 1 });
  }
  for (let j = 0; ; j++) {
    const openMs = releaseMs + j * 5 * MIN;
    if (openMs > nowMs) break;
    bars.push({ time: serverIso(openMs), open: postClose, high: postClose, low: postClose, close: postClose, volume: 1 });
  }
  return bars;
}

function makeDeps({ releaseMs = FOMC_MS, nowMs, env = BASE_ENV, overrides = {} } = {}) {
  const sent = [];
  const deps = {
    env,
    nowMs,
    snapshot: SNAPSHOT,
    store: recap.createMemoryRecapStore(),
    candleFetcher: async (sym, tf, count) => {
      assert.equal(sym, 'XAUUSD');
      assert.equal(tf, 'M5');
      assert.ok(count >= 120 && count <= 1000);
      return { symbol: 'XAUUSD.GK', timeframe: 'M5', source: 'MT5_LIVE', candles: goldBars(releaseMs, nowMs) };
    },
    batchFetcher: async (syms) => {
      assert.deepEqual(syms, ['EURUSD', 'GBPUSD', 'USDJPY']);
      return new Map([
        ['EURUSD', { source: 'MT5_LIVE', candles: pairBars(releaseMs, nowMs, 1.08, 1.0787) }],
        ['GBPUSD', { source: 'UNAVAILABLE', candles: [], error: 'kosong' }],
        ['USDJPY', { source: 'MT5_LIVE', candles: pairBars(releaseMs, nowMs, 150.0, 150.3) }]
      ]);
    },
    primaryLive: async () => ({
      success: true,
      account: { login: PRIMARY, balance: 9945.93, equity: 9945.58 },
      positions: [{ ticket: 1 }],
      fetchedAt: new Date(nowMs).toISOString()
    }),
    acc2Live: async () => ({
      success: true,
      account: { login: ACC2, balance: 10000, equity: 10012.5 },
      positions: [],
      fetchedAt: new Date(nowMs).toISOString()
    }),
    sender: async (chatId, html, opts = {}) => {
      sent.push({ chatId: String(chatId), html, opts });
      return { success: true, messageId: sent.length };
    },
    ...overrides
  };
  return { deps, sent };
}

const FORBIDDEN = /\b(RSI|ADX|EMA|SMA|MA\d*|skor|score|indikator)\b/i;

// ========================================================== A. KONFIGURASI ==
section('A. Konfigurasi & jadwal');
{
  const cfg = recap.getMacroRecapConfig(BASE_ENV);
  assert.equal(cfg.enabled, true);
  assert.deepEqual(cfg.eventTypes, ['FOMC', 'CPI', 'NFP']);
  assert.deepEqual(cfg.chatIds, [ADMIN_CHAT, GOLD_CHAT, FOREX_CHAT]);
  ok('default: aktif, FOMC+CPI+NFP, tujuan = grup admin + grup investor (tanpa duplikat, tanpa grup akun kedua)');

  // Jam tenang WIB 22:00–05:59: rekap masuk tanpa bunyi.
  assert.equal(recap.isQuietHourWib(Date.parse('2026-12-09T20:00:00Z')), true);  // 03:00 WIB
  assert.equal(recap.isQuietHourWib(Date.parse('2026-12-09T15:00:00Z')), true);  // 22:00 WIB
  assert.equal(recap.isQuietHourWib(Date.parse('2026-12-09T22:59:00Z')), true);  // 05:59 WIB
  assert.equal(recap.isQuietHourWib(Date.parse('2026-12-09T23:00:00Z')), false); // 06:00 WIB
  assert.equal(recap.isQuietHourWib(Date.parse('2026-12-10T14:00:00Z')), false); // 21:00 WIB (rekap CPI)
  ok('jam tenang WIB 22:00–05:59: rekap FOMC 03:00 tanpa bunyi, rekap CPI 21:00 berbunyi');

  const custom = recap.getMacroRecapConfig({ ...BASE_ENV, MACRO_RECAP_CHAT_IDS: `${ADMIN_CHAT};${ACC2_CHAT};${ADMIN_CHAT}`, MACRO_RECAP_EVENT_TYPES: 'fomc;nfp' });
  assert.deepEqual(custom.chatIds, [ADMIN_CHAT, ACC2_CHAT]);
  assert.deepEqual(custom.eventTypes, ['FOMC', 'NFP']);
  assert.equal(recap.getMacroRecapConfig({ ...BASE_ENV, MACRO_RECAP_ENABLED: 'false' }).enabled, false);
  ok('MACRO_RECAP_CHAT_IDS / MACRO_RECAP_EVENT_TYPES / MACRO_RECAP_ENABLED dibaca dengan pemisah ";"');

  const sched = recap.evaluateClusterSchedule(SNAPSHOT.events, { nowMs: FOMC_END_MS + 29 * MIN });
  assert.equal(sched.length, 2, 'hanya klaster FOMC & CPI (SNB/CHF dan event Medium tidak ikut)');
  assert.equal(sched[0].cluster.primaryType, 'FOMC');
  assert.equal(sched[0].cluster.events.length, 4);
  assert.equal(sched[0].status, 'NOT_DUE');
  assert.equal(new Date(sched[0].dueAtMs).toISOString(), '2026-12-09T20:00:00.000Z');
  assert.equal(sched[1].cluster.primaryType, 'CPI');
  assert.equal(sched[1].cluster.events.length, 4);
  ok('klaster FOMC = 4 rilis (02:00 + konpers 02:30), jatuh tempo 03:00 WIB; CPI terpisah');

  assert.equal(recap.findDueClusters(SNAPSHOT.events, { nowMs: FOMC_END_MS + 30 * MIN }).length, 1);
  assert.equal(recap.findDueClusters(SNAPSHOT.events, { nowMs: FOMC_END_MS + 3 * HOUR }).length, 1);
  const stale = recap.evaluateClusterSchedule(SNAPSHOT.events, { nowMs: FOMC_END_MS + 3 * HOUR + MIN });
  assert.equal(stale[0].status, 'STALE');
  ok('jatuh tempo T+30 mnt s/d T+3 jam; lewat dari itu basi (tidak dikirim)');

  const id = recap.recapDocId(sched[0].cluster);
  assert.match(id, /^[A-Za-z0-9_-]+$/);
  assert.ok(id.includes('FOMC'));
  ok(`ID dokumen klaim aman untuk Firestore: ${id}`);
}

// ======================================================== B. REAKSI HARGA ==
section('B. Reaksi harga dari candle M5 jam server');
{
  const nowMs = FOMC_END_MS + 30 * MIN; // 20:00Z = 03:00 WIB
  assert.equal(recap.expectedBrokerOffsetMs(nowMs, {}), 2 * HOUR);
  assert.equal(recap.expectedBrokerOffsetMs(Date.parse('2026-07-15T12:00:00Z'), {}), 3 * HOUR);
  assert.equal(recap.expectedBrokerOffsetMs(Date.parse('2026-03-29T00:59:00Z'), {}), 2 * HOUR);
  assert.equal(recap.expectedBrokerOffsetMs(Date.parse('2026-03-29T01:00:00Z'), {}), 3 * HOUR);
  assert.equal(recap.expectedBrokerOffsetMs(Date.parse('2026-10-25T01:00:00Z'), {}), 2 * HOUR);
  assert.equal(recap.expectedBrokerOffsetMs(nowMs, { MACRO_RECAP_BROKER_UTC_OFFSET_HOURS: '0' }), 0);
  ok('offset yang diharapkan: EET +2 / EEST +3 mengikuti DST Eropa; bisa ditimpa env untuk broker lain');

  const bars = goldBars(FOMC_MS, nowMs);
  const off = recap.computeBrokerOffset(bars, nowMs, { expectedOffsetMs: 2 * HOUR });
  assert.deepEqual(off, { ok: true, offsetMs: 2 * HOUR });
  assert.deepEqual(recap.computeBrokerOffset(bars, nowMs), { ok: true, offsetMs: 2 * HOUR });
  ok('offset broker terbaca +2 jam dari bar terakhir dan cocok dengan yang diharapkan');

  const staleBars = goldBars(FOMC_MS, nowMs - 25 * MIN);
  const staleOff = recap.computeBrokerOffset(staleBars, nowMs, { expectedOffsetMs: 2 * HOUR });
  assert.equal(staleOff.ok, false);
  assert.match(staleOff.reason, /BROKER_CLOCK_UNCERTAIN/);
  assert.equal(recap.computeBrokerOffset([], nowMs).ok, false);
  assert.equal(recap.computeBrokerOffset(bars, nowMs, { expectedOffsetMs: 3 * HOUR }).ok, false);
  ok(`bar basi 25 mnt (jeda harian/feed macet) ditolak walau pembulatannya "terlihat" wajar: ${staleOff.reason}`);

  const r = recap.computeReleaseReaction(bars, { releaseMs: FOMC_MS, nowMs, offsetMs: 2 * HOUR, digits: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.preRelease, 3775.0);
  assert.equal(r.preReleaseAtMs, FOMC_MS);
  assert.equal(r.high30, 3793.1);
  assert.equal(r.high30Move, 18.1);
  assert.equal(r.low30, 3768.25);
  assert.equal(r.low30Move, -6.75);
  assert.equal(r.latest, 3780.0);
  assert.equal(r.latestChange, 5.0);
  assert.equal(r.rangeSince, 24.85);
  assert.equal(r.avgHourRange, 1.7);
  assert.equal(r.rangeRatio, 14.6);
  assert.equal(r.hourBuckets, 8);
  ok('harga sebelum rilis 3775.00, 30 mnt: 3793.10 (+18.10) / 3768.25 (-6.75), sekarang 3780.00, rentang 24.85 = 14.6× rata-rata 1 jam');

  const wrongOffset = recap.computeReleaseReaction(bars, { releaseMs: FOMC_MS, nowMs, offsetMs: 0, digits: 2 });
  assert.ok(!wrongOffset.ok || wrongOffset.high30 !== 3793.1, 'tanpa koreksi offset, lonjakan rilis tidak terbaca — makanya offset wajib');
  ok('tanpa koreksi jam server, angka yang terbaca berbeda (offset memang wajib)');

  assert.equal(recap.computePairChangePct(pairBars(FOMC_MS, nowMs, 1.08, 1.0787), { releaseMs: FOMC_MS, nowMs, offsetMs: 2 * HOUR }), -0.12);
  assert.equal(recap.computePairChangePct([], { releaseMs: FOMC_MS, nowMs, offsetMs: 2 * HOUR }), null);
  ok('perubahan % pair USD dihitung dari harga sebelum rilis; data kosong → null');
}

// ============================================================= C. TICK ======
section('C. Tick penuh');
{
  // Belum jatuh tempo (02:45 WIB)
  {
    const { deps, sent } = makeDeps({ nowMs: FOMC_END_MS + 15 * MIN });
    const res = await recap.runMacroRecapTick(deps);
    assert.equal(res.skipped, 'NOTHING_DUE');
    assert.equal(res.upcoming[0].type, 'FOMC');
    assert.equal(res.upcoming[0].dueAt, '2026-12-09T20:00:00.000Z');
    assert.equal(sent.length, 0);
    ok('02:45 WIB: belum jatuh tempo, tidak ada kiriman (jadwal berikutnya dilaporkan)');
  }

  // Jatuh tempo 03:00 WIB → kirim ke 3 grup, lalu tidak pernah lagi
  let fomcHtml = null;
  {
    const nowMs = FOMC_END_MS + 30 * MIN;
    const { deps, sent } = makeDeps({ nowMs });
    const res = await recap.runMacroRecapTick(deps);
    assert.equal(res.success, true);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].status, 'SENT');
    assert.deepEqual(sent.map((s) => s.chatId), [ADMIN_CHAT, GOLD_CHAT, FOREX_CHAT]);
    assert.ok(sent.every((s) => s.opts?.silent === true), 'rekap 03:00 WIB harus dikirim tanpa bunyi');
    fomcHtml = sent[1].html;

    for (const needle of [
      'REKAP FOMC · XAUUSD',
      'Rilis Kamis 02:00 WIB · konpers 02:30 WIB',
      'Federal Funds Rate: f 4.25% · p 4.00%',
      'Feed kalender tidak memuat angka aktual',
      'Sebelum rilis: <b>3775.00</b>',
      'tertinggi <b>3793.10</b> (+18.10)',
      'terendah <b>3768.25</b> (-6.75)',
      'Sekarang (03:00): <b>3780.00</b> (+5.00)',
      'Rentang sejak rilis: <b>24.85</b> = 14.6× rata-rata 1 jam',
      'EURUSD -0.12% · GBPUSD — · USDJPY +0.20%',
      'Volatility Shield: entri baru dijeda 01:45–02:45 WIB',
      `Akun #${PRIMARY}: equity <b>$9,945.58</b> · floating -$0.35 · 1 posisi aktif`,
      'edukasi, bukan ajakan transaksi'
    ]) {
      assert.ok(fomcHtml.includes(needle), `kartu harus memuat: ${needle}\n---\n${fomcHtml}`);
    }
    assert.ok(!FORBIDDEN.test(fomcHtml), 'kartu investor tidak boleh memuat istilah indikator');
    assert.ok(!/FOMC Statement:|Press Conference:/.test(fomcHtml), 'rilis tanpa konsensus tidak dibuatkan baris kosong');
    assert.ok(fomcHtml.length <= 1500, `panjang kartu ${fomcHtml.length} > 1500`);
    ok(`03:00 WIB: rekap FOMC terkirim ke 3 grup (${fomcHtml.length} karakter), angka sesuai data, bebas istilah indikator`);

    const doc = deps.store._dump()[0];
    assert.equal(doc.status, 'SENT');
    assert.deepEqual(doc.delivered, [ADMIN_CHAT, GOLD_CHAT, FOREX_CHAT]);
    assert.equal(doc.reaction.type, 'FOMC');
    assert.equal(doc.reaction.preRelease, 3775.0);
    assert.equal(doc.reaction.high, 3793.1);
    assert.equal(doc.reaction.low, 3768.25);
    assert.equal(doc.reaction.latest, 3780.0);
    assert.equal(doc.reaction.rangeRatio, 14.6);
    assert.equal(doc.brokerOffsetMinutes, 120);
    ok('dokumen klaim: status SENT, daftar terkirim, ringkasan reaksi untuk riwayat');

    const again = await recap.runMacroRecapTick({ ...deps, nowMs: nowMs + 15 * MIN });
    assert.equal(again.results[0].status, 'ALREADY_HANDLED');
    assert.equal(sent.length, 3, 'tick berikutnya tidak mengirim ulang');
    ok('03:15 WIB: klaster yang sama dilewati (tidak terkirim dua kali)');
  }

  // Basi: instance baru menyala jauh setelah rilis
  {
    const { deps, sent } = makeDeps({ nowMs: FOMC_END_MS + 3 * HOUR + 15 * MIN });
    const res = await recap.runMacroRecapTick(deps);
    assert.equal(res.skipped, 'NOTHING_DUE');
    assert.equal(sent.length, 0);
    ok('lewat T+3 jam: rekap basi tidak dikirim');
  }

  // Kalender tidak terbaca
  {
    const { deps, sent } = makeDeps({ nowMs: FOMC_END_MS + 30 * MIN, overrides: { snapshot: { available: false, source: 'UNAVAILABLE', error: 'timeout', events: [] } } });
    const res = await recap.runMacroRecapTick(deps);
    assert.equal(res.skipped, 'CALENDAR_UNAVAILABLE');
    assert.equal(res.error, 'timeout');
    assert.equal(sent.length, 0);
    ok('kalender tidak terbaca → tidak ada kiriman, sebabnya dilaporkan');
  }

  // Grup akun kedua ikut di MACRO_RECAP_CHAT_IDS → angka akun kedua
  {
    const env = { ...BASE_ENV, MACRO_RECAP_CHAT_IDS: `${GOLD_CHAT};${ACC2_CHAT}` };
    const { deps, sent } = makeDeps({ nowMs: FOMC_END_MS + 30 * MIN, env });
    const res = await recap.runMacroRecapTick(deps);
    assert.equal(res.results[0].status, 'SENT');
    const byChat = Object.fromEntries(sent.map((s) => [s.chatId, s.html]));
    assert.ok(byChat[GOLD_CHAT].includes(`Akun #${PRIMARY}: equity <b>$9,945.58</b>`));
    assert.ok(byChat[ACC2_CHAT].includes(`Akun #${ACC2}: equity <b>$10,012.50</b> · floating +$12.50 · 0 posisi aktif`));
    assert.ok(!byChat[ACC2_CHAT].includes(PRIMARY), 'grup akun kedua tidak melihat akun utama');
    ok('grup investor → akun utama; grup akun kedua → akun kedua (equity, floating, posisi)');
  }

  // Data akun gagal dibaca → jujur, bukan 0
  {
    const { deps, sent } = makeDeps({
      nowMs: FOMC_END_MS + 30 * MIN,
      overrides: { primaryLive: async () => { throw new Error('Bridge timeout'); } }
    });
    await recap.runMacroRecapTick(deps);
    const html = sent[0].html;
    assert.ok(html.includes(`Akun #${PRIMARY}: data akun tidak terbaca saat rekap dibuat (Bridge timeout).`));
    assert.ok(!html.includes('$0.00'));
    ok('akun gagal dibaca → "data akun tidak terbaca", tanpa angka pengganti');

    const staleLive = makeDeps({
      nowMs: FOMC_END_MS + 30 * MIN,
      overrides: {
        primaryLive: async () => ({ account: { login: PRIMARY, balance: 1, equity: 1 }, positions: [], fetchedAt: '2026-12-09T10:00:00.000Z' })
      }
    });
    await recap.runMacroRecapTick(staleLive.deps);
    assert.ok(staleLive.sent[0].html.includes('data akun tidak terbaca saat rekap dibuat (data terakhir 17:00 WIB)'));
    ok('cache akun basi (bridge mati) tidak disajikan sebagai angka sekarang');

    const wrong = makeDeps({
      nowMs: FOMC_END_MS + 30 * MIN,
      overrides: {
        primaryLive: async () => ({ account: { login: '99999999', balance: 5, equity: 5 }, positions: [], fetchedAt: new Date(FOMC_END_MS + 30 * MIN).toISOString() })
      }
    });
    await recap.runMacroRecapTick(wrong.deps);
    assert.ok(wrong.sent[0].html.includes('bridge melayani akun #99999999'));
    ok('bridge melayani akun lain → ditolak, tidak ditampilkan');
  }

  // Data pasar meragukan → tidak diklaim, dicoba lagi tick berikutnya
  {
    const nowMs = FOMC_END_MS + 30 * MIN;
    const { deps, sent } = makeDeps({
      nowMs,
      overrides: {
        candleFetcher: async () => ({ source: 'MT5_LIVE', candles: goldBars(FOMC_MS, nowMs - 25 * MIN) })
      }
    });
    const res = await recap.runMacroRecapTick(deps);
    assert.equal(res.results[0].status, 'RETRY_LATER');
    assert.equal(sent.length, 0);
    assert.equal(deps.store._dump().length, 0, 'klaster tidak diklaim');

    const good = makeDeps({ nowMs: nowMs + 15 * MIN });
    const res2 = await recap.runMacroRecapTick({ ...good.deps, store: deps.store });
    assert.equal(res2.results[0].status, 'SENT');
    assert.equal(good.sent.length, 3);
    ok('jam server meragukan → ditunda tanpa klaim; tick berikutnya dengan data layak terkirim');

    const offline = makeDeps({ nowMs, overrides: { candleFetcher: async () => ({ source: 'UNAVAILABLE', candles: [] }) } });
    const res3 = await recap.runMacroRecapTick(offline.deps);
    assert.equal(res3.results[0].status, 'RETRY_LATER');
    assert.match(res3.results[0].reason, /CANDLE_SOURCE_UNAVAILABLE/);
    assert.equal(offline.sent.length, 0);
    ok('candle bukan feed live → tidak ada rekap dengan angka karangan');
  }

  // Pengirim gagal sebagian → PARTIAL, tetap tidak dikirim ulang
  {
    const { deps } = makeDeps({ nowMs: FOMC_END_MS + 30 * MIN });
    let n = 0;
    deps.sender = async () => (++n === 2 ? { success: false, detail: 'Forbidden: bot was kicked' } : { success: true });
    const res = await recap.runMacroRecapTick(deps);
    assert.equal(res.results[0].status, 'PARTIAL');
    assert.equal(res.results[0].failed[0].chatId, GOLD_CHAT);
    const again = await recap.runMacroRecapTick({ ...deps, nowMs: FOMC_END_MS + 45 * MIN });
    assert.equal(again.results[0].status, 'ALREADY_HANDLED');
    ok('satu grup gagal → status PARTIAL tercatat, tidak ada kiriman ulang ke grup lain');
  }

  // CPI: klaster terpisah, empat baris konsensus
  {
    const nowMs = CPI_MS + 30 * MIN; // 21:00 WIB
    const { deps, sent } = makeDeps({ releaseMs: CPI_MS, nowMs });
    const res = await recap.runMacroRecapTick(deps);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].status, 'SENT');
    const html = sent[0].html;
    assert.ok(html.includes('REKAP CPI · XAUUSD'));
    assert.ok(html.includes('Rilis Kamis 20:30 WIB'));
    assert.ok(!html.includes('konpers'));
    for (const line of ['Core CPI m/m: f 0.2% · p 0.3%', 'Core CPI y/y: f 2.9% · p 2.6%', 'CPI m/m: f -0.1% · p 0.4%', 'CPI y/y: f 3.7% · p 3.7%']) {
      assert.ok(html.includes(line), line);
    }
    assert.ok(html.includes('entri baru dijeda 20:15–20:45 WIB'));
    assert.ok(!html.includes('Unemployment Claims'), 'event Medium tidak ikut');
    ok('21:00 WIB: rekap CPI dengan 4 baris konsensus dan jendela jeda 20:15–20:45');

    const onlyFomc = makeDeps({ releaseMs: CPI_MS, nowMs, env: { ...BASE_ENV, MACRO_RECAP_EVENT_TYPES: 'FOMC' } });
    const res2 = await recap.runMacroRecapTick(onlyFomc.deps);
    assert.equal(res2.skipped, 'NOTHING_DUE');
    assert.equal(onlyFomc.sent.length, 0);
    ok('MACRO_RECAP_EVENT_TYPES=FOMC → CPI tidak direkap');
  }

  // Dimatikan
  {
    const { deps, sent } = makeDeps({ nowMs: FOMC_END_MS + 30 * MIN, env: { ...BASE_ENV, MACRO_RECAP_ENABLED: 'false' } });
    const res = await recap.runMacroRecapTick(deps);
    assert.equal(res.skipped, 'DISABLED');
    assert.equal(sent.length, 0);
    ok('MACRO_RECAP_ENABLED=false → mati total');
  }

  console.log('\n--- Kartu rekap FOMC (grup investor, data tiruan) ---');
  console.log(fomcHtml);
  console.log('-----------------------------------------------------');
}

// ================================================= D. PENYIMPANAN & CRON ===
section('D. Penyimpanan klaim & cronRoutes');
{
  // Firestore tiruan: create() gagal kode 6 bila dokumen sudah ada
  const docs = new Map();
  const fakeDb = {
    collection(name) {
      assert.equal(name, 'founder_macro_event_recaps');
      return {
        doc(id) {
          return {
            async create(data) {
              if (docs.has(id)) {
                const e = new Error('6 ALREADY_EXISTS: Document already exists');
                e.code = 6;
                throw e;
              }
              docs.set(id, data);
            },
            async get() {
              return { exists: docs.has(id), data: () => docs.get(id) };
            },
            async set(patch, opts) {
              assert.deepEqual(opts, { merge: true });
              docs.set(id, { ...(docs.get(id) || {}), ...patch });
            }
          };
        }
      };
    }
  };
  const store = recap.createFirestoreRecapStore(fakeDb);
  assert.deepEqual(await store.claim('k1', { a: 1 }), { ok: true });
  assert.deepEqual(await store.claim('k1', { a: 2 }), { ok: false, reason: 'ALREADY_CLAIMED' });
  await store.finish('k1', { status: 'SENT' });
  const saved = await store.get('k1');
  assert.equal(saved.status, 'SENT');
  assert.equal(saved.a, 1);
  ok('Firestore: klaim pertama menang, klaim kedua ALREADY_CLAIMED, finish merge status');

  const broken = recap.createFirestoreRecapStore({
    collection: () => ({ doc: () => ({ async create() { throw new Error('PERMISSION_DENIED'); } }) })
  });
  const res = await broken.claim('k2', {});
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'CLAIM_FAILED');
  ok('klaim gagal (izin/jaringan) → tidak dikirim, bukan dianggap boleh');

  execFileSync(process.execPath, ['--check', path.join(repoRoot, 'src/routes/cronRoutes.js')]);
  execFileSync(process.execPath, ['--check', path.join(repoRoot, 'src/services/macroEventRecapService.js')]);
  const cronSrc = (await import('node:fs')).readFileSync(path.join(repoRoot, 'src/routes/cronRoutes.js'), 'utf8');
  assert.ok(cronSrc.includes("import('../services/macroEventRecapService.js')"));
  assert.ok(cronSrc.includes('macroEventRecapService.runMacroRecapTick().catch('));
  assert.ok(/secondaryAccount,\s*\n\s*macroEventRecap,/.test(cronSrc));
  ok('cronRoutes: lolos node --check, tugas rekap makro terpasang paralel + field macroEventRecap');
}

console.log('\n======================================================================');
console.log(`🎉 ${passed} PENGUJIAN REKAP MAKRO LULUS`);
console.log('======================================================================');
process.exit(0);
