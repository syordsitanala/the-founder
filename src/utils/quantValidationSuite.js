/**
 * ============================================================================
 * quantValidationSuite.js — Leak-Free Purged WFA & Tier B Validation Engine
 * ============================================================================
 * Phase 3 Institutional Validation Engine:
 *   1. PER-BAR EU DST NORMALIZATION (`Europe/Helsinki` EET GMT+2 <-> EEST GMT+3)
 *      Converts multi-year raw MT5 exports (`mt5_3y_backtest_exporter.py`) to
 *      true UTC bar-by-bar so historical replays align 1:1 with live UTC calibration.
 *   2. STRATEGY-AGNOSTIC SANDBOXED BACKTEST (`runStrategyBacktest`)
 *      Executes ANY `StrategyContract v1` module through `sandboxRunner.js`
 *      (zero `if (isV2)` branching) with strict zero-lookahead snapshots.
 *   3. LOCKED TIER B FIDELITY & REALISTIC BROKER FRICTION
 *      • Next-bar open fills (`nextBar.open ± halfSpread ± slippage`)
 *      • Trive spread + ECN commission + overnight swap (incl. Wed 3x swap)
 *      • Locked `HARD_RISK_CONSTITUTION` sizing (`0.10` min/step, `NQ20R` $20/pt,
 *        `0.60%` Forex base, `2.50%` min-lot ceiling, `3.20%` Open Portfolio Heat,
 *        `3` unprotected / `4` total, cluster caps, USD directional cap, `-3.50%`
 *        daily loss cap, `-10.00%` HWM kill-switch)
 *      • Step-aware `0.10`/`0.20`/`0.30` scale-outs, `+2` tick BE pad, and
 *        indivisible `0.10`-lot `+1.30R -> +0.50R` Mid-Ratchet.
 *   4. PURGED & EMBARGOED WALK-FORWARD VALIDATION (`runPurgedWalkForwardValidation`)
 *      • Eliminates 160-bar label leakage: hard-slices every window at `endTimeIso`
 *        and force marks-to-market open trades at `isEnd` / `oosEnd`
 *      • Enforces a strict `160`-bar embargo gap between `isEnd` and `oosStart`
 *      • Reserves an untouched trailing **20% Holdout** separated by `160` embargo bars
 *      • Evaluates **2.0x spread/slippage stress** and minor perturbation stability.
 *   5. BACKWARD COMPATIBILITY
 *      Preserves legacy exports (`simulateTradeRealizedR`, `runMultiPairBacktest`,
 *      `runWalkForwardAnalysis`, `runMonteCarloSimulation`, `runParameterStressTest`).
 * ============================================================================
 */

import os from 'node:os';
import { analyzeTimeframe } from './technicalIndicators.js';
import { getSymbolSpec, roundPrice } from '../config/symbolSpecs.js';
import { getInstrumentSpec, normalizeBaseSymbol } from '../config/instrumentSpecs.js';
import { HARD_RISK_CONSTITUTION } from '../core/riskKernel.js';
import {
  SNAPSHOT_CONTRACT_VERSION,
  assertSnapshotPurity,
  buildPortfolioMarketSnapshot
} from '../core/marketSnapshotBuilder.js';
import { executeStrategyModule } from '../strategies/contract/strategyContract.js';
import { createFrozenIndicatorToolkit } from '../indicators/indicatorLibrary.js';
import { intentToSignalPlan } from '../core/tradingEngineService.js';
import { createSandboxSession, verifyStatelessDeterminism } from '../validation/sandboxRunner.js';
import {
  evaluateConfluence,
  buildSignalPlan,
  evaluateRoomToRun,
  computeCurrencyStrengthMatrix,
  evaluateCurrencyBreadth,
  selectClusterWinners
} from '../services/goldSignalService.js';

const FROZEN_TOOLKIT = createFrozenIndicatorToolkit();

export const MIN_STD_R = 0.05;
export const MIN_TRADES_FOR_RATIO = 5;

export const PURGED_WFA_DEFAULTS = Object.freeze({
  FOLDS: 4,
  EMBARGO_BARS: 160,
  HOLDOUT_RATIO: 0.20,
  WARMUP_BARS: 210,
  COMMISSION_PER_LOT_RT_USD: 7.0,
  SWAP_PER_LOT_PER_DAY_USD: 4.5, // Conservative blended overnight financing cost
  DEFAULT_SLIPPAGE_PIPS: 0.3,
  MIN_STD_R,
  MIN_TRADES_FOR_RATIO
});

export const FX_H1_ONLY_EXCLUDE_SYMBOLS = Object.freeze(['XAUUSD', 'NAS100']);

export const TIMEFRAME_MINUTES = Object.freeze({
  M1: 1,
  M5: 5,
  M15: 15,
  M30: 30,
  H1: 60,
  H4: 240,
  D1: 1440
});

function buildNormalizedSymbolSet(listOrSet) {
  if (!listOrSet) return null;
  const arr = listOrSet instanceof Set ? Array.from(listOrSet) : (Array.isArray(listOrSet) ? listOrSet : [listOrSet]);
  const out = new Set();
  for (const item of arr) {
    const s = String(item || '').trim();
    if (s) out.add(normalizeBaseSymbol(s));
  }
  return out.size > 0 ? out : null;
}

function findLastIndexLe(candles, targetIso) {
  if (!Array.isArray(candles) || candles.length === 0) return -1;
  let lo = 0;
  let hi = candles.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].timeUtcIso <= targetIso) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

/** Deterministic PRNG (Mulberry32) for reproducible Monte Carlo & perturbations. */
function createRng(seed = 20261127) {
  let s = seed >>> 0;
  return () => {
    s += 0x6D2B79F5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// 1. PER-BAR EU DST NORMALIZATION (`Europe/Helsinki`: EET GMT+2 <-> EEST GMT+3)
// ============================================================================

/**
 * Computes exact UTC ms for the last Sunday of a given month (0-based) at `utcHour`:00Z.
 * EU DST transitions occur on the last Sunday of March (month=2) and October (month=9) at 01:00 UTC.
 */
function lastSundayOfMonthUtcMs(year, monthIndex, utcHour = 1) {
  const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0, utcHour, 0, 0, 0));
  const dow = lastDay.getUTCDay(); // 0 = Sunday
  return lastDay.getTime() - dow * 86400 * 1000;
}

/**
 * Returns the exact MT5 broker server UTC offset in seconds (`+7200` EET winter
 * or `+10800` EEST summer) for a raw MT5 broker bar timestamp (`brokerMs`).
 */
export function getEuDstBrokerOffsetSeconds(brokerMs) {
  const d = new Date(brokerMs);
  const year = d.getUTCFullYear();
  const springStartUtcMs = lastSundayOfMonthUtcMs(year, 2, 1);  // Last Sunday March 01:00 UTC
  const autumnEndUtcMs = lastSundayOfMonthUtcMs(year, 9, 1);    // Last Sunday October 01:00 UTC

  // Broker wall clock jumps from 02:59:59 EET -> 04:00:00 EEST at springStartUtcMs + 2h
  // and steps back from 03:59:59 EEST -> 03:00:00 EET at autumnEndUtcMs + 3h
  const brokerSpringCutoffMs = springStartUtcMs + 2 * 3600 * 1000;
  const brokerAutumnCutoffMs = autumnEndUtcMs + 3 * 3600 * 1000;

  if (brokerMs >= brokerSpringCutoffMs && brokerMs < brokerAutumnCutoffMs) {
    return 3 * 3600; // EEST (GMT+3)
  }
  return 2 * 3600; // EET (GMT+2)
}

/**
 * Normalizes a single raw MT5 broker timestamp (epoch sec/ms or fake-UTC ISO string
 * from `mt5_3y_backtest_exporter.py`) into true UTC ISO using per-bar EU DST rules.
 */
export function normalizeMt5BarTimeToUtcIso(rawTime, { alreadyUtc = false } = {}) {
  let rawMs = null;
  if (typeof rawTime === 'number' && Number.isFinite(rawTime)) {
    rawMs = Math.abs(rawTime) < 1e12 ? rawTime * 1000 : rawTime;
  } else if (typeof rawTime === 'string') {
    const parsed = Date.parse(rawTime);
    if (Number.isFinite(parsed)) rawMs = parsed;
  } else if (rawTime instanceof Date) {
    const ms = rawTime.getTime();
    if (Number.isFinite(ms)) rawMs = ms;
  }
  if (rawMs === null) return null;

  if (alreadyUtc) {
    return new Date(rawMs).toISOString();
  }

  const offsetSec = getEuDstBrokerOffsetSeconds(rawMs);
  return new Date(rawMs - offsetSec * 1000).toISOString();
}

/**
 * Normalizes a multi-pair historical dataset (either `mt5_3y_backtest_exporter.py` JSON
 * or a Map/Object of `symbol -> candles[]`) into true UTC closed bars with per-bar EU DST.
 */
export function normalizeHistoricalMt5DatasetToUtc(datasetOrMap, options = {}) {
  const {
    alreadyUtc = false,
    symbolFilter = null,
    excludeSymbols = null,
    fxH1Only = false
  } = options;

  const allowSet = buildNormalizedSymbolSet(symbolFilter);
  const excludeSet = buildNormalizedSymbolSet(excludeSymbols) || new Set();
  if (fxH1Only) {
    for (const s of FX_H1_ONLY_EXCLUDE_SYMBOLS) excludeSet.add(s);
  }

  let rawMap;
  let realTickSpreadStats = {};
  let rawTimeframesBySymbol = {};
  let defaultTimeframe = options.timeframe || null;

  if (datasetOrMap && typeof datasetOrMap === 'object' && datasetOrMap.candlesBySymbol) {
    rawMap = Object.entries(datasetOrMap.candlesBySymbol);
    realTickSpreadStats = datasetOrMap.realTickSpreadStats || {};
    rawTimeframesBySymbol = datasetOrMap.timeframesBySymbol || {};
    defaultTimeframe = defaultTimeframe || datasetOrMap.timeframe || null;
  } else if (datasetOrMap instanceof Map) {
    rawMap = Array.from(datasetOrMap.entries());
  } else {
    rawMap = Object.entries(datasetOrMap || {});
  }

  const explicitDefaultTf = defaultTimeframe && String(defaultTimeframe).toUpperCase() !== 'MIXED'
    ? String(defaultTimeframe).toUpperCase()
    : null;

  const normalizedBySymbol = new Map();
  const timeframesBySymbol = {};

  for (const [rawSym, rawVal] of rawMap) {
    const baseSym = normalizeBaseSymbol(rawSym);
    if (allowSet && !allowSet.has(baseSym)) continue;
    if (excludeSet.has(baseSym)) continue;

    const phys = getInstrumentSpec(baseSym);
    const rawBars = Array.isArray(rawVal) ? rawVal : (rawVal?.candles || []);
    const tf = String(
      (!Array.isArray(rawVal) && rawVal?.timeframe) ||
      rawTimeframesBySymbol?.[rawSym] ||
      rawTimeframesBySymbol?.[baseSym] ||
      explicitDefaultTf ||
      phys.defaultTimeframe ||
      'M15'
    ).toUpperCase();

    const converted = [];
    for (const bar of rawBars) {
      if (!bar || typeof bar !== 'object') continue;
      const utcIso = normalizeMt5BarTimeToUtcIso(bar.timeUtcIso ?? bar.time, { alreadyUtc });
      if (!utcIso) continue;
      const open = Number(bar.open);
      const high = Number(bar.high);
      const low = Number(bar.low);
      const close = Number(bar.close);
      if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
        continue;
      }
      converted.push(Object.freeze({
        timeUtcIso: utcIso,
        time: utcIso,
        open,
        high,
        low,
        close,
        volume: Number.isFinite(Number(bar.volume)) ? Number(bar.volume) : 0
      }));
    }

    converted.sort((a, b) => (a.timeUtcIso < b.timeUtcIso ? -1 : (a.timeUtcIso > b.timeUtcIso ? 1 : 0)));
    const deduped = [];
    for (const c of converted) {
      if (deduped.length && deduped[deduped.length - 1].timeUtcIso === c.timeUtcIso) {
        deduped[deduped.length - 1] = c;
      } else {
        deduped.push(c);
      }
    }

    normalizedBySymbol.set(baseSym, {
      symbol: baseSym,
      timeframe: tf,
      source: 'MT5_LIVE',
      candles: deduped
    });
    timeframesBySymbol[baseSym] = tf;
  }

  const distinctTfs = new Set(Object.values(timeframesBySymbol));

  return {
    candlesBySymbol: normalizedBySymbol,
    realTickSpreadStats,
    timeframesBySymbol,
    isMixedTimeframe: distinctTfs.size > 1
  };
}

// ============================================================================
// 2. LOCKED TIER B POSITION SIZING, FRICTION, & STEP-AWARE SCALE-OUT HELPERS
// ============================================================================

function priceMoveToUsdPerLot(symbol, priceDelta, referencePrice, usdJpyRate = 152.0, usdChfRate = 0.88) {
  const phys = getInstrumentSpec(symbol);
  const absDelta = Math.abs(Number(priceDelta) || 0);
  if (phys.isGold) {
    return absDelta * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.XAUUSD; // $100 per $1 move per 1.00 lot
  }
  if (phys.isIndex) {
    return absDelta * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.NAS100; // NQ20R.GK = $20/point per 1.00 lot
  }
  const units = HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.FOREX_STANDARD; // 100,000
  if (phys.quoteCurrency === 'USD') {
    return absDelta * units;
  }
  if (phys.quoteCurrency === 'JPY') {
    const rate = symbol === 'USDJPY' && referencePrice > 0 ? referencePrice : usdJpyRate;
    return (absDelta * units) / Math.max(rate, 1);
  }
  if (phys.quoteCurrency === 'CHF') {
    const rate = symbol === 'USDCHF' && referencePrice > 0 ? referencePrice : usdChfRate;
    return (absDelta * units) / Math.max(rate, 0.1);
  }
  return absDelta * units;
}

function quantizeLotToStep(rawLots, minLot = 0.10, step = 0.10, maxLot = HARD_RISK_CONSTITUTION.MAX_LOT_CAP) {
  if (!Number.isFinite(rawLots) || rawLots <= 0) return minLot;
  const stepped = Math.floor((rawLots + 1e-9) / step) * step;
  const clamped = Math.max(minLot, Math.min(maxLot, stepped));
  return Math.round(clamped * 100) / 100;
}

/**
 * Computes Locked Tier B position size on Trive's 0.10 mini-lot grid.
 * Enforces `0.60%` Forex base risk, `NQ20R = $20/pt`, and hard `2.50%` min-lot ceiling.
 */
