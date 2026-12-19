/**
 * ============================================================
 * test_institutional_quant_upgrades.mjs
 * Uji 6 Fitur Institutional Quant XAUUSD M15 Sniper Engine
 * ============================================================
 * Menguji secara deterministik (tanpa API eksternal):
 *   1. Fast-Lock TP1 (0.8R) + Auto-Breakeven (TP2 1.8R, TP3 3.0R)
 *   2. Intraday VWAP + Standard Deviation Bands (±2 SD Anti-Pucuk & Bonus Skor)
 *   3. Choppiness Index (CHOP 14) — Pembunuh Pasar Sideways (> 61.8 -> CHOPPY_MARKET)
 *   4. Room-to-Run Guard (BLOCKED_BY_OPPOSING_ZONE saat jarak tembok < jarak TP1)
 *   5. Self-Learning Adaptive Threshold dari Jurnal Firestore (perketat skor sesi lemah)
 *   6. Live Auto-Update Notification saat TP1 (Breakeven), TP2, atau TP3 tersentuh
 * ============================================================
 */

import assert from 'node:assert/strict';
import * as ti from '../src/utils/technicalIndicators.js';
import * as signalService from '../src/services/goldSignalService.js';
import * as journalService from '../src/services/signalJournalService.js';
import * as recapService from '../src/services/signalRecapService.js';

let passed = 0;
function ok(label) {
  console.log(`  ✅ [PASS] ${label}`);
  passed++;
}

console.log('====================================================');
console.log('🔥 UJI 6 IDE INSTITUTIONAL QUANT — XAUUSD M15 SNIPER');
console.log('====================================================\n');

// ============================================================
// 1. FAST-LOCK TP1 (0.8R) + AUTO-BREAKEVEN (TP2 1.8R, TP3 3.0R)
// ============================================================
console.log('1️⃣  Fast-Lock TP1 (0.8R) + Auto-Breakeven');
{
  const analyses = [{
    timeframe: 'M15',
    totalScore: 7,
    lastPrice: 3800.0,
    atr: 5.0,
    plan: { direction: 'BUY', stopLoss: 3790.0 } // Risk = $10
  }];

  const plan = signalService.buildSignalPlan({
    analyses,
    direction: 'BUY',
    livePrice: 3800.0,
    symbol: 'XAUUSD'
  });

  assert.ok(plan, 'Rencana sinyal tersusun');
  assert.strictEqual(plan.entry, 3800.0);
  assert.strictEqual(plan.stopLoss, 3790.0);
  assert.strictEqual(plan.riskUsd, 10.0);

  // TP1 = +0.8R ($3808), TP2 = +1.8R ($3818), TP3 = +3.0R ($3830)
  assert.strictEqual(plan.takeProfits[0].price, 3808.0, 'TP1 dipatok di 0.8R ($3808)');
  assert.strictEqual(plan.takeProfits[0].riskReward, '1:0.8');
  assert.strictEqual(plan.takeProfits[1].price, 3818.0, 'TP2 dipatok di 1.8R ($3818)');
  assert.strictEqual(plan.takeProfits[1].riskReward, '1:1.8');
  assert.strictEqual(plan.takeProfits[2].price, 3830.0, 'TP3 dipatok di 3.0R ($3830)');
  assert.strictEqual(plan.takeProfits[2].riskReward, '1:3');

  // Breakeven trigger di TP1 (0.8R = $3808) & trailing mulai di TP2 (1.8R = $3818)
  assert.strictEqual(plan.breakeven.triggerPrice, 3808.0, 'Breakeven aktif begitu harga menyentuh 0.8R');
  assert.strictEqual(plan.breakeven.moveStopTo, 3800.0, 'Stop loss digeser ke Entry (Risk-Free)');
  assert.strictEqual(plan.trailing.startPrice, 3818.0, 'Trailing dimulai di 1.8R');
  ok('buildSignalPlan menempatkan TP1=0.8R, TP2=1.8R, TP3=3.0R & Breakeven cepat di 0.8R');

  // Simulasi di Jurnal: harga naik +0.85R ($3808.50, belum sampai 1.0R) lalu memantul turun kena SL ($3789)
  const signalDoc = {
    direction: 'BUY',
    entry: 3800.0,
    stopLoss: 3790.0,
    releasedAt: '2026-11-02T08:00:00.000Z'
  };
  const excursion = journalService.trackExcursion(signalDoc, [
    { time: '2026-11-02T08:15:00.000Z', high: 3808.5, low: 3799.0 }, // +0.85R -> TP1 (0.8R) kena!
    { time: '2026-11-02T08:30:00.000Z', high: 3802.0, low: 3788.0 }  // Balik ke SL -> sudah Breakeven!
  ]);

  assert.strictEqual(excursion.maxTpHit, 1, 'Setup yang mencapai +0.85R resmi mengunci TP1 (0.8R)');
  assert.strictEqual(excursion.status, 'BREAKEVEN', 'Setelah +0.85R tercapai, pantulan ke SL berakhir BREAKEVEN (bukan SL)');
  assert.strictEqual(excursion.finalR, 0, 'Final R adalah 0R (Risk-Free), bukan -1R');
  ok('trackExcursion mengunci Auto-Breakeven pada +0.85R sehingga mustahil tercatat kalah (SL)');
}

