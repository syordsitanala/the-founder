#!/usr/bin/env node
/**
 * ============================================================================
 * run_baseline_forensics.mjs — Blinded 3-Year OOS Baseline Forensic Analyzer
 * ============================================================================
 * 100% offline ($0 API cost), strictly Holdout-blinded forensic deep-dive into
 * why `strat_regime_adaptive_2026@1.0.0` produced -50.87R, PF 0.70, 0/4
 * profitable folds, and 34.42% MaxDD on `data/mt5_history_3y_h1.json`.
 *
 * HARD HOLDOUT BLINDING INVARIANTS:
 *   • Strictly runs `runHoldout: false` (evaluates ONLY pre-Holdout 4 OOS folds).
 *   • Hard-slices all in-memory candle series strictly `< holdoutStartIso`
 *     (specifically <= final OOS fold end, 160 embargo bars prior to Holdout).
 *   • Passes the complete output JSON artifact through `assertNoHoldoutLeakage()`
 *     BEFORE writing `data/baseline_3y_forensics_blinded.json`.
 *
 * Diagnostic Dimensions:
 *   1. Data & Timeframe Integrity Check (H1 vs M15 mismatch, HTF synthesis, NaNs)
 *   2. Gross R vs. Net R Decomposition (Causal Zero-Friction + Friction Waterfall
 *      + Per-Trade Analytical Attribution, both stride=1 & stride=2)
 *   3. Per-Pair & Min-Lot Sizing Distortion Breakdown (0.10 floor amplification)
 *   4. Per-Regime & Direction (BUY vs. SELL) Symmetry
 *   5. Per-Session (UTC Hour) & Day-of-Week Breakdown (incl. Wed 3x swap)
 *   6. Exit Reason & MFE/MAE Path Analysis (SL reversals, BE-pad continuation,
 *      kill-switch cascade vs normal stop-outs)
 *   7. Signal Score Monotonicity Check (score buckets 5, 6, 7, 8, 9+)
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  normalizeHistoricalMt5DatasetToUtc,
  runStrategyBacktest,
  runPurgedWalkForwardValidation,
  summarizeBacktestMetrics,
  PURGED_WFA_DEFAULTS,
  FX_H1_ONLY_EXCLUDE_SYMBOLS,
  TIMEFRAME_MINUTES
} from '../src/utils/quantValidationSuite.js';
import { createSandboxSession } from '../src/validation/sandboxRunner.js';
import { computeRiskAdjustedScore } from '../src/validation/promotionJudge.js';
import { computeSourceSha256 } from '../src/evolution/strategyRegistry.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';
import { HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';
import { getInstrumentSpec } from '../src/config/instrumentSpecs.js';
import { buildPortfolioMarketSnapshot } from '../src/core/marketSnapshotBuilder.js';
import { createFrozenIndicatorToolkit } from '../src/indicators/indicatorLibrary.js';
import {
  PAIR_STRATEGY_PARAMS,
  evaluateSnapshotWithDiagnostics
} from '../src/strategies/baseline/regimeAdaptive2026.strategy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const DEFAULT_DATASET_PATH = path.join(ROOT_DIR, 'data', 'mt5_history_3y_h1.json');
const BASELINE_STRATEGY_PATH = path.join(ROOT_DIR, 'src', 'strategies', 'baseline', 'regimeAdaptive2026.strategy.js');
const DEFAULT_OUT_PATH = path.join(ROOT_DIR, 'data', 'baseline_3y_forensics_blinded.json');

const TOOLKIT = createFrozenIndicatorToolkit();

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function round4(n) {
  return Math.round(Number(n || 0) * 10000) / 10000;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function mean(arr) {
  if (!arr.length) return 0;
  return arr.reduce((acc, v) => acc + v, 0) / arr.length;
}

function computeBucketMetrics(trades) {
  const n = trades.length;
  if (!n) {
    return {
      trades: 0,
      winRatePct: 0,
      tp1HitRatePct: 0,
      grossR: 0,
      netR: 0,
      frictionR: 0,
      expectancyR: 0,
      grossExpectancyR: 0,
      profitFactor: 0,
      grossProfitFactor: 0,
      netPnlUsd: 0,
      grossPnlUsd: 0,
      spreadUsd: 0,
      slippageUsd: 0,
      commissionUsd: 0,
      swapUsd: 0
    };
  }
  let wins = 0;
  let tp1Hits = 0;
  let grossR = 0;
  let netR = 0;
  let winR = 0;
  let lossR = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let netPnlUsd = 0;
  let grossPnlUsd = 0;
  let spreadUsd = 0;
  let slippageUsd = 0;
  let commissionUsd = 0;
  let swapUsd = 0;

  for (const t of trades) {
    const r = Number(t.realizedR || 0);
    const gr = Number(t.rawAlphaR || 0);
    netR += r;
    grossR += gr;
    if (r > 0) {
      wins++;
      winR += r;
    } else if (r < 0) {
      lossR += Math.abs(r);
    }
    if (gr > 0) grossWinR += gr;
    else if (gr < 0) grossLossR += Math.abs(gr);
    if ((t.maxTpHit || 0) >= 1) tp1Hits++;
    netPnlUsd += Number(t.netPnlUsd || 0);
    grossPnlUsd += Number(t.rawAlphaUsd || 0);
    spreadUsd += Number(t.spreadCostUsd || 0);
    slippageUsd += Number(t.slippageCostUsd || 0);
    commissionUsd += Number(t.commissionUsd || 0);
    swapUsd += Number(t.swapUsd || 0);
  }

  const pf = lossR > 0 ? winR / lossR : (winR > 0 ? 99.99 : 0);
  const grossPf = grossLossR > 0 ? grossWinR / grossLossR : (grossWinR > 0 ? 99.99 : 0);

  return {
    trades: n,
    winRatePct: round2((wins / n) * 100),
    tp1HitRatePct: round2((tp1Hits / n) * 100),
    grossR: round2(grossR),
    netR: round2(netR),
    frictionR: round2(netR - grossR),
    expectancyR: round3(netR / n),
    grossExpectancyR: round3(grossR / n),
    profitFactor: round2(pf),
    grossProfitFactor: round2(grossPf),
    netPnlUsd: round2(netPnlUsd),
    grossPnlUsd: round2(grossPnlUsd),
    spreadUsd: round2(spreadUsd),
    slippageUsd: round2(slippageUsd),
    commissionUsd: round2(commissionUsd),
    swapUsd: round2(swapUsd)
  };
}

function classifyUtcSession(iso) {
  const hr = Number(String(iso || '').slice(11, 13));
  if (!Number.isFinite(hr)) return 'UNKNOWN';
  if (hr >= 0 && hr <= 6) return 'ASIA_00_06_UTC';
  if (hr >= 7 && hr <= 11) return 'LONDON_OPEN_07_11_UTC';
  if (hr >= 12 && hr <= 16) return 'LDN_NY_OVERLAP_12_16_UTC';
  if (hr >= 17 && hr <= 20) return 'LATE_NY_17_20_UTC';
  return 'ROLLOVER_ADJ_21_23_UTC';
}

const DOW_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
function getUtcDowName(iso) {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? DOW_NAMES[d.getUTCDay()] : 'UNKNOWN';
}

/**
 * Counts how many Wednesday 00:00 UTC (triple swap) rollovers occurred while
 * a trade was held between `openedAt` and `resolvedAt`.
 */
function countWedTripleSwapRollovers(openedAt, resolvedAt) {
  if (!openedAt || !resolvedAt) return 0;
  const startDay = openedAt.slice(0, 10);
  const endDay = resolvedAt.slice(0, 10);
  if (startDay === endDay) return 0;
  const startMs = Date.parse(`${startDay}T00:00:00.000Z`);
  const endMs = Date.parse(`${endDay}T00:00:00.000Z`);
  let wedCount = 0;
  for (let ms = startMs; ms < endMs; ms += 86400 * 1000) {
    if (new Date(ms).getUTCDay() === 3) wedCount++;
  }
  return wedCount;
}

/**
 * Computes total overnight swap units and Wednesday-only swap units for a trade.
 */
function decomposeSwapUnits(openedAt, resolvedAt) {
  if (!openedAt || !resolvedAt) return { totalUnits: 0, wedUnits: 0, nonWedUnits: 0 };
  const startDay = openedAt.slice(0, 10);
  const endDay = resolvedAt.slice(0, 10);
  if (startDay === endDay) return { totalUnits: 0, wedUnits: 0, nonWedUnits: 0 };
  const startMs = Date.parse(`${startDay}T00:00:00.000Z`);
  const endMs = Date.parse(`${endDay}T00:00:00.000Z`);
  let totalUnits = 0;
  let wedUnits = 0;
  for (let ms = startMs; ms < endMs; ms += 86400 * 1000) {
    const dow = new Date(ms).getUTCDay();
    if (dow === 6 || dow === 0) continue;
    if (dow === 3) {
      totalUnits += 3;
      wedUnits += 3;
    } else {
      totalUnits += 1;
    }
  }
  return { totalUnits, wedUnits, nonWedUnits: totalUnits - wedUnits };
}

function compareTradesDeterministically(a, b) {
  if (a.resolvedAt !== b.resolvedAt) return a.resolvedAt < b.resolvedAt ? -1 : 1;
  if (a.openedAt !== b.openedAt) return a.openedAt < b.openedAt ? -1 : 1;
  return String(a.symbol || '').localeCompare(String(b.symbol || ''));
}

/**
 * Runs 4 OOS folds in parallel using a shared worker pool under custom backtest overrides.
 */
