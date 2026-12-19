/**
 * ============================================================================
 * run_phase4i_gen5_closure_gate.mjs — Phase 4I Step 3C: Gen-5 Closure Gate
 * Full-Resolution (stride=1) Dual-Scenario Audit & Conditional 1x Stage 3 Holdout
 * ============================================================================
 * Evaluates all 3 newly staged Gen-5 candidates (parent `ae75eaa7`, Gen 5) plus
 * `ae75eaa7` (Gen-4 Control) and apples-to-apples locked Gen-0 Baselines at
 * full-resolution `stride=1` (`runHoldout: false`) across:
 *   • Scenario M2-exNAS: $25,000 + 0.10 Native Trive .GK Lot, ex-NAS100 (Priority 1)
 *   • Scenario M1-exNAS: $10,000 + 0.01 Micro-Lot Parity, ex-NAS100     (Priority 2)
 *
 * Hard Zero-Trust & Holdout Budget Invariants:
 *   • ALL Stage-2 matrix runs execute at stride=1 with `runHoldout: false`.
 *   • Blinded matrix (`data/phase4i_gen5_closure_audit_blinded.json`) is checked
 *     via `assertNoHoldoutLeakage()` before disk write.
 *   • Stage 3 Sealed Holdout fires AT MOST ONCE (10/10 -> 9/10) ONLY if a pair
 *     clears ALL 7/7 Stage-2 Gates + ALL 6 Absolute Floors with 0 IS/OOS/Stress/
 *     Perturb violations and <= 4.50% Chained & Worst-Fold DD.
 *   • Maximum automated promotion state is `SHADOW` (Slot 2 of 3; ZERO LIVE!).
 * ============================================================================
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';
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
export const DEFAULT_STAGING_DIR = path.join(ROOT, 'src/strategies/staging');
export const DEFAULT_DATASET_PATH = path.join(ROOT, 'data/mt5_history_3y_mixed.json');
export const DEFAULT_REGISTRY_PATH = path.join(ROOT, 'data/evolution_registry.json');
export const DEFAULT_PHASE4I_GATE_OUT_PATH = path.join(ROOT, 'data/phase4i_gen5_closure_audit_blinded.json');
export const CONTROL_GEN4_SHA_PREFIX = 'ae75eaa7';

export const PHASE4I_SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'M2_25K_NATIVE_010_EX_NAS100',
    label: 'Scenario M2-exNAS ($25k + 0.10 Native Trive .GK Lot, Ex-NAS100 10-Pair)',
    priority: 1, // Highest priority: native Trive 0.10 contract parity
    initialEquityUsd: 25000,
    minLotOverride: null,
    lotStepOverride: null,
    minLot: 0.10,
    lotStep: 0.10,
    excludeSymbols: Object.freeze(['NAS100'])
  }),
  Object.freeze({
    id: 'M1_10K_MICRO_001_EX_NAS100',
    label: 'Scenario M1-exNAS ($10k + 0.01 Micro-Lot, Ex-NAS100 10-Pair)',
    priority: 2,
    initialEquityUsd: 10000,
    minLotOverride: 0.01,
    lotStepOverride: 0.01,
    minLot: 0.01,
    lotStep: 0.01,
    excludeSymbols: Object.freeze(['NAS100'])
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
  const fullIsViolations = (wfaReport?.riskViolations || []).filter((v) => v?.scope === 'FULL_IS').length;
  const oosViolations = (wfaReport?.riskViolations || []).filter((v) => v?.scope !== 'FULL_IS').length;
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
    fullIsMaxDrawdownPct: round2(wfaReport?.fullInSample?.maxDrawdownPct || 0),
    minTradesInFold: Number(wfaReport?.minTradesInFold || 0),
    profitableFolds: wfaReport?.profitableFolds || '0/0',
    profitableFoldRatio: Number(wfaReport?.profitableFoldRatio || 0),
    killSwitchFolds: (wfaReport?.folds || []).filter((f) => Boolean(f.oosKillSwitchTripped)).length,
    fullIsViolationsCount: fullIsViolations,
    oosViolationsCount: oosViolations,
    riskViolationsCount: Number(wfaReport?.riskViolationsCount || 0),
    continuousScore: computeRiskAdjustedScore(oos)
  };
}

/**
 * Resolves the Gen-4 control (`ae75eaa7`) and the latest 3 Gen-5 candidates
 * whose parent is `ae75eaa7` (or explicitly specified SHA prefixes).
 */
