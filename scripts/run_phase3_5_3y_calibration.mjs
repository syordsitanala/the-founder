/**
 * ============================================================================
 * run_phase3_5_3y_calibration.mjs — Real 3-Year MT5 Baseline Calibration Runner
 * ============================================================================
 * Runs the locked baseline strategy (`regimeAdaptive2026.strategy.js`) through
 * the full Phase 3.5 validation pipeline on real multi-year TriveInvest MT5
 * historical data:
 *   • Per-bar EU DST normalization (EET GMT+2 <-> EEST GMT+3 -> true UTC)
 *   • Layer 1 AST Gate + Layer 2/3 Worker Sandbox + A->B->A Determinism Check
 *   • 4-Fold Purged & Embargoed WFA (160-bar embargo) + Untouched 20% Holdout
 *   • 2.0x Friction Stress + 3-Scenario Perturbation Stability
 *   • Locked Tier B Risk Constitution + Real-Tick Trive Spread Calibration
 *
 * Outputs a machine-readable baseline calibration artifact in `data/` for
 * Phase 4's Zero-Trust LLM Self-Improvement Loop (`baselineReport`).
 *
 * Usage:
 *   node scripts/run_phase3_5_3y_calibration.mjs \
 *     --dataset data/mt5_history_3y_h1.json \
 *     --out data/baseline_3y_wfa_calibration.json \
 *     --stride 1
 * ============================================================================
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runPurgedWalkForwardValidation, FX_H1_ONLY_EXCLUDE_SYMBOLS } from '../src/utils/quantValidationSuite.js';
import { computeRiskAdjustedScore, PROMOTION_THRESHOLDS } from '../src/validation/promotionJudge.js';
import { HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function getArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const datasetRel = getArg('--dataset', 'data/mt5_history_3y_h1.json');
const fxH1Only = process.argv.includes('--fx-h1-only');
const excludeArg = getArg('--exclude-symbols', null);
const outRel = getArg('--out', fxH1Only ? 'data/baseline_3y_fx_h1_calibration.json' : 'data/baseline_3y_wfa_calibration.json');
const stride = Math.max(1, Number(getArg('--stride', '1')) || 1);
const concurrencyArg = getArg('--concurrency', null);
const workerConcurrency = concurrencyArg ? Math.max(1, Number(concurrencyArg)) : Math.min(4, Math.max(2, os.cpus().length - 1));
const symbolsArg = getArg('--symbols', null);

const excludeSet = new Set(
  [
    ...(fxH1Only ? FX_H1_ONLY_EXCLUDE_SYMBOLS : []),
    ...(excludeArg ? excludeArg.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) : [])
  ]
);

const datasetPath = path.resolve(ROOT, datasetRel);
const outPath = path.resolve(ROOT, outRel);
const baselinePath = path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js');

if (!fs.existsSync(datasetPath)) {
  console.error(`[ERROR] Dataset file not found: ${datasetPath}`);
  console.error('Export real MT5 data first: python scripts/mt5_3y_backtest_exporter.py --years 3 --timeframe H1 --out data/mt5_history_3y_h1.json');
  process.exit(1);
}

console.log('================================================================================');
console.log('🏛️  PHASE 3.5 REAL 3-YEAR MT5 BASELINE CALIBRATION (LOCKED TIER B • PURGED WFA)');
console.log('================================================================================');

const rawDataset = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
const baselineSource = fs.readFileSync(baselinePath, 'utf8');

let filteredCandles = rawDataset.candlesBySymbol || {};
if (symbolsArg) {
  const allow = new Set(symbolsArg.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
  filteredCandles = Object.fromEntries(
    Object.entries(filteredCandles).filter(([sym]) => allow.has(sym.toUpperCase()))
  );
}
if (excludeSet.size > 0) {
  filteredCandles = Object.fromEntries(
    Object.entries(filteredCandles).filter(([sym]) => !excludeSet.has(sym.toUpperCase()))
  );
}

const datasetForWfa = {
  ...rawDataset,
  candlesBySymbol: filteredCandles
};

const symSummary = Object.entries(filteredCandles).map(([sym, bars]) => {
  const arr = Array.isArray(bars) ? bars : (bars?.candles || []);
  const sp = rawDataset.realTickSpreadStats?.[sym];
  return {
    Symbol: sym,
    Bars: arr.length,
    From: arr[0]?.time?.slice(0, 10) || '-',
    To: arr[arr.length - 1]?.time?.slice(0, 10) || '-',
    MedianSpread: sp ? `${sp.medianSpreadPips} pips` : 'default',
    P95Spread: sp ? `${sp.p95SpreadPips} pips` : 'default'
  };
});

console.log(`\n📂 Dataset      : ${datasetRel}`);
console.log(`🏦 Broker Server: ${rawDataset.brokerServer || 'Unknown'} | TF: ${rawDataset.timeframe || 'H1'} | Years: ${rawDataset.years || '?'}`);
console.log(`⚙️  WFA Config   : 4 Folds | 160-bar Embargo | 20% Untouched Holdout | hasIsOptimization=false | stride=${stride} | workers=${workerConcurrency}`);
console.log(`🛡️  Risk Kernel  : Tier B Locked (Base ${HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT}%, MinLotCap ${HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT}%, Heat ${HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT}%, Daily -${HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT}%, HWM -${HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT}%)`);
console.table(symSummary);

const t0 = Date.now();
const report = await runPurgedWalkForwardValidation({
  candidateSource: baselineSource,
  candlesBySymbol: datasetForWfa,
  realTickSpreadStats: rawDataset.realTickSpreadStats || {},
  options: {
    folds: 4,
    embargoBars: 160,
    holdoutRatio: 0.20,
    warmupBars: 220,
    alreadyUtc: false, // Automatic per-bar EU DST (GMT+2 <-> GMT+3 -> true UTC)
    hasIsOptimization: false,
    workerConcurrency,
    enforceTradingHours: true,
    evaluationStride: stride,
    runStress2x: true,
    runPerturbation: true,
    sandboxTimeoutMs: 500
  }
});
const elapsedSec = Math.round(((Date.now() - t0) / 1000) * 100) / 100;

if (!report.valid) {
  console.error(`\n❌ Calibration failed: ${report.reason}`);
  process.exit(1);
}

console.log(`\n⏱️  Completed in ${elapsedSec}s (workers=${report.config.workerConcurrency}, postWarmupBars=${report.config.totalPostWarmupBars})`);
console.log(`🔐 Security & Determinism: AST=${report.astPassed ? 'PASS' : 'FAIL'} (${report.astReport?.stats?.bytes} bytes, ${report.astReport?.stats?.nodeCount} nodes, depth ${report.astReport?.stats?.maxDepth}) | Determinism=${report.statelessDeterminismVerified ? 'PASS (A->B->A)' : 'UNVERIFIED'} | SandboxErrors=${report.sandboxErrors} | RiskViolations=${report.riskViolationsCount}`);

console.log('\n📊 4-Fold Purged & Embargoed WFA Scorecard (Per-Fold Out-of-Sample):');
console.table(report.folds.map((f) => ({
  Fold: `#${f.fold}`,
  OOS_Start: f.oosWindow.start.slice(0, 10),
  OOS_End: f.oosWindow.end.slice(0, 10),
  OOS_Bars: f.oosWindow.bars,
  Trades: f.oosTrades,
  NetR: f.oosNetR,
  ExpR: f.oosExpectancyR,
  PF: f.oosProfitFactor,
  Sharpe: f.oosDisplaySharpeRatio ?? 'N/A (n<5)',
  Sortino: f.oosDisplaySortinoRatio ?? 'N/A (n<5)',
  MaxDD: `${f.oosMaxDrawdownPct}%`,
  TP1_Hit: `${f.oosTp1HitRatePct}%`
})));

const isM = report.fullInSample;
const oos = report.combinedOos;
const ho = report.holdout;
const s2 = report.stress2x;
const pt = report.perturbation;

console.log('\n📈 Aggregate Calibration Summary (Full IS vs Combined OOS vs Untouched 20% Holdout vs 2.0x Stress):');
console.table([
  {
    Slice: 'Full In-Sample (Single Pass)',
    Trades: isM?.totalTrades ?? 0,
    NetR: isM?.netR ?? 0,
    ExpR: isM?.expectancyR ?? 0,
    PF: isM?.profitFactor ?? 0,
    Sharpe: isM?.displaySharpeRatio ?? 'N/A',
    MaxDD: `${isM?.maxDrawdownPct ?? 0}%`
  },
  {
    Slice: 'Combined OOS (4 Folds)',
    Trades: oos.totalTrades,
    NetR: oos.netR,
    ExpR: oos.expectancyR,
    PF: oos.profitFactor,
    Sharpe: oos.displaySharpeRatio ?? 'N/A',
    MaxDD: `${oos.maxDrawdownPct}%`
  },
  {
    Slice: `Untouched 20% Holdout (${ho.window?.startTimeIso?.slice(0, 10)} -> ${ho.window?.endTimeIso?.slice(0, 10)})`,
    Trades: ho.totalTrades,
    NetR: ho.netR,
    ExpR: ho.expectancyR,
    PF: ho.profitFactor,
    Sharpe: ho.displaySharpeRatio ?? 'N/A',
    MaxDD: `${ho.maxDrawdownPct}%`
  },
  {
    Slice: '2.0x Friction Stress (OOS Folds Only)',
    Trades: s2?.totalTrades ?? 0,
    NetR: s2?.netR ?? 0,
    ExpR: s2?.expectancyR ?? 0,
    PF: s2?.profitFactor ?? 0,
    Sharpe: s2?.displaySharpeRatio ?? 'N/A',
    MaxDD: `${s2?.maxDrawdownPct ?? 0}%`
  }
]);

if (pt?.runs?.length) {
  console.log(`\n🧪 Perturbation Stability: ${pt.survivalCount}/${pt.totalRuns} positive (${pt.survivalPct}%)`);
  console.table(pt.runs);
}

if (oos.byCluster && Object.keys(oos.byCluster).length) {
  console.log('\n🧩 Combined OOS Breakdown by Cluster:');
  console.table(Object.entries(oos.byCluster).map(([Cluster, m]) => ({ Cluster, ...m })));
}

if (oos.bySymbol && Object.keys(oos.bySymbol).length) {
  console.log('\n🏆 Combined OOS Breakdown by Instrument:');
  const symRows = Object.entries(oos.bySymbol)
    .map(([Symbol, m]) => ({ Symbol, ...m }))
    .sort((a, b) => (b.netR || 0) - (a.netR || 0));
  console.table(symRows);
}

const baselineScore = computeRiskAdjustedScore(oos);
const hybridMaxAllowedDDPct = Math.round(
  Math.min(
    PROMOTION_THRESHOLDS.MAX_LLM_ROLLBACK_DD_PCT,
    Math.max(Number(oos.maxDrawdownPct || 0), PROMOTION_THRESHOLDS.HYBRID_DD_FLOOR_PCT)
  ) * 100
) / 100;
const requiredCandidatePf = Math.max(PROMOTION_THRESHOLDS.MIN_OOS_PROFIT_FACTOR, Number(oos.profitFactor || 0));

console.log('\n🎯 Phase 4 Promotion Judge Target Benchmarks (Derived from This 3-Year Baseline):');
console.log(`   • Baseline Combined OOS Profit Factor : ${oos.profitFactor}  -> Candidate must beat >= ${requiredCandidatePf}`);
console.log(`   • Baseline Combined OOS Sharpe/Sortino: ${oos.sharpeRatio} / ${oos.sortinoRatio}`);
console.log(`   • Baseline Risk-Adjusted Score        : ${baselineScore}  -> Candidate must beat >= ${(baselineScore + PROMOTION_THRESHOLDS.MIN_RISK_ADJUSTED_SCORE_DELTA).toFixed(3)}`);
console.log(`   • Baseline Combined OOS Max DD        : ${oos.maxDrawdownPct}%  -> Hybrid Ceiling maxAllowedDDPct = ${hybridMaxAllowedDDPct}% (floor 2.0%, Tier B cap 4.5%)`);
console.log(`   • Profitable WFA Folds                : ${report.profitableFolds}  -> Candidate requires >= 75%`);
console.log(`   • Combined OOS Trades                 : ${oos.totalTrades}  -> Candidate requires >= ${PROMOTION_THRESHOLDS.MIN_OOS_TRADES}`);

// Strip verbose parsed ESTree (`astReport.ast`) before serializing JSON so the artifact stays compact (~160 KB)
const serializableReport = {
  ...report,
  astReport: report.astReport
    ? {
      passed: report.astReport.passed,
      violations: report.astReport.violations,
      stats: report.astReport.stats
    }
    : null
};

const artifactPayload = {
  calibratedAtUtc: new Date().toISOString(),
  elapsedSeconds: elapsedSec,
  datasetFile: datasetRel,
  brokerServer: rawDataset.brokerServer || null,
  timeframe: rawDataset.timeframe || 'H1',
  years: rawDataset.years || null,
  realTickSpreadStats: rawDataset.realTickSpreadStats || {},
  phase4Benchmarks: {
    baselineRiskAdjustedScore: baselineScore,
    requiredCandidateMinScore: Math.round((baselineScore + PROMOTION_THRESHOLDS.MIN_RISK_ADJUSTED_SCORE_DELTA) * 1000) / 1000,
    requiredCandidateMinPf: requiredCandidatePf,
    hybridMaxAllowedDDPct
  },
  baselineReport: serializableReport
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(artifactPayload, null, 2), 'utf8');
console.log(`\n💾 Calibration artifact saved to: ${outRel}`);
