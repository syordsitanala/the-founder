/**
 * ============================================================
 * test_mt5_order_monitor_routing.mjs
 * Uji Pemisahan 4 Kanal Telegram:
 *   1. Open & Close Order Akun #39353843 -> -5447847188 (Triveinvest-MT5-Live)
 *   2. Rekap Harian & Mingguan -> -5568396155 (The Founder Admin) SAJA
 *   3. Sinyal Gold & Nasdaq -> -1004442843454 (+ CC Admin)
 *   4. Sinyal 9 Pair Forex -> -1005775570342 (+ CC Admin)
 * ============================================================
 */

import 'dotenv/config';
import assert from 'node:assert/strict';
import axios from 'axios';
import orderMonitor from '../src/services/mt5OrderMonitorService.js';
import { getRecapConfig } from '../src/services/signalRecapService.js';
import { getScheduleConfig } from '../src/services/goldReportScheduler.js';

let passed = 0;
function ok(label) {
  console.log(`  ✅ [PASS] ${label}`);
  passed++;
}

console.log('==============================================================');
console.log('📡 UJI ROUTING 4 GRUP: ORDER #39353843 vs RECAP ADMIN vs INVESTOR');
console.log('==============================================================\n');

// 1. Verifikasi Konfigurasi Pemisahan Grup di .env
{
  const ordCfg = orderMonitor.getOrderMonitorConfig();
  const recapCfg = getRecapConfig();
  const schedCfg = getScheduleConfig();

  assert.strictEqual(ordCfg.enabled, true);
  assert.strictEqual(ordCfg.targetLogin, '39353843');
  assert.deepStrictEqual(ordCfg.chatIds, ['-5447847188'], 'Notifikasi Open/Close Order #39353843 wajib masuk ke -5447847188 SAJA');
  assert.deepStrictEqual(recapCfg.chatIds, ['-5568396155'], 'Rekap Harian & Mingguan wajib masuk ke The Founder Admin (-5568396155) SAJA');
  assert.ok(schedCfg.chatIds.includes('-1004442843454'), 'Gold & Nasdaq masuk ke -1004442843454');
  assert.ok(schedCfg.forexChatIds.includes('-1005775570342'), 'Forex masuk ke -1005775570342');
  ok('Konfigurasi 4 grup terpisah presisi (#39353843 -> -5447847188, Recap -> -5568396155)');
}

// 2. Simulasi Siklus Hidup Penuh Akun #39353843: Baseline -> Open Order -> No Duplicate -> Close Order Profit
{
  orderMonitor.resetOrderMonitorMemoryCache();
  const delivered = [];
  const mockSender = async (chatId, html) => {
    delivered.push({ chatId, html });
  };

  // Tick 1: Akun #39353843 kosong (0 posisi, 0 deal) -> inisialisasi baseline tanpa spam
  const t1 = await orderMonitor.checkAndNotifyAccountOrders({
    login: '39353843',
    server: 'TriveInvest-MT5-Live',
    status: 'CONNECTED',
    balance: 10000,
    equity: 10000,
    openPositions: [],
    tradeHistory: []
  }, { customSender: mockSender });
  assert.strictEqual(t1.initializedBaseline, true);
  assert.strictEqual(delivered.length, 0);

  // Tick 2: Order pertama dibuka pada #39353843 (SELL GBPUSD.GK 0.20 lot) -> kirim notif OPEN ke -5447847188!
  const t2 = await orderMonitor.checkAndNotifyAccountOrders({
    login: '39353843',
    server: 'TriveInvest-MT5-Live',
    status: 'CONNECTED',
    balance: 10000,
    equity: 10004.5,
    openPositions: [{
      ticket: 500101,
      symbol: 'GBPUSD.GK',
      type: 'SELL',
      volume: 0.20,
      openPrice: 1.30500,
      sl: 1.30750,
      tp: 1.29700,
      time: '2026.12.01 08:00:05',
      comment: 'TF-SIG-SELL'
    }],
    tradeHistory: []
  }, { customSender: mockSender });

  assert.strictEqual(t2.openedNotified, 1);
  assert.strictEqual(delivered.length, 1);
  assert.strictEqual(delivered[0].chatId, '-5447847188');
  assert.ok(delivered[0].html.includes('ORDER OPENED • SELL GBPUSD.GK (0.20 Lot)'));
  assert.ok(delivered[0].html.includes('#500101'));

  // Tick 3: Posisi masih terbuka yang sama -> TIDAK BOLEH duplikat kirim ulang!
  const t3 = await orderMonitor.checkAndNotifyAccountOrders({
    login: '39353843',
    server: 'TriveInvest-MT5-Live',
    status: 'CONNECTED',
    balance: 10000,
    equity: 10025.0,
    openPositions: [{
      ticket: 500101,
      symbol: 'GBPUSD.GK',
      type: 'SELL',
      volume: 0.20,
      openPrice: 1.30500,
      sl: 1.30500,
      tp: 1.29700,
      time: '2026.12.01 08:00:05'
    }],
    tradeHistory: []
  }, { customSender: mockSender });
  assert.strictEqual(t3.openedNotified, 0);
  assert.strictEqual(delivered.length, 1, 'Posisi yang masih berjalan tidak dikirim berulang kali');

  // Tick 4: Posisi ditutup profit (+$59.80) -> kirim notif CLOSE ke -5447847188!
  const t4 = await orderMonitor.checkAndNotifyAccountOrders({
    login: '39353843',
    server: 'TriveInvest-MT5-Live',
    status: 'CONNECTED',
    balance: 10059.80,
    equity: 10059.80,
    openPositions: [],
    tradeHistory: [{
      ticket: 900201,
      order: 500101,
      time: '2026.12.01 11:15:10',
      symbol: 'GBPUSD.GK',
      type: 'buy', // DEAL_ENTRY_OUT buy menutup posisi SELL
      volume: 0.20,
      price: 1.30201,
      commission: -1.20,
      swap: 0,
      profit: 61.00
    }]
  }, { customSender: mockSender });

  assert.strictEqual(t4.closedNotified, 1);
  assert.strictEqual(delivered.length, 2);
  assert.strictEqual(delivered[1].chatId, '-5447847188');
  assert.ok(delivered[1].html.includes('ORDER CLOSED PROFIT • GBPUSD.GK (0.20 Lot)'));
  assert.ok(delivered[1].html.includes('+$59.80'), 'Menghitung Net PnL bersih setelah komisi ($61.00 - $1.20 = +$59.80)');
  assert.ok(delivered[1].html.includes('$10,059.80'));

  // Akun lain (mis. RoboForex #37371127) diabaikan penuh agar tidak mengotori grup #39353843
  const ignoreOther = await orderMonitor.checkAndNotifyAccountOrders({
    login: '37371127',
    status: 'CONNECTED',
    openPositions: [{ ticket: 999, symbol: 'XAUUSD', type: 'BUY', volume: 0.08 }]
  }, { customSender: mockSender });
  assert.strictEqual(ignoreOther.checked, false);

  console.log('📋 Contoh Notifikasi OPEN ORDER (#39353843 -> -5447847188):\n' + delivered[0].html.replace(/<[^>]+>/g, '') + '\n');
  console.log('📋 Contoh Notifikasi CLOSE ORDER (#39353843 -> -5447847188):\n' + delivered[1].html.replace(/<[^>]+>/g, '') + '\n');
  ok('Deteksi real-time Open & Close Order #39353843 akurat, anti-duplikat, dan terisolasi dari akun lain');
}

