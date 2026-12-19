/**
 * ============================================================
 * test_paket_b_institutional_strategies.mjs
 * Uji 3 Strategi Kelas Institusi Paket B:
 *   • B1: Asian Box Liquidity Sweep / London Judaskiss (XAUUSD, GBPUSD, EURUSD)
 *   • B2: Wall Street Cash Open ORB — Adaptif DST Musim Panas & Musim Dingin (NAS100 & XAUUSD)
 *   • B3: Non-Martingale Fixed-Risk MT5 Auto-Executor + Live Equity Simulation (#39353843)
 * ============================================================
 */

import 'dotenv/config';
import assert from 'node:assert/strict';
import * as ti from '../src/utils/technicalIndicators.js';
import * as signalService from '../src/services/goldSignalService.js';
import * as autoExec from '../src/services/mt5AutoExecutionService.js';

let passed = 0;
function ok(label) {
  console.log(`  ✅ [PASS] ${label}`);
  passed++;
}

console.log('==============================================================');
console.log('🏛️  UJI 3 STRATEGI PAKET B — JUDASKISS • NY ORB • MT5 EXECUTOR');
console.log('==============================================================\n');

// ============================================================
// 1. PILAR B1: LONDON JUDASKISS / ASIAN BOX LIQUIDITY SWEEP
// ============================================================
console.log('1️⃣  Strategi B1 — Asian Box Liquidity Sweep / London Judaskiss');
{
  // Bangun 60 candle M15 GBPUSD:
  //   - Hari sebelumnya rentang normal ~80 pips (ADR = 0.00800)
  //   - Hari ini sesi Asia (06:00–13:30 WIB = 23:00–06:30 UTC) kotak rapat 1.30000 - 1.30250 (25 pips = 31% ADR)
  //   - Jam 14:15 WIB (07:15 UTC): sapu ke bawah Asian Low ke 1.29910 (Stop-Hunt!)
  //   - Jam 14:30 WIB (07:30 UTC): tutup hijau tegas kembali di dalam kotak 1.30090 dgn volume institusi tinggi!
  const candles = [];
  // Hari sebelumnya (32 bar M15 pada 2026-11-25) untuk ADR ~ 80 pips
  for (let i = 0; i < 32; i++) {
    const base = 1.30100 + Math.sin(i / 4) * 0.00350;
    candles.push({
      time: new Date(Date.UTC(2026, 10, 25, 8, i * 15)).toISOString(),
      open: base,
      high: base + 0.00100,
      low: base - 0.00100,
      close: base + 0.00020,
      volume: 1000
    });
  }

  // Hari ini Sesi Asia (2026-11-26 00:00 s/d 06:30 UTC = 07:00 s/d 13:30 WIB): kotak rapat 1.30000 - 1.30240
  for (let i = 0; i <= 26; i++) {
    const up = i % 2 === 0;
    candles.push({
      time: new Date(Date.UTC(2026, 10, 26, 0, i * 15)).toISOString(),
      open: up ? 1.30060 : 1.30180,
      high: 1.30240,
      low: 1.30000,
      close: up ? 1.30180 : 1.30060,
      volume: 950
    });
  }

  // 14:00 WIB (07:00 UTC): mulai tusuk bawah kotak Asia ke 1.29920
  candles.push({
    time: '2026-11-26T07:00:00.000Z',
    open: 1.30050,
    high: 1.30070,
    low: 1.29920,
    close: 1.29960,
    volume: 1800
  });

  // 14:15 WIB (07:15 UTC): reclaim! Tutup hijau kuat kembali di dalam kotak Asia (1.30110 > 1.30000) + RVOL tinggi
  candles.push({
    time: '2026-11-26T07:15:00.000Z',
    open: 1.29960,
    high: 1.30130,
    low: 1.29940,
    close: 1.30110,
    volume: 2600
  });

  const analysis = ti.analyzeTimeframe(candles, { timeframe: 'M15', symbol: 'GBPUSD' });
  assert.strictEqual(analysis.londonJudaskiss?.active, true, 'Detektor London Judaskiss aktif saat sapuan Asian Low + reclaim valid');
  assert.strictEqual(analysis.londonJudaskiss.direction, 'BUY');
  assert.strictEqual(analysis.londonJudaskiss.event, 'BULLISH_LONDON_JUDASKISS');
  assert.strictEqual(analysis.scores.londonJudaskiss, 3, 'Memberikan skor dorongan +3 untuk konfirmasi Judaskiss');

  // Pastikan meskipun CHOP tinggi akibat kotak Asia rapat, sinyal Judaskiss dgn RVOL tinggi TIDAK diblokir CHOPPY_MARKET!
  const mockForGate = {
    ...analysis,
    timeframe: 'H1',
    totalScore: 7,
    adx: { value: 24 },
    htfAnchor: { bias: 'BULLISH', h4Bias: 'BULLISH', htfAdx: 25, barsCount: 60 },
    choppiness: { value: 66.5, isChoppy: true }
  };
  const evalJk = signalService.evaluateConfluence([mockForGate], { symbol: 'GBPUSD', minScore: 5 });
  assert.strictEqual(evalJk.aligned, true, 'London Judaskiss + RVOL tinggi membebaskan diri dari blokir CHOP pra-sesi');
  assert.strictEqual(evalJk.strategyArchetype, 'LONDON_JUDASKISS');

  const jkPlan = signalService.buildSignalPlan({
    analyses: [mockForGate],
    direction: 'BUY',
    livePrice: 1.30110,
    symbol: 'GBPUSD'
  });
  assert.strictEqual(jkPlan.strategyArchetype, 'LONDON_JUDASKISS');
  assert.ok(jkPlan.stopLoss < 1.29920 || jkPlan.riskPips >= 14, 'SL ditempatkan aman di bawah ekor sweep / lantai minimum pips');
  ok(`London Judaskiss GBPUSD terdeteksi presisi (AsiaLow ${analysis.londonJudaskiss.asiaLow} -> Sweep ${analysis.londonJudaskiss.sweepExtreme} -> Reclaim BUY)`);
}

