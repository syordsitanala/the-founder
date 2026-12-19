/**
 * ============================================================================
 * run_phase4g_shock_shield_gate.mjs — Phase 4G Full-Resolution (stride=1)
 * Dual-Scenario Screening Matrix & Conditional 1x Stage 3 Holdout -> SHADOW
 * ============================================================================
 * Evaluates Gen-3 C2 (Control, SHA 30e8d91a) + all 3 Gen-4 Shock-Shield
 * candidates at full-resolution `stride=1` against apples-to-apples locked
 * Gen-0 baseline benchmarks across TWO deployment profiles:
 *   • Scenario M1: $10,000 + 0.01 Micro-Lot Parity (all 11 symbols)
 *   • Scenario M2: $25,000 + 0.10 Native Trive .GK Lot (all 11 symbols)
 *
 * Hard Zero-Trust & Holdout Budget Discipline:
 *   • ALL Stage-2 dual-scenario runs execute with `runHoldout: false` (0 spent).
 *   • Blinded audit matrix (`data/phase4g_shock_shield_audit_blinded.json`) is
 *     strictly checked via `assertNoHoldoutLeakage()` prior to disk write.
 *   • Stage 3 Sealed Holdout fires AT MOST ONCE across the entire run, ONLY if
 *     at least one (Candidate x Scenario) clears ALL 7 Stage-2 Gates + ALL 6
 *     Absolute Floors with 0 kill-switch halts (priority: M2 native > M1 micro,
 *     tie-broken by highest Continuous Score).
 *   • Maximum automated promotion state is `SHADOW` (Slot 2 of 3; ZERO LIVE!).
 * ============================================================================
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runPurgedWalkForwardValidation } from '../src/utils/quantValidationSuite.js';
import { verifyStrategySourceAst } from '../src/validation/astSecurityGate.js';
import {
  judgePreHoldoutScreening,
  evaluateStage2AbsoluteFloors,
  judgeSealedHoldout,
  computeRiskAdjustedScore
} from '../src/validation/promotionJudge.js';
import {
  createStrategyRegistry,
  ensureBaselineShadowMirror,
  computeSourceSha256,
  BASELINE_MIRROR_KEY
} from '../src/evolution/strategyRegistry.js';
import { formatShadowPromotionDigest } from '../src/evolution/candidateValidationOrchestrator.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';
import { computeScenarioTradeAttribution } from './run_phase4f_gen3_c2_scenario_audit.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

export const DEFAULT_BASELINE_PATH = path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js');
export const DEFAULT_GEN3_C2_PATH = path.join(
  ROOT,
  'src/strategies/staging/strat_regime_adaptive_2026_session_regime_combo_20bi_c2_v1.3.0.strategy.js'
);
export const DEFAULT_GEN3_C2_KEY = 'strat_regime_adaptive_2026_session_regime_combo_20bi_c2@1.3.0';
export const DEFAULT_DATASET_PATH = path.join(ROOT, 'data/mt5_history_3y_mixed.json');
export const DEFAULT_REGISTRY_PATH = path.join(ROOT, 'data/evolution_registry.json');
export const DEFAULT_PHASE4G_OUT_PATH = path.join(ROOT, 'data/phase4g_shock_shield_audit_blinded.json');

export const PHASE4G_SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'M1_10K_MICRO_001',
    label: 'Scenario M1 ($10k + 0.01 Micro-Lot Parity, 11-Pair)',
    priority: 2, // Secondary preference if M2 has no passing candidate
    initialEquityUsd: 10000,
    minLotOverride: 0.01,
    lotStepOverride: 0.01,
    minLot: 0.01,
    lotStep: 0.01,
    excludeSymbols: null
  }),
  Object.freeze({
    id: 'M2_25K_NATIVE_010',
    label: 'Scenario M2 ($25k + 0.10 Native Trive .GK Lot, 11-Pair)',
    priority: 1, // Highest preference: native broker contract parity!
    initialEquityUsd: 25000,
    minLotOverride: null,
    lotStepOverride: null,
    minLot: 0.10,
    lotStep: 0.10,
    excludeSymbols: null
  })
]);

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function compactOos(wfaReport) {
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

/**
 * Deterministic Phase 4G Stage 3 winner selector:
 *   1. Keeps ONLY (Candidate x Scenario) rows that cleared ALL 7 Stage-2 Gates +
 *      ALL 6 Absolute Floors with 0 OOS kill-switch halts.
 *   2. Strictly prioritizes Scenario M2 ($25k + 0.10 native lot, priority=1) over
 *      Scenario M1 ($10k + 0.01 micro-lot, priority=2).
 *   3. Within the winning scenario tier, selects the single highest Continuous Score.
 *   4. Returns `null` if zero pairs qualify (guaranteeing 0 Holdout consumption).
 */
