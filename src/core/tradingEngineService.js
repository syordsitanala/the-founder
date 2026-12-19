/**
 * ============================================================================
 * tradingEngineService.js — Decoupled Portfolio Tick Orchestrator (Phase 2)
 * ============================================================================
 * Enforces strict separation of concerns across the tick lifecycle:
 *
 *   MarketSnapshotBuilder (UTC + Closed-Bar Causal + Deep Frozen)
 *       ↓
 *   Strategy Module (`StrategyContract v1` -> Pure `StrategySignalIntent[]`)
 *       ↓
 *   Engine Guards (Live Feed Check -> 1-Setup-Per-Symbol -> News Shield ->
 *                  Cluster Sniper using Locked Tier B `CLUSTER_OPEN_CAPS`)
 *       ↓
 *   Execution-Ready `SignalPlan` -> `RiskKernel` -> MT5 Auto-Execution
 *
 * Strategy Modules NEVER touch open orders, broker APIs, Firestore, or
 * `HARD_RISK_CONSTITUTION`. Any candidate conforming to `StrategyContract v1`
 * can be swapped in transparently in Phase 3–5.
 * ============================================================================
 */

import {
  getInstrumentSpec,
  normalizeBaseSymbol,
  roundPrice,
  formatDistance,
  priceDiffToPips
} from '../config/instrumentSpecs.js';
import { createFrozenIndicatorToolkit } from '../indicators/indicatorLibrary.js';
import { HARD_RISK_CONSTITUTION } from './riskKernel.js';
import { executeStrategyModule } from '../strategies/contract/strategyContract.js';
import baselineStrategy from '../strategies/baseline/regimeAdaptive2026.strategy.js';
import * as goldSignalService from '../services/goldSignalService.js';

const FROZEN_INDICATOR_TOOLKIT = createFrozenIndicatorToolkit();

/**
 * Converts a contract-validated `StrategySignalIntent` into the engine's
 * execution-ready `SignalPlan` consumed by Telegram presentation, Journal,
 * RiskKernel, and MT5 Auto-Execution.
 */
export function intentToSignalPlan(intent, instrumentSpec = null) {
  const phys = instrumentSpec || getInstrumentSpec(intent.symbol);
  const rPrice = (v) => roundPrice(v, phys.digits);

  const entry = rPrice(intent.entryReferencePrice);
  const stopLoss = rPrice(intent.stopLossPrice);
  const risk = rPrice(Math.abs(entry - stopLoss));

  const takeProfits = intent.takeProfitPrices.map((rawPrice, idx) => {
    const price = rPrice(rawPrice);
    const rawR = Number.isFinite(Number(intent.tpRMultiples?.[idx]))
      ? Number(intent.tpRMultiples[idx])
      : Math.round((Math.abs(price - entry) / Math.max(risk, 1e-9)) * 100) / 100;
    const cleanR = Number.isInteger(rawR * 10) ? Number(rawR.toFixed(1)) : rawR;
    return {
      level: `TP${idx + 1}`,
      price,
      riskReward: `1:${cleanR}`,
      rMultiple: cleanR
    };
  });

  const trailStep = rPrice(Number(intent.trailStepPrice) > 0 ? Number(intent.trailStepPrice) : risk);

  return {
    symbol: phys.symbol,
    cluster: phys.cluster,
    strategyId: intent.strategyId,
    strategyVersion: intent.strategyVersion,
    strategyArchetype: intent.archetype,
    digits: phys.digits,
    direction: intent.direction,
    entry,
    stopLoss,
    riskUsd: risk,
    ...(phys.isForex ? { riskPips: priceDiffToPips(risk, phys.symbol) } : {}),
    riskLabel: formatDistance(risk, phys.symbol),
    takeProfits,
    breakeven: {
      triggerPrice: takeProfits[0].price,
      moveStopTo: entry
    },
    ratchetLock: {
      triggerPrice: takeProfits[1].price,
      moveStopTo: takeProfits[0].price
    },
    trailing: {
      startPrice: takeProfits[1].price,
      lockStopAt: takeProfits[0].price,
      stepUsd: trailStep,
      ...(phys.isForex ? { stepPips: priceDiffToPips(trailStep, phys.symbol) } : {}),
      stepLabel: formatDistance(trailStep, phys.symbol)
    },
    ...(intent.executionMetadata ? { executionMetadata: intent.executionMetadata } : {}),
    invalidation: stopLoss
  };
}

