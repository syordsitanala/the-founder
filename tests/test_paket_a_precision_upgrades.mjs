/**
 * ============================================================
 * test_paket_a_precision_upgrades.mjs
 * Uji Forensik 4 Upgrade Presisi Paket A (Berdasarkan Histori Riil)
 * ============================================================
 *   1. Kalibrasi DNA TP1 Fast-Lock (0.85R Smooth Grinders, 0.90R Runners)
 *      -> Replay kasus nyata USDCHF SELL (+1.07R) wajib mengunci profit, bukan SL!
 *   2. Progressive Ratchet Stop pada TP2 (TP2 Hit -> Kunci SL di TP1 / TP2_LOCK)
 *      + Scale-Out R Accounting (40% TP1 + 30% TP2 + 30% TP3)
 *   3. Penutupan Celah Low-ADX Sweep (ADX < 18 tetap ditolak meski ada Sweep)
 *      + FRIDAY_NIGHT_SHIELD (Blokir sinyal baru Jumat >= 20:00 WIB)
 *   4. Pengetatan Seleksi Khusus USDJPY & AUDJPY (+1 baseScorePenalty)
 * ============================================================
 */

import assert from 'node:assert/strict';
import * as specs from '../src/config/symbolSpecs.js';
import * as signalService from '../src/services/goldSignalService.js';
import * as journalService from '../src/services/signalJournalService.js';
import * as recapService from '../src/services/signalRecapService.js';

let passed = 0;
function ok(label) {
  console.log(`  ✅ [PASS] ${label}`);
  passed++;
}

console.log('==============================================================');
console.log('🎯 UJI 4 UPGRADE PRESISI PAKET A — FORENSIC LIVE HISTORY FIXES');
console.log('==============================================================\n');

// 1. Replay Kasus Nyata USDCHF SELL (+1.07R MFE) & Kalibrasi TP1
{
  const chfSpec = specs.getSymbolSpec('USDCHF');
  const eurSpec = specs.getSymbolSpec('EURUSD');
  const guSpec = specs.getSymbolSpec('GBPUSD');
  assert.deepStrictEqual(chfSpec.tpMultipliers, [0.85, 1.85, 2.8]);
  assert.deepStrictEqual(eurSpec.tpMultipliers, [0.85, 1.85, 2.8]);
  assert.deepStrictEqual(guSpec.tpMultipliers, [0.9, 2.1, 3.2]);

  // Replay USDCHF SELL @ 0.83605, SL 0.83796 (risiko 19.1 pips = 0.00191)
  const usdchfPlan = signalService.buildSignalPlan({
    analyses: [{
      timeframe: 'H1',
      totalScore: -7,
      lastPrice: 0.83605,
      atr: 0.00098,
      plan: { direction: 'SELL', stopLoss: 0.83796 }
    }],
    direction: 'SELL',
    livePrice: 0.83605,
    symbol: 'USDCHF'
  });

  // Harga turun sejauh +1.07R (ke 0.83400), lalu Senin pagi memantul ke 0.83800
  const replay = journalService.trackExcursion(
    { ...usdchfPlan, releasedAt: '2026-11-27T14:00:09.000Z' },
    [
      { time: '2026-11-27T16:00:00.000Z', high: 0.83620, low: 0.83400 }, // MFE +1.07R -> lewati TP1 (0.85R = 0.83443)!
      { time: '2026-11-30T05:30:00.000Z', high: 0.83810, low: 0.83550 }  // Balik arah
    ]
  );

  assert.strictEqual(replay.maxTpHit, 1, 'Replay USDCHF sekarang sukses mengunci TP1 (0.85R)');
  assert.notStrictEqual(replay.status, 'SL', 'Replay USDCHF tidak lagi berakhir SL (-1R)!');
  assert.strictEqual(replay.status, 'BREAKEVEN');
  assert.strictEqual(replay.finalR, 0);
  assert.ok(replay.scaleOutR > 0.3, `Scale-Out R USDCHF mencatat profit parsial +${replay.scaleOutR}R`);
  ok(`Replay kasus nyata USDCHF (+1.07R) terselamatkan: dari -1.0R SL menjadi BREAKEVEN (+${replay.scaleOutR}R Scale-Out)`);
}

