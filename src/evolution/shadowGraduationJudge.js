/**
 * ============================================================================
 * shadowGraduationJudge.js — Objective 5-Gate Shadow -> Phase 5 Graduation Judge
 * ============================================================================
 * Evaluates active SHADOW Challengers against the locked Phase 4 -> Phase 5
 * Graduation Constitution using persisted Shadow trades, Slot-1 Baseline Mirror
 * parity logs, and admin-only sealed Stage-3 Holdout metrics.
 *
 * Non-Negotiable Phase 4 Invariants:
 *   • ZERO automated promotion to LIVE (`PHASE4_LIVE_PROMOTION_FORBIDDEN` stays
 *     strictly enforced). Passing all 5 gates emits ONLY a tamper-evident, frozen
 *     `READY_FOR_PHASE5_FOUNDER_APPROVAL` handoff ticket requiring explicit manual
 *     Founder sign-off in Phase 5.
 *   • ZERO MT5/broker write imports.
 *   • ZERO Holdout leakage back into LLM-visible artifacts (`_sealedAdminOnly`
 *     is consumed strictly in-memory for Admin graduation evaluation).
 * ============================================================================
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARD_RISK_CONSTITUTION } from '../core/riskKernel.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

export const DEFAULT_PHASE5_TICKETS_DIR = path.resolve(ROOT, '../data/phase5_graduation_tickets');
export const SHADOW_GRADUATION_JUDGE_VERSION = '1.0';

export const SHADOW_GRADUATION_THRESHOLDS = Object.freeze({
  MIN_SHADOW_TRADING_DAYS: 15,
  MIN_SHADOW_CLOSED_TRADES: 25,
  MIN_MIRROR_SIGNAL_MATCH_PCT: 98.0,
  MAX_MIRROR_MEAN_ABS_DRIFT_R: 0.15,
  MAX_DEGRADED_QUOTE_SHARE_PCT: 5.0,
  MAX_SHADOW_DD_PCT: HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT, // 4.50%
  BASELINE_DD_BUFFER_PCT: 0.5,
  HYBRID_DD_FLOOR_PCT: 2.0,
  MIN_HOLDOUT_RETENTION_RATIO: 0.65, // Max 35% expectancy decay vs sealed Stage-3 Holdout
  MIN_SHADOW_PROFIT_FACTOR: 1.10
});

const FATAL_RUNTIME_CODES = new Set([
  'SANDBOX_TIMEOUT',
  'SANDBOX_OOM',
  'STRATEGY_CONTRACT_VIOLATION',
  'NON_DETERMINISTIC_STATE',
  'RISK_KERNEL_BREACH',
  'RISK_SHIELD_BREACH'
]);

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.getOwnPropertyNames(obj)) {
    const val = obj[key];
    if (val !== null && typeof val === 'object' && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

/**
 * Computes Shadow Challenger performance metrics from its closed virtual trades
 * and account equity state.
 */
export function computeShadowAccountMetrics(account = {}) {
  const closedTrades = Array.isArray(account?.closedTrades) ? account.closedTrades : [];
  const activeDaySet = new Set();
  for (const t of closedTrades) {
    if (typeof t.openedAtUtc === 'string' && t.openedAtUtc.length >= 10) activeDaySet.add(t.openedAtUtc.slice(0, 10));
    if (typeof t.closedAtUtc === 'string' && t.closedAtUtc.length >= 10) activeDaySet.add(t.closedAtUtc.slice(0, 10));
  }
  for (const d of (Array.isArray(account?.activeTradingDates) ? account.activeTradingDates : [])) {
    if (typeof d === 'string' && d.length >= 10) activeDaySet.add(d.slice(0, 10));
  }

  let netR = 0;
  let posR = 0;
  let negR = 0;
  let wins = 0;
  let netPnlUsd = 0;
  for (const t of closedTrades) {
    const r = Number(t.realizedR || 0);
    netR += r;
    netPnlUsd += Number(t.netPnlUsd || 0);
    if (r > 0) {
      wins++;
      posR += r;
    } else if (r < 0) {
      negR += Math.abs(r);
    }
  }

  const n = closedTrades.length;
  const expectancyR = n > 0 ? round3(netR / n) : 0;
  const profitFactor = negR > 0 ? round2(posR / negR) : (posR > 0 ? 99.99 : 0);
  const winRatePct = n > 0 ? round2((wins / n) * 100) : 0;

  const eq = Number(account?.equityUsd ?? HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD);
  const hwm = Number(account?.highWaterMarkUsd ?? eq);
  const liveDdPct = hwm > 0 ? round2(Math.max(0, ((hwm - eq) / hwm) * 100)) : 0;
  const recordedMaxDdPct = round2(Math.max(Number(account?.maxDrawdownPct || 0), liveDdPct));

  return {
    distinctTradingDays: activeDaySet.size,
    closedTradesCount: n,
    winRatePct,
    netR: round2(netR),
    expectancyR,
    profitFactor,
    netPnlUsd: round2(netPnlUsd),
    equityUsd: round2(eq),
    highWaterMarkUsd: round2(hwm),
    maxDrawdownPct: recordedMaxDdPct
  };
}

