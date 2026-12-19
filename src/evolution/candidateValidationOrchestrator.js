/**
 * ============================================================================
 * candidateValidationOrchestrator.js — 3-Stage Zero-Leakage Gate Runner (Phase 4A)
 * ============================================================================
 * Executes the mandatory multi-stage validation funnel for any staged LLM
 * candidate strategy:
 *
 *   Stage 0 (Pre-Flight):
 *     • Layer 1 AST Security Gate (96 KB / 16k nodes / stateless / anti-cheat)
 *     • Structural Sanity Bounds (`0.75 <= tp1R < tp2R < tp3R <= 5.0`, SL ATR bounds)
 *
 *   Stage 1 (Blinded Screening — `stride=2`, `runHoldout: false`):
 *     • 4-Fold Purged OOS + 4-Fold Sealed 2.0x Stress + 4-Fold Perturbations
 *     • Judged via `judgePreHoldoutScreening` (7/7 gates — Holdout NEVER executed!)
 *     • Fail -> `REJECTED` (Holdout untouched, budget untouched)
 *
 *   Stage 2 (Mandatory Full-Resolution Verification — `stride=1`, `runHoldout: false`):
 *     • Re-runs ALL bars at full `stride=1` resolution (zero bar skipping)
 *     • Judged via `judgePreHoldoutScreening` (7/7 gates — Holdout STILL untouched!)
 *     • Fail -> `REJECTED` (Holdout untouched, budget untouched)
 *
 *   Stage 3 (Sealed Holdout Gate — `stride=1`, `runHoldoutOnly: true`):
 *     • Atomically consumes 1 token from `registry.consumeHoldoutBudget()`
 *     • Runs untouched trailing 20% Holdout at `stride=1`
 *     • Fail -> `REJECTED_AT_SEALED_GATE` (opaque to LLM! ZERO feedback leakage!)
 *     • Pass -> Promoted strictly to `SHADOW` (NEVER `LIVE` in Phase 4A!) +
 *       generates Telegram Admin Approval Digest.
 * ============================================================================
 */

import { verifyStrategySourceAst } from '../validation/astSecurityGate.js';
import { runPurgedWalkForwardValidation } from '../utils/quantValidationSuite.js';
import {
  judgePreHoldoutScreening,
  judgeSealedHoldout
} from '../validation/promotionJudge.js';
import { validateStrategyStructuralBounds } from './llmStrategyGenerator.js';

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

/**
 * Formats a concise Telegram Admin Digest comparing the active Live Baseline
 * vs. a newly promoted Shadow Candidate (for human review; ZERO live order impact).
 */
export function formatShadowPromotionDigest({
  candidateKey,
  hypothesis,
  changedDimensions = [],
  stage2Scorecard,
  sealedJudge,
  holdoutBudgetStatus
}) {
  const baseOos = stage2Scorecard?.comparison?.oos?.baseline || {};
  const candOos = stage2Scorecard?.comparison?.oos?.candidate || {};
  const audit = sealedJudge?.sealedAudit || {};
  return [
    `🧪 *PHASE 4A SHADOW PROMOTION CANDIDATE*`,
    `• Strategy: \`${candidateKey}\``,
    `• Dimensions: \`${changedDimensions.join(', ')}\``,
    `• Hypothesis: ${hypothesis}`,
    '',
    `*Full-Resolution (stride=1) 4-Fold OOS vs Baseline:*`,
    `• Trades: ${candOos.totalTrades} (base ${baseOos.totalTrades})`,
    `• Net R: ${candOos.netR >= 0 ? '+' : ''}${candOos.netR}R (base ${baseOos.netR}R)`,
    `• Profit Factor: ${candOos.profitFactor} (base ${baseOos.profitFactor})`,
    `• Sharpe / Sortino: ${candOos.sharpeRatio} / ${candOos.sortinoRatio} (base ${baseOos.sharpeRatio} / ${baseOos.sortinoRatio})`,
    `• Max DD: ${candOos.maxDrawdownPct}% (base ${baseOos.maxDrawdownPct}%)`,
    '',
    `*Sealed 20% Holdout Gate (Admin Audit Only — Blinded from LLM):*`,
    `• Status: PASS (${audit.trades} trades | ${audit.netR >= 0 ? '+' : ''}${audit.netR}R | PF ${audit.profitFactor} | MaxDD ${audit.maxDrawdownPct}%)`,
    `• Holdout Budget Remaining: ${holdoutBudgetStatus?.remaining ?? '?'}/${holdoutBudgetStatus?.limit ?? '?'} (${holdoutBudgetStatus?.windowDays ?? 30}d window)`,
    '',
    `⚠️ Status locked to *SHADOW* (virtual paper ledger only). Zero live MT5 orders on #39353843.`
  ].join('\n');
}