// 2. Progressive Ratchet Lock saat TP2 Tercapai (TP2 Hit -> Kunci SL di TP1)
{
  const gbpSignal = {
    symbol: 'GBPUSD',
    direction: 'SELL',
    entry: 1.30871,
    stopLoss: 1.31190, // risiko 31.9 pips (0.00319)
    releasedAt: '2026-11-30T01:00:10.000Z',
    takeProfits: [
      { level: 'TP1', price: 1.30584, rMultiple: 0.9 },
      { level: 'TP2', price: 1.30265, rMultiple: 1.9 },
      { level: 'TP3', price: 1.29914, rMultiple: 3.0 }
    ]
  };

  // Bar 1: menyentuh TP2 (1.30140 = +2.29R). Bar 2: memantul naik melewati TP1 (1.30600)
  const ex = journalService.trackExcursion(gbpSignal, [
    { time: '2026-11-30T15:00:00.000Z', high: 1.30700, low: 1.30140 },
    { time: '2026-11-30T17:00:00.000Z', high: 1.30620, low: 1.30300 }
  ]);

  assert.strictEqual(ex.maxTpHit, 2);
  assert.strictEqual(ex.status, 'TP2_LOCK', 'Setelah TP2 kena, pantulan ke TP1 dikunci sebagai kemenangan TP2_LOCK');
  assert.strictEqual(ex.finalR, 0.9, 'Runner dikunci profit di level TP1 (+0.9R), bukan jatuh ke 0R Entry');
  assert.ok(ex.scaleOutR >= 1.15, `Scale-Out R mengunci +${ex.scaleOutR}R`);

  const stats = journalService.computeRecapStats([ex]);
  assert.strictEqual(stats.menang, 1, 'TP2_LOCK dihitung sebagai transaksi menang di statistik recap');

  const notif2 = signalService.formatTpHitNotification(gbpSignal, 2);
  assert.ok(notif2.includes('1.30584'), 'Notifikasi TP2 menginstruksikan kunci SL ke harga TP1 (1.30584)');
  assert.deepStrictEqual(signalService.findRecipeLeak(notif2), [], 'Notifikasi TP2 bebas dari kebocoran resep');
  ok(`Progressive Ratchet Lock aktif: TP2 otomatis mengunci SL di TP1 (+${ex.finalR}R runner / +${ex.scaleOutR}R scale-out)`);
}

// 3. Penutupan Celah Low-ADX Sweep & Friday Night Shield
{
  // Kasus ADX 14.3 dengan Liquidity Sweep (persis telemetri USDCHF Jumat lalu) -> WAJIB DITOLAK!
  const deadSweepEval = signalService.evaluateConfluence([{
    timeframe: 'H1',
    totalScore: -6,
    adx: { value: 14.3 },
    htfAnchor: { bias: 'BEARISH', h4Bias: 'BEARISH', htfAdx: 16.0, barsCount: 60 },
    marketStructure: { event: 'BEARISH_LIQUIDITY_SWEEP', score: -2 }
  }], { symbol: 'USDCHF', minScore: 5 });

  assert.strictEqual(deadSweepEval.aligned, false, 'ADX 14.3 wajib ditolak meski ada Liquidity Sweep');
  assert.strictEqual(deadSweepEval.reason, 'LOW_ADX_RANGING');
  ok('Celah Low-ADX Sweep tertutup: sinyal Forex dengan ADX 14.3 tetap ditolak (LOW_ADX_RANGING)');

  // Kasus Jumat jam 21:00 WIB -> WAJIB DITAHAN oleh FRIDAY_NIGHT_SHIELD!
  const fridayNightEval = signalService.evaluateConfluence([{
    timeframe: 'H1',
    totalScore: -9,
    adx: { value: 32.0 },
    htfAnchor: { bias: 'BEARISH', h4Bias: 'BEARISH', htfAdx: 29.0, barsCount: 60 }
  }], { symbol: 'EURUSD', minScore: 5, weekday: 'Fri', hourWib: 21 });

  assert.strictEqual(fridayNightEval.aligned, false);
  assert.strictEqual(fridayNightEval.reason, 'FRIDAY_NIGHT_SHIELD');

  // Kamis jam 21:00 WIB -> TETAP LOLOS!
  const thursdayNightEval = signalService.evaluateConfluence([{
    timeframe: 'H1',
    totalScore: -9,
    adx: { value: 32.0 },
    htfAnchor: { bias: 'BEARISH', h4Bias: 'BEARISH', htfAdx: 29.0, barsCount: 60 }
  }], { symbol: 'EURUSD', minScore: 5, weekday: 'Thu', hourWib: 21 });
  assert.strictEqual(thursdayNightEval.aligned, true);

  const gateTxt = recapService.formatGateBlock({ evaluasi: 10, rilis: 0, alasan: { FRIDAY_NIGHT_SHIELD: 4 } });
  assert.ok(gateTxt.includes('Friday Night Shield'));
  ok('FRIDAY_NIGHT_SHIELD menahan sinyal baru Jumat >= 20:00 WIB tanpa mengganggu hari Senin–Kamis');
}

// 4. Pengetatan Seleksi Khusus USDJPY, AUDJPY, & USDCHF (baseScorePenalty)
{
  assert.strictEqual(specs.getSymbolSpec('USDJPY').baseScorePenalty, 2);
  assert.strictEqual(specs.getSymbolSpec('AUDJPY').baseScorePenalty, 2);
  assert.strictEqual(specs.getSymbolSpec('USDCHF').baseScorePenalty, 1);
  assert.strictEqual(specs.getSymbolSpec('GBPUSD').baseScorePenalty, 0);
  assert.strictEqual(specs.getSymbolSpec('EURJPY').baseScorePenalty, 0);
  ok('USDJPY & AUDJPY (+2) serta USDCHF (+1) diperketat sementara GBPUSD & EURJPY tetap lincah');
}

console.log('\n==============================================================');
console.log(`🎉 SELURUH ${passed} PENGUJIAN PAKET A LULUS SEMPURNA!`);
console.log('==============================================================');