/**
 * Computes Slot-1 Baseline Shadow Mirror parity statistics vs Live Baseline.
 */
export function computeBaselineMirrorParityStats(mirrorAccount = null) {
  if (!mirrorAccount || typeof mirrorAccount !== 'object') {
    return {
      available: false,
      slotsCompared: 0,
      signalMatchPct: 0,
      meanAbsDriftR: null,
      meanAbsSpreadDriftPips: null,
      degradedQuoteSharePct: 0,
      baselineShadowMaxDdPct: 0
    };
  }

  const div = mirrorAccount.divergenceStats || {};
  const parityLog = Array.isArray(mirrorAccount.mirrorParityLog) ? mirrorAccount.mirrorParityLog : [];
  const evalCount = Math.max(Number(mirrorAccount.evaluationCount || 0), parityLog.length);

  let signalMatchPct = 0;
  let slotsCompared = Number(div.slotsCompared || 0);
  if (slotsCompared > 0) {
    const matched = Number(div.matchingDirectionSlots || 0);
    const totalSignals = matched + Number(div.shadowOnlySignals || 0) + Number(div.liveOnlySignals || 0);
    signalMatchPct = totalSignals > 0
      ? round2((matched / totalSignals) * 100)
      : round2((matched / slotsCompared) * 100);
  } else if (parityLog.length > 0) {
    slotsCompared = parityLog.length;
    const exactCount = parityLog.filter((e) => Boolean(e.exactParity)).length;
    signalMatchPct = round2((exactCount / parityLog.length) * 100);
  }

  // Mean absolute fill/spread drift in R (explicit fillDriftR or estimated from closed mirrorParity trades)
  const driftRSamples = [];
  const spreadPipsSamples = [];
  for (const t of (Array.isArray(mirrorAccount.closedTrades) ? mirrorAccount.closedTrades : [])) {
    const mp = t?.mirrorParity;
    if (!mp) continue;
    if (Number.isFinite(Number(mp.fillDriftR))) {
      driftRSamples.push(Math.abs(Number(mp.fillDriftR)));
    } else if (Number.isFinite(Number(mp.entrySpreadDriftPips)) || Number.isFinite(Number(mp.exitSpreadDriftPips))) {
      const pipDrift = Math.abs(Number(mp.entrySpreadDriftPips || 0)) + Math.abs(Number(mp.exitSpreadDriftPips || 0));
      spreadPipsSamples.push(pipDrift);
      const slDist = Math.abs(Number(t.entryPrice || 0) - Number(t.initialStopLoss || 0));
      const estR = slDist > 0 && Number(t.initialRiskUsd || 0) > 0
        ? Math.min(2, pipDrift * 0.01) // conservative proxy if explicit fillDriftR unavailable
        : 0;
      driftRSamples.push(estR);
    }
  }
  for (const entry of parityLog) {
    if (Number.isFinite(Number(entry.fillDriftR))) {
      driftRSamples.push(Math.abs(Number(entry.fillDriftR)));
    }
    if (entry?.spreadSnapshot && typeof entry.spreadSnapshot === 'object') {
      for (const s of Object.values(entry.spreadSnapshot)) {
        if (Number.isFinite(Number(s?.driftVsTypicalPips))) {
          spreadPipsSamples.push(Math.abs(Number(s.driftVsTypicalPips)));
        }
      }
    }
  }

  const meanAbsDriftR = driftRSamples.length > 0
    ? round3(driftRSamples.reduce((a, b) => a + b, 0) / driftRSamples.length)
    : 0;
  const meanAbsSpreadDriftPips = spreadPipsSamples.length > 0
    ? round2(spreadPipsSamples.reduce((a, b) => a + b, 0) / spreadPipsSamples.length)
    : 0;

  const degradedCount = Number(mirrorAccount.degradedQuoteCount || 0) ||
    parityLog.filter((e) => Boolean(e.degradedQuoteBar)).length;
  const degradedQuoteSharePct = evalCount > 0 ? round2((degradedCount / evalCount) * 100) : 0;

  const mirrorMetrics = computeShadowAccountMetrics(mirrorAccount);

  return {
    available: slotsCompared > 0,
    slotsCompared,
    signalMatchPct,
    meanAbsDriftR,
    meanAbsSpreadDriftPips,
    degradedQuoteSharePct,
    baselineShadowMaxDdPct: mirrorMetrics.maxDrawdownPct
  };
}

