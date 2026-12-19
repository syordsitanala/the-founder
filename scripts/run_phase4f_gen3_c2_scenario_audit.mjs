/**
 * ============================================================================
 * run_phase4f_gen3_c2_scenario_audit.mjs — Phase 4F Multi-Scenario stride=1
 * Blinded Audit & Conditional Stage 3 Sealed Holdout -> Shadow Promotion
 * ============================================================================
 * Evaluates Gen-3 Candidate #2 (`30e8d91a`) at full-resolution `stride=1` across
 * 4 deployment scenarios against apples-to-apples locked Gen-0 baseline benchmarks:
 *   • Scenario A  : $10,000 | Full 11 symbols (0.10 min-lot)
 *   • Scenario B1 : $20,000 | Full 11 symbols (0.10 min-lot equity parity)
 *   • Scenario B2 : $25,000 | Full 11 symbols (0.10 min-lot equity parity)
 *   • Scenario C  : $10,000 | Ex-NAS100 (XAUUSD M15 + 9 FX H1, 0.10 min-lot)
 *
 * Hard Zero-Trust & Blinding Invariants:
 *   • Stage 2 screening across ALL scenarios runs strictly with `runHoldout: false`
 *     (0 Holdout budget spent).
 *   • Blinded audit artifact (`data/phase4f_gen3_c2_scenario_audit_blinded.json`)
 *     is asserted via `assertNoHoldoutLeakage()` before persisting (ZERO Holdout
 *     dates, keys, or metrics ever enter LLM-visible files).
 *   • Stage 3 Sealed Holdout runs AT MOST ONCE for the single highest-priority
 *     scenario that clears ALL 7 Stage 2 gates + ALL 6 Absolute Floors
 *     (priority: A > C > B1 > B2), consuming at most 1/10 rolling Holdout slots.
 *   • Maximum automated promotion state is `SHADOW` (ZERO `LIVE` promotion; ZERO
 *     MT5 writes). Rejections at Stage 3 record opaque `REJECTED_AT_SEALED_GATE`
 *     with audit metrics isolated strictly inside `_sealedAdminOnly`.
 * ============================================================================
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';
import { buildPortfolioMarketSnapshot } from '../src/core/marketSnapshotBuilder.js';
import { runPurgedWalkForwardValidation } from '../src/utils/quantValidationSuite.js';
import { verifyStrategySourceAst } from '../src/validation/astSecurityGate.js';
import { createSandboxSession, verifyStatelessDeterminism } from '../src/validation/sandboxRunner.js';
import {
  judgePreHoldoutScreening,
  evaluateStage2AbsoluteFloors,
  judgeSealedHoldout,
  computeRiskAdjustedScore
} from '../src/validation/promotionJudge.js';
import {
  createStrategyRegistry,
  ensureBaselineShadowMirror,
  registerSeedCandidateIfAbsent,
  computeSourceSha256,
  BASELINE_MIRROR_KEY
} from '../src/evolution/strategyRegistry.js';
import { formatShadowPromotionDigest } from '../src/evolution/candidateValidationOrchestrator.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

export const DEFAULT_GEN3_C2_PATH = path.join(
  ROOT,
  'src/strategies/staging/strat_regime_adaptive_2026_session_regime_combo_20bi_c2_v1.3.0.strategy.js'
);
export const DEFAULT_GEN3_C2_KEY = 'strat_regime_adaptive_2026_session_regime_combo_20bi_c2@1.3.0';
export const DEFAULT_GEN3_C2_SHA_PREFIX = '30e8d91a';
export const DEFAULT_BASELINE_PATH = path.join(
  ROOT,
  'src/strategies/baseline/regimeAdaptive2026.strategy.js'
);
export const DEFAULT_DATASET_PATH = path.join(ROOT, 'data/mt5_history_3y_mixed.json');
export const DEFAULT_REGISTRY_PATH = path.join(ROOT, 'data/evolution_registry.json');
export const DEFAULT_BLINDED_OUT_PATH = path.join(ROOT, 'data/phase4f_gen3_c2_scenario_audit_blinded.json');

export const PHASE4F_SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'A_10K_FULL',
    label: 'Scenario A ($10k Full 11-Pair)',
    priority: 1,
    initialEquityUsd: 10000,
    excludeSymbols: null
  }),
  Object.freeze({
    id: 'B1_20K_FULL',
    label: 'Scenario B1 ($20k Full 11-Pair)',
    priority: 3,
    initialEquityUsd: 20000,
    excludeSymbols: null
  }),
  Object.freeze({
    id: 'B2_25K_FULL',
    label: 'Scenario B2 ($25k Full 11-Pair)',
    priority: 4,
    initialEquityUsd: 25000,
    excludeSymbols: null
  }),
  Object.freeze({
    id: 'C_10K_NO_NAS100',
    label: 'Scenario C ($10k Ex-NAS100, 10-Pair)',
    priority: 2,
    initialEquityUsd: 10000,
    excludeSymbols: Object.freeze(['NAS100'])
  })
]);

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function summarizeBucket(trades) {
  const n = trades.length;
  if (!n) {
    return { trades: 0, winRatePct: 0, netR: 0, expectancyR: 0, profitFactor: 0, netPnlUsd: 0 };
  }
  let wins = 0;
  let posR = 0;
  let negR = 0;
  let netR = 0;
  let netUsd = 0;
  for (const t of trades) {
    const r = Number(t.realizedR || 0);
    netR += r;
    netUsd += Number(t.netPnlUsd || 0);
    if (r > 0) {
      wins++;
      posR += r;
    } else if (r < 0) {
      negR += Math.abs(r);
    }
  }
  return {
    trades: n,
    winRatePct: round2((wins / n) * 100),
    netR: round2(netR),
    expectancyR: round3(netR / n),
    profitFactor: negR > 0 ? round2(posR / negR) : (posR > 0 ? 99.99 : 0),
    netPnlUsd: round2(netUsd)
  };
}

/**
 * Computes rich Pre-Holdout OOS trade attribution from combined OOS trades:
 *   • Dual DD attribution (actual USD equity vs fixed 0.60%-risk normalized)
 *   • Per-symbol attribution (Net R, PF, forced 0.10 min-lot %, avg/max risk %, trough DD contrib)
 *   • Per-archetype split (REGIME_CONFLUENCE, NY_CASH_ORB, LONDON_JUDASKISS)
 */
