/**
 * ============================================================================
 * strategyContract.js — Strict Strategy Interface & Intent Validator (Phase 2)
 * ============================================================================
 * Enforces `StrategyContract v1` between the Trading Engine and every Strategy
 * Module (both human baseline and future Phase 4 LLM-generated candidates).
 *
 * Hard Invariants:
 *   1. Strategy module MUST export a valid `manifest` and a SYNCHRONOUS
 *      pure function `evaluateSnapshot(snapshot, toolkit)`.
 *   2. Async functions, generators, or Promise return values are rejected.
 *   3. Every returned `StrategySignalIntent` is validated for structural
 *      soundness (valid direction, stop on correct side of entry, strictly
 *      monotonic TP1/TP2/TP3 in trade direction, finite scores).
 *   4. Any attempt by a strategy to emit risk, lot sizing, leverage, or broker
 *      execution fields (`volume`, `lotSize`, `riskPercent`, `magic`, etc.)
 *      causes immediate contract rejection.
 * ============================================================================
 */

export const STRATEGY_CONTRACT_VERSION = '1.0';

export const FORBIDDEN_INTENT_KEYS = Object.freeze([
  'volume',
  'lot',
  'lotSize',
  'positionSize',
  'riskPercent',
  'maxRiskPercent',
  'dailyLossCap',
  'hwmKillSwitch',
  'killSwitch',
  'maxOpenHeat',
  'leverage',
  'magic',
  'brokerSymbol',
  'account',
  'equity',
  'balance',
  'orderTypeOverride',
  'overrideRisk'
]);

const FORBIDDEN_INTENT_KEY_SET = new Set(FORBIDDEN_INTENT_KEYS.map((k) => k.toLowerCase()));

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
 * Validates that a module conforms strictly to `StrategyContract v1`.
 */
export function validateStrategyModule(strategyModule) {
  const errors = [];
  if (!strategyModule || typeof strategyModule !== 'object') {
    throw new Error('STRATEGY_CONTRACT_INVALID: strategy module must be a non-null object');
  }

  const { manifest, evaluateSnapshot } = strategyModule;

  if (!manifest || typeof manifest !== 'object') {
    errors.push('manifest object is required');
  } else {
    if (typeof manifest.id !== 'string' || !manifest.id.trim()) {
      errors.push('manifest.id must be a non-empty string');
    }
    if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+/.test(manifest.version)) {
      errors.push('manifest.version must follow semver (e.g. "1.0.0")');
    }
    if (!Array.isArray(manifest.supportedSymbols) || manifest.supportedSymbols.length === 0) {
      errors.push('manifest.supportedSymbols must be a non-empty array');
    }
    if (!Number.isInteger(manifest.warmupBars) || manifest.warmupBars < 30) {
      errors.push('manifest.warmupBars must be an integer >= 30');
    }
    if (typeof manifest.createdBy !== 'string' || !manifest.createdBy.trim()) {
      errors.push('manifest.createdBy must be a non-empty string');
    }
    if (typeof manifest.hypothesis !== 'string' || !manifest.hypothesis.trim()) {
      errors.push('manifest.hypothesis must be a non-empty string');
    }
  }

  if (typeof evaluateSnapshot !== 'function') {
    errors.push('evaluateSnapshot(snapshot, toolkit) function is required');
  } else {
    const ctorName = evaluateSnapshot.constructor?.name;
    if (ctorName !== 'Function') {
      errors.push(`evaluateSnapshot must be a synchronous plain function (got ${ctorName})`);
    }
  }

  if (errors.length) {
    throw new Error(`STRATEGY_CONTRACT_INVALID: ${errors.join('; ')}`);
  }

  return true;
}

/**
 * Validates and normalizes a single `StrategySignalIntent`.
 * Rejects any risk/sizing overrides or malformed SL/TP geometry.
 */