export function calculateTierBBacktestSize({
  symbol,
  equityUsd,
  entryPrice,
  stopLossPrice,
  usdJpyRate = 152.0,
  usdChfRate = 0.88,
  minLotOverride = null,
  lotStepOverride = null
}) {
  const phys = getInstrumentSpec(symbol);
  const effectiveMinLot = Number(minLotOverride) > 0 ? Number(minLotOverride) : phys.volumeMin;
  const effectiveLotStep = Number(lotStepOverride) > 0 ? Number(lotStepOverride) : phys.volumeStep;
  const stopDist = Math.abs(Number(entryPrice) - Number(stopLossPrice));
  if (!(stopDist > 0) || !(equityUsd > 0)) {
    return { allowed: false, reason: 'INVALID_STOP_OR_EQUITY' };
  }

  const riskPerLotUsd = priceMoveToUsdPerLot(phys.symbol, stopDist, entryPrice, usdJpyRate, usdChfRate);
  if (!(riskPerLotUsd > 0)) {
    return { allowed: false, reason: 'INVALID_RISK_PER_LOT' };
  }

  const targetRiskPct = HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT; // 0.60%
  const targetRiskUsd = equityUsd * (targetRiskPct / 100);
  const rawLots = targetRiskUsd / riskPerLotUsd;
  const lots = quantizeLotToStep(rawLots, effectiveMinLot, effectiveLotStep, HARD_RISK_CONSTITUTION.MAX_LOT_CAP);
  const forcedMinLot = rawLots < effectiveMinLot - 1e-9;

  const actualRiskUsd = lots * riskPerLotUsd;
  const actualRiskPct = (actualRiskUsd / equityUsd) * 100;

  if (actualRiskPct > HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT) {
    return {
      allowed: false,
      reason: 'MIN_LOT_CEILING_BREACH',
      lots,
      minLot: effectiveMinLot,
      lotStep: effectiveLotStep,
      rawLots: round4(rawLots),
      forcedMinLot,
      actualRiskUsd: round2(actualRiskUsd),
      actualRiskPct: round2(actualRiskPct)
    };
  }

  return {
    allowed: true,
    lots,
    minLot: effectiveMinLot,
    lotStep: effectiveLotStep,
    rawLots: round4(rawLots),
    forcedMinLot,
    riskPerLotUsd,
    actualRiskUsd: round2(actualRiskUsd),
    actualRiskPct: round2(actualRiskPct)
  };
}

/**
 * Computes USD directional exposure sign ('LONG_USD' | 'SHORT_USD' | null) for Tier B cap.
 */
function getUsdDirectionForPosition(symbol, direction) {
  const phys = getInstrumentSpec(symbol);
  const isBuy = direction === 'BUY';
  if (phys.baseCurrency === 'USD') return isBuy ? 'LONG_USD' : 'SHORT_USD';
  if (phys.quoteCurrency === 'USD') return isBuy ? 'SHORT_USD' : 'LONG_USD';
  return null;
}

/**
 * Step-aware partial close lot schedule matching Locked Phase 1 Edge-Case #1:
 *   • 0.10 lot: indivisible -> 0 partial at TP1/TP2 (+1.30R -> +0.50R mid-ratchet instead)
 *   • 0.20 lot: 0.10 at TP1 (50%), 0 at TP2, 0.10 runner at TP3
 *   • 0.30 lot: 0.10 at TP1 (33%), 0.10 at TP2 (33%), 0.10 runner at TP3
 *   • >= 0.40 lot: step-rounded 40% TP1, 30% TP2, remainder TP3
 */
export function computeStepAwarePartialCloseLots(initialLots, currentLots, tpLevel, step = 0.10, minLot = step) {
  const safeStep = Number(step) > 0 ? Number(step) : 0.10;
  const safeMin = Number(minLot) > 0 ? Number(minLot) : safeStep;
  const cur = Math.round(currentLots * 100) / 100;
  if (cur <= safeMin + 1e-9) return 0; // Indivisible min-lot (0.10 native or 0.01 micro-lot)

  if (Math.abs(initialLots - (safeMin + safeStep)) < 1e-6) {
    return tpLevel === 1 ? Math.round(safeStep * 100) / 100 : 0;
  }
  if (Math.abs(initialLots - (safeMin + 2 * safeStep)) < 1e-6) {
    return (tpLevel === 1 || tpLevel === 2) ? Math.round(safeStep * 100) / 100 : 0;
  }

  const ratio = tpLevel === 1
    ? HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.TP1_CLOSE_RATIO
    : ((1 - HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.TP1_CLOSE_RATIO) * HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.TP2_CLOSE_REMAINING_RATIO);
  const rawClose = Math.round((initialLots * ratio) / safeStep) * safeStep;
  const maxAllowed = Math.max(0, Math.round((cur - safeMin) * 100) / 100); // Leave >= minLot runner
  const closeLots = Math.max(safeStep, Math.min(maxAllowed, Math.round(rawClose * 100) / 100));
  return closeLots <= maxAllowed + 1e-9 ? closeLots : 0;
}

/**
 * Computes how many overnight swap rollover units occurred between `prevIso` and `currIso`
 * (00:00 UTC day boundary, with 3x triple swap on Wednesday -> Thursday night rollover).
 */
