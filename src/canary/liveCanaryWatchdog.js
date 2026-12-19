/**
 * ============================================================================
 * liveCanaryWatchdog.js — Real-Time -4.50% DD Auto-Rollback Watchdog (Phase 5)
 * ============================================================================
 * Continuously monitors active LIVE_CANARY equity (realized + unrealized
 * floating P&L), High-Water Mark drawdown, runtime integrity, and early decay
 * warnings, executing atomic fail-closed rollback back to locked Gen-0 Baseline
 * (`regimeAdaptive2026.strategy.js`) on any breach.
 *
 * Non-Negotiable Capital Protection Invariants:
 *   1. Hard Rollback Cap bound directly to locked
 *      `HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT` (`4.50%`).
 *   2. Zero-tolerance kill on any single `SANDBOX_TIMEOUT`, `SANDBOX_OOM`,
 *      `STRATEGY_CONTRACT_VIOLATION`, `NON_DETERMINISTIC_STATE`, or
 *      `SOURCE_SHA256_MISMATCH`.
 *   3. Atomic Rollback transitions `LIVE_CANARY -> ROLLED_BACK` in registry,
 *      persists `phase5_canary_state.json`, flags all open canary tickets as
 *      `CLOSE_ONLY_MANAGE_TO_EXIT` (zero orphaned trades!), and records an
 *      immutable Admin Alert in `data/phase5_canary_audit_log.json`.
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARD_RISK_CONSTITUTION } from '../core/riskKernel.js';
import { rollbackPhase5Canary } from '../evolution/strategyRegistry.js';
import {
  DEFAULT_PHASE5_AUDIT_LOG_PATH,
  appendPhase5AuditLog
} from './phase5ApprovalGate.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

export const DEFAULT_PHASE5_STATE_PATH = path.join(ROOT, 'data/phase5_canary_state.json');
export const HARD_ROLLBACK_DD_PCT = HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT; // 4.50%
export const EARLY_WARNING_DD_PCT = 3.0;
export const EARLY_WARNING_MIN_TRADES = 15;

export const FATAL_CANARY_RUNTIME_CODES = Object.freeze(new Set([
  'SANDBOX_TIMEOUT',
  'SANDBOX_OOM',
  'STRATEGY_CONTRACT_VIOLATION',
  'NON_DETERMINISTIC_STATE',
  'SOURCE_SHA256_MISMATCH',
  'RISK_KERNEL_BREACH',
  'SANDBOX_RUNTIME_ERROR'
]));

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function cloneJson(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

/**
 * Reads persisted Phase 5 canary runtime state from disk (returns `null` if absent).
 */
export function readCanaryState(statePath = DEFAULT_PHASE5_STATE_PATH) {
  const absPath = path.resolve(statePath);
  if (!fs.existsSync(absPath)) return null;
  return JSON.parse(fs.readFileSync(absPath, 'utf8'));
}

/**
 * Atomically writes `phase5_canary_state.json` via `.tmp` + rename.
 */
export function writeCanaryState(stateObj, statePath = DEFAULT_PHASE5_STATE_PATH) {
  const absPath = path.resolve(statePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(stateObj, null, 2), 'utf8');
  fs.renameSync(tmpPath, absPath);
  return stateObj;
}

/**
 * Initializes fresh `ACTIVE` canary state immediately upon manual Founder approval.
 */
