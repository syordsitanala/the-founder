/**
 * ============================================================================
 * liveCanaryRouter.js — Fail-Closed Sandbox-Isolated Live Canary Router (Phase 5)
 * ============================================================================
 * Upstream live execution switchboard sitting cleanly ahead of the locked
 * Phase 1 Risk Kernel and MT5 Bridge (ZERO modifications to locked files).
 *
 * Fail-Closed Architecture Guarantees:
 *   1. `ENABLE_PHASE5_LIVE_CANARY` defaults STRICTLY to `false` everywhere.
 *      When false or when no active approved `LIVE_CANARY` exists, traffic
 *      routes 100% directly to locked Gen-0 Baseline (`regimeAdaptive2026`).
 *   2. Re-verifies live disk `sourceSha256` before every canary evaluation
 *      (any 1-byte tamper triggers instant `SOURCE_SHA256_MISMATCH` rollback).
 *   3. Enforces `deploymentProfile.excludeSymbols` strictly (e.g., `NAS100`
 *      returns `CANARY_SYMBOL_EXCLUDED` with zero bleed into excluded assets).
 *   4. Executes canary code ONLY inside the 4-layer isolated Worker + VM
 *      sandbox (`sandboxRunner.js`) + `strategyContract` (zero `volume` or
 *      `riskPercent` overrides; all sizing flows exclusively through locked
 *      `riskKernel.js` Tier B).
 *   5. Any `SANDBOX_TIMEOUT`, `SANDBOX_OOM`, `STRATEGY_CONTRACT_VIOLATION`,
 *      `NON_DETERMINISTIC_STATE`, `-4.50%` DD breach, or uncaught fault
 *      immediately triggers atomic rollback AND falls back on the exact same
 *      cycle to locked Gen-0 Baseline (zero unhandled crash).
 * ============================================================================
 */

import fs from 'node:fs';

import { createFrozenIndicatorToolkit } from '../indicators/indicatorLibrary.js';
import { executeStrategyModule } from '../strategies/contract/strategyContract.js';
import baselineStrategy from '../strategies/baseline/regimeAdaptive2026.strategy.js';
import { runCandidateInSandbox } from '../validation/sandboxRunner.js';
import {
  BASELINE_MIRROR_KEY,
  computeSourceSha256
} from '../evolution/strategyRegistry.js';
import {
  DEFAULT_PHASE5_AUDIT_LOG_PATH,
  resolveStrategyDiskPath
} from './phase5ApprovalGate.js';
import {
  DEFAULT_PHASE5_STATE_PATH,
  readCanaryState,
  evaluateCanaryWatchdog,
  executeAtomicRollback
} from './liveCanaryWatchdog.js';

const FROZEN_TOOLKIT = createFrozenIndicatorToolkit();

const FORBIDDEN_INTENT_SIZING_FIELDS = Object.freeze([
  'volume',
  'lots',
  'lotSize',
  'riskPercent',
  'riskPct',
  'positionSize',
  'leverage'
]);

/**
 * Hard default = `false`. Live Canary routing is ONLY active when explicitly
 * opted in via `ENABLE_PHASE5_LIVE_CANARY=true`.
 */
export function isPhase5CanaryEnabled(env = process.env) {
  return String(env?.ENABLE_PHASE5_LIVE_CANARY || '').trim().toLowerCase() === 'true';
}

function buildFaultError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeIntentsArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter(Boolean);
  if (typeof raw === 'object' && Array.isArray(raw.intents)) return raw.intents.filter(Boolean);
  if (typeof raw === 'object' && raw.symbol) return [raw];
  return [];
}