async function runOosFoldsWithWorkers({
  workers,
  foldSpecs,
  blindedCandlesBySymbol,
  spreadStats,
  spanStartIso,
  spanEndIso,
  optionsOverride = {}
}) {
  const resultsByFold = new Array(foldSpecs.length).fill(null);
  let cursor = 0;

  const runSlot = async (worker) => {
    while (true) {
      const idx = cursor++;
      if (idx >= foldSpecs.length) break;
      const fs = foldSpecs[idx];
      resultsByFold[idx] = await runStrategyBacktest({
        sandboxSession: worker,
        candlesBySymbol: blindedCandlesBySymbol,
        realTickSpreadStats: spreadStats,
        options: {
          alreadyUtc: true,
          _preNormalized: true,
          warmupBars: 220, // Matches run_phase3_5_3y_calibration.mjs & baseline_3y_wfa_calibration.json 1:1
          enforceTradingHours: true,
          evaluationStride: 1,
          startTimeIso: fs.oosStartIso,
          endTimeIso: fs.oosExclusiveEndIso,
          ...optionsOverride
        }
      });
    }
  };

  await Promise.all(workers.map((w) => runSlot(w)));

  const combinedTrades = [];
  let killSwitchFolds = 0;
  let worstFoldDdPct = 0;
  const perFold = [];
  const rejectedAgg = {};

  for (let i = 0; i < foldSpecs.length; i++) {
    const fs = foldSpecs[i];
    const r = resultsByFold[i];
    if (r.killSwitchTripped) killSwitchFolds++;
    if (r.maxDrawdownPct > worstFoldDdPct) worstFoldDdPct = r.maxDrawdownPct;
    for (const [reason, cnt] of Object.entries(r.rejectedByTierB || {})) {
      rejectedAgg[reason] = (rejectedAgg[reason] || 0) + cnt;
    }
    for (const tr of r.trades) {
      combinedTrades.push({ ...tr, fold: fs.fold });
    }
    const ksViolation = (r.riskViolations || []).find((v) => v.code === 'HWM_KILLSWITCH_BREACH') || null;
    perFold.push({
      fold: fs.fold,
      oosStart: fs.oosStartIso.slice(0, 10),
      oosEnd: fs.oosEndIso.slice(0, 10),
      oosBars: fs.oosBars,
      trades: r.totalTrades,
      netR: r.netR,
      expectancyR: r.expectancyR,
      profitFactor: r.profitFactor,
      maxDrawdownPct: r.maxDrawdownPct,
      netPnlUsd: r.netPnlUsd,
      killSwitchTripped: Boolean(r.killSwitchTripped),
      killSwitchAt: ksViolation ? ksViolation.at.slice(0, 16) : null,
      killSwitchDdPct: ksViolation ? ksViolation.drawdownPct : null,
      rejectedByTierB: r.rejectedByTierB || {}
    });
  }

  combinedTrades.sort(compareTradesDeterministically);
  const agg = summarizeBacktestMetrics(combinedTrades, {
    initialEquityUsd: HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD,
    spanStartIso,
    spanEndIso,
    useActualUsdEquity: true
  });

  const bucket = computeBucketMetrics(combinedTrades);
  const profitableFolds = perFold.filter((f) => f.trades > 0 && f.expectancyR > 0).length;
  const exactExpR = agg.totalTrades > 0 ? round3(agg.netR / agg.totalTrades) : 0;
  const continuousScore = computeRiskAdjustedScore(agg);

  return {
    summary: {
      trades: agg.totalTrades,
      winRatePct: agg.positiveTradeRatePct,
      tp1HitRatePct: agg.tp1HitRatePct,
      grossR: bucket.grossR,
      netR: agg.netR,
      frictionR: bucket.frictionR,
      expectancyR: exactExpR,
      profitFactor: agg.profitFactor,
      sharpeRatio: agg.displaySharpeRatio ?? agg.sharpeRatio,
      sortinoRatio: agg.displaySortinoRatio ?? agg.sortinoRatio,
      continuousScore,
      maxDrawdownPct: agg.maxDrawdownPct,
      worstFoldMaxDrawdownPct: round2(worstFoldDdPct),
      netPnlUsd: agg.netPnlUsd,
      grossPnlUsd: bucket.grossPnlUsd,
      spreadUsd: bucket.spreadUsd,
      slippageUsd: bucket.slippageUsd,
      commissionUsd: bucket.commissionUsd,
      swapUsd: bucket.swapUsd,
      profitableFolds: `${profitableFolds}/${foldSpecs.length}`,
      killSwitchFolds
    },
    perFold,
    rejectedByTierB: rejectedAgg,
    trades: combinedTrades
  };
}

/**
 * Computes standalone per-pair USD drawdown & combined-trough drawdown attribution.
 */
function computeDrawdownAttribution(trades, initialEquityUsd = HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD) {
  let eq = initialEquityUsd;
  let peak = initialEquityUsd;
  let peakIdx = -1;
  let maxDdUsd = 0;
  let maxDdPct = 0;
  let bestPeakIdx = -1;
  let bestTroughIdx = -1;

  for (let i = 0; i < trades.length; i++) {
    eq += Number(trades[i].netPnlUsd || 0);
    if (eq > peak) {
      peak = eq;
      peakIdx = i;
    }
    const ddUsd = peak - eq;
    const ddPct = peak > 0 ? (ddUsd / peak) * 100 : 0;
    if (ddPct > maxDdPct) {
      maxDdPct = ddPct;
      maxDdUsd = ddUsd;
      bestPeakIdx = peakIdx;
      bestTroughIdx = i;
    }
  }

  // Attribution during the exact combined Peak -> Trough window
  const troughContribBySym = {};
  const troughContribByOutcome = {};
  const troughContribByMinLot = { forcedMinLotUsd: 0, normalLotUsd: 0 };
  if (bestTroughIdx >= 0) {
    for (let i = bestPeakIdx + 1; i <= bestTroughIdx; i++) {
      const t = trades[i];
      const pnl = Number(t.netPnlUsd || 0);
      troughContribBySym[t.symbol] = round2((troughContribBySym[t.symbol] || 0) + pnl);
      troughContribByOutcome[t.outcome] = round2((troughContribByOutcome[t.outcome] || 0) + pnl);
      if (t.forcedMinLot) troughContribByMinLot.forcedMinLotUsd = round2(troughContribByMinLot.forcedMinLotUsd + pnl);
      else troughContribByMinLot.normalLotUsd = round2(troughContribByMinLot.normalLotUsd + pnl);
    }
  }

  // Compare actual USD equity curve vs fixed 0.60% R-normalized equity curve (no min-lot distortion!)
  let fixedEq = initialEquityUsd;
  let fixedPeak = initialEquityUsd;
  let fixedMaxDdPct = 0;
  const tradesByFold = new Map();
  for (const t of trades) {
    fixedEq += initialEquityUsd * (HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT / 100) * Number(t.realizedR || 0);
    if (fixedEq > fixedPeak) fixedPeak = fixedEq;
    const fdd = fixedPeak > 0 ? ((fixedPeak - fixedEq) / fixedPeak) * 100 : 0;
    if (fdd > fixedMaxDdPct) fixedMaxDdPct = fdd;
    const fk = Number(t.fold || 0);
    if (fk > 0) {
      if (!tradesByFold.has(fk)) tradesByFold.set(fk, []);
      tradesByFold.get(fk).push(t);
    }
  }

  // Dual per-fold DD attribution (actual $10k min-lot vs fixed 0.60% R-normalized / ~$20k parity)
  const fixed060PctRiskByFold = {};
  let fixed060PctRiskWorstFoldMaxDdPct = 0;
  let actualWorstFoldMaxDdPct = 0;
  for (const [fk, fTrades] of Array.from(tradesByFold.entries()).sort((a, b) => a[0] - b[0])) {
    let fActEq = initialEquityUsd;
    let fActPeak = initialEquityUsd;
    let fActDd = 0;
    let fFixEq = initialEquityUsd;
    let fFixPeak = initialEquityUsd;
    let fFixDd = 0;
    for (const ft of fTrades) {
      fActEq += Number(ft.netPnlUsd || 0);
      if (fActEq > fActPeak) fActPeak = fActEq;
      const aDd = fActPeak > 0 ? ((fActPeak - fActEq) / fActPeak) * 100 : 0;
      if (aDd > fActDd) fActDd = aDd;

      fFixEq += initialEquityUsd * (HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT / 100) * Number(ft.realizedR || 0);
      if (fFixEq > fFixPeak) fFixPeak = fFixEq;
      const xDd = fFixPeak > 0 ? ((fFixPeak - fFixEq) / fFixPeak) * 100 : 0;
      if (xDd > fFixDd) fFixDd = xDd;
    }
    fixed060PctRiskByFold[`fold${fk}`] = {
      actualMaxDdPct: round2(fActDd),
      fixed060PctRiskMaxDdPct: round2(fFixDd)
    };
    if (fActDd > actualWorstFoldMaxDdPct) actualWorstFoldMaxDdPct = fActDd;
    if (fFixDd > fixed060PctRiskWorstFoldMaxDdPct) fixed060PctRiskWorstFoldMaxDdPct = fFixDd;
  }

  return {
    actualMaxDdPct: round2(maxDdPct),
    actualMaxDdUsd: round2(maxDdUsd),
    actualWorstFoldMaxDdPct: round2(actualWorstFoldMaxDdPct),
    fixed060PctRiskMaxDdPct: round2(fixedMaxDdPct),
    fixed060PctRiskWorstFoldMaxDdPct: round2(fixed060PctRiskWorstFoldMaxDdPct),
    fixed060PctRiskByFold,
    minLotDdAmplificationRatio: fixedMaxDdPct > 0 ? round2(maxDdPct / fixedMaxDdPct) : 1,
    troughWindowStart: bestPeakIdx >= 0 ? trades[bestPeakIdx].resolvedAt.slice(0, 10) : (trades[0]?.openedAt?.slice(0, 10) || null),
    troughWindowEnd: bestTroughIdx >= 0 ? trades[bestTroughIdx].resolvedAt.slice(0, 10) : null,
    troughContribBySym,
    troughContribByOutcome,
    troughContribByMinLot
  };
}

function computeStandaloneMaxDdUsd(trades, initialEquityUsd = HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD) {
  let eq = initialEquityUsd;
  let peak = initialEquityUsd;
  let maxDdUsd = 0;
  let maxDdPct = 0;
  for (const t of trades) {
    eq += Number(t.netPnlUsd || 0);
    if (eq > peak) peak = eq;
    const dd = peak - eq;
    if (dd > maxDdUsd) maxDdUsd = dd;
    const ddPct = peak > 0 ? (dd / peak) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
  }
  return { maxDdUsd: round2(maxDdUsd), maxDdPct: round2(maxDdPct) };
}

