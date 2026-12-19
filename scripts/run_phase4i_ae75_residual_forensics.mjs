/**
 * ============================================================================
 * run_phase4i_ae75_residual_forensics.mjs — Blinded Forensic Dissection of
 * Gen-4 Slot #3 (`ae75eaa7`) on M2-exNAS (`$25k`, Native `0.10` Lot, Ex-NAS100)
 * ============================================================================
 * Pinpoints the exact two residual gaps that kept `ae75eaa7` at 5/7 Stage-2
 * gates in Phase 4H (strictly Pre-Holdout `< 2026-04-24T13:00:00.000Z`, 0
 * Holdout budget spent, `assertNoHoldoutLeakage` enforced):
 *   1. Exact `FULL_IS` violation (timestamp, symbol, code, equity/DD, and
 *      stateless `classifyAdaptiveRegime` + `slPctOfPrice` + `volPercentile`).
 *   2. Exact Fold 4 (`2025-11-14 -> 2026-04-15`) `5.34%` peak-to-trough DD
 *      losing trade sequence with per-entry regime & relative stop metrics.
 *   3. Empirical `classifyAdaptiveRegime` attribution across all 4 OOS folds.
 * ============================================================================
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeHistoricalMt5DatasetToUtc,
  runPurgedWalkForwardValidation,
  runStrategyBacktest
} from '../src/utils/quantValidationSuite.js';
import { classifyAdaptiveRegime } from '../src/indicators/indicatorLibrary.js';
import { computeSourceSha256 } from '../src/evolution/strategyRegistry.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const AE75_PATH = path.join(
  ROOT,
  'src/strategies/staging/strat_regime_adaptive_2026_session_regime_combo_20bi_c2_v1.4.0.strategy.js'
);
const DATASET_PATH = path.join(ROOT, 'data/mt5_history_3y_mixed.json');
const OUT_PATH = path.join(ROOT, 'data/ae75_m2_exnas_residual_forensics_blinded.json');

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function round4(n) {
  return Math.round(Number(n || 0) * 10000) / 10000;
}

/**
 * Binary-searches the closed candles of `sym` strictly `<= targetIso` (zero lookahead)
 * and evaluates `classifyAdaptiveRegime` at that exact causal bar.
 */
export function classifyRegimeAtTimestamp(normCandlesBySymbol, sym, targetIso) {
  const entry = normCandlesBySymbol.get(sym);
  if (!entry || !Array.isArray(entry.candles) || entry.candles.length < 30) {
    return null;
  }
  const candles = entry.candles;
  let lo = 0;
  let hi = candles.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].timeUtcIso <= targetIso) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 30) return null;
  const start = Math.max(0, idx - 219);
  const window = candles.slice(start, idx + 1);
  return classifyAdaptiveRegime(window);
}

function summarizeRegimeBuckets(enrichedTrades) {
  const map = new Map();
  for (const t of enrichedTrades) {
    const key = t.regime || 'UNCLASSIFIED';
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(t);
  }
  const out = {};
  for (const [regime, arr] of map.entries()) {
    let netR = 0;
    let posR = 0;
    let negR = 0;
    let wins = 0;
    let netUsd = 0;
    let eq = 25000;
    let peak = 25000;
    let standaloneDdPct = 0;
    for (const t of arr) {
      const r = Number(t.realizedR || 0);
      netR += r;
      netUsd += Number(t.netPnlUsd || 0);
      if (r > 0) { wins++; posR += r; }
      else if (r < 0) negR += Math.abs(r);
      eq += Number(t.netPnlUsd || 0);
      if (eq > peak) peak = eq;
      const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
      if (dd > standaloneDdPct) standaloneDdPct = dd;
    }
    out[regime] = {
      trades: arr.length,
      winRatePct: arr.length ? round2((wins / arr.length) * 100) : 0,
      netR: round2(netR),
      expectancyR: arr.length ? round3(netR / arr.length) : 0,
      profitFactor: negR > 0 ? round2(posR / negR) : (posR > 0 ? 99.99 : 0),
      netPnlUsd: round2(netUsd),
      standaloneMaxDdPct: round2(standaloneDdPct)
    };
  }
  return out;
}

