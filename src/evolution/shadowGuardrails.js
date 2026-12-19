/**
 * ============================================================================
 * shadowGuardrails.js — Real-Time Shadow Auto-Quarantine Guardrails (Phase 4H)
 * ============================================================================
 * Continuous operational safety layer wired non-blockingly into
 * `shadowModeRunner.js` (ZERO MT5/broker imports, ZERO live-path latency):
 *
 *   1. Hard Virtual DD Rollback (`SHADOW_DD_CAP_BREACH`):
 *      Bound strictly to locked `HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT`
 *      (`4.50%`). If any active challenger's virtual drawdown from virtual HWM
 *      reaches `>= 4.50%`, immediately transitions it to `QUARANTINED` in
 *      `strategyRegistry.js` and emits a structured admin alert payload.
 *   2. Zero-Tolerance Runtime Safety Kill (`SHADOW_RUNTIME_VIOLATION`):
 *      Any single occurrence of `SANDBOX_TIMEOUT`, `SANDBOX_OOM`,
 *      `STRATEGY_CONTRACT_VIOLATION`, or `NON_DETERMINISTIC_STATE` immediately
 *      quarantines the offending challenger.
 *   3. Latency Drift Warning (`SHADOW_LATENCY_DRIFT`):
 *      Tracks rolling 20-bar snapshot execution latencies; emits a non-fatal
 *      warning when p95 latency exceeds `250ms` across 20 consecutive bars.
 *   4. Baseline Shadow Mirror Protection (Slot 1 of 3):
 *      NEVER auto-quarantines or evicts Slot 1 (`isBaselineMirror: true` /
 *      `role: 'SHADOW_MIRROR'`) on DD breaches — only emits non-fatal operational
 *      warnings for degraded quotes or mirror parity drift.
 * ============================================================================
 */

import { HARD_RISK_CONSTITUTION } from '../core/riskKernel.js';

export const SHADOW_GUARDRAIL_THRESHOLDS = Object.freeze({
  MAX_VIRTUAL_DD_PCT: HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT, // 4.50% (locked Tier B)
  LATENCY_DRIFT_P95_MS: 250,
  LATENCY_WINDOW_BARS: 20,
  FATAL_RUNTIME_EVENT_CODES: Object.freeze([
    'SANDBOX_TIMEOUT',
    'SANDBOX_OOM',
    'STRATEGY_CONTRACT_VIOLATION',
    'NON_DETERMINISTIC_STATE'
  ])
});

const FATAL_EVENT_SET = new Set(SHADOW_GUARDRAIL_THRESHOLDS.FATAL_RUNTIME_EVENT_CODES);

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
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

function extractEventCode(ev) {
  if (!ev) return '';
  if (typeof ev === 'string') return ev.trim().toUpperCase();
  if (typeof ev === 'object') {
    return String(ev.code || ev.type || ev.errorCode || '').trim().toUpperCase();
  }
  return '';
}

function computeP95(values = []) {
  const nums = (values || []).map(Number).filter((v) => Number.isFinite(v) && v >= 0);
  if (!nums.length) return 0;
  const sorted = nums.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return round2(sorted[idx]);
}

/**
 * Pure deterministic evaluator of Shadow Mode candidate health.
 * Returns a deeply frozen health verdict + structured `adminAlert` payload.
 */