// ============================================================
// 2. INTRADAY VWAP + STANDARD DEVIATION BANDS (±2 SD)
// ============================================================
console.log('\n2️⃣  Intraday VWAP + Standard Deviation Bands (±2 SD)');
{
  // Buat 24 candle M15 sekitar $3800, lalu candle terakhir melonjak ekstrem di atas VWAP + 2 SD
  const candlesOverbought = [];
  for (let i = 0; i < 23; i++) {
    const base = 3800 + (i % 2 === 0 ? 1 : -1);
    candlesOverbought.push({
      time: `2026-11-02T${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}:00.000Z`,
      open: base - 0.5,
      high: base + 1.0,
      low: base - 1.0,
      close: base + 0.5,
      volume: 1000
    });
  }
  // Candle ke-24: lonjakan ekstrem ke 3825 (jauh di atas VWAP + 2 SD)
  candlesOverbought.push({
    time: '2026-11-02T05:45:00.000Z',
    open: 3802,
    high: 3826,
    low: 3802,
    close: 3825,
    volume: 1500
  });

  const vwapOb = ti.calculateIntradayVwap(candlesOverbought);
  assert.ok(vwapOb.vwap != null && vwapOb.sd > 0, 'VWAP dan SD terhitung');
  assert.strictEqual(vwapOb.overbought2Sd, true, 'Mendeteksi harga di atas VWAP + 2 SD');
  assert.strictEqual(vwapOb.position, 'ABOVE_UPPER_2SD');

  // Uji Gerbang Anti-Pucuk: skor M15 tinggi (+7 BUY), tapi harga > VWAP + 2 SD -> DITAHAN!
  const gateOb = signalService.evaluateConfluence([{
    timeframe: 'M15',
    totalScore: 7,
    vwapAnalysis: vwapOb
  }]);
  assert.strictEqual(gateOb.aligned, false, 'Sinyal BUY di atas VWAP +2 SD wajib ditahan');
  assert.strictEqual(gateOb.reason, 'VWAP_OVEREXTENDED');
  ok('Filter Anti-Pucuk menahan sinyal BUY saat harga berada di atas VWAP +2 SD (VWAP_OVEREXTENDED)');

  // Uji Bonus Akurasi Pantulan VWAP dengan dukungan volume
  const candlesBounce = [];
  for (let i = 0; i < 23; i++) {
    const base = 3800 + Math.sin(i) * 4;
    candlesBounce.push({
      time: `2026-11-02T${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}:00.000Z`,
      open: base - 1,
      high: base + 2,
      low: base - 2,
      close: base + 1,
      volume: 1000
    });
  }
  const baseVwap = ti.calculateIntradayVwap(candlesBounce).vwap;
  // Candle terakhir menyentuh tepat garis VWAP lalu memantul naik dengan volume tinggi (2000 > avg 1000)
  candlesBounce.push({
    time: '2026-11-02T05:45:00.000Z',
    open: baseVwap + 0.1,
    high: baseVwap + 2.2,
    low: baseVwap - 0.2,
    close: baseVwap + 1.8,
    volume: 2200
  });
  const vwapBounce = ti.calculateIntradayVwap(candlesBounce);
  assert.ok(vwapBounce.score > 0, `Pantulan sehat di atas VWAP dengan volume mendapat bonus skor (+${vwapBounce.score})`);
  ok(`Bonus akurasi VWAP aktif: pantulan di atas garis VWAP + volume tinggi memberi skor +${vwapBounce.score}`);
}

