/**
 * ============================================================
 * run_quant_validation.mjs — Adu Dry-Run + Backtest + WFA + Monte Carlo + Stress Test
 * ============================================================
 * Menjalankan rangkaian validasi kuantitatif secara menyeluruh di atas:
 *   • Dataset multi-tahun hasil ekspor `mt5_3y_backtest_exporter.py` (--dataset <file>), ATAU
 *   • Penarikan langsung maksimum bar live (`1,000 bar M15` + `1,000 bar H1` x 10 simbol
 *     = 20,000 candle broker riil `MT5_LIVE` dari Trive Invest!).
 *
 * Mencakup 5 tahapan uji:
 *   1. LIVE DRY-RUN + CURRENCY STRENGTH HEATMAP (Kondisi pasar detik ini)
 *   2. ADU BACKTEST A/B (v1 Naive Gold-Clone vs v2 Regime-Adaptive 2026 + Biaya Spread)
 *   3. WALK-FORWARD ANALYSIS (4-Fold Rolling IS -> OOS untuk deteksi overfitting)
 *   4. MONTE CARLO SIMULATION (5,000 jalur acak + slippage shock -> 95%/99% Max DD & Losing Streak)
 *   5. PARAMETER & 3X-SPREAD STRESS TESTING
 * ============================================================
 */

import 'dotenv/config';
import fs from 'node:fs';
import { getMonitoredSymbolSpecs } from '../src/config/symbolSpecs.js';
import { getCandles } from '../src/services/mt5BridgeService.js';
import * as economicNewsService from '../src/services/economicNewsService.js';
import goldAnalysisService from '../src/services/goldAnalysisService.js';
import * as goldSignalService from '../src/services/goldSignalService.js';
import { nowInJakarta } from '../src/services/goldReportScheduler.js';
import quantSuite from '../src/utils/quantValidationSuite.js';

const args = process.argv.slice(2);
const dsIdx = args.indexOf('--dataset');
const datasetPath = dsIdx !== -1 ? args[dsIdx + 1] : null;

const specs = getMonitoredSymbolSpecs();
const t = nowInJakarta();

console.log('================================================================================');
console.log('🏛️  THE FOUNDER — INSTITUTIONAL QUANT VALIDATION & A/B BENCHMARK SUITE (2026)');
console.log(`🕐  Waktu Uji : ${t.weekday} ${t.day}/${t.month}/${t.year} ${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')} WIB`);
console.log(`🎯  Instrumen : ${specs.map((s) => s.symbol).join(', ')} (10 Pair)`);
console.log('================================================================================\n');

const m15Map = new Map();
const h1Map = new Map();
let loadedDatasetMeta = null;

if (datasetPath && fs.existsSync(datasetPath)) {
  console.log(`📂 Memuat dataset multi-tahun dari berkas: ${datasetPath}...`);
  const raw = JSON.parse(fs.readFileSync(datasetPath, 'utf-8'));
  loadedDatasetMeta = raw;
  const dsTf = String(raw.timeframe || 'H1').toUpperCase();
  const targetMap = dsTf === 'H1' ? h1Map : m15Map;
  for (const [sym, bars] of Object.entries(raw.candlesBySymbol || {})) {
    targetMap.set(sym, bars);
  }
  // Jika dataset utama H1, tarik juga 1,000 bar M15 XAUUSD live agar simulasi Dual-Gear punya M15 Gold pula
  if (dsTf === 'H1') {
    try {
      const goldSpec = specs.find((s) => s.symbol === 'XAUUSD');
      if (goldSpec) {
        const cGoldM15 = await getCandles(goldSpec.brokerSymbol, 'M15', 1000, true);
        m15Map.set('XAUUSD', cGoldM15);
      }
    } catch { /* opsional */ }
  }
  console.log(`✅ Berhasil memuat ${targetMap.size} simbol (${raw.years} tahun, TF ${dsTf}, sumber ${raw.brokerServer}).`);
  if (raw.realTickSpreadStats && Object.keys(raw.realTickSpreadStats).length) {
    console.log('📊 Statistik Real-Tick Spread Broker (7 Hari Terakhir):');
    console.table(raw.realTickSpreadStats);
  }
} else {
  console.log('📡 Menarik kedalaman penuh candle MT5_LIVE dari broker (1,000 bar M15 + 1,000 bar H1 x 10 simbol = 20,000 bar)...');
  const t0 = Date.now();
  for (const sp of specs) {
    const cM15 = await getCandles(sp.brokerSymbol, 'M15', 1000, true);
    m15Map.set(sp.symbol, cM15);
    const cH1 = await getCandles(sp.brokerSymbol, 'H1', 1000, true);
    h1Map.set(sp.symbol, cH1);
  }
  const firstM15 = m15Map.get('EURUSD')?.candles || [];
  const firstH1 = h1Map.get('EURUSD')?.candles || [];
  console.log(
    `⚡ Selesai dalam ${((Date.now() - t0) / 1000).toFixed(2)} dtk!\n` +
    `   • Jendela M15 (10,000 bar): ${firstM15[0]?.time?.slice(0, 10)} s/d ${firstM15.at(-1)?.time?.slice(0, 10)} (~2 pekan intraday rapat)\n` +
    `   • Jendela H1  (10,000 bar): ${firstH1[0]?.time?.slice(0, 10)} s/d ${firstH1.at(-1)?.time?.slice(0, 10)} (~2 bulan lintas siklus makro)\n`
  );
}