export function computeScenarioTradeAttribution(trades = [], folds = [], initialEquityUsd = HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD) {
  const eq0 = Number(initialEquityUsd) > 0 ? Number(initialEquityUsd) : HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD;
  const riskPct = HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT / 100; // 0.006

  // Tag each trade with its OOS fold number from fold windows
  const tagged = trades.map((t) => {
    let foldNum = 0;
    for (const f of folds || []) {
      const start = f?.oosWindow?.start;
      const end = f?.oosWindow?.end;
      if (start && end && t.openedAt >= start && t.openedAt <= `${end.slice(0, 10)}T23:59:59.999Z`) {
        foldNum = Number(f.fold || 0);
        break;
      }
    }
    return { ...t, _fold: foldNum };
  });

  // Actual USD equity curve peak-to-trough tracking
  let eq = eq0;
  let peak = eq0;
  let peakIdx = -1;
  let maxDdUsd = 0;
  let maxDdPct = 0;
  let bestPeakIdx = -1;
  let bestTroughIdx = -1;

  // Fixed 0.60%-risk R-normalized equity curve (eliminates 0.10 min-lot quantization skew)
  let fixedEq = eq0;
  let fixedPeak = eq0;
  let fixedMaxDdPct = 0;

  const byFold = new Map();
  const bySym = new Map();
  const byArch = new Map();

  for (let i = 0; i < tagged.length; i++) {
    const t = tagged[i];
    const usd = Number(t.netPnlUsd || 0);
    const r = Number(t.realizedR || 0);

    eq += usd;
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

    fixedEq += eq0 * riskPct * r;
    if (fixedEq > fixedPeak) fixedPeak = fixedEq;
    const fDdPct = fixedPeak > 0 ? ((fixedPeak - fixedEq) / fixedPeak) * 100 : 0;
    if (fDdPct > fixedMaxDdPct) fixedMaxDdPct = fDdPct;

    if (t._fold > 0) {
      if (!byFold.has(t._fold)) byFold.set(t._fold, []);
      byFold.get(t._fold).push(t);
    }
    const sym = t.symbol || 'UNKNOWN';
    if (!bySym.has(sym)) bySym.set(sym, []);
    bySym.get(sym).push(t);

    const arch = t.archetype || 'REGIME_CONFLUENCE';
    if (!byArch.has(arch)) byArch.set(arch, []);
    byArch.get(arch).push(t);
  }

  // Peak-to-trough attribution by symbol & forced min-lot status
  const troughContribBySym = {};
  let forcedMinLotTroughUsd = 0;
  let normalLotTroughUsd = 0;
  if (bestTroughIdx >= 0) {
    for (let i = bestPeakIdx + 1; i <= bestTroughIdx; i++) {
      const t = tagged[i];
      const usd = Number(t.netPnlUsd || 0);
      const sym = t.symbol || 'UNKNOWN';
      troughContribBySym[sym] = round2((troughContribBySym[sym] || 0) + usd);
      const forced = Boolean(t.forcedMinLot) || (Number(t.initialLots || 0) <= 0.1001 && Number(t.initialRiskPct || 0) > HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT + 0.05);
      if (forced) forcedMinLotTroughUsd += usd;
      else normalLotTroughUsd += usd;
    }
  }

  // Dual per-fold DD (actual vs fixed 0.60%)
  const fixed060ByFold = {};
  let fixedWorstFoldDdPct = 0;
  let actualWorstFoldDdPct = 0;
  for (const [fk, fTrades] of Array.from(byFold.entries()).sort((a, b) => a[0] - b[0])) {
    let aEq = eq0;
    let aPeak = eq0;
    let aDd = 0;
    let fEq = eq0;
    let fPeak = eq0;
    let fDd = 0;
    for (const ft of fTrades) {
      aEq += Number(ft.netPnlUsd || 0);
      if (aEq > aPeak) aPeak = aEq;
      const curA = aPeak > 0 ? ((aPeak - aEq) / aPeak) * 100 : 0;
      if (curA > aDd) aDd = curA;

      fEq += eq0 * riskPct * Number(ft.realizedR || 0);
      if (fEq > fPeak) fPeak = fEq;
      const curF = fPeak > 0 ? ((fPeak - fEq) / fPeak) * 100 : 0;
      if (curF > fDd) fDd = curF;
    }
    fixed060ByFold[`fold${fk}`] = {
      actualMaxDdPct: round2(aDd),
      fixed060PctRiskMaxDdPct: round2(fDd)
    };
    if (aDd > actualWorstFoldDdPct) actualWorstFoldDdPct = aDd;
    if (fDd > fixedWorstFoldDdPct) fixedWorstFoldDdPct = fDd;
  }

  // Per-symbol rows sorted by Net R descending
  const bySymbol = Array.from(bySym.entries()).map(([symbol, sTrades]) => {
    const b = summarizeBucket(sTrades);
    let forcedCount = 0;
    let sumRisk = 0;
    let maxRisk = 0;
    for (const t of sTrades) {
      const rp = Number(t.initialRiskPct || 0);
      sumRisk += rp;
      if (rp > maxRisk) maxRisk = rp;
      const forced = Boolean(t.forcedMinLot) || (Number(t.initialLots || 0) <= 0.1001 && rp > HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT + 0.05);
      if (forced) forcedCount++;
    }
    return {
      symbol,
      ...b,
      forcedMinLotPct: sTrades.length ? round2((forcedCount / sTrades.length) * 100) : 0,
      avgActualRiskPct: sTrades.length ? round2(sumRisk / sTrades.length) : 0,
      maxActualRiskPct: round2(maxRisk),
      troughContribUsd: round2(troughContribBySym[symbol] || 0)
    };
  }).sort((a, b) => b.netR - a.netR);

  // Per-archetype breakdown
  const byArchetype = {};
  for (const [arch, aTrades] of byArch.entries()) {
    byArchetype[arch] = summarizeBucket(aTrades);
  }

  return {
    dualDrawdown: {
      initialEquityUsd: eq0,
      actualChainedMaxDdPct: round2(maxDdPct),
      actualChainedMaxDdUsd: round2(maxDdUsd),
      actualWorstFoldMaxDdPct: round2(actualWorstFoldDdPct),
      fixed060ChainedMaxDdPct: round2(fixedMaxDdPct),
      fixed060WorstFoldMaxDdPct: round2(fixedWorstFoldDdPct),
      minLotDdAmplificationRatio: fixedMaxDdPct > 0 ? round2(maxDdPct / fixedMaxDdPct) : 1,
      forcedMinLotTroughUsd: round2(forcedMinLotTroughUsd),
      normalLotTroughUsd: round2(normalLotTroughUsd),
      troughContribBySym,
      fixed060ByFold
    },
    bySymbol,
    byArchetype
  };
}

