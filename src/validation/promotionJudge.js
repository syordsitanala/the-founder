/**
 * ============================================================================
 * promotionJudge.js — Objective Statistical Promotion Judge (Phase 3)
 * ============================================================================
 * Compares a candidate strategy against the active baseline strictly on
 * Out-of-Sample Purged WFA + untouched 20% Holdout + 2.0x Friction Stress +
 * Perturbation Stability metrics, outputting a deterministic machine-readable
 * scorecard (`verdict: 'PROMOTE' | 'REJECT'`).
 *
 * Anti-Overfitting & Safety Gates (ALL 8 MUST PASS FOR PROMOTION):
 *   1. SECURITY_AND_RISK_INTEGRITY  : 0 AST, 0 Sandbox, 0 Contract, 0 Tier B violations
 *   2. MIN_OOS_TRADE_COUNT          : Combined OOS trades >= 30
 *   3. WFA_FOLD_CONSISTENCY         : Positive expectancy across >= 75% of active WFA folds
 *   4. RISK_ADJUSTED_OUTPERFORMANCE : Outperforms baseline on Profit Factor + Sharpe/Sortino
 *   5. DRAWDOWN_DISCIPLINE          : OOS Max DD <= Math.min(4.5%, Math.max(baselineDD, 2.0%))
 *   6. UNTOUCHED_HOLDOUT_POSITIVE   : Trailing 20% Holdout net-positive & within DD cap
 *   7. STRESS_2X_FRICTION_SURVIVAL  : Remains net-positive under 2.0x spread/slippage stress
 *   8. PERTURBATION_STABILITY       : Survives >= 66% of minor threshold/bar perturbations
 * ============================================================================
 */

import { verifyStrategySourceAst } from './astSecurityGate.js';
import { runPurgedWalkForwardValidation } from '../utils/quantValidationSuite.js';
import { HARD_RISK_CONSTITUTION } from '../core/riskKernel.js';

export const PROMOTION_JUDGE_VERSION = '1.2';

export const PROMOTION_THRESHOLDS = Object.freeze({
  MIN_OOS_TRADES: 60, // Tightened Phase 4 sample floor (prevents low-sample cherry-picking)
  MIN_TRADES_PER_FOLD: 10, // Minimum trades in every OOS fold
  MIN_HOLDOUT_TRADES: 15, // Minimum trades in untouched 20% Holdout
  MIN_PROFITABLE_FOLD_RATIO: 0.75,
  MIN_OOS_PROFIT_FACTOR: 1.15,
  MIN_RISK_ADJUSTED_SCORE_DELTA: 0.05,
  MAX_TIER_B_DD_PCT: 8.0, // Reference safety margin inside Tier B -10.00% HWM Kill-Switch
  MAX_LLM_ROLLBACK_DD_PCT: HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT, // 4.50% hard Tier B ceiling
  MAX_HOLDOUT_DD_PCT: HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT, // 4.50% hard Holdout ceiling
  HYBRID_DD_FLOOR_PCT: 2.0, // Prevents promotion deadlock against ultra-quiet baselines
  MIN_HOLDOUT_PROFIT_FACTOR: 1.05,
  MIN_STRESS_2X_PROFIT_FACTOR: 1.0,
  MIN_PERTURBATION_SURVIVAL_PCT: 66.0
});

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

/**
 * Computes a deterministic risk-adjusted composite score designed to be IMMUNE
 * to the "Volume Compression Illusion" (where slashing trade count on a negative-
 * expectancy strategy artificially shrinks MaxDD and annualized negative Sharpe).
 *
 *   • Losing / breakeven regime (`expectancyR <= 0 || PF < 1.0`):
 *       Ranks strictly by per-trade edge (`5.0 * expectancyR + 1.5 * (PF - 1.0)`)
 *       with only a tiny bounded DD tiebreaker (`-0.005 * min(maxDdPct, 25)`).
 *       Cutting 60% of trades while degrading Expectancy/PF ALWAYS scores LOWER.
 *   • Profitable regime (`expectancyR > 0 && PF >= 1.0`):
 *       Weights per-trade Expectancy & PF edge explicitly above raw Net R alongside
 *       Sharpe, Sortino, and Drawdown discipline:
 *       `3.0 * expectancyR + 0.75 * (PF - 1.0) + 0.35 * sharpe + 0.30 * sortino - 0.15 * maxDdPct`.
 */