export function validateSignalIntent(intent, snapshot = null, strategyManifest = null) {
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) {
    throw new Error('SIGNAL_INTENT_INVALID: intent must be a plain object');
  }

  for (const key of Object.keys(intent)) {
    if (FORBIDDEN_INTENT_KEY_SET.has(key.toLowerCase())) {
      throw new Error(`SIGNAL_INTENT_FORBIDDEN_FIELD: strategy attempted to emit forbidden field "${key}"`);
    }
  }

  const symbol = String(intent.symbol || '').trim().toUpperCase();
  if (!symbol) {
    throw new Error('SIGNAL_INTENT_INVALID: symbol is required');
  }
  if (snapshot?.instruments && !snapshot.instruments[symbol]) {
    throw new Error(`SIGNAL_INTENT_INVALID: symbol "${symbol}" does not exist in market snapshot`);
  }

  const direction = String(intent.direction || '').trim().toUpperCase();
  if (direction !== 'BUY' && direction !== 'SELL') {
    throw new Error(`SIGNAL_INTENT_INVALID (${symbol}): direction must be BUY or SELL (got "${intent.direction}")`);
  }

  const confidenceScore = Number(intent.confidenceScore);
  if (!Number.isFinite(confidenceScore) || confidenceScore <= 0) {
    throw new Error(`SIGNAL_INTENT_INVALID (${symbol}): confidenceScore must be a positive finite number`);
  }

  const archetype = String(intent.archetype || '').trim();
  if (!archetype) {
    throw new Error(`SIGNAL_INTENT_INVALID (${symbol}): archetype is required`);
  }

  const entryReferencePrice = Number(intent.entryReferencePrice);
  const stopLossPrice = Number(intent.stopLossPrice);
  if (!Number.isFinite(entryReferencePrice) || entryReferencePrice <= 0) {
    throw new Error(`SIGNAL_INTENT_INVALID (${symbol}): entryReferencePrice must be > 0`);
  }
  if (!Number.isFinite(stopLossPrice) || stopLossPrice <= 0) {
    throw new Error(`SIGNAL_INTENT_INVALID (${symbol}): stopLossPrice must be > 0`);
  }

  const isBuy = direction === 'BUY';
  if (isBuy && !(stopLossPrice < entryReferencePrice)) {
    throw new Error(`SIGNAL_INTENT_INVALID (${symbol} BUY): stopLossPrice (${stopLossPrice}) must be < entryReferencePrice (${entryReferencePrice})`);
  }
  if (!isBuy && !(stopLossPrice > entryReferencePrice)) {
    throw new Error(`SIGNAL_INTENT_INVALID (${symbol} SELL): stopLossPrice (${stopLossPrice}) must be > entryReferencePrice (${entryReferencePrice})`);
  }

  const rawTps = intent.takeProfitPrices;
  if (!Array.isArray(rawTps) || rawTps.length !== 3) {
    throw new Error(`SIGNAL_INTENT_INVALID (${symbol}): takeProfitPrices must be an array of 3 target prices`);
  }
  const tpPrices = rawTps.map((p) => Number(p));
  if (tpPrices.some((p) => !Number.isFinite(p) || p <= 0)) {
    throw new Error(`SIGNAL_INTENT_INVALID (${symbol}): all takeProfitPrices must be finite positive numbers`);
  }

  if (isBuy) {
    if (!(entryReferencePrice < tpPrices[0] && tpPrices[0] < tpPrices[1] && tpPrices[1] < tpPrices[2])) {
      throw new Error(`SIGNAL_INTENT_INVALID (${symbol} BUY): takeProfitPrices must be strictly ascending above entry`);
    }
  } else {
    if (!(entryReferencePrice > tpPrices[0] && tpPrices[0] > tpPrices[1] && tpPrices[1] > tpPrices[2])) {
      throw new Error(`SIGNAL_INTENT_INVALID (${symbol} SELL): takeProfitPrices must be strictly descending below entry`);
    }
  }

  const riskDistance = Math.abs(entryReferencePrice - stopLossPrice);
  const tpRMultiples = Array.isArray(intent.tpRMultiples) && intent.tpRMultiples.length === 3 &&
    intent.tpRMultiples.every((r) => Number.isFinite(Number(r)) && Number(r) > 0)
    ? intent.tpRMultiples.map((r) => Number(r))
    : tpPrices.map((p) => Math.round((Math.abs(p - entryReferencePrice) / riskDistance) * 100) / 100);

  const normalized = {
    contractVersion: STRATEGY_CONTRACT_VERSION,
    strategyId: String(intent.strategyId || strategyManifest?.id || 'unknown_strategy'),
    strategyVersion: String(intent.strategyVersion || strategyManifest?.version || '0.0.0'),
    symbol,
    timeframe: String(intent.timeframe || snapshot?.instruments?.[symbol]?.signalTimeframe || 'M15').toUpperCase(),
    direction,
    confidenceScore,
    rawScore: Number.isFinite(Number(intent.rawScore)) ? Number(intent.rawScore) : (isBuy ? confidenceScore : -confidenceScore),
    effectiveMinScore: Number.isFinite(Number(intent.effectiveMinScore)) ? Number(intent.effectiveMinScore) : 5,
    archetype,
    entryReferencePrice,
    stopLossPrice,
    takeProfitPrices: tpPrices,
    tpRMultiples,
    trailStepPrice: Number.isFinite(Number(intent.trailStepPrice)) && Number(intent.trailStepPrice) > 0
      ? Number(intent.trailStepPrice)
      : riskDistance,
    rvol: Number.isFinite(Number(intent.rvol)) ? Number(intent.rvol) : null,
    roomToRunDistance: Number.isFinite(Number(intent.roomToRunDistance)) ? Number(intent.roomToRunDistance) : null,
    requiredTp1Distance: Number.isFinite(Number(intent.requiredTp1Distance)) ? Number(intent.requiredTp1Distance) : Math.abs(tpPrices[0] - entryReferencePrice),
    roomToRunRatio: Number.isFinite(Number(intent.roomToRunRatio)) ? Number(intent.roomToRunRatio) : 999,
    rationaleTags: Array.isArray(intent.rationaleTags)
      ? intent.rationaleTags.map((t) => String(t)).filter(Boolean)
      : []
  };

  return deepFreeze(normalized);
}