export function initializeCanaryState({
  strategyId,
  sourceSha256,
  stagingFilePath = null,
  deploymentProfile = null,
  initialCanaryEquityUsd = null,
  activatedAtUtc = new Date().toISOString(),
  ticketSha256 = null,
  approvedBy = 'FOUNDER',
  statePath = null
} = {}) {
  const startEq = round2(
    Number(initialCanaryEquityUsd) > 0
      ? Number(initialCanaryEquityUsd)
      : Number(deploymentProfile?.initialEquityUsd || HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD)
  );
  const state = {
    schemaVersion: '1.0',
    strategyId: String(strategyId || ''),
    sourceSha256: String(sourceSha256 || ''),
    stagingFilePath: stagingFilePath ? String(stagingFilePath) : null,
    deploymentProfile: deploymentProfile ? cloneJson(deploymentProfile) : {
      scenarioId: 'DEFAULT_NATIVE_010',
      initialEquityUsd: startEq,
      minLot: 0.10,
      lotStep: 0.10,
      excludeSymbols: []
    },
    ticketSha256: ticketSha256 || null,
    approvedBy: String(approvedBy || 'FOUNDER'),
    activatedAtUtc,
    autoRollbackDdPct: HARD_ROLLBACK_DD_PCT,
    initialCanaryEquityUsd: startEq,
    canaryHwmUsd: startEq,
    realizedEquityUsd: startEq,
    unrealizedFloatingPnlUsd: 0,
    currentCanaryEquityUsd: startEq,
    currentDdPct: 0,
    maxObservedDdPct: 0,
    closedCanaryTrades: [],
    openCanaryTickets: [],
    earlyWarnings: [],
    status: 'ACTIVE',
    rollbackInfo: null,
    updatedAtUtc: activatedAtUtc
  };

  if (statePath) {
    writeCanaryState(state, statePath);
  }
  return state;
}

/**
 * Updates canary equity, monotonic HWM, and worst-case conservative drawdown
 * accounting for BOTH realized equity and unrealized floating P&L.
 */
export function updateCanaryEquityState(canaryState, {
  realizedEquityUsd = undefined,
  unrealizedFloatingPnlUsd = 0,
  closedTrade = null,
  openCanaryTickets = undefined,
  nowUtc = new Date().toISOString(),
  statePath = null
} = {}) {
  if (!canaryState || typeof canaryState !== 'object') {
    throw new Error('CANARY_WATCHDOG_ERROR: canaryState is required');
  }
  const next = cloneJson(canaryState);

  if (closedTrade && typeof closedTrade === 'object') {
    if (!Array.isArray(next.closedCanaryTrades)) next.closedCanaryTrades = [];
    next.closedCanaryTrades.push(cloneJson(closedTrade));
    if (realizedEquityUsd === undefined && Number.isFinite(Number(closedTrade.netPnlUsd))) {
      next.realizedEquityUsd = round2(Number(next.realizedEquityUsd ?? next.initialCanaryEquityUsd) + Number(closedTrade.netPnlUsd));
    }
  }
  if (realizedEquityUsd !== undefined && Number.isFinite(Number(realizedEquityUsd))) {
    next.realizedEquityUsd = round2(Number(realizedEquityUsd));
  }
  if (Array.isArray(openCanaryTickets)) {
    next.openCanaryTickets = cloneJson(openCanaryTickets);
  }

  const floating = Number.isFinite(Number(unrealizedFloatingPnlUsd))
    ? round2(Number(unrealizedFloatingPnlUsd))
    : 0;
  const realized = round2(Number(next.realizedEquityUsd ?? next.initialCanaryEquityUsd));
  const conservativeEq = round2(realized + floating);

  const prevHwm = Number(next.canaryHwmUsd ?? next.initialCanaryEquityUsd);
  const newHwm = round2(Math.max(prevHwm, realized, conservativeEq));
  const currentDdPct = newHwm > 0
    ? round2(Math.max(0, ((newHwm - conservativeEq) / newHwm) * 100))
    : 0;
  const maxObservedDdPct = round2(Math.max(Number(next.maxObservedDdPct || 0), currentDdPct));

  next.realizedEquityUsd = realized;
  next.unrealizedFloatingPnlUsd = floating;
  next.currentCanaryEquityUsd = conservativeEq;
  next.canaryHwmUsd = newHwm;
  next.currentDdPct = currentDdPct;
  next.maxObservedDdPct = maxObservedDdPct;
  next.updatedAtUtc = nowUtc;

  if (statePath) {
    writeCanaryState(next, statePath);
  }
  return next;
}