export function computeRiskAdjustedScore(metrics = {}) {
  const nTrades = Number(metrics?.totalTrades || 0);
  if (!metrics || !(nTrades > 0)) return -999;

  const exactExp = Number.isFinite(Number(metrics.netR))
    ? Number(metrics.netR) / nTrades
    : Number(metrics.expectancyR || 0);
  const expClamped = Math.max(-2.0, Math.min(2.0, exactExp));
  const pfCapped = Math.min(5.0, Math.max(0, Number(metrics.profitFactor || 0)));
  const sharpe = Math.max(-5, Math.min(10, Number(metrics.sharpeRatio || 0)));
  const sortino = Math.max(-5, Math.min(15, Number(metrics.sortinoRatio || 0)));
  const maxDdPct = Math.max(0, Number(metrics.maxDrawdownPct || 0));

  if (expClamped <= 0 || pfCapped < 1.0) {
    return round3(5.0 * Math.min(0, expClamped) + 1.5 * Math.min(0, pfCapped - 1.0) - 0.005 * Math.min(maxDdPct, 25.0));
  }
  // Profitable regime (`exp > 0 && PF >= 1.0`): strictly positive & continuous across the 0 boundary
  // via multiplicative DD damping (`1 / (1 + 0.08 * maxDdPct)`), so a +33R / PF 1.21 strategy with
  // 12% DD ALWAYS outscores a losing PF 0.97 baseline while lower DD still strictly improves rank.
  const rawProfitEdge =
    3.0 * expClamped +
    0.75 * (pfCapped - 1.0) +
    0.35 * Math.max(0, sharpe) +
    0.30 * Math.max(0, sortino);
  return round3(rawProfitEdge / (1 + 0.08 * maxDdPct));
}

function compactMetricsSummary(m = {}) {
  const nTrades = Number(m.totalTrades || 0);
  const exactExpR = nTrades > 0 && Number.isFinite(Number(m.netR))
    ? round3(Number(m.netR) / nTrades)
    : round3(m.expectancyR);
  return {
    totalTrades: nTrades,
    netR: round2(m.netR),
    expectancyR: exactExpR,
    profitFactor: round2(m.profitFactor),
    sharpeRatio: round2(m.sharpeRatio),
    sortinoRatio: round2(m.sortinoRatio),
    calmarRatio: round2(m.calmarRatio),
    maxDrawdownR: round2(m.maxDrawdownR),
    maxDrawdownPct: round2(m.maxDrawdownPct),
    netReturnPct: round2(m.netReturnPct),
    tp1HitRatePct: round2(m.tp1HitRatePct),
    riskAdjustedScore: computeRiskAdjustedScore(m)
  };
}

/**
 * Evaluates all 8 objective statistical & safety gates comparing a candidate's
 * Purged WFA report against the active baseline's Purged WFA report.
 */