// 2b. Uji Rekap Harian & Mingguan Auto-Trading by TheFounderAI ke grup TriveInvest-MT5-Live (-5447847188)
{
  const sentRecaps = [];
  const mockLive = {
    account: { login: '39353843', balance: 10245.50, equity: 10260.00, initialDeposit: 10000 },
    positions: [{ ticket: 500202, symbol: 'XAUUSD.GK', volume: 0.10 }],
    deals: [
      { ticket: 901, time: '2026.12.01 10:15:00', symbol: 'GBPUSD.GK', volume: 0.40, profit: 148.0, commission: -2.5, swap: 0 },
      { ticket: 902, time: '2026.12.01 16:30:00', symbol: 'EURJPY.GK', volume: 0.40, profit: 102.0, commission: -2.0, swap: 0 }
    ]
  };

  const rDaily = await orderMonitor.sendAutoTradingAccountRecap(
    'DAILY',
    { year: '2026', month: '12', day: '01' },
    { mockLive, customSender: async (cid, html) => sentRecaps.push({ cid, html }) }
  );
  assert.strictEqual(rDaily.sent, true);
  assert.strictEqual(sentRecaps[0].cid, '-5447847188');
  assert.ok(sentRecaps[0].html.includes('REKAP HARIAN • AUTO TRADING BY THEFOUNDERAI'));
  assert.ok(sentRecaps[0].html.includes('+$245.50'));

  const rWeekly = await orderMonitor.sendAutoTradingAccountRecap(
    'WEEKLY',
    { year: '2026', month: '12', day: '05' },
    { mockLive, customSender: async (cid, html) => sentRecaps.push({ cid, html }) }
  );
  assert.strictEqual(rWeekly.sent, true);
  assert.strictEqual(sentRecaps[1].cid, '-5447847188');
  assert.ok(sentRecaps[1].html.includes('REKAP MINGGUAN • AUTO TRADING BY THEFOUNDERAI'));
  assert.ok(sentRecaps[1].html.includes('🥇 <b>GBPUSD</b>: <b>+$145.50</b>'));

  console.log('📋 Contoh Rekap Harian Auto-Trading by TheFounderAI (-5447847188):\n' + sentRecaps[0].html.replace(/<[^>]+>/g, '') + '\n');
  ok('Rekap Harian & Mingguan Auto-Trading by TheFounderAI terkirim rapi & ramah user ke TriveInvest-MT5-Live (-5447847188)');
}

// 3. Verifikasi Live Read-Only getChat ke ke-4 Grup Telegram
{
  const token = process.env.GOLD_REPORT_BOT_TOKEN || process.env.TELEGRAM_SIGNAL_BOT_TOKEN;
  const rooms = [
    { name: 'Trive Order Feed (#39353843)', id: '-5447847188' },
    { name: 'The Founder Admin (Recaps)', id: '-5568396155' },
    { name: 'Investor Gold & Nasdaq', id: '-1004442843454' },
    { name: 'Investor Forex', id: '-1005775570342' }
  ];
  for (const r of rooms) {
    const res = await axios.get(`https://api.telegram.org/bot${token}/getChat`, {
      params: { chat_id: r.id },
      timeout: 10000
    });
    assert.strictEqual(res.data?.ok, true, `Bot wajib terhubung ke ${r.name} (${r.id})`);
    console.log(`  🔗 Connected: ${r.name} (${r.id}) → "${res.data.result.title}" [${res.data.result.type}]`);
  }
  ok('Verifikasi koneksi live bot sinyal ke seluruh 4 grup Telegram sukses 100%');
}

console.log('\n==============================================================');
console.log(`🎉 SELURUH ${passed} PENGUJIAN ROUTING ORDER & RECAP LULUS SEMPURNA!`);
console.log('==============================================================');