function filterSnapshotExcludingSymbols(snapshot, excludeSet) {
  if (!excludeSet || excludeSet.size === 0) {
    return { filteredSnapshot: snapshot, excludedSymbols: [], allExcluded: false };
  }

  // Convenience single-symbol snapshot (`{ symbol: 'NAS100', ... }`)
  if (snapshot && typeof snapshot.symbol === 'string' && !snapshot.instruments) {
    if (excludeSet.has(snapshot.symbol)) {
      return { filteredSnapshot: null, excludedSymbols: [snapshot.symbol], allExcluded: true };
    }
    return { filteredSnapshot: snapshot, excludedSymbols: [], allExcluded: false };
  }

  // Standard PortfolioMarketSnapshot (`{ instruments, dueSymbols, ... }`)
  const instruments = snapshot?.instruments || {};
  const dueSymbols = Array.isArray(snapshot?.dueSymbols)
    ? snapshot.dueSymbols
    : Object.keys(instruments);

  const excludedSymbols = [];
  const keptDue = [];
  for (const sym of dueSymbols) {
    if (excludeSet.has(sym)) excludedSymbols.push(sym);
    else keptDue.push(sym);
  }

  const keptInstruments = {};
  for (const [sym, inst] of Object.entries(instruments)) {
    if (!excludeSet.has(sym)) {
      keptInstruments[sym] = inst;
    }
  }

  const allExcluded = dueSymbols.length > 0 && keptDue.length === 0;
  const filteredSnapshot = {
    ...snapshot,
    dueSymbols: keptDue,
    instruments: keptInstruments
  };
  return { filteredSnapshot, excludedSymbols, allExcluded };
}

function assertIntentHasNoSizingOverrides(intent) {
  if (!intent || typeof intent !== 'object') {
    throw buildFaultError('STRATEGY_CONTRACT_VIOLATION', 'Canary emitted non-object intent');
  }
  for (const field of FORBIDDEN_INTENT_SIZING_FIELDS) {
    if (intent[field] !== undefined && intent[field] !== null) {
      throw buildFaultError(
        'STRATEGY_CONTRACT_VIOLATION',
        `Canary intent attempted forbidden sizing/risk override field "${field}"`
      );
    }
  }
}

async function runLockedBaseline({ snapshot, baselineEvaluator, toolkit }) {
  if (typeof baselineEvaluator === 'function') {
    const out = await baselineEvaluator(snapshot);
    return normalizeIntentsArray(out);
  }
  return executeStrategyModule(baselineStrategy, snapshot, toolkit || FROZEN_TOOLKIT);
}

/**
 * Main Phase 5 Live Execution Switchboard.
 *
 * Evaluates a live market snapshot with strict fail-closed routing:
 *   • Inactive / disabled flag -> `LOCKED_BASELINE`
 *   • Excluded symbol          -> `CANARY_SYMBOL_EXCLUDED` (zero bleed)
 *   • Healthy verified canary  -> `PHASE5_LIVE_CANARY` (4-layer Worker + VM)
 *   • Any SHA tamper, -4.50% DD breach, or sandbox fault -> atomic rollback
 *     + immediate same-cycle `FAIL_CLOSED_BASELINE_FALLBACK`.
 */