export function judgePromotion({
  candidateReport,
  baselineReport,
  thresholds: overrides = {},
  includeHoldoutGate = true
} = {}) {
  const th = { ...PROMOTION_THRESHOLDS, ...overrides };
  const gates = [];
  const failureReasons = [];

  const recordGate = (name, passed, actual, threshold, detail, extra = {}) => {
    const frozenActual = actual && typeof actual === 'object' ? Object.freeze({ ...actual }) : actual;
    const frozenThreshold = threshold && typeof threshold === 'object' ? Object.freeze({ ...threshold }) : threshold;
    gates.push(Object.freeze({
      name,
      passed: Boolean(passed),
      actual: frozenActual,
      threshold: frozenThreshold,
      detail,
      ...extra
    }));
    if (!passed) failureReasons.push(`${name}: ${detail}`);
  };

  const candValid = Boolean(candidateReport?.valid);
  const astPassed = candidateReport?.astPassed !== false;
  const sandboxErrors = Number(candidateReport?.sandboxErrors || 0);
  const riskViolationsCount = Number(candidateReport?.riskViolationsCount || 0);

  // Gate 1: Zero AST, Sandbox, Contract, or Tier B Risk Violations
  const secPassed = candValid && astPassed && sandboxErrors === 0 && riskViolationsCount === 0;
  recordGate(
    'SECURITY_AND_RISK_INTEGRITY',
    secPassed,
    { valid: candValid, astPassed, sandboxErrors, riskViolationsCount },
    { valid: true, astPassed: true, sandboxErrors: 0, riskViolationsCount: 0 },
    secPassed
      ? 'Zero AST, sandbox, contract, and Tier B risk-constitution violations'
      : `Integrity breach (valid=${candValid}, astPassed=${astPassed}, sandboxErrors=${sandboxErrors}, riskViolations=${riskViolationsCount}${candidateReport?.reason ? `, reason=${candidateReport.reason}` : ''})`
  );

  const candOos = compactMetricsSummary(candidateReport?.combinedOos);
  const baseOos = compactMetricsSummary(baselineReport?.combinedOos);
  const candHoldout = includeHoldoutGate ? compactMetricsSummary(candidateReport?.holdout) : null;
  const baseHoldout = includeHoldoutGate ? compactMetricsSummary(baselineReport?.holdout) : null;

  // Gate 2: Minimum OOS Trade Count (Combined >= 60 AND per-fold >= 10 when fold counts are present)
  const foldsWithCounts = Array.isArray(candidateReport?.folds)
    ? candidateReport.folds.filter((f) => typeof f?.oosTrades === 'number')
    : [];
  const minFoldTrades = foldsWithCounts.length
    ? Math.min(...foldsWithCounts.map((f) => f.oosTrades))
    : null;
  const perFoldSampleOk = minFoldTrades === null || minFoldTrades >= th.MIN_TRADES_PER_FOLD;
  const minTradesPassed = candOos.totalTrades >= th.MIN_OOS_TRADES && perFoldSampleOk;
  recordGate(
    'MIN_OOS_TRADE_COUNT',
    minTradesPassed,
    { totalOosTrades: candOos.totalTrades, minFoldTrades },
    { minOosTrades: th.MIN_OOS_TRADES, minTradesPerFold: th.MIN_TRADES_PER_FOLD },
    minTradesPassed
      ? `OOS sample sufficient (${candOos.totalTrades} >= ${th.MIN_OOS_TRADES} trades${minFoldTrades !== null ? `, minFold=${minFoldTrades} >= ${th.MIN_TRADES_PER_FOLD}` : ''})`
      : `Insufficient OOS trades (total=${candOos.totalTrades} req >= ${th.MIN_OOS_TRADES}${minFoldTrades !== null ? `, minFold=${minFoldTrades} req >= ${th.MIN_TRADES_PER_FOLD}` : ''}) — high overfitting risk`
  );

  // Gate 3: WFA Fold Consistency (>= 75% of active folds with positive expectancy)
  const activeFolds = Number(candidateReport?.activeOosFolds || 0);
  const profFolds = Number(candidateReport?.profitableOosFolds || 0);
  const foldRatio = activeFolds > 0 ? round3(profFolds / activeFolds) : 0;
  const foldConsistencyPassed = activeFolds >= 2 && foldRatio >= th.MIN_PROFITABLE_FOLD_RATIO;
  recordGate(
    'WFA_FOLD_CONSISTENCY',
    foldConsistencyPassed,
    `${profFolds}/${activeFolds} (${round2(foldRatio * 100)}%)`,
    `>= ${round2(th.MIN_PROFITABLE_FOLD_RATIO * 100)}%`,
    foldConsistencyPassed
      ? `Consistent positive expectancy across ${profFolds}/${activeFolds} OOS folds`
      : `Only ${profFolds}/${activeFolds} (${round2(foldRatio * 100)}%) OOS folds profitable (requires >= ${round2(th.MIN_PROFITABLE_FOLD_RATIO * 100)}%)`
  );

  // Gate 4: Risk-Adjusted Outperformance vs Active Baseline (Anti-Volume-Compression Guarded)
  const pfThreshold = Math.max(th.MIN_OOS_PROFIT_FACTOR, baseOos.profitFactor);
  const pfOk = candOos.profitFactor >= pfThreshold;
  const expImproved = candOos.expectancyR > baseOos.expectancyR;
  const ratioImproved = (candOos.sharpeRatio > baseOos.sharpeRatio) || (candOos.sortinoRatio > baseOos.sortinoRatio);
  const scoreDelta = round3(candOos.riskAdjustedScore - baseOos.riskAdjustedScore);
  const scoreImproved = scoreDelta >= th.MIN_RISK_ADJUSTED_SCORE_DELTA;
  const outperformPassed = candOos.netR > 0 && candOos.expectancyR > 0 && expImproved && pfOk && ratioImproved && scoreImproved;
  recordGate(
    'RISK_ADJUSTED_OUTPERFORMANCE',
    outperformPassed,
    {
      expectancyR: candOos.expectancyR,
      profitFactor: candOos.profitFactor,
      sharpeRatio: candOos.sharpeRatio,
      sortinoRatio: candOos.sortinoRatio,
      riskAdjustedScore: candOos.riskAdjustedScore,
      scoreDelta
    },
    {
      beatBaselineExpectancy: true,
      minProfitFactor: pfThreshold,
      beatSharpeOrSortino: true,
      minScoreDelta: th.MIN_RISK_ADJUSTED_SCORE_DELTA
    },
    outperformPassed
      ? `Outperformed baseline (Exp ${candOos.expectancyR}R vs ${baseOos.expectancyR}R, PF ${candOos.profitFactor} vs ${baseOos.profitFactor}, Sharpe ${candOos.sharpeRatio} vs ${baseOos.sharpeRatio}, Sortino ${candOos.sortinoRatio} vs ${baseOos.sortinoRatio}, score delta +${scoreDelta})`
      : `Did not outperform baseline on risk-adjusted metrics (Exp ${candOos.expectancyR}R vs ${baseOos.expectancyR}R, PF ${candOos.profitFactor} vs req >= ${pfThreshold}, Sharpe ${candOos.sharpeRatio} vs ${baseOos.sharpeRatio}, Sortino ${candOos.sortinoRatio} vs ${baseOos.sortinoRatio}, score delta ${scoreDelta})`
  );

  // Gate 5: Dual Hybrid Drawdown Discipline — enforced on BOTH chained 4-fold Combined OOS equity
  // curve AND worst individual OOS fold while strictly honoring Tier B's -4.50% rollback ceiling.
  const baselineMaxDDPct = round2(Math.max(0, Number(baseOos.maxDrawdownPct || 0)));
  const maxAllowedDDPct = round2(
    Math.min(th.MAX_LLM_ROLLBACK_DD_PCT, Math.max(baselineMaxDDPct, th.HYBRID_DD_FLOOR_PCT))
  );
  const chainedOosMaxDDPct = candOos.maxDrawdownPct;
  const foldDdList = Array.isArray(candidateReport?.folds)
    ? candidateReport.folds.map((f) => Number(f?.oosMaxDrawdownPct || 0)).filter((v) => Number.isFinite(v))
    : [];
  const worstFoldMaxDDPct = Number.isFinite(Number(candidateReport?.worstFoldMaxDrawdownPct))
    ? round2(Number(candidateReport.worstFoldMaxDrawdownPct))
    : (foldDdList.length ? round2(Math.max(...foldDdList)) : 0);
  const effectiveMaxDDPct = round2(Math.max(chainedOosMaxDDPct, worstFoldMaxDDPct));
  const ddPassed = chainedOosMaxDDPct <= maxAllowedDDPct && worstFoldMaxDDPct <= maxAllowedDDPct;
  recordGate(
    'DRAWDOWN_DISCIPLINE',
    ddPassed,
    {
      chainedOosMaxDDPct,
      worstFoldMaxDDPct,
      effectiveMaxDDPct,
      baselineMaxDDPct
    },
    {
      maxAllowedDDPct,
      enforcedOn: 'BOTH_CHAINED_AND_WORST_FOLD',
      hybridFloorPct: th.HYBRID_DD_FLOOR_PCT,
      tierBLlmRollbackCapPct: th.MAX_LLM_ROLLBACK_DD_PCT
    },
    ddPassed
      ? `OOS Max Drawdown within dual hybrid ceiling (chained=${chainedOosMaxDDPct}%, worstFold=${worstFoldMaxDDPct}% <= maxAllowedDDPct=${maxAllowedDDPct}%, baseline=${baselineMaxDDPct}%, Tier B cap=${th.MAX_LLM_ROLLBACK_DD_PCT}%)`
      : `OOS Max Drawdown exceeds dual hybrid ceiling (chained=${chainedOosMaxDDPct}%, worstFold=${worstFoldMaxDDPct}% vs maxAllowedDDPct=${maxAllowedDDPct}%, baseline=${baselineMaxDDPct}%, Tier B cap=${th.MAX_LLM_ROLLBACK_DD_PCT}%)`,
    { maxAllowedDDPct, chainedOosMaxDDPct, worstFoldMaxDDPct, baselineMaxDDPct }
  );

  // Gate 6: Untouched Trailing 20% Holdout (omitted during blinded pre-holdout screening!)
  if (includeHoldoutGate) {
    const holdoutKillSwitch = Boolean(candidateReport?.holdout?.killSwitchTripped);
    const holdoutPassed = (
      !holdoutKillSwitch &&
      candHoldout.totalTrades >= th.MIN_HOLDOUT_TRADES &&
      candHoldout.netR > 0 &&
      candHoldout.profitFactor >= th.MIN_HOLDOUT_PROFIT_FACTOR &&
      candHoldout.maxDrawdownPct <= th.MAX_HOLDOUT_DD_PCT
    );
    recordGate(
      'UNTOUCHED_HOLDOUT_POSITIVE',
      holdoutPassed,
      {
        trades: candHoldout.totalTrades,
        netR: candHoldout.netR,
        profitFactor: candHoldout.profitFactor,
        maxDrawdownPct: candHoldout.maxDrawdownPct,
        killSwitchTripped: holdoutKillSwitch
      },
      {
        minTrades: th.MIN_HOLDOUT_TRADES,
        minNetR: '> 0',
        minProfitFactor: th.MIN_HOLDOUT_PROFIT_FACTOR,
        maxDrawdownPct: th.MAX_HOLDOUT_DD_PCT,
        killSwitchTripped: false
      },
      holdoutPassed
        ? `Untouched 20% holdout positive (${candHoldout.totalTrades} >= ${th.MIN_HOLDOUT_TRADES} trades, +${candHoldout.netR}R, PF ${candHoldout.profitFactor}, DD ${candHoldout.maxDrawdownPct}% <= ${th.MAX_HOLDOUT_DD_PCT}%)`
        : `Untouched 20% holdout failed (${candHoldout.totalTrades} trades req >= ${th.MIN_HOLDOUT_TRADES}, NetR ${candHoldout.netR}R, PF ${candHoldout.profitFactor}, DD ${candHoldout.maxDrawdownPct}% cap ${th.MAX_HOLDOUT_DD_PCT}%${holdoutKillSwitch ? ', KILLSWITCH_TRIPPED' : ''})`
    );
  }

  // Gate 7: 2.0x Spread & Slippage Stress Survival (4-Fold OOS Sealed, Kill-Switch Auto-Fail)
  const s2x = candidateReport?.stress2x || null;
  const s2xKsFolds = Number(s2x?.killSwitchTrippedFolds || 0);
  const stressPassed = Boolean(
    s2x &&
    s2x.survived !== false &&
    s2xKsFolds === 0 &&
    s2x.totalTrades > 0 &&
    s2x.netR > 0 &&
    s2x.profitFactor > th.MIN_STRESS_2X_PROFIT_FACTOR
  );
  recordGate(
    'STRESS_2X_FRICTION_SURVIVAL',
    stressPassed,
    s2x ? { trades: s2x.totalTrades, netR: s2x.netR, profitFactor: s2x.profitFactor, killSwitchTrippedFolds: s2xKsFolds } : null,
    { netR: '> 0', profitFactor: `> ${th.MIN_STRESS_2X_PROFIT_FACTOR}`, killSwitchTrippedFolds: 0 },
    stressPassed
      ? `Survived 2.0x spread/slippage stress across OOS folds (+${s2x.netR}R, PF ${s2x.profitFactor}, 0 kill-switch halts)`
      : `Failed 2.0x spread/slippage stress (${s2x ? `NetR ${s2x.netR}R, PF ${s2x.profitFactor}, ksFolds=${s2xKsFolds}` : 'not executed'})`
  );

  // Gate 8: Perturbation Stability (4-Fold OOS Threshold ±1 & Bar Noise, Kill-Switch Auto-Fail)
  const pert = candidateReport?.perturbation || null;
  const pertPassed = Boolean(
    pert &&
    pert.totalRuns > 0 &&
    pert.survivalPct >= th.MIN_PERTURBATION_SURVIVAL_PCT
  );
  recordGate(
    'PERTURBATION_STABILITY',
    pertPassed,
    pert ? `${pert.survivalCount}/${pert.totalRuns} (${pert.survivalPct}%)` : null,
    `>= ${th.MIN_PERTURBATION_SURVIVAL_PCT}%`,
    pertPassed
      ? `Perturbation stable (${pert.survivalCount}/${pert.totalRuns} 4-fold OOS scenarios positive = ${pert.survivalPct}%)`
      : `Unstable under minor perturbation (${pert ? `${pert.survivalCount}/${pert.totalRuns} = ${pert.survivalPct}%` : 'not executed'})`
  );

  const passedGates = gates.filter((g) => g.passed).length;
  const verdict = includeHoldoutGate
    ? (failureReasons.length === 0 ? 'PROMOTE' : 'REJECT')
    : (failureReasons.length === 0 ? 'PASS_SCREENING' : 'REJECT');

  const comparison = {
    oos: {
      baseline: baseOos,
      candidate: candOos,
      deltas: {
        netR: round2(candOos.netR - baseOos.netR),
        expectancyR: round2(candOos.expectancyR - baseOos.expectancyR),
        profitFactor: round2(candOos.profitFactor - baseOos.profitFactor),
        sharpeRatio: round2(candOos.sharpeRatio - baseOos.sharpeRatio),
        sortinoRatio: round2(candOos.sortinoRatio - baseOos.sortinoRatio),
        maxDrawdownPct: round2(candOos.maxDrawdownPct - baseOos.maxDrawdownPct),
        riskAdjustedScore: scoreDelta
      }
    },
    stress2x: s2x,
    perturbation: pert
  };
  if (includeHoldoutGate) {
    comparison.holdout = {
      baseline: baseHoldout,
      candidate: candHoldout,
      deltas: {
        netR: round2(candHoldout.netR - baseHoldout.netR),
        profitFactor: round2(candHoldout.profitFactor - baseHoldout.profitFactor),
        maxDrawdownPct: round2(candHoldout.maxDrawdownPct - baseHoldout.maxDrawdownPct)
      }
    };
  }

  return Object.freeze({
    contractVersion: PROMOTION_JUDGE_VERSION,
    evaluatedAtUtc: new Date().toISOString(),
    blindedPreHoldout: !includeHoldoutGate,
    verdict,
    passedGates,
    totalGates: gates.length,
    candidate: {
      id: candidateReport?.strategy?.id || 'unknown_candidate',
      version: candidateReport?.strategy?.version || '0.0.0',
      hypothesis: candidateReport?.strategy?.hypothesis || ''
    },
    baseline: {
      id: baselineReport?.strategy?.id || 'unknown_baseline',
      version: baselineReport?.strategy?.version || '0.0.0'
    },
    gates: Object.freeze(gates),
    failureReasons: Object.freeze(failureReasons),
    comparison: Object.freeze(comparison)
  });
}