export function resolvePhase4iCandidates({
  registry,
  stagingDir = DEFAULT_STAGING_DIR,
  controlShaPrefix = CONTROL_GEN4_SHA_PREFIX,
  explicitGen5Shas = null
}) {
  const stagingFiles = fs.existsSync(stagingDir)
    ? fs.readdirSync(stagingDir).filter((f) => f.endsWith('.strategy.js')).map((f) => path.join(stagingDir, f))
    : [];

  const fileBySha = new Map();
  for (const fp of stagingFiles) {
    const src = fs.readFileSync(fp, 'utf8');
    fileBySha.set(computeSourceSha256(src), { filePath: fp, sourceCode: src });
  }

  const allReg = registry.listStrategies();
  const findByShaPrefix = (prefix) => {
    for (const [sha, info] of fileBySha.entries()) {
      if (sha.startsWith(prefix)) {
        const regRec = allReg.find((r) => String(r.sha256 || '').startsWith(prefix));
        return { sha, info, regRec };
      }
    }
    return null;
  };

  const ctrl = findByShaPrefix(controlShaPrefix);
  if (!ctrl || !ctrl.regRec) {
    throw new Error(`PHASE4I_CONTROL_MISSING: unable to resolve Gen-4 control "${controlShaPrefix}"`);
  }

  let gen5Records;
  if (Array.isArray(explicitGen5Shas) && explicitGen5Shas.length > 0) {
    gen5Records = explicitGen5Shas.map((p) => {
      const m = findByShaPrefix(p);
      if (!m || !m.regRec) throw new Error(`PHASE4I_GEN5_MISSING: no candidate matching SHA "${p}"`);
      return m;
    });
  } else {
    const matching = allReg
      .filter((r) => (
        Number(r.generation) === 5 &&
        String(r.parentSha256 || '').startsWith(controlShaPrefix) &&
        fileBySha.has(r.sha256)
      ))
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    // Take the latest 3 distinct Gen-5 candidates generated from ae75eaa7
    const latest = matching.slice(-3);
    gen5Records = latest.map((regRec) => ({
      sha: regRec.sha256,
      info: fileBySha.get(regRec.sha256),
      regRec
    }));
  }

  if (!gen5Records.length) {
    throw new Error(`PHASE4I_NO_GEN5_CANDIDATES: zero staged Gen-5 candidates found with parent SHA "${controlShaPrefix}"`);
  }

  const resolved = [
    {
      role: 'CONTROL_GEN4_AE75',
      slotLabel: 'Gen-4 Control (ae75eaa7)',
      isControl: true,
      strategyKey: ctrl.regRec.strategyKey,
      generation: Number(ctrl.regRec.generation ?? 4),
      parentStrategyId: ctrl.regRec.parentStrategyId || null,
      parentSha256: ctrl.regRec.parentSha256 || null,
      lineagePath: Array.isArray(ctrl.regRec.lineagePath) ? ctrl.regRec.lineagePath.slice() : null,
      stagingFilePath: ctrl.info.filePath,
      sourceCode: ctrl.info.sourceCode,
      sha256: ctrl.sha,
      changedDimensions: Array.isArray(ctrl.regRec.changedDimensions) ? ctrl.regRec.changedDimensions : []
    }
  ];

  gen5Records.forEach((m, idx) => {
    const dims = Array.isArray(m.regRec.changedDimensions) ? m.regRec.changedDimensions : [];
    resolved.push({
      role: `GEN5_SLOT_${idx + 1}`,
      slotLabel: `Gen-5 Slot #${idx + 1} (${dims.join('+') || 'mutation'})`,
      isControl: false,
      strategyKey: m.regRec.strategyKey,
      generation: Number(m.regRec.generation ?? 5),
      parentStrategyId: m.regRec.parentStrategyId || null,
      parentSha256: m.regRec.parentSha256 || null,
      lineagePath: Array.isArray(m.regRec.lineagePath) ? m.regRec.lineagePath.slice() : null,
      stagingFilePath: m.info.filePath,
      sourceCode: m.info.sourceCode,
      sha256: m.sha,
      changedDimensions: dims
    });
  });

  return resolved;
}