// ============================================================================
// TAHAP 1: LIVE DRY-RUN DETIK INI + CURRENCY STRENGTH HEATMAP
// ============================================================================
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('1️⃣  LIVE DRY-RUN SAAT INI & CURRENCY STRENGTH HEATMAP (7 MATA UANG)');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

const shield = await economicNewsService.getVolatilityShieldStatus();
const m15AnalysesNow = new Map();
const rawCandidatesNow = [];
const liveTable = [];

for (const sp of specs) {
  const tf = sp.signalTimeframe || 'M15';
  const rawObj = tf === 'H1' ? (h1Map.get(sp.symbol) || m15Map.get(sp.symbol)) : (m15Map.get(sp.symbol) || h1Map.get(sp.symbol));
  const prefetched = Array.isArray(rawObj) ? { symbol: sp.brokerSymbol, timeframe: tf, source: 'MT5_LIVE', candles: rawObj } : rawObj;
  const sig = await goldAnalysisService.runSignalAnalysis({
    symbol: sp.symbol,
    timeframe: tf,
    lastSignal: null,
    withNarrative: false,
    forceRefresh: true,
    hourWib: t.hour,
    prefetchedCandles: prefetched,
    prefetchedShield: shield
  });
  const a = sig.analyses?.[0] || {};
  if (!a.error) m15AnalysesNow.set(sp.symbol, a);
  if (sig.decision?.release && sig.plan) rawCandidatesNow.push(sig);

  liveTable.push({
    Pair: sp.symbol,
    Gear: tf,
    Price: sig.livePrice,
    Score: a.totalScore,
    Min: sig.adaptiveThreshold?.effectiveMinScore,
    H1_H4: `${a.htfAnchor?.bias?.[0] || '-'}/${a.htfAnchor?.h4Bias?.[0] || '-'}`,
    Mode: a.regimePullback?.mode || '-',
    ADR_Used: a.adrAnalysis?.usedRatio != null ? `${Math.round(a.adrAnalysis.usedRatio * 100)}%` : '-',
    Status: sig.decision?.release ? 'PASS_PAIR_GATE' : sig.decision?.reason
  });
}

const liveMatrix = goldSignalService.computeCurrencyStrengthMatrix(m15AnalysesNow);
console.log('\n🧭 Live Currency Strength Ranking (Terkuat -> Terlemah):');
const sortedCcy = Object.entries(liveMatrix.strengths).sort((a, b) => b[1] - a[1]);
console.log('   ' + sortedCcy.map(([c, v]) => `${c}: ${v >= 0 ? '+' : ''}${v}`).join('  |  '));
console.log(`   JPY Breadth: Yen-Weak ${liveMatrix.jpyBreadth.yenWeakCount}/${liveMatrix.jpyBreadth.observed} pair | Yen-Strong ${liveMatrix.jpyBreadth.yenStrongCount}/${liveMatrix.jpyBreadth.observed} pair\n`);

console.table(liveTable);

const breadthPassedNow = rawCandidatesNow.filter((c) => {
  const b = goldSignalService.evaluateCurrencyBreadth({
    symbol: c.symbol,
    direction: c.plan.direction,
    matrix: liveMatrix,
    analysesBySymbol: m15AnalysesNow
  });
  if (!b.allowed) console.log(`   🛡️ [Breadth Filter] ${c.symbol} ditahan: ${b.reason} — ${b.detail}`);
  return b.allowed;
});
const sniperNow = goldSignalService.selectClusterWinners(breadthPassedNow, []);
console.log(`🎯 Keputusan Akhir Slot Live Ini: ${sniperNow.winners.length} sinyal layak rilis.`);
for (const w of sniperNow.winners) {
  const tps = w.plan.takeProfits.map((tp) => `${tp.level}:${tp.price}(${tp.riskReward})`).join(', ');
  console.log(`   ✅ [${w.cluster}] ${w.symbol} ${w.plan.direction} @ ${w.plan.entry} | SL ${w.plan.stopLoss} (${w.plan.riskLabel}) | ${tps}`);
}