/**
 * Strict Absolute Pre-Holdout Floors (Phase 4B):
 * Independently guarantees that a candidate which merely "loses less than a
 * negative baseline" can NEVER consume a rolling 30-day Sealed Holdout budget slot.
 */
export function evaluateStage2AbsoluteFloors({
  candidateReport,
  baselineReport,
  thresholds: overrides = {}
} = {}) {
  const th = { ...PROMOTION_THRESHOLDS, ...overrides };
  const candOos = compactMetricsSummary(candidateReport?.combinedOos);
  const baseOos = compactMetricsSummary(baselineReport?.combinedOos);

  const foldsWithCounts = Array.isArray(candidateReport?.folds)
    ? candidateReport.folds.filter((f) => typeof f?.oosTrades === 'number')
    : [];
  const minFoldTrades = foldsWithCounts.length
    ? Math.min(...foldsWithCounts.map((f) => f.oosTrades))
    : null;

  const foldDdList = Array.isArray(candidateReport?.folds)
    ? candidateReport.folds.map((f) => Number(f?.oosMaxDrawdownPct || 0)).filter((v) => Number.isFinite(v))
    : [];
  const worstFoldMaxDDPct = Number.isFinite(Number(candidateReport?.worstFoldMaxDrawdownPct))
    ? round2(Number(candidateReport.worstFoldMaxDrawdownPct))
    : (foldDdList.length ? round2(Math.max(...foldDdList)) : 0);

  const baselineMaxDDPct = round2(Math.max(0, Number(baseOos.maxDrawdownPct || 0)));
  const maxAllowedDDPct = round2(
    Math.min(th.MAX_LLM_ROLLBACK_DD_PCT, Math.max(baselineMaxDDPct, th.HYBRID_DD_FLOOR_PCT))
  );

  const s2x = candidateReport?.stress2x || null;
  const s2xKs = Number(s2x?.killSwitchTrippedFolds || 0);
  const stressOk = Boolean(
    s2x &&
    s2x.survived === true &&
    Number(s2x.netR || 0) > 0 &&
    Number(s2x.profitFactor || 0) >= th.MIN_STRESS_2X_PROFIT_FACTOR &&
    s2xKs === 0
  );

  const pert = candidateReport?.perturbation || null;
  const pertRuns = Array.isArray(pert?.runs) ? pert.runs : [];
  const cleanPositivePertCount = pertRuns.length > 0
    ? pertRuns.filter((r) => Boolean(r.positive) && Number(r.killSwitchTrippedFolds || 0) === 0).length
    : Number(pert?.survivalCount || 0);
  const pertTotalRuns = pertRuns.length > 0 ? pertRuns.length : Number(pert?.totalRuns || 0);
  const minRequiredPertPasses = pertTotalRuns >= 3 ? Math.max(2, Math.ceil((pertTotalRuns * 2) / 3)) : 2;
  const pertOk = pertTotalRuns >= 2 && cleanPositivePertCount >= minRequiredPertPasses;

  const checks = [
    {
      code: 'ABS_OOS_NET_R_POSITIVE',
      passed: candOos.netR > 0,
      detail: `Combined OOS Net R ${candOos.netR}R (requires > 0)`
    },
    {
      code: 'ABS_OOS_PROFIT_FACTOR',
      passed: candOos.profitFactor >= th.MIN_OOS_PROFIT_FACTOR,
      detail: `Combined OOS PF ${candOos.profitFactor} (requires >= ${th.MIN_OOS_PROFIT_FACTOR})`
    },
    {
      code: 'ABS_SAMPLE_FLOOR',
      passed: candOos.totalTrades >= th.MIN_OOS_TRADES && (minFoldTrades === null || minFoldTrades >= th.MIN_TRADES_PER_FOLD),
      detail: `Combined OOS trades=${candOos.totalTrades} (>=${th.MIN_OOS_TRADES})${minFoldTrades !== null ? `, minFold=${minFoldTrades} (>=${th.MIN_TRADES_PER_FOLD})` : ''}`
    },
    {
      code: 'ABS_STRESS_2X_SURVIVAL',
      passed: stressOk,
      detail: s2x
        ? `STRESS_2X survived=${s2x.survived}, netR=${s2x.netR}R, PF=${s2x.profitFactor}, ksFolds=${s2xKs}`
        : 'STRESS_2X not executed'
    },
    {
      code: 'ABS_PERTURBATION_2_OF_3',
      passed: pertOk,
      detail: `Perturbation clean positive=${cleanPositivePertCount}/${pertTotalRuns} (requires >= ${minRequiredPertPasses} with 0 kill-switch folds)`
    },
    {
      code: 'ABS_DUAL_DRAWDOWN_CAP',
      passed: candOos.maxDrawdownPct <= maxAllowedDDPct && worstFoldMaxDDPct <= maxAllowedDDPct,
      detail: `chainedDD=${candOos.maxDrawdownPct}%, worstFoldDD=${worstFoldMaxDDPct}% (requires both <= ${maxAllowedDDPct}%)`
    }
  ];

  const failedChecks = checks.filter((c) => !c.passed);
  return Object.freeze({
    passed: failedChecks.length === 0,
    maxAllowedDDPct,
    checks: Object.freeze(checks.map((c) => Object.freeze(c))),
    failureReasons: Object.freeze(failedChecks.map((c) => `${c.code}: ${c.detail}`))
  });
}