export function evaluateShadowCandidateHealth({
  candidateRecord = {},
  virtualEquity = HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD,
  virtualHighWaterMark = HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD,
  runtimeEvents = [],
  recentLatenciesMs = [],
  degradedQuoteBar = false,
  mirrorParityDrift = false
} = {}) {
  const strategyKey = candidateRecord?.strategyKey ||
    (candidateRecord?.id && candidateRecord?.version ? `${candidateRecord.id}@${candidateRecord.version}` : 'unknown@0.0.0');
  const isBaselineMirror = Boolean(
    candidateRecord?.isBaselineMirror || candidateRecord?.role === 'SHADOW_MIRROR'
  );

  const eq = Number(virtualEquity);
  const hwm = Number(virtualHighWaterMark);
  const virtualDdPct = (Number.isFinite(hwm) && hwm > 0 && Number.isFinite(eq))
    ? round2(Math.max(0, ((hwm - eq) / hwm) * 100))
    : 0;

  const ddLimitPct = SHADOW_GUARDRAIL_THRESHOLDS.MAX_VIRTUAL_DD_PCT;
  const warnings = [];
  const violations = [];

  // 1. Inspect runtime events for zero-tolerance safety breaches
  const fatalHits = [];
  for (const ev of (Array.isArray(runtimeEvents) ? runtimeEvents : [])) {
    const code = extractEventCode(ev);
    if (FATAL_EVENT_SET.has(code)) {
      fatalHits.push({
        code,
        detail: typeof ev === 'object' ? String(ev.message || ev.detail || code) : code,
        atUtc: typeof ev === 'object' ? (ev.atUtc || null) : null
      });
    }
  }

  // 2. Inspect rolling 20-bar p95 latency drift (> 250ms warning)
  const windowBars = SHADOW_GUARDRAIL_THRESHOLDS.LATENCY_WINDOW_BARS;
  const latArr = Array.isArray(recentLatenciesMs)
    ? recentLatenciesMs.slice(-windowBars).map(Number).filter((v) => Number.isFinite(v) && v >= 0)
    : [];
  const p95LatencyMs = computeP95(latArr);
  if (latArr.length >= windowBars && p95LatencyMs > SHADOW_GUARDRAIL_THRESHOLDS.LATENCY_DRIFT_P95_MS) {
    warnings.push({
      code: 'SHADOW_LATENCY_DRIFT',
      severity: 'WARN',
      p95LatencyMs,
      thresholdMs: SHADOW_GUARDRAIL_THRESHOLDS.LATENCY_DRIFT_P95_MS,
      windowBars: latArr.length,
      detail: `Rolling ${latArr.length}-bar p95 latency ${p95LatencyMs}ms exceeds ${SHADOW_GUARDRAIL_THRESHOLDS.LATENCY_DRIFT_P95_MS}ms`
    });
  }

  // 3. Operational warnings for Baseline Shadow Mirror (NEVER auto-quarantine Slot 1!)
  if (isBaselineMirror) {
    if (degradedQuoteBar) {
      warnings.push({
        code: 'MIRROR_DEGRADED_QUOTE_BAR',
        severity: 'WARN',
        detail: 'Baseline Shadow Mirror evaluated on degraded fallback quotes'
      });
    }
    if (mirrorParityDrift) {
      warnings.push({
        code: 'MIRROR_PARITY_DRIFT',
        severity: 'WARN',
        detail: 'Baseline Shadow Mirror signal differed from Live Baseline on current slot'
      });
    }
    if (virtualDdPct >= ddLimitPct) {
      warnings.push({
        code: 'MIRROR_DD_OBSERVATION_ONLY',
        severity: 'INFO',
        virtualDdPct,
        thresholdPct: ddLimitPct,
        detail: `Slot 1 Baseline Shadow Mirror DD ${virtualDdPct}% >= ${ddLimitPct}% (mirror control is NEVER auto-quarantined)`
      });
    }
    if (fatalHits.length > 0) {
      warnings.push({
        code: 'MIRROR_RUNTIME_WARNING',
        severity: 'WARN',
        events: fatalHits,
        detail: `Baseline Shadow Mirror recorded runtime event(s): ${fatalHits.map((f) => f.code).join(', ')} (mirror control preserved)`
      });
    }

    return deepFreeze({
      strategyKey,
      isBaselineMirror: true,
      healthy: fatalHits.length === 0 && !mirrorParityDrift,
      quarantined: false,
      action: warnings.length > 0 ? 'WARN_ONLY' : 'CONTINUE_SHADOW',
      reason: warnings.length > 0 ? warnings[0].code : 'HEALTHY',
      virtualDdPct,
      rollbackDdLimitPct: ddLimitPct,
      p95LatencyMs,
      latencySamplesCount: latArr.length,
      warnings,
      violations: [],
      adminAlert: warnings.length > 0
        ? {
          level: 'WARN',
          strategyKey,
          isBaselineMirror: true,
          reason: warnings[0].code,
          detail: warnings.map((w) => w.detail).join(' | '),
          virtualDdPct,
          p95LatencyMs
        }
        : null
    });
  }

  // 4. Challenger hard quarantine rules (Runtime Violation takes precedence, then DD Rollback)
  if (fatalHits.length > 0) {
    violations.push({
      code: 'SHADOW_RUNTIME_VIOLATION',
      triggerEvents: fatalHits,
      detail: `Zero-tolerance runtime breach: ${fatalHits.map((f) => f.code).join(', ')}`
    });
  }
  if (virtualDdPct >= ddLimitPct) {
    violations.push({
      code: 'SHADOW_DD_CAP_BREACH',
      virtualDdPct,
      thresholdPct: ddLimitPct,
      detail: `Virtual DD ${virtualDdPct}% reached/exceeded locked LLM rollback cap ${ddLimitPct}%`
    });
  }

  const quarantined = violations.length > 0;
  const primaryReason = quarantined
    ? violations[0].code
    : (warnings.length > 0 ? warnings[0].code : 'HEALTHY');

  const adminAlert = quarantined
    ? {
      level: 'CRITICAL',
      action: 'AUTO_QUARANTINE',
      strategyKey,
      isBaselineMirror: false,
      reason: primaryReason,
      virtualDdPct,
      rollbackDdLimitPct: ddLimitPct,
      p95LatencyMs,
      violations: violations.map((v) => v.detail),
      detail: `🚨 SHADOW AUTO-QUARANTINE [${strategyKey}] (${primaryReason}): ${violations.map((v) => v.detail).join(' | ')}`
    }
    : (warnings.length > 0
      ? {
        level: 'WARN',
        action: 'WARN_ONLY',
        strategyKey,
        isBaselineMirror: false,
        reason: primaryReason,
        virtualDdPct,
        rollbackDdLimitPct: ddLimitPct,
        p95LatencyMs,
        detail: `⚠️ SHADOW WARNING [${strategyKey}] (${primaryReason}): ${warnings.map((w) => w.detail).join(' | ')}`
      }
      : null);

  return deepFreeze({
    strategyKey,
    isBaselineMirror: false,
    healthy: !quarantined && warnings.length === 0,
    quarantined,
    action: quarantined ? 'QUARANTINE' : (warnings.length > 0 ? 'WARN_ONLY' : 'CONTINUE_SHADOW'),
    reason: primaryReason,
    virtualDdPct,
    rollbackDdLimitPct: ddLimitPct,
    p95LatencyMs,
    latencySamplesCount: latArr.length,
    warnings,
    violations,
    adminAlert
  });
}