/**
 * Builds a tamper-evident frozen Phase 5 Founder Approval Ticket (ZERO LIVE execution).
 */
export function buildPhase5HandoffTicket({
  challengerRecord,
  shadowMetrics,
  mirrorParity,
  gates,
  graduationTimestampUtc = new Date().toISOString()
}) {
  const strategyId = challengerRecord?.strategyKey ||
    `${challengerRecord?.id || 'unknown'}@${challengerRecord?.version || '0.0.0'}`;
  const body = {
    ticketVersion: '1.0',
    verdict: 'READY_FOR_PHASE5_FOUNDER_APPROVAL',
    strategyId,
    sourceSha256: challengerRecord?.sha256 || null,
    generation: challengerRecord?.generation ?? null,
    lineagePath: Array.isArray(challengerRecord?.lineagePath) ? challengerRecord.lineagePath.slice() : [strategyId],
    deploymentProfile: challengerRecord?.deploymentProfile || {
      scenarioId: 'DEFAULT_NATIVE_010',
      initialEquityUsd: HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD,
      minLot: 0.10,
      lotStep: 0.10,
      excludeSymbols: []
    },
    graduationTimestampUtc,
    requiredManualApproval: true,
    autoLivePromotionForbidden: true,
    autoRollbackDdPct: HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT,
    shadowPerformance: {
      distinctTradingDays: shadowMetrics.distinctTradingDays,
      closedTrades: shadowMetrics.closedTradesCount,
      netR: shadowMetrics.netR,
      expectancyR: shadowMetrics.expectancyR,
      profitFactor: shadowMetrics.profitFactor,
      maxDrawdownPct: shadowMetrics.maxDrawdownPct
    },
    baselineMirrorParity: {
      slotsCompared: mirrorParity.slotsCompared,
      signalMatchPct: mirrorParity.signalMatchPct,
      meanAbsDriftR: mirrorParity.meanAbsDriftR,
      degradedQuoteSharePct: mirrorParity.degradedQuoteSharePct
    },
    gatesPassed: gates.map((g) => ({ name: g.name, passed: g.passed }))
  };

  const canonical = JSON.stringify(body);
  const ticketSha256 = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');

  return deepFreeze({
    ticketSha256,
    ...body
  });
}

/**
 * Safely writes a Phase 5 Handoff Ticket strictly inside `ticketsDir`.
 */
export function writePhase5HandoffTicket(ticket, ticketsDir = DEFAULT_PHASE5_TICKETS_DIR) {
  if (!ticket || ticket.verdict !== 'READY_FOR_PHASE5_FOUNDER_APPROVAL') {
    throw new Error('PHASE5_TICKET_ERROR: refusing to write ticket without READY_FOR_PHASE5_FOUNDER_APPROVAL verdict');
  }
  const safeName = String(ticket.strategyId || 'strategy').replace(/[^a-zA-Z0-9._-]/g, '_');
  const stamp = String(ticket.graduationTimestampUtc || new Date().toISOString()).replace(/[:.]/g, '-');
  const resolvedDir = path.resolve(ticketsDir);
  const targetPath = path.resolve(resolvedDir, `${safeName}_${stamp}.ticket.json`);
  if (!targetPath.startsWith(resolvedDir + path.sep)) {
    throw new Error(`PHASE5_TICKET_PATH_TRAVERSAL: ${targetPath} escapes ${resolvedDir}`);
  }
  fs.mkdirSync(resolvedDir, { recursive: true });
  fs.writeFileSync(targetPath, JSON.stringify(ticket, null, 2), 'utf8');
  return targetPath;
}

