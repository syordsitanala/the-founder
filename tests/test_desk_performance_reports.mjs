/**
 * ============================================================
 * test_desk_performance_reports.mjs
 * ============================================================
 * Pengujian menyeluruh sistem Laporan Live Visual Per-Desk (#39353843):
 *   1. Klasifikasi simbol murni (Gold & Nasdaq vs 9 Pair Forex)
 *   2. Pemisahan otomatis Chat ID grup Investor dari grup Admin
 *   3. Akurasi akuntansi terisolasi ($10,000 Base, Net PnL = Profit + Comm + Swap)
 *   4. Target Challenge +25% ($12,500) & auto-step-up ke +50% ($15,000)
 *   5. Aturan Clean Feed: skip kirim saat 0 transaksi closed di salah satu desk
 *   6. Audit kerahasiaan indikator & batas panjang caption Telegram (< 950 char)
 *   7. Uji render JPEG Retina nyata menggunakan Chromium/Chrome
 * ============================================================
 */

import assert from 'node:assert/strict';
import {
  DESK_KEYS,
  classifyDealDesk,
  getDeskReportConfig,
  computeDeskPerformanceSnapshot,
  resolveActiveChallengeGoal,
  formatDailyDeskCaption,
  formatWeeklyDeskCaption,
  formatCumulativeDeskCaption,
  sendSegmentedDeskReports,
  resetDeskLedgerMemoryCache
} from '../src/services/deskPerformanceReportService.js';
import { renderDeskPerformanceCard } from '../src/utils/deskCardRenderer.js';
import { getScheduleConfig, getSpecsDueForSlot, decideTick } from '../src/services/goldReportScheduler.js';
import { getRecapConfig, decideRecapTick } from '../src/services/signalRecapService.js';
import { GOLD_NASDAQ_UPGRADE_NOTICE, FOREX_UPGRADE_NOTICE } from '../scripts/send_schedule_upgrade_notice.mjs';

const FORBIDDEN_INTERNAL_TERMS = [
  /\bRSI\b/i,
  /\bEMA\b/i,
  /\bSMA\b/i,
  /\bADX\b/i,
  /\bATR\b/i,
  /\bVWAP\b/i,
  /\bCHOP\b/i,
  /Order\s*Block/i,
  /\bFVG\b/i,
  /Fibonacci/i,
  /\bBOS\b/i,
  /Judaskiss/i,
  /\bORB\b/i
];