// ============================================================
// 3. CHOPPINESS INDEX (CHOP 14) — PEMBUNUH PASAR SIDEWAYS
// ============================================================
console.log('\n3️⃣  Choppiness Index (CHOP 14)');
{
  // Pasar sideways bolak-balik di kotak sempit $3800-$3804 selama 20 candle
  const sidewaysCandles = [];
  for (let i = 0; i < 20; i++) {
    const up = i % 2 === 0;
    sidewaysCandles.push({
      time: `2026-11-02T${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}:00.000Z`,
      open: up ? 3800.5 : 3803.5,
      high: 3804.0,
      low: 3800.0,
      close: up ? 3803.5 : 3800.5,
      volume: 1000
    });
  }

  const chopSideways = ti.choppinessIndex(sidewaysCandles, 14);
  assert.ok(chopSideways.value > 61.8, `CHOP pasar sideways = ${chopSideways.value} (> 61.8)`);
  assert.strictEqual(chopSideways.isChoppy, true);
  assert.strictEqual(chopSideways.regime, 'CHOPPY_SIDEWAYS');

  // Pasar tren mulus naik terus
  const trendCandles = [];
  for (let i = 0; i < 20; i++) {
    const p = 3800 + i * 3;
    trendCandles.push({
      time: `2026-11-02T${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}:00.000Z`,
      open: p,
      high: p + 3.2,
      low: p - 0.2,
      close: p + 3.0,
      volume: 1500
    });
  }
  const chopTrend = ti.choppinessIndex(trendCandles, 14);
  assert.ok(chopTrend.value < 38.2, `CHOP pasar tren kuat = ${chopTrend.value} (< 38.2)`);
  assert.strictEqual(chopTrend.isChoppy, false);

  // Gerbang otomatis menahan sinyal saat CHOP > 61.8
  const gateChoppy = signalService.evaluateConfluence([{
    timeframe: 'M15',
    totalScore: 8,
    choppiness: chopSideways
  }]);
  assert.strictEqual(gateChoppy.aligned, false);
  assert.strictEqual(gateChoppy.reason, 'CHOPPY_MARKET');
  ok(`Choppiness Index akurat (Sideways CHOP=${chopSideways.value} -> CHOPPY_MARKET, Tren CHOP=${chopTrend.value} -> lolos)`);
}