/**
 * Evaluates an active SHADOW Challenger across all 5 Phase 4 -> Phase 5
 * Graduation Gates and returns a deeply frozen scorecard + optional Phase 5
 * Founder Approval Ticket.
 */
export function judgeShadowGraduation({
  challengerRecord = {},
  challengerAccount = {},
  mirrorAccount = null,
  sealedHoldoutAdminOnly = null,
  thresholds: overrides = {},
  ticketsDir = DEFAULT_PHASE5_TICKETS_DIR,
  writeTicket = false,
  nowIso = null
} = {}) {
  const th = { ...SHADOW_GRADUATION_THRESHOLDS, ...overrides };
  const strategyKey = challengerRecord?.strategyKey ||
    `${challengerRecord?.id || 'unknown'}@${challengerRecord?.version || '0.0.0'}`;
  const metrics = computeShadowAccountMetrics(challengerAccount);
  const parity = computeBaselineMirrorParityStats(mirrorAccount);

  // Admin-only sealed Stage-3 Holdout reference (NEVER written back to LLM-visible fields!)
  const sealedRef = sealedHoldoutAdminOnly || challengerRecord?._sealedAdminOnly || null;
  const sealedHoldoutExpR = sealedRef
    ? (Number.isFinite(Number(sealedRef.expectancyR))
      ? Number(sealedRef.expectancyR)
      : (Number(sealedRef.trades) > 0 ? round3(Number(sealedRef.netR || 0) / Number(sealedRef.trades)) : null))
    : null;

  const gates = [];
  const pushGate = (name, passed, actual, threshold, detail) => {
    gates.push({ name, passed: Boolean(passed), actual, threshold, detail });
  };

  // Gate 1: MIN_SHADOW_DURATION_AND_SAMPLE (>= 15 active trading days & >= 25 closed shadow trades)
  const g1Passed =
    metrics.distinctTradingDays >= th.MIN_SHADOW_TRADING_DAYS &&
    metrics.closedTradesCount >= th.MIN_SHADOW_CLOSED_TRADES;
  pushGate(
    'MIN_SHADOW_DURATION_AND_SAMPLE',
    g1Passed,
    { distinctTradingDays: metrics.distinctTradingDays, closedTrades: metrics.closedTradesCount },
    { minDays: th.MIN_SHADOW_TRADING_DAYS, minTrades: th.MIN_SHADOW_CLOSED_TRADES },
    g1Passed
      ? `Sample complete (${metrics.distinctTradingDays} days, ${metrics.closedTradesCount} trades)`
      : `Accumulating shadow sample (${metrics.distinctTradingDays}/${th.MIN_SHADOW_TRADING_DAYS} days, ${metrics.closedTradesCount}/${th.MIN_SHADOW_CLOSED_TRADES} trades)`
  );

  // Gate 2: BASELINE_MIRROR_PARITY (>= 98.0% signal match, <= 0.15R drift, <= 5.0% degraded quotes)
  const g2Passed =
    parity.available &&
    parity.signalMatchPct >= th.MIN_MIRROR_SIGNAL_MATCH_PCT &&
    parity.meanAbsDriftR !== null &&
    parity.meanAbsDriftR <= th.MAX_MIRROR_MEAN_ABS_DRIFT_R &&
    parity.degradedQuoteSharePct <= th.MAX_DEGRADED_QUOTE_SHARE_PCT;
  pushGate(
    'BASELINE_MIRROR_PARITY',
    g2Passed,
    {
      available: parity.available,
      signalMatchPct: parity.signalMatchPct,
      meanAbsDriftR: parity.meanAbsDriftR,
      degradedQuoteSharePct: parity.degradedQuoteSharePct
    },
    {
      minSignalMatchPct: th.MIN_MIRROR_SIGNAL_MATCH_PCT,
      maxMeanAbsDriftR: th.MAX_MIRROR_MEAN_ABS_DRIFT_R,
      maxDegradedQuoteSharePct: th.MAX_DEGRADED_QUOTE_SHARE_PCT
    },
    g2Passed
      ? `Mirror parity verified (${parity.signalMatchPct}% match, ${parity.meanAbsDriftR}R drift, ${parity.degradedQuoteSharePct}% degraded)`
      : (!parity.available
        ? 'Slot-1 Baseline Mirror parity telemetry unavailable yet'
        : `Mirror parity failed (match=${parity.signalMatchPct}% vs >=${th.MIN_MIRROR_SIGNAL_MATCH_PCT}%, drift=${parity.meanAbsDriftR}R vs <=${th.MAX_MIRROR_MEAN_ABS_DRIFT_R}R, degraded=${parity.degradedQuoteSharePct}% vs <=${th.MAX_DEGRADED_QUOTE_SHARE_PCT}%)`)
  );

  // Gate 3: SHADOW_DRAWDOWN_DISCIPLINE (<= 4.50% AND <= min(4.5, max(baselineShadowMaxDD + 0.5, 2.0)))
  const maxAllowedShadowDdPct = round2(
    Math.min(
      th.MAX_SHADOW_DD_PCT,
      Math.max(parity.baselineShadowMaxDdPct + th.BASELINE_DD_BUFFER_PCT, th.HYBRID_DD_FLOOR_PCT)
    )
  );
  const g3Passed =
    metrics.maxDrawdownPct <= th.MAX_SHADOW_DD_PCT &&
    metrics.maxDrawdownPct <= maxAllowedShadowDdPct;
  pushGate(
    'SHADOW_DRAWDOWN_DISCIPLINE',
    g3Passed,
    { shadowMaxDdPct: metrics.maxDrawdownPct, baselineShadowMaxDdPct: parity.baselineShadowMaxDdPct },
    { hardRollbackDdPct: th.MAX_SHADOW_DD_PCT, maxAllowedShadowDdPct },
    g3Passed
      ? `Shadow MaxDD ${metrics.maxDrawdownPct}% <= ${maxAllowedShadowDdPct}% (hard cap ${th.MAX_SHADOW_DD_PCT}%)`
      : `Shadow MaxDD ${metrics.maxDrawdownPct}% breached ceiling ${maxAllowedShadowDdPct}% (hard cap ${th.MAX_SHADOW_DD_PCT}%)`
  );

  // Gate 4: LIVE_VS_HOLDOUT_DECAY_CHECK (Admin-Only Sealed Reference: Exp > 0, >= 65% of Holdout Exp, PF >= 1.10)
  const minRequiredExpR = sealedHoldoutExpR !== null && sealedHoldoutExpR > 0
    ? round3(sealedHoldoutExpR * th.MIN_HOLDOUT_RETENTION_RATIO)
    : null;
  const retentionRatio = sealedHoldoutExpR !== null && sealedHoldoutExpR > 0
    ? round3(metrics.expectancyR / sealedHoldoutExpR)
    : null;
  const g4Passed = Boolean(
    sealedHoldoutExpR !== null &&
    sealedHoldoutExpR > 0 &&
    metrics.expectancyR > 0 &&
    metrics.expectancyR >= minRequiredExpR &&
    metrics.profitFactor >= th.MIN_SHADOW_PROFIT_FACTOR
  );
  pushGate(
    'LIVE_VS_HOLDOUT_DECAY_CHECK',
    g4Passed,
    {
      shadowExpectancyR: metrics.expectancyR,
      shadowProfitFactor: metrics.profitFactor,
      retentionRatioVsSealedHoldout: retentionRatio
    },
    {
      minRetentionRatio: th.MIN_HOLDOUT_RETENTION_RATIO,
      minShadowProfitFactor: th.MIN_SHADOW_PROFIT_FACTOR
    },
    g4Passed
      ? `Shadow edge retained (${Math.round((retentionRatio || 0) * 100)}% of sealed Holdout Exp, PF ${metrics.profitFactor})`
      : (sealedHoldoutExpR === null
        ? 'Missing admin-only sealed Stage-3 Holdout reference'
        : `Shadow decay/PF failure (Exp ${metrics.expectancyR}R, retention=${retentionRatio !== null ? Math.round(retentionRatio * 100) + '%' : 'n/a'} vs >=${Math.round(th.MIN_HOLDOUT_RETENTION_RATIO * 100)}%, PF ${metrics.profitFactor} vs >=${th.MIN_SHADOW_PROFIT_FACTOR})`)
  );

  // Gate 5: OPERATIONAL_INTEGRITY (0 sandbox/contract/risk breaches & currently SHADOW, not QUARANTINED)
  const runtimeEvents = Array.isArray(challengerAccount?.runtimeEvents) ? challengerAccount.runtimeEvents : [];
  const fatalRuntimeEvents = runtimeEvents.filter((ev) => {
    const code = typeof ev === 'string' ? ev.toUpperCase() : String(ev?.code || ev?.type || '').toUpperCase();
    return FATAL_RUNTIME_CODES.has(code);
  });
  const isShadowActive = String(challengerRecord?.state || '').toUpperCase() === 'SHADOW' && !challengerAccount?.quarantined;
  const g5Passed = fatalRuntimeEvents.length === 0 && isShadowActive;
  pushGate(
    'OPERATIONAL_INTEGRITY',
    g5Passed,
    {
      state: challengerRecord?.state || 'UNKNOWN',
      quarantinedFlag: Boolean(challengerAccount?.quarantined),
      fatalRuntimeViolations: fatalRuntimeEvents.length
    },
    { requiredState: 'SHADOW', maxViolations: 0 },
    g5Passed
      ? 'Zero sandbox/contract/risk breaches; active SHADOW state verified'
      : `Operational integrity failure (state=${challengerRecord?.state || 'UNKNOWN'}, quarantined=${Boolean(challengerAccount?.quarantined)}, violations=${fatalRuntimeEvents.length})`
  );

  const passedGates = gates.filter((g) => g.passed).length;
  const allPassed = passedGates === gates.length;

  // Determine final graduation verdict:
  //   • QUARANTINED: DD cap breach, operational violation, OR full sample matured with decay failure
  //   • READY_FOR_PHASE5_FOUNDER_APPROVAL: 5/5 gates PASS
  //   • CONTINUE_SHADOW: healthy challenger still accumulating sample/parity
  const hardQuarantine =
    !g3Passed ||
    !g5Passed ||
    (metrics.closedTradesCount >= th.MIN_SHADOW_CLOSED_TRADES && !g4Passed);

  const verdict = allPassed
    ? 'READY_FOR_PHASE5_FOUNDER_APPROVAL'
    : (hardQuarantine ? 'QUARANTINED' : 'CONTINUE_SHADOW');

  let handoffTicket = null;
  let ticketFilePath = null;
  if (verdict === 'READY_FOR_PHASE5_FOUNDER_APPROVAL') {
    handoffTicket = buildPhase5HandoffTicket({
      challengerRecord,
      shadowMetrics: metrics,
      mirrorParity: parity,
      gates,
      graduationTimestampUtc: nowIso || new Date().toISOString()
    });
    if (writeTicket) {
      ticketFilePath = writePhase5HandoffTicket(handoffTicket, ticketsDir);
    }
  }

  return deepFreeze({
    judgeVersion: SHADOW_GRADUATION_JUDGE_VERSION,
    evaluatedAtUtc: nowIso || new Date().toISOString(),
    strategyKey,
    verdict,
    passedGates,
    totalGates: gates.length,
    shadowMetrics: metrics,
    mirrorParity: parity,
    gates,
    failureReasons: gates.filter((g) => !g.passed).map((g) => `${g.name}: ${g.detail}`),
    handoffTicket,
    ticketFilePath
  });
}

export default Object.freeze({
  DEFAULT_PHASE5_TICKETS_DIR,
  SHADOW_GRADUATION_JUDGE_VERSION,
  SHADOW_GRADUATION_THRESHOLDS,
  computeShadowAccountMetrics,
  computeBaselineMirrorParityStats,
  buildPhase5HandoffTicket,
  writePhase5HandoffTicket,
  judgeShadowGraduation
});