function computePearsonCorrelation(xs, ys) {
  if (xs.length !== ys.length || xs.length < 2) return null;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < xs.length; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const denom = Math.sqrt(dx * dy);
  return denom > 0 ? round3(num / denom) : 0;
}

function getCliArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')
    ? process.argv[idx + 1]
    : fallback;
}

async function main() {
  const t0 = Date.now();
  const fxH1Only = process.argv.includes('--fx-h1-only');
  const excludeArg = getCliArg('--exclude-symbols', null);
  const symbolFilterArg = getCliArg('--symbols', null);
  const strategyPathArg = getCliArg('--strategy', null);
  const strategyPath = strategyPathArg ? path.resolve(ROOT_DIR, strategyPathArg) : BASELINE_STRATEGY_PATH;
  const datasetPath = path.resolve(ROOT_DIR, getCliArg('--dataset', 'data/mt5_history_3y_h1.json'));
  const outPath = path.resolve(
    ROOT_DIR,
    getCliArg('--out', fxH1Only ? 'data/baseline_3y_fx_h1_forensics_blinded.json' : 'data/baseline_3y_forensics_blinded.json')
  );
  const excludeSymbols = [
    ...(fxH1Only ? FX_H1_ONLY_EXCLUDE_SYMBOLS : []),
    ...(excludeArg ? excludeArg.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) : [])
  ];
  const symbolFilter = symbolFilterArg
    ? symbolFilterArg.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : null;

  console.log('===============================================================================');
  console.log(` BLINDED 3-YEAR OOS FORENSIC ANALYZER (${fxH1Only ? 'FX-H1-ONLY 9 PAIRS' : 'FULL UNIVERSE'})`);
  console.log(` Strategy: ${path.relative(ROOT_DIR, strategyPath)}`);
  console.log('===============================================================================');

  if (!fs.existsSync(datasetPath)) {
    throw new Error(`Dataset not found: ${datasetPath}`);
  }
  if (!fs.existsSync(strategyPath)) {
    throw new Error(`Strategy file not found: ${strategyPath}`);
  }

  const rawDataset = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
  const strategySource = fs.readFileSync(strategyPath, 'utf8');
  const strategySha256 = computeSourceSha256(strategySource);

  // 1. Normalize dataset to UTC with optional FX-H1-only / symbolFilter / excludeSymbols
  const norm = normalizeHistoricalMt5DatasetToUtc(rawDataset, {
    alreadyUtc: false,
    symbolFilter,
    excludeSymbols,
    fxH1Only
  });
  const spreadStats = norm.realTickSpreadStats || {};

  // Reconstruct exact post-warmup timeline matching runPurgedWalkForwardValidation (warmupBars = 220)
  // including UTC_TIMESTAMP_COARSEST_TF alignment for mixed M15 + H1 datasets!
  const warmupBars = 220;
  const embargoBars = PURGED_WFA_DEFAULTS.EMBARGO_BARS;
  const folds = PURGED_WFA_DEFAULTS.FOLDS;
  const holdoutRatio = PURGED_WFA_DEFAULTS.HOLDOUT_RATIO;

  let sortedTimes;
  if (norm.isMixedTimeframe) {
    let maxTfMin = 0;
    let commonWarmupStartIso = null;
    for (const data of norm.candlesBySymbol.values()) {
      if (data.candles.length <= warmupBars + 5) continue;
      const tfMin = TIMEFRAME_MINUTES[data.timeframe] || 60;
      if (tfMin > maxTfMin) maxTfMin = tfMin;
      const symWarmIso = data.candles[warmupBars].timeUtcIso;
      if (!commonWarmupStartIso || symWarmIso > commonWarmupStartIso) {
        commonWarmupStartIso = symWarmIso;
      }
    }
    const coarseTimesSet = new Set();
    for (const data of norm.candlesBySymbol.values()) {
      if (data.candles.length <= warmupBars + 5) continue;
      if ((TIMEFRAME_MINUTES[data.timeframe] || 60) !== maxTfMin) continue;
      for (let i = warmupBars; i < data.candles.length; i++) {
        const iso = data.candles[i].timeUtcIso;
        if (!commonWarmupStartIso || iso >= commonWarmupStartIso) coarseTimesSet.add(iso);
      }
    }
    sortedTimes = Array.from(coarseTimesSet).sort();
  } else {
    const allTimesSet = new Set();
    for (const data of norm.candlesBySymbol.values()) {
      if (data.candles.length <= warmupBars + 5) continue;
      for (let i = warmupBars; i < data.candles.length; i++) {
        allTimesSet.add(data.candles[i].timeUtcIso);
      }
    }
    sortedTimes = Array.from(allTimesSet).sort();
  }
  const totalLen = sortedTimes.length;
  const holdoutLen = Math.floor(totalLen * holdoutRatio);
  const holdoutStartIdx = totalLen - holdoutLen;
  const wfaUsableEndIdx = holdoutStartIdx - embargoBars;
  const holdoutStartIso = sortedTimes[holdoutStartIdx]; // Kept strictly in memory for firewall assertions ONLY!
  const oosHardCeilingIso = sortedTimes[wfaUsableEndIdx]; // Strictly 160 embargo bars BEFORE Holdout!

  const minIsLen = Math.max(60, Math.floor(wfaUsableEndIdx * 0.28));
  const oosRegionStartIdx = minIsLen + embargoBars;
  const oosRegionLen = wfaUsableEndIdx - oosRegionStartIdx;
  const oosSliceLen = Math.floor(oosRegionLen / folds);

  const foldSpecs = [];
  for (let f = 0; f < folds; f++) {
    const oosStartIdx = oosRegionStartIdx + f * oosSliceLen;
    const oosEndIdx = f === folds - 1 ? wfaUsableEndIdx : (oosStartIdx + oosSliceLen);
    foldSpecs.push({
      foldIndex: f,
      fold: f + 1,
      oosStartIso: sortedTimes[oosStartIdx],
      oosEndIso: sortedTimes[oosEndIdx - 1],
      oosExclusiveEndIso: sortedTimes[oosEndIdx],
      oosBars: oosEndIdx - oosStartIdx
    });
  }

  const oosSpanStartIso = sortedTimes[oosRegionStartIdx];
  const oosSpanEndIso = sortedTimes[wfaUsableEndIdx - 1];

  // HARD BLINDING SLICE: discard ALL candles >= oosHardCeilingIso before ANY forensic inspection!
  const blindedCandlesBySymbol = new Map();
  const timeToIdxBySym = new Map();
  for (const [sym, data] of norm.candlesBySymbol.entries()) {
    const safeCandles = data.candles.filter((c) => c.timeUtcIso < oosHardCeilingIso);
    blindedCandlesBySymbol.set(sym, { ...data, candles: safeCandles });
    const idxMap = new Map();
    for (let i = 0; i < safeCandles.length; i++) {
      idxMap.set(safeCandles[i].timeUtcIso, i);
    }
    timeToIdxBySym.set(sym, idxMap);
  }

  console.log(`[BLINDING] OOS span: ${oosSpanStartIso.slice(0, 10)} -> ${oosSpanEndIso.slice(0, 10)} (${folds} folds, ${oosRegionLen} bars)`);
  console.log(`[BLINDING] Hard-sliced all candle arrays strictly < pre-embargo ceiling (${oosHardCeilingIso.slice(0, 10)}). Zero trailing 20% bars loaded.`);

  // --------------------------------------------------------------------------
  // DIMENSION 1: DATA & TIMEFRAME INTEGRITY CHECK (STRICTLY PRE-CUTOFF)
  // --------------------------------------------------------------------------
  console.log('\n[DIM 1] Auditing dataset timeframes, M15 vs H1 mismatches, HTF synthesis & NaNs...');
  const rawTimeframesPresent = new Set();
  const perSymbolIntegrity = {};
  const timeframeMismatches = [];

  for (const [sym, data] of blindedCandlesBySymbol.entries()) {
    const tf = String(data.timeframe || 'UNKNOWN').toUpperCase();
    rawTimeframesPresent.add(tf);
    const expectedTf = PAIR_STRATEGY_PARAMS[sym]?.signalTimeframe || 'H1';
    const mismatch = tf !== expectedTf;
    if (mismatch) {
      timeframeMismatches.push({
        symbol: sym,
        expectedByStrategy: expectedTf,
        providedByDataset: tf,
        impact: sym === 'NAS100' || sym === 'XAUUSD'
          ? 'detectNyCashOrb hardcoded (timeframe !== M15 -> inactive, 0 triggers); H1 ATR(14) is ~2x wider than M15 ATR, inflating SL & 0.10 min-lot risk %'
          : 'Timeframe mismatch between strategy params and dataset'
      });
    }

    const candles = data.candles;
    let nonFiniteOhlc = 0;
    let zeroVolumeBars = 0;
    let largeGapCount = 0;
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      if (![c.open, c.high, c.low, c.close].every(Number.isFinite)) nonFiniteOhlc++;
      if (!(c.volume > 0)) zeroVolumeBars++;
      if (i > 0) {
        const dtHrs = (Date.parse(c.timeUtcIso) - Date.parse(candles[i - 1].timeUtcIso)) / 3600000;
        if (dtHrs > 72) largeGapCount++; // Beyond normal 48-50h weekend gap
      }
    }

    // Compute OOS median H1 ATR(14) and implied 0.10 min-lot risk at 1.8x ATR SL
    const oosStartBarIdx = candles.findIndex((c) => c.timeUtcIso >= oosSpanStartIso);
    const atrSamples = [];
    for (let i = Math.max(warmupBars, oosStartBarIdx); i < candles.length; i += 24) {
      const slice = candles.slice(Math.max(0, i - 50), i + 1);
      const a = TOOLKIT.atr(slice, 14);
      if (Number.isFinite(a) && a > 0) atrSamples.push(a);
    }
    const phys = getInstrumentSpec(sym);
    const medAtr = median(atrSamples);
    const slMult = PAIR_STRATEGY_PARAMS[sym]?.slAtrMultiplier || 1.8;
    const medSlPrice = medAtr * slMult;
    const medSlPips = phys.pipSize > 0 ? medSlPrice / phys.pipSize : 0;

    perSymbolIntegrity[sym] = {
      datasetTimeframe: tf,
      strategyExpectedTimeframe: expectedTf,
      timeframeMismatch: mismatch,
      preCutoffBars: candles.length,
      firstBarDate: candles[0]?.timeUtcIso?.slice(0, 10) || null,
      lastPreCutoffBarDate: candles[candles.length - 1]?.timeUtcIso?.slice(0, 10) || null,
      nonFiniteOhlc,
      zeroVolumeBars,
      gapsOver72h: largeGapCount,
      medianOosH1AtrPrice: round4(medAtr),
      medianOosH1AtrPips: round2(phys.pipSize > 0 ? medAtr / phys.pipSize : 0),
      impliedMedianSlPipsAtBaseMult: round2(medSlPips),
      realTickMedianSpreadPips: spreadStats[sym]?.medianSpreadPips ?? null,
      realTickP95SpreadPips: spreadStats[sym]?.p95SpreadPips ?? null,
      realTickP99SpreadPips: spreadStats[sym]?.p99SpreadPips ?? null,
      realTickMaxSpreadPips: spreadStats[sym]?.maxSpreadPips ?? null
    };
  }

  // Sample 48 evenly-spaced OOS bars (strictly pre-cutoff) through evaluateSnapshotWithDiagnostics
  const oosTimeline = sortedTimes.slice(oosRegionStartIdx, wfaUsableEndIdx);
  const sampleStep = Math.max(1, Math.floor(oosTimeline.length / 48));
  const indicatorAudit = {
    sampledOosTimestamps: 0,
    totalSymbolEvaluations: 0,
    nanOrNullCounts: {
      atr: 0,
      adx: 0,
      rsi: 0,
      chop: 0,
      vwap: 0,
      adr: 0,
      htfEma20: 0,
      htfEma50: 0,
      h4Ema20: 0
    },
    htfBiasCounts: { BULLISH: 0, BEARISH: 0, NEUTRAL: 0 },
    h4MacroBiasCounts: { BULLISH: 0, BEARISH: 0, NEUTRAL: 0 },
    nyCashOrbActiveCount: 0,
    londonJudaskissActiveCount: 0,
    diagnosticRejectReasons: {},
    avgHtfSynthesizedBars: 0,
    avgMacroSynthesizedBars: 0
  };
  let htfBarsSum = 0;
  let macroBarsSum = 0;

  for (let i = 0; i < oosTimeline.length; i += sampleStep) {
    const ts = oosTimeline[i];
    const snapCandles = {};
    const snapTfs = {};
    const dueSymbols = [];
    for (const [sym, data] of blindedCandlesBySymbol.entries()) {
      const idx = timeToIdxBySym.get(sym)?.get(ts);
      if (idx === undefined || idx < warmupBars) continue;
      snapCandles[sym] = data.candles.slice(Math.max(0, idx - 299), idx + 1);
      snapTfs[sym] = data.timeframe;
      dueSymbols.push(sym);
    }
    if (!dueSymbols.length) continue;
    indicatorAudit.sampledOosTimestamps++;

    const snapshot = buildPortfolioMarketSnapshot({
      slotUtcIso: ts,
      candlesBySymbol: snapCandles,
      timeframeBySymbol: snapTfs,
      dueSymbols,
      alreadyUtc: true,
      baseMinScore: 5,
      maType: 'EMA'
    });
    const diag = evaluateSnapshotWithDiagnostics(snapshot, TOOLKIT);
    for (const d of Object.values(diag.diagnosticsBySymbol || {})) {
      indicatorAudit.totalSymbolEvaluations++;
      const a = d.analysis;
      if (!a) continue;
      if (!Number.isFinite(a.atr)) indicatorAudit.nanOrNullCounts.atr++;
      if (!Number.isFinite(a.adx?.value)) indicatorAudit.nanOrNullCounts.adx++;
      if (!Number.isFinite(a.rsi?.value)) indicatorAudit.nanOrNullCounts.rsi++;
      if (!Number.isFinite(a.choppiness?.value)) indicatorAudit.nanOrNullCounts.chop++;
      if (!Number.isFinite(a.vwapAnalysis?.vwap)) indicatorAudit.nanOrNullCounts.vwap++;
      if (!Number.isFinite(a.adrAnalysis?.adr)) indicatorAudit.nanOrNullCounts.adr++;
      if (!Number.isFinite(a.htfAnchor?.htfEma20)) indicatorAudit.nanOrNullCounts.htfEma20++;
      if (!Number.isFinite(a.htfAnchor?.htfEma50)) indicatorAudit.nanOrNullCounts.htfEma50++;
      if (!Number.isFinite(a.htfAnchor?.h4Ema20)) indicatorAudit.nanOrNullCounts.h4Ema20++;
      const hb = a.htfAnchor?.bias || 'NEUTRAL';
      const mb = a.htfAnchor?.h4Bias || 'NEUTRAL';
      indicatorAudit.htfBiasCounts[hb] = (indicatorAudit.htfBiasCounts[hb] || 0) + 1;
      indicatorAudit.h4MacroBiasCounts[mb] = (indicatorAudit.h4MacroBiasCounts[mb] || 0) + 1;
      htfBarsSum += Number(a.htfAnchor?.barsCount || 0);
      macroBarsSum += Number(a.htfAnchor?.h4BarsCount || 0);
      if (a.nyCashOrb?.active) indicatorAudit.nyCashOrbActiveCount++;
      if (a.londonJudaskiss?.active) indicatorAudit.londonJudaskissActiveCount++;
      if (d.rejectedReason) {
        indicatorAudit.diagnosticRejectReasons[d.rejectedReason] =
          (indicatorAudit.diagnosticRejectReasons[d.rejectedReason] || 0) + 1;
      }
    }
  }
  if (indicatorAudit.totalSymbolEvaluations > 0) {
    indicatorAudit.avgHtfSynthesizedBars = round2(htfBarsSum / indicatorAudit.totalSymbolEvaluations);
    indicatorAudit.avgMacroSynthesizedBars = round2(macroBarsSum / indicatorAudit.totalSymbolEvaluations);
  }

  // --------------------------------------------------------------------------
  // DIMENSION 2: PARALLEL OOS RUNS (STRIDE=1, STRIDE=2, & FRICTION WATERFALL)
  // --------------------------------------------------------------------------
  console.log('[DIM 2] Running blinded 4-fold OOS passes (stride=1, stride=2, zero-friction, & friction waterfall)...');
  const workerCount = Math.min(4, Math.max(2, (os.cpus()?.length || 4) - 1));
  const workers = [];
  let baselineStride1;
  let baselineStride2;
  let zeroFrictionStride1;
  let zeroFrictionStride2;
  let spreadOnlyStride1;
  let spreadSlipStride1;
  let spreadSlipCommStride1;
  let loadedManifest = { id: 'strat_regime_adaptive_2026', version: '1.0.0' };

  try {
    const primary = await createSandboxSession(strategySource, { timeoutMs: 500 });
    if (primary.manifest?.id) {
      loadedManifest = { id: primary.manifest.id, version: primary.manifest.version || '1.0.0' };
    }
    workers.push(primary);
    if (workerCount > 1) {
      const extras = await Promise.all(
        Array.from({ length: workerCount - 1 }, () =>
          createSandboxSession(strategySource, { timeoutMs: 500, skipAstCheck: true })
        )
      );
      workers.push(...extras);
    }

    const commonArgs = {
      workers,
      foldSpecs,
      blindedCandlesBySymbol,
      spreadStats,
      spanStartIso: oosSpanStartIso,
      spanEndIso: oosSpanEndIso
    };

    // 1. Stride=1 Full Trive .GK Friction (Primary Forensic Dataset)
    baselineStride1 = await runOosFoldsWithWorkers({
      ...commonArgs,
      optionsOverride: { evaluationStride: 1 }
    });
    console.log(`  [PASS 1/7] Baseline stride=1 (Full Friction): ${baselineStride1.summary.trades} trades | Net ${baselineStride1.summary.netR}R | Gross ${baselineStride1.summary.grossR}R | PF ${baselineStride1.summary.profitFactor} | MaxDD ${baselineStride1.summary.maxDrawdownPct}%`);

    // 2. Stride=2 Full Trive .GK Friction (Matches baseline_3y_wfa_calibration.json)
    baselineStride2 = await runOosFoldsWithWorkers({
      ...commonArgs,
      optionsOverride: { evaluationStride: 2 }
    });
    console.log(`  [PASS 2/7] Baseline stride=2 (Calibration Match): ${baselineStride2.summary.trades} trades | Net ${baselineStride2.summary.netR}R | Gross ${baselineStride2.summary.grossR}R | PF ${baselineStride2.summary.profitFactor} | MaxDD ${baselineStride2.summary.maxDrawdownPct}%`);

    // 3. Stride=1 Zero-Friction Counterfactual (0 spread, 0 slip, $0 comm, $0 swap)
    zeroFrictionStride1 = await runOosFoldsWithWorkers({
      ...commonArgs,
      optionsOverride: {
        evaluationStride: 1,
        spreadMultiplier: 0,
        slippageMultiplier: 0,
        slippagePips: 0,
        commissionPerLotRtUsd: 0,
        swapPerLotPerDayUsd: 0
      }
    });
    console.log(`  [PASS 3/7] Zero-Friction stride=1: ${zeroFrictionStride1.summary.trades} trades | Net ${zeroFrictionStride1.summary.netR}R | PF ${zeroFrictionStride1.summary.profitFactor} | MaxDD ${zeroFrictionStride1.summary.maxDrawdownPct}%`);

    // 4. Stride=2 Zero-Friction Counterfactual
    zeroFrictionStride2 = await runOosFoldsWithWorkers({
      ...commonArgs,
      optionsOverride: {
        evaluationStride: 2,
        spreadMultiplier: 0,
        slippageMultiplier: 0,
        slippagePips: 0,
        commissionPerLotRtUsd: 0,
        swapPerLotPerDayUsd: 0
      }
    });
    console.log(`  [PASS 4/7] Zero-Friction stride=2: ${zeroFrictionStride2.summary.trades} trades | Net ${zeroFrictionStride2.summary.netR}R | PF ${zeroFrictionStride2.summary.profitFactor} | MaxDD ${zeroFrictionStride2.summary.maxDrawdownPct}%`);

    // 5. Stride=1 Spread-Only Counterfactual
    spreadOnlyStride1 = await runOosFoldsWithWorkers({
      ...commonArgs,
      optionsOverride: {
        evaluationStride: 1,
        spreadMultiplier: 1.0,
        slippageMultiplier: 0,
        slippagePips: 0,
        commissionPerLotRtUsd: 0,
        swapPerLotPerDayUsd: 0
      }
    });
    console.log(`  [PASS 5/7] +Spread Only stride=1: ${spreadOnlyStride1.summary.trades} trades | Net ${spreadOnlyStride1.summary.netR}R | PF ${spreadOnlyStride1.summary.profitFactor}`);

    // 6. Stride=1 Spread + Slippage Counterfactual
    spreadSlipStride1 = await runOosFoldsWithWorkers({
      ...commonArgs,
      optionsOverride: {
        evaluationStride: 1,
        spreadMultiplier: 1.0,
        slippageMultiplier: 1.0,
        commissionPerLotRtUsd: 0,
        swapPerLotPerDayUsd: 0
      }
    });
    console.log(`  [PASS 6/7] +Spread+Slip stride=1: ${spreadSlipStride1.summary.trades} trades | Net ${spreadSlipStride1.summary.netR}R | PF ${spreadSlipStride1.summary.profitFactor}`);

    // 7. Stride=1 Spread + Slippage + ECN Commission Counterfactual (0 Swap)
    spreadSlipCommStride1 = await runOosFoldsWithWorkers({
      ...commonArgs,
      optionsOverride: {
        evaluationStride: 1,
        spreadMultiplier: 1.0,
        slippageMultiplier: 1.0,
        swapPerLotPerDayUsd: 0
      }
    });
    console.log(`  [PASS 7/7] +Spread+Slip+Comm (0 Swap) stride=1: ${spreadSlipCommStride1.summary.trades} trades | Net ${spreadSlipCommStride1.summary.netR}R | PF ${spreadSlipCommStride1.summary.profitFactor}`);
  } finally {
    await Promise.allSettled(workers.map((w) => w.close()));
  }

  // Build exact per-trade analytical decomposition helper
  const buildAnalyticalDecomp = (trades) => {
    let rawAlphaUsd = 0;
    let rawAlphaR = 0;
    let spreadUsd = 0;
    let spreadR = 0;
    let slippageUsd = 0;
    let slippageR = 0;
    let commissionUsd = 0;
    let commissionR = 0;
    let swapUsd = 0;
    let swapR = 0;
    let wedSwapUsd = 0;
    let wedSwapR = 0;
    let netUsd = 0;
    let netR = 0;

    for (const t of trades) {
      const denom = Number(t.initialRiskUsd || 0);
      rawAlphaUsd += Number(t.rawAlphaUsd || 0);
      rawAlphaR += Number(t.rawAlphaR || 0);
      spreadUsd += Number(t.spreadCostUsd || 0);
      slippageUsd += Number(t.slippageCostUsd || 0);
      commissionUsd += Number(t.commissionUsd || 0);
      swapUsd += Number(t.swapUsd || 0);
      netUsd += Number(t.netPnlUsd || 0);
      netR += Number(t.realizedR || 0);

      if (denom > 0) {
        spreadR += Number(t.spreadCostUsd || 0) / denom;
        slippageR += Number(t.slippageCostUsd || 0) / denom;
        commissionR += Number(t.commissionUsd || 0) / denom;
        swapR += Number(t.swapUsd || 0) / denom;
        const sw = decomposeSwapUnits(t.openedAt, t.resolvedAt);
        if (sw.totalUnits > 0 && Number(t.swapUsd || 0) > 0) {
          const wUsd = Number(t.swapUsd) * (sw.wedUnits / sw.totalUnits);
          wedSwapUsd += wUsd;
          wedSwapR += wUsd / denom;
        }
      }
    }

    const totalFrictionUsd = spreadUsd + slippageUsd + commissionUsd + swapUsd;
    const totalFrictionR = spreadR + slippageR + commissionR + swapR;
    return {
      trades: trades.length,
      rawPriceAlpha: { netR: round2(rawAlphaR), netUsd: round2(rawAlphaUsd) },
      spreadDrag: { r: round2(-spreadR), usd: round2(-spreadUsd) },
      slippageDrag: { r: round2(-slippageR), usd: round2(-slippageUsd) },
      commissionDrag: { r: round2(-commissionR), usd: round2(-commissionUsd) },
      swapDrag: {
        r: round2(-swapR),
        usd: round2(-swapUsd),
        wednesdayTripleSwapShareR: round2(-wedSwapR),
        wednesdayTripleSwapShareUsd: round2(-wedSwapUsd)
      },
      totalFrictionDrag: { r: round2(-totalFrictionR), usd: round2(-totalFrictionUsd) },
      netRealized: { netR: round2(netR), netUsd: round2(netUsd) },
      alphaShareOfTotalLossPct: netR < 0 ? round2((Math.min(0, rawAlphaR) / netR) * 100) : 0,
      frictionShareOfTotalLossPct: netR < 0 ? round2((-totalFrictionR / netR) * 100) : 0
    };
  };

  const causalWaterfallStride1 = {
    stage0_zeroFriction: zeroFrictionStride1.summary,
    stage1_plusSpread: {
      ...spreadOnlyStride1.summary,
      incrementalDragR: round2(spreadOnlyStride1.summary.netR - zeroFrictionStride1.summary.netR),
      incrementalDragUsd: round2(spreadOnlyStride1.summary.netPnlUsd - zeroFrictionStride1.summary.netPnlUsd)
    },
    stage2_plusSlippage: {
      ...spreadSlipStride1.summary,
      incrementalDragR: round2(spreadSlipStride1.summary.netR - spreadOnlyStride1.summary.netR),
      incrementalDragUsd: round2(spreadSlipStride1.summary.netPnlUsd - spreadOnlyStride1.summary.netPnlUsd)
    },
    stage3_plusCommission: {
      ...spreadSlipCommStride1.summary,
      incrementalDragR: round2(spreadSlipCommStride1.summary.netR - spreadSlipStride1.summary.netR),
      incrementalDragUsd: round2(spreadSlipCommStride1.summary.netPnlUsd - spreadSlipStride1.summary.netPnlUsd)
    },
    stage4_fullWithSwap: {
      ...baselineStride1.summary,
      incrementalDragR: round2(baselineStride1.summary.netR - spreadSlipCommStride1.summary.netR),
      incrementalDragUsd: round2(baselineStride1.summary.netPnlUsd - spreadSlipCommStride1.summary.netPnlUsd)
    },
    totalCausalFrictionImpactR: round2(baselineStride1.summary.netR - zeroFrictionStride1.summary.netR),
    totalCausalFrictionImpactUsd: round2(baselineStride1.summary.netPnlUsd - zeroFrictionStride1.summary.netPnlUsd)
  };

  // Enrich every stride=1 (and stride=2) OOS trade with exact causal entry-bar indicators (ATR14, ADX14, CHOP14, EMA200 slope)
  const enrichTradesWithCausalEntryContext = (trades) => {
    const cache = new Map();
    return trades.map((t) => {
      const key = `${t.symbol}|${t.openedAt}`;
      let ctx = cache.get(key);
      if (!ctx) {
        const data = blindedCandlesBySymbol.get(t.symbol);
        const idx = timeToIdxBySym.get(t.symbol)?.get(t.openedAt);
        // Use bar strictly PRIOR to entry open (`idx - 1`, which is signal emission bar!) for zero lookahead
        const sigIdx = idx !== undefined && idx > 0 ? idx - 1 : idx;
        if (data && sigIdx !== undefined && sigIdx >= 50) {
          const slice = data.candles.slice(Math.max(0, sigIdx - 220), sigIdx + 1);
          const closes = slice.map((c) => c.close);
          const atr14 = TOOLKIT.atr(slice, 14);
          const atrLong = TOOLKIT.atr(slice, 50);
          const adxObj = TOOLKIT.adx(slice, 14);
          const chopObj = TOOLKIT.choppinessIndex(slice, 14);
          const chopVal = typeof chopObj === 'object' ? chopObj?.value : chopObj;
          const ema200Arr = TOOLKIT.ema(closes, Math.min(200, closes.length));
          const lastEma200 = ema200Arr[ema200Arr.length - 1];
          const lastClose = closes[closes.length - 1];
          const volRatio = atr14 && atrLong && atrLong > 0 ? atr14 / atrLong : 1.0;

          ctx = {
            entryH1Atr14: atr14 ? round4(atr14) : null,
            entryAdx14: adxObj?.adx != null ? round2(adxObj.adx) : null,
            entryChop14: Number.isFinite(Number(chopVal)) ? round2(Number(chopVal)) : null,
            entryVolRatio: round2(volRatio),
            aboveEma200: lastEma200 != null ? (lastClose > lastEma200) : null
          };
        } else {
          ctx = { entryH1Atr14: null, entryAdx14: null, entryChop14: null, entryVolRatio: null, aboveEma200: null };
        }
        cache.set(key, ctx);
      }

      const phys = getInstrumentSpec(t.symbol);
      const slPips = phys.pipSize > 0 ? Number(t.initialRiskPrice || 0) / phys.pipSize : 0;
      const slAtrMultiple = ctx.entryH1Atr14 && ctx.entryH1Atr14 > 0
        ? Number(t.initialRiskPrice || 0) / ctx.entryH1Atr14
        : null;
      const withEma200Trend = ctx.aboveEma200 === null
        ? null
        : ((t.direction === 'BUY' && ctx.aboveEma200) || (t.direction === 'SELL' && !ctx.aboveEma200));

      return {
        ...t,
        ...ctx,
        slPips: round2(slPips),
        slAtrMultiple: slAtrMultiple != null ? round2(slAtrMultiple) : null,
        withEma200Trend
      };
    });
  };

  console.log('[DIM 3-7] Computing causal entry regimes, sizing distortion, sessions, MFE/MAE paths & score monotonicity...');
  const tradesS1 = enrichTradesWithCausalEntryContext(baselineStride1.trades);
  const tradesS2 = enrichTradesWithCausalEntryContext(baselineStride2.trades);

  // --------------------------------------------------------------------------
  // DIMENSION 3: PER-PAIR & MIN-LOT SIZING DISTORTION BREAKDOWN
  // --------------------------------------------------------------------------
  const buildPerPairForensics = (trades) => {
    const ddAttr = computeDrawdownAttribution(trades);
    const symbols = Array.from(blindedCandlesBySymbol.keys());
    const rows = [];

    for (const sym of symbols) {
      const st = trades.filter((t) => t.symbol === sym);
      const b = computeBucketMetrics(st);
      const standaloneDd = computeStandaloneMaxDdUsd(st);
      const forced = st.filter((t) => t.forcedMinLot);
      const slPipsList = st.map((t) => t.slPips).filter(Number.isFinite);
      const slAtrList = st.map((t) => t.slAtrMultiple).filter((v) => v != null && Number.isFinite(v));
      const riskPctList = st.map((t) => Number(t.initialRiskPct || 0));
      const riskUsdList = st.map((t) => Number(t.initialRiskUsd || 0));
      const lotsList = st.map((t) => Number(t.initialLots || 0));
      const rawLotsList = st.map((t) => Number(t.rawLots || 0));

      // Secular OOS price drift (first OOS bar close -> last OOS bar close, strictly pre-cutoff)
      const sc = blindedCandlesBySymbol.get(sym)?.candles || [];
      const firstOos = sc.find((c) => c.timeUtcIso >= oosSpanStartIso);
      const lastOos = sc[sc.length - 1];
      const oosPriceReturnPct = firstOos && lastOos && firstOos.close > 0
        ? round2(((lastOos.close - firstOos.close) / firstOos.close) * 100)
        : 0;

      rows.push({
        symbol: sym,
        cluster: getInstrumentSpec(sym).cluster,
        oosUnderlyingReturnPct: oosPriceReturnPct,
        ...b,
        standaloneMaxDdUsd: standaloneDd.maxDdUsd,
        standaloneMaxDdPct: standaloneDd.maxDdPct,
        combinedTroughContribUsd: ddAttr.troughContribBySym[sym] || 0,
        avgSlPips: round2(mean(slPipsList)),
        avgSlAtrMultiple: round2(mean(slAtrList)),
        avgInitialLots: round3(mean(lotsList)),
        avgRawLots: round4(mean(rawLotsList)),
        forcedMinLotCount: forced.length,
        forcedMinLotPct: st.length > 0 ? round2((forced.length / st.length) * 100) : 0,
        avgActualRiskPct: round2(mean(riskPctList)),
        maxActualRiskPct: riskPctList.length ? round2(Math.max(...riskPctList)) : 0,
        riskAmplificationVs060x: riskPctList.length ? round2(mean(riskPctList) / HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT) : 0,
        avgInitialRiskUsd: round2(mean(riskUsdList))
      });
    }

    rows.sort((a, b) => a.netR - b.netR);

    const forcedAll = trades.filter((t) => t.forcedMinLot);
    const normalAll = trades.filter((t) => !t.forcedMinLot);

    return {
      bySymbol: rows,
      portfolioMinLotSummary: {
        totalTrades: trades.length,
        forcedMinLotCount: forcedAll.length,
        forcedMinLotPct: trades.length > 0 ? round2((forcedAll.length / trades.length) * 100) : 0,
        avgActualRiskPctAll: round2(mean(trades.map((t) => Number(t.initialRiskPct || 0)))),
        avgActualRiskPctForced: round2(mean(forcedAll.map((t) => Number(t.initialRiskPct || 0)))),
        avgActualRiskPctNormal: round2(mean(normalAll.map((t) => Number(t.initialRiskPct || 0)))),
        targetRiskPct: HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT,
        forcedMinLotBucket: computeBucketMetrics(forcedAll),
        normalSizedBucket: computeBucketMetrics(normalAll),
        drawdownAttribution: ddAttr
      }
    };
  };

  // --------------------------------------------------------------------------
  // DIMENSION 4: PER-REGIME & DIRECTION (BUY vs SELL) SYMMETRY
  // --------------------------------------------------------------------------
  const buildRegimeAndDirectionForensics = (trades) => {
    const groupByFn = (list, fn) => {
      const map = new Map();
      for (const t of list) {
        const k = fn(t);
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(t);
      }
      const out = {};
      for (const [k, arr] of map.entries()) {
        out[k] = computeBucketMetrics(arr);
      }
      return out;
    };

    const byAdxRegime = groupByFn(trades, (t) => {
      if (t.entryAdx14 == null) return 'UNKNOWN';
      if (t.entryAdx14 < 20) return 'ADX_LT_20_NO_TREND';
      if (t.entryAdx14 < 25) return 'ADX_20_25_EMERGING';
      if (t.entryAdx14 < 35) return 'ADX_25_35_TREND';
      return 'ADX_GTE_35_STRONG_TREND';
    });

    const byChopRegime = groupByFn(trades, (t) => {
      if (t.entryChop14 == null) return 'UNKNOWN';
      if (t.entryChop14 < 38.2) return 'CHOP_LT_38_TRENDING';
      if (t.entryChop14 <= 55.0) return 'CHOP_38_55_TRANSITION';
      return 'CHOP_GT_55_CHOPPY';
    });

    const byVolRegime = groupByFn(trades, (t) => {
      if (t.entryVolRatio == null) return 'UNKNOWN';
      if (t.entryVolRatio < 0.85) return 'VOL_COMPRESSED_LT_0.85X';
      if (t.entryVolRatio <= 1.20) return 'VOL_NORMAL_0.85_1.20X';
      return 'VOL_EXPANDED_GT_1.20X';
    });

    const byArchetype = groupByFn(trades, (t) => String(t.archetype || 'UNKNOWN'));
    const byHtfTag = groupByFn(trades, (t) => {
      const tag = (t.rationaleTags || []).find((x) => String(x).startsWith('HTF_'));
      return tag || 'HTF_NONE';
    });
    const byEma200Alignment = groupByFn(trades, (t) => {
      if (t.withEma200Trend === true) return 'WITH_H1_EMA200_TREND';
      if (t.withEma200Trend === false) return 'COUNTER_H1_EMA200_TREND';
      return 'UNKNOWN';
    });

    const byDirectionOverall = groupByFn(trades, (t) => t.direction);

    const bySymbolDirection = [];
    for (const sym of Array.from(blindedCandlesBySymbol.keys())) {
      const buyTrades = trades.filter((t) => t.symbol === sym && t.direction === 'BUY');
      const sellTrades = trades.filter((t) => t.symbol === sym && t.direction === 'SELL');
      const sc = blindedCandlesBySymbol.get(sym)?.candles || [];
      const firstOos = sc.find((c) => c.timeUtcIso >= oosSpanStartIso);
      const lastOos = sc[sc.length - 1];
      const oosRet = firstOos && lastOos && firstOos.close > 0
        ? round2(((lastOos.close - firstOos.close) / firstOos.close) * 100)
        : 0;
      bySymbolDirection.push({
        symbol: sym,
        oosUnderlyingReturnPct: oosRet,
        BUY: computeBucketMetrics(buyTrades),
        SELL: computeBucketMetrics(sellTrades),
        directionNetRDiffBuyMinusSell: round2(computeBucketMetrics(buyTrades).netR - computeBucketMetrics(sellTrades).netR)
      });
    }
    bySymbolDirection.sort((a, b) => (a.BUY.netR + a.SELL.netR) - (b.BUY.netR + b.SELL.netR));

    return {
      byAdxRegime,
      byChopRegime,
      byVolRegime,
      byArchetype,
      byHtfTag,
      byEma200Alignment,
      byDirectionOverall,
      bySymbolDirection
    };
  };

  // --------------------------------------------------------------------------
  // DIMENSION 5: PER-SESSION (UTC HOUR) & DAY-OF-WEEK BREAKDOWN
  // --------------------------------------------------------------------------
  const buildSessionAndDowForensics = (trades) => {
    const sessionOrder = [
      'ASIA_00_06_UTC',
      'LONDON_OPEN_07_11_UTC',
      'LDN_NY_OVERLAP_12_16_UTC',
      'LATE_NY_17_20_UTC',
      'ROLLOVER_ADJ_21_23_UTC'
    ];
    const bySession = {};
    for (const s of sessionOrder) {
      bySession[s] = computeBucketMetrics(trades.filter((t) => classifyUtcSession(t.openedAt) === s));
    }

    // Also raw UTC hour distribution (0..23)
    const byUtcHour = {};
    for (let h = 0; h < 24; h++) {
      const hh = String(h).padStart(2, '0');
      const subset = trades.filter((t) => String(t.openedAt || '').slice(11, 13) === hh);
      if (subset.length > 0) {
        byUtcHour[`${hh}:00`] = computeBucketMetrics(subset);
      }
    }

    const byDayOfWeek = {};
    for (const d of ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SUN']) {
      const subset = trades.filter((t) => getUtcDowName(t.openedAt) === d);
      if (subset.length > 0 || ['MON', 'TUE', 'WED', 'THU', 'FRI'].includes(d)) {
        const b = computeBucketMetrics(subset);
        const wedRolloversHeld = subset.reduce((acc, t) => acc + countWedTripleSwapRollovers(t.openedAt, t.resolvedAt), 0);
        byDayOfWeek[d] = {
          ...b,
          tradesCrossingWedTripleSwap: subset.filter((t) => countWedTripleSwapRollovers(t.openedAt, t.resolvedAt) > 0).length,
          totalWedRolloversHeld: wedRolloversHeld
        };
      }
    }

    const tradesCrossingWed = trades.filter((t) => countWedTripleSwapRollovers(t.openedAt, t.resolvedAt) > 0);
    let totalWedSwapUsd = 0;
    let totalSwapUsd = 0;
    for (const t of trades) {
      totalSwapUsd += Number(t.swapUsd || 0);
      const sw = decomposeSwapUnits(t.openedAt, t.resolvedAt);
      if (sw.totalUnits > 0 && Number(t.swapUsd || 0) > 0) {
        totalWedSwapUsd += Number(t.swapUsd) * (sw.wedUnits / sw.totalUnits);
      }
    }

    return {
      tradingHoursGateNote: 'enforceTradingHours=true allows WIB 06:00-22:59 (UTC 23:00 and 00:00-15:59); UTC 16:00-22:59 new signal emission is blocked, so entries at 16:00 UTC are fills from 15:00 UTC signals and entries at 23:00/00:00 UTC are fills from 23:00 UTC signals.',
      bySession,
      byDayOfWeek,
      wednesdayTripleSwapSummary: {
        tradesCrossingWedRollover: tradesCrossingWed.length,
        shareOfTradesPct: trades.length > 0 ? round2((tradesCrossingWed.length / trades.length) * 100) : 0,
        wednesdaySwapUsd: round2(totalWedSwapUsd),
        totalSwapUsd: round2(totalSwapUsd),
        wednesdayShareOfTotalSwapPct: totalSwapUsd > 0 ? round2((totalWedSwapUsd / totalSwapUsd) * 100) : 0,
        bucketMetricsForTradesCrossingWed: computeBucketMetrics(tradesCrossingWed)
      },
      byUtcHour
    };
  };

  // --------------------------------------------------------------------------
  // DIMENSION 6: EXIT REASON & MFE/MAE PATH ANALYSIS (STRICTLY PRE-CUTOFF)
  // --------------------------------------------------------------------------
  const buildExitAndMfeMaeForensics = (trades, perFoldSummary) => {
    const foldEndByFoldNum = new Map();
    for (const fs of foldSpecs) {
      foldEndByFoldNum.set(fs.fold, fs.oosExclusiveEndIso);
    }

    const outcomesOrder = [
      'SL',
      'TP1_BEP',
      'MID_RATCHET_LOCK',
      'TP2_RATCHET_LOCK',
      'TP3_FULL',
      'PURGED_MARK_TO_MARKET',
      'KILLSWITCH_FLATTEN'
    ];
    const byOutcome = {};
    for (const oc of outcomesOrder) {
      const subset = trades.filter((t) => t.outcome === oc);
      const b = computeBucketMetrics(subset);
      byOutcome[oc] = {
        ...b,
        sharePct: trades.length > 0 ? round2((subset.length / trades.length) * 100) : 0,
        avgBarsHeld: round2(mean(subset.map((t) => Number(t.barsHeld || 0)))),
        avgMaxMfeR: round2(mean(subset.map((t) => Number(t.maxMfeR || 0)))),
        avgMaxMaeR: round2(mean(subset.map((t) => Number(t.maxMaeR || 0))))
      };
    }

    // Sub-breakdown of TP1_BEP: BE-pad only (no partial) vs partial taken at TP1
    const tp1BepTrades = trades.filter((t) => t.outcome === 'TP1_BEP');
    const tp1BepNoPartial = tp1BepTrades.filter((t) => (t.partialClosesCount || 0) === 0);
    const tp1BepWithPartial = tp1BepTrades.filter((t) => (t.partialClosesCount || 0) > 0);
    const tp1BepVia1RBePad = tp1BepTrades.filter((t) => t.bePadded);

    // 1. Full SL MFE Reversal Analysis
    const slTrades = trades.filter((t) => t.outcome === 'SL');
    const slReached025 = slTrades.filter((t) => Number(t.maxMfeR || 0) >= 0.25).length;
    const slReached050 = slTrades.filter((t) => Number(t.maxMfeR || 0) >= 0.50).length;
    const slReached080 = slTrades.filter((t) => Number(t.maxMfeR || 0) >= 0.80).length;
    const slReached100 = slTrades.filter((t) => Number(t.maxMfeR || 0) >= 1.00).length;

    // 2. Post-BEP Continuation Path Analysis (strictly within the same OOS fold < fold.oosExclusiveEndIso!)
    const analyzePostBepPath = (subset, maxLookaheadBars = 72) => {
      let evaluated = 0;
      let hit150BeforeOrigSl = 0;
      let hit200BeforeOrigSl = 0;
      let hit150WithinHorizon = 0;
      let hit200WithinHorizon = 0;
      let hitOrigSlFirst = 0;
      const postMaxMfeList = [];

      for (const t of subset) {
        const data = blindedCandlesBySymbol.get(t.symbol);
        const startIdx = timeToIdxBySym.get(t.symbol)?.get(t.resolvedAt);
        const foldEndIso = foldEndByFoldNum.get(t.fold) || oosHardCeilingIso;
        if (!data || startIdx === undefined || !(t.initialRiskPrice > 0)) continue;
        evaluated++;

        const isBuy = t.direction === 'BUY';
        const target150 = isBuy ? (t.entryPrice + 1.5 * t.initialRiskPrice) : (t.entryPrice - 1.5 * t.initialRiskPrice);
        const target200 = isBuy ? (t.entryPrice + 2.0 * t.initialRiskPrice) : (t.entryPrice - 2.0 * t.initialRiskPrice);
        const origSl = t.initialStopLoss;

        let origSlTouched = false;
        let saw150Clean = false;
        let saw200Clean = false;
        let saw150Any = false;
        let saw200Any = false;
        let maxPostMfeR = Number(t.maxMfeR || 0);

        const endIdx = Math.min(data.candles.length - 1, startIdx + maxLookaheadBars);
        for (let j = startIdx + 1; j <= endIdx; j++) {
          const c = data.candles[j];
          if (c.timeUtcIso >= foldEndIso) break; // Hard clamp to same pre-Holdout OOS fold!

          const favR = isBuy
            ? (c.high - t.entryPrice) / t.initialRiskPrice
            : (t.entryPrice - c.low) / t.initialRiskPrice;
          if (favR > maxPostMfeR) maxPostMfeR = favR;

          const touchedSl = isBuy ? (c.low <= origSl) : (c.high >= origSl);
          const hit15 = isBuy ? (c.high >= target150) : (c.low <= target150);
          const hit20 = isBuy ? (c.high >= target200) : (c.low <= target200);

          if (hit15) saw150Any = true;
          if (hit20) saw200Any = true;

          if (!origSlTouched) {
            if (touchedSl) {
              origSlTouched = true;
            } else {
              if (hit15) saw150Clean = true;
              if (hit20) saw200Clean = true;
            }
          }
        }

        postMaxMfeList.push(maxPostMfeR);
        if (saw150Clean) hit150BeforeOrigSl++;
        if (saw200Clean) hit200BeforeOrigSl++;
        if (saw150Any) hit150WithinHorizon++;
        if (saw200Any) hit200WithinHorizon++;
        if (origSlTouched && !saw150Clean) hitOrigSlFirst++;
      }

      return {
        evaluatedCount: evaluated,
        lookaheadHorizonBars: maxLookaheadBars,
        reached150RBeforeOrigSlCount: hit150BeforeOrigSl,
        reached150RBeforeOrigSlPct: evaluated > 0 ? round2((hit150BeforeOrigSl / evaluated) * 100) : 0,
        reached200RBeforeOrigSlCount: hit200BeforeOrigSl,
        reached200RBeforeOrigSlPct: evaluated > 0 ? round2((hit200BeforeOrigSl / evaluated) * 100) : 0,
        reached150RWithinHorizonPct: evaluated > 0 ? round2((hit150WithinHorizon / evaluated) * 100) : 0,
        reached200RWithinHorizonPct: evaluated > 0 ? round2((hit200WithinHorizon / evaluated) * 100) : 0,
        wouldHaveHitOrigSlBefore150RPct: evaluated > 0 ? round2((hitOrigSlFirst / evaluated) * 100) : 0,
        medianPostMaxMfeR: round2(median(postMaxMfeList))
      };
    };

    // 3. Kill-Switch Cascade vs Normal Stop-Outs
    const ksFlattenTrades = trades.filter((t) => t.outcome === 'KILLSWITCH_FLATTEN');
    const nonKsTrades = trades.filter((t) => t.outcome !== 'KILLSWITCH_FLATTEN');
    const ddAttr = computeDrawdownAttribution(trades);
    const totalOosBars = perFoldSummary.reduce((acc, f) => acc + f.oosBars, 0);
    let haltedFoldsCount = 0;
    let barsTruncatedByKs = 0;
    for (const f of perFoldSummary) {
      if (f.killSwitchTripped && f.killSwitchAt) {
        haltedFoldsCount++;
        const fs = foldSpecs.find((x) => x.fold === f.fold);
        if (fs) {
          const haltIso = `${f.killSwitchAt}:00.000Z`;
          const remaining = oosTimeline.filter((t) => t > haltIso && t < fs.oosExclusiveEndIso).length;
          barsTruncatedByKs += remaining;
        }
      }
    }

    return {
      byOutcome,
      tp1BepSubBreakdown: {
        allTp1Bep: computeBucketMetrics(tp1BepTrades),
        tp1BepNoPartialIndivisibleOrPreTp1: computeBucketMetrics(tp1BepNoPartial),
        tp1BepWithTp1PartialClose: computeBucketMetrics(tp1BepWithPartial),
        tp1BepTriggered1RBePad: computeBucketMetrics(tp1BepVia1RBePad)
      },
      slReversalMfeDiagnostic: {
        totalFullSlTrades: slTrades.length,
        avgMaxMfeROnSl: round2(mean(slTrades.map((t) => Number(t.maxMfeR || 0)))),
        medianMaxMfeROnSl: round2(median(slTrades.map((t) => Number(t.maxMfeR || 0)))),
        reachedAtLeast025RCount: slReached025,
        reachedAtLeast025RPct: slTrades.length > 0 ? round2((slReached025 / slTrades.length) * 100) : 0,
        reachedAtLeast050RCount: slReached050,
        reachedAtLeast050RPct: slTrades.length > 0 ? round2((slReached050 / slTrades.length) * 100) : 0,
        reachedAtLeast080RCount: slReached080,
        reachedAtLeast080RPct: slTrades.length > 0 ? round2((slReached080 / slTrades.length) * 100) : 0,
        reachedAtLeast100RCount: slReached100,
        reachedAtLeast100RPct: slTrades.length > 0 ? round2((slReached100 / slTrades.length) * 100) : 0
      },
      bePadContinuationDiagnostic: {
        allTp1BepStopOuts: analyzePostBepPath(tp1BepTrades, 72),
        bePadded1RStopOutsOnly: analyzePostBepPath(tp1BepVia1RBePad, 72)
      },
      killSwitchCascadeDiagnostic: {
        foldsHaltedByKillSwitch: `${haltedFoldsCount}/${perFoldSummary.length}`,
        oosBarsTruncatedByEarlyHalt: barsTruncatedByKs,
        pctOfOosTimelineTruncatedByHalt: totalOosBars > 0 ? round2((barsTruncatedByKs / totalOosBars) * 100) : 0,
        killSwitchFlattenTrades: computeBucketMetrics(ksFlattenTrades),
        normalSlTrades: computeBucketMetrics(slTrades),
        allNonKillSwitchTrades: computeBucketMetrics(nonKsTrades),
        combinedTroughOutcomeAttributionUsd: ddAttr.troughContribByOutcome,
        perFoldHaltDetails: perFoldSummary.map((f) => ({
          fold: f.fold,
          oosWindow: `${f.oosStart} -> ${f.oosEnd}`,
          trades: f.trades,
          netR: f.netR,
          maxDrawdownPct: f.maxDrawdownPct,
          killSwitchTripped: f.killSwitchTripped,
          killSwitchAt: f.killSwitchAt,
          killSwitchDdPct: f.killSwitchDdPct
        }))
      }
    };
  };

  // --------------------------------------------------------------------------
  // DIMENSION 7: SIGNAL SCORE MONOTONICITY CHECK
  // --------------------------------------------------------------------------
  const buildScoreMonotonicityForensics = (trades) => {
    const scoreBucketsDef = [
      { label: 'SCORE_5', min: 5, max: 5, numericScore: 5 },
      { label: 'SCORE_6', min: 6, max: 6, numericScore: 6 },
      { label: 'SCORE_7', min: 7, max: 7, numericScore: 7 },
      { label: 'SCORE_8', min: 8, max: 8, numericScore: 8 },
      { label: 'SCORE_9_PLUS', min: 9, max: 99, numericScore: 9.5 }
    ];

    const byConfidenceScore = [];
    const xs = [];
    const ys = [];
    for (const def of scoreBucketsDef) {
      const sub = trades.filter((t) => {
        const sc = Number(t.confidenceScore);
        return Number.isFinite(sc) && sc >= def.min && sc <= def.max;
      });
      const b = computeBucketMetrics(sub);
      byConfidenceScore.push({
        bucket: def.label,
        sharePct: trades.length > 0 ? round2((sub.length / trades.length) * 100) : 0,
        ...b
      });
      if (sub.length >= 5) {
        xs.push(def.numericScore);
        ys.push(b.expectancyR);
      }
    }

    // Also evaluate margin above effectiveMinScore (`confidenceScore - effectiveMinScore`)
    const marginBucketsDef = [
      { label: 'MARGIN_0', min: 0, max: 0 },
      { label: 'MARGIN_1', min: 1, max: 1 },
      { label: 'MARGIN_2', min: 2, max: 2 },
      { label: 'MARGIN_3_PLUS', min: 3, max: 99 }
    ];
    const byScoreMarginAboveFloor = marginBucketsDef.map((def) => {
      const sub = trades.filter((t) => {
        const m = Number(t.confidenceScore) - Number(t.effectiveMinScore);
        return Number.isFinite(m) && m >= def.min && m <= def.max;
      });
      return {
        bucket: def.label,
        sharePct: trades.length > 0 ? round2((sub.length / trades.length) * 100) : 0,
        ...computeBucketMetrics(sub)
      };
    });

    const corr = computePearsonCorrelation(xs, ys);
    let monotonicityVerdict = 'INSUFFICIENT_BUCKETS';
    if (corr !== null) {
      if (corr >= 0.5) monotonicityVerdict = 'MONOTONIC_POSITIVE';
      else if (corr <= -0.5) monotonicityVerdict = 'INVERTED_NEGATIVE';
      else monotonicityVerdict = 'FLAT_OR_NOISY';
    }

    return {
      byConfidenceScore,
      byScoreMarginAboveFloor,
      scoreVsExpectancyPearsonR: corr,
      monotonicityVerdict
    };
  };

  // Assemble full strictly blinded forensic report (ZERO forbidden keys, ZERO dates >= cutoff!)
  const dim3_s1 = buildPerPairForensics(tradesS1);
  const dim3_s2 = buildPerPairForensics(tradesS2);
  const dim4_s1 = buildRegimeAndDirectionForensics(tradesS1);
  const dim4_s2 = buildRegimeAndDirectionForensics(tradesS2);
  const dim5_s1 = buildSessionAndDowForensics(tradesS1);
  const dim6_s1 = buildExitAndMfeMaeForensics(tradesS1, baselineStride1.perFold);
  const dim6_s2 = buildExitAndMfeMaeForensics(tradesS2, baselineStride2.perFold);
  const dim7_s1 = buildScoreMonotonicityForensics(tradesS1);
  const dim7_s2 = buildScoreMonotonicityForensics(tradesS2);

  const forensicReport = {
    schemaVersion: '1.1.0',
    strategy: {
      id: loadedManifest.id,
      version: loadedManifest.version,
      strategyKey: `${loadedManifest.id}@${loadedManifest.version}`,
      sha256: strategySha256,
      sourceFile: path.relative(ROOT_DIR, strategyPath).replace(/\\/g, '/')
    },
    blindedScope: {
      oosFolds: folds,
      embargoBars,
      warmupBars,
      oosSpanStartDate: oosSpanStartIso.slice(0, 10),
      oosSpanEndDate: oosSpanEndIso.slice(0, 10),
      oosTotalBars: oosRegionLen,
      trailingReserveExcluded: true,
      elapsedSeconds: round2((Date.now() - t0) / 1000)
    },
    dimension1_dataAndTimeframeIntegrity: {
      datasetTimeframesPresent: Array.from(rawTimeframesPresent),
      m15PresentInDataset: rawTimeframesPresent.has('M15'),
      timeframeMismatches,
      perSymbolIntegrity,
      sampledOosIndicatorAudit: indicatorAudit,
      tierBRejectionCountsStride1: baselineStride1.rejectedByTierB,
      tierBRejectionCountsStride2: baselineStride2.rejectedByTierB
    },
    dimension2_grossVsNetDecomposition: {
      stride1FullResolution: {
        baselineSummary: baselineStride1.summary,
        perFold: baselineStride1.perFold,
        zeroFrictionSummary: zeroFrictionStride1.summary,
        analyticalPerTradeDecomposition: buildAnalyticalDecomp(tradesS1),
        causalFrictionWaterfall: causalWaterfallStride1
      },
      stride2CalibrationReference: {
        baselineSummary: baselineStride2.summary,
        perFold: baselineStride2.perFold,
        zeroFrictionSummary: zeroFrictionStride2.summary,
        analyticalPerTradeDecomposition: buildAnalyticalDecomp(tradesS2),
        causalZeroVsFullDeltaR: round2(baselineStride2.summary.netR - zeroFrictionStride2.summary.netR),
        causalZeroVsFullDeltaUsd: round2(baselineStride2.summary.netPnlUsd - zeroFrictionStride2.summary.netPnlUsd)
      }
    },
    dimension3_perPairAndMinLotSizing: {
      stride1: dim3_s1,
      stride2: dim3_s2
    },
    dimension4_regimeAndDirectionSymmetry: {
      stride1: dim4_s1,
      stride2: dim4_s2
    },
    dimension5_sessionAndDayOfWeek: {
      stride1: dim5_s1,
      stride2: buildSessionAndDowForensics(tradesS2)
    },
    dimension6_exitReasonAndMfeMaePath: {
      stride1: dim6_s1,
      stride2: dim6_s2
    },
    dimension7_signalScoreMonotonicity: {
      stride1: dim7_s1,
      stride2: dim7_s2
    }
  };

  // HARD ANTI-LEAKAGE FIREWALL CHECK BEFORE WRITING TO DISK
  assertNoHoldoutLeakage(forensicReport, { holdoutStartIso });
  console.log('\n[FIREWALL] assertNoHoldoutLeakage PASS (0 forbidden keys, 0 dates >= sealed cutoff)');

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(forensicReport, null, 2), 'utf8');
  console.log(`[SAVED] Blinded forensic report -> ${outPath} (${round2(fs.statSync(outPath).size / 1024)} KB)`);

  // Print concise executive stdout summary
  console.log('\n================ EXECUTIVE FORENSIC SUMMARY (STRIDE=1 vs STRIDE=2) ================');
  console.log('Stride=1 Full Friction :', JSON.stringify(baselineStride1.summary));
  console.log('Stride=1 Zero Friction :', JSON.stringify(zeroFrictionStride1.summary));
  console.log('Stride=2 Full Friction :', JSON.stringify(baselineStride2.summary));
  console.log('Stride=2 Zero Friction :', JSON.stringify(zeroFrictionStride2.summary));
  console.log('Stride=1 Analytical    :', JSON.stringify(forensicReport.dimension2_grossVsNetDecomposition.stride1FullResolution.analyticalPerTradeDecomposition));
  console.log('Stride=1 Min-Lot DD    :', JSON.stringify(dim3_s1.portfolioMinLotSummary.drawdownAttribution));
  console.log('Stride=1 Score Mono    :', JSON.stringify({ corr: dim7_s1.scoreVsExpectancyPearsonR, verdict: dim7_s1.monotonicityVerdict }));
  console.log(`Done in ${round2((Date.now() - t0) / 1000)}s.`);
}

main().catch((err) => {
  console.error('[FORENSICS_FATAL]', err);
  process.exit(1);
});