function summarizeScreeningForLedger(wfaReport, scorecard) {
  const oos = wfaReport?.combinedOos || {};
  const n = Number(oos.totalTrades || 0);
  const exactExpR = n > 0 && Number.isFinite(Number(oos.netR))
    ? Math.round((Number(oos.netR) / n) * 1000) / 1000
    : round2(oos.expectancyR);
  return {
    passedGates: scorecard.passedGates,
    totalGates: scorecard.totalGates,
    verdict: scorecard.verdict,
    oosTrades: n,
    oosNetR: round2(oos.netR),
    oosExpectancyR: exactExpR,
    oosProfitFactor: round2(oos.profitFactor),
    oosSharpeRatio: round2(oos.sharpeRatio),
    oosRiskAdjustedScore: scorecard?.comparison?.oos?.candidate?.riskAdjustedScore ?? null,
    chainedMaxDrawdownPct: round2(oos.maxDrawdownPct),
    worstFoldMaxDrawdownPct: round2(wfaReport?.worstFoldMaxDrawdownPct || 0),
    profitableFolds: wfaReport?.profitableFolds || '0/0',
    stress2xSurvived: Boolean(wfaReport?.stress2x?.survived),
    perturbationSurvivalPct: round2(wfaReport?.perturbation?.survivalPct || 0)
  };
}

/**
 * Runs the full 3-stage Phase 4A validation funnel on a staged candidate.
 */