/**
 * Selects the single highest-priority scenario that passed ALL 7 Stage 2
 * pre-holdout gates AND ALL 6 Absolute Floors (priority: A > C > B1 > B2).
 * Returns `null` if zero scenarios qualify (preserving 100% of Holdout budget).
 */
export function selectHighestPriorityQualifyingScenario(scenarioResults = []) {
  const qualifying = (scenarioResults || [])
    .filter((s) => Boolean(s?.stage2Passed && s?.absoluteFloorsPassed))
    .sort((a, b) => Number(a.priority || 99) - Number(b.priority || 99));
  return qualifying.length ? qualifying[0] : null;
}

function compactOosReport(wfaReport) {
  const oos = wfaReport?.combinedOos || {};
  const n = Number(oos.totalTrades || 0);
  const expR = n > 0 && Number.isFinite(Number(oos.netR)) ? round3(Number(oos.netR) / n) : round3(oos.expectancyR);
  return {
    totalTrades: n,
    netR: round2(oos.netR),
    expectancyR: expR,
    profitFactor: round2(oos.profitFactor),
    sharpeRatio: round2(oos.sharpeRatio),
    sortinoRatio: round2(oos.sortinoRatio),
    netPnlUsd: round2(oos.netPnlUsd),
    netReturnPct: round2(oos.netReturnPct),
    chainedMaxDrawdownPct: round2(oos.maxDrawdownPct),
    worstFoldMaxDrawdownPct: round2(wfaReport?.worstFoldMaxDrawdownPct || 0),
    minTradesInFold: Number(wfaReport?.minTradesInFold || 0),
    profitableFolds: wfaReport?.profitableFolds || '0/0',
    profitableFoldRatio: Number(wfaReport?.profitableFoldRatio || 0),
    killSwitchFolds: (wfaReport?.folds || []).filter((f) => Boolean(f.oosKillSwitchTripped)).length,
    riskViolationsCount: Number(wfaReport?.riskViolationsCount || 0),
    continuousScore: computeRiskAdjustedScore(oos)
  };
}