/**
 * Deterministic Phase 4I Stage 3 winner selector (AT MOST 1 Stage 3 evaluation):
 *   1. Keeps ONLY pairs passing ALL 7/7 Stage-2 Gates + ALL 6 Absolute Floors
 *      with 0 IS/OOS riskViolationsCount, 0 OOS/Stress/Perturb kill-switch halts,
 *      and both Chained DD & Worst-Fold DD <= 4.50%.
 *   2. Prioritizes M2-exNAS ($25k + 0.10 native lot, priority=1) over
 *      M1-exNAS ($10k + 0.01 micro-lot, priority=2).
 *   3. Tie-breaks by highest Continuous Score, then highest Net R.
 *   4. Returns `null` if zero pairs qualify (preserving 10/10 Holdout budget).
 */
export function selectPhase4iStage3Winner(matrixRows = []) {
  const maxDdCap = HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT; // 4.50%
  const qualifiers = (matrixRows || []).filter((r) => (
    !r?.isControl &&
    Boolean(r?.stage2Passed) &&
    Boolean(r?.absoluteFloorsPassed) &&
    Number(r?.passedGates || 0) >= Number(r?.totalGates || 7) &&
    Number(r?.candidateOos?.riskViolationsCount ?? 99) === 0 &&
    Number(r?.candidateOos?.killSwitchFolds ?? 99) === 0 &&
    Number(r?.stress2x?.killSwitchTrippedFolds ?? 99) === 0 &&
    (r?.perturbation?.runs || []).every((pr) => Number(pr.killSwitchTrippedFolds ?? 0) === 0) &&
    Number(r?.candidateOos?.chainedMaxDrawdownPct ?? 99) <= maxDdCap &&
    Number(r?.candidateOos?.worstFoldMaxDrawdownPct ?? 99) <= maxDdCap
  ));
  if (!qualifiers.length) return null;

  qualifiers.sort((a, b) => {
    const pDiff = Number(a.scenarioPriority ?? 99) - Number(b.scenarioPriority ?? 99);
    if (pDiff !== 0) return pDiff;
    const sDiff = Number(b.candidateOos?.continuousScore ?? -999) - Number(a.candidateOos?.continuousScore ?? -999);
    if (sDiff !== 0) return sDiff;
    return Number(b.candidateOos?.netR ?? -999) - Number(a.candidateOos?.netR ?? -999);
  });
  return qualifiers[0];
}