export async function validateAndStageCandidate({
  candidateId,
  version,
  parentVersionId = 'strat_regime_adaptive_2026@1.0.0',
  parentStrategyId = undefined,
  parentSha256 = null,
  generation = null,
  lineagePath = null,
  stagingFilePath = null,
  candidateSource,
  hypothesis,
  changedDimensions = [],
  mutationSummary = '',
  createdBy = 'LLM_CANDIDATE',
  baselineReport,
  candlesBySymbol,
  realTickSpreadStats = {},
  registry,
  wfaOptions = {},
  thresholds = {},
  screeningStride = 2,
  evictOldestShadow = false
}) {
  if (!registry) {
    throw new Error('ORCHESTRATOR_ERROR: registry (createStrategyRegistry) is required');
  }
  if (!baselineReport?.combinedOos) {
    throw new Error('ORCHESTRATOR_ERROR: baselineReport with combinedOos is required');
  }

  // Register candidate in STAGED state (validates 1..2 changedDimensions + hypothesis + lineage)
  const resolvedParentId = parentStrategyId !== undefined ? parentStrategyId : parentVersionId;
  const regRecord = await registry.registerCandidate({
    id: candidateId,
    version,
    parentVersionId: resolvedParentId,
    parentStrategyId: resolvedParentId,
    parentSha256,
    generation,
    lineagePath,
    stagingFilePath,
    sourceCode: candidateSource,
    hypothesis,
    changedDimensions,
    mutationSummary,
    createdBy
  });
  const strategyKey = regRecord.strategyKey;

  // Stage 0: Pre-flight AST Security Gate & Structural Sanity Bounds
  const astCheck = verifyStrategySourceAst(candidateSource);
  const boundsCheck = validateStrategyStructuralBounds(candidateSource);
  if (!astCheck.passed || !boundsCheck.passed) {
    const reasons = [
      ...astCheck.violations.map((v) => `AST[${v.code}]: ${v.message}`),
      ...boundsCheck.violations.map((v) => `BOUNDS[${v.code}]: ${v.message}`)
    ];
    await registry.transitionState(strategyKey, 'REJECTED', {
      llmFeedbackSummary: `Pre-flight rejected: ${reasons.join('; ')}`,
      note: 'Failed Stage 0 pre-flight AST/structural bounds'
    });
    return Object.freeze({
      strategyKey,
      finalState: 'REJECTED',
      stageReached: 'STAGE_0_PREFLIGHT',
      holdoutEvaluated: false,
      reasons,
      telegramDigest: null
    });
  }

  await registry.transitionState(strategyKey, 'SCREENING', {
    note: `Entering Stage 1 blinded screening (stride=${screeningStride})`
  });

  // Stage 1: Fast Blinded Screening (`stride=2`, `runHoldout: false`)
  const stage1Opts = {
    ...wfaOptions,
    evaluationStride: Math.max(1, Number(screeningStride) || 2),
    runHoldout: false,
    runHoldoutOnly: false,
    runStress2x: true,
    runPerturbation: true,
    hasIsOptimization: false
  };

  let stage1Report;
  try {
    stage1Report = await runPurgedWalkForwardValidation({
      candidateSource,
      candlesBySymbol,
      realTickSpreadStats,
      options: stage1Opts
    });
  } catch (err) {
    await registry.transitionState(strategyKey, 'REJECTED', {
      llmFeedbackSummary: `Stage 1 runtime error: ${err?.message || String(err)}`,
      note: 'Stage 1 sandbox/determinism rejection'
    });
    return Object.freeze({
      strategyKey,
      finalState: 'REJECTED',
      stageReached: 'STAGE_1_SCREENING_ERROR',
      holdoutEvaluated: false,
      reasons: [err?.message || String(err)],
      telegramDigest: null
    });
  }

  const stage1Judge = judgePreHoldoutScreening({
    candidateReport: stage1Report,
    baselineReport,
    thresholds
  });

  if (stage1Judge.verdict !== 'PASS_SCREENING') {
    const isDirectStage2AbsFail = stage1Opts.evaluationStride === 1 && stage1Judge.absoluteFloors && !stage1Judge.absoluteFloors.passed;
    const rejectState = isDirectStage2AbsFail ? 'REJECTED_STAGE2_ABSOLUTE_FLOOR' : 'REJECTED';
    const stageReached = isDirectStage2AbsFail ? 'STAGE_2_ABSOLUTE_FLOOR' : 'STAGE_1_SCREENING';
    await registry.transitionState(strategyKey, rejectState, {
      screeningSummary: summarizeScreeningForLedger(stage1Report, stage1Judge),
      llmFeedbackSummary: `${stageReached} (stride=${stage1Opts.evaluationStride}) rejected: ${stage1Judge.failureReasons.join(' | ')}`,
      note: `Failed ${stageReached} (${stage1Judge.passedGates}/${stage1Judge.totalGates})`
    });
    return Object.freeze({
      strategyKey,
      finalState: rejectState,
      stageReached,
      holdoutEvaluated: false,
      stage1Judge,
      ...(isDirectStage2AbsFail ? { stage2Judge: stage1Judge } : {}),
      reasons: stage1Judge.failureReasons,
      telegramDigest: null
    });
  }

  // Stage 2: Mandatory Full-Resolution Verification (`stride=1`, `runHoldout: false`)
  let stage2Report = stage1Report;
  let stage2Judge = stage1Judge;
  if (stage1Opts.evaluationStride > 1) {
    const stage2Opts = {
      ...stage1Opts,
      evaluationStride: 1,
      runHoldout: false,
      runHoldoutOnly: false
    };
    try {
      stage2Report = await runPurgedWalkForwardValidation({
        candidateSource,
        candlesBySymbol,
        realTickSpreadStats,
        options: stage2Opts
      });
    } catch (err) {
      await registry.transitionState(strategyKey, 'REJECTED', {
        llmFeedbackSummary: `Stage 2 (stride=1) runtime error: ${err?.message || String(err)}`,
        note: 'Stage 2 sandbox/determinism rejection'
      });
      return Object.freeze({
        strategyKey,
        finalState: 'REJECTED',
        stageReached: 'STAGE_2_FULL_RES_ERROR',
        holdoutEvaluated: false,
        stage1Judge,
        reasons: [err?.message || String(err)],
        telegramDigest: null
      });
    }

    stage2Judge = judgePreHoldoutScreening({
      candidateReport: stage2Report,
      baselineReport,
      thresholds
    });

    if (stage2Judge.verdict !== 'PASS_SCREENING') {
      const absFloorFailed = stage2Judge.absoluteFloors && !stage2Judge.absoluteFloors.passed;
      const rejectState = absFloorFailed ? 'REJECTED_STAGE2_ABSOLUTE_FLOOR' : 'REJECTED';
      const stageReached = absFloorFailed ? 'STAGE_2_ABSOLUTE_FLOOR' : 'STAGE_2_FULL_RES';
      await registry.transitionState(strategyKey, rejectState, {
        screeningSummary: summarizeScreeningForLedger(stage2Report, stage2Judge),
        llmFeedbackSummary: `${stageReached} (stride=1) rejected: ${stage2Judge.failureReasons.join(' | ')}`,
        note: `Failed ${stageReached} (${stage2Judge.passedGates}/${stage2Judge.totalGates})`
      });
      return Object.freeze({
        strategyKey,
        finalState: rejectState,
        stageReached,
        holdoutEvaluated: false,
        stage1Judge,
        stage2Judge,
        reasons: stage2Judge.failureReasons,
        telegramDigest: null
      });
    }
  }

  // Explicit defensive double-check of Stage 2 Absolute Floors before ANY Holdout budget is touched
  if (stage2Judge.absoluteFloors && !stage2Judge.absoluteFloors.passed) {
    await registry.transitionState(strategyKey, 'REJECTED_STAGE2_ABSOLUTE_FLOOR', {
      screeningSummary: summarizeScreeningForLedger(stage2Report, stage2Judge),
      llmFeedbackSummary: `STAGE_2_ABSOLUTE_FLOOR rejected: ${stage2Judge.absoluteFloors.failureReasons.join(' | ')}`,
      note: 'Short-circuited by Stage 2 absolute floor guard before Holdout'
    });
    return Object.freeze({
      strategyKey,
      finalState: 'REJECTED_STAGE2_ABSOLUTE_FLOOR',
      stageReached: 'STAGE_2_ABSOLUTE_FLOOR',
      holdoutEvaluated: false,
      stage1Judge,
      stage2Judge,
      reasons: stage2Judge.absoluteFloors.failureReasons,
      telegramDigest: null
    });
  }

  // Passed both Stage 1 and Stage 2 blinded pre-holdout gates!
  await registry.transitionState(strategyKey, 'VALIDATED', {
    screeningSummary: summarizeScreeningForLedger(stage2Report, stage2Judge),
    note: 'Cleared Stage 1 (stride=2) and Stage 2 (stride=1) blinded pre-holdout gates'
  });

  // Stage 3: Sealed Holdout Gate (`stride=1`, `runHoldoutOnly: true`) with Budget Enforcement
  let budgetAfter;
  try {
    budgetAfter = await registry.consumeHoldoutBudget({
      strategyKey,
      actor: 'candidateValidationOrchestrator'
    });
  } catch (err) {
    return Object.freeze({
      strategyKey,
      finalState: 'VALIDATED',
      stageReached: 'HOLDOUT_BUDGET_EXHAUSTED',
      holdoutEvaluated: false,
      stage1Judge,
      stage2Judge,
      reasons: [err?.message || String(err)],
      telegramDigest: null
    });
  }

  let holdoutReport;
  try {
    holdoutReport = await runPurgedWalkForwardValidation({
      candidateSource,
      candlesBySymbol,
      realTickSpreadStats,
      options: {
        ...wfaOptions,
        evaluationStride: 1,
        runHoldout: true,
        runHoldoutOnly: true,
        runStress2x: false,
        runPerturbation: false
      }
    });
  } catch (err) {
    // Opaque failure recording (never leak sealed details to LLM history)
    await registry.transitionState(strategyKey, 'REJECTED_AT_SEALED_GATE', {
      sealedAudit: { error: err?.message || String(err) }
    });
    return Object.freeze({
      strategyKey,
      finalState: 'REJECTED_AT_SEALED_GATE',
      stageReached: 'STAGE_3_SEALED_HOLDOUT',
      holdoutEvaluated: true,
      holdoutBudgetStatus: budgetAfter,
      opaqueStatusForLlm: 'REJECTED_AT_SEALED_GATE',
      stage1Judge,
      stage2Judge,
      telegramDigest: null
    });
  }

  const sealedJudge = judgeSealedHoldout({ holdoutReport, thresholds });

  if (!sealedJudge.passed) {
    // Guardrail #3: Opaque status ONLY for LLM feedback; audit metrics strictly isolated!
    await registry.transitionState(strategyKey, 'REJECTED_AT_SEALED_GATE', {
      sealedAudit: sealedJudge.sealedAudit
    });
    return Object.freeze({
      strategyKey,
      finalState: 'REJECTED_AT_SEALED_GATE',
      stageReached: 'STAGE_3_SEALED_HOLDOUT',
      holdoutEvaluated: true,
      holdoutBudgetStatus: budgetAfter,
      opaqueStatusForLlm: 'REJECTED_AT_SEALED_GATE',
      stage1Judge,
      stage2Judge,
      sealedJudge,
      telegramDigest: null
    });
  }

  // Passed ALL 3 stages! Promote strictly to SHADOW (NEVER LIVE in Phase 4A!)
  await registry.transitionState(strategyKey, 'SHADOW', {
    evictOldestShadow,
    sealedAudit: sealedJudge.sealedAudit,
    note: 'Cleared Stage 1 + Stage 2 (stride=1) + Stage 3 Sealed Holdout -> Activated in SHADOW Mode'
  });

  const telegramDigest = formatShadowPromotionDigest({
    candidateKey: strategyKey,
    hypothesis,
    changedDimensions,
    stage2Scorecard: stage2Judge,
    sealedJudge,
    holdoutBudgetStatus: budgetAfter
  });

  return Object.freeze({
    strategyKey,
    finalState: 'SHADOW',
    stageReached: 'PROMOTED_TO_SHADOW',
    holdoutEvaluated: true,
    holdoutBudgetStatus: budgetAfter,
    opaqueStatusForLlm: 'PROMOTED_TO_SHADOW',
    stage1Judge,
    stage2Judge,
    sealedJudge,
    telegramDigest
  });
}

export default Object.freeze({
  formatShadowPromotionDigest,
  validateAndStageCandidate
});