export async function evaluateLiveWithCanaryRouting({
  snapshot,
  registry = null,
  env = process.env,
  canaryState = null,
  statePath = null,
  auditLogPath = DEFAULT_PHASE5_AUDIT_LOG_PATH,
  watchdog = null,
  baselineEvaluator = null,
  sandboxEvaluator = null,
  timeoutMs = 1500,
  toolkit = FROZEN_TOOLKIT,
  nowUtc = new Date().toISOString()
} = {}) {
  // 1. Default / Inactive Path -> Locked Gen-0 Baseline
  if (!isPhase5CanaryEnabled(env)) {
    const intents = await runLockedBaseline({ snapshot, baselineEvaluator, toolkit });
    return Object.freeze({
      route: 'LOCKED_BASELINE',
      reason: 'PHASE5_CANARY_FLAG_DISABLED',
      strategyId: BASELINE_MIRROR_KEY,
      sourceSha256: null,
      deploymentScenarioId: null,
      intent: intents[0] || null,
      intents: Object.freeze(intents),
      excludedSymbols: Object.freeze([]),
      fallbackTriggered: false,
      rollbackResult: null
    });
  }

  const activeCanary = registry && typeof registry.getActiveLiveCanary === 'function'
    ? registry.getActiveLiveCanary()
    : null;
  const resolvedState = canaryState || (statePath ? readCanaryState(statePath) : null);

  if (
    !activeCanary ||
    !resolvedState ||
    resolvedState.status !== 'ACTIVE' ||
    resolvedState.strategyId !== activeCanary.strategyKey
  ) {
    const intents = await runLockedBaseline({ snapshot, baselineEvaluator, toolkit });
    return Object.freeze({
      route: 'LOCKED_BASELINE',
      reason: !activeCanary ? 'NO_ACTIVE_LIVE_CANARY' : `CANARY_STATE_${resolvedState?.status || 'MISSING'}`,
      strategyId: BASELINE_MIRROR_KEY,
      sourceSha256: null,
      deploymentScenarioId: null,
      intent: intents[0] || null,
      intents: Object.freeze(intents),
      excludedSymbols: Object.freeze([]),
      fallbackTriggered: false,
      rollbackResult: null
    });
  }

  const triggerRollback = async ({ reason, detail, faultCode }) => {
    if (watchdog && typeof watchdog.triggerEmergencyRollback === 'function') {
      return await watchdog.triggerEmergencyRollback({
        registry,
        canaryState: resolvedState,
        statePath,
        auditLogPath,
        reason,
        detail,
        faultCode,
        actor: 'LIVE_CANARY_ROUTER',
        nowUtc
      });
    }
    return await executeAtomicRollback({
      registry,
      canaryState: resolvedState,
      statePath,
      auditLogPath,
      reason,
      detail,
      actor: 'LIVE_CANARY_ROUTER',
      nowUtc
    });
  };

  const failClosedToBaseline = async ({ reason, detail, faultCode }) => {
    const rollbackResult = await triggerRollback({ reason, detail, faultCode });
    const baseIntents = await runLockedBaseline({ snapshot, baselineEvaluator, toolkit });
    return Object.freeze({
      route: 'FAIL_CLOSED_BASELINE_FALLBACK',
      reason,
      faultCode: faultCode || reason,
      detail,
      strategyId: BASELINE_MIRROR_KEY,
      failedCanaryStrategyId: activeCanary.strategyKey,
      sourceSha256: null,
      deploymentScenarioId: null,
      intent: baseIntents[0] || null,
      intents: Object.freeze(baseIntents),
      excludedSymbols: Object.freeze([]),
      fallbackTriggered: true,
      rollbackResult
    });
  };

  // 2. Pre-Execution Watchdog Check (catches >= 4.50% DD immediately before running canary)
  const wdEval = evaluateCanaryWatchdog({ canaryState: resolvedState, nowUtc });
  if (wdEval.shouldRollback) {
    return await failClosedToBaseline({
      reason: wdEval.reason,
      detail: wdEval.detail,
      faultCode: wdEval.faultCode
    });
  }

  // 3. Re-Verify Live Disk Source SHA-256 (instant rollback on any 1-byte tamper)
  const diskPath = resolveStrategyDiskPath(
    resolvedState.stagingFilePath || activeCanary.stagingFilePath || null
  );
  let sourceCode = null;
  if (diskPath && fs.existsSync(diskPath)) {
    sourceCode = fs.readFileSync(diskPath, 'utf8');
  } else if (typeof activeCanary.sourceCode === 'string' && activeCanary.sourceCode.trim()) {
    sourceCode = activeCanary.sourceCode;
  }

  if (!sourceCode) {
    return await failClosedToBaseline({
      reason: 'SOURCE_SHA256_MISMATCH',
      detail: `Canary source missing on disk (${diskPath || 'none'})`,
      faultCode: 'SOURCE_SHA256_MISMATCH'
    });
  }

  const liveSha = computeSourceSha256(sourceCode);
  if (liveSha !== activeCanary.sha256 || liveSha !== resolvedState.sourceSha256) {
    return await failClosedToBaseline({
      reason: 'SOURCE_SHA256_MISMATCH',
      detail: `Live SHA-256 mismatch (disk=${liveSha.slice(0, 12)}, registry=${String(activeCanary.sha256).slice(0, 12)}, state=${String(resolvedState.sourceSha256).slice(0, 12)})`,
      faultCode: 'SOURCE_SHA256_MISMATCH'
    });
  }

  // 4. Enforce `deploymentProfile.excludeSymbols` strictly (zero bleed into excluded assets)
  const activeProfile = resolvedState.deploymentProfile || activeCanary.deploymentProfile || {};
  const deploymentScenarioId = activeProfile.scenarioId || 'DEFAULT_NATIVE_010';
  const excludeList = Array.isArray(activeProfile.excludeSymbols) ? activeProfile.excludeSymbols : [];
  const excludeSet = new Set(excludeList);

  const { filteredSnapshot, excludedSymbols, allExcluded } = filterSnapshotExcludingSymbols(snapshot, excludeSet);
  if (allExcluded) {
    return Object.freeze({
      route: 'CANARY_SYMBOL_EXCLUDED',
      reason: `SYMBOL_EXCLUDED_BY_PROFILE(${excludedSymbols.join(',')})`,
      strategyId: activeCanary.strategyKey,
      sourceSha256: liveSha,
      deploymentScenarioId,
      intent: null,
      intents: Object.freeze([]),
      excludedSymbols: Object.freeze(excludedSymbols),
      fallbackTriggered: false,
      rollbackResult: null,
      watchdogEvaluation: wdEval
    });
  }

  // 5. Execute Canary Strictly Inside 4-Layer Isolated Worker + VM Sandbox
  try {
    let rawIntents;
    if (typeof sandboxEvaluator === 'function') {
      const injected = await sandboxEvaluator({
        sourceCode,
        snapshot: filteredSnapshot,
        timeoutMs,
        strategyRecord: activeCanary
      });
      rawIntents = normalizeIntentsArray(injected);
    } else {
      const sbRes = await runCandidateInSandbox(sourceCode, filteredSnapshot, { timeoutMs });
      if (!sbRes?.ok) {
        throw buildFaultError(sbRes?.errorCode || 'SANDBOX_RUNTIME_ERROR', sbRes?.error || 'Sandbox execution failed');
      }
      rawIntents = normalizeIntentsArray(sbRes.intents);
    }

    // 6. Contract Sizing Enforcement & Immutable Execution Attribution Tagging
    const taggedIntents = [];
    for (const raw of rawIntents) {
      assertIntentHasNoSizingOverrides(raw);
      if (excludeSet.has(raw.symbol)) {
        continue; // Hard belt-and-suspenders guard against excluded asset leakage
      }
      const executionMetadata = Object.freeze({
        executionSource: 'PHASE5_LIVE_CANARY',
        strategyId: activeCanary.strategyKey,
        sourceSha256: liveSha,
        deploymentScenarioId
      });
      taggedIntents.push(Object.freeze({
        ...raw,
        executionMetadata
      }));
    }

    return Object.freeze({
      route: 'PHASE5_LIVE_CANARY',
      reason: 'CANARY_ACTIVE_ROUTED',
      strategyId: activeCanary.strategyKey,
      sourceSha256: liveSha,
      deploymentScenarioId,
      intent: taggedIntents[0] || null,
      intents: Object.freeze(taggedIntents),
      excludedSymbols: Object.freeze(excludedSymbols),
      fallbackTriggered: false,
      rollbackResult: null,
      watchdogEvaluation: wdEval
    });
  } catch (err) {
    const faultCode = err?.code || 'SANDBOX_RUNTIME_ERROR';
    const reason = faultCode === 'SOURCE_SHA256_MISMATCH'
      ? 'SOURCE_SHA256_MISMATCH'
      : 'CANARY_RUNTIME_VIOLATION';
    return await failClosedToBaseline({
      reason,
      detail: `${faultCode}: ${err?.message || String(err)}`,
      faultCode
    });
  }
}

export default Object.freeze({
  DEFAULT_PHASE5_STATE_PATH,
  isPhase5CanaryEnabled,
  evaluateLiveWithCanaryRouting
});