function summarizeCanaryTrades(trades = []) {
  const arr = Array.isArray(trades) ? trades : [];
  let netR = 0;
  let posR = 0;
  let negR = 0;
  let wins = 0;
  for (const t of arr) {
    const r = Number(t?.realizedR || 0);
    netR += r;
    if (r > 0) {
      wins++;
      posR += r;
    } else if (r < 0) {
      negR += Math.abs(r);
    }
  }
  return {
    closedTradesCount: arr.length,
    winRatePct: arr.length > 0 ? round2((wins / arr.length) * 100) : 0,
    netR: round2(netR),
    expectancyR: arr.length > 0 ? round3(netR / arr.length) : 0,
    profitFactor: negR > 0 ? round2(posR / negR) : (posR > 0 ? 99.99 : 0)
  };
}

/**
 * Pure watchdog evaluator: returns `ROLLBACK`, `KEEP_ACTIVE`, or `INACTIVE`,
 * along with early warning flags and structured metrics snapshot.
 */
export function evaluateCanaryWatchdog({
  canaryState = null,
  runtimeFault = null,
  nowUtc = new Date().toISOString()
} = {}) {
  if (!canaryState || canaryState.status !== 'ACTIVE') {
    return Object.freeze({
      action: 'INACTIVE',
      shouldRollback: false,
      reason: canaryState ? `CANARY_STATUS_${canaryState.status}` : 'NO_ACTIVE_CANARY',
      severity: 'INFO',
      earlyWarnings: [],
      metricsSnapshot: canaryState
        ? {
          strategyId: canaryState.strategyId,
          status: canaryState.status,
          currentDdPct: Number(canaryState.currentDdPct || 0),
          maxObservedDdPct: Number(canaryState.maxObservedDdPct || 0),
          autoRollbackDdPct: HARD_ROLLBACK_DD_PCT
        }
        : null,
      evaluatedAtUtc: nowUtc
    });
  }

  const tradeStats = summarizeCanaryTrades(canaryState.closedCanaryTrades);
  const currentDdPct = round2(Number(canaryState.currentDdPct || 0));
  const metricsSnapshot = {
    strategyId: canaryState.strategyId,
    sourceSha256: canaryState.sourceSha256,
    status: canaryState.status,
    initialCanaryEquityUsd: canaryState.initialCanaryEquityUsd,
    canaryHwmUsd: canaryState.canaryHwmUsd,
    realizedEquityUsd: canaryState.realizedEquityUsd,
    unrealizedFloatingPnlUsd: canaryState.unrealizedFloatingPnlUsd,
    currentCanaryEquityUsd: canaryState.currentCanaryEquityUsd,
    currentDdPct,
    maxObservedDdPct: round2(Math.max(Number(canaryState.maxObservedDdPct || 0), currentDdPct)),
    autoRollbackDdPct: HARD_ROLLBACK_DD_PCT,
    openCanaryTicketsCount: Array.isArray(canaryState.openCanaryTickets) ? canaryState.openCanaryTickets.length : 0,
    ...tradeStats
  };

  // 1. Zero-Tolerance Runtime / Security Kill
  if (runtimeFault) {
    const faultCode = typeof runtimeFault === 'string'
      ? runtimeFault
      : String(runtimeFault.code || 'SANDBOX_RUNTIME_ERROR');
    const faultDetail = typeof runtimeFault === 'string'
      ? runtimeFault
      : String(runtimeFault.message || runtimeFault.detail || faultCode);
    const reason = faultCode === 'SOURCE_SHA256_MISMATCH'
      ? 'SOURCE_SHA256_MISMATCH'
      : 'CANARY_RUNTIME_VIOLATION';
    return Object.freeze({
      action: 'ROLLBACK',
      shouldRollback: true,
      reason,
      faultCode,
      detail: `${faultCode}: ${faultDetail}`,
      severity: 'CRITICAL',
      earlyWarnings: [],
      metricsSnapshot,
      evaluatedAtUtc: nowUtc
    });
  }

  // 2. Hard -4.50% DD Auto-Rollback (bound directly to locked HARD_RISK_CONSTITUTION)
  if (currentDdPct >= HARD_ROLLBACK_DD_PCT) {
    return Object.freeze({
      action: 'ROLLBACK',
      shouldRollback: true,
      reason: 'CANARY_DD_CAP_BREACH',
      faultCode: 'CANARY_DD_CAP_BREACH',
      detail: `Canary drawdown ${currentDdPct}% >= locked hard rollback cap ${HARD_ROLLBACK_DD_PCT}% (HWM $${canaryState.canaryHwmUsd} -> Equity $${canaryState.currentCanaryEquityUsd}, floating $${canaryState.unrealizedFloatingPnlUsd})`,
      severity: 'CRITICAL',
      earlyWarnings: [],
      metricsSnapshot,
      evaluatedAtUtc: nowUtc
    });
  }

  // 3. Non-fatal Early Warnings (3.00% DD or >=15 live trades with negative expectancy)
  const earlyWarnings = [];
  if (currentDdPct >= EARLY_WARNING_DD_PCT) {
    earlyWarnings.push({
      code: 'CANARY_EARLY_WARNING_3PCT',
      severity: 'HIGH',
      detail: `Canary drawdown ${currentDdPct}% crossed early warning threshold ${EARLY_WARNING_DD_PCT}% (hard kill at ${HARD_ROLLBACK_DD_PCT}%)`
    });
  }
  if (tradeStats.closedTradesCount >= EARLY_WARNING_MIN_TRADES && tradeStats.expectancyR < 0) {
    earlyWarnings.push({
      code: 'CANARY_EXPECTANCY_DECAY_WARNING',
      severity: 'HIGH',
      detail: `After ${tradeStats.closedTradesCount} live canary trades, realized Expectancy is ${tradeStats.expectancyR}R (< 0; Net ${tradeStats.netR}R, PF ${tradeStats.profitFactor})`
    });
  }

  return Object.freeze({
    action: 'KEEP_ACTIVE',
    shouldRollback: false,
    reason: earlyWarnings.length ? earlyWarnings[0].code : 'HEALTHY',
    severity: earlyWarnings.length ? 'HIGH' : 'OK',
    earlyWarnings,
    metricsSnapshot,
    evaluatedAtUtc: nowUtc
  });
}