async function main() {
  const src = fs.readFileSync(AE75_PATH, 'utf8');
  const sha = computeSourceSha256(src);
  if (!sha.startsWith('ae75eaa7')) {
    throw new Error(`EXPECTED_AE75_SHA: got ${sha}`);
  }

  const rawDataset = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8'));
  const norm = normalizeHistoricalMt5DatasetToUtc(rawDataset, {
    alreadyUtc: false,
    excludeSymbols: ['NAS100']
  });

  console.log('================================================================================');
  console.log('🔬 PHASE 4I STEP 3A — BLINDED RESIDUAL FORENSICS ON ae75eaa7 (M2-exNAS, s=1)');
  console.log('================================================================================');

  const workerConcurrency = Math.min(6, Math.max(2, os.cpus().length - 1));
  const wfaReport = await runPurgedWalkForwardValidation({
    candidateSource: src,
    candlesBySymbol: rawDataset,
    realTickSpreadStats: rawDataset.realTickSpreadStats || {},
    options: {
      folds: 4,
      embargoBars: 160,
      holdoutRatio: 0.20,
      warmupBars: 220,
      alreadyUtc: false,
      enforceTradingHours: true,
      evaluationStride: 1,
      initialEquityUsd: 25000,
      excludeSymbols: ['NAS100'],
      workerConcurrency,
      sandboxTimeoutMs: 500,
      runHoldout: false,
      runStress2x: false,
      runPerturbation: false
    }
  });

  const holdoutStartIso = wfaReport.config.holdoutStartIso;
  const fullIsEndIso = wfaReport.folds[wfaReport.folds.length - 1].isWindow.end;
  const fold1IsStartIso = wfaReport.folds[0].isWindow.start;

  // Re-run FULL_IS slice directly so we get every trade + exact violation timestamp/context
  const fullIsDetail = await runStrategyBacktest({
    candidateSource: src,
    candlesBySymbol: norm.candlesBySymbol,
    realTickSpreadStats: norm.realTickSpreadStats,
    options: {
      alreadyUtc: true,
      _preNormalized: true,
      warmupBars: 220,
      enforceTradingHours: true,
      evaluationStride: 1,
      initialEquityUsd: 25000,
      startTimeIso: fold1IsStartIso,
      endTimeIso: fullIsEndIso,
      sandboxTimeoutMs: 500
    }
  });

  // 1. Dissect every FULL_IS violation with exact regime, slPctOfPrice, & preceding trades
  const fullIsViolations = (fullIsDetail.riskViolations || []).map((v) => {
    const atIso = v.at || null;
    const xauRegime = atIso ? classifyRegimeAtTimestamp(norm.candlesBySymbol, 'XAUUSD', atIso) : null;
    const precedingTrades = (fullIsDetail.trades || [])
      .filter((t) => atIso && t.resolvedAt <= atIso)
      .slice(-10)
      .map((t) => {
        const reg = classifyRegimeAtTimestamp(norm.candlesBySymbol, t.symbol, t.openedAt);
        const slPct = Number(t.entryPrice) > 0
          ? round4(Math.abs(Number(t.entryPrice) - Number(t.initialStopLoss || t.stopLoss || 0)) / Number(t.entryPrice))
          : null;
        return {
          symbol: t.symbol,
          direction: t.direction,
          openedAt: t.openedAt,
          resolvedAt: t.resolvedAt,
          realizedR: round2(t.realizedR),
          netPnlUsd: round2(t.netPnlUsd),
          outcome: t.outcome,
          slPctOfPrice: slPct,
          initialRiskPct: round2(t.initialRiskPct),
          regime: reg?.regime || null,
          er: reg?.er ?? null,
          volPercentile: reg?.volPercentile ?? null,
          varianceRatio: reg?.varianceRatio ?? null,
          volRatio: reg?.volRatio ?? null,
          recommendedPosture: reg?.recommendedPosture || null
        };
      });
    return {
      scope: 'FULL_IS',
      code: v.code,
      atUtc: atIso,
      drawdownPct: v.drawdownPct ?? null,
      equityUsd: v.equityUsd ?? null,
      detail: v.detail || v.message || null,
      xauAdaptiveRegimeAtViolation: xauRegime,
      precedingTrades
    };
  });

  // 2. Dissect Fold 4 (2025-11-14 -> 2026-04-15) exact 5.34% peak-to-trough DD cluster
  const fold4 = wfaReport.folds[3];
  const oosTrades = wfaReport.combinedOos?.trades || [];
  const enrichedOos = oosTrades.map((t) => {
    const reg = classifyRegimeAtTimestamp(norm.candlesBySymbol, t.symbol, t.openedAt);
    const slPct = Number(t.entryPrice) > 0 && Number.isFinite(Number(t.initialStopLoss))
      ? round4(Math.abs(Number(t.entryPrice) - Number(t.initialStopLoss)) / Number(t.entryPrice))
      : null;
    return {
      symbol: t.symbol,
      direction: t.direction,
      openedAt: t.openedAt,
      resolvedAt: t.resolvedAt,
      realizedR: round2(t.realizedR),
      netPnlUsd: round2(t.netPnlUsd),
      outcome: t.outcome,
      initialLots: t.initialLots,
      initialRiskPct: round2(t.initialRiskPct),
      slPctOfPrice: slPct,
      regime: reg?.regime || 'UNCLASSIFIED',
      er: reg?.er ?? null,
      volPercentile: reg?.volPercentile ?? null,
      varianceRatio: reg?.varianceRatio ?? null,
      chop: reg?.chop ?? null,
      volRatio: reg?.volRatio ?? null,
      barShockRatio: reg?.barShockRatio ?? null,
      recommendedPosture: reg?.recommendedPosture || null
    };
  });

  const fold4Trades = enrichedOos.filter((t) => t.openedAt >= fold4.oosWindow.start);
  let eq = 25000;
  let peak = 25000;
  let peakIdx = -1;
  let bestPeakIdx = -1;
  let bestTroughIdx = -1;
  let maxDdPct = 0;
  let maxDdUsd = 0;
  for (let i = 0; i < fold4Trades.length; i++) {
    eq += Number(fold4Trades[i].netPnlUsd || 0);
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
  const troughSequence = bestTroughIdx >= 0
    ? fold4Trades.slice(bestPeakIdx + 1, bestTroughIdx + 1)
    : [];

  const regimeAttribution = summarizeRegimeBuckets(enrichedOos);

  const artifact = {
    schema: 'PHASE4I_RESIDUAL_FORENSICS',
    blindedScope: {
      evaluationStride: 1,
      folds: 4,
      isSpanStart: fold1IsStartIso.slice(0, 10),
      isSpanEnd: fullIsEndIso.slice(0, 10),
      oosSpanStart: wfaReport.folds[0].oosWindow.start.slice(0, 10),
      oosSpanEnd: wfaReport.folds[3].oosWindow.end.slice(0, 10),
      trailingReserveExcluded: true
    },
    candidate: {
      strategyKey: 'strat_regime_adaptive_2026_session_regime_combo_20bi_c2@1.4.0',
      sha256: sha,
      generation: 4
    },
    scenario: {
      id: 'M2_25K_NATIVE_010_EX_NAS100',
      initialEquityUsd: 25000,
      minLot: 0.10,
      excludeSymbols: ['NAS100']
    },
    oosSummary: {
      trades: wfaReport.combinedOos.totalTrades,
      netR: round2(wfaReport.combinedOos.netR),
      expectancyR: round3(wfaReport.combinedOos.netR / Math.max(1, wfaReport.combinedOos.totalTrades)),
      profitFactor: round2(wfaReport.combinedOos.profitFactor),
      chainedMaxDrawdownPct: round2(wfaReport.combinedOos.maxDrawdownPct),
      worstFoldMaxDrawdownPct: round2(wfaReport.worstFoldMaxDrawdownPct),
      profitableFolds: wfaReport.profitableFolds,
      oosViolationsCount: (wfaReport.folds || []).filter((f) => f.oosKillSwitchTripped).length,
      fullIsViolationsCount: fullIsViolations.length,
      fullIsMaxDdPct: round2(fullIsDetail.maxDrawdownPct),
      fullIsNetR: round2(fullIsDetail.netR)
    },
    fullIsViolations,
    fold4TroughCluster: {
      fold: 4,
      windowStart: fold4.oosWindow.start.slice(0, 10),
      windowEnd: fold4.oosWindow.end.slice(0, 10),
      peakToTroughMaxDdPct: round2(maxDdPct),
      peakToTroughMaxDdUsd: round2(maxDdUsd),
      clusterStartUtc: troughSequence[0]?.openedAt || null,
      clusterEndUtc: troughSequence[troughSequence.length - 1]?.resolvedAt || null,
      tradesInCluster: troughSequence.length,
      trades: troughSequence
    },
    regimeAttribution
  };

  assertNoHoldoutLeakage(artifact, { holdoutStartIso });
  fs.writeFileSync(OUT_PATH, JSON.stringify(artifact, null, 2), 'utf8');

  console.log('\n[1] FULL_IS VIOLATIONS:', JSON.stringify(fullIsViolations, null, 2));
  console.log('\n[2] FOLD 4 TROUGH CLUSTER:');
  console.log(`    MaxDD: ${artifact.fold4TroughCluster.peakToTroughMaxDdPct}% (-$${artifact.fold4TroughCluster.peakToTroughMaxDdUsd}) | Window: ${artifact.fold4TroughCluster.clusterStartUtc} -> ${artifact.fold4TroughCluster.clusterEndUtc} (${troughSequence.length} trades)`);
  console.table(troughSequence.map((t) => ({
    sym: t.symbol, dir: t.direction, open: t.openedAt.slice(0, 16), netR: t.realizedR, usd: t.netPnlUsd, slPct: t.slPctOfPrice, er: t.er, volPct: t.volPercentile, vr: t.varianceRatio, chop: t.chop, reg: t.regime, pos: t.recommendedPosture
  })));
  console.log('\n[3] EMPIRICAL ADAPTIVE REGIME ATTRIBUTION (OOS 4 FOLDS, M2-exNAS):');
  console.table(regimeAttribution);
  console.log(`\n[FIREWALL] assertNoHoldoutLeakage PASS -> Saved: ${path.relative(ROOT, OUT_PATH)}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  main().catch((err) => {
    console.error(`\n❌ [Phase 4I Residual Forensics] ${err.message}`);
    process.exit(1);
  });
}