/**
 * Executes a validated Strategy Module synchronously against a frozen
 * `PortfolioMarketSnapshot` and frozen indicator `toolkit`, returning
 * strictly validated and deeply frozen `StrategySignalIntent[]`.
 */
export function executeStrategyModule(strategyModule, snapshot, toolkit) {
  validateStrategyModule(strategyModule);

  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('STRATEGY_EXECUTION_ERROR: snapshot must be a non-null object');
  }
  if (!Object.isFrozen(snapshot)) {
    throw new Error('STRATEGY_EXECUTION_ERROR: snapshot must be deeply frozen before entering strategy');
  }
  if (!toolkit || typeof toolkit !== 'object') {
    throw new Error('STRATEGY_EXECUTION_ERROR: frozen indicator toolkit is required');
  }

  const rawIntents = strategyModule.evaluateSnapshot(snapshot, toolkit);

  if (rawIntents && typeof rawIntents.then === 'function') {
    throw new Error('STRATEGY_CONTRACT_VIOLATION: evaluateSnapshot returned a Promise (async execution is forbidden)');
  }
  if (!Array.isArray(rawIntents)) {
    throw new Error('STRATEGY_CONTRACT_VIOLATION: evaluateSnapshot must return an array of StrategySignalIntent');
  }

  const seenSymbols = new Set();
  const validated = [];
  for (const item of rawIntents) {
    const cleanIntent = validateSignalIntent(item, snapshot, strategyModule.manifest);
    if (seenSymbols.has(cleanIntent.symbol)) {
      throw new Error(`STRATEGY_CONTRACT_VIOLATION: duplicate intent emitted for symbol "${cleanIntent.symbol}" in same tick`);
    }
    seenSymbols.add(cleanIntent.symbol);
    validated.push(cleanIntent);
  }

  return Object.freeze(validated);
}

export default Object.freeze({
  STRATEGY_CONTRACT_VERSION,
  FORBIDDEN_INTENT_KEYS,
  validateStrategyModule,
  validateSignalIntent,
  executeStrategyModule
});