// ============================================================================
// TAHAP 2: HEAD-TO-HEAD A/B BACKTEST (v1 Naive Gold-Clone vs v2 Regime-Adaptive 2026)
// ============================================================================
console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('2️⃣  ADU BACKTEST A/B: MESIN LAMA (v1) vs MESIN REGIME-ADAPTIVE BARU (v2 + SPREAD)');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

const abRows = [];
let btM15V2 = { totalTrades: 0, byCluster: {}, trades: [] };
if (m15Map.size >= 2) {
  const btM15V1 = quantSuite.runMultiPairBacktest(m15Map, { engineVersion: 'v1_baseline', timeframe: 'M15' });
  btM15V2 = quantSuite.runMultiPairBacktest(m15Map, { engineVersion: 'v2_adaptive_2026', timeframe: 'M15' });
  abRows.push(
    {
      Horizon: 'M15 All-10 Pairs',
      Engine: 'v1 (Rumus Gold Kaku 3.0R)',
      Trades: btM15V1.totalTrades,
      'Hit TP1+ (Risk-Free)': `${btM15V1.tp1HitRatePct}%`,
      'Win Rate (+R)': `${btM15V1.positiveTradeRatePct}%`,
      'Net R': btM15V1.netR,
      'Expectancy/Trade': `${btM15V1.expectancyR}R`,
      'Profit Factor': btM15V1.profitFactor,
      'Max DD (R)': `${btM15V1.maxDrawdownR}R`
    },
    {
      Horizon: 'M15 All-10 Pairs',
      Engine: 'v2 (Regime-Adaptive 2026)',
      Trades: btM15V2.totalTrades,
      'Hit TP1+ (Risk-Free)': `${btM15V2.tp1HitRatePct}%`,
      'Win Rate (+R)': `${btM15V2.positiveTradeRatePct}%`,
      'Net R': btM15V2.netR,
      'Expectancy/Trade': `${btM15V2.expectancyR}R`,
      'Profit Factor': btM15V2.profitFactor,
      'Max DD (R)': `${btM15V2.maxDrawdownR}R`
    }
  );
}

let btH1V2 = null;
if (h1Map.size > 0) {
  const h1Label = loadedDatasetMeta ? `H1 Multi-Year (${loadedDatasetMeta.years} Thn)` : 'H1 Multi-Month (2 Bln)';
  const btH1V1 = quantSuite.runMultiPairBacktest(h1Map, { engineVersion: 'v1_baseline', timeframe: 'H1' });
  btH1V2 = quantSuite.runMultiPairBacktest(h1Map, { engineVersion: 'v2_adaptive_2026', timeframe: 'H1' });
  abRows.push(
    {
      Horizon: h1Label,
      Engine: 'v1 (Rumus Gold Kaku 3.0R)',
      Trades: btH1V1.totalTrades,
      'Hit TP1+ (Risk-Free)': `${btH1V1.tp1HitRatePct}%`,
      'Win Rate (+R)': `${btH1V1.positiveTradeRatePct}%`,
      'Net R': btH1V1.netR,
      'Expectancy/Trade': `${btH1V1.expectancyR}R`,
      'Profit Factor': btH1V1.profitFactor,
      'Max DD (R)': `${btH1V1.maxDrawdownR}R`
    },
    {
      Horizon: h1Label,
      Engine: 'v2 (Dual-Gear / H1 SL 1.8x)',
      Trades: btH1V2.totalTrades,
      'Hit TP1+ (Risk-Free)': `${btH1V2.tp1HitRatePct}%`,
      'Win Rate (+R)': `${btH1V2.positiveTradeRatePct}%`,
      'Net R': btH1V2.netR,
      'Expectancy/Trade': `${btH1V2.expectancyR}R`,
      'Profit Factor': btH1V2.profitFactor,
      'Max DD (R)': `${btH1V2.maxDrawdownR}R`
    }
  );
}
console.table(abRows);

const primaryDataset = h1Map.size > 0 && (btH1V2?.totalTrades || 0) >= btM15V2.totalTrades ? h1Map : m15Map;
const primaryTf = primaryDataset === h1Map ? 'H1' : 'M15';
const primaryLabel = primaryDataset === h1Map
  ? (loadedDatasetMeta ? `H1 Multi-Year (${loadedDatasetMeta.years} Tahun)` : 'H1 Multi-Month (10,000 bar)')
  : 'M15 Dataset';
const primaryBtResult = primaryDataset === h1Map ? btH1V2 : btM15V2;