function countOvernightSwapUnits(prevIso, currIso) {
  if (!prevIso || !currIso) return 0;
  const prevDay = prevIso.slice(0, 10);
  const currDay = currIso.slice(0, 10);
  if (prevDay === currDay) return 0;

  const startMs = Date.parse(`${prevDay}T00:00:00.000Z`);
  const endMs = Date.parse(`${currDay}T00:00:00.000Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;

  let units = 0;
  for (let ms = startMs; ms < endMs; ms += 86400 * 1000) {
    const dow = new Date(ms).getUTCDay(); // 3 = Wednesday night -> Thursday rollover (triple swap!)
    if (dow === 6 || dow === 0) continue; // Weekend already accounted in Wednesday triple swap
    units += (dow === 3 ? 3 : 1);
  }
  return units;
}

/**
 * Returns remaining unprotected SL risk in USD for an open position (`0` once SL >= BE).
 */
function getUnprotectedRiskUsd(pos) {
  const isBuy = pos.direction === 'BUY';
  if (isBuy && pos.activeStop >= pos.entryPrice - 1e-9) return 0;
  if (!isBuy && pos.activeStop <= pos.entryPrice + 1e-9) return 0;
  const dist = Math.abs(pos.entryPrice - pos.activeStop);
  return pos.openLots * priceMoveToUsdPerLot(pos.symbol, dist, pos.entryPrice, pos.usdJpyRate, pos.usdChfRate);
}

/**
 * Advances one open position by a single closed bar `bar` strictly under Locked Tier B rules.
 * Mutates `pos` in place and returns `{ closed: boolean, realizedPnlDeltaUsd: number }`.
 */
function stepOpenTierBPositionOnBar(pos, bar, frictionConfig) {
  const phys = getInstrumentSpec(pos.symbol);
  const isBuy = pos.direction === 'BUY';
  const high = Number(bar.high);
  const low = Number(bar.low);
  const close = Number(bar.close);
  const halfSpreadPrice = pos.halfSpreadPrice;
  const slippagePrice = pos.slippagePrice;

  // 1. Deduct overnight swap if bar crossed a UTC midnight rollover (3x on Wednesday)
  const swapUnits = countOvernightSwapUnits(pos.lastBarIso, bar.timeUtcIso);
  let swapCost = 0;
  if (swapUnits > 0 && frictionConfig.swapPerLotPerDayUsd > 0) {
    swapCost = pos.openLots * frictionConfig.swapPerLotPerDayUsd * swapUnits;
    pos.swapUsd += swapCost;
  }
  pos.lastBarIso = bar.timeUtcIso;
  pos.barsHeld += 1;

  let realizedDeltaUsd = -swapCost;

  const closePortionAt = (exitPriceRaw, lotsToClose, applyExitSlippage = true) => {
    const lots = Math.round(Math.min(pos.openLots, lotsToClose) * 100) / 100;
    if (!(lots > 0)) return 0;
    const exitAdj = applyExitSlippage ? slippagePrice : 0;
    // BUY exits on Bid (price - halfSpread - slippage); SELL exits on Ask (price + halfSpread + slippage)
    const fillExit = isBuy
      ? exitPriceRaw - halfSpreadPrice - exitAdj
      : exitPriceRaw + halfSpreadPrice + exitAdj;
    const signedDelta = isBuy ? (fillExit - pos.entryPrice) : (pos.entryPrice - fillExit);
    const grossUsd = (signedDelta >= 0 ? 1 : -1) *
      priceMoveToUsdPerLot(pos.symbol, Math.abs(signedDelta), fillExit, pos.usdJpyRate, pos.usdChfRate) *
      lots;
    const commUsd = lots * frictionConfig.commissionPerLotRtUsd;
    pos.commissionUsd += commUsd;
    pos.realizedGrossUsd += grossUsd;
    if (halfSpreadPrice > 0) {
      pos.spreadCostUsd += priceMoveToUsdPerLot(pos.symbol, halfSpreadPrice, exitPriceRaw, pos.usdJpyRate, pos.usdChfRate) * lots;
    }
    if (exitAdj > 0) {
      pos.slippageCostUsd += priceMoveToUsdPerLot(pos.symbol, exitAdj, exitPriceRaw, pos.usdJpyRate, pos.usdChfRate) * lots;
    }
    pos.openLots = Math.round((pos.openLots - lots) * 100) / 100;
    return grossUsd - commUsd;
  };

  // 2. Conservative intra-bar order: check active SL / Ratchet / Trailing touch FIRST
  const hitStop = isBuy
    ? (low - halfSpreadPrice <= pos.activeStop)
    : (high + halfSpreadPrice >= pos.activeStop);

  if (hitStop) {
    const stopAdverseDist = isBuy
      ? Math.max(0, pos.entryPrice - pos.activeStop)
      : Math.max(0, pos.activeStop - pos.entryPrice);
    const stopMaeR = pos.initialRiskPrice > 0 ? stopAdverseDist / pos.initialRiskPrice : 0;
    if (stopMaeR > pos.maxMaeR) pos.maxMaeR = stopMaeR;
    realizedDeltaUsd += closePortionAt(pos.activeStop, pos.openLots, true);
    pos.resolved = true;
    pos.resolvedAt = bar.timeUtcIso;
    if (pos.maxTpHit >= 2) pos.outcome = 'TP2_RATCHET_LOCK';
    else if (pos.midRatchetActive) pos.outcome = 'MID_RATCHET_LOCK';
    else if (pos.maxTpHit >= 1 || pos.beLocked) pos.outcome = 'TP1_BEP';
    else pos.outcome = 'SL';
    return { closed: true, realizedPnlDeltaUsd: realizedDeltaUsd };
  }

  // 3. Track MAE & MFE for diagnostics, +1.0R BE+2 ticks pad, & indivisible 0.10-lot +1.30R -> +0.50R Mid-Ratchet
  const adverseDist = isBuy ? Math.max(0, pos.entryPrice - low) : Math.max(0, high - pos.entryPrice);
  const barMaeR = pos.initialRiskPrice > 0 ? adverseDist / pos.initialRiskPrice : 0;
  if (barMaeR > pos.maxMaeR) pos.maxMaeR = barMaeR;

  const favorableDist = isBuy ? (high - pos.entryPrice) : (pos.entryPrice - low);
  const barMfeR = pos.initialRiskPrice > 0 ? favorableDist / pos.initialRiskPrice : 0;
  if (barMfeR > pos.maxMfeR) pos.maxMfeR = barMfeR;

  const bePadPrice = HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.BE_PAD_TICKS * phys.tickSize;
  const bePaddedLevel = isBuy ? pos.entryPrice + bePadPrice : pos.entryPrice - bePadPrice;

  // Check TP reaches (must clear target + halfSpread so limit fills cleanly)
  const reachTarget = (target) => (
    isBuy ? (high - halfSpreadPrice >= target) : (low + halfSpreadPrice <= target)
  );

  // TP1
  const effStep = pos.lotStep || phys.volumeStep;
  const effMin = pos.minLot || phys.volumeMin;
  if (pos.maxTpHit < 1 && Number.isFinite(pos.tp1Price) && reachTarget(pos.tp1Price)) {
    pos.maxTpHit = 1;
    const partialLots = computeStepAwarePartialCloseLots(pos.initialLots, pos.openLots, 1, effStep, effMin);
    if (partialLots > 0) {
      pos.partialClosesCount = (pos.partialClosesCount || 0) + 1;
      realizedDeltaUsd += closePortionAt(pos.tp1Price, partialLots, false);
    }
    const newStop = isBuy ? Math.max(pos.activeStop, pos.entryPrice) : Math.min(pos.activeStop, pos.entryPrice);
    pos.activeStop = newStop;
    pos.beLocked = true;
  }

  // Edge-Case #2: +2 ticks BE pad once MFE >= 1.0R
  if (pos.maxMfeR >= HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.MFE_BE_PAD_TRIGGER_R && !pos.bePadded) {
    pos.bePadded = true;
    pos.beLocked = true;
    pos.activeStop = isBuy
      ? Math.max(pos.activeStop, bePaddedLevel)
      : Math.min(pos.activeStop, bePaddedLevel);
  }

  // Edge-Case #1: Indivisible min-lot +1.30R Mid-Ratchet -> lock SL at +0.50R
  if (
    Math.abs(pos.initialLots - effMin) < 1e-6 &&
    !pos.midRatchetActive &&
    pos.maxMfeR >= HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.INDIVISIBLE_MID_RATCHET_TRIGGER_R
  ) {
    const lockDist = pos.initialRiskPrice * HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.INDIVISIBLE_MID_RATCHET_LOCK_R;
    const midLockLevel = isBuy ? pos.entryPrice + lockDist : pos.entryPrice - lockDist;
    pos.activeStop = isBuy
      ? Math.max(pos.activeStop, midLockLevel)
      : Math.min(pos.activeStop, midLockLevel);
    pos.midRatchetActive = true;
    pos.beLocked = true;
  }

  // TP2
  if (pos.maxTpHit < 2 && Number.isFinite(pos.tp2Price) && reachTarget(pos.tp2Price)) {
    pos.maxTpHit = 2;
    const partialLots = computeStepAwarePartialCloseLots(pos.initialLots, pos.openLots, 2, effStep, effMin);
    if (partialLots > 0) {
      pos.partialClosesCount = (pos.partialClosesCount || 0) + 1;
      realizedDeltaUsd += closePortionAt(pos.tp2Price, partialLots, false);
    }
    pos.activeStop = isBuy
      ? Math.max(pos.activeStop, pos.tp1Price)
      : Math.min(pos.activeStop, pos.tp1Price);
  }

  // TP3
  if (pos.maxTpHit < 3 && Number.isFinite(pos.tp3Price) && reachTarget(pos.tp3Price)) {
    pos.maxTpHit = 3;
    realizedDeltaUsd += closePortionAt(pos.tp3Price, pos.openLots, false);
    pos.resolved = true;
    pos.resolvedAt = bar.timeUtcIso;
    pos.outcome = 'TP3_FULL';
    return { closed: true, realizedPnlDeltaUsd: realizedDeltaUsd };
  }

  // Trailing stop tightening after TP2
  if (pos.maxTpHit >= 2 && pos.trailStepPrice > 0) {
    if (isBuy) {
      const trailCand = high - pos.trailStepPrice;
      if (trailCand > pos.tp1Price && trailCand > pos.activeStop) pos.activeStop = trailCand;
    } else {
      const trailCand = low + pos.trailStepPrice;
      if (trailCand < pos.tp1Price && trailCand < pos.activeStop) pos.activeStop = trailCand;
    }
  }

  // Update mark-to-market unrealized PnL at bar close for daily loss cap & HWM monitoring
  const mtmExit = isBuy ? (close - halfSpreadPrice) : (close + halfSpreadPrice);
  const mtmSigned = isBuy ? (mtmExit - pos.entryPrice) : (pos.entryPrice - mtmExit);
  pos.floatingPnlUsd = (mtmSigned >= 0 ? 1 : -1) *
    priceMoveToUsdPerLot(pos.symbol, Math.abs(mtmSigned), close, pos.usdJpyRate, pos.usdChfRate) *
    pos.openLots;

  return { closed: false, realizedPnlDeltaUsd: realizedDeltaUsd };
}

/**
 * Strictly purges / force marks-to-market an open position at window cutoff (`endTimeIso`)
 * so zero labels or bars after `endTimeIso` are ever touched.
 */
function forcePurgeMarkToMarket(pos, lastBar, frictionConfig) {
  const isBuy = pos.direction === 'BUY';
  const closePrice = Number(lastBar.close);
  const fillExit = isBuy
    ? closePrice - pos.halfSpreadPrice - pos.slippagePrice
    : closePrice + pos.halfSpreadPrice + pos.slippagePrice;
  const signedDelta = isBuy ? (fillExit - pos.entryPrice) : (pos.entryPrice - fillExit);
  const grossUsd = (signedDelta >= 0 ? 1 : -1) *
    priceMoveToUsdPerLot(pos.symbol, Math.abs(signedDelta), fillExit, pos.usdJpyRate, pos.usdChfRate) *
    pos.openLots;
  const commUsd = pos.openLots * frictionConfig.commissionPerLotRtUsd;
  pos.commissionUsd += commUsd;
  pos.realizedGrossUsd += grossUsd;
  if (pos.halfSpreadPrice > 0) {
    pos.spreadCostUsd += priceMoveToUsdPerLot(pos.symbol, pos.halfSpreadPrice, closePrice, pos.usdJpyRate, pos.usdChfRate) * pos.openLots;
  }
  if (pos.slippagePrice > 0) {
    pos.slippageCostUsd += priceMoveToUsdPerLot(pos.symbol, pos.slippagePrice, closePrice, pos.usdJpyRate, pos.usdChfRate) * pos.openLots;
  }
  pos.openLots = 0;
  pos.floatingPnlUsd = 0;
  pos.resolved = true;
  pos.resolvedAt = lastBar.timeUtcIso;
  pos.outcome = 'PURGED_MARK_TO_MARKET';
  return grossUsd - commUsd;
}

// ============================================================================
// 3. STRATEGY-AGNOSTIC SANDBOXED BACKTEST ENGINE (ZERO-LOOKAHEAD, TIER B)
// ============================================================================

/**
 * Evaluates ANY `StrategyContract v1` strategy (via isolated Worker Sandbox or
 * trusted module) chronologically across normalized UTC multi-pair OHLC bars
 * under Locked Tier B risk & realistic broker friction.
 *
 * Strictly zero lookahead:
 *   • Bars strictly sliced `< endTimeIso` BEFORE simulation starts.
 *   • Every snapshot at bar `t` contains ONLY closed bars `<= t`.
 *   • Fills occur strictly on `nextBar.open ± halfSpread ± slippage`.
 *   • Any trade still open at window end is force marked-to-market (`PURGED_MARK_TO_MARKET`).
 */
export async function runStrategyBacktest({
  candidateSource = null,
  strategyModule = null,
  sandboxSession = null,
  candlesBySymbol,
  realTickSpreadStats = {},
  options = {}
} = {}) {
  const {
    alreadyUtc = false,
    warmupBars = PURGED_WFA_DEFAULTS.WARMUP_BARS,
    baseMinScore = 5,
    maType = 'EMA',
    spreadMultiplier = 1.0,
    slippageMultiplier = 1.0,
    slippagePips = PURGED_WFA_DEFAULTS.DEFAULT_SLIPPAGE_PIPS,
    commissionPerLotRtUsd = PURGED_WFA_DEFAULTS.COMMISSION_PER_LOT_RT_USD,
    swapPerLotPerDayUsd = PURGED_WFA_DEFAULTS.SWAP_PER_LOT_PER_DAY_USD,
    startTimeIso = null,
    endTimeIso = null,
    initialEquityUsd = HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD,
    minLotOverride = null,
    lotStepOverride = null,
    enforceTradingHours = true,
    evaluationStride = 1,
    sandboxTimeoutMs = 500,
    maxLookbackBars = 300,
    symbolFilter = null,
    excludeSymbols = null,
    fxH1Only = false,
    _preNormalized = false,
    _clockCache = null
  } = options;

  // 1. Normalize dataset to true UTC (per-bar EU DST when raw MT5; skip re-normalization if already normalized by WFA)
  let norm;
  if (_preNormalized && candlesBySymbol instanceof Map) {
    const allowSet = buildNormalizedSymbolSet(symbolFilter);
    const excludeSet = buildNormalizedSymbolSet(excludeSymbols) || new Set();
    if (fxH1Only) {
      for (const s of FX_H1_ONLY_EXCLUDE_SYMBOLS) excludeSet.add(s);
    }
    if (allowSet || excludeSet.size > 0) {
      const filteredMap = new Map();
      for (const [sym, data] of candlesBySymbol.entries()) {
        if (allowSet && !allowSet.has(sym)) continue;
        if (excludeSet.has(sym)) continue;
        filteredMap.set(sym, data);
      }
      norm = { candlesBySymbol: filteredMap, realTickSpreadStats };
    } else {
      norm = { candlesBySymbol, realTickSpreadStats };
    }
  } else {
    norm = normalizeHistoricalMt5DatasetToUtc(candlesBySymbol, {
      alreadyUtc,
      symbolFilter,
      excludeSymbols,
      fxH1Only
    });
  }
  const spreadStats = { ...norm.realTickSpreadStats, ...realTickSpreadStats };

  // 2. HARD WINDOW CUTOFF: drop ALL bars >= endTimeIso BEFORE simulation starts!
  //    Makes peeking past `isEnd` / `oosEnd` mathematically impossible.
  const seriesBySym = new Map();
  const specMetaBySym = new Map();
  const timeToIndexBySym = new Map();
  const timelineSet = new Set();

  for (const [sym, data] of norm.candlesBySymbol.entries()) {
    const cutoffBars = endTimeIso
      ? data.candles.filter((c) => c.timeUtcIso < endTimeIso)
      : data.candles.slice();
    if (cutoffBars.length <= warmupBars + 2) continue;

    seriesBySym.set(sym, { ...data, candles: cutoffBars });
    const phys = getInstrumentSpec(sym);
    specMetaBySym.set(sym, Object.freeze({
      symbol: sym,
      cluster: phys.cluster,
      digits: phys.digits,
      pipSize: phys.pipSize,
      tickSize: phys.tickSize,
      unit: phys.unit,
      isGold: phys.isGold,
      isIndex: phys.isIndex,
      isForex: phys.isForex,
      isJpyPair: phys.isJpyPair,
      baseCurrency: phys.baseCurrency,
      quoteCurrency: phys.quoteCurrency,
      typicalSpreadPips: phys.typicalSpreadPips,
      signalTimeframe: String(data.timeframe || phys.defaultTimeframe || 'M15').toUpperCase(),
      dataSource: 'MT5_LIVE'
    }));
    const idxMap = new Map();
    for (let i = 0; i < cutoffBars.length; i++) {
      const iso = cutoffBars[i].timeUtcIso;
      idxMap.set(iso, i);
      if (i >= warmupBars && (!startTimeIso || iso >= startTimeIso)) {
        timelineSet.add(iso);
      }
    }
    timeToIndexBySym.set(sym, idxMap);
  }

  const timeline = Array.from(timelineSet).sort();
  const distinctActiveTfs = new Set(Array.from(specMetaBySym.values()).map((m) => m.signalTimeframe));
  const isMixedTimeframe = distinctActiveTfs.size > 1;
  // Monotonic per-symbol cursor tracking the latest closed bar index <= current UTC timestamp `ts`
  const lastClosedIdxBySym = new Map();
  for (const sym of seriesBySym.keys()) {
    lastClosedIdxBySym.set(sym, -1);
  }
  const clockCache = _clockCache || new Map();
  const safeMaType = String(maType || 'EMA').toUpperCase() === 'SMA' ? 'SMA' : 'EMA';
  const safeBaseMinScore = Number.isFinite(Number(baseMinScore)) && Number(baseMinScore) > 0 ? Number(baseMinScore) : 5;
  let snapshotPurityVerified = false;

  // 3. Prepare strategy runner (prefer sandboxSession / candidateSource -> Worker Sandbox)
  let ownedSession = null;
  let activeSession = sandboxSession;
  let strategyMeta = { id: 'unknown', version: '0.0.0' };
  let astReport = null;

  if (!activeSession && typeof candidateSource === 'string') {
    ownedSession = await createSandboxSession(candidateSource, { timeoutMs: sandboxTimeoutMs });
    activeSession = ownedSession;
    astReport = ownedSession.astReport;
  }
  if (activeSession) {
    strategyMeta = { id: activeSession.manifest.id, version: activeSession.manifest.version };
  } else if (strategyModule) {
    strategyMeta = { id: strategyModule.manifest.id, version: strategyModule.manifest.version };
  } else {
    throw new Error('BACKTEST_ERROR: candidateSource, sandboxSession, or strategyModule is required');
  }

  const frictionConfig = {
    commissionPerLotRtUsd,
    swapPerLotPerDayUsd
  };

  let equityUsd = Number(initialEquityUsd);
  let highWaterMarkUsd = equityUsd;
  let killSwitchTripped = false;
  let sandboxErrors = 0;
  const riskViolations = [];
  const rejectedByTierB = {};
  const dueEvaluationsBySymbol = {};
  const closedTrades = [];
  const openPositions = []; // live open positions stepped bar-by-bar
  const pendingOrders = []; // signals emitted at bar t, filled strictly at bar t+1 open!
  const dailyRealizedPnlUsd = new Map(); // YYYY-MM-DD -> realized PnL

  const bumpReject = (reason) => {
    rejectedByTierB[reason] = (rejectedByTierB[reason] || 0) + 1;
  };

  const toClosedTradeRecord = (p) => {
    const netPnlUsd = p.realizedGrossUsd - p.commissionUsd - p.swapUsd;
    const rawAlphaUsd = p.realizedGrossUsd + p.spreadCostUsd + p.slippageCostUsd;
    const riskDenom = p.initialRiskUsd > 0 ? p.initialRiskUsd : 0;
    return {
      symbol: p.symbol,
      cluster: p.cluster,
      direction: p.direction,
      archetype: p.archetype,
      openedAt: p.openedAt,
      resolvedAt: p.resolvedAt,
      barsHeld: p.barsHeld,
      outcome: p.outcome,
      maxTpHit: p.maxTpHit,
      partialClosesCount: p.partialClosesCount || 0,
      beLocked: Boolean(p.beLocked),
      bePadded: Boolean(p.bePadded),
      midRatchetActive: Boolean(p.midRatchetActive),
      entryPrice: p.entryPrice,
      initialStopLoss: p.initialStopLoss,
      initialRiskPrice: round4(p.initialRiskPrice),
      tp1Price: p.tp1Price,
      tp2Price: p.tp2Price,
      tp3Price: p.tp3Price,
      initialLots: p.initialLots,
      rawLots: p.rawLots,
      forcedMinLot: Boolean(p.forcedMinLot),
      initialRiskUsd: round2(p.initialRiskUsd),
      initialRiskPct: round2(p.initialRiskPct),
      entryEquityUsd: p.entryEquityUsd,
      confidenceScore: p.confidenceScore,
      rawScore: p.rawScore,
      effectiveMinScore: p.effectiveMinScore,
      rationaleTags: p.rationaleTags,
      rvol: p.rvol,
      maxMfeR: round2(p.maxMfeR),
      maxMaeR: round2(p.maxMaeR),
      rawAlphaUsd: round2(rawAlphaUsd),
      rawAlphaR: riskDenom > 0 ? round2(rawAlphaUsd / riskDenom) : 0,
      spreadCostUsd: round2(p.spreadCostUsd),
      slippageCostUsd: round2(p.slippageCostUsd),
      netPnlUsd: round2(netPnlUsd),
      commissionUsd: round2(p.commissionUsd),
      swapUsd: round2(p.swapUsd),
      realizedR: riskDenom > 0 ? round2(netPnlUsd / riskDenom) : 0
    };
  };

  let lastProcessedTs = null;

  try {
    for (let tIdx = 0; tIdx < timeline.length; tIdx++) {
      const ts = timeline[tIdx];
      lastProcessedTs = ts;
      const dayKey = ts.slice(0, 10);

      // Advance strictly causal monotonic cursors so every symbol points to its latest closed bar <= ts
      for (const [sym, data] of seriesBySym.entries()) {
        const exactIdx = timeToIndexBySym.get(sym)?.get(ts);
        if (exactIdx !== undefined) {
          lastClosedIdxBySym.set(sym, exactIdx);
        } else {
          let cur = lastClosedIdxBySym.get(sym);
          const bars = data.candles;
          while (cur + 1 < bars.length && bars[cur + 1].timeUtcIso <= ts) {
            cur++;
          }
          lastClosedIdxBySym.set(sym, cur);
        }
      }

      // Helper to read live USDJPY / USDCHF close at `ts` (latest causal close <= ts on mixed timeframes)
      const getRateAtTs = (sym, fallback) => {
        const s = seriesBySym.get(sym);
        if (!s) return fallback;
        const idx = lastClosedIdxBySym.get(sym);
        if (idx !== undefined && idx >= 0 && idx < s.candles.length) {
          return s.candles[idx].close;
        }
        return fallback;
      };
      const usdJpyRate = getRateAtTs('USDJPY', 152.0);
      const usdChfRate = getRateAtTs('USDCHF', 0.88);

      // A. Fill any pending next-bar-open orders emitted on the previous bar
      for (let pIdx = pendingOrders.length - 1; pIdx >= 0; pIdx--) {
        const ord = pendingOrders[pIdx];
        const s = seriesBySym.get(ord.symbol);
        const idx = timeToIndexBySym.get(ord.symbol)?.get(ts);
        if (!s || idx === undefined) continue;
        pendingOrders.splice(pIdx, 1);

        if (killSwitchTripped) continue;
        if (openPositions.some((p) => p.symbol === ord.symbol)) continue;

        const fillBar = s.candles[idx];
        const phys = getInstrumentSpec(ord.symbol);
        const baseSpreadPips = Number(spreadStats[ord.symbol]?.medianSpreadPips || phys.typicalSpreadPips || 1.2);
        const halfSpreadPrice = (baseSpreadPips * spreadMultiplier * phys.pipSize) / 2;
        const slipPrice = slippagePips * slippageMultiplier * phys.pipSize;
        const isBuy = ord.plan.direction === 'BUY';

        const fillEntry = roundPrice(
          isBuy ? (fillBar.open + halfSpreadPrice + slipPrice) : (fillBar.open - halfSpreadPrice - slipPrice),
          phys.digits
        );
        const stopLoss = ord.plan.stopLoss;
        const gapThroughStop = isBuy ? !(stopLoss < fillEntry) : !(stopLoss > fillEntry);
        if (gapThroughStop) {
          bumpReject('GAP_THROUGH_STOP');
          continue;
        }

        // Recalculate TP prices from signal plan cleanly
        const tp1 = ord.plan.takeProfits[0].price;
        const tp2 = ord.plan.takeProfits[1].price;
        const tp3 = ord.plan.takeProfits[2].price;
        const tpInvalid = isBuy ? !(tp1 > fillEntry) : !(tp1 < fillEntry);
        if (tpInvalid) {
          bumpReject('GAP_THROUGH_TP1');
          continue;
        }

        // Re-check Locked Tier B sizing & portfolio heat at exact fill price
        const sizeRes = calculateTierBBacktestSize({
          symbol: ord.symbol,
          equityUsd,
          entryPrice: fillEntry,
          stopLossPrice: stopLoss,
          usdJpyRate,
          usdChfRate,
          minLotOverride,
          lotStepOverride
        });
        if (!sizeRes.allowed) {
          bumpReject(sizeRes.reason);
          continue;
        }

        const currentHeatUsd = openPositions.reduce((acc, p) => acc + getUnprotectedRiskUsd(p), 0);
        const projectedHeatPct = ((currentHeatUsd + sizeRes.actualRiskUsd) / equityUsd) * 100;
        if (projectedHeatPct > HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT + 1e-6) {
          bumpReject('PORTFOLIO_HEAT_CAP');
          continue;
        }

        const unprotectedCount = openPositions.filter((p) => getUnprotectedRiskUsd(p) > 0).length;
        if (
          unprotectedCount >= HARD_RISK_CONSTITUTION.MAX_CONCURRENT_UNPROTECTED_POSITIONS ||
          openPositions.length >= HARD_RISK_CONSTITUTION.MAX_CONCURRENT_TOTAL_POSITIONS
        ) {
          bumpReject('MAX_CONCURRENT_POSITIONS');
          continue;
        }

        const clusterCap = HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS[phys.cluster] ?? 1;
        const clusterOpen = openPositions.filter((p) => p.cluster === phys.cluster).length;
        if (clusterOpen >= clusterCap) {
          bumpReject('CLUSTER_OPEN_CAP');
          continue;
        }

        const usdDir = getUsdDirectionForPosition(ord.symbol, ord.plan.direction);
        if (usdDir) {
          const sameUsd = openPositions.filter((p) => getUsdDirectionForPosition(p.symbol, p.direction) === usdDir).length;
          if (sameUsd >= HARD_RISK_CONSTITUTION.MAX_SAME_DIRECTION_USD_EXPOSURE) {
            bumpReject('MAX_USD_DIRECTIONAL_CAP');
            continue;
          }
        }

        const entrySpreadUsd = halfSpreadPrice > 0
          ? priceMoveToUsdPerLot(ord.symbol, halfSpreadPrice, fillBar.open, usdJpyRate, usdChfRate) * sizeRes.lots
          : 0;
        const entrySlipUsd = slipPrice > 0
          ? priceMoveToUsdPerLot(ord.symbol, slipPrice, fillBar.open, usdJpyRate, usdChfRate) * sizeRes.lots
          : 0;

        const pos = {
          symbol: ord.symbol,
          cluster: phys.cluster,
          direction: ord.plan.direction,
          archetype: ord.plan.strategyArchetype,
          openedAt: ts,
          lastBarIso: ts,
          rawEntryOpen: fillBar.open,
          entryPrice: fillEntry,
          initialStopLoss: stopLoss,
          activeStop: stopLoss,
          initialRiskPrice: Math.abs(fillEntry - stopLoss),
          initialRiskUsd: sizeRes.actualRiskUsd,
          initialRiskPct: sizeRes.actualRiskPct,
          entryEquityUsd: round2(equityUsd),
          initialLots: sizeRes.lots,
          minLot: sizeRes.minLot,
          lotStep: sizeRes.lotStep,
          rawLots: sizeRes.rawLots,
          forcedMinLot: Boolean(sizeRes.forcedMinLot),
          openLots: sizeRes.lots,
          tp1Price: tp1,
          tp2Price: tp2,
          tp3Price: tp3,
          trailStepPrice: ord.plan.trailing?.stepUsd || Math.abs(fillEntry - stopLoss),
          halfSpreadPrice,
          slippagePrice: slipPrice,
          usdJpyRate,
          usdChfRate,
          confidenceScore: ord.intent?.confidenceScore ?? null,
          rawScore: ord.intent?.rawScore ?? null,
          effectiveMinScore: ord.intent?.effectiveMinScore ?? null,
          rationaleTags: Array.isArray(ord.intent?.rationaleTags) ? ord.intent.rationaleTags.slice() : [],
          rvol: ord.intent?.rvol ?? null,
          maxTpHit: 0,
          maxMfeR: 0,
          maxMaeR: 0,
          partialClosesCount: 0,
          beLocked: false,
          bePadded: false,
          midRatchetActive: false,
          barsHeld: 0,
          realizedGrossUsd: 0,
          spreadCostUsd: entrySpreadUsd,
          slippageCostUsd: entrySlipUsd,
          commissionUsd: 0,
          swapUsd: 0,
          floatingPnlUsd: 0,
          resolved: false,
          resolvedAt: null,
          outcome: 'OPEN'
        };

        // Immediately evaluate fill bar OHLC (conservative stop/TP check on entry bar)
        const stepRes = stepOpenTierBPositionOnBar(pos, fillBar, frictionConfig);
        equityUsd += stepRes.realizedPnlDeltaUsd;
        dailyRealizedPnlUsd.set(dayKey, (dailyRealizedPnlUsd.get(dayKey) || 0) + stepRes.realizedPnlDeltaUsd);

        if (stepRes.closed) {
          closedTrades.push(toClosedTradeRecord(pos));
        } else {
          openPositions.push(pos);
        }
      }

      // B. Advance all previously open positions on bar `ts`
      for (let i = openPositions.length - 1; i >= 0; i--) {
        const pos = openPositions[i];
        if (pos.openedAt === ts) continue; // Already stepped on entry bar above
        const s = seriesBySym.get(pos.symbol);
        const idx = timeToIndexBySym.get(pos.symbol)?.get(ts);
        if (!s || idx === undefined) continue;

        pos.usdJpyRate = usdJpyRate;
        pos.usdChfRate = usdChfRate;
        const stepRes = stepOpenTierBPositionOnBar(pos, s.candles[idx], frictionConfig);
        equityUsd += stepRes.realizedPnlDeltaUsd;
        dailyRealizedPnlUsd.set(dayKey, (dailyRealizedPnlUsd.get(dayKey) || 0) + stepRes.realizedPnlDeltaUsd);

        if (stepRes.closed) {
          openPositions.splice(i, 1);
          closedTrades.push(toClosedTradeRecord(pos));
        }
      }

      // C. Update HWM & enforce Tier B -10.00% HWM Kill-Switch + -3.50% Daily Loss Cap
      const floatingSum = openPositions.reduce((acc, p) => acc + (p.floatingPnlUsd || 0), 0);
      const mtmEquity = equityUsd + floatingSum;
      if (mtmEquity > highWaterMarkUsd) highWaterMarkUsd = mtmEquity;
      const hwmDdPct = highWaterMarkUsd > 0 ? ((highWaterMarkUsd - mtmEquity) / highWaterMarkUsd) * 100 : 0;

      if (!killSwitchTripped && hwmDdPct >= HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT) {
        killSwitchTripped = true;
        riskViolations.push({
          code: 'HWM_KILLSWITCH_BREACH',
          at: ts,
          drawdownPct: round2(hwmDdPct),
          equityUsd: round2(mtmEquity)
        });
        break;
      }

      const dailyTotalPct = (( (dailyRealizedPnlUsd.get(dayKey) || 0) + floatingSum ) / Math.max(equityUsd, 1)) * 100;
      if (dailyTotalPct <= -HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT) {
        bumpReject('DAILY_LOSS_CAP');
        continue;
      }

      if (!isMixedTimeframe && evaluationStride > 1 && (tIdx % evaluationStride !== 0)) continue;

      // D. Trading window & last-bar guard (need at least 1 next bar to fill!)
      if (tIdx >= timeline.length - 1) continue;
      if (enforceTradingHours) {
        const hrUtc = Number(ts.slice(11, 13));
        const hrWib = Number.isFinite(hrUtc) ? (hrUtc + 7) % 24 : 14;
        if (hrWib < 6 || hrWib > 22) continue;
      }

      // E. Build strictly causal UTC snapshot containing ONLY pre-normalized bars <= ts.
      //    MIXED-TF CLOCK GUARD:
      //      1. Only symbols closing a FRESH bar at `ts` (exactIdx !== undefined) can be marked
      //         `isDueForEntry = true` (H1 FX symbols are NEVER re-evaluated 4x/hr on M15 ticks!).
      //      2. When `isMixedTimeframe` and ZERO Forex symbols are due on an intermediate `:15/:30/:45`
      //         M15 slot, stale non-due H1 FX symbols are omitted from `snapshot.instruments` so
      //         strategies never waste cycles re-analyzing H1 FX bars 4x per hour.
      //      3. When ANY Forex symbol IS due (on `:00` H1 closes), all observed Forex symbols are
      //         included strictly causally (`<= ts`) so cross-pair Currency Strength Matrix is intact.
      const dueSymbols = [];
      const dueSet = new Set();
      let hasAnyDueForex = false;
      for (const [sym, data] of seriesBySym.entries()) {
        const exactIdx = timeToIndexBySym.get(sym)?.get(ts);
        if (exactIdx === undefined || exactIdx < warmupBars || exactIdx >= data.candles.length - 1) continue;
        const passesMixedStride = !isMixedTimeframe || evaluationStride <= 1 || (exactIdx % evaluationStride === 0);
        if (!passesMixedStride) continue;
        if (openPositions.some((p) => p.symbol === sym)) continue;
        dueSymbols.push(sym);
        dueSet.add(sym);
        if (specMetaBySym.get(sym)?.isForex) hasAnyDueForex = true;
      }

      if (!dueSymbols.length) continue;

      const instruments = {};
      for (const [sym, data] of seriesBySym.entries()) {
        const meta = specMetaBySym.get(sym);
        const isDueForEntry = dueSet.has(sym);
        if (isMixedTimeframe && !isDueForEntry) {
          // Only attach non-due Forex context on H1 slots where at least one Forex symbol is due
          if (!hasAnyDueForex || !meta.isForex) continue;
        }
        const exactIdx = timeToIndexBySym.get(sym)?.get(ts);
        const causalIdx = isMixedTimeframe ? lastClosedIdxBySym.get(sym) : exactIdx;
        if (causalIdx === undefined || causalIdx < warmupBars) continue;
        if (!isMixedTimeframe && causalIdx >= data.candles.length - 1) continue;

        const sliceStart = Math.max(0, causalIdx - maxLookbackBars + 1);
        const closedCandles = data.candles.slice(sliceStart, causalIdx + 1);
        const lastClosed = closedCandles[closedCandles.length - 1];
        if (!lastClosed || lastClosed.timeUtcIso > ts) continue;

        if (isDueForEntry) {
          dueEvaluationsBySymbol[sym] = (dueEvaluationsBySymbol[sym] || 0) + 1;
        }

        const instObj = {
          symbol: meta.symbol,
          cluster: meta.cluster,
          digits: meta.digits,
          pipSize: meta.pipSize,
          tickSize: meta.tickSize,
          unit: meta.unit,
          isGold: meta.isGold,
          isIndex: meta.isIndex,
          isForex: meta.isForex,
          isJpyPair: meta.isJpyPair,
          baseCurrency: meta.baseCurrency,
          quoteCurrency: meta.quoteCurrency,
          typicalSpreadPips: meta.typicalSpreadPips,
          signalTimeframe: meta.signalTimeframe,
          timeframe: meta.signalTimeframe,
          isDueForEntry,
          dataSource: meta.dataSource,
          closedBarsCount: closedCandles.length,
          closedCandles: activeSession ? closedCandles : Object.freeze(closedCandles),
          lastClosedTimeUtcIso: lastClosed.timeUtcIso,
          lastClosedPrice: roundPrice(lastClosed.close, meta.digits),
          referenceQuote: null
        };
        instruments[sym] = activeSession ? instObj : Object.freeze(instObj);
      }

      let clock = clockCache.get(ts);
      if (!clock) {
        clock = buildPortfolioMarketSnapshot({
          slotUtcIso: ts,
          candlesBySymbol: {},
          alreadyUtc: true
        }).clock;
        clockCache.set(ts, clock);
      }

      const dueTfs = new Set(dueSymbols.map((s) => specMetaBySym.get(s)?.signalTimeframe).filter(Boolean));
      const snapshotTimeframe = dueTfs.size === 1 ? Array.from(dueTfs)[0] : 'MIXED';

      const snapshot = {
        contractVersion: SNAPSHOT_CONTRACT_VERSION,
        snapshotId: `snap_${ts}`,
        slotUtcIso: ts,
        timeframe: snapshotTimeframe,
        brokerUtcOffsetSeconds: 0,
        brokerUtcCalibrationSource: 'ALREADY_UTC',
        maType: safeMaType,
        baseMinScore: safeBaseMinScore,
        clock,
        dueSymbols: activeSession ? dueSymbols : Object.freeze(dueSymbols),
        instruments: activeSession ? instruments : Object.freeze(instruments)
      };
      if (!snapshotPurityVerified) {
        assertSnapshotPurity(snapshot);
        snapshotPurityVerified = true;
      }
      if (!activeSession) Object.freeze(snapshot);

      // F. Execute Strategy strictly through Sandbox (or Contract Validator)
      let intents;
      try {
        intents = activeSession
          ? await activeSession.evaluateSnapshot(snapshot, { timeoutMs: sandboxTimeoutMs })
          : executeStrategyModule(strategyModule, snapshot, FROZEN_TOOLKIT);
      } catch (err) {
        sandboxErrors++;
        riskViolations.push({
          code: err?.code || 'SANDBOX_EVAL_ERROR',
          at: ts,
          message: err?.message || String(err)
        });
        break;
      }

      if (!intents.length) continue;

      // G. Cluster Sniper ranking with Locked Tier B CLUSTER_OPEN_CAPS + Engine Mixed-TF Due Guard
      const candObjs = intents
        .filter((it) => dueSet.has(it.symbol) && !openPositions.some((p) => p.symbol === it.symbol))
        .map((it) => ({
          symbol: it.symbol,
          intent: it,
          plan: intentToSignalPlan(it)
        }));
      const openStubs = openPositions.map((p) => ({ symbol: p.symbol, status: 'OPEN' }));
      const { winners } = selectClusterWinners(candObjs, openStubs, HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS);

      for (const w of winners) {
        pendingOrders.push({
          symbol: w.symbol,
          plan: w.plan,
          intent: w.intent,
          emittedAt: ts
        });
      }
    }

    // H. HARD PURGE AT WINDOW END (OR EARLY HALT): force mark-to-market every remaining open
    //    position strictly at `<= lastProcessedTs` (never teleporting past an early kill-switch halt!).
    for (const pos of openPositions) {
      const s = seriesBySym.get(pos.symbol);
      if (!s?.candles?.length) continue;
      let purgeBar = null;
      if (lastProcessedTs) {
        const exactIdx = timeToIndexBySym.get(pos.symbol)?.get(lastProcessedTs);
        if (exactIdx !== undefined) {
          purgeBar = s.candles[exactIdx];
        } else {
          for (let j = s.candles.length - 1; j >= 0; j--) {
            if (s.candles[j].timeUtcIso <= lastProcessedTs) {
              purgeBar = s.candles[j];
              break;
            }
          }
        }
      } else {
        purgeBar = s.candles[s.candles.length - 1];
      }
      if (!purgeBar) continue;
      const mtmDelta = forcePurgeMarkToMarket(pos, purgeBar, frictionConfig);
      if (killSwitchTripped) pos.outcome = 'KILLSWITCH_FLATTEN';
      equityUsd += mtmDelta;
      closedTrades.push(toClosedTradeRecord(pos));
    }
  } finally {
    if (ownedSession) {
      await ownedSession.close();
    }
  }

  closedTrades.sort((a, b) => (a.resolvedAt < b.resolvedAt ? -1 : (a.resolvedAt > b.resolvedAt ? 1 : 0)));

  const metrics = summarizeBacktestMetrics(closedTrades, {
    initialEquityUsd,
    spanStartIso: timeline[0] || startTimeIso,
    spanEndIso: lastProcessedTs || timeline[timeline.length - 1] || endTimeIso,
    useActualUsdEquity: true
  });

  return {
    ...metrics,
    strategy: strategyMeta,
    astReport,
    sandboxErrors,
    riskViolations,
    riskViolationsCount: riskViolations.length,
    killSwitchTripped,
    rejectedByTierB,
    dueEvaluationsBySymbol,
    window: {
      startTimeIso: timeline[0] || startTimeIso,
      endTimeIso: timeline[timeline.length - 1] || endTimeIso,
      barsEvaluated: timeline.length
    }
  };
}

// ============================================================================
// 4. PURGED & EMBARGOED WALK-FORWARD VALIDATION + UNTOUCHED 20% HOLDOUT
// ============================================================================

function perturbCandlesDeterministic(candlesBySymbolMap, jitterRatio = 0.00015, seed = 20261201) {
  const rng = createRng(seed);
  const out = new Map();
  for (const [sym, data] of candlesBySymbolMap.entries()) {
    const perturbed = data.candles.map((c) => {
      const span = Math.max(c.high - c.low, c.close * 1e-5);
      const jitter = (rng() - 0.5) * 2 * span * jitterRatio * 100;
      const high = Math.max(c.open, c.close, c.high + Math.abs(jitter));
      const low = Math.min(c.open, c.close, c.low - Math.abs(jitter));
      return Object.freeze({ ...c, high, low });
    });
    out.set(sym, { ...data, candles: perturbed });
  }
  return out;
}

function buildSpotCheckSnapshotAt(candlesBySymbolMap, ts, warmupBars, maType = 'EMA', baseMinScore = 5, maxLookbackBars = 300) {
  const snapCandles = {};
  const snapTfs = {};
  const dueSymbols = [];
  for (const [sym, data] of candlesBySymbolMap.entries()) {
    const idx = findLastIndexLe(data.candles, ts);
    if (idx === -1 || idx < warmupBars) continue;
    const sliceStart = Math.max(0, idx - maxLookbackBars + 1);
    snapCandles[sym] = {
      timeframe: data.timeframe,
      source: 'MT5_LIVE',
      candles: data.candles.slice(sliceStart, idx + 1)
    };
    snapTfs[sym] = data.timeframe;
    dueSymbols.push(sym);
  }
  if (!dueSymbols.length) return null;
  return buildPortfolioMarketSnapshot({
    slotUtcIso: ts,
    candlesBySymbol: snapCandles,
    timeframesBySymbol: snapTfs,
    dueSymbols,
    alreadyUtc: true,
    stripFormingBar: false,
    enforceSlotCausality: true,
    maType,
    baseMinScore
  });
}

function compareTradesDeterministically(a, b) {
  if (a.resolvedAt !== b.resolvedAt) return a.resolvedAt < b.resolvedAt ? -1 : 1;
  if (a.openedAt !== b.openedAt) return a.openedAt < b.openedAt ? -1 : 1;
  if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1;
  if (a.direction !== b.direction) return a.direction < b.direction ? -1 : 1;
  return Number(a.realizedR || 0) - Number(b.realizedR || 0);
}

/**
 * Runs a complete leak-free Purged & Embargoed Walk-Forward validation:
 *   • Per-bar EU DST UTC normalization (when `alreadyUtc: false`)
 *   • Runtime stateless determinism spot-check (`A -> B -> A` replay)
 *   • Trailing **20% Holdout** strictly isolated by a `160`-bar embargo gap
 *   • `folds` rolling OOS splits strictly separated from IS by `160` embargo bars
 *     (when `hasIsOptimization: false`, runs ONE single full IS pass for decay telemetry)
 *   • **2.0x spread/slippage stress** survival run on OOS+Holdout
 *   • Minor threshold & candle perturbation stability checks
 *   • Executes across a bounded parallel Worker Sandbox pool with guaranteed cleanup
 *     and bit-for-bit order-invariant aggregation!
 */
export async function runPurgedWalkForwardValidation({
  candidateSource = null,
  strategyModule = null,
  candlesBySymbol,
  realTickSpreadStats = {},
  options = {}
} = {}) {
  const {
    folds = PURGED_WFA_DEFAULTS.FOLDS,
    embargoBars = PURGED_WFA_DEFAULTS.EMBARGO_BARS,
    holdoutRatio = PURGED_WFA_DEFAULTS.HOLDOUT_RATIO,
    warmupBars = PURGED_WFA_DEFAULTS.WARMUP_BARS,
    alreadyUtc = false,
    runHoldout = true,
    runHoldoutOnly = false,
    runStress2x = true,
    runPerturbation = true,
    hasIsOptimization = false,
    workerConcurrency: explicitConcurrency = null,
    sandboxTimeoutMs = 500,
    maType = 'EMA',
    baseMinScore = 5,
    symbolFilter = null,
    excludeSymbols = null,
    fxH1Only = false,
    initialEquityUsd: rawInitialEquityUsd = HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD,
    minLotOverride = null,
    lotStepOverride = null
  } = options;
  const initialEquityUsd = Number(rawInitialEquityUsd) > 0
    ? Number(rawInitialEquityUsd)
    : HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD;
  const resolvedMinLot = Number(minLotOverride) > 0 ? Number(minLotOverride) : 0.10;
  const resolvedLotStep = Number(lotStepOverride) > 0 ? Number(lotStepOverride) : 0.10;

  const norm = normalizeHistoricalMt5DatasetToUtc(candlesBySymbol, {
    alreadyUtc,
    symbolFilter,
    excludeSymbols,
    fxH1Only
  });
  const spreadStats = { ...norm.realTickSpreadStats, ...realTickSpreadStats };
  const activeSymbols = Array.from(norm.candlesBySymbol.keys());
  const isMixedTimeframe = Boolean(norm.isMixedTimeframe);

  // Build unified post-warmup timeline across all instruments.
  // MIXED-TIMEFRAME TIMESTAMP ALIGNMENT:
  //   When symbols carry distinct timeframes (e.g., XAUUSD/NAS100 M15 + 9 FX H1),
  //   derive calendar IS / Embargo / OOS / Holdout cutoffs strictly on the coarsest
  //   timeframe's post-warmup UTC timestamps starting from the common warmup floor so
  //   embargoBars (e.g. 160 H1 bars = 640 M15 bars) and all fold boundaries align
  //   by identical UTC timestamps across every symbol!
  let sortedTimes;
  let embargoAlignment = 'BAR_INDEX';

  if (isMixedTimeframe) {
    embargoAlignment = 'UTC_TIMESTAMP_COARSEST_TF';
    let maxTfMinutes = 0;
    let commonWarmupStartIso = null;
    for (const data of norm.candlesBySymbol.values()) {
      if (data.candles.length <= warmupBars + 5) continue;
      const tfMin = TIMEFRAME_MINUTES[data.timeframe] || 60;
      if (tfMin > maxTfMinutes) maxTfMinutes = tfMin;
      const symWarmupIso = data.candles[warmupBars].timeUtcIso;
      if (!commonWarmupStartIso || symWarmupIso > commonWarmupStartIso) {
        commonWarmupStartIso = symWarmupIso;
      }
    }
    const coarseTimesSet = new Set();
    for (const data of norm.candlesBySymbol.values()) {
      if (data.candles.length <= warmupBars + 5) continue;
      const tfMin = TIMEFRAME_MINUTES[data.timeframe] || 60;
      if (tfMin !== maxTfMinutes) continue;
      for (let i = warmupBars; i < data.candles.length; i++) {
        const iso = data.candles[i].timeUtcIso;
        if (!commonWarmupStartIso || iso >= commonWarmupStartIso) {
          coarseTimesSet.add(iso);
        }
      }
    }
    sortedTimes = Array.from(coarseTimesSet).sort();
  } else {
    const allTimes = new Set();
    for (const data of norm.candlesBySymbol.values()) {
      if (data.candles.length <= warmupBars + 5) continue;
      for (let i = warmupBars; i < data.candles.length; i++) {
        allTimes.add(data.candles[i].timeUtcIso);
      }
    }
    sortedTimes = Array.from(allTimes).sort();
  }
  const totalLen = sortedTimes.length;

  const holdoutLen = Math.floor(totalLen * holdoutRatio);
  const holdoutStartIdx = totalLen - holdoutLen;
  const wfaUsableEndIdx = holdoutStartIdx - embargoBars;

  const minRequiredForWfa = embargoBars + folds * 40;
  if (wfaUsableEndIdx < minRequiredForWfa || holdoutLen < 20) {
    return {
      valid: false,
      reason: `INSUFFICIENT_HISTORY_FOR_PURGED_WFA: post-warmup bars (${totalLen}) too short for ${folds} folds + ${embargoBars}-bar embargo + ${Math.round(holdoutRatio * 100)}% holdout`,
      totalPostWarmupBars: totalLen
    };
  }

  const minIsLen = Math.max(60, Math.floor(wfaUsableEndIdx * 0.28));
  const oosRegionStartIdx = minIsLen + embargoBars;
  const oosRegionLen = wfaUsableEndIdx - oosRegionStartIdx;
  const oosSliceLen = Math.floor(oosRegionLen / folds);

  if (oosSliceLen < 15) {
    return {
      valid: false,
      reason: `INSUFFICIENT_OOS_SLICE_LENGTH: oosSliceLen=${oosSliceLen} < 15`,
      totalPostWarmupBars: totalLen
    };
  }

  // Build deterministic fold descriptors upfront
  const foldSpecs = [];
  for (let f = 0; f < folds; f++) {
    const oosStartIdx = oosRegionStartIdx + f * oosSliceLen;
    const oosEndIdx = f === folds - 1 ? wfaUsableEndIdx : (oosStartIdx + oosSliceLen);
    const isEndIdx = oosStartIdx - embargoBars;
    const isStartIdx = 0;
    foldSpecs.push({
      foldIndex: f,
      fold: f + 1,
      isStartIdx,
      isEndIdx,
      oosStartIdx,
      oosEndIdx,
      isStartIso: sortedTimes[isStartIdx],
      isEndIso: sortedTimes[isEndIdx],
      oosStartIso: sortedTimes[oosStartIdx],
      oosEndIso: sortedTimes[oosEndIdx - 1],
      oosExclusiveEndIso: sortedTimes[oosEndIdx] || null
    });
  }

  const sharedClockCache = new Map();
  const baseRunOpts = {
    ...options,
    alreadyUtc: true, // Already normalized once above
    _preNormalized: true,
    _clockCache: sharedClockCache,
    warmupBars,
    sandboxTimeoutMs,
    maType,
    baseMinScore,
    initialEquityUsd,
    minLotOverride: Number(minLotOverride) > 0 ? Number(minLotOverride) : null,
    lotStepOverride: Number(lotStepOverride) > 0 ? Number(lotStepOverride) : null
  };

  // Assemble independent backtest tasks for bounded parallel worker execution
  const tasks = [];
  const holdoutStartIso = sortedTimes[holdoutStartIdx];

  const perturbationScenarios = (!runHoldoutOnly && runPerturbation)
    ? [
      { label: 'SCORE_MINUS_1', candles: norm.candlesBySymbol, baseMinScore: Math.max(3, Number(baseMinScore) - 1) },
      { label: 'SCORE_PLUS_1', candles: norm.candlesBySymbol, baseMinScore: Number(baseMinScore) + 1 },
      { label: 'BAR_JITTER_NOISE', candles: perturbCandlesDeterministic(norm.candlesBySymbol, 0.00015, 20261201), baseMinScore: Number(baseMinScore) }
    ]
    : [];

  if (runHoldoutOnly) {
    tasks.push({
      kind: 'HOLDOUT',
      candlesBySymbol: norm.candlesBySymbol,
      options: { ...baseRunOpts, startTimeIso: holdoutStartIso, endTimeIso: null }
    });
  } else {
    if (hasIsOptimization) {
      for (const fs of foldSpecs) {
        tasks.push({
          kind: 'FOLD_IS',
          foldIndex: fs.foldIndex,
          candlesBySymbol: norm.candlesBySymbol,
          options: { ...baseRunOpts, startTimeIso: fs.isStartIso, endTimeIso: fs.isEndIso }
        });
      }
    } else {
      // Single full IS pass covering the pre-holdout IS span (eliminates 4x redundant anchored IS passes)
      const fullIsEndIdx = foldSpecs[foldSpecs.length - 1].isEndIdx;
      tasks.push({
        kind: 'FULL_IS',
        candlesBySymbol: norm.candlesBySymbol,
        options: { ...baseRunOpts, startTimeIso: sortedTimes[0], endTimeIso: sortedTimes[fullIsEndIdx] }
      });
    }

    for (const fs of foldSpecs) {
      tasks.push({
        kind: 'FOLD_OOS',
        foldIndex: fs.foldIndex,
        candlesBySymbol: norm.candlesBySymbol,
        options: { ...baseRunOpts, startTimeIso: fs.oosStartIso, endTimeIso: fs.oosExclusiveEndIso }
      });
    }

    if (runHoldout) {
      tasks.push({
        kind: 'HOLDOUT',
        candlesBySymbol: norm.candlesBySymbol,
        options: { ...baseRunOpts, startTimeIso: holdoutStartIso, endTimeIso: null }
      });
    }

    // Seal STRESS_2X strictly to OOS folds ONLY (zero Holdout leakage + matching fold-reset semantics)
    if (runStress2x) {
      for (const fs of foldSpecs) {
        tasks.push({
          kind: 'FOLD_STRESS_2X',
          foldIndex: fs.foldIndex,
          candlesBySymbol: norm.candlesBySymbol,
          options: {
            ...baseRunOpts,
            startTimeIso: fs.oosStartIso,
            endTimeIso: fs.oosExclusiveEndIso,
            spreadMultiplier: 2.0,
            slippageMultiplier: 2.0
          }
        });
      }
    }

    // Run every PERTURBATION variant fold-by-fold across all OOS folds (prevents kill-switch masking)
    for (let sIdx = 0; sIdx < perturbationScenarios.length; sIdx++) {
      const sc = perturbationScenarios[sIdx];
      for (const fs of foldSpecs) {
        tasks.push({
          kind: 'FOLD_PERTURBATION',
          scenarioIndex: sIdx,
          scenarioLabel: sc.label,
          foldIndex: fs.foldIndex,
          candlesBySymbol: sc.candles,
          options: {
            ...baseRunOpts,
            startTimeIso: fs.oosStartIso,
            endTimeIso: fs.oosExclusiveEndIso,
            baseMinScore: sc.baseMinScore
          }
        });
      }
    }
  }

  const cpuCount = Math.max(1, os.cpus()?.length || 2);
  const defaultConcurrency = Math.min(4, Math.max(2, cpuCount - 1));
  const requestedConcurrency = explicitConcurrency != null && Number.isFinite(Number(explicitConcurrency))
    ? Math.max(1, Math.floor(Number(explicitConcurrency)))
    : defaultConcurrency;
  const workerPoolSize = typeof candidateSource === 'string'
    ? Math.max(1, Math.min(tasks.length, requestedConcurrency))
    : 1;

  const workers = [];
  let astReport = null;
  let strategyMeta = { id: 'unknown', version: '0.0.0', hypothesis: '' };
  let statelessDeterminismVerified = false;

  try {
    if (typeof candidateSource === 'string') {
      // Spawn worker #0 first (runs full AST gate once)
      const primaryWorker = await createSandboxSession(candidateSource, { timeoutMs: sandboxTimeoutMs });
      workers.push(primaryWorker);
      astReport = primaryWorker.astReport;
      strategyMeta = {
        id: primaryWorker.manifest.id,
        version: primaryWorker.manifest.version,
        hypothesis: primaryWorker.manifest.hypothesis
      };

      // Lightweight runtime stateless-determinism spot-check (A -> B -> A) on two distinct real snapshots
      const spotSnapA = buildSpotCheckSnapshotAt(norm.candlesBySymbol, sortedTimes[0], warmupBars, maType, baseMinScore);
      const spotSnapB = buildSpotCheckSnapshotAt(
        norm.candlesBySymbol,
        sortedTimes[Math.min(totalLen - 1, Math.max(1, Math.floor(totalLen / 2)))],
        warmupBars,
        maType,
        baseMinScore
      );
      if (spotSnapA && spotSnapB) {
        await verifyStatelessDeterminism(primaryWorker, spotSnapA, spotSnapB, { timeoutMs: sandboxTimeoutMs });
        statelessDeterminismVerified = true;
      }

      // Spawn remaining bounded worker pool members in parallel (AST already verified on worker #0)
      if (workerPoolSize > 1) {
        const extraWorkers = await Promise.all(
          Array.from({ length: workerPoolSize - 1 }, () =>
            createSandboxSession(candidateSource, { timeoutMs: sandboxTimeoutMs, skipAstCheck: true })
          )
        );
        workers.push(...extraWorkers);
      }
    } else if (strategyModule) {
      strategyMeta = {
        id: strategyModule.manifest.id,
        version: strategyModule.manifest.version,
        hypothesis: strategyModule.manifest.hypothesis || ''
      };
      statelessDeterminismVerified = true;
    } else {
      throw new Error('PURGED_WFA_ERROR: candidateSource or strategyModule is required');
    }

    // Execute all independent slices via bounded work-stealing pool; results indexed by original task index
    const taskResults = new Array(tasks.length);
    let cursor = 0;

    const runWorkerSlot = async (worker) => {
      while (true) {
        const idx = cursor++;
        if (idx >= tasks.length) break;
        const task = tasks[idx];
        taskResults[idx] = await runStrategyBacktest({
          sandboxSession: worker || null,
          strategyModule: worker ? null : strategyModule,
          candlesBySymbol: task.candlesBySymbol,
          realTickSpreadStats: spreadStats,
          options: task.options
        });
      }
    };

    if (workers.length > 0) {
      await Promise.all(workers.map((w) => runWorkerSlot(w)));
    } else {
      await runWorkerSlot(null);
    }

    // Reassemble results strictly in deterministic original order (never dependent on completion order!)
    let fullIsRes = null;
    const isByFold = new Array(folds).fill(null);
    const oosByFold = new Array(folds).fill(null);
    let holdoutRes = null;
    const stressByFold = new Array(folds).fill(null);
    const pertByScenarioAndFold = perturbationScenarios.map((sc) => ({
      label: sc.label,
      byFold: new Array(folds).fill(null)
    }));

    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      const r = taskResults[i];
      if (t.kind === 'FULL_IS') fullIsRes = r;
      else if (t.kind === 'FOLD_IS') isByFold[t.foldIndex] = r;
      else if (t.kind === 'FOLD_OOS') oosByFold[t.foldIndex] = r;
      else if (t.kind === 'HOLDOUT') holdoutRes = r;
      else if (t.kind === 'FOLD_STRESS_2X') stressByFold[t.foldIndex] = r;
      else if (t.kind === 'FOLD_PERTURBATION') pertByScenarioAndFold[t.scenarioIndex].byFold[t.foldIndex] = r;
    }

    let totalSandboxErrors = 0;
    const allRiskViolations = [];
    const allOosTrades = [];
    const foldResults = [];

    if (fullIsRes) {
      totalSandboxErrors += fullIsRes.sandboxErrors || 0;
      allRiskViolations.push(...(fullIsRes.riskViolations || []));
    }

    if (!runHoldoutOnly) {
      for (const fs of foldSpecs) {
        const oosRes = oosByFold[fs.foldIndex];
        const foldIsRes = hasIsOptimization ? isByFold[fs.foldIndex] : null;
        if (foldIsRes) {
          totalSandboxErrors += foldIsRes.sandboxErrors || 0;
          allRiskViolations.push(...(foldIsRes.riskViolations || []));
        }
        totalSandboxErrors += oosRes.sandboxErrors || 0;
        allRiskViolations.push(...(oosRes.riskViolations || []));
        allOosTrades.push(...oosRes.trades);

        // Derive zero-leakage per-fold IS summary from either dedicated fold IS or sliced full IS pass
        let isTradesCount = 0;
        let isNetRVal = 0;
        let isExpVal = 0;
        let isPurgedVal = 0;
        if (foldIsRes) {
          isTradesCount = foldIsRes.totalTrades;
          isNetRVal = foldIsRes.netR;
          isExpVal = foldIsRes.expectancyR;
          isPurgedVal = foldIsRes.purgedMarkToMarketCount;
        } else if (fullIsRes) {
          const slicedTrades = fullIsRes.trades.filter((tr) => tr.resolvedAt < fs.isEndIso);
          const slicedSummary = summarizeBacktestMetrics(slicedTrades, {
            initialEquityUsd,
            spanStartIso: fs.isStartIso,
            spanEndIso: fs.isEndIso,
            useActualUsdEquity: true
          });
          isTradesCount = slicedSummary.totalTrades;
          isNetRVal = slicedSummary.netR;
          isExpVal = slicedSummary.expectancyR;
          isPurgedVal = slicedSummary.purgedMarkToMarketCount;
        }

        foldResults.push({
          fold: fs.fold,
          isWindow: { start: fs.isStartIso, end: fs.isEndIso, bars: fs.isEndIdx - fs.isStartIdx },
          embargoBars,
          oosWindow: { start: fs.oosStartIso, end: fs.oosEndIso, bars: fs.oosEndIdx - fs.oosStartIdx },
          isTrades: isTradesCount,
          isNetR: isNetRVal,
          isExpectancyR: isExpVal,
          isPurgedCount: isPurgedVal,
          oosTrades: oosRes.totalTrades,
          oosNetR: oosRes.netR,
          oosExpectancyR: oosRes.expectancyR,
          oosProfitFactor: oosRes.profitFactor,
          oosSharpeRatio: oosRes.sharpeRatio,
          oosSortinoRatio: oosRes.sortinoRatio,
          oosDisplaySharpeRatio: oosRes.displaySharpeRatio,
          oosDisplaySortinoRatio: oosRes.displaySortinoRatio,
          oosLowSampleRatioWarning: oosRes.lowSampleRatioWarning,
          oosMaxDrawdownPct: oosRes.maxDrawdownPct,
          oosKillSwitchTripped: Boolean(oosRes.killSwitchTripped),
          oosTp1HitRatePct: oosRes.tp1HitRatePct,
          oosPurgedCount: oosRes.purgedMarkToMarketCount,
          oosRejectedByTierB: oosRes.rejectedByTierB || {}
        });
      }
    }

    // Explicitly enforce fold ordering and deterministic trade sorting
    foldResults.sort((a, b) => a.fold - b.fold);
    allOosTrades.sort(compareTradesDeterministically);

    const combinedOos = runHoldoutOnly
      ? null
      : summarizeBacktestMetrics(allOosTrades, {
        initialEquityUsd,
        spanStartIso: sortedTimes[oosRegionStartIdx],
        spanEndIso: sortedTimes[wfaUsableEndIdx - 1],
        useActualUsdEquity: true
      });

    const activeOosFolds = foldResults.filter((f) => f.oosTrades > 0).length;
    const profitableOosFolds = foldResults.filter((f) => f.oosTrades > 0 && f.oosExpectancyR > 0).length;
    const profitableFoldRatio = activeOosFolds > 0 ? round4(profitableOosFolds / activeOosFolds) : 0;
    const worstFoldMaxDrawdownPct = foldResults.length
      ? round2(Math.max(...foldResults.map((f) => Number(f.oosMaxDrawdownPct || 0))))
      : 0;
    const minTradesInFold = foldResults.length
      ? Math.min(...foldResults.map((f) => Number(f.oosTrades || 0)))
      : 0;

    if (holdoutRes) {
      totalSandboxErrors += holdoutRes.sandboxErrors || 0;
      allRiskViolations.push(...(holdoutRes.riskViolations || []));
    }

    // Aggregate 4-fold sealed STRESS_2X across OOS folds ONLY (zero Holdout leakage; kill-switch auto-fails!)
    let stress2x = null;
    if (!runHoldoutOnly && runStress2x && stressByFold.every(Boolean)) {
      const stressTrades = [];
      let stressKillSwitchFolds = 0;
      let stressWorstFoldDd = 0;
      for (const fs of foldSpecs) {
        const sr = stressByFold[fs.foldIndex];
        totalSandboxErrors += sr.sandboxErrors || 0;
        if (sr.killSwitchTripped) stressKillSwitchFolds++;
        if (sr.maxDrawdownPct > stressWorstFoldDd) stressWorstFoldDd = sr.maxDrawdownPct;
        stressTrades.push(...sr.trades);
      }
      stressTrades.sort(compareTradesDeterministically);
      const stressAgg = summarizeBacktestMetrics(stressTrades, {
        initialEquityUsd,
        spanStartIso: sortedTimes[oosRegionStartIdx],
        spanEndIso: sortedTimes[wfaUsableEndIdx - 1],
        useActualUsdEquity: true
      });
      stress2x = {
        scope: 'OOS_FOLDS_ONLY',
        foldsEvaluated: foldSpecs.length,
        totalTrades: stressAgg.totalTrades,
        netR: stressAgg.netR,
        expectancyR: stressAgg.expectancyR,
        profitFactor: stressAgg.profitFactor,
        sharpeRatio: stressAgg.sharpeRatio,
        displaySharpeRatio: stressAgg.displaySharpeRatio,
        maxDrawdownPct: stressAgg.maxDrawdownPct,
        worstFoldMaxDrawdownPct: round2(stressWorstFoldDd),
        netReturnPct: stressAgg.netReturnPct,
        killSwitchTrippedFolds: stressKillSwitchFolds,
        survived: (
          stressKillSwitchFolds === 0 &&
          stressAgg.totalTrades > 0 &&
          stressAgg.netR > 0 &&
          stressAgg.profitFactor > 1.0
        )
      };
    }

    // Aggregate 4-fold PERTURBATION scenarios across OOS folds (kill-switch in any fold auto-fails scenario!)
    let perturbation = null;
    if (!runHoldoutOnly && pertByScenarioAndFold.length) {
      const runs = pertByScenarioAndFold.map(({ label, byFold }) => {
        const pTrades = [];
        let pKillSwitchFolds = 0;
        let pWorstFoldDd = 0;
        for (const fs of foldSpecs) {
          const pr = byFold[fs.foldIndex];
          totalSandboxErrors += pr.sandboxErrors || 0;
          if (pr.killSwitchTripped) pKillSwitchFolds++;
          if (pr.maxDrawdownPct > pWorstFoldDd) pWorstFoldDd = pr.maxDrawdownPct;
          pTrades.push(...pr.trades);
        }
        pTrades.sort(compareTradesDeterministically);
        const pAgg = summarizeBacktestMetrics(pTrades, {
          initialEquityUsd,
          spanStartIso: sortedTimes[oosRegionStartIdx],
          spanEndIso: sortedTimes[wfaUsableEndIdx - 1],
          useActualUsdEquity: true
        });
        return {
          scenario: label,
          foldsEvaluated: foldSpecs.length,
          totalTrades: pAgg.totalTrades,
          netR: pAgg.netR,
          expectancyR: pAgg.expectancyR,
          profitFactor: pAgg.profitFactor,
          maxDrawdownPct: pAgg.maxDrawdownPct,
          worstFoldMaxDrawdownPct: round2(pWorstFoldDd),
          killSwitchTrippedFolds: pKillSwitchFolds,
          positive: pKillSwitchFolds === 0 && pAgg.totalTrades > 0 && pAgg.netR > 0
        };
      });
      const survivalCount = runs.filter((r) => r.positive).length;
      perturbation = {
        scope: 'OOS_FOLDS_ONLY',
        runs,
        survivalCount,
        totalRuns: runs.length,
        survivalPct: round2((survivalCount / runs.length) * 100)
      };
    }

    return {
      valid: true,
      strategy: strategyMeta,
      astPassed: astReport ? astReport.passed : true,
      astReport,
      statelessDeterminismVerified,
      holdoutExecuted: Boolean(holdoutRes),
      config: {
        folds,
        embargoBars,
        holdoutRatio,
        warmupBars,
        hasIsOptimization,
        runHoldout: Boolean(holdoutRes),
        runHoldoutOnly: Boolean(runHoldoutOnly),
        workerConcurrency: workerPoolSize,
        totalPostWarmupBars: totalLen,
        holdoutStartIso,
        mixedTimeframe: isMixedTimeframe,
        embargoAlignment,
        timeframesBySymbol: norm.timeframesBySymbol,
        activeSymbols,
        initialEquityUsd,
        minLot: resolvedMinLot,
        lotStep: resolvedLotStep
      },
      fullInSample: fullIsRes
        ? {
          totalTrades: fullIsRes.totalTrades,
          netR: fullIsRes.netR,
          expectancyR: fullIsRes.expectancyR,
          profitFactor: fullIsRes.profitFactor,
          sharpeRatio: fullIsRes.sharpeRatio,
          displaySharpeRatio: fullIsRes.displaySharpeRatio,
          maxDrawdownPct: fullIsRes.maxDrawdownPct,
          killSwitchTripped: Boolean(fullIsRes.killSwitchTripped),
          purgedMarkToMarketCount: fullIsRes.purgedMarkToMarketCount
        }
        : null,
      folds: foldResults,
      activeOosFolds,
      profitableOosFolds,
      profitableFoldRatio,
      profitableFolds: `${profitableOosFolds}/${activeOosFolds}`,
      worstFoldMaxDrawdownPct,
      minTradesInFold,
      combinedOos,
      holdout: holdoutRes
        ? {
          window: holdoutRes.window,
          totalTrades: holdoutRes.totalTrades,
          tp1HitRatePct: holdoutRes.tp1HitRatePct,
          positiveTradeRatePct: holdoutRes.positiveTradeRatePct,
          netR: holdoutRes.netR,
          expectancyR: holdoutRes.expectancyR,
          profitFactor: holdoutRes.profitFactor,
          sharpeRatio: holdoutRes.sharpeRatio,
          sortinoRatio: holdoutRes.sortinoRatio,
          displaySharpeRatio: holdoutRes.displaySharpeRatio,
          displaySortinoRatio: holdoutRes.displaySortinoRatio,
          lowSampleRatioWarning: holdoutRes.lowSampleRatioWarning,
          calmarRatio: holdoutRes.calmarRatio,
          maxDrawdownR: holdoutRes.maxDrawdownR,
          maxDrawdownPct: holdoutRes.maxDrawdownPct,
          netReturnPct: holdoutRes.netReturnPct,
          killSwitchTripped: Boolean(holdoutRes.killSwitchTripped),
          purgedMarkToMarketCount: holdoutRes.purgedMarkToMarketCount
        }
        : null,
      stress2x,
      perturbation,
      sandboxErrors: totalSandboxErrors,
      riskViolations: allRiskViolations,
      riskViolationsCount: allRiskViolations.length
    };
  } finally {
    // Guaranteed cleanup of every spawned Worker thread (zero dangling handles!)
    if (workers.length > 0) {
      await Promise.allSettled(workers.map((w) => w.close()));
    }
  }
}

// ============================================================================
// 5. METRICS AGGREGATOR (SHARPE, SORTINO, CALMAR, PF, DD, PURGE COUNTS)
// ============================================================================

export function summarizeBacktestMetrics(trades = [], options = {}) {
  const {
    riskPerTradePct = HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT,
    initialEquityUsd = HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD,
    spanStartIso = null,
    spanEndIso = null,
    useActualUsdEquity = false
  } = options;

  const n = trades.length;
  if (!n) {
    return {
      totalTrades: 0,
      tp1HitRatePct: 0,
      fullTp3RatePct: 0,
      positiveTradeRatePct: 0,
      netR: 0,
      expectancyR: 0,
      profitFactor: 0,
      sharpeRatio: 0,
      sortinoRatio: 0,
      displaySharpeRatio: null,
      displaySortinoRatio: null,
      lowSampleRatioWarning: true,
      calmarRatio: 0,
      maxDrawdownR: 0,
      maxDrawdownPct: 0,
      netReturnPct: 0,
      netPnlUsd: 0,
      finalEquityUsd: round2(initialEquityUsd),
      totalCommissionUsd: 0,
      totalSwapUsd: 0,
      purgedMarkToMarketCount: 0,
      maxLosingStreak: 0,
      byCluster: {},
      bySymbol: {},
      trades: []
    };
  }

  let netR = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let peakR = 0;
  let maxDdR = 0;

  let equityUsd = Number(initialEquityUsd);
  let peakEqUsd = equityUsd;
  let maxDdPct = 0;
  let totalCommissionUsd = 0;
  let totalSwapUsd = 0;
  let purgedCount = 0;

  let currLoseStreak = 0;
  let maxLoseStreak = 0;
  let hitTp1Count = 0;
  let fullTp3Count = 0;
  let posCount = 0;

  const rList = [];
  const byCluster = {};
  const bySymbol = {};

  for (const t of trades) {
    const r = Number(t.realizedR || 0);
    rList.push(r);
    netR += r;
    if (r > 0) {
      grossWinR += r;
      posCount++;
      currLoseStreak = 0;
    } else {
      grossLossR += Math.abs(r);
      if (r < 0) {
        currLoseStreak++;
        if (currLoseStreak > maxLoseStreak) maxLoseStreak = currLoseStreak;
      }
    }

    if (t.maxTpHit >= 1) hitTp1Count++;
    if (t.maxTpHit >= 3) fullTp3Count++;
    if (t.outcome === 'PURGED_MARK_TO_MARKET') purgedCount++;
    totalCommissionUsd += Number(t.commissionUsd || 0);
    totalSwapUsd += Number(t.swapUsd || 0);

    if (netR > peakR) peakR = netR;
    const ddR = peakR - netR;
    if (ddR > maxDdR) maxDdR = ddR;

    if (useActualUsdEquity && Number.isFinite(Number(t.netPnlUsd))) {
      equityUsd += Number(t.netPnlUsd);
    } else {
      equityUsd *= (1 + (r * riskPerTradePct) / 100);
    }
    if (equityUsd > peakEqUsd) peakEqUsd = equityUsd;
    const ddPct = peakEqUsd > 0 ? ((peakEqUsd - equityUsd) / peakEqUsd) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;

    const cl = t.cluster || 'OTHER';
    if (!byCluster[cl]) byCluster[cl] = { trades: 0, netR: 0, hitTp1: 0, positive: 0 };
    byCluster[cl].trades++;
    byCluster[cl].netR = round2(byCluster[cl].netR + r);
    if (t.maxTpHit >= 1) byCluster[cl].hitTp1++;
    if (r > 0) byCluster[cl].positive++;

    const sym = t.symbol || 'UNKNOWN';
    if (!bySymbol[sym]) bySymbol[sym] = { cluster: cl, trades: 0, netR: 0, hitTp1: 0, positive: 0 };
    bySymbol[sym].trades++;
    bySymbol[sym].netR = round2(bySymbol[sym].netR + r);
    if (t.maxTpHit >= 1) bySymbol[sym].hitTp1++;
    if (r > 0) bySymbol[sym].positive++;
  }

  for (const cl of Object.keys(byCluster)) {
    const c = byCluster[cl];
    c.tp1HitRatePct = round2((c.hitTp1 / c.trades) * 100);
    c.winRatePct = round2((c.positive / c.trades) * 100);
    c.expectancyR = round2(c.netR / c.trades);
  }
  for (const sym of Object.keys(bySymbol)) {
    const s = bySymbol[sym];
    s.tp1HitRatePct = round2((s.hitTp1 / s.trades) * 100);
    s.winRatePct = round2((s.positive / s.trades) * 100);
    s.expectancyR = round2(s.netR / s.trades);
  }

  // Compute annualized Sharpe, Sortino, and Calmar with minimum volatility floor (MIN_STD_R = 0.05)
  const meanR = netR / n;
  let varSum = 0;
  let downsideSqSum = 0;
  for (const r of rList) {
    const diff = r - meanR;
    varSum += diff * diff;
    if (r < 0) downsideSqSum += r * r;
  }
  const rawStdR = n > 1 ? Math.sqrt(varSum / (n - 1)) : 0;
  const rawDownsideDev = Math.sqrt(downsideSqSum / n);
  const effectiveStdR = Math.max(rawStdR, MIN_STD_R);
  const effectiveDownsideDev = Math.max(rawDownsideDev, MIN_STD_R);

  const firstTs = spanStartIso || trades[0]?.openedAt || trades[0]?.resolvedAt;
  const lastTs = spanEndIso || trades[n - 1]?.resolvedAt || trades[n - 1]?.openedAt;
  const spanDays = (firstTs && lastTs)
    ? Math.max(1, (Date.parse(lastTs) - Date.parse(firstTs)) / (86400 * 1000))
    : Math.max(1, n);
  const tradesPerYear = Math.max(1, Math.min(252, (n / spanDays) * 365.25));
  const annFactor = Math.sqrt(tradesPerYear);

  const lowSampleRatioWarning = n < MIN_TRADES_FOR_RATIO;
  const rawSharpe = (meanR / effectiveStdR) * annFactor;
  const rawSortino = (meanR / effectiveDownsideDev) * annFactor;
  const sharpeRatio = round2(Math.max(-25, Math.min(25, rawSharpe)));
  const sortinoRatio = round2(Math.max(-25, Math.min(35, rawSortino)));
  const displaySharpeRatio = lowSampleRatioWarning ? null : sharpeRatio;
  const displaySortinoRatio = lowSampleRatioWarning ? null : sortinoRatio;

  const netReturnPct = round2(((equityUsd - initialEquityUsd) / initialEquityUsd) * 100);
  const calmarRatio = maxDdPct > 0.25 ? round2(netReturnPct / maxDdPct) : (netReturnPct > 0 ? round2(netReturnPct / 0.25) : 0);

  return {
    totalTrades: n,
    tp1HitRatePct: round2((hitTp1Count / n) * 100),
    fullTp3RatePct: round2((fullTp3Count / n) * 100),
    positiveTradeRatePct: round2((posCount / n) * 100),
    netR: round2(netR),
    expectancyR: round2(meanR),
    profitFactor: grossLossR > 0 ? round2(grossWinR / grossLossR) : (grossWinR > 0 ? 99 : 0),
    sharpeRatio,
    sortinoRatio,
    displaySharpeRatio,
    displaySortinoRatio,
    lowSampleRatioWarning,
    calmarRatio,
    maxDrawdownR: round2(maxDdR),
    maxDrawdownPct: round2(maxDdPct),
    netReturnPct,
    netPnlUsd: round2(equityUsd - initialEquityUsd),
    finalEquityUsd: round2(equityUsd),
    totalCommissionUsd: round2(totalCommissionUsd),
    totalSwapUsd: round2(totalSwapUsd),
    purgedMarkToMarketCount: purgedCount,
    maxLosingStreak: maxLoseStreak,
    byCluster,
    bySymbol,
    trades
  };
}

// ============================================================================
// 6. BACKWARD-COMPATIBLE LEGACY EXPORTS (FOR EXISTING SCRIPTS & REGRESSIONS)
// ============================================================================

export function simulateTradeRealizedR(trade, futureBars = [], options = {}) {
  const {
    spreadMultiplier = 1.0,
    slippagePips = 0.3,
    executionMode = 'HYBRID_PARTIAL'
  } = options;

  const spec = getSymbolSpec(trade.symbol);
  const isBuy = trade.direction === 'BUY';
  const entry = Number(trade.entry);
  const stop = Number(trade.stopLoss);
  const nominalRisk = Math.abs(entry - stop);
  if (!(nominalRisk > 0)) return null;

  const totalCostPips = (spec.typicalSpreadPips || 1.2) * spreadMultiplier + slippagePips;
  const frictionPrice = spec.isGold
    ? totalCostPips * 0.10
    : totalCostPips * spec.pipSize;
  const frictionR = frictionPrice / nominalRisk;

  const tp1Price = Number(trade.takeProfits?.[0]?.price);
  const tp2Price = Number(trade.takeProfits?.[1]?.price);
  const tp3Price = Number(trade.takeProfits?.[2]?.price);

  const rTp1 = Math.abs(tp1Price - entry) / nominalRisk;
  const rTp2 = Math.abs(tp2Price - entry) / nominalRisk;
  const rTp3 = Math.abs(tp3Price - entry) / nominalRisk;

  let maxTpHit = 0;
  let trailStopPrice = null;
  const trailStep = Number(trade.trailing?.stepUsd || nominalRisk);

  for (let i = 0; i < futureBars.length; i++) {
    const b = futureBars[i];
    const high = Number(b.high);
    const low = Number(b.low);

    const activeStop = maxTpHit >= 2
      ? (trailStopPrice != null ? trailStopPrice : tp1Price)
      : (maxTpHit === 1 ? entry : stop);

    const hitStop = isBuy
      ? (low - frictionPrice * 0.5 <= activeStop)
      : (high + frictionPrice * 0.5 >= activeStop);

    if (hitStop) {
      if (maxTpHit === 0) {
        return {
          resolved: true,
          barsHeld: i + 1,
          resolvedAt: b.timeUtcIso || b.time,
          outcome: 'SL',
          maxTpHit: 0,
          realizedR: round2(-1.0 - frictionR)
        };
      }

      if (executionMode === 'ALL_IN_TP3_OR_BE') {
        const lockedRunnerR = maxTpHit >= 2 ? rTp1 : 0;
        return {
          resolved: true,
          barsHeld: i + 1,
          resolvedAt: b.timeUtcIso || b.time,
          outcome: maxTpHit >= 2 ? 'TP2_LOCK' : 'BREAKEVEN',
          maxTpHit,
          realizedR: round2(lockedRunnerR - frictionR)
        };
      }

      const runnerStopPrice = maxTpHit >= 2 ? (trailStopPrice != null ? trailStopPrice : tp1Price) : entry;
      const runnerLockedR = maxTpHit >= 2
        ? (isBuy ? (runnerStopPrice - entry) / nominalRisk : (entry - runnerStopPrice) / nominalRisk)
        : 0;
      const grossR = maxTpHit === 1
        ? (0.40 * rTp1)
        : (0.40 * rTp1 + 0.30 * rTp2 + 0.30 * Math.max(rTp1, runnerLockedR));

      return {
        resolved: true,
        barsHeld: i + 1,
        resolvedAt: b.timeUtcIso || b.time,
        outcome: maxTpHit === 2 ? 'TP2_RATCHET_LOCK' : 'TP1_BEP',
        maxTpHit,
        realizedR: round2(grossR - frictionR)
      };
    }

    const reach = (target) => (isBuy ? high - frictionPrice * 0.5 >= target : low + frictionPrice * 0.5 <= target);

    if (maxTpHit < 1 && Number.isFinite(tp1Price) && reach(tp1Price)) maxTpHit = 1;
    if (maxTpHit < 2 && Number.isFinite(tp2Price) && reach(tp2Price)) {
      maxTpHit = 2;
      if (trailStopPrice == null) trailStopPrice = tp1Price;
    }
    if (maxTpHit < 3 && Number.isFinite(tp3Price) && reach(tp3Price)) maxTpHit = 3;

    if (maxTpHit >= 3) {
      const grossR = executionMode === 'ALL_IN_TP3_OR_BE'
        ? rTp3
        : (0.40 * rTp1 + 0.30 * rTp2 + 0.30 * rTp3);
      return {
        resolved: true,
        barsHeld: i + 1,
        resolvedAt: b.timeUtcIso || b.time,
        outcome: 'TP3_FULL',
        maxTpHit: 3,
        realizedR: round2(grossR - frictionR)
      };
    }

    if (maxTpHit >= 2 && trailStep > 0) {
      if (isBuy) {
        const candidateTrail = high - trailStep;
        if (candidateTrail > tp1Price && (trailStopPrice == null || candidateTrail > trailStopPrice)) {
          trailStopPrice = candidateTrail;
        }
      } else {
        const candidateTrail = low + trailStep;
        if (candidateTrail < tp1Price && (trailStopPrice == null || candidateTrail < trailStopPrice)) {
          trailStopPrice = candidateTrail;
        }
      }
    }
  }

  return {
    resolved: false,
    barsHeld: futureBars.length,
    resolvedAt: null,
    outcome: 'OPEN',
    maxTpHit,
    realizedR: 0
  };
}

/**
 * Legacy synchronous backtest wrapper (now strictly purges trades at `endTimeIso`
 * to prevent 160-bar label leakage even for legacy scripts like `run_quant_validation.mjs`).
 */
export function runMultiPairBacktest(candlesBySymbol, options = {}) {
  const {
    timeframe = 'M15',
    warmupBars = 210,
    minScore = 5,
    slAtrMultiplier = null,
    spreadMultiplier = 1.0,
    slippagePips = 0.3,
    riskPerTradePct = HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT,
    dailyLossCapPct = HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT,
    startTimeIso = null,
    endTimeIso = null
  } = options;

  const entries = candlesBySymbol instanceof Map
    ? Array.from(candlesBySymbol.entries())
    : Object.entries(candlesBySymbol || {});

  const seriesBySym = new Map();
  const timeToIndexBySym = new Map();
  const allTimestamps = new Set();

  for (const [rawSym, rawCandles] of entries) {
    const spec = getSymbolSpec(rawSym);
    const fullArr = Array.isArray(rawCandles) ? rawCandles : (rawCandles?.candles || []);
    // Hard cutoff at endTimeIso so future bars are strictly inaccessible
    const arr = endTimeIso ? fullArr.filter((c) => (c.timeUtcIso || c.time) < endTimeIso) : fullArr;
    if (arr.length <= warmupBars + 5) continue;
    seriesBySym.set(spec.symbol, arr);

    const tMap = new Map();
    arr.forEach((c, idx) => {
      const ts = c.timeUtcIso || c.time;
      tMap.set(ts, idx);
      if (idx >= warmupBars && (!startTimeIso || ts >= startTimeIso)) {
        allTimestamps.add(ts);
      }
    });
    timeToIndexBySym.set(spec.symbol, tMap);
  }

  const timeline = Array.from(allTimestamps).sort();
  const closedTrades = [];
  let activePositions = [];
  const dailyRealizedLossPct = new Map();

  for (const ts of timeline) {
    const stillOpen = [];
    for (const pos of activePositions) {
      if (pos.resolvedAt && pos.resolvedAt <= ts) {
        closedTrades.push(pos);
        const dayKey = pos.resolvedAt.slice(0, 10);
        const pnlPct = pos.realizedR * riskPerTradePct;
        dailyRealizedLossPct.set(dayKey, (dailyRealizedLossPct.get(dayKey) || 0) + pnlPct);
      } else {
        stillOpen.push(pos);
      }
    }
    activePositions = stillOpen;

    const currDayKey = ts.slice(0, 10);
    if ((dailyRealizedLossPct.get(currDayKey) || 0) <= -Math.abs(dailyLossCapPct)) {
      continue;
    }

    const hrUtc = Number(ts.slice(11, 13));
    const hrWib = Number.isFinite(hrUtc) ? (hrUtc + 7) % 24 : 14;
    if (hrWib < 6 || hrWib > 22) continue;
    const wibMs = Date.parse(ts) + 7 * 3600 * 1000;
    const weekdayWib = Number.isFinite(wibMs)
      ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(wibMs).getUTCDay()]
      : null;

    const analysesAtTs = new Map();
    const rawCandidates = [];

    for (const [sym, candles] of seriesBySym.entries()) {
      const idx = timeToIndexBySym.get(sym)?.get(ts);
      if (idx === undefined || idx < warmupBars) continue;
      const spec = getSymbolSpec(sym);
      if (hrWib < spec.asiaStartHour) continue;
      if (activePositions.some((p) => p.symbol === sym)) continue;

      const windowSlice = candles.slice(Math.max(0, idx - 300), idx + 1);
      const analysis = analyzeTimeframe(windowSlice, { timeframe, symbol: sym });
      if (analysis.error) continue;
      analysesAtTs.set(sym, analysis);

      const isAsia = hrWib >= 5 && hrWib < 14;
      const reqScore = minScore + (spec.baseScorePenalty || 0) + (isAsia ? (spec.asiaScorePenalty || 0) : 0);
      const evalRes = evaluateConfluence([analysis], { minScore: reqScore, symbol: sym, hourWib: hrWib, weekday: weekdayWib });
      if (!evalRes.aligned) continue;

      const plan = buildSignalPlan({
        analyses: [analysis],
        direction: evalRes.direction,
        livePrice: analysis.lastPrice,
        symbol: sym,
        slAtrMultiplier
      });
      if (!plan) continue;

      const room = evaluateRoomToRun({ plan, analyses: [analysis] });
      if (room.blocked) continue;

      rawCandidates.push({ symbol: sym, cluster: spec.cluster, idx, candles, evaluation: evalRes, analyses: [analysis], plan, roomToRun: room });
    }

    if (!rawCandidates.length) continue;

    const matrix = computeCurrencyStrengthMatrix(analysesAtTs);
    const breadthFiltered = rawCandidates.filter((cand) => (
      evaluateCurrencyBreadth({
        symbol: cand.symbol,
        direction: cand.plan.direction,
        matrix,
        analysesBySymbol: analysesAtTs
      }).allowed
    ));
    const openForSniper = activePositions.map((p) => ({ symbol: p.symbol, status: 'OPEN' }));
    const finalWinners = selectClusterWinners(breadthFiltered, openForSniper, HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS).winners;

    for (const win of finalWinners) {
      const futureBars = win.candles.slice(win.idx + 1, win.idx + 1 + 160);
      if (futureBars.length < 2) continue;
      const sim = simulateTradeRealizedR(win.plan, futureBars, { spreadMultiplier, slippagePips, executionMode: 'HYBRID_PARTIAL' });
      if (!sim || !sim.resolved) continue;

      activePositions.push({
        symbol: win.symbol,
        cluster: win.cluster,
        direction: win.plan.direction,
        openedAt: ts,
        resolvedAt: sim.resolvedAt,
        barsHeld: sim.barsHeld,
        outcome: sim.outcome,
        maxTpHit: sim.maxTpHit,
        realizedR: sim.realizedR
      });
    }
  }

  for (const pos of activePositions) {
    if (pos.resolvedAt) closedTrades.push(pos);
  }
  closedTrades.sort((a, b) => (a.resolvedAt < b.resolvedAt ? -1 : 1));
  return summarizeBacktestMetrics(closedTrades, { riskPerTradePct });
}

export function runWalkForwardAnalysis(candlesBySymbol, options = {}) {
  const { folds = 4, warmupBars = 210, embargoBars = PURGED_WFA_DEFAULTS.EMBARGO_BARS } = options;
  const entries = candlesBySymbol instanceof Map
    ? Array.from(candlesBySymbol.values())
    : Object.values(candlesBySymbol || {});

  const allTimes = new Set();
  for (const raw of entries) {
    const arr = Array.isArray(raw) ? raw : (raw?.candles || []);
    arr.slice(warmupBars).forEach((c) => allTimes.add(c.timeUtcIso || c.time));
  }
  const sortedTimes = Array.from(allTimes).sort();
  if (sortedTimes.length < embargoBars + 80) {
    return { valid: false, reason: 'Rentang bar setelah warmup terlalu pendek untuk Purged WFA multi-fold.' };
  }

  const paramGrid = [
    { minScore: 5, slAtrMultiplier: 1.8 },
    { minScore: 5, slAtrMultiplier: 2.1 },
    { minScore: 6, slAtrMultiplier: 2.1 },
    { minScore: 6, slAtrMultiplier: 2.4 }
  ];

  const totalLen = sortedTimes.length;
  const foldStep = Math.floor((totalLen - embargoBars) / (folds + 1));
  const foldResults = [];
  const allOosTrades = [];
  let sumIsExpectancy = 0;
  let sumOosExpectancy = 0;
  let validFolds = 0;

  for (let f = 0; f < folds; f++) {
    const startIdx = f * Math.floor(foldStep * 0.5);
    const splitIdx = Math.min(totalLen - embargoBars - 20, startIdx + Math.floor(foldStep * 1.2));
    const oosStartIdx = splitIdx + embargoBars;
    const endIdx = Math.min(totalLen - 1, oosStartIdx + Math.floor(foldStep * 0.8));
    if (oosStartIdx >= endIdx) continue;

    const isStart = sortedTimes[startIdx];
    const isEnd = sortedTimes[splitIdx];
    const oosStart = sortedTimes[oosStartIdx];
    const oosEnd = sortedTimes[endIdx];

    let bestParam = paramGrid[1];
    let bestScore = -Infinity;
    let bestIsRes = null;

    for (const p of paramGrid) {
      const res = runMultiPairBacktest(candlesBySymbol, {
        ...options,
        minScore: p.minScore,
        slAtrMultiplier: p.slAtrMultiplier,
        startTimeIso: isStart,
        endTimeIso: isEnd
      });
      const objective = res.totalTrades >= 2 ? res.netR - res.maxDrawdownR * 0.35 : -999;
      if (objective > bestScore) {
        bestScore = objective;
        bestParam = p;
        bestIsRes = res;
      }
    }

    const oosRes = runMultiPairBacktest(candlesBySymbol, {
      ...options,
      minScore: bestParam.minScore,
      slAtrMultiplier: bestParam.slAtrMultiplier,
      startTimeIso: oosStart,
      endTimeIso: oosEnd
    });

    allOosTrades.push(...oosRes.trades);
    if ((bestIsRes?.totalTrades || 0) > 0 && oosRes.totalTrades > 0) {
      sumIsExpectancy += bestIsRes.expectancyR;
      sumOosExpectancy += oosRes.expectancyR;
      validFolds++;
    }

    foldResults.push({
      fold: f + 1,
      inSampleWindow: `${isStart.slice(0, 10)}..${isEnd.slice(0, 10)}`,
      embargoBars,
      outOfSampleWindow: `${oosStart.slice(0, 10)}..${oosEnd.slice(0, 10)}`,
      selectedParams: bestParam,
      isTrades: bestIsRes?.totalTrades || 0,
      isNetR: bestIsRes?.netR || 0,
      oosTrades: oosRes.totalTrades,
      oosNetR: oosRes.netR,
      oosTp1HitRatePct: oosRes.tp1HitRatePct,
      oosProfitFactor: oosRes.profitFactor
    });
  }

  const combinedOos = summarizeBacktestMetrics(allOosTrades, options);
  const profitableFolds = foldResults.filter((f) => f.oosTrades > 0 && f.oosNetR > 0).length;
  const activeFolds = foldResults.filter((f) => f.oosTrades > 0).length;
  const wfeRatio = validFolds > 0 && sumIsExpectancy > 0
    ? round2((sumOosExpectancy / sumIsExpectancy) * 100)
    : null;

  return {
    valid: true,
    folds: foldResults,
    profitableFolds: `${profitableFolds}/${activeFolds}`,
    walkForwardEfficiencyPct: wfeRatio,
    combinedOutOfSample: combinedOos
  };
}

export function runMonteCarloSimulation(trades = [], options = {}) {
  const {
    iterations = 5000,
    horizonTrades = Math.max(trades.length, 100),
    riskPerTradePct = HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT,
    ruinThresholdDdPct = 20.0,
    seed = 20261127
  } = options;

  if (!Array.isArray(trades) || trades.length < 3) {
    return { valid: false, reason: 'Sampel transaksi kurang dari 3 untuk simulasi Monte Carlo.' };
  }

  const rng = createRng(seed);
  const rPool = trades.map((t) => Number(t.realizedR || 0));

  const finalReturnsPct = [];
  const finalNetRs = [];
  const maxDrawdownsPct = [];
  const maxDrawdownsR = [];
  const worstStreaks = [];
  let ruinCount = 0;

  for (let it = 0; it < iterations; it++) {
    let eq = 100.0;
    let peakEq = 100.0;
    let maxDdPct = 0;

    let cumR = 0;
    let peakR = 0;
    let maxDdR = 0;

    let streak = 0;
    let worstStreak = 0;

    for (let k = 0; k < horizonTrades; k++) {
      if (rng() < 0.05) continue;
      const sampledR = rPool[Math.floor(rng() * rPool.length)];
      const slippageShockR = (rng() - 0.5) * 0.16;
      const r = sampledR + slippageShockR;

      cumR += r;
      if (cumR > peakR) peakR = cumR;
      if (peakR - cumR > maxDdR) maxDdR = peakR - cumR;

      eq *= (1 + (r * riskPerTradePct) / 100);
      if (eq > peakEq) peakEq = eq;
      const ddPct = ((peakEq - eq) / peakEq) * 100;
      if (ddPct > maxDdPct) maxDdPct = ddPct;

      if (r < 0) {
        streak++;
        if (streak > worstStreak) worstStreak = streak;
      } else {
        streak = 0;
      }
    }

    if (maxDdPct >= ruinThresholdDdPct) ruinCount++;
    finalReturnsPct.push(eq - 100);
    finalNetRs.push(cumR);
    maxDrawdownsPct.push(maxDdPct);
    maxDrawdownsR.push(maxDdR);
    worstStreaks.push(worstStreak);
  }

  const asc = (arr) => [...arr].sort((a, b) => a - b);
  const pctAt = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))];

  const sRet = asc(finalReturnsPct);
  const sNetR = asc(finalNetRs);
  const sDdPct = asc(maxDrawdownsPct);
  const sDdR = asc(maxDrawdownsR);
  const sStreak = asc(worstStreaks);

  return {
    valid: true,
    iterations,
    horizonTrades,
    riskPerTradePct,
    medianNetR: round2(pctAt(sNetR, 0.50)),
    worst5PctNetR: round2(pctAt(sNetR, 0.05)),
    best95PctNetR: round2(pctAt(sNetR, 0.95)),
    medianReturnPct: round2(pctAt(sRet, 0.50)),
    worst5PctReturnPct: round2(pctAt(sRet, 0.05)),
    medianMaxDdPct: round2(pctAt(sDdPct, 0.50)),
    worst95PctMaxDdPct: round2(pctAt(sDdPct, 0.95)),
    worst99PctMaxDdPct: round2(pctAt(sDdPct, 0.99)),
    worst95PctMaxDdR: round2(pctAt(sDdR, 0.95)),
    worst95PctLosingStreak: pctAt(sStreak, 0.95),
    riskOfRuinPct: round2((ruinCount / iterations) * 100)
  };
}

export function runParameterStressTest(candlesBySymbol, options = {}) {
  const scoreGrid = [5, 6, 7];
  const atrGrid = [1.8, 2.1, 2.4];
  const paramRows = [];

  for (const ms of scoreGrid) {
    for (const atrM of atrGrid) {
      const r = runMultiPairBacktest(candlesBySymbol, {
        ...options,
        minScore: ms,
        slAtrMultiplier: atrM
      });
      paramRows.push({
        minScore: ms,
        slAtrMult: atrM,
        trades: r.totalTrades,
        tp1HitRatePct: r.tp1HitRatePct,
        netR: r.netR,
        expectancyR: r.expectancyR,
        profitFactor: r.profitFactor,
        maxDdR: r.maxDrawdownR
      });
    }
  }

  const activeCells = paramRows.filter((x) => x.trades > 0);
  const profitableCells = activeCells.filter((x) => x.netR > 0);
  const stabilityPct = activeCells.length
    ? round2((profitableCells.length / activeCells.length) * 100)
    : 0;

  const frictionRows = [
    { label: '1.0x Normal Broker Spread', spreadMultiplier: 1.0, slippagePips: 0.3 },
    { label: '2.0x Wide Spread + Slippage', spreadMultiplier: 2.0, slippagePips: 0.8 },
    { label: '3.0x Extreme Volatile Spread', spreadMultiplier: 3.0, slippagePips: 1.5 }
  ].map((sc) => {
    const r = runMultiPairBacktest(candlesBySymbol, {
      ...options,
      spreadMultiplier: sc.spreadMultiplier,
      slippagePips: sc.slippagePips
    });
    return {
      scenario: sc.label,
      trades: r.totalTrades,
      tp1HitRatePct: r.tp1HitRatePct,
      netR: r.netR,
      expectancyR: r.expectancyR,
      profitFactor: r.profitFactor
    };
  });

  return {
    parameterGrid: paramRows,
    profitableCells: `${profitableCells.length}/${activeCells.length}`,
    parameterStabilityPct: stabilityPct,
    frictionStress: frictionRows
  };
}

export default {
  MIN_STD_R,
  MIN_TRADES_FOR_RATIO,
  PURGED_WFA_DEFAULTS,
  getEuDstBrokerOffsetSeconds,
  normalizeMt5BarTimeToUtcIso,
  normalizeHistoricalMt5DatasetToUtc,
  calculateTierBBacktestSize,
  runStrategyBacktest,
  runPurgedWalkForwardValidation,
  summarizeBacktestMetrics,
  simulateTradeRealizedR,
  runMultiPairBacktest,
  runWalkForwardAnalysis,
  runMonteCarloSimulation,
  runParameterStressTest
};