async function runTests() {
  console.log('🧪 Memulai pengujian Desk Performance Visual Reports (#39353843)...\n');

  // 1. Klasifikasi simbol per desk
  assert.equal(classifyDealDesk('XAUUSD.GK'), DESK_KEYS.GOLD_NASDAQ);
  assert.equal(classifyDealDesk('XAUUSD'), DESK_KEYS.GOLD_NASDAQ);
  assert.equal(classifyDealDesk('NQ20R.GK'), DESK_KEYS.GOLD_NASDAQ);
  assert.equal(classifyDealDesk('NAS100'), DESK_KEYS.GOLD_NASDAQ);
  assert.equal(classifyDealDesk('GBPUSD.GK'), DESK_KEYS.FOREX);
  assert.equal(classifyDealDesk('EURJPY.GK'), DESK_KEYS.FOREX);
  assert.equal(classifyDealDesk('USDCHF.GK'), DESK_KEYS.FOREX);
  assert.equal(classifyDealDesk('AUDJPY'), DESK_KEYS.FOREX);
  assert.equal(classifyDealDesk(''), null);
  console.log('✅ [1/7] Klasifikasi simbol Gold&Nasdaq vs 9 Pair Forex akurat.');

  // 2. Routing ke Grup Investor masing-masing + Grup The Founder Admin (-5568396155)
  const prevAdmin = process.env.FOUNDER_ADMIN_CHAT_ID;
  const prevGold = process.env.GOLD_REPORT_CHAT_ID;
  const prevFx = process.env.FOREX_REPORT_CHAT_ID;
  const prevIncludeAdmin = process.env.DESK_PERF_INCLUDE_ADMIN;
  process.env.FOUNDER_ADMIN_CHAT_ID = '-5568396155';
  process.env.GOLD_REPORT_CHAT_ID = '-5568396155;-1004442843454';
  process.env.FOREX_REPORT_CHAT_ID = '-5568396155;-1005775570342';
  delete process.env.DESK_PERF_INCLUDE_ADMIN;

  const cfg = getDeskReportConfig();
  assert.deepEqual(cfg.goldNasdaqChatIds, ['-5568396155', '-1004442843454']);
  assert.deepEqual(cfg.forexChatIds, ['-5568396155', '-1005775570342']);
  assert.equal(cfg.challengeTargetPct, 25);
  assert.equal(cfg.baseCapitalUsd, 10000);

  // Bila suatu saat DESK_PERF_INCLUDE_ADMIN=false, hanya grup investor yang disasar
  process.env.DESK_PERF_INCLUDE_ADMIN = 'false';
  const cfgInvestorOnly = getDeskReportConfig();
  assert.deepEqual(cfgInvestorOnly.goldNasdaqChatIds, ['-1004442843454']);
  assert.deepEqual(cfgInvestorOnly.forexChatIds, ['-1005775570342']);

  if (prevAdmin !== undefined) process.env.FOUNDER_ADMIN_CHAT_ID = prevAdmin;
  if (prevGold !== undefined) process.env.GOLD_REPORT_CHAT_ID = prevGold;
  if (prevFx !== undefined) process.env.FOREX_REPORT_CHAT_ID = prevFx;
  if (prevIncludeAdmin !== undefined) process.env.DESK_PERF_INCLUDE_ADMIN = prevIncludeAdmin;
  else delete process.env.DESK_PERF_INCLUDE_ADMIN;
  console.log('✅ [2/7] Routing ke 2 grup Investor (-1004442843454 & -1005775570342) + Founder Admin (-5568396155) tervalidasi.');

  // 3. Rekonsiliasi akuntansi terisolasi antara Gold&Nasdaq + Forex = Total Akun
  const sampleDeals = [
    { ticket: 1001, time: '2026.12.01 15:20:00', symbol: 'XAUUSD.GK', volume: 0.10, profit: 225.00, commission: -2.50, swap: 0 },
    { ticket: 1002, time: '2026.12.01 18:10:00', symbol: 'GBPUSD.GK', volume: 0.40, profit: 140.00, commission: -4.00, swap: -0.50 },
    { ticket: 1003, time: '2026.12.02 21:40:00', symbol: 'NQ20R.GK', volume: 0.10, profit: 310.00, commission: -2.00, swap: 0 },
    { ticket: 1004, time: '2026.12.02 22:05:00', symbol: 'EURJPY.GK', volume: 0.40, profit: 185.00, commission: -4.00, swap: 1.20 },
    { ticket: 1005, time: '2026.12.03 16:30:00', symbol: 'XAUUSD.GK', volume: 0.10, profit: 195.00, commission: -2.50, swap: 0 }
    // Perhatikan: tanggal 2026-12-03 sengaja TIDAK ada deal Forex untuk menguji skip 0-trade!
  ];

  const goldSnap = computeDeskPerformanceSnapshot({
    deals: sampleDeals,
    desk: DESK_KEYS.GOLD_NASDAQ,
    asOfDateKey: '2026-12-03',
    baseCapitalUsd: 10000,
    challengeTargetPct: 25,
    accountLogin: '39353843'
  });

  const fxSnap = computeDeskPerformanceSnapshot({
    deals: sampleDeals,
    desk: DESK_KEYS.FOREX,
    asOfDateKey: '2026-12-03',
    baseCapitalUsd: 10000,
    challengeTargetPct: 25,
    accountLogin: '39353843'
  });

  // Gold&Nasdaq total: (225 - 2.5) + (310 - 2.0) + (195 - 2.5) = 222.5 + 308 + 192.5 = +$723.00
  assert.equal(goldSnap.cumulative.totalNetUsd, 723);
  assert.equal(goldSnap.cumulative.currentBalance, 10723);
  assert.equal(goldSnap.daily.hasClosedDeals, true);
  assert.equal(goldSnap.daily.netUsd, 192.5);

  // Forex total: (140 - 4.5) + (185 - 2.8) = 135.5 + 182.2 = +$317.70, dan hari 2026-12-03 0 deal!
  assert.equal(fxSnap.cumulative.totalNetUsd, 317.7);
  assert.equal(fxSnap.cumulative.currentBalance, 10317.7);
  assert.equal(fxSnap.daily.hasClosedDeals, false);
  assert.equal(fxSnap.daily.dealsCount, 0);

  const combinedAccountNet = Math.round((goldSnap.cumulative.totalNetUsd + fxSnap.cumulative.totalNetUsd) * 100) / 100;
  const rawTotalNet = Math.round(
    sampleDeals.reduce((s, d) => s + d.profit + d.commission + d.swap, 0) * 100
  ) / 100;
  assert.equal(combinedAccountNet, rawTotalNet);
  console.log(`✅ [3/7] Rekonsiliasi akuntansi 100% klop: Gold&Nasdaq (+$${goldSnap.cumulative.totalNetUsd}) + Forex (+$${fxSnap.cumulative.totalNetUsd}) = +$${rawTotalNet}.`);

  // 4. Target Challenge +25% ($12,500) & tangga naik otomatis ke +50% ($15,000)
  const g1 = resolveActiveChallengeGoal(7.23, 10000, 25);
  assert.equal(g1.targetPct, 25);
  assert.equal(g1.targetBalanceUsd, 12500);
  const g2 = resolveActiveChallengeGoal(26.4, 10000, 25);
  assert.equal(g2.targetPct, 50);
  assert.equal(g2.targetBalanceUsd, 15000);
  console.log('✅ [4/7] Target Challenge +25% ($12,500) & tangga +50% ($15,000) bekerja presisi.');

  // 5. Uji Aturan Clean Feed (Skip 0-Trade) & Pengiriman Mingguan (2 Kartu Sekaligus)
  resetDeskLedgerMemoryCache();
  const sentMessages = [];
  const fakePhotoSender = async (chatId, buf, caption, opts) => {
    sentMessages.push({ chatId, bytes: buf.length, caption, filename: opts.filename });
    return { success: true, messageId: sentMessages.length };
  };
  const fakeRenderer = async (kind) => Buffer.from(`FAKE_JPEG_${kind}`);

  // Pada 2026-12-03: Gold&Nasdaq punya 1 closed deal -> TERKIRIM; Forex punya 0 closed deal -> SKIP!
  const dailyRun = await sendSegmentedDeskReports('DAILY', null, {
    force: true,
    skipLedgerPersistence: true,
    asOfDateKey: '2026-12-03',
    goldNasdaqChatIds: ['-1004442843454'],
    forexChatIds: ['-1005775570342'],
    mockLive: { account: { login: '39353843' }, deals: sampleDeals },
    customCardRenderer: fakeRenderer,
    customPhotoSender: fakePhotoSender
  });

  assert.equal(dailyRun.results.GOLD_NASDAQ.sent, true);
  assert.equal(dailyRun.results.FOREX.sent, false);
  assert.equal(dailyRun.results.FOREX.skippedZeroTrades, true);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].chatId, '-1004442843454');

  // Pada Sabtu 2026-12-05 (WEEKLY): Kedua desk punya transaksi minggu itu -> masing-masing terima 2 kartu (WEEKLY + CUMULATIVE) = 4 pesan!
  sentMessages.length = 0;
  const weeklyRun = await sendSegmentedDeskReports('WEEKLY', null, {
    force: true,
    skipLedgerPersistence: true,
    asOfDateKey: '2026-12-05',
    goldNasdaqChatIds: ['-1004442843454'],
    forexChatIds: ['-1005775570342'],
    mockLive: { account: { login: '39353843' }, deals: sampleDeals },
    customCardRenderer: fakeRenderer,
    customPhotoSender: fakePhotoSender
  });

  assert.equal(weeklyRun.results.GOLD_NASDAQ.sent, true);
  assert.equal(weeklyRun.results.FOREX.sent, true);
  assert.equal(sentMessages.length, 4);
  console.log('✅ [5/7] Aturan Clean Feed (skip 0-trade harian) & pengiriman paket 2 kartu mingguan berhasil.');

  // 6. Audit kerahasiaan indikator & panjang caption Telegram
  const captions = [
    formatDailyDeskCaption(goldSnap),
    formatWeeklyDeskCaption(goldSnap),
    formatCumulativeDeskCaption(goldSnap),
    formatWeeklyDeskCaption(fxSnap),
    formatCumulativeDeskCaption(fxSnap)
  ];
  for (const cap of captions) {
    assert.ok(cap.length <= 950, `Caption melebihi batas aman 950 karakter: ${cap.length}`);
    for (const rx of FORBIDDEN_INTERNAL_TERMS) {
      assert.equal(rx.test(cap), false, `Caption membocorkan istilah internal ${rx}: ${cap}`);
    }
  }
  console.log('✅ [6/7] Seluruh caption <= 950 karakter & 100% steril dari nama indikator internal.');

  // 7. Uji render JPEG nyata via Puppeteer
  const realJpeg = await renderDeskPerformanceCard('DAILY', goldSnap);
  assert.ok(Buffer.isBuffer(realJpeg), 'Output harus berupa Buffer');
  assert.equal(realJpeg[0], 0xff);
  assert.equal(realJpeg[1], 0xd8);
  assert.equal(realJpeg[2], 0xff);
  assert.ok(realJpeg.length > 20000 && realJpeg.length < 900000, `Ukuran JPEG tidak wajar: ${realJpeg.length} bytes`);
  console.log(`✅ [7/10] Render kartu Retina JPEG nyata sukses (${(realJpeg.length / 1024).toFixed(1)} KB).`);

  // 8. Uji Jadwal Institusional Lintas Tengah Malam (Gold&Nasdaq 07:00-02:00, Forex 06:00-01:00, TP Monitor 24 Jam)
  const prevEnd = process.env.GOLD_REPORT_END_HOUR;
  const prevFxEnd = process.env.FOREX_REPORT_END_HOUR;
  const prevChat = process.env.GOLD_REPORT_CHAT_ID;
  process.env.GOLD_REPORT_END_HOUR = '2';
  process.env.FOREX_REPORT_END_HOUR = '1';
  process.env.GOLD_REPORT_CHAT_ID = '-5568396155;-1004442843454';

  const schedCfg = getScheduleConfig();
  assert.equal(schedCfg.endHour, 2);
  assert.equal(schedCfg.forexEndHour, 1);

  // Jam 00:00 WIB Rabu dini hari: Gold, Nasdaq, & 9 Forex SEMUA masih aktif!
  const due00 = getSpecsDueForSlot({ weekday: 'Wed', hour: 0, minute: 0 }, schedCfg).map((s) => s.symbol);
  assert.equal(due00.length, 11);

  // Jam 01:00 WIB Rabu dini hari: Gold, Nasdaq, & 9 Forex evaluasi H1 terakhir!
  const due01 = getSpecsDueForSlot({ weekday: 'Wed', hour: 1, minute: 0 }, schedCfg).map((s) => s.symbol);
  assert.equal(due01.length, 11);

  // Jam 02:00 WIB Rabu dini hari: Forex SUDAH STOP, Gold & Nasdaq evaluasi M15 terakhir!
  const due02 = getSpecsDueForSlot({ weekday: 'Wed', hour: 2, minute: 0 }, schedCfg).map((s) => s.symbol);
  assert.deepEqual(due02, ['XAUUSD', 'NAS100']);

  // Jam 02:15 & 03:30 WIB Rabu subuh: 0 entry baru, TAPI decideTick tetap DUE dengan mode MONITOR_ONLY (pantau TP 24 jam)!
  assert.deepEqual(getSpecsDueForSlot({ weekday: 'Wed', hour: 2, minute: 15 }, schedCfg), []);
  const tick0330 = decideTick({ year: '2026', month: '12', day: '02', weekday: 'Wed', hour: 3, minute: 30 }, schedCfg);
  assert.equal(tick0330.send, true);
  assert.equal(tick0330.mode, 'MONITOR_ONLY');

  // Sabtu 03:00 WIB subuh (Wall Street masih buka): MONITOR_ONLY aktif, 0 entry baru; Sabtu 10:00 WIB: WEEKEND!
  const tickSat03 = decideTick({ year: '2026', month: '12', day: '05', weekday: 'Sat', hour: 3, minute: 0 }, schedCfg);
  assert.equal(tickSat03.send, true);
  assert.equal(tickSat03.mode, 'MONITOR_ONLY');
  assert.deepEqual(getSpecsDueForSlot({ weekday: 'Sat', hour: 3, minute: 0 }, schedCfg), []);
  assert.equal(decideTick({ year: '2026', month: '12', day: '05', weekday: 'Sat', hour: 10, minute: 0 }, schedCfg).reason, 'WEEKEND');

  // Senin 03:00 WIB subuh (sebelum sesi Tokyo buka jam 06:00 WIB): OUTSIDE_WINDOW!
  assert.equal(decideTick({ year: '2026', month: '11', day: '30', weekday: 'Mon', hour: 3, minute: 0 }, schedCfg).reason, 'OUTSIDE_WINDOW');

  if (prevEnd !== undefined) process.env.GOLD_REPORT_END_HOUR = prevEnd; else delete process.env.GOLD_REPORT_END_HOUR;
  if (prevFxEnd !== undefined) process.env.FOREX_REPORT_END_HOUR = prevFxEnd; else delete process.env.FOREX_REPORT_END_HOUR;
  if (prevChat !== undefined) process.env.GOLD_REPORT_CHAT_ID = prevChat; else delete process.env.GOLD_REPORT_CHAT_ID;
  console.log('✅ [8/10] Jadwal 19-Jam Lintas Tengah Malam (Gold/Nasdaq 07-02, Forex 06-01) + Pantau TP 24 Jam akurat.');

  // 9. Uji Formula Rekap Pagi 06:15 WIB & Rollover Sesi New York Dini Hari
  const prevDailyH = process.env.FOUNDER_RECAP_DAILY_HOUR;
  const prevDailyM = process.env.FOUNDER_RECAP_DAILY_MINUTE;
  const prevRecapChat = process.env.FOUNDER_ADMIN_CHAT_ID;
  process.env.FOUNDER_RECAP_DAILY_HOUR = '6';
  process.env.FOUNDER_RECAP_DAILY_MINUTE = '15';
  process.env.FOUNDER_ADMIN_CHAT_ID = '-5568396155';

  const rCfg = getRecapConfig();
  assert.equal(rCfg.dailyHour, 6);
  assert.equal(rCfg.dailyMinute, 15);
  assert.equal(decideRecapTick({ year: '2026', month: '12', day: '02', weekday: 'Wed', hour: 6, minute: 0 }, rCfg).kind, null);
  assert.equal(decideRecapTick({ year: '2026', month: '12', day: '02', weekday: 'Wed', hour: 6, minute: 15 }, rCfg).kind, 'DAILY');
  assert.equal(decideRecapTick({ year: '2026', month: '12', day: '05', weekday: 'Sat', hour: 8, minute: 0 }, rCfg).kind, 'WEEKLY');

  // Deal sesi NY Selasa malam pukul 23:30 WIB -> di mt5_bridge tercatat "2026.12.02 01:30:00" -> masuk sesi 2026-12-01!
  resetDeskLedgerMemoryCache();
  const overnightDeals = [
    { ticket: 7001, time: '2026.12.02 01:30:00', symbol: 'NQ20R.GK', volume: 0.10, profit: 280.00, commission: -2.00, swap: 0 }
  ];
  const morningDeliveries = [];
  const morningRes = await sendSegmentedDeskReports(
    'DAILY',
    { year: '2026', month: '12', day: '02', weekday: 'Wed', hour: 6, minute: 15 },
    {
      force: true,
      skipLedgerPersistence: true,
      goldNasdaqChatIds: ['-1004442843454'],
      forexChatIds: ['-1005775570342'],
      mockLive: { account: { login: '39353843' }, deals: overnightDeals },
      customCardRenderer: fakeRenderer,
      customPhotoSender: async (cid, buf, cap) => {
        morningDeliveries.push({ cid, cap });
        return { success: true };
      }
    }
  );
  assert.equal(morningRes.asOfDateKey, '2026-12-01');
  assert.equal(morningRes.results.GOLD_NASDAQ.sent, true);
  assert.equal(morningRes.results.GOLD_NASDAQ.netUsd, 278);
  assert.equal(morningRes.results.FOREX.skippedZeroTrades, true);

  if (prevDailyH !== undefined) process.env.FOUNDER_RECAP_DAILY_HOUR = prevDailyH; else delete process.env.FOUNDER_RECAP_DAILY_HOUR;
  if (prevDailyM !== undefined) process.env.FOUNDER_RECAP_DAILY_MINUTE = prevDailyM; else delete process.env.FOUNDER_RECAP_DAILY_MINUTE;
  if (prevRecapChat !== undefined) process.env.FOUNDER_ADMIN_CHAT_ID = prevRecapChat; else delete process.env.FOUNDER_ADMIN_CHAT_ID;
  console.log('✅ [9/10] Rekap Pagi 06:15 WIB merangkum penuh profit tengah malam NY sesi kemarin dengan presisi.');

  // 10. Audit Pengumuman Resmi ke-2 Grup Investor (bebas bocoran indikator & di bawah batas Telegram)
  for (const notice of [GOLD_NASDAQ_UPGRADE_NOTICE, FOREX_UPGRADE_NOTICE]) {
    assert.ok(notice.length < 2000);
    for (const rx of FORBIDDEN_INTERNAL_TERMS) {
      assert.equal(rx.test(notice), false, `Pengumuman grup membocorkan istilah internal ${rx}`);
    }
  }
  console.log('✅ [10/10] Draft pengumuman kedua grup Investor 100% steril dari istilah indikator rahasia.\n');

  console.log('🎉 SEMUA PENGUJIAN LULUS SEMPURNA (10/10 PASS)!');
}

runTests().catch((err) => {
  console.error('❌ Pengujian gagal:', err);
  process.exit(1);
});