export function selectPhase4gStage3Winner(matrixRows = []) {
  const qualifiers = (matrixRows || []).filter((r) => (
    Boolean(r?.stage2Passed) &&
    Boolean(r?.absoluteFloorsPassed) &&
    Number(r?.candidateOos?.killSwitchFolds ?? 99) === 0
  ));
  if (!qualifiers.length) return null;

  qualifiers.sort((a, b) => {
    const prioDiff = Number(a.scenarioPriority ?? 99) - Number(b.scenarioPriority ?? 99);
    if (prioDiff !== 0) return prioDiff;
    const scoreDiff = Number(b.candidateOos?.continuousScore ?? -999) - Number(a.candidateOos?.continuousScore ?? -999);
    if (scoreDiff !== 0) return scoreDiff;
    return Number(b.candidateOos?.netR ?? -999) - Number(a.candidateOos?.netR ?? -999);
  });
  return qualifiers[0];
}

/**
 * Loads Gen-3 C2 Control + all registered Gen-4 shock-shield strategies descended
 * from Gen-3 C2 (`30e8d91a...`).
 */
export function resolvePhase4gCandidatePool(registry, {
  gen3Path = DEFAULT_GEN3_C2_PATH,
  gen3Key = DEFAULT_GEN3_C2_KEY,
  parentShaPrefix = '30e8d91a'
} = {}) {
  const pool = [];
  if (fs.existsSync(gen3Path)) {
    const src = fs.readFileSync(gen3Path, 'utf8');
    pool.push({
      role: 'CONTROL_GEN3_C2',
      slotLabel: 'Control (Gen-3 C2)',
      strategyKey: gen3Key,
      generation: 3,
      stagingFilePath: gen3Path,
      sourceCode: src,
      sha256: computeSourceSha256(src),
      changedDimensions: ['archetypePruning', 'frictionAndMacroGate']
    });
  }

  const gen4Recs = registry.listStrategies()
    .filter((r) => (
      Number(r.generation) === 4 &&
      String(r.parentSha256 || '').startsWith(parentShaPrefix) &&
      r.stagingFilePath &&
      fs.existsSync(r.stagingFilePath)
    ))
    .sort((a, b) => (a.createdAtUtc < b.createdAtUtc ? -1 : 1));

  gen4Recs.forEach((rec, idx) => {
    const src = fs.readFileSync(rec.stagingFilePath, 'utf8');
    pool.push({
      role: `GEN4_SLOT_${idx + 1}`,
      slotLabel: `Gen-4 Slot #${idx + 1}`,
      strategyKey: rec.strategyKey,
      generation: rec.generation,
      stagingFilePath: rec.stagingFilePath,
      sourceCode: src,
      sha256: computeSourceSha256(src),
      changedDimensions: Array.isArray(rec.changedDimensions) ? rec.changedDimensions : []
    });
  });

  return pool;
}

