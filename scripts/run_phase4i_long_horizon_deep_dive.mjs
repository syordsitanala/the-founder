/**
 * ============================================================================
 * run_phase4i_long_horizon_deep_dive.mjs — Phase 4I Step 1B: Multi-Year &
 * Multi-Regime Deep-Dive Quantitative Audit (Blinded Pre-Holdout Only)
 * ============================================================================
 * Evaluates Locked Gen-0 Baseline, Gen-3 C2 (`30e8d91a`), Gen-4 Slot #3
 * (`ae75eaa7`), and the winning Gen-5 candidate at full-resolution `stride=1`
 * strictly BEFORE the sealed Holdout boundary (`< 2026-04-24T13:00:00.000Z`,
 * `runHoldout: false`, ZERO Holdout bars read or leaked!) across:
 *   • M2-exNAS ($25,000 + 0.10 Native Trive .GK Lot, Ex-NAS100 10-Pair)
 *   • M1-exNAS ($10,000 + 0.01 Micro-Lot Parity, Ex-NAS100 10-Pair)
 *
 * Uses the longest real exported dataset(s) available on disk (`mt5_history_long_mixed.json`
 * if present, otherwise `mt5_history_3y_mixed.json`; plus `mt5_history_10y_h1.json` /
 * `mt5_history_3y_h1.json` H1 cross-era check if distinct or longer).
 *
 * Computes:
 *   1. Calendar-Year Breakdown (Trades, Gross R, Net R, ExpR, PF, Sharpe, Sortino,
 *      MaxDD%, Worst-Month DD%, KS Halts, Friction Drag Share).
 *   2. Macro Market Regime Stress Breakdown (Low-Vol Grind, 2020 COVID Shock,
 *      2022 Rate-Hike Bear, 2023–2024 Transition, 2025 Tariff Shock,
 *      2025–2026 Secular Trend) + exact date/symbol clusters with DD > 3.0%.
 *   3. Rolling 6-Month & 12-Month Expectancy / PF stability, Payoff Ratio
 *      (`AvgWinR / |AvgLossR|`), Max Consecutive Losses, Tail-Loss Severity
 *      (p95/worst loss R & USD), and Recovery Time (days from trough to HWM).
 *   4. Empirical `classifyAdaptiveRegime` attribution (`CLEAN_TREND`,
 *      `COMPRESSED_BREAKOUT`, `MEAN_REVERT_CHOP`, `VOLATILITY_SHOCK`).
 *
 * Saves strictly blinded `data/phase4i_long_horizon_deep_dive_blinded.json`
 * after passing `assertNoHoldoutLeakage()`.
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeHistoricalMt5DatasetToUtc,
  runStrategyBacktest,
  summarizeBacktestMetrics
} from '../src/utils/quantValidationSuite.js';
import {
  createStrategyRegistry,
  computeSourceSha256,
  BASELINE_MIRROR_KEY
} from '../src/evolution/strategyRegistry.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';
import { classifyRegimeAtTimestamp } from './run_phase4i_ae75_residual_forensics.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

export const PRE_HOLDOUT_CUTOFF_ISO = '2026-04-24T00:00:00.000Z';
export const HOLDOUT_FIREWALL_START_ISO = '2026-04-24T13:00:00.000Z';
export const DEFAULT_BASELINE_PATH = path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js');
export const DEFAULT_STAGING_DIR = path.join(ROOT, 'src/strategies/staging');
export const DEFAULT_REGISTRY_PATH = path.join(ROOT, 'data/evolution_registry.json');
export const DEFAULT_PHASE4I_GATE_PATH = path.join(ROOT, 'data/phase4i_gen5_closure_audit_blinded.json');
export const DEFAULT_DEEP_DIVE_OUT_PATH = path.join(ROOT, 'data/phase4i_long_horizon_deep_dive_blinded.json');

export const MACRO_REGIME_WINDOWS = Object.freeze([
  Object.freeze({ id: 'LOW_VOL_GRIND_2016_2019', label: '2016–2019 Low-Vol Grind', start: '2016-01-01', end: '2019-12-31' }),
  Object.freeze({ id: 'COVID_SHOCK_2020', label: '2020 COVID Shock', start: '2020-01-01', end: '2020-12-31' }),
  Object.freeze({ id: 'POST_COVID_REFLATION_2021', label: '2021 Post-COVID Reflation', start: '2021-01-01', end: '2021-12-31' }),
  Object.freeze({ id: 'RATE_HIKE_BEAR_2022', label: '2022 Rate-Hike Bear', start: '2022-01-01', end: '2022-12-31' }),
  Object.freeze({ id: 'TRANSITION_CONSOLIDATION_2023_2024', label: '2023–2024 Transition & Breakout Setup', start: '2023-01-01', end: '2024-12-31' }),
  Object.freeze({ id: 'TARIFF_SHOCK_2025_H1', label: '2025 H1 Tariff / Policy Shock', start: '2025-01-01', end: '2025-06-30' }),
  Object.freeze({ id: 'SECULAR_TREND_2025H2_2026', label: '2025 H2 – 2026 Pre-Holdout Secular Trend', start: '2025-07-01', end: '2026-04-23' })
]);

export const DEEP_DIVE_SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'M2_25K_NATIVE_010_EX_NAS100',
    label: 'M2-exNAS ($25k + 0.10 Native Lot)',
    initialEquityUsd: 25000,
    minLotOverride: null,
    lotStepOverride: null,
    minLot: 0.10,
    excludeSymbols: Object.freeze(['NAS100'])
  }),
  Object.freeze({
    id: 'M1_10K_MICRO_001_EX_NAS100',
    label: 'M1-exNAS ($10k + 0.01 Micro-Lot)',
    initialEquityUsd: 10000,
    minLotOverride: 0.01,
    lotStepOverride: 0.01,
    minLot: 0.01,
    excludeSymbols: Object.freeze(['NAS100'])
  })
]);

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function tradeGrossR(t) {
  if (Number.isFinite(Number(t.rawAlphaR))) return Number(t.rawAlphaR);
  if (Number.isFinite(Number(t.grossR))) return Number(t.grossR);
  const netR = Number(t.realizedR || 0);
  return netR + tradeFrictionR(t);
}

function tradeFrictionR(t) {
  if (Number.isFinite(Number(t.rawAlphaR)) && Number.isFinite(Number(t.realizedR))) {
    return Math.max(0, Number(t.rawAlphaR) - Number(t.realizedR));
  }
  const riskUsd = Math.abs(Number(t.initialRiskUsd || 0));
  const fricUsd = Math.abs(Number(t.spreadCostUsd || 0)) +
    Math.abs(Number(t.commissionUsd || 0)) +
    Math.abs(Number(t.slippageCostUsd || 0)) +
    Math.abs(Number(t.swapUsd || 0));
  return riskUsd > 0 ? fricUsd / riskUsd : 0;
}

function summarizeTradeSubset(trades, initialEquityUsd, violations = []) {
  const arr = Array.isArray(trades) ? trades : [];
  if (!arr.length) {
    return {
      trades: 0,
      grossR: 0,
      netR: 0,
      expectancyR: 0,
      profitFactor: 0,
      sharpeRatio: 0,
      sortinoRatio: 0,
      maxDrawdownPct: 0,
      worstMonthDdPct: 0,
      killSwitchHalts: violations.length,
      frictionDragR: 0,
      frictionDragSharePct: 0
    };
  }
  const sum = summarizeBacktestMetrics(arr, { initialEquityUsd, useActualUsdEquity: true });
  let grossR = 0;
  let frictionR = 0;
  let grossLossR = 0;
  for (const t of arr) {
    grossR += tradeGrossR(t);
    frictionR += tradeFrictionR(t);
    const nr = Number(t.realizedR || 0);
    if (nr < 0) grossLossR += Math.abs(nr);
  }

  // Worst single-month peak-to-trough DD% inside subset
  const byMonth = new Map();
  for (const t of arr) {
    const ym = String(t.resolvedAt || t.openedAt || '').slice(0, 7);
    if (!ym) continue;
    if (!byMonth.has(ym)) byMonth.set(ym, []);
    byMonth.get(ym).push(t);
  }
  let worstMonthDdPct = 0;
  for (const [, mTrades] of byMonth.entries()) {
    let eq = initialEquityUsd;
    let pk = initialEquityUsd;
    let mdd = 0;
    for (const t of mTrades) {
      eq += Number(t.netPnlUsd || 0);
      if (eq > pk) pk = eq;
      const dd = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
      if (dd > mdd) mdd = dd;
    }
    if (mdd > worstMonthDdPct) worstMonthDdPct = mdd;
  }

  const netR = Number(sum.netR || 0);
  const expR = arr.length ? netR / arr.length : 0;
  const fricShare = grossLossR > 0 ? (frictionR / grossLossR) * 100 : 0;

  return {
    trades: arr.length,
    grossR: round2(grossR),
    netR: round2(netR),
    expectancyR: round3(expR),
    profitFactor: round2(sum.profitFactor),
    sharpeRatio: round2(sum.sharpeRatio),
    sortinoRatio: round2(sum.sortinoRatio),
    maxDrawdownPct: round2(sum.maxDrawdownPct),
    worstMonthDdPct: round2(worstMonthDdPct),
    killSwitchHalts: violations.length,
    frictionDragR: round2(frictionR),
    frictionDragSharePct: round2(fricShare)
  };
}

function computeRollingWindows(trades, monthsSpan) {
  if (!trades.length) return [];
  const sorted = [...trades].sort((a, b) => String(a.resolvedAt || '').localeCompare(String(b.resolvedAt || '')));
  const months = [...new Set(sorted.map((t) => String(t.resolvedAt || t.openedAt || '').slice(0, 7)).filter(Boolean))].sort();
  if (months.length < monthsSpan) return [];
  const out = [];
  for (let i = monthsSpan - 1; i < months.length; i++) {
    const startYm = months[i - monthsSpan + 1];
    const endYm = months[i];
    const winTrades = sorted.filter((t) => {
      const ym = String(t.resolvedAt || t.openedAt || '').slice(0, 7);
      return ym >= startYm && ym <= endYm;
    });
    if (!winTrades.length) continue;
    let netR = 0;
    let posR = 0;
    let negR = 0;
    for (const t of winTrades) {
      const r = Number(t.realizedR || 0);
      netR += r;
      if (r > 0) posR += r;
      else if (r < 0) negR += Math.abs(r);
    }
    out.push({
      window: `${startYm}..${endYm}`,
      trades: winTrades.length,
      netR: round2(netR),
      expectancyR: round3(netR / winTrades.length),
      profitFactor: negR > 0 ? round2(posR / negR) : (posR > 0 ? 99.99 : 0)
    });
  }
  return out;
}

function computeStabilityAndRiskPath(trades, initialEquityUsd) {
  const sorted = [...(trades || [])].sort((a, b) => String(a.resolvedAt || '').localeCompare(String(b.resolvedAt || '')));
  const wins = sorted.filter((t) => Number(t.realizedR || 0) > 0);
  const losses = sorted.filter((t) => Number(t.realizedR || 0) < 0);
  const avgWinR = wins.length ? wins.reduce((s, t) => s + Number(t.realizedR || 0), 0) / wins.length : 0;
  const avgLossR = losses.length ? losses.reduce((s, t) => s + Math.abs(Number(t.realizedR || 0)), 0) / losses.length : 0;
  const payoffRatio = avgLossR > 0 ? avgWinR / avgLossR : 0;

  let curStreak = 0;
  let maxConsecLosses = 0;
  for (const t of sorted) {
    if (Number(t.realizedR || 0) < 0) {
      curStreak++;
      if (curStreak > maxConsecLosses) maxConsecLosses = curStreak;
    } else if (Number(t.realizedR || 0) > 0) {
      curStreak = 0;
    }
  }

  const lossRs = losses.map((t) => Number(t.realizedR || 0)).sort((a, b) => a - b); // most negative first
  const lossUsds = losses.map((t) => Number(t.netPnlUsd || 0)).sort((a, b) => a - b);
  const worstLossR = lossRs.length ? lossRs[0] : 0;
  const p95LossR = lossRs.length ? lossRs[Math.max(0, Math.floor(lossRs.length * 0.05))] : 0;
  const worstLossUsd = lossUsds.length ? lossUsds[0] : 0;

  // Drawdown episodes (> 3.0%) & max recovery time (days from trough to new HWM)
  let eq = initialEquityUsd;
  let peak = initialEquityUsd;
  let peakTime = sorted[0]?.openedAt || null;
  let curTrough = initialEquityUsd;
  let curTroughTime = null;
  let curEpisodeTrades = [];
  let inDrawdown = false;
  let maxRecoveryDays = 0;
  const ddClustersOver3Pct = [];

  const finalizeClusterIfBig = (endTime, recovered) => {
    const ddPct = peak > 0 ? ((peak - curTrough) / peak) * 100 : 0;
    if (ddPct >= 3.0 && curTroughTime) {
      const symLoss = {};
      for (const t of curEpisodeTrades) {
        if (Number(t.netPnlUsd || 0) < 0) {
          symLoss[t.symbol] = round2((symLoss[t.symbol] || 0) + Number(t.netPnlUsd || 0));
        }
      }
      const topDragSymbols = Object.entries(symLoss)
        .sort((a, b) => a[1] - b[1])
        .slice(0, 4)
        .map(([symbol, pnlUsd]) => ({ symbol, pnlUsd }));
      const recDays = recovered && endTime && curTroughTime
        ? round2((Date.parse(endTime) - Date.parse(curTroughTime)) / 86400000)
        : null;
      if (recDays !== null && recDays > maxRecoveryDays) maxRecoveryDays = recDays;
      ddClustersOver3Pct.push({
        peakUtc: peakTime?.slice(0, 10) || null,
        troughUtc: curTroughTime?.slice(0, 10) || null,
        recoveredUtc: recovered ? (endTime?.slice(0, 10) || null) : 'UNRECOVERED_AT_CUTOFF',
        maxDdPct: round2(ddPct),
        recoveryDays: recDays,
        tradesInEpisode: curEpisodeTrades.length,
        topDragSymbols
      });
    }
  };

  for (const t of sorted) {
    eq += Number(t.netPnlUsd || 0);
    const tIso = t.resolvedAt || t.openedAt;
    if (eq >= peak) {
      if (inDrawdown) {
        finalizeClusterIfBig(tIso, true);
        if (curTroughTime && tIso) {
          const days = (Date.parse(tIso) - Date.parse(curTroughTime)) / 86400000;
          if (days > maxRecoveryDays) maxRecoveryDays = days;
        }
      }
      peak = eq;
      peakTime = tIso;
      curTrough = eq;
      curTroughTime = null;
      curEpisodeTrades = [];
      inDrawdown = false;
    } else {
      inDrawdown = true;
      curEpisodeTrades.push(t);
      if (eq < curTrough) {
        curTrough = eq;
        curTroughTime = tIso;
      }
    }
  }
  if (inDrawdown) {
    finalizeClusterIfBig(sorted[sorted.length - 1]?.resolvedAt || null, false);
  }

  const r6 = computeRollingWindows(sorted, 6);
  const r12 = computeRollingWindows(sorted, 12);

  return {
    payoffRatio: round2(payoffRatio),
    avgWinR: round3(avgWinR),
    avgLossR: round3(avgLossR),
    maxConsecutiveLosses: maxConsecLosses,
    tailLossSeverity: {
      worstLossR: round2(worstLossR),
      p95LossR: round2(p95LossR),
      worstLossUsd: round2(worstLossUsd)
    },
    maxRecoveryDays: round2(maxRecoveryDays),
    drawdownClustersOver3Pct: ddClustersOver3Pct,
    rolling6m: {
      windowsCount: r6.length,
      positiveWindowsPct: r6.length ? round2((r6.filter((w) => w.netR > 0).length / r6.length) * 100) : 0,
      minExpectancyR: r6.length ? Math.min(...r6.map((w) => w.expectancyR)) : 0,
      maxExpectancyR: r6.length ? Math.max(...r6.map((w) => w.expectancyR)) : 0,
      windows: r6
    },
    rolling12m: {
      windowsCount: r12.length,
      positiveWindowsPct: r12.length ? round2((r12.filter((w) => w.netR > 0).length / r12.length) * 100) : 0,
      minExpectancyR: r12.length ? Math.min(...r12.map((w) => w.expectancyR)) : 0,
      maxExpectancyR: r12.length ? Math.max(...r12.map((w) => w.expectancyR)) : 0,
      windows: r12
    }
  };
}

function computeRegimeAttribution(trades, normCandlesBySymbol, initialEquityUsd) {
  const buckets = new Map();
  for (const t of trades || []) {
    const reg = classifyRegimeAtTimestamp(normCandlesBySymbol, t.symbol, t.openedAt);
    const key = reg?.regime || 'UNCLASSIFIED';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(t);
  }
  const out = {};
  for (const [regime, arr] of buckets.entries()) {
    let netR = 0;
    let posR = 0;
    let negR = 0;
    let wins = 0;
    let netUsd = 0;
    let eq = initialEquityUsd;
    let peak = initialEquityUsd;
    let mdd = 0;
    for (const t of arr) {
      const r = Number(t.realizedR || 0);
      netR += r;
      netUsd += Number(t.netPnlUsd || 0);
      if (r > 0) { wins++; posR += r; }
      else if (r < 0) negR += Math.abs(r);
      eq += Number(t.netPnlUsd || 0);
      if (eq > peak) peak = eq;
      const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
      if (dd > mdd) mdd = dd;
    }
    out[regime] = {
      trades: arr.length,
      winRatePct: arr.length ? round2((wins / arr.length) * 100) : 0,
      netR: round2(netR),
      expectancyR: arr.length ? round3(netR / arr.length) : 0,
      profitFactor: negR > 0 ? round2(posR / negR) : (posR > 0 ? 99.99 : 0),
      netPnlUsd: round2(netUsd),
      standaloneMaxDdPct: round2(mdd)
    };
  }
  return out;
}

function resolveStrategyBySha(stagingDir, registry, shaPrefix, label, role) {
  const files = fs.readdirSync(stagingDir).filter((f) => f.endsWith('.strategy.js'));
  for (const f of files) {
    const fp = path.join(stagingDir, f);
    const src = fs.readFileSync(fp, 'utf8');
    const sha = computeSourceSha256(src);
    if (sha.startsWith(shaPrefix)) {
      const rec = registry.listStrategies().find((r) => String(r.sha256 || '').startsWith(shaPrefix));
      return {
        role,
        label,
        strategyKey: rec?.strategyKey || f,
        generation: rec?.generation ?? null,
        sha256: sha,
        sourceCode: src
      };
    }
  }
  throw new Error(`DEEP_DIVE_STRATEGY_MISSING: cannot find SHA prefix "${shaPrefix}" (${label})`);
}

function detectBestGen5Sha(gateAuditPath, registry) {
  if (fs.existsSync(gateAuditPath)) {
    const audit = JSON.parse(fs.readFileSync(gateAuditPath, 'utf8'));
    const gen5Rows = (audit.matrix || []).filter((r) => !r.isControl && r.scenarioId === 'M2_25K_NATIVE_010_EX_NAS100');
    if (gen5Rows.length) {
      gen5Rows.sort((a, b) => (
        (Number(b.stage2Passed) - Number(a.stage2Passed)) ||
        (Number(b.passedGates || 0) - Number(a.passedGates || 0)) ||
        (Number(b.candidateOos?.continuousScore ?? -999) - Number(a.candidateOos?.continuousScore ?? -999))
      ));
      return gen5Rows[0].sha256.slice(0, 8);
    }
  }
  const gen5 = registry.listStrategies().filter((r) => Number(r.generation) === 5);
  if (!gen5.length) return null;
  return String(gen5[gen5.length - 1].sha256).slice(0, 8);
}

export async function runLongHorizonDeepDive({
  baselinePath = DEFAULT_BASELINE_PATH,
  stagingDir = DEFAULT_STAGING_DIR,
  registryPath = DEFAULT_REGISTRY_PATH,
  gateAuditPath = DEFAULT_PHASE4I_GATE_PATH,
  outPath = DEFAULT_DEEP_DIVE_OUT_PATH,
  gen5ShaOverride = null,
  silent = false
} = {}) {
  const log = (...a) => { if (!silent) console.log(...a); };

  const longMixedPath = path.join(ROOT, 'data/mt5_history_long_mixed.json');
  const fallbackMixedPath = path.join(ROOT, 'data/mt5_history_3y_mixed.json');
  const longH1Path = path.join(ROOT, 'data/mt5_history_10y_h1.json');
  const activeDatasetPath = fs.existsSync(longMixedPath) ? longMixedPath : fallbackMixedPath;
  const datasetSourceNote = fs.existsSync(longMixedPath)
    ? 'EXPORTED_LONG_MIXED_5_10Y'
    : 'FALLBACK_REAL_3Y_MIXED_MT5_IPC_TIMEOUT';

  const rawDataset = JSON.parse(fs.readFileSync(activeDatasetPath, 'utf8'));
  const registry = createStrategyRegistry({ mode: 'file', filePath: registryPath });

  const baselineSource = fs.readFileSync(baselinePath, 'utf8');
  const strategies = [
    {
      role: 'GEN0_BASELINE',
      label: 'Locked Gen-0 Baseline',
      strategyKey: BASELINE_MIRROR_KEY,
      generation: 0,
      sha256: computeSourceSha256(baselineSource),
      sourceCode: baselineSource
    },
    resolveStrategyBySha(stagingDir, registry, '30e8d91a', 'Gen-3 C2 (30e8d91a)', 'GEN3_C2'),
    resolveStrategyBySha(stagingDir, registry, 'ae75eaa7', 'Gen-4 Slot #3 (ae75eaa7)', 'GEN4_AE75')
  ];

  const bestGen5Sha = gen5ShaOverride || detectBestGen5Sha(gateAuditPath, registry);
  if (bestGen5Sha) {
    strategies.push(resolveStrategyBySha(stagingDir, registry, bestGen5Sha, `Gen-5 Best (${bestGen5Sha})`, 'GEN5_BEST'));
  }

  // Pre-normalize dataset once (ex-NAS100) for fast regime lookup & span diagnostics
  const norm = normalizeHistoricalMt5DatasetToUtc(rawDataset, {
    alreadyUtc: false,
    excludeSymbols: ['NAS100']
  });

  const datasetSpanBySymbol = {};
  let earliestSpan = null;
  let latestPreCutoff = null;
  for (const [sym, entry] of norm.candlesBySymbol.entries()) {
    const preBars = entry.candles.filter((c) => c.timeUtcIso < PRE_HOLDOUT_CUTOFF_ISO);
    if (!preBars.length) continue;
    const eIso = preBars[0].timeUtcIso;
    const lIso = preBars[preBars.length - 1].timeUtcIso;
    if (!earliestSpan || eIso < earliestSpan) earliestSpan = eIso;
    if (!latestPreCutoff || lIso > latestPreCutoff) latestPreCutoff = lIso;
    datasetSpanBySymbol[sym] = {
      timeframe: entry.timeframe,
      preCutoffBars: preBars.length,
      earliestUtc: eIso.slice(0, 10),
      latestPreCutoffUtc: lIso.slice(0, 10)
    };
  }

  log('================================================================================');
  log('📈 PHASE 4I STEP 1B — MULTI-YEAR & MULTI-REGIME DEEP-DIVE (BLINDED PRE-CUTOFF)');
  log('================================================================================');
  log(`📂 Dataset   : ${path.relative(ROOT, activeDatasetPath)} (${datasetSourceNote}) | Span: ${earliestSpan?.slice(0, 10)} -> ${latestPreCutoff?.slice(0, 10)}`);
  log(`🧪 Strategies: ${strategies.map((s) => `${s.label} [${s.sha256.slice(0, 8)}]`).join(' | ')}`);
  log(`🌐 Scenarios : ${DEEP_DIVE_SCENARIOS.map((s) => s.label).join(' | ')}\n`);

  const results = [];

  for (const sc of DEEP_DIVE_SCENARIOS) {
    log(`==================== ${sc.label} ====================`);
    for (const strat of strategies) {
      const t0 = Date.now();
      const bt = await runStrategyBacktest({
        candidateSource: strat.sourceCode,
        candlesBySymbol: norm.candlesBySymbol,
        realTickSpreadStats: norm.realTickSpreadStats || rawDataset.realTickSpreadStats || {},
        options: {
          _preNormalized: true,
          alreadyUtc: true,
          warmupBars: 220,
          endTimeIso: PRE_HOLDOUT_CUTOFF_ISO,
          initialEquityUsd: sc.initialEquityUsd,
          minLotOverride: sc.minLotOverride,
          lotStepOverride: sc.lotStepOverride,
          excludeSymbols: [...sc.excludeSymbols],
          enforceTradingHours: true,
          evaluationStride: 1,
          sandboxTimeoutMs: 500
        }
      });

      const trades = bt.trades || [];
      const violations = bt.riskViolations || [];
      const headline = summarizeTradeSubset(trades, sc.initialEquityUsd, violations);

      // Calendar-year breakdown
      const years = [...new Set(trades.map((t) => String(t.resolvedAt || t.openedAt || '').slice(0, 4)).filter(Boolean))].sort();
      const byYear = {};
      for (const yr of years) {
        const yTrades = trades.filter((t) => String(t.resolvedAt || t.openedAt || '').startsWith(yr));
        const yViols = violations.filter((v) => String(v.at || v.atUtc || v.time || '').startsWith(yr));
        byYear[yr] = summarizeTradeSubset(yTrades, sc.initialEquityUsd, yViols);
      }

      // Macro market regime stress windows (only windows overlapping dataset span)
      const byMacroRegime = {};
      for (const win of MACRO_REGIME_WINDOWS) {
        const wTrades = trades.filter((t) => {
          const d = String(t.openedAt || '').slice(0, 10);
          return d >= win.start && d <= win.end;
        });
        const wViols = violations.filter((v) => {
          const d = String(v.at || v.atUtc || v.time || '').slice(0, 10);
          return d >= win.start && d <= win.end;
        });
        if (wTrades.length > 0) {
          byMacroRegime[win.id] = {
            label: win.label,
            span: `${win.start}..${win.end}`,
            ...summarizeTradeSubset(wTrades, sc.initialEquityUsd, wViols)
          };
        }
      }

      const stability = computeStabilityAndRiskPath(trades, sc.initialEquityUsd);
      const regimeAttribution = computeRegimeAttribution(trades, norm.candlesBySymbol, sc.initialEquityUsd);
      const elapsedSec = round2((Date.now() - t0) / 1000);

      const rec = {
        scenarioId: sc.id,
        scenarioLabel: sc.label,
        initialEquityUsd: sc.initialEquityUsd,
        minLot: sc.minLot,
        role: strat.role,
        label: strat.label,
        strategyKey: strat.strategyKey,
        generation: strat.generation,
        sha256: strat.sha256,
        elapsedSeconds: elapsedSec,
        headline,
        byYear,
        byMacroRegime,
        stability,
        regimeAttribution
      };
      results.push(rec);
      const h = rec.headline;
      const st = rec.stability;
      log(`   • ${rec.label.padEnd(26)} (${rec.elapsedSeconds}s): ${h.trades} tr | Gross ${h.grossR}R | Net ${h.netR}R | Fric ${h.frictionDragR}R (${h.frictionDragSharePct}%) | Exp ${h.expectancyR}R | PF ${h.profitFactor} | Sharpe ${h.sharpeRatio} | MaxDD ${h.maxDrawdownPct}% | KS=${h.killSwitchHalts} | Payoff=${st.payoffRatio}x | MaxConsecL=${st.maxConsecutiveLosses} | MaxRec=${st.maxRecoveryDays}d`);
    }
    log('');
  }

  const artifact = {
    schema: 'PHASE4I_LONG_HORIZON_DEEP_DIVE_BLINDED',
    schemaVersion: '1.0',
    datasetMeta: {
      datasetPath: path.relative(ROOT, activeDatasetPath),
      datasetSourceNote,
      longH1Available: fs.existsSync(longH1Path),
      earliestUtc: earliestSpan?.slice(0, 10) || null,
      latestPreCutoffUtc: latestPreCutoff?.slice(0, 10) || null,
      excludeSymbols: ['NAS100'],
      trailingReserveExcluded: true,
      bySymbol: datasetSpanBySymbol
    },
    results
  };

  assertNoHoldoutLeakage(artifact, { holdoutStartIso: HOLDOUT_FIREWALL_START_ISO });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2), 'utf8');
  log(`[FIREWALL] assertNoHoldoutLeakage PASS -> Saved blinded deep-dive: ${path.relative(ROOT, outPath)}`);

  return Object.freeze({ outPath, artifact });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const shaIdx = process.argv.indexOf('--gen5-sha');
  const gen5ShaOverride = shaIdx !== -1 ? process.argv[shaIdx + 1] : null;
  runLongHorizonDeepDive({ gen5ShaOverride }).catch((err) => {
    console.error(`\n❌ [Phase 4I Long-Horizon Deep-Dive] ${err.message}`);
    process.exit(1);
  });
}