/**
 * Blinded Pre-Holdout Screening Judge (Phase 4 Stage 1 & Stage 2):
 * Evaluates ONLY the 7 pre-holdout gates + strict absolute Stage 2 floors;
 * NEVER reads or outputs Holdout metrics!
 */
export function judgePreHoldoutScreening({
  candidateReport,
  baselineReport,
  thresholds = {}
} = {}) {
  const baseJudge = judgePromotion({
    candidateReport,
    baselineReport,
    thresholds,
    includeHoldoutGate: false
  });
  const absoluteFloors = evaluateStage2AbsoluteFloors({
    candidateReport,
    baselineReport,
    thresholds
  });

  const combinedFailures = Array.from(new Set([
    ...baseJudge.failureReasons,
    ...absoluteFloors.failureReasons
  ]));
  const verdict = combinedFailures.length === 0
    ? 'PASS_SCREENING'
    : (!absoluteFloors.passed ? 'REJECTED_STAGE2_ABSOLUTE_FLOOR' : 'REJECT');

  return Object.freeze({
    ...baseJudge,
    verdict,
    absoluteFloors,
    failureReasons: Object.freeze(combinedFailures)
  });
}

/**
 * Sealed Holdout Gate Judge (Phase 4 Stage 3):
 * Invoked ONLY after a candidate passes stride=2 and stride=1 screening.
 * Returns both an internal audit verdict and a strictly opaque LLM-safe status
 * (`REJECTED_AT_SEALED_GATE` with ZERO Holdout metrics exposed to LLM critique!).
 */