/**
 * Executes the Atomic Phase 5 Rollback Protocol:
 *   1. Transitions registry `LIVE_CANARY -> ROLLED_BACK`.
 *   2. Marks `phase5_canary_state.json` `ROLLED_BACK` so next bar immediately
 *      routes to locked Gen-0 Baseline.
 *   3. Flags all open canary positions as `CLOSE_ONLY_MANAGE_TO_EXIT` (blocks
 *      new canary entries while letting SL/TP/BE/Mid-Ratchet manage exits).
 *   4. Emits structured Founder Admin Alert & persists to `phase5_canary_audit_log.json`.
 */
export async function executeAtomicRollback({
  registry = null,
  canaryState = null,
  statePath = null,
  auditLogPath = DEFAULT_PHASE5_AUDIT_LOG_PATH,
  reason = 'CANARY_MANUAL_ROLLBACK',
  detail = '',
  actor = 'LIVE_CANARY_WATCHDOG',
  nowUtc = new Date().toISOString()
} = {}) {
  const activeState = canaryState ? cloneJson(canaryState) : (statePath ? readCanaryState(statePath) : null);
  const regActive = registry && typeof registry.getActiveLiveCanary === 'function'
    ? registry.getActiveLiveCanary()
    : null;
  const strategyId = activeState?.strategyId || regActive?.strategyKey || null;

  if (!strategyId) {
    return Object.freeze({
      rolledBack: false,
      reason: 'NO_ACTIVE_CANARY',
      strategyId: null,
      closeOnlyTicketsCount: 0,
      state: activeState,
      adminAlert: null
    });
  }

  const tradeStats = summarizeCanaryTrades(activeState?.closedCanaryTrades || []);
  const metricsSnapshot = {
    strategyId,
    sourceSha256: activeState?.sourceSha256 || regActive?.sha256 || null,
    canaryHwmUsd: activeState?.canaryHwmUsd ?? null,
    currentCanaryEquityUsd: activeState?.currentCanaryEquityUsd ?? null,
    realizedEquityUsd: activeState?.realizedEquityUsd ?? null,
    unrealizedFloatingPnlUsd: activeState?.unrealizedFloatingPnlUsd ?? 0,
    currentDdPct: activeState?.currentDdPct ?? 0,
    maxObservedDdPct: activeState?.maxObservedDdPct ?? 0,
    autoRollbackDdPct: HARD_ROLLBACK_DD_PCT,
    ...tradeStats
  };

  // 1. Registry transition: LIVE_CANARY -> ROLLED_BACK
  let registryRecord = null;
  if (registry) {
    const rec = registry.getStrategy(strategyId);
    if (rec && (rec.state === 'LIVE_CANARY' || rec.state === 'ROLLED_BACK')) {
      registryRecord = await rollbackPhase5Canary(registry, {
        strategyId,
        reason,
        metricsSnapshot,
        actor
      });
    }
  }

  // 2. Flag all currently open canary tickets as CLOSE_ONLY_MANAGE_TO_EXIT
  const openTickets = Array.isArray(activeState?.openCanaryTickets) ? activeState.openCanaryTickets : [];
  const flaggedTickets = openTickets.map((tk) => (
    typeof tk === 'object' && tk !== null
      ? { ...tk, managementMode: 'CLOSE_ONLY_MANAGE_TO_EXIT', flaggedAtUtc: nowUtc }
      : { ticket: tk, managementMode: 'CLOSE_ONLY_MANAGE_TO_EXIT', flaggedAtUtc: nowUtc }
  ));

  // 3. Persist ROLLED_BACK canary state
  const nextState = activeState
    ? {
      ...activeState,
      status: 'ROLLED_BACK',
      openCanaryTickets: flaggedTickets,
      rollbackInfo: {
        atUtc: nowUtc,
        reason: String(reason),
        detail: String(detail || reason),
        actor: String(actor),
        metricsSnapshot
      },
      updatedAtUtc: nowUtc
    }
    : {
      schemaVersion: '1.0',
      strategyId,
      sourceSha256: regActive?.sha256 || null,
      status: 'ROLLED_BACK',
      openCanaryTickets: flaggedTickets,
      rollbackInfo: {
        atUtc: nowUtc,
        reason: String(reason),
        detail: String(detail || reason),
        actor: String(actor),
        metricsSnapshot
      },
      updatedAtUtc: nowUtc
    };

  if (statePath) {
    writeCanaryState(nextState, statePath);
  }

  // 4. Structured Founder Admin Alert + Immutable Audit Log Entry
  const adminAlert = {
    alertType: 'PHASE5_CANARY_ATOMIC_ROLLBACK',
    severity: 'CRITICAL',
    atUtc: nowUtc,
    strategyId,
    reason: String(reason),
    detail: String(detail || reason),
    actor: String(actor),
    fallbackTarget: 'strat_regime_adaptive_2026@1.0.0 (LOCKED_GEN0_BASELINE)',
    closeOnlyTicketsCount: flaggedTickets.length,
    openTicketsPolicy: 'CLOSE_ONLY_MANAGE_TO_EXIT',
    metricsSnapshot,
    telegramText: [
      '🚨 *PHASE 5 LIVE CANARY ATOMIC ROLLBACK EXECUTED*',
      `• Strategy: \`${strategyId}\``,
      `• Reason: \`${reason}\``,
      `• Detail: ${detail || reason}`,
      `• Actor: \`${actor}\``,
      `• Canary DD: ${metricsSnapshot.currentDdPct}% (Cap: ${HARD_ROLLBACK_DD_PCT}%)`,
      `• Open Canary Tickets Flagged: ${flaggedTickets.length} (\`CLOSE_ONLY_MANAGE_TO_EXIT\`)`,
      '• Live Routing: Restored immediately to *Locked Gen-0 Baseline* (`regimeAdaptive2026.strategy.js`).'
    ].join('\n')
  };

  let auditEntry = null;
  if (auditLogPath) {
    auditEntry = appendPhase5AuditLog({
      eventType: 'CANARY_ATOMIC_ROLLBACK',
      atUtc: nowUtc,
      strategyId,
      reason: String(reason),
      detail: String(detail || reason),
      actor: String(actor),
      closeOnlyTicketsCount: flaggedTickets.length,
      metricsSnapshot,
      adminAlert
    }, auditLogPath);
  }

  return Object.freeze({
    rolledBack: true,
    strategyId,
    reason: String(reason),
    closeOnlyTicketsCount: flaggedTickets.length,
    registryRecord,
    state: nextState,
    adminAlert,
    auditEntrySha256: auditEntry?.entrySha256 || null
  });
}