export async function runPhase4iGen5ClosureGate({
  baselinePath = DEFAULT_BASELINE_PATH,
  stagingDir = DEFAULT_STAGING_DIR,
  datasetPath = DEFAULT_DATASET_PATH,
  registryPath = DEFAULT_REGISTRY_PATH,
  blindedOutPath = DEFAULT_PHASE4I_GATE_OUT_PATH,
  scenarios = PHASE4I_SCENARIOS,
  explicitGen5Shas = null,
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

  const candidates = resolvePhase4iCandidates({ registry, stagingDir, explicitGen5Shas });
  for (const c of candidates) {
    const ast = verifyStrategySourceAst(c.sourceCode);
    if (!ast.passed) {
      throw new Error(`PHASE4I_AST_FAILED (${c.strategyKey}): ${JSON.stringify(ast.violations.slice(0, 3))}`);
    }
    c.astStats = ast.stats;
  }

  log('================================================================================');
  log('🎯 PHASE 4I STEP 3C — GEN-5 CLOSURE STRIDE=1 AUDIT & CONDITIONAL 1x HOLDOUT GATE');
  log('================================================================================');
  log(`📦 Candidates (${candidates.length}): ${candidates.map((c) => `${c.slotLabel} [${c.sha256.slice(0, 8)}]`).join(' | ')}`);
  log(`🌐 Sleeves    (${scenarios.length}): ${scenarios.map((s) => `${s.id}($${s.initialEquityUsd}/${s.minLot}lot, ex-NAS100)`).join(' | ')}`);
  log(`🔐 Budget     : Holdout ${registry.getHoldoutBudgetStatus().remaining}/${registry.getHoldoutBudgetStatus().limit} remaining | Shadow slots ${registry.getShadowSlotUsage().activeTotal}/${registry.getShadowSlotUsage().maxConcurrentShadow}`);
  log(`⚙️  Workers    : ${workerConcurrency} parallel sandbox workers | Rollback DD Cap: ${HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT}%\n`);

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
      excludeSymbols: [...sc.excludeSymbols],
      workerConcurrency,
      sandboxTimeoutMs: 500,
      runHoldout: false,
      runHoldoutOnly: false
    };

    const tB0 = Date.now();
    const baseReport = await runPurgedWalkForwardValidation({
      candidateSource: baselineSource,
      candlesBySymbol: rawDataset,
      realTickSpreadStats: rawDataset.realTickSpreadStats || {},
      options: { ...commonOpts, runStress2x: false, runPerturbation: false }
    });
    if (!detectedHoldoutStartIso && baseReport?.config?.holdoutStartIso) {
      detectedHoldoutStartIso = baseReport.config.holdoutStartIso;
    }
    const baseCompact = compactOos(baseReport);
    baselineSummaries[sc.id] = {
      scenarioId: sc.id,
      label: sc.label,
      initialEquityUsd: sc.initialEquityUsd,
      minLot: sc.minLot,
      lotStep: sc.lotStep,
      excludeSymbols: [...sc.excludeSymbols],
      activeSymbolsCount: (baseReport.config?.activeSymbols || []).length,
      elapsedSeconds: round2((Date.now() - tB0) / 1000),
      baselineOos: baseCompact
    };
    log(`📊 Gen-0 Baseline (${round2((Date.now() - tB0) / 1000)}s): ${baseCompact.totalTrades} tr | Net ${baseCompact.netR}R | Exp ${baseCompact.expectancyR}R | PF ${baseCompact.profitFactor} | ChainedDD ${baseCompact.chainedMaxDrawdownPct}% | WorstFold ${baseCompact.worstFoldMaxDrawdownPct}% | Folds ${baseCompact.profitableFolds} | Viol=${baseCompact.riskViolationsCount}`);

    for (const cand of candidates) {
      const tC0 = Date.now();
      const candReport = await runPurgedWalkForwardValidation({
        candidateSource: cand.sourceCode,
        candlesBySymbol: rawDataset,
        realTickSpreadStats: rawDataset.realTickSpreadStats || {},
        options: { ...commonOpts, runStress2x: true, runPerturbation: true }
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
        excludeSymbols: [...sc.excludeSymbols],
        role: cand.role,
        slotLabel: cand.slotLabel,
        isControl: Boolean(cand.isControl),
        strategyKey: cand.strategyKey,
        generation: cand.generation,
        lineagePath: cand.lineagePath,
        sha256: cand.sha256,
        changedDimensions: cand.changedDimensions,
        elapsedSeconds: elapsedSec,
        candidateOos: candCompact,
        perFold,
        stress2x,
        perturbation,
        dualDrawdown: attribution.dualDrawdown,
        bySymbol: attribution.bySymbol,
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
      log(`   • ${cand.slotLabel} [${cand.sha256.slice(0, 8)}] (${elapsedSec}s) -> ${stage2Judge.verdict} (${stage2Judge.passedGates}/${stage2Judge.totalGates}, Floors=${absFloors.passed ? '6/6 PASS' : 'FAIL'})`);
      log(`     OOS     : ${candCompact.totalTrades} tr | Net ${candCompact.netR}R | Exp ${candCompact.expectancyR}R | PF ${candCompact.profitFactor} | Sharpe ${candCompact.sharpeRatio} | Score ${candCompact.continuousScore} | ChainedDD ${candCompact.chainedMaxDrawdownPct}% | WorstFold ${candCompact.worstFoldMaxDrawdownPct}% | Folds ${candCompact.profitableFolds} | IS_Viol=${candCompact.fullIsViolationsCount} | OOS_Viol=${candCompact.oosViolationsCount}`);
      log(`     Stress2x: ${stress2x ? `${stress2x.netR}R / PF ${stress2x.profitFactor} / DD ${stress2x.chainedMaxDrawdownPct}% / KS=${stress2x.killSwitchTrippedFolds} / Surv=${stress2x.survived}` : 'n/a'}`);
      log(`     Perturb : ${pStr}`);
      if (stage2Judge.failureReasons.length) {
        log(`     Fails   : ${stage2Judge.failureReasons.slice(0, 4).join(' | ')}`);
      }
    }
    log('');
  }

  // Persist strictly Holdout-blinded matrix artifact (ZERO Holdout keys/dates/metrics!)
  const blindedArtifact = {
    schema: 'PHASE4I_GEN5_CLOSURE_BLINDED_AUDIT',
    schemaVersion: '1.0',
    blindedScope: {
      evaluationStride: 1,
      folds: 4,
      embargoBars: 160,
      warmupBars: 220,
      excludeSymbols: ['NAS100'],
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
      isControl: Boolean(c.isControl),
      strategyKey: c.strategyKey,
      generation: c.generation,
      parentStrategyId: c.parentStrategyId,
      parentSha256: c.parentSha256,
      sha256: c.sha256,
      lineagePath: c.lineagePath,
      changedDimensions: c.changedDimensions,
      astStats: c.astStats
    })),
    matrix: matrixRows
  };

  assertNoHoldoutLeakage(blindedArtifact, { holdoutStartIso: detectedHoldoutStartIso });
  fs.mkdirSync(path.dirname(blindedOutPath), { recursive: true });
  fs.writeFileSync(blindedOutPath, JSON.stringify(blindedArtifact, null, 2), 'utf8');
  log(`[FIREWALL] assertNoHoldoutLeakage PASS -> Saved blinded matrix: ${path.relative(ROOT, blindedOutPath)}`);

  // -------------------------------------------------------------------------
  // STEP 3C.2: Conditional 1x Stage 3 Sealed Holdout -> Slot 2 SHADOW
  // -------------------------------------------------------------------------
  const winner = selectPhase4iStage3Winner(matrixRows);
  let stage3Outcome = {
    executed: false,
    winnerStrategyKey: null,
    winnerSha256: null,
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
    log(`🔐 STAGE 3 SEALED HOLDOUT (1x MAX) TRIGGERED FOR: ${winner.slotLabel} (${winner.strategyKey} [${winner.sha256.slice(0, 8)}]) on ${winner.scenarioLabel}`);
    log('================================================================================');
    const pack = rawRunCache.get(`${winner.scenarioId}::${winner.strategyKey}`);
    const budgetAfter = await registry.consumeHoldoutBudget({
      strategyKey: winner.strategyKey,
      actor: `phase4iGen5ClosureGate:${winner.scenarioId}`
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
    const holdoutTrades = Number(holdoutReport?.holdout?.totalTrades || 0);
    const holdoutExpR = holdoutTrades > 0
      ? round3(Number(holdoutReport?.holdout?.netR || 0) / holdoutTrades)
      : round3(holdoutReport?.holdout?.expectancyR || 0);
    const deploymentProfile = {
      scenarioId: winner.scenarioId,
      initialEquityUsd: winner.initialEquityUsd,
      minLot: winner.minLot,
      lotStep: winner.lotStep,
      excludeSymbols: [...winner.excludeSymbols]
    };
    const screeningSummary = {
      scenarioId: winner.scenarioId,
      initialEquityUsd: winner.initialEquityUsd,
      minLot: winner.minLot,
      lotStep: winner.lotStep,
      excludeSymbols: [...winner.excludeSymbols],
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
    const sealedAuditFull = {
      ...sealedJudge.sealedAudit,
      expectancyR: holdoutExpR,
      ...deploymentProfile
    };

    if (sealedJudge.passed) {
      await ensureBaselineShadowMirror(registry, { baselinePath });
      await registry.transitionState(winner.strategyKey, 'SHADOW', {
        screeningSummary,
        deploymentProfile,
        sealedAudit: sealedAuditFull,
        note: `Phase 4I Stage 3 Sealed Holdout PASS (${winner.scenarioId}) -> Promoted strictly to SHADOW (Slot 2 of 3; zero LIVE)`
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
      log(`🏆 STAGE 3 SEALED HOLDOUT: PASS (8/8) -> PROMOTED TO SHADOW (Slot ${registry.getShadowSlotUsage().activeTotal}/${registry.getShadowSlotUsage().maxConcurrentShadow})!`);
      log(`   Profile     : ${JSON.stringify(deploymentProfile)}`);
      log(`   Sealed Audit: ${JSON.stringify(sealedAuditFull)}`);
      log(`   Holdout Bgt : ${budgetAfter.remaining}/${budgetAfter.limit}`);
      stage3Outcome = {
        executed: true,
        winnerStrategyKey: winner.strategyKey,
        winnerSha256: winner.sha256,
        winnerScenarioId: winner.scenarioId,
        verdict: 'PROMOTE_TO_SHADOW',
        promotedToShadow: true,
        deploymentProfile,
        holdoutBudgetRemaining: budgetAfter.remaining,
        holdoutBudgetLimit: budgetAfter.limit,
        sealedAuditAdminOnly: sealedAuditFull,
        adminDigest
      };
    } else {
      await registry.transitionState(winner.strategyKey, 'REJECTED_AT_SEALED_GATE', {
        screeningSummary,
        deploymentProfile,
        sealedAudit: sealedAuditFull
      });
      log(`🛑 STAGE 3 SEALED HOLDOUT: REJECTED_AT_SEALED_GATE (opaque to LLM; _sealedAdminOnly isolated)`);
      log(`   Admin Audit : ${JSON.stringify(sealedAuditFull)}`);
      log(`   Holdout Bgt : ${budgetAfter.remaining}/${budgetAfter.limit}`);
      stage3Outcome = {
        executed: true,
        winnerStrategyKey: winner.strategyKey,
        winnerSha256: winner.sha256,
        winnerScenarioId: winner.scenarioId,
        verdict: 'REJECTED_AT_SEALED_GATE',
        promotedToShadow: false,
        deploymentProfile,
        holdoutBudgetRemaining: budgetAfter.remaining,
        holdoutBudgetLimit: budgetAfter.limit,
        sealedAuditAdminOnly: sealedAuditFull,
        adminDigest: null
      };
    }
  } else {
    log('\n================================================================================');
    log(`🛡️  STAGE 3 SEALED HOLDOUT NOT TRIGGERED (0 Gen-5 pairs cleared all 7/7 Stage-2 gates + 6 floors + 0 violations; Holdout Budget ${registry.getHoldoutBudgetStatus().remaining}/${registry.getHoldoutBudgetStatus().limit} untouched)`);
    for (const sc of scenarios) {
      const scRows = matrixRows
        .filter((r) => r.scenarioId === sc.id && !r.isControl)
        .sort((a, b) => (
          (b.passedGates - a.passedGates) ||
          (a.candidateOos.worstFoldMaxDrawdownPct - b.candidateOos.worstFoldMaxDrawdownPct) ||
          (b.candidateOos.continuousScore - a.candidateOos.continuousScore)
        ));
      const best = scRows[0];
      if (best) {
        log(`   Closest Gen-5 (${sc.id}): ${best.slotLabel} [${best.sha256.slice(0, 8)}] -> ${best.passedGates}/${best.totalGates} gates | Net ${best.candidateOos.netR}R | PF ${best.candidateOos.profitFactor} | ChainedDD ${best.candidateOos.chainedMaxDrawdownPct}% | WorstFold ${best.candidateOos.worstFoldMaxDrawdownPct}% | Folds ${best.candidateOos.profitableFolds} | Viol=${best.candidateOos.riskViolationsCount}`);
        log(`     Gaps: ${best.failureReasons.join(' | ')}`);
      }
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
  const shasIdx = process.argv.indexOf('--gen5-shas');
  const explicitGen5Shas = shasIdx !== -1 && process.argv[shasIdx + 1]
    ? process.argv[shasIdx + 1].split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  runPhase4iGen5ClosureGate({ skipHoldout, explicitGen5Shas }).catch((err) => {
    console.error(`\n❌ [Phase 4I Gen-5 Closure Gate] ${err.message}`);
    process.exit(1);
  });
}