function getFromMapOrObj(container, key) {
  if (!container) return undefined;
  if (container instanceof Map) return container.get(key);
  return container[key];
}

/**
 * Evaluates a complete portfolio tick strictly through `StrategyContract v1`
 * and applies engine-level release guards (Live Feed, 1-Setup-Per-Symbol,
 * Currency-Aware News Shield, and Tier B Cluster Sniper).
 *
 * Pure & synchronous (no I/O): scheduler handles Firestore/Telegram/MT5 I/O
 * around this deterministic core.
 */
export function evaluatePortfolioTick({
  strategyModule = baselineStrategy,
  snapshot,
  lastSignalsBySymbol = {},
  resolutionCandlesBySymbol = {},
  openSignals = [],
  newsShield = null,
  requireLiveDataSource = true,
  toolkit = FROZEN_INDICATOR_TOOLKIT,
  precomputedIntents = null,
  strategyMetaOverride = null,
  executionRouteMeta = null
} = {}) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('TRADING_ENGINE_ERROR: frozen PortfolioMarketSnapshot is required');
  }

  // 1. Authoritative StrategyContract v1 execution (or pre-validated sandboxed Phase 5 Canary intents)
  const usingPrecomputed = Array.isArray(precomputedIntents);
  const rawIntents = usingPrecomputed
    ? precomputedIntents
    : executeStrategyModule(strategyModule, snapshot, toolkit);

  // 2. Optional read-only diagnostics from strategy (used solely for gate tallying & AI narratives)
  let diagnosticsBySymbol = {};
  let analysesBySymbol = {};
  let currencyMatrix = null;
  if (!usingPrecomputed && typeof strategyModule.evaluateSnapshotWithDiagnostics === 'function') {
    const diag = strategyModule.evaluateSnapshotWithDiagnostics(snapshot, toolkit);
    diagnosticsBySymbol = diag?.diagnosticsBySymbol || {};
    analysesBySymbol = diag?.analysesBySymbol || {};
    currencyMatrix = diag?.currencyMatrix || null;
  }

  const rejectedBySymbol = {};
  const dueSymbols = Array.isArray(snapshot.dueSymbols)
    ? snapshot.dueSymbols
    : Object.keys(snapshot.instruments || {});

  // Seed rejected reasons for due symbols that did not produce an intent
  const intentSymbolSet = new Set(rawIntents.map((i) => i.symbol));
  for (const sym of dueSymbols) {
    if (intentSymbolSet.has(sym)) continue;
    const inst = snapshot.instruments?.[sym];
    if (requireLiveDataSource && inst && inst.dataSource !== 'MT5_LIVE') {
      rejectedBySymbol[sym] = {
        released: false,
        timeframe: inst.signalTimeframe,
        reason: 'DATA_BUKAN_LIVE',
        detail: `Sumber harga ${inst.dataSource}, bukan MT5_LIVE.`
      };
      continue;
    }
    const diag = diagnosticsBySymbol[sym];
    rejectedBySymbol[sym] = {
      released: false,
      timeframe: inst?.signalTimeframe || diag?.timeframe || 'M15',
      reason: diag?.rejectedReason || 'BELUM_KONFIRM',
      detail: diag?.rejectedDetail || ''
    };
  }

  // 3. Apply Engine-Level Release Guards on every contract-validated StrategySignalIntent
  const passingCandidates = [];
  for (const intent of rawIntents) {
    const sym = intent.symbol;
    const inst = snapshot.instruments?.[sym];
    const diag = diagnosticsBySymbol[sym] || null;
    const primaryAnalysis = diag?.analysis || analysesBySymbol[sym] || null;
    const analyses = primaryAnalysis ? [primaryAnalysis] : [];

    // 3a. Live Feed Integrity Guard (Engine invariant)
    if (requireLiveDataSource && inst?.dataSource !== 'MT5_LIVE') {
      rejectedBySymbol[sym] = {
        released: false,
        timeframe: intent.timeframe,
        reason: 'DATA_BUKAN_LIVE',
        detail: `Sumber harga ${inst?.dataSource || 'UNKNOWN'}, bukan MT5_LIVE.`
      };
      continue;
    }

    // 3b. 1-Setup-Per-Symbol Guard (no duplicate release while prior setup is unresolved)
    const lastSig = getFromMapOrObj(lastSignalsBySymbol, sym) || null;
    const resCandles = getFromMapOrObj(resolutionCandlesBySymbol, sym) || inst?.closedCandles || [];
    const evalSummary = diag?.evaluation || {
      aligned: true,
      direction: intent.direction,
      strategyArchetype: intent.archetype,
      detail: `${intent.timeframe} ${intent.rawScore >= 0 ? '+' : ''}${intent.rawScore}`,
      scores: { [intent.timeframe]: intent.rawScore },
      minScore: intent.effectiveMinScore
    };

    const hasOpenJournalSignal = Array.isArray(openSignals)
      ? openSignals.some((s) => (!s?.status || s.status === 'OPEN') && normalizeBaseSymbol(s?.symbol || 'XAUUSD') === sym)
      : undefined;
    const decision = goldSignalService.decideRelease(evalSummary, lastSig, resCandles, { hasOpenJournalSignal });
    if (!decision.release) {
      rejectedBySymbol[sym] = {
        released: false,
        timeframe: intent.timeframe,
        reason: decision.reason,
        detail: decision.detail
      };
      continue;
    }

    // 3c. Currency-Aware News Shield Guard (Engine invariant)
    const newsGuard = goldSignalService.evaluateNewsGuard(newsShield, sym);
    if (newsGuard.block) {
      rejectedBySymbol[sym] = {
        released: false,
        timeframe: intent.timeframe,
        reason: newsGuard.reason,
        detail: newsGuard.detail
      };
      continue;
    }

    // 3d. Convert validated intent -> Execution-Ready SignalPlan
    const plan = intentToSignalPlan(intent);
    passingCandidates.push({
      symbol: sym,
      timeframe: intent.timeframe,
      dataSource: inst?.dataSource || 'MT5_LIVE',
      livePrice: inst?.lastClosedPrice ?? plan.entry,
      intent,
      plan,
      evaluation: evalSummary,
      decision,
      newsGuard: newsGuard.guard,
      roomToRun: diag?.roomToRun || {
        blocked: false,
        roomToRunUsd: intent.roomToRunDistance,
        requiredTp1Usd: intent.requiredTp1Distance
      },
      currencyBreadth: diag?.currencyBreadth || null,
      analyses
    });
  }

  // 4. Tier B Cluster Sniper (enforces HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS)
  const { winners, suppressed } = goldSignalService.selectClusterWinners(
    passingCandidates,
    openSignals,
    HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS
  );

  for (const sup of suppressed) {
    const sym = sup.candidate.symbol;
    rejectedBySymbol[sym] = {
      released: false,
      timeframe: sup.candidate.timeframe,
      reason: sup.reason,
      detail: sup.detail
    };
  }

  return {
    strategyId: strategyMetaOverride?.id || strategyModule.manifest.id,
    strategyVersion: strategyMetaOverride?.version || strategyModule.manifest.version,
    ...(executionRouteMeta ? { executionRoute: executionRouteMeta } : {}),
    snapshotId: snapshot.snapshotId,
    slotUtcIso: snapshot.slotUtcIso,
    brokerUtcOffsetSeconds: snapshot.brokerUtcOffsetSeconds,
    brokerUtcCalibrationSource: snapshot.brokerUtcCalibrationSource,
    rawIntents,
    passingCandidates,
    winners,
    suppressed,
    rejectedBySymbol,
    analysesBySymbol,
    currencyMatrix
  };
}

export default Object.freeze({
  intentToSignalPlan,
  evaluatePortfolioTick
});