/**
 * Formats a clean Founder Telegram/CLI health digest for `health-check --dry-run`.
 */
export function formatCanaryWatchdogDigest({
  canaryState = null,
  evaluation = null,
  registry = null,
  enableFlag = false
} = {}) {
  const evalRes = evaluation || evaluateCanaryWatchdog({ canaryState });
  const shadowUsage = registry?.getShadowSlotUsage?.() || { activeTotal: 0, maxConcurrentShadow: 3 };
  const canaryUsage = registry?.getLiveCanarySlotUsage?.() || { activeTotal: 0, maxConcurrentLiveCanary: 1 };
  const lines = [
    '🛡️ *PHASE 5 LIVE CANARY WATCHDOG HEALTH CHECK*',
    `• Feature Flag (\`ENABLE_PHASE5_LIVE_CANARY\`): \`${Boolean(enableFlag)}\``,
    `• Registry Slots: Shadow \`${shadowUsage.activeTotal}/${shadowUsage.maxConcurrentShadow}\` | Live Canary \`${canaryUsage.activeTotal}/${canaryUsage.maxConcurrentLiveCanary}\``,
    `• Hard Rollback Cap: \`-${HARD_ROLLBACK_DD_PCT.toFixed(2)}%\` (Locked Risk Kernel)`
  ];

  if (!canaryState || canaryState.status !== 'ACTIVE') {
    lines.push(`• Canary Status: \`${canaryState?.status || 'INACTIVE'}\` -> Live traffic routes 100% to *Locked Gen-0 Baseline*.`);
    if (canaryState?.rollbackInfo) {
      lines.push(`• Last Rollback: \`${canaryState.rollbackInfo.reason}\` at ${canaryState.rollbackInfo.atUtc}`);
    }
  } else {
    const m = evalRes.metricsSnapshot;
    lines.push(`• Active Canary: \`${m.strategyId}\` (SHA \`${String(m.sourceSha256 || '').slice(0, 8)}\`)`);
    lines.push(`• Equity / HWM: $${m.currentCanaryEquityUsd} / $${m.canaryHwmUsd} (Floating: $${m.unrealizedFloatingPnlUsd})`);
    lines.push(`• Current / Max DD: \`${m.currentDdPct}%\` / \`${m.maxObservedDdPct}%\` (Cap \`${HARD_ROLLBACK_DD_PCT}%\`)`);
    lines.push(`• Live Canary Trades: ${m.closedTradesCount} closed | Net ${m.netR}R | Exp ${m.expectancyR}R | PF ${m.profitFactor}`);
    lines.push(`• Watchdog Action: \`${evalRes.action}\` (${evalRes.reason})`);
    if (evalRes.earlyWarnings.length) {
      for (const w of evalRes.earlyWarnings) {
        lines.push(`• ⚠️ Warning [\`${w.code}\`]: ${w.detail}`);
      }
    }
  }

  return lines.join('\n');
}

export default Object.freeze({
  DEFAULT_PHASE5_STATE_PATH,
  HARD_ROLLBACK_DD_PCT,
  EARLY_WARNING_DD_PCT,
  EARLY_WARNING_MIN_TRADES,
  FATAL_CANARY_RUNTIME_CODES,
  readCanaryState,
  writeCanaryState,
  initializeCanaryState,
  updateCanaryEquityState,
  evaluateCanaryWatchdog,
  executeAtomicRollback,
  formatCanaryWatchdogDigest
});