export function judgeSealedHoldout({
  holdoutReport,
  thresholds: overrides = {}
} = {}) {
  const th = { ...PROMOTION_THRESHOLDS, ...overrides };
  const valid = Boolean(holdoutReport?.valid);
  const sandboxErrors = Number(holdoutReport?.sandboxErrors || 0);
  const riskViolationsCount = Number(holdoutReport?.riskViolationsCount || 0);
  const h = holdoutReport?.holdout || null;
  const killSwitchTripped = Boolean(h?.killSwitchTripped);
  const trades = Number(h?.totalTrades || 0);
  const netR = round2(h?.netR || 0);
  const pf = round2(h?.profitFactor || 0);
  const maxDdPct = round2(h?.maxDrawdownPct || 0);

  const passed = Boolean(
    valid &&
    sandboxErrors === 0 &&
    riskViolationsCount === 0 &&
    h &&
    !killSwitchTripped &&
    trades >= th.MIN_HOLDOUT_TRADES &&
    netR > 0 &&
    pf >= th.MIN_HOLDOUT_PROFIT_FACTOR &&
    maxDdPct <= th.MAX_HOLDOUT_DD_PCT
  );

  return Object.freeze({
    contractVersion: PROMOTION_JUDGE_VERSION,
    evaluatedAtUtc: new Date().toISOString(),
    passed,
    verdict: passed ? 'PROMOTE_TO_SHADOW' : 'REJECTED_AT_SEALED_GATE',
    opaqueStatusForLlm: passed ? 'PROMOTED_TO_SHADOW' : 'REJECTED_AT_SEALED_GATE',
    // Audit-only metrics for admin Telegram digest / sealed registry (NEVER passed to LLM!)
    sealedAudit: Object.freeze({
      trades,
      netR,
      profitFactor: pf,
      maxDrawdownPct: maxDdPct,
      killSwitchTripped,
      sandboxErrors,
      riskViolationsCount
    })
  });
}