// ============================================================
// 2. PILAR B2: WALL STREET CASH OPEN ORB (NAS100 ADAPTIF DST)
// ============================================================
console.log('\n2️⃣  Strategi B2 — Wall Street Cash Open ORB (NAS100 / NQ20R.GK)');
{
  // Musim Dingin AS (EST = UTC-5): 09:30 ET = 14:30 UTC (21:30 WIB)!
  // Bangun 35 bar M15 menjelang pembukaan bursa AS pada 2026-11-30
  const nasCandles = [];
  for (let i = 0; i < 32; i++) {
    const startMs = Date.UTC(2026, 10, 30, 6, 30) + i * 15 * 60 * 1000; // 06:30..14:15 UTC
    const p = 26800 + (i % 2 === 0 ? 18 : -18);
    nasCandles.push({
      time: new Date(startMs).toISOString(),
      open: p - 8,
      high: 26830,
      low: 26770,
      close: p + 8,
      volume: 1100
    });
  }

  // Bar 09:30 ET (14:30 UTC / 21:30 WIB): Opening Range Box [26780 .. 26860] (lebar 80 poin)
  nasCandles.push({
    time: '2026-11-30T14:30:00.000Z',
    open: 26800,
    high: 26860,
    low: 26780,
    close: 26845,
    volume: 2400
  });

  // Bar 09:45 ET (14:45 UTC / 21:45 WIB): Breakout body tegas di atas ORB High -> tutup 26895 dgn volume meledak!
  nasCandles.push({
    time: '2026-11-30T14:45:00.000Z',
    open: 26848,
    high: 26905,
    low: 26840,
    close: 26895,
    volume: 3200
  });

  const nasAnalysis = ti.analyzeTimeframe(nasCandles, { timeframe: 'M15', symbol: 'NAS100' });
  assert.strictEqual(nasAnalysis.nyCashOrb?.active, true, 'Detektor NY Cash ORB otomatis mengenali 09:30 ET (14:30 UTC saat EST)');
  assert.strictEqual(nasAnalysis.nyCashOrb.direction, 'BUY');
  assert.strictEqual(nasAnalysis.nyCashOrb.event, 'BULLISH_NY_CASH_ORB');
  assert.strictEqual(nasAnalysis.nyCashOrb.orbHigh, 26860);
  assert.strictEqual(nasAnalysis.nyCashOrb.orbLow, 26780);
  assert.strictEqual(nasAnalysis.scores.nyCashOrb, 3);

  const nasEval = signalService.evaluateConfluence([nasAnalysis], { symbol: 'NAS100', minScore: 5 });
  assert.strictEqual(nasEval.aligned, true, `NAS100 NY Cash ORB lolos gerbang konfluensi (skor ${nasAnalysis.totalScore}) meski CHOP pra-buka = ${nasAnalysis.choppiness?.value}`);
  assert.strictEqual(nasEval.strategyArchetype, 'NY_CASH_ORB');

  const nasPlan = signalService.buildSignalPlan({
    analyses: [nasAnalysis],
    direction: 'BUY',
    livePrice: 26895,
    symbol: 'NAS100'
  });
  assert.strictEqual(nasPlan.strategyArchetype, 'NY_CASH_ORB');
  ok(`Wall Street Cash ORB NAS100 aktif presisi (ORB 26780–26860 -> Breakout 26895, SL ${nasPlan.stopLoss}, skor +${nasAnalysis.totalScore})`);
}