/**
 * Evaluates Shadow candidate health AND, when `quarantined === true` and a
 * `strategyRegistry` is supplied, immediately transitions the challenger's
 * lifecycle state to `QUARANTINED` (never touching Slot 1 Mirror or LIVE).
 */
export async function enforceShadowCandidateHealth({
  candidateRecord = {},
  virtualEquity,
  virtualHighWaterMark,
  runtimeEvents = [],
  recentLatenciesMs = [],
  degradedQuoteBar = false,
  mirrorParityDrift = false,
  registry = null
} = {}) {
  const health = evaluateShadowCandidateHealth({
    candidateRecord,
    virtualEquity,
    virtualHighWaterMark,
    runtimeEvents,
    recentLatenciesMs,
    degradedQuoteBar,
    mirrorParityDrift
  });

  if (health.quarantined && !health.isBaselineMirror && registry && typeof registry.transitionState === 'function') {
    const existing = typeof registry.getStrategy === 'function' ? registry.getStrategy(health.strategyKey) : null;
    if (existing && existing.state !== 'QUARANTINED') {
      await registry.transitionState(health.strategyKey, 'QUARANTINED', {
        llmFeedbackSummary: `Quarantined in Shadow Mode: ${health.reason}`,
        note: health.adminAlert?.detail || `Auto-quarantined (${health.reason})`
      });
    }
  }

  return health;
}

export default Object.freeze({
  SHADOW_GUARDRAIL_THRESHOLDS,
  evaluateShadowCandidateHealth,
  enforceShadowCandidateHealth
});