export async function runPhase4gShockShieldGate({
  baselinePath = DEFAULT_BASELINE_PATH,
  datasetPath = DEFAULT_DATASET_PATH,
  registryPath = DEFAULT_REGISTRY_PATH,
  blindedOutPath = DEFAULT_PHASE4G_OUT_PATH,
  scenarios = PHASE4G_SCENARIOS,
  candidatesOverride = null,
  skipHoldout = false,
  workerConcurrency = Math.min(6, Math.max(2, os.cpus().length - 1)),
  silent = false
} = {}) {
  const log = (...a) => { if (!silent) console.log(...a); };

  const baselineSource = fs.readFileSync(baselinePath, 'utf8');
  const baselineSha = computeSourceSha256(baselineSource);
  const rawDataset = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));

  const registry = createStrategyRegistry({ mode: 'file', filePath: registryPath });
  await ensureBaselineShadowMirror(registry, { baselinePath });

  const candidates = Array.isArray(candidatesOverride) && candidatesOverride.length
    ? candidatesOverride
    : resolvePhase4gCandidatePool(registry);

  if (candidates.length === 0) {
    throw new Error('PHASE4G_NO_CANDIDATES: no Gen-3 control or Gen-4 staged strategies found');
  }

  // Pre-verify AST security on every candidate before touching sandbox/WFA
  for (const c of candidates) {
    const ast = verifyStrategySourceAst(c.sourceCode);
    if (!ast.passed) {
      throw new Error(`PHASE4G_AST_FAILED (${c.strategyKey}): ${JSON.stringify(ast.violations.slice(0, 3))}`);
    }
    c.astStats = ast.stats;
  }

  log('================================================================================');
  log('🛡️  PHASE 4G — DUAL-SCENARIO STRIDE=1 SHOCK-SHIELD GATE (0 HOLDOUT IN STAGE 2)');
  log('================================================================================');
  log(`📦 Candidates (${candidates.length}): ${candidates.map((c) => `${c.slotLabel}=${c.strategyKey} [${c.sha256.slice(0, 8)}]`).join(' | ')}`);
  log(`🎯 Scenarios  (${scenarios.length}): ${scenarios.map((s) => `${s.id}($${s.initialEquityUsd}/${s.minLot}lot)`).join(' | ')}`);
  log(`🔐 Budget     : Holdout ${registry.getHoldoutBudgetStatus().remaining}/${registry.getHoldoutBudgetStatus().limit} remaining | Shadow slots ${registry.getShadowSlotUsage().activeTotal}/${registry.getShadowSlotUsage().maxConcurrentShadow}`);
  log(`⚙️  Workers    : ${workerConcurrency} parallel sandbox workers\n`);

  const baselineByScenarioId = new Map();
  const baselineSummaries = {};
  const matrixRows = [];
  const rawRunCache = new Map();
  let detectedHoldoutStartIso = null;

  for (const sc of scenarios) {
    log(`==================== ${sc.label} ====================`);
    const commonOpts = {
      folds: 4,
      embargoBars: 160,
      holdoutRatio: 0.20,
      warmupBars: 220,
      alreadyUtc: false,
      enforceTradingHours: true,
      evaluationStride: 1,
      initialEquityUsd: sc.initialEquityUsd,
      minLotOverride: sc.minLotOverride,
      lotStepOverride: sc.lotStepOverride,
      excludeSymbols: sc.excludeSymbols ? [...sc.excludeSymbols] : null,
      workerConcurrency,
      sandboxTimeoutMs: 500,
      runHoldout: false,
      runHoldoutOnly: false
    };

    // 1. Apples-to-apples locked Gen-0 Baseline benchmark (stride=1, runHoldout=false)
    const tB0 = Date.now();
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
    if (!detectedHoldoutStartIso && baseReport?.config?.holdoutStartIso) {
      detectedHoldoutStartIso = baseReport.config.holdoutStartIso;
    }
    const baseCompact = compactOos(baseReport);
    baselineByScenarioId.set(sc.id, { report: baseReport, compact: baseCompact, commonOpts });
    baselineSummaries[sc.id] = {
      scenarioId: sc.id,
      label: sc.label,
      initialEquityUsd: sc.initialEquityUsd,
      minLot: sc.minLot,
      lotStep: sc.lotStep,
      elapsedSeconds: round2((Date.now() - tB0) / 1000),
      baselineOos: baseCompact
    };
    log(`📊 Gen-0 Baseline (${round2((Date.now() - tB0) / 1000)}s): ${baseCompact.totalTrades} tr | Net ${baseCompact.netR}R | Exp ${baseCompact.expectancyR}R | PF ${baseCompact.profitFactor} | ChainedDD ${baseCompact.chainedMaxDrawdownPct}% | WorstFold ${baseCompact.worstFoldMaxDrawdownPct}% | Folds ${baseCompact.profitableFolds} | KS=${baseCompact.killSwitchFolds}`);

    // 2. Evaluate Gen-3 Control + all Gen-4 Shock-Shield Candidates (stride=1, full Stress 2x + 3x Perturbation, Holdout=false!)
    for (const cand of candidates) {
      const tC0 = Date.now();
      const candReport = await runPurgedWalkForwardValidation({
        candidateSource: cand.sourceCode,
        candlesBySymbol: rawDataset,
        realTickSpreadStats: rawDataset.realTickSpreadStats || {},
        options: {
          ...commonOpts,
          runStress2x: true,
          runPerturbation: true
        }
      });
      if (candReport.holdoutExecuted) {
        throw new Error(`BLINDING_VIOLATION: Holdout executed during Stage-2 screening (${sc.id} / ${cand.strategyKey})`);
      }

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
      const candCompact = compactOos(candReport);
      const elapsedSec = round2((Date.now() - tC0) / 1000);

      const perFold = (candReport.folds || []).map((f) => ({
        fold: f.fold,
        oosStart: f.oosWindow?.start?.slice(0, 10) || null,
        oosEnd: f.oosWindow?.end?.slice(0, 10) || null,
        trades: f.oosTrades,
        netR: round2(f.oosNetR),
        expectancyR: round3(f.oosExpectancyR),
        profitFactor: round2(f.oosProfitFactor),
        maxDrawdownPct: round2(f.oosMaxDrawdownPct),
        killSwitchTripped: Boolean(f.oosKillSwitchTripped)
      }));

      const stress2x = candReport.stress2x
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

      const perturbation = candReport.perturbation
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
      const row = {
        scenarioId: sc.id,
        scenarioLabel: sc.label,
        scenarioPriority: sc.priority,
        initialEquityUsd: sc.initialEquityUsd,
        minLot: sc.minLot,
        lotStep: sc.lotStep,
        role: cand.role,
        slotLabel: cand.slotLabel,
        strategyKey: cand.strategyKey,
        generation: cand.generation,
        sha256: cand.sha256,
        changedDimensions: cand.changedDimensions,
        elapsedSeconds: elapsedSec,
        candidateOos: candCompact,
        perFold,
        stress2x,
        perturbation,
        dualDrawdown: attribution.dualDrawdown,
        byArchetype: attribution.byArchetype,
        stage2Passed,
        absoluteFloorsPassed: Boolean(absFloors.passed),
        verdict: stage2Judge.verdict,
        passedGates: stage2Judge.passedGates,
        totalGates: stage2Judge.totalGates,
        maxAllowedDDPct: absFloors.maxAllowedDDPct,
        gates: stage2Judge.gates.map((g) => ({ name: g.name, passed: g.passed, detail: g.detail })),
        absoluteFloorChecks: absFloors.checks.map((ck) => ({ code: ck.code, passed: ck.passed, detail: ck.detail })),
        failureReasons: [...stage2Judge.failureReasons]
      };

      matrixRows.push(row);
      rawRunCache.set(`${sc.id}::${cand.strategyKey}`, { sc, cand, commonOpts, stage2Judge, candReport });

      const pStr = perturbation
        ? `${perturbation.survivalCount}/${perturbation.totalRuns} (${perturbation.runs.map((r) => `${r.scenario}:${r.netR}R/KS${r.killSwitchTrippedFolds}`).join(', ')})`
        : 'n/a';
      log(`   • ${cand.slotLabel} [${cand.sha256.slice(0, 8)}] (${elapsedSec}s) -> ${stage2Judge.verdict} (${stage2Judge.passedGates}/${stage2Judge.totalGates}, Floors=${absFloors.passed ? '6/6' : 'FAIL'})`);
      log(`     OOS: ${candCompact.totalTrades} tr | Net ${candCompact.netR}R | Exp ${candCompact.expectancyR}R | PF ${candCompact.profitFactor} | Sharpe ${candCompact.sharpeRatio} | Score ${candCompact.continuousScore} | ChainedDD ${candCompact.chainedMaxDrawdownPct}% | WorstFold ${candCompact.worstFoldMaxDrawdownPct}% | Folds ${candCompact.profitableFolds} | KS=${candCompact.killSwitchFolds}`);
      log(`     Stress2x: ${stress2x ? `${stress2x.netR}R / PF ${stress2x.profitFactor} / DD ${stress2x.chainedMaxDrawdownPct}% / KS=${stress2x.killSwitchTrippedFolds} / Surv=${stress2x.survived}` : 'n/a'}`);
      log(`     Perturb : ${pStr}`);
      if (stage2Judge.failureReasons.length) {
        log(`     Fails   : ${stage2Judge.failureReasons.slice(0, 3).join(' | ')}`);
      }
    }
    log('');
  }

  // Persist strictly blinded dual-scenario audit artifact (ZERO Holdout keys/dates/metrics!)
  const blindedArtifact = {
    schemaVersion: '1.0',
    blindedScope: {
      evaluationStride: 1,
      folds: 4,
      embargoBars: 160,
      warmupBars: 220,
      trailingReserveExcluded: true
    },
    baseline: {
      strategyKey: BASELINE_MIRROR_KEY,
      sha256: baselineSha,
      byScenario: baselineSummaries
    },
    candidates: candidates.map((c) => ({
      role: c.role,
      slotLabel: c.slotLabel,
      strategyKey: c.strategyKey,
      generation: c.generation,
      sha256: c.sha256,
      changedDimensions: c.changedDimensions,
      astStats: c.astStats
    })),
    matrix: matrixRows
  };

  assertNoHoldoutLeakage(blindedArtifact, { holdoutStartIso: detectedHoldoutStartIso });
  fs.mkdirSync(path.dirname(blindedOutPath), { recursive: true });
  fs.writeFileSync(blindedOutPath, JSON.stringify(blindedArtifact, null, 2), 'utf8');
  log(`[FIREWALL] assertNoHoldoutLeakage PASS -> Saved blinded matrix: ${path.relative(ROOT, blindedOutPath)}`);

  // Update screeningSummary in registry for Gen-4 candidates (strictly Pre-Holdout!)
  for (const cand of candidates.filter((c) => c.generation === 4)) {
    const candRows = matrixRows.filter((r) => r.strategyKey === cand.strategyKey);
    const bestRow = candRows.slice().sort((a, b) => (b.passedGates - a.passedGates) || (b.candidateOos.continuousScore - a.candidateOos.continuousScore))[0];
    if (bestRow && !bestRow.stage2Passed && registry.getStrategy(cand.strategyKey)) {
      await registry.transitionState(cand.strategyKey, 'REJECTED_STAGE2_ABSOLUTE_FLOOR', {
        screeningSummary: {
          bestScenarioId: bestRow.scenarioId,
          passedGates: bestRow.passedGates,
          totalGates: bestRow.totalGates,
          verdict: bestRow.verdict,
          oosTrades: bestRow.candidateOos.totalTrades,
          oosNetR: bestRow.candidateOos.netR,
          oosExpectancyR: bestRow.candidateOos.expectancyR,
          oosProfitFactor: bestRow.candidateOos.profitFactor,
          oosSharpeRatio: bestRow.candidateOos.sharpeRatio,
          oosRiskAdjustedScore: bestRow.candidateOos.continuousScore,
          chainedMaxDrawdownPct: bestRow.candidateOos.chainedMaxDrawdownPct,
          worstFoldMaxDrawdownPct: bestRow.candidateOos.worstFoldMaxDrawdownPct,
          profitableFolds: bestRow.candidateOos.profitableFolds,
          stress2xSurvived: Boolean(bestRow.stress2x?.survived),
          perturbationSurvivalPct: Number(bestRow.perturbation?.survivalPct || 0)
        },
        llmFeedbackSummary: `Phase 4G stride=1 dual-scenario audit: best ${bestRow.scenarioId} (${bestRow.passedGates}/${bestRow.totalGates} gates, DD ${bestRow.candidateOos.chainedMaxDrawdownPct}%/${bestRow.candidateOos.worstFoldMaxDrawdownPct}%)`,
        note: `Phase 4G Stage-2 dual-scenario screening (${bestRow.scenarioId})`
      });
    }
  }

  // -------------------------------------------------------------------------
  // STEP 4: Conditional 1x Stage 3 Sealed Holdout -> SHADOW Promotion
  // -------------------------------------------------------------------------
  const winner = selectPhase4gStage3Winner(matrixRows);
  let stage3Outcome = {
    executed: false,
    winnerStrategyKey: null,
    winnerScenarioId: null,
    verdict: 'NOT_TRIGGERED_ZERO_STAGE2_QUALIFIERS',
    promotedToShadow: false,
    deploymentProfile: null,
    holdoutBudgetRemaining: registry.getHoldoutBudgetStatus().remaining,
    holdoutBudgetLimit: registry.getHoldoutBudgetStatus().limit,
    sealedAuditAdminOnly: null,
    adminDigest: null
  };

  if (winner && !skipHoldout) {
    log('\n================================================================================');
    log(`🔐 STAGE 3 SEALED HOLDOUT (1x MAX) TRIGGERED FOR: ${winner.slotLabel} (${winner.strategyKey}) on ${winner.scenarioLabel}`);
    log('================================================================================');
    const pack = rawRunCache.get(`${winner.scenarioId}::${winner.strategyKey}`);
    const budgetAfter = await registry.consumeHoldoutBudget({
      strategyKey: winner.strategyKey,
      actor: `phase4gShockShieldGate:${winner.scenarioId}`
    });

    const holdoutReport = await runPurgedWalkForwardValidation({
      candidateSource: pack.cand.sourceCode,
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
    const deploymentProfile = {
      scenarioId: winner.scenarioId,
      initialEquityUsd: winner.initialEquityUsd,
      minLot: winner.minLot,
      lotStep: winner.lotStep,
      excludeSymbols: []
    };
    const screeningSummary = {
      scenarioId: winner.scenarioId,
      initialEquityUsd: winner.initialEquityUsd,
      minLot: winner.minLot,
      lotStep: winner.lotStep,
      passedGates: winner.passedGates,
      totalGates: winner.totalGates,
      verdict: winner.verdict,
      oosTrades: winner.candidateOos.totalTrades,
      oosNetR: winner.candidateOos.netR,
      oosExpectancyR: winner.candidateOos.expectancyR,
      oosProfitFactor: winner.candidateOos.profitFactor,
      oosSharpeRatio: winner.candidateOos.sharpeRatio,
      oosRiskAdjustedScore: winner.candidateOos.continuousScore,
      chainedMaxDrawdownPct: winner.candidateOos.chainedMaxDrawdownPct,
      worstFoldMaxDrawdownPct: winner.candidateOos.worstFoldMaxDrawdownPct,
      profitableFolds: winner.candidateOos.profitableFolds,
      stress2xSurvived: Boolean(winner.stress2x?.survived),
      perturbationSurvivalPct: Number(winner.perturbation?.survivalPct || 0)
    };

    if (sealedJudge.passed) {
      await ensureBaselineShadowMirror(registry, { baselinePath });
      await registry.transitionState(winner.strategyKey, 'SHADOW', {
        screeningSummary,
        deploymentProfile,
        sealedAudit: { ...sealedJudge.sealedAudit, ...deploymentProfile },
        note: `Phase 4G Stage 3 Sealed Holdout PASS (${winner.scenarioId}) -> Promoted strictly to SHADOW (Slot 2 of 3; zero LIVE)`
      });
      const rec = registry.getStrategy(winner.strategyKey);
      const adminDigest = formatShadowPromotionDigest({
        candidateKey: winner.strategyKey,
        hypothesis: `${rec?.hypothesis || ''} [Profile: ${winner.scenarioLabel}]`,
        changedDimensions: winner.changedDimensions,
        stage2Scorecard: pack.stage2Judge,
        sealedJudge,
        holdoutBudgetStatus: budgetAfter
      });
      log(`🏆 STAGE 3 SEALED HOLDOUT: PASS -> PROMOTED TO SHADOW (Slot ${registry.getShadowSlotUsage().activeTotal}/${registry.getShadowSlotUsage().maxConcurrentShadow})!`);
      log(`   Profile     : ${JSON.stringify(deploymentProfile)}`);
      log(`   Sealed Audit: ${JSON.stringify(sealedJudge.sealedAudit)}`);
      log(`   Holdout Bgt : ${budgetAfter.remaining}/${budgetAfter.limit}`);
      stage3Outcome = {
        executed: true,
        winnerStrategyKey: winner.strategyKey,
        winnerScenarioId: winner.scenarioId,
        verdict: 'PROMOTE_TO_SHADOW',
        promotedToShadow: true,
        deploymentProfile,
        holdoutBudgetRemaining: budgetAfter.remaining,
        holdoutBudgetLimit: budgetAfter.limit,
        sealedAuditAdminOnly: sealedJudge.sealedAudit,
        adminDigest
      };
    } else {
      await registry.transitionState(winner.strategyKey, 'REJECTED_AT_SEALED_GATE', {
        screeningSummary,
        deploymentProfile,
        sealedAudit: { ...sealedJudge.sealedAudit, ...deploymentProfile }
      });
      log(`🛑 STAGE 3 SEALED HOLDOUT: REJECTED_AT_SEALED_GATE (opaque to LLM; _sealedAdminOnly isolated)`);
      log(`   Admin Audit : ${JSON.stringify(sealedJudge.sealedAudit)}`);
      log(`   Holdout Bgt : ${budgetAfter.remaining}/${budgetAfter.limit}`);
      stage3Outcome = {
        executed: true,
        winnerStrategyKey: winner.strategyKey,
        winnerScenarioId: winner.scenarioId,
        verdict: 'REJECTED_AT_SEALED_GATE',
        promotedToShadow: false,
        deploymentProfile,
        holdoutBudgetRemaining: budgetAfter.remaining,
        holdoutBudgetLimit: budgetAfter.limit,
        sealedAuditAdminOnly: sealedJudge.sealedAudit,
        adminDigest: null
      };
    }
  } else {
    // Report closest residual gap cleanly without touching Holdout
    const ranked = matrixRows.slice().sort((a, b) => (
      (b.passedGates - a.passedGates) ||
      (a.candidateOos.worstFoldMaxDrawdownPct - b.candidateOos.worstFoldMaxDrawdownPct) ||
      (b.candidateOos.continuousScore - a.candidateOos.continuousScore)
    ));
    const closest = ranked[0];
    log('\n================================================================================');
    log(`🛡️  STAGE 3 SEALED HOLDOUT NOT TRIGGERED (0/${matrixRows.length} pairs cleared all 7 Stage-2 gates; Holdout Budget ${registry.getHoldoutBudgetStatus().remaining}/${registry.getHoldoutBudgetStatus().limit} untouched)`);
    if (closest) {
      log(`   Closest Pair: ${closest.slotLabel} (${closest.strategyKey}) on ${closest.scenarioId} -> ${closest.passedGates}/${closest.totalGates} gates | Net ${closest.candidateOos.netR}R | PF ${closest.candidateOos.profitFactor} | ChainedDD ${closest.candidateOos.chainedMaxDrawdownPct}% | WorstFold ${closest.candidateOos.worstFoldMaxDrawdownPct}% | Folds ${closest.candidateOos.profitableFolds} | KS=${closest.candidateOos.killSwitchFolds}`);
      log(`   Residual Gap: ${closest.failureReasons.join(' | ')}`);
    }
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
  runPhase4gShockShieldGate({ skipHoldout }).catch((err) => {
    console.error(`\n❌ [Phase 4G Shock-Shield Gate] ${err.message}`);
    process.exit(1);
  });
}