// ============================================================
// 4. ROOM-TO-RUN GUARD (BLOCKED_BY_OPPOSING_ZONE)
// ============================================================
console.log('\n4️⃣  Room-to-Run Guard (Jangan Entry Menghadap Tembok Besar)');
{
  // Rencana BUY di $3800, SL $3790 (Risk $10) -> TP1 (0.8R) di $3808 (butuh ruang gerak $8.00)
  const plan = {
    direction: 'BUY',
    entry: 3800.0,
    stopLoss: 3790.0,
    riskUsd: 10.0,
    takeProfits: [
      { level: 'TP1', price: 3808.0, riskReward: '1:0.8' },
      { level: 'TP2', price: 3818.0, riskReward: '1:1.8' },
      { level: 'TP3', price: 3830.0, riskReward: '1:3' }
    ]
  };

  // Kasus A: Ada Bearish Order Block belum termitigasi di $3804.50 (jarak cuma $4.50 < $8.00 TP1)
  const blockedRes = signalService.evaluateRoomToRun({
    plan,
    analyses: [{
      timeframe: 'M15',
      orderBlocks: {
        bearish: { low: 3804.5, high: 3807.0, mitigated: false }
      },
      levels: { resistances: [3815.0], supports: [3788.0] }
    }]
  });
  assert.strictEqual(blockedRes.blocked, true);
  assert.strictEqual(blockedRes.reason, 'BLOCKED_BY_OPPOSING_ZONE');
  assert.strictEqual(blockedRes.roomToRunUsd, 4.5);
  assert.strictEqual(blockedRes.requiredTp1Usd, 8.0);
  ok('Sinyal BUY ditahan (BLOCKED_BY_OPPOSING_ZONE) saat Bearish OB berjarak $4.50 (< $8.00 TP1)');

  // Kasus B: Tembok terdekat berada di $3814.00 (jarak $14.00 >= $8.00 TP1) -> Bebas melaju!
  const clearRes = signalService.evaluateRoomToRun({
    plan,
    analyses: [{
      timeframe: 'M15',
      orderBlocks: {
        bearish: { low: 3814.0, high: 3817.0, mitigated: false }
      },
      levels: { resistances: [3815.0], supports: [3788.0] }
    }]
  });
  assert.strictEqual(clearRes.blocked, false);
  assert.strictEqual(clearRes.reason, 'CLEAR_ROOM_TO_RUN');
  ok('Sinyal BUY diizinkan rilis saat jarak ke tembok lawan ($14.00) lebih lebar dari TP1 ($8.00)');
}

// ============================================================
// 5. SELF-LEARNING ADAPTIVE THRESHOLD DARI JURNAL FIRESTORE
// ============================================================
console.log('\n5️⃣  Self-Learning Adaptive Threshold dari Jurnal Firestore');
{
  // Riwayat jurnal: Sesi LONDON punya akurasi 83.3% (5 menang dari 6),
  // sedangkan Sesi ASIA cuma 33.3% (2 menang dari 6 sinyal).
  const history = [
    // LONDON: 5 menang, 1 kalah (83.3%)
    { status: 'TP3', maxTpHit: 3, session: 'LONDON' },
    { status: 'BREAKEVEN', maxTpHit: 1, session: 'LONDON' },
    { status: 'TP3', maxTpHit: 3, session: 'LONDON' },
    { status: 'BREAKEVEN', maxTpHit: 2, session: 'LONDON' },
    { status: 'TP3', maxTpHit: 3, session: 'LONDON' },
    { status: 'SL', maxTpHit: 0, session: 'LONDON' },
    // ASIA: 2 menang, 4 kalah (33.3%)
    { status: 'SL', maxTpHit: 0, session: 'ASIA' },
    { status: 'BREAKEVEN', maxTpHit: 1, session: 'ASIA' },
    { status: 'SL', maxTpHit: 0, session: 'ASIA' },
    { status: 'SL', maxTpHit: 0, session: 'ASIA' },
    { status: 'TP3', maxTpHit: 3, session: 'ASIA' },
    { status: 'SL', maxTpHit: 0, session: 'ASIA' }
  ];

  const asiaAdaptive = journalService.computeAdaptiveSessionThreshold(history, 'ASIA', 5);
  assert.strictEqual(asiaAdaptive.adapted, true, 'Sesi ASIA otomatis diperketat');
  assert.strictEqual(asiaAdaptive.bonusScore, 2, 'Akurasi ASIA 33.3% memicu +2 poin ekstra');
  assert.strictEqual(asiaAdaptive.effectiveMinScore, 7, 'Syarat skor sesi ASIA naik dari 5 menjadi 7 (hanya setup A+)');

  const londonAdaptive = journalService.computeAdaptiveSessionThreshold(history, 'LONDON', 5);
  assert.strictEqual(londonAdaptive.adapted, false, 'Sesi LONDON yang akurat tidak diperketat');
  assert.strictEqual(londonAdaptive.effectiveMinScore, 5, 'Syarat skor sesi LONDON tetap 5');
  ok(`Self-Learning Adaptive Threshold memperketat sesi ASIA ke skor >= ${asiaAdaptive.effectiveMinScore} (+${asiaAdaptive.bonusScore}) dan menjaga sesi LONDON di >= ${londonAdaptive.effectiveMinScore}`);
}