// ============================================================
// 3. PILAR B3: NON-MARTINGALE MT5 AUTO-EXECUTOR & LIVE SIMULASI #39353843
// ============================================================
console.log('\n3️⃣  Strategi B3 — Non-Martingale Fixed-Risk MT5 Auto-Executor ($10,000 Trive Live)');
{
  const prevEnabled = process.env.MT5_AUTO_EXECUTION_ENABLED;
  const prevRisk = process.env.MT5_AUTO_RISK_PERCENT;
  delete process.env.MT5_AUTO_EXECUTION_ENABLED;
  delete process.env.MT5_AUTO_RISK_PERCENT;
  const defaultCfg = autoExec.getAutoExecutionConfig();
  assert.strictEqual(defaultCfg.enabled, false, 'Default MT5_AUTO_EXECUTION_ENABLED wajib false bila env kosong');
  assert.strictEqual(defaultCfg.riskPercent, 0.6, 'Default risiko per posisi terkunci ke Tier B (0.60% ekuitas)');
  if (prevEnabled !== undefined) process.env.MT5_AUTO_EXECUTION_ENABLED = prevEnabled;
  if (prevRisk !== undefined) process.env.MT5_AUTO_RISK_PERCENT = prevRisk;

  // Verifikasi kalkulasi lot Fixed-Fractional Non-Martingale lintas kelas aset pada modal $10,000 (risiko 0.5% = $50.00):
  // a) XAUUSD: SL jarak $25.00 -> rugi 1 lot = $2,500 -> $50 / $2,500 = tepat 0.02 lot ($50.00)!
  const lotGold = autoExec.calculateTheoreticalPositionSize({
    equity: 10000,
    riskPercent: 0.5,
    entry: 3630.00,
    stopLoss: 3605.00,
    symbol: 'XAUUSD'
  });
  assert.strictEqual(lotGold.valid, true);
  assert.strictEqual(lotGold.volume, 0.02);
  assert.strictEqual(lotGold.actualRiskUsd, 50.0);

  // b) GBPUSD: SL jarak 25.0 pips (0.00250) -> rugi 1 lot = $250 -> $50 / $250 = tepat 0.20 lot ($50.00)!
  const lotGbp = autoExec.calculateTheoreticalPositionSize({
    equity: 10000,
    riskPercent: 0.5,
    entry: 1.30500,
    stopLoss: 1.30750,
    symbol: 'GBPUSD'
  });
  assert.strictEqual(lotGbp.valid, true);
  assert.strictEqual(lotGbp.volume, 0.20);
  assert.strictEqual(lotGbp.actualRiskUsd, 50.0);

  // c) EURJPY: SL jarak 31.0 pips (0.310) pada USDJPY 155.00 -> rugi 1 lot = 31,000 JPY / 155 = $200 -> $50 / $200 = tepat 0.25 lot!
  const lotEj = autoExec.calculateTheoreticalPositionSize({
    equity: 10000,
    riskPercent: 0.5,
    entry: 174.000,
    stopLoss: 174.310,
    symbol: 'EURJPY',
    usdJpyRate: 155.0
  });
  assert.strictEqual(lotEj.valid, true);
  assert.strictEqual(lotEj.volume, 0.25);
  assert.strictEqual(lotEj.actualRiskUsd, 50.0);
  ok('Kalkulator lot Fixed-Fractional 0.5% ($50) presisi di XAUUSD (0.02 lot), GBPUSD (0.20 lot), & EURJPY (0.25 lot)');

  // Uji Dry-Run Live terhadap ekuitas akun riil Trive #39353843 (tanpa menembak order uang asli!)
  const liveDryRun = await autoExec.executeWinnerSignalOnMt5({
    symbol: 'GBPUSD',
    strategyArchetype: 'LONDON_JUDASKISS',
    direction: 'SELL',
    entry: 1.30500,
    stopLoss: 1.30750,
    takeProfits: [
      { level: 'TP1', price: 1.30275 },
      { level: 'TP2', price: 1.29975 },
      { level: 'TP3', price: 1.29700 }
    ]
  }, { forceRun: true, dryRun: true });

  assert.strictEqual(liveDryRun.success, true, 'Simulasi Dry-Run ke jembatan MT5 Live berhasil');
  assert.strictEqual(liveDryRun.dryRun, true, 'Dijamin berjalan dalam mode Dry-Run (0 order terkirim ke pasar)');
  assert.ok(liveDryRun.equity > 0, `Membaca ekuitas live akun MT5 ($${liveDryRun.equity})`);

  const adminMsg = autoExec.formatAutoExecAdminSummary(liveDryRun);
  assert.ok(adminMsg.includes('[DRY-RUN SIMULASI MT5]') && adminMsg.includes('Non-Martingale'));
  console.log('\n📋 Contoh Output Laporan Admin Auto-Executor:\n' + adminMsg.replace(/<[^>]+>/g, ''));
  ok(`Dry-Run terhubung ke akun MT5 #${liveDryRun.accountLogin || '39353843'} (Equity $${liveDryRun.equity} -> ${liveDryRun.volume} Lot GBPUSD, Risiko $${liveDryRun.actualRiskUsd})`);
}

console.log('\n==============================================================');
console.log(`🎉 SELURUH ${passed} PENGUJIAN PAKET B LULUS SEMPURNA!`);
console.log('==============================================================');