/**
 * End-to-end Phase 3 Validation Gate Orchestrator:
 *   1. Runs `astSecurityGate` on candidate source (immediate REJECT on violation)
 *   2. Runs Purged & Embargoed WFA + 20% Holdout + 2.0x Stress + Perturbation
 *      for both candidate (via Worker Sandbox) and active baseline
 *   3. Returns the structured Promotion Judge scorecard.
 */
export async function evaluateAndJudgeCandidate({
  candidateSource,
  baselineSource = null,
  baselineReport = null,
  candlesBySymbol,
  realTickSpreadStats = {},
  wfaOptions = {},
  thresholds = {}
} = {}) {
  // 1. Pre-flight AST Security Gate before touching Worker or WFA
  const astCheck = verifyStrategySourceAst(candidateSource);
  if (!astCheck.passed) {
    const rejectedReport = {
      valid: false,
      astPassed: false,
      astReport: astCheck,
      sandboxErrors: 0,
      riskViolationsCount: astCheck.violations.length,
      reason: `AST_SECURITY_VIOLATION (${astCheck.violations.map((v) => v.code).join(', ')})`,
      strategy: { id: 'rejected_by_ast_gate', version: '0.0.0', hypothesis: '' }
    };
    return judgePromotion({
      candidateReport: rejectedReport,
      baselineReport: baselineReport || { valid: true, combinedOos: {}, holdout: {} },
      thresholds
    });
  }

  // 2. Run Baseline Purged WFA if a precomputed baselineReport was not supplied
  const resolvedBaseline = baselineReport || (
    baselineSource
      ? await runPurgedWalkForwardValidation({
        candidateSource: baselineSource,
        candlesBySymbol,
        realTickSpreadStats,
        options: wfaOptions
      })
      : { valid: true, strategy: { id: 'empty_baseline', version: '0.0.0' }, combinedOos: {}, holdout: {} }
  );

  // 3. Run Candidate Purged WFA inside isolated Worker Sandbox
  let candidateReport;
  try {
    candidateReport = await runPurgedWalkForwardValidation({
      candidateSource,
      candlesBySymbol,
      realTickSpreadStats,
      options: wfaOptions
    });
  } catch (err) {
    candidateReport = {
      valid: false,
      astPassed: true,
      astReport: astCheck,
      sandboxErrors: 1,
      riskViolationsCount: 1,
      reason: err?.message || String(err),
      strategy: { id: 'sandbox_rejected_candidate', version: '0.0.0', hypothesis: '' }
    };
  }

  return judgePromotion({
    candidateReport,
    baselineReport: resolvedBaseline,
    thresholds
  });
}

export default Object.freeze({
  PROMOTION_JUDGE_VERSION,
  PROMOTION_THRESHOLDS,
  computeRiskAdjustedScore,
  evaluateStage2AbsoluteFloors,
  judgePromotion,
  judgePreHoldoutScreening,
  judgeSealedHoldout,
  evaluateAndJudgeCandidate
});