export async function runPhase4fScenarioAudit({
  candidatePath = DEFAULT_GEN3_C2_PATH,
  candidateKey = DEFAULT_GEN3_C2_KEY,
  expectedShaPrefix = DEFAULT_GEN3_C2_SHA_PREFIX,
  baselinePath = DEFAULT_BASELINE_PATH,
  datasetPath = DEFAULT_DATASET_PATH,
  registryPath = DEFAULT_REGISTRY_PATH,
  blindedOutPath = DEFAULT_BLINDED_OUT_PATH,
  scenarios = PHASE4F_SCENARIOS,
  skipHoldout = false,
  workerConcurrency = Math.min(6, Math.max(2, os.cpus().length - 1)),
  silent = false
} = {}) {
  const log = (...a) => { if (!silent) console.log(...a); };

  // -------------------------------------------------------------------------
  // STEP 1: Verify Gen-3 C2 Artifact (SHA-256, AST, Determinism, Lineage)
  // -------------------------------------------------------------------------
  if (!fs.existsSync(candidatePath)) {
    throw new Error(`GEN3_C2_NOT_FOUND: ${candidatePath}`);
  }
  const candidateSource = fs.readFileSync(candidatePath, 'utf8');
  const candidateSha = computeSourceSha256(candidateSource);
  if (expectedShaPrefix && !candidateSha.startsWith(expectedShaPrefix)) {
    throw new Error(`GEN3_C2_SHA_MISMATCH: expected prefix ${expectedShaPrefix}, got ${candidateSha}`);
  }
  const baselineSource = fs.readFileSync(baselinePath, 'utf8');
  const baselineSha = computeSourceSha256(baselineSource);

  const astCheck = verifyStrategySourceAst(candidateSource);
  if (!astCheck.passed) {
    throw new Error(`GEN3_C2_AST_FAILED: ${JSON.stringify(astCheck.violations)}`);
  }

  // Stateless determinism spot check via isolated worker sandbox
  const startMs = Date.parse('2025-05-01T00:00:00.000Z');
  const mkBars = (b, st, offset = 0) => Array.from({ length: 260 }, (_, i) => {
    const c = b + Math.sin((i + offset) / 10) * st * 5;
    return {
      timeUtcIso: new Date(startMs + (i + offset) * 3600000).toISOString(),
      open: c,
      high: c + st * 2,
      low: c - st * 2,
      close: c + st * 0.2,
      tick_volume: 500
    };
  });
  const snapA = buildPortfolioMarketSnapshot({
    slotUtcIso: new Date(startMs + 260 * 3600000).toISOString(),
    candlesBySymbol: { EURUSD: mkBars(1.10, 0.0005, 0), XAUUSD: mkBars(2300, 1.5, 0), NAS100: mkBars(18000, 15, 0) },
    alreadyUtc: true
  });
  const snapB = buildPortfolioMarketSnapshot({
    slotUtcIso: new Date(startMs + 280 * 3600000).toISOString(),
    candlesBySymbol: { EURUSD: mkBars(1.10, 0.0005, 20), XAUUSD: mkBars(2300, 1.5, 20), NAS100: mkBars(18000, 15, 20) },
    alreadyUtc: true
  });
  const spotSession = await createSandboxSession(candidateSource, { timeoutMs: 1000 });
  let determinismVerified = false;
  try {
    const det = await verifyStatelessDeterminism(spotSession, snapA, snapB, { timeoutMs: 1000 });
    determinismVerified = Boolean(det?.deterministic);
  } finally {
    await spotSession.close();
  }
  if (!determinismVerified) {
    throw new Error('GEN3_C2_DETERMINISM_FAILED');
  }

  // Ensure registry has complete Gen 0 -> Gen 1 -> Gen 2 -> Gen 3 lineage
  const registry = createStrategyRegistry({ mode: 'file', filePath: registryPath });
  await ensureBaselineShadowMirror(registry, { baselinePath });
  const regRecord = await registerSeedCandidateIfAbsent(registry, {
    strategyId: candidateKey,
    sourcePath: candidatePath,
    sourceCode: candidateSource,
    sha256: candidateSha,
    status: 'REJECTED',
    changedDimensions: ['archetypePruning', 'frictionAndMacroGate'],
    parentStrategyId: 'strat_regime_adaptive_2026_session_regime_combo@1.2.0@1.2.0',
    generation: 3,
    createdBy: 'LLM_DEEPSEEK'
  });

  log('================================================================================');
  log('🔬 PHASE 4F — GEN-3 C2 MULTI-SCENARIO STRIDE=1 BLINDED AUDIT (0 API COST)');
  log('================================================================================');
  log(`🧬 Candidate : ${candidateKey} (Gen ${regRecord.generation}, SHA ${candidateSha.slice(0, 12)}...)`);
  log(`🔐 Pre-Flight: AST PASS (${astCheck.stats.bytes}B, ${astCheck.stats.nodeCount} nodes, depth ${astCheck.stats.maxDepth}) | Determinism PASS`);
  log(`🔗 Lineage   : ${(regRecord.lineagePath || []).join(' -> ')}`);
  log(`🎯 Budget    : Holdout ${registry.getHoldoutBudgetStatus().remaining}/${registry.getHoldoutBudgetStatus().limit} remaining | Shadow slots ${registry.getShadowSlotUsage().activeTotal}/${registry.getShadowSlotUsage().maxConcurrentShadow}`);
  log(`⚙️  Workers   : ${workerConcurrency} parallel sandbox workers | Dataset: ${path.relative(ROOT, datasetPath)}\n`);

  const rawDataset = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
  const scenarioResults = [];
  const rawWfaByScenarioId = new Map();
  let detectedHoldoutStartIso = null;

  // -------------------------------------------------------------------------
  // STEP 2: Multi-Scenario Full-Resolution stride=1 Blinded Audit (runHoldout: false)
  // -------------------------------------------------------------------------
  for (const sc of scenarios) {
    const t0 = Date.now();
    log(`──────────────────────── ${sc.label} ────────────────────────`);
    const commonOpts = {
      folds: 4,
      embargoBars: 160,
      holdoutRatio: 0.20,
      warmupBars: 220,
      alreadyUtc: false,
      enforceTradingHours: true,
      evaluationStride: 1,
      initialEquityUsd: sc.initialEquityUsd,
      excludeSymbols: sc.excludeSymbols ? [...sc.excludeSymbols] : null,
      workerConcurrency,
      sandboxTimeoutMs: 500,
      runHoldout: false,
      runHoldoutOnly: false
    };

    // 1. Apples-to-apples locked Gen-0 baseline benchmark (OOS + IS only; stress/perturbation not needed for baseline judge)
    const baseReport = await runPurgedWalkForwardValidation({
      candidateSource: baselineSource,
      candlesBySymbol: rawDataset,
      realTickSpreadStats: rawDataset.realTickSpreadStats || {},
      options: {
        ...commonOpts,
        runStress2x: false,
        runPerturbation: false
      }
    });

    // 2. Gen-3 C2 full Stage 2 screening at stride=1 (4 OOS folds + 4-fold STRESS_2X + 4-fold 3x PERTURBATION; Holdout=false!)
    const candReport = await runPurgedWalkForwardValidation({
      candidateSource,
      candlesBySymbol: rawDataset,
      realTickSpreadStats: rawDataset.realTickSpreadStats || {},
      options: {
        ...commonOpts,
        runStress2x: true,
        runPerturbation: true
      }
    });

    if (candReport.holdoutExecuted) {
      throw new Error(`BLINDING_VIOLATION: Holdout unexpectedly executed during Stage 2 screening (${sc.id})`);
    }
    if (!detectedHoldoutStartIso && candReport?.config?.holdoutStartIso) {
      detectedHoldoutStartIso = candReport.config.holdoutStartIso;
    }

    // 3. Official Promotion Judge + 6 Stage-2 Absolute Floors
    const stage2Judge = judgePreHoldoutScreening({
      candidateReport: candReport,
      baselineReport: baseReport
    });
    const absFloors = evaluateStage2AbsoluteFloors({
      candidateReport: candReport,
      baselineReport: baseReport
    });

    const attribution = computeScenarioTradeAttribution(
      candReport.combinedOos?.trades || [],
      candReport.folds || [],
      sc.initialEquityUsd
    );

    const elapsedSec = round2((Date.now() - t0) / 1000);
    const baseCompact = compactOosReport(baseReport);
    const candCompact = compactOosReport(candReport);

    const perFold = (candReport.folds || []).map((f) => ({
      fold: f.fold,
      oosStart: f.oosWindow?.start?.slice(0, 10) || null,
      oosEnd: f.oosWindow?.end?.slice(0, 10) || null,
      trades: f.oosTrades,
      netR: round2(f.oosNetR),
      expectancyR: round3(f.oosExpectancyR),
      profitFactor: round2(f.oosProfitFactor),
      maxDrawdownPct: round2(f.oosMaxDrawdownPct),
      fixed060MaxDrawdownPct: attribution.dualDrawdown.fixed060ByFold?.[`fold${f.fold}`]?.fixed060PctRiskMaxDdPct ?? null,
      killSwitchTripped: Boolean(f.oosKillSwitchTripped),
      rejectedByTierB: f.oosRejectedByTierB || {}
    }));

    const stress2xSummary = candReport.stress2x
      ? {
        survived: Boolean(candReport.stress2x.survived),
        trades: Number(candReport.stress2x.totalTrades || 0),
        netR: round2(candReport.stress2x.netR),
        expectancyR: round3(candReport.stress2x.expectancyR),
        profitFactor: round2(candReport.stress2x.profitFactor),
        chainedMaxDrawdownPct: round2(candReport.stress2x.maxDrawdownPct),
        worstFoldMaxDrawdownPct: round2(candReport.stress2x.worstFoldMaxDrawdownPct),
        killSwitchTrippedFolds: Number(candReport.stress2x.killSwitchTrippedFolds || 0)
      }
      : null;

    const perturbationSummary = candReport.perturbation
      ? {
        survivalCount: Number(candReport.perturbation.survivalCount || 0),
        totalRuns: Number(candReport.perturbation.totalRuns || 0),
        survivalPct: round2(candReport.perturbation.survivalPct),
        runs: (candReport.perturbation.runs || []).map((r) => ({
          scenario: r.scenario,
          trades: Number(r.totalTrades || 0),
          netR: round2(r.netR),
          expectancyR: round3(r.expectancyR),
          profitFactor: round2(r.profitFactor),
          chainedMaxDrawdownPct: round2(r.maxDrawdownPct),
          worstFoldMaxDrawdownPct: round2(r.worstFoldMaxDrawdownPct),
          killSwitchTrippedFolds: Number(r.killSwitchTrippedFolds || 0),
          positive: Boolean(r.positive)
        }))
      }
      : null;

    const stage2Passed = stage2Judge.verdict === 'PASS_SCREENING';
    const scenarioEntry = {
      id: sc.id,
      label: sc.label,
      priority: sc.priority,
      initialEquityUsd: sc.initialEquityUsd,
      excludeSymbols: sc.excludeSymbols ? [...sc.excludeSymbols] : [],
      activeSymbolsCount: (candReport.config?.activeSymbols || []).length,
      elapsedSeconds: elapsedSec,
      baselineOos: baseCompact,
      candidateOos: candCompact,
      perFold,
      stress2x: stress2xSummary,
      perturbation: perturbationSummary,
      attribution,
      stage2Passed,
      absoluteFloorsPassed: Boolean(absFloors.passed),
      verdict: stage2Judge.verdict,
      passedGates: stage2Judge.passedGates,
      totalGates: stage2Judge.totalGates,
      maxAllowedDDPct: absFloors.maxAllowedDDPct,
      gates: stage2Judge.gates.map((g) => ({ name: g.name, passed: g.passed, detail: g.detail })),
      absoluteFloorChecks: absFloors.checks.map((c) => ({ code: c.code, passed: c.passed, detail: c.detail })),
      failureReasons: [...stage2Judge.failureReasons]
    };

    scenarioResults.push(scenarioEntry);
    rawWfaByScenarioId.set(sc.id, { scenario: sc, commonOpts, baseReport, candReport, stage2Judge });

    log(`⏱️  Done (${elapsedSec}s) | Verdict=${stage2Judge.verdict} (${stage2Judge.passedGates}/${stage2Judge.totalGates} gates | Floors=${absFloors.passed ? '6/6 PASS' : 'FAIL'})`);
    log(`   • Baseline  (s=1): ${baseCompact.totalTrades} tr | Net ${baseCompact.netR}R | PF ${baseCompact.profitFactor} | ChainedDD ${baseCompact.chainedMaxDrawdownPct}% | WorstFold ${baseCompact.worstFoldMaxDrawdownPct}% | Folds ${baseCompact.profitableFolds}`);
    log(`   • Gen-3 C2  (s=1): ${candCompact.totalTrades} tr | Net ${candCompact.netR}R | Exp ${candCompact.expectancyR}R | PF ${candCompact.profitFactor} | Sharpe ${candCompact.sharpeRatio} | ChainedDD ${candCompact.chainedMaxDrawdownPct}% | WorstFold ${candCompact.worstFoldMaxDrawdownPct}% | Folds ${candCompact.profitableFolds} | KS=${candCompact.killSwitchFolds}`);
    log(`   • Dual DD   (s=1): Actual ${attribution.dualDrawdown.actualChainedMaxDdPct}% / ${attribution.dualDrawdown.actualWorstFoldMaxDdPct}% vs Fixed-0.60% ${attribution.dualDrawdown.fixed060ChainedMaxDdPct}% / ${attribution.dualDrawdown.fixed060WorstFoldMaxDdPct}% (${attribution.dualDrawdown.minLotDdAmplificationRatio}x amp)`);
    if (stress2xSummary) {
      log(`   • Stress 2x (s=1): Net ${stress2xSummary.netR}R | PF ${stress2xSummary.profitFactor} | ChainedDD ${stress2xSummary.chainedMaxDrawdownPct}% | WorstFold ${stress2xSummary.worstFoldMaxDrawdownPct}% | KS=${stress2xSummary.killSwitchTrippedFolds} | Survived=${stress2xSummary.survived}`);
    }
    if (perturbationSummary) {
      const runSummary = perturbationSummary.runs.map((r) => `${r.scenario}:${r.netR}R(KS=${r.killSwitchTrippedFolds},${r.positive ? 'PASS' : 'FAIL'})`).join(' | ');
      log(`   • Perturb   (s=1): ${perturbationSummary.survivalCount}/${perturbationSummary.totalRuns} (${perturbationSummary.survivalPct}%) — ${runSummary}`);
    }
    if (stage2Judge.failureReasons.length) {
      log(`   • Failures       : ${stage2Judge.failureReasons.slice(0, 4).join(' | ')}`);
    }
    log('');
  }

  // Persist strictly Holdout-blinded audit artifact (ZERO Holdout keys/dates/metrics!)
  const blindedArtifact = {
    schemaVersion: '1.0',
    blindedScope: {
      evaluationStride: 1,
      folds: 4,
      embargoBars: 160,
      warmupBars: 220,
      trailingReserveExcluded: true
    },
    candidate: {
      strategyKey: candidateKey,
      sha256: candidateSha,
      generation: regRecord.generation,
      lineagePath: regRecord.lineagePath,
      astStats: astCheck.stats,
      statelessDeterminismVerified: determinismVerified
    },
    baseline: {
      strategyKey: BASELINE_MIRROR_KEY,
      sha256: baselineSha
    },
    scenarios: scenarioResults
  };

  assertNoHoldoutLeakage(blindedArtifact, { holdoutStartIso: detectedHoldoutStartIso });
  fs.mkdirSync(path.dirname(blindedOutPath), { recursive: true });
  fs.writeFileSync(blindedOutPath, JSON.stringify(blindedArtifact, null, 2), 'utf8');
  log(`[FIREWALL] assertNoHoldoutLeakage PASS -> Saved blinded audit: ${path.relative(ROOT, blindedOutPath)}`);

  // -------------------------------------------------------------------------
  // STEP 3: Conditional Stage 3 Sealed Holdout Gate (AT MOST ONCE!)
  // -------------------------------------------------------------------------
  const selected = selectHighestPriorityQualifyingScenario(scenarioResults);
  let stage3Outcome = {
    executed: false,
    selectedScenarioId: null,
    verdict: 'NOT_TRIGGERED_STAGE2_INCOMPLETE',
    promotedToShadow: false,
    holdoutBudgetRemaining: registry.getHoldoutBudgetStatus().remaining,
    holdoutBudgetLimit: registry.getHoldoutBudgetStatus().limit,
    sealedAuditAdminOnly: null,
    adminDigest: null
  };

  if (selected && !skipHoldout) {
    log('\n================================================================================');
    log(`🔐 STAGE 3 SEALED HOLDOUT TRIGGERED FOR HIGHEST-PRIORITY QUALIFIER: ${selected.label}`);
    log('================================================================================');
    const pack = rawWfaByScenarioId.get(selected.id);
    const budgetAfter = await registry.consumeHoldoutBudget({
      strategyKey: candidateKey,
      actor: `phase4fScenarioAudit:${selected.id}`
    });

    const holdoutReport = await runPurgedWalkForwardValidation({
      candidateSource,
      candlesBySymbol: rawDataset,
      realTickSpreadStats: rawDataset.realTickSpreadStats || {},
      options: {
        ...pack.commonOpts,
        runHoldout: true,
        runHoldoutOnly: true,
        runStress2x: false,
        runPerturbation: false
      }
    });

    const sealedJudge = judgeSealedHoldout({ holdoutReport });
    const screeningSummary = {
      scenarioId: selected.id,
      initialEquityUsd: selected.initialEquityUsd,
      excludeSymbols: selected.excludeSymbols,
      passedGates: selected.passedGates,
      totalGates: selected.totalGates,
      verdict: selected.verdict,
      oosTrades: selected.candidateOos.totalTrades,
      oosNetR: selected.candidateOos.netR,
      oosExpectancyR: selected.candidateOos.expectancyR,
      oosProfitFactor: selected.candidateOos.profitFactor,
      oosSharpeRatio: selected.candidateOos.sharpeRatio,
      oosRiskAdjustedScore: selected.candidateOos.continuousScore,
      chainedMaxDrawdownPct: selected.candidateOos.chainedMaxDrawdownPct,
      worstFoldMaxDrawdownPct: selected.candidateOos.worstFoldMaxDrawdownPct,
      profitableFolds: selected.candidateOos.profitableFolds,
      stress2xSurvived: Boolean(selected.stress2x?.survived),
      perturbationSurvivalPct: Number(selected.perturbation?.survivalPct || 0)
    };

    if (sealedJudge.passed) {
      await registry.transitionState(candidateKey, 'SHADOW', {
        screeningSummary,
        sealedAudit: { ...sealedJudge.sealedAudit, scenarioId: selected.id, initialEquityUsd: selected.initialEquityUsd, excludeSymbols: selected.excludeSymbols },
        note: `Phase 4F Stage 3 PASS (${selected.label}) -> promoted strictly to SHADOW (zero LIVE)`
      });
      const adminDigest = formatShadowPromotionDigest({
        candidateKey,
        hypothesis: `${regRecord.hypothesis} [Verified under ${selected.label}]`,
        changedDimensions: regRecord.changedDimensions || ['archetypePruning', 'frictionAndMacroGate'],
        stage2Scorecard: pack.stage2Judge,
        sealedJudge,
        holdoutBudgetStatus: budgetAfter
      });
      log(`🏆 STAGE 3 SEALED HOLDOUT: PASS -> PROMOTED TO SHADOW (${selected.label})!`);
      log(`   Admin Sealed Audit: ${JSON.stringify(sealedJudge.sealedAudit)}`);
      log(`   Holdout Budget Remaining: ${budgetAfter.remaining}/${budgetAfter.limit}`);
      log(`   Active Shadow Slots: ${registry.getShadowSlotUsage().activeTotal}/${registry.getShadowSlotUsage().maxConcurrentShadow}`);
      stage3Outcome = {
        executed: true,
        selectedScenarioId: selected.id,
        verdict: 'PROMOTE_TO_SHADOW',
        promotedToShadow: true,
        holdoutBudgetRemaining: budgetAfter.remaining,
        holdoutBudgetLimit: budgetAfter.limit,
        sealedAuditAdminOnly: sealedJudge.sealedAudit,
        adminDigest
      };
    } else {
      await registry.transitionState(candidateKey, 'REJECTED_AT_SEALED_GATE', {
        screeningSummary,
        sealedAudit: { ...sealedJudge.sealedAudit, scenarioId: selected.id, initialEquityUsd: selected.initialEquityUsd, excludeSymbols: selected.excludeSymbols }
      });
      log(`🛑 STAGE 3 SEALED HOLDOUT: REJECTED_AT_SEALED_GATE (${selected.label})`);
      log(`   Admin Sealed Audit (isolated in _sealedAdminOnly): ${JSON.stringify(sealedJudge.sealedAudit)}`);
      log(`   Holdout Budget Remaining: ${budgetAfter.remaining}/${budgetAfter.limit}`);
      stage3Outcome = {
        executed: true,
        selectedScenarioId: selected.id,
        verdict: 'REJECTED_AT_SEALED_GATE',
        promotedToShadow: false,
        holdoutBudgetRemaining: budgetAfter.remaining,
        holdoutBudgetLimit: budgetAfter.limit,
        sealedAuditAdminOnly: sealedJudge.sealedAudit,
        adminDigest: null
      };
    }
  } else {
    log('\n================================================================================');
    log(`🛡️  STAGE 3 SEALED HOLDOUT NOT TRIGGERED (0/4 scenarios cleared all Stage 2 floors; Holdout Budget ${registry.getHoldoutBudgetStatus().remaining}/${registry.getHoldoutBudgetStatus().limit} preserved)`);
    log('================================================================================');
  }

  return Object.freeze({
    blindedArtifactPath: blindedOutPath,
    blindedArtifact,
    stage3Outcome,
    shadowSlots: registry.getShadowSlotUsage()
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const skipHoldout = process.argv.includes('--skip-holdout');
  runPhase4fScenarioAudit({ skipHoldout }).catch((err) => {
    console.error(`\n❌ [Phase 4F Scenario Audit] ${err.message}`);
    process.exit(1);
  });
}