console.log('\n🏆 LEADERBOARD PERFORMA PER PAIR (v2 Dual-Gear / H1 SL 1.8x ATR):');
if (primaryBtResult?.bySymbol) {
  const lbRows = Object.entries(primaryBtResult.bySymbol)
    .map(([sym, st]) => ({ Pair: sym, ...st }))
    .sort((a, b) => (b.netR || 0) - (a.netR || 0));
  console.table(lbRows);
}

console.log('\n📊 Breakdown Per Klaster (v2 Regime-Adaptive pada M15 + H1):');
console.log('   • M15 Klaster:', JSON.stringify(btM15V2.byCluster));
if (btH1V2) console.log('   • H1  Klaster:', JSON.stringify(btH1V2.byCluster));

// ============================================================================
// TAHAP 3: WALK-FORWARD ANALYSIS (4-FOLD ROLLING IS -> OOS)
// ============================================================================
console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log(`3️⃣  WALK-FORWARD ANALYSIS (WFA 4-FOLD OUT-OF-SAMPLE) — [${primaryLabel}]`);
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

const wfa = quantSuite.runWalkForwardAnalysis(primaryDataset, { folds: 4, timeframe: primaryTf });
if (wfa.valid) {
  console.table(wfa.folds.map((f) => ({
    Fold: `Fold #${f.fold}`,
    'In-Sample': f.inSampleWindow,
    'Out-of-Sample': f.outOfSampleWindow,
    'Selected Params': `score>=${f.selectedParams.minScore}, SL=${f.selectedParams.slAtrMultiplier}xATR`,
    'IS Net R': f.isNetR,
    'OOS Trades': f.oosTrades,
    'OOS Hit TP1+': `${f.oosTp1HitRatePct}%`,
    'OOS Net R': f.oosNetR,
    'OOS PF': f.oosProfitFactor
  })));
  console.log(
    `✅ Ringkasan WFA Out-of-Sample Gabungan: Net R = ${wfa.combinedOutOfSample.netR}R | ` +
    `Hit TP1+ = ${wfa.combinedOutOfSample.tp1HitRatePct}% | Profit Factor = ${wfa.combinedOutOfSample.profitFactor} | ` +
    `Fold Profitabel = ${wfa.profitableFolds} | WFE = ${wfa.walkForwardEfficiencyPct ?? 'N/A'}%`
  );
} else {
  console.log(`⚠️ WFA: ${wfa.reason}`);
}

// ============================================================================
// TAHAP 4: MONTE CARLO SIMULATION (5,000 PERMUTASI + SLIPPAGE SHOCK)
// ============================================================================
console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('4️⃣  MONTE CARLO SIMULATION (5,000 JALUR ACAK • 100 TRANSAKSI • RISIKO 0.75%/TRADE)');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

const mc = quantSuite.runMonteCarloSimulation(primaryBtResult.trades, {
  iterations: 5000,
  horizonTrades: 100,
  riskPerTradePct: 0.75
});
if (mc.valid) {
  console.table([{
    Iterasi: mc.iterations,
    'Sampel Dasar': `${primaryBtResult.trades.length} trades (${primaryLabel})`,
    'Median Return (100 trades)': `${mc.medianReturnPct >= 0 ? '+' : ''}${mc.medianReturnPct}% (${mc.medianNetR}R)`,
    'Worst 5% Return': `${mc.worst5PctReturnPct >= 0 ? '+' : ''}${mc.worst5PctReturnPct}% (${mc.worst5PctNetR}R)`,
    'Median Max DD': `${mc.medianMaxDdPct}%`,
    'Worst 95% Max DD': `${mc.worst95PctMaxDdPct}% (${mc.worst95PctMaxDdR}R)`,
    'Worst 99% Tail DD': `${mc.worst99PctMaxDdPct}%`,
    '95% Losing Streak': `${mc.worst95PctLosingStreak}x beruntun`,
    'Risk of Ruin (DD>=20%)': `${mc.riskOfRuinPct}%`
  }]);
} else {
  console.log(`⚠️ Monte Carlo: ${mc.reason}`);
}

// ============================================================================
// TAHAP 5: PARAMETER STABILITY & 3X SPREAD/SLIPPAGE STRESS TESTING
// ============================================================================
console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log(`5️⃣  STRESS TESTING: STABILITAS PARAMETER & LONJAKAN SPREAD 1X–3X — [${primaryLabel}]`);
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

const stress = quantSuite.runParameterStressTest(primaryDataset, { timeframe: primaryTf });
console.log(`\n🔬 Permukaan Parameter (minScore x SL ATR Multiplier) — Stabilitas Profitabel: ${stress.parameterStabilityPct}% (${stress.profitableCells} sel):`);
console.table(stress.parameterGrid);

console.log('\n⚡ Stress Test Pelebaran Spread & Slippage Ekstrem:');
console.table(stress.frictionStress);