// ============================================================
// 6. LIVE AUTO-UPDATE NOTIFICATION SAAT TP1 / TP2 / TP3 KENA
// ============================================================
console.log('\n6️⃣  Live Auto-Update Notification (TP1 Breakeven, TP2, TP3)');
{
  const sampleSignal = {
    symbol: 'XAUUSD',
    direction: 'SELL',
    entry: 3876.72,
    stopLoss: 3935.48,
    takeProfits: [
      { level: 'TP1', price: 3829.71, riskReward: '1:0.8' },
      { level: 'TP2', price: 3770.95, riskReward: '1:1.8' },
      { level: 'TP3', price: 3700.44, riskReward: '1:3' }
    ]
  };

  const notifTp1 = signalService.formatTpHitNotification(sampleSignal, 1);
  assert.ok(notifTp1.includes('TP1 TERCAPAI ($3829.71)'), 'Pesan TP1 memuat harga TP1');
  assert.ok(notifTp1.includes('geser Stop Loss ke Entry'), 'Pesan TP1 menginstruksikan geser SL ke Entry (Breakeven)');
  assert.ok(notifTp1.includes('3876.72'), 'Pesan TP1 menyebut harga Entry');
  assert.ok(notifTp1.includes('100% bebas risiko'), 'Pesan TP1 menegaskan posisi bebas risiko');

  const notifTp2 = signalService.formatTpHitNotification(sampleSignal, 2);
  assert.ok(notifTp2.includes('TP2 TERCAPAI ($3770.95 / +1.8R)'), 'Pesan TP2 memuat harga TP2 & +1.8R');

  const notifTp3 = signalService.formatTpHitNotification(sampleSignal, 3);
  assert.ok(notifTp3.includes('FULL TARGET TP3 TERCAPAI (+3.0R)!'), 'Pesan TP3 memuat pengumuman Full Target +3.0R');
  assert.ok(notifTp3.includes('3700.44'), 'Pesan TP3 memuat harga TP3');
  ok('Format notifikasi otomatis TP1 (Breakeven), TP2 (+1.8R), dan TP3 (+3.0R) sesuai spesifikasi');

  // Pastikan alasan gerbang baru terdaftar di Recap Admin
  const gateBlock = recapService.formatGateBlock({
    evaluasi: 50,
    rilis: 2,
    alasan: {
      CHOPPY_MARKET: 18,
      VWAP_OVEREXTENDED: 9,
      BLOCKED_BY_OPPOSING_ZONE: 7
    }
  });
  assert.ok(gateBlock.includes('Choppiness Index'), 'Recap menampilkan label CHOPPY_MARKET');
  assert.ok(gateBlock.includes('VWAP'), 'Recap menampilkan label VWAP_OVEREXTENDED');
  assert.ok(gateBlock.includes('Order Block / SNR lawan'), 'Recap menampilkan label BLOCKED_BY_OPPOSING_ZONE');
  ok('Recap Harian & Mingguan mengenali ketiga alasan gerbang baru dengan bahasa manusia');
}

console.log('\n====================================================');
console.log(`🎉 SELURUH ${passed} PENGUJIAN 6 FITUR QUANT LULUS SEMPURNA!`);
console.log('====================================================');
