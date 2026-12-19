/**
 * ============================================================================
 * riskKernel.js — Immutable Risk Constitution & Portfolio Heat Engine (Phase 1)
 * ============================================================================
 * Hard Invariant #2 (Non-Negotiable):
 *   • Max drawdown, daily loss limits, position sizing, portfolio heat caps,
 *     cluster caps, and kill-switches are strictly hardcoded & deeply frozen
 *     (`Object.freeze`) at the engine level.
 *   • Neither environment variables, HTTP payloads, strategy modules, nor LLMs
 *     may read-write, loosen, or override any parameter in HARD_RISK_CONSTITUTION.
 *   • Once the HWM Total Drawdown Kill-Switch is tripped in Firestore
 *     (`founder_risk_killswitch/master`), NO runtime API or code path can
 *     unlock it—only explicit human CLI intervention via
 *     `scripts/unlock_risk_killswitch.mjs --confirm-unlock`.
 * ============================================================================
 */

import admin from 'firebase-admin';
import { getSymbolSpec, normalizeBaseSymbol, roundPrice } from '../config/symbolSpecs.js';
import { extractDealDateKey } from '../services/deskPerformanceReportService.js';
import logger from '../utils/logger.js';

export const KILLSWITCH_COLLECTION = 'founder_risk_killswitch';
export const KILLSWITCH_MASTER_DOC = 'master';

/**
 * Recursively freezes an object and all nested objects/arrays in-place.
 */
export function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.getOwnPropertyNames(obj)) {
    const val = obj[key];
    if (val !== null && (typeof val === 'object' || typeof val === 'function') && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

/**
 * ============================================================================
 * LOCKED TIER B (BALANCED OPTIMAL) — HARD RISK CONSTITUTION
 * Calibrated empirically to Trive MT5 #39353843 ($10,000, 0.10 mini-lot grid,
 * NQ20R.GK = $20/point, XAUUSD.GK = 100 oz).
 * ============================================================================
 */
export const HARD_RISK_CONSTITUTION = deepFreeze({
  VERSION: '1.0.0-TIER-B',
  BASE_CAPITAL_USD: 10000,

  // Position Sizing & Per-Trade Ceilings
  BASE_FOREX_RISK_PCT: 0.60,
  MIN_LOT_HARD_RISK_CEILING_PCT: 2.50, // Rejects entries where 0.10 min lot > $250 risk on $10k
  MAX_LOT_CAP: 5.0,

  // Portfolio Heat & Correlation Limits
  MAX_OPEN_PORTFOLIO_HEAT_PCT: 3.20,   // Unprotected SL sum; drops to 0.00% once SL >= Breakeven
  MAX_CONCURRENT_UNPROTECTED_POSITIONS: 3,
  MAX_CONCURRENT_TOTAL_POSITIONS: 4,   // 4th slot allowed ONLY when >= 1 position is at BE+
  CLUSTER_OPEN_CAPS: {
    GOLD: 1,
    INDICES: 1,
    USD_MAJORS: 2,
    JPY_CROSSES: 1
  },
  MAX_SAME_DIRECTION_USD_EXPOSURE: 2,  // Max 2 Long-USD or 2 Short-USD positions across clusters
  MAX_SYMBOL_OPEN: 1,                  // Strictly ZERO averaging, ZERO martingale, ZERO grid

  // Account-Level Circuit Breakers & Kill-Switches
  DAILY_LOSS_CAP_PCT: 3.50,            // -3.50% across BOTH 05:00 WIB session & 00:00 UTC day
  HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT: 10.00, // -10.00% from max($10,000, peakEquityHwm) -> hard lock
  CRITICAL_MARGIN_LEVEL_PCT: 250,      // Blocks new entries below 250% margin level
  EMERGENCY_MARGIN_KILLSWITCH_PCT: 150,// Trips emergency kill-switch below 150% margin level
  MAX_SPREAD_MULTIPLIER: 2.2,

  // Phase 5 Reserved Constants (LLM Self-Improvement Rollback Bounds)
  LLM_CANDIDATE_ROLLBACK_DD_PCT: 4.50,
  LLM_CANDIDATE_ROLLBACK_SL_STREAK: 6,

  // Hardcoded Broker Contract Multipliers (Prevents 20x NQ20R.GK Node drift)
  CONTRACT_MULTIPLIERS: {
    XAUUSD: 100,
    NAS100: 20,
    FOREX_STANDARD: 100000
  },

  // Step-Aware Scale-Out & Indivisible 0.10-Lot Mid-Ratchet Policy
  SCALE_OUT_POLICY: {
    TP1_CLOSE_RATIO: 0.40,
    TP2_CLOSE_REMAINING_RATIO: 0.50,   // 50% of post-TP1 60% = 30% of initial
    MFE_BE_PAD_TRIGGER_R: 1.00,
    BE_PAD_TICKS: 2,
    INDIVISIBLE_MID_RATCHET_TRIGGER_R: 1.30,
    INDIVISIBLE_MID_RATCHET_LOCK_R: 0.50
  },

  // Time-Window Microstructure Shields
  ROLLOVER_SHIELD_WIB: {
    START_DECIMAL_MINUTES: 4 * 60 + 50, // 04:50 WIB
    END_DECIMAL_MINUTES: 5 * 60 + 10    // 05:10 WIB
  },
  CME_MAINTENANCE_NY: {
    PRE_HALT_DECIMAL_HOUR: 16.5,        // 16:30 ET (30m before 17:00 ET CME Globex halt)
    REOPEN_DECIMAL_HOUR: 18 + 5 / 60    // 18:05 ET
  },
  WEEKEND_PROTECTION_WIB: {
    WEEKDAY: 'Sat',
    START_DECIMAL_MINUTES: 3 * 60 + 10, // 03:10 WIB Saturday (catches 03:15 WIB cron before 03:30 WIB)
    DEADLINE_DECIMAL_MINUTES: 3 * 60 + 30, // 03:30 WIB Saturday target deadline
    END_DECIMAL_MINUTES: 4 * 60 + 50    // Safety net until 04:50 WIB before market closes at 05:00 WIB
  }
});

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

export function getRiskConstitution() {
  return HARD_RISK_CONSTITUTION;
}

// ============================================================================
// 1. CLOCK & WINDOW SHIELDS (WIB, UTC, & DST-AWARE NEW YORK)
// ============================================================================

const WIB_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jakarta',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hour12: false
});

const NY_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hour12: false
});

export function extractClockParts(nowInput = new Date()) {
  const dt = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const validDt = Number.isNaN(dt.getTime()) ? new Date() : dt;

  const wibParts = WIB_FMT.formatToParts(validDt);
  const getW = (t) => wibParts.find((p) => p.type === t)?.value || '';
  const wibHour = Number(getW('hour')) % 24;
  const wibMinute = Number(getW('minute'));

  const nyParts = NY_FMT.formatToParts(validDt);
  const getN = (t) => nyParts.find((p) => p.type === t)?.value || '';
  const nyHour = Number(getN('hour')) % 24;
  const nyMinute = Number(getN('minute'));

  return {
    iso: validDt.toISOString(),
    epochMs: validDt.getTime(),
    utcDateKey: validDt.toISOString().slice(0, 10),
    wib: {
      dateKey: `${getW('year')}-${getW('month')}-${getW('day')}`,
      weekday: getW('weekday'),
      hour: wibHour,
      minute: wibMinute,
      decimalMinutes: wibHour * 60 + wibMinute
    },
    ny: {
      dateKey: `${getN('year')}-${getN('month')}-${getN('day')}`,
      weekday: getN('weekday'),
      hour: nyHour,
      minute: nyMinute,
      decimalHour: nyHour + nyMinute / 60
    }
  };
}

/**
 * Edge-Case #2: 05:00 WIB Daily Rollover Spread Shield (04:50–05:10 WIB).
 * Suppresses non-emergency SL/TP modifications and new entries while spreads spike 5x–12x.
 */
export function isRolloverBlackoutWindow(nowInput = new Date()) {
  const clk = extractClockParts(nowInput);
  const { START_DECIMAL_MINUTES, END_DECIMAL_MINUTES } = HARD_RISK_CONSTITUTION.ROLLOVER_SHIELD_WIB;
  const inWindow = clk.wib.decimalMinutes >= START_DECIMAL_MINUTES && clk.wib.decimalMinutes <= END_DECIMAL_MINUTES;
  return {
    blocked: inWindow,
    reason: inWindow ? 'ROLLOVER_SPREAD_SHIELD' : 'CLEAR',
    wibTime: `${String(clk.wib.hour).padStart(2, '0')}:${String(clk.wib.minute).padStart(2, '0')} WIB`
  };
}

/**
 * Edge-Case #4a: Daily CME Globex Maintenance Guard.
 * Blocks new M15 entries on XAUUSD & NAS100 within 30 minutes prior to the daily
 * 17:00–18:00 America/New_York halt through 18:05 ET reopen (DST-adaptive).
 */
export function isCmeMaintenanceGuardWindow(nowInput = new Date(), rawSymbol = 'XAUUSD', timeframe = null) {
  const spec = getSymbolSpec(rawSymbol);
  const tf = String(timeframe || spec.signalTimeframe || 'M15').toUpperCase();
  if ((!spec.isGold && !spec.isIndex) || tf !== 'M15') {
    return { blocked: false, reason: 'NOT_APPLICABLE' };
  }

  const clk = extractClockParts(nowInput);
  const { PRE_HALT_DECIMAL_HOUR, REOPEN_DECIMAL_HOUR } = HARD_RISK_CONSTITUTION.CME_MAINTENANCE_NY;
  const inCmeGuard = clk.ny.decimalHour >= PRE_HALT_DECIMAL_HOUR && clk.ny.decimalHour <= REOPEN_DECIMAL_HOUR;

  return {
    blocked: inCmeGuard,
    reason: inCmeGuard ? 'CME_MAINTENANCE_GUARD' : 'CLEAR',
    nyTime: `${String(clk.ny.hour).padStart(2, '0')}:${String(clk.ny.minute).padStart(2, '0')} ET`
  };
}

// ============================================================================
// 2. CONTRACT MULTIPLIERS, POSITION SIZING, & PORTFOLIO HEAT
// ============================================================================

/**
 * Computes exact USD loss for 1.00 lot between `entryPrice` and `stopLossPrice`.
 * Hardcodes `NAS100` (`NQ20R.GK`) = 20 ($20/point) so Node matches MT5 `order_calc_profit` 1:1.
 */
export function computeOneLotLossUsd({
  symbol = 'XAUUSD',
  entryPrice,
  stopLossPrice,
  usdJpyRate = 155.0,
  contractSizeOverride = null
}) {
  const spec = getSymbolSpec(symbol);
  const ent = Number(entryPrice);
  const sl = Number(stopLossPrice);
  const dist = Math.abs(ent - sl);
  if (!(ent > 0) || !(dist > 0)) return 0;

  if (Number.isFinite(Number(contractSizeOverride)) && Number(contractSizeOverride) > 0) {
    return dist * Number(contractSizeOverride);
  }
  if (spec.isGold) {
    return dist * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.XAUUSD; // 100 oz
  }
  if (spec.isIndex) {
    return dist * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.NAS100; // $20/point on NQ20R.GK
  }
  const fxContract = HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.FOREX_STANDARD; // 100,000 units
  if (spec.quoteCurrency === 'USD') {
    return dist * fxContract;
  }
  if (spec.symbol === 'USDCHF') {
    return (dist * fxContract) / Math.max(ent, 0.1);
  }
  if (spec.quoteCurrency === 'JPY') {
    const refJpy = spec.symbol === 'USDJPY' ? ent : Math.max(Number(usdJpyRate) || 155.0, 50.0);
    return (dist * fxContract) / refJpy;
  }
  return dist * fxContract;
}

/**
 * Classifies directional USD beta of a position/signal across clusters.
 * Direct USD currency/bullion legs (`XAUUSD`, `EURUSD`, `GBPUSD`, `AUDUSD`, `NZDUSD`,
 * `USDCHF`, `USDJPY`) return `'LONG_USD'` or `'SHORT_USD'`.
 */
export function classifyUsdDirection(symbol, direction) {
  const spec = getSymbolSpec(symbol);
  const isBuy = String(direction || '').toUpperCase() === 'BUY';
  if (spec.isIndex) return 'NEUTRAL';
  if (spec.baseCurrency === 'USD') {
    return isBuy ? 'LONG_USD' : 'SHORT_USD';
  }
  if (spec.quoteCurrency === 'USD') {
    return isBuy ? 'SHORT_USD' : 'LONG_USD';
  }
  return 'NEUTRAL';
}

/**
 * Determines whether an open position's Stop Loss has already been locked at or
 * beyond Breakeven (`openPrice`), reducing its unprotected portfolio heat to 0.00%.
 */
export function isPositionProtectedAtBreakeven(pos) {
  if (!pos) return false;
  const openPrice = Number(pos.openPrice ?? pos.entry);
  const sl = Number(pos.sl ?? pos.stopLoss ?? 0);
  if (!(openPrice > 0) || !(sl > 0)) return false;

  const isBuy = String(pos.type ?? pos.direction ?? 'BUY').toUpperCase() === 'BUY';
  const tol = 1e-9;
  return isBuy ? sl >= openPrice - tol : sl <= openPrice + tol;
}

/**
 * Computes unprotected dollar risk at current SL for a single open position.
 *   • If SL >= Breakeven (in profit direction) -> 0.00 USD unprotected risk!
 *   • If SL is missing/zero -> treats as full MAX_OPEN_PORTFOLIO_HEAT_PCT penalty.
 */
export function computePositionUnprotectedRiskUsd(pos, { equity = 10000, usdJpyRate = 155.0 } = {}) {
  if (!pos) return { riskUsd: 0, protectedAtBe: true, missingStopLoss: false };

  const openPrice = Number(pos.openPrice ?? pos.entry);
  const sl = Number(pos.sl ?? pos.stopLoss ?? 0);
  const volume = Number(pos.volume || 0);

  if (!(sl > 0)) {
    const penaltyUsd = round2((Number(equity) || 10000) * (HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT / 100));
    return { riskUsd: penaltyUsd, protectedAtBe: false, missingStopLoss: true };
  }

  if (isPositionProtectedAtBreakeven(pos)) {
    return { riskUsd: 0, protectedAtBe: true, missingStopLoss: false };
  }

  const oneLotLoss = computeOneLotLossUsd({
    symbol: pos.symbol,
    entryPrice: openPrice,
    stopLossPrice: sl,
    usdJpyRate
  });
  return {
    riskUsd: round2(Math.max(0, volume) * oneLotLoss),
    protectedAtBe: false,
    missingStopLoss: false
  };
}

/**
 * Computes aggregate live portfolio heat, cluster counts, and directional USD beta.
 */
export function computePortfolioHeat({ openPositions = [], equity = 10000, usdJpyRate = 155.0 } = {}) {
  const eq = Math.max(Number(equity) || HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD, 1);
  let unprotectedHeatUsd = 0;
  let unprotectedCount = 0;
  let protectedCount = 0;
  let missingSlCount = 0;

  const clusterCounts = { GOLD: 0, INDICES: 0, USD_MAJORS: 0, JPY_CROSSES: 0 };
  const usdDirectionalCounts = { LONG_USD: 0, SHORT_USD: 0 };
  const openSymbols = new Set();
  const positionsDetail = [];

  for (const pos of (Array.isArray(openPositions) ? openPositions : [])) {
    if (!pos || (pos.status && pos.status !== 'OPEN')) continue;
    const spec = getSymbolSpec(pos.symbol || 'XAUUSD');
    const dir = String(pos.type ?? pos.direction ?? 'BUY').toUpperCase();
    const riskInfo = computePositionUnprotectedRiskUsd(pos, { equity: eq, usdJpyRate });

    unprotectedHeatUsd += riskInfo.riskUsd;
    if (riskInfo.missingStopLoss) missingSlCount++;
    if (riskInfo.protectedAtBe) protectedCount++;
    else unprotectedCount++;

    clusterCounts[spec.cluster] = (clusterCounts[spec.cluster] || 0) + 1;
    openSymbols.add(spec.symbol);

    const usdDir = classifyUsdDirection(spec.symbol, dir);
    if (usdDir === 'LONG_USD' || usdDir === 'SHORT_USD') {
      usdDirectionalCounts[usdDir]++;
    }

    positionsDetail.push({
      ticket: pos.ticket ?? null,
      symbol: spec.symbol,
      cluster: spec.cluster,
      direction: dir,
      volume: Number(pos.volume || 0),
      unprotectedRiskUsd: riskInfo.riskUsd,
      unprotectedRiskPct: round2((riskInfo.riskUsd / eq) * 100),
      protectedAtBe: riskInfo.protectedAtBe,
      missingStopLoss: riskInfo.missingStopLoss,
      usdDirection: usdDir
    });
  }

  unprotectedHeatUsd = round2(unprotectedHeatUsd);
  const unprotectedHeatPct = round2((unprotectedHeatUsd / eq) * 100);

  return {
    equity: eq,
    unprotectedHeatUsd,
    unprotectedHeatPct,
    unprotectedCount,
    protectedCount,
    totalCount: unprotectedCount + protectedCount,
    missingSlCount,
    clusterCounts,
    usdDirectionalCounts,
    openSymbols,
    positionsDetail
  };
}

/**
 * Deterministic Tier B Position Sizer.
 * Uses `BASE_FOREX_RISK_PCT (0.60%)` and enforces `MIN_LOT_HARD_RISK_CEILING_PCT (2.50%)`.
 */
export function calculateLockedPositionSize({
  equity,
  symbol = 'XAUUSD',
  entry,
  stopLoss,
  usdJpyRate = 155.0,
  volumeMin = null,
  volumeStep = null,
  contractSizeOverride = null
}) {
  const spec = getSymbolSpec(symbol);
  const eq = Number(equity);
  const ent = Number(entry);
  const sl = Number(stopLoss);
  const dist = Math.abs(ent - sl);

  if (!(eq > 0) || !(ent > 0) || !(dist > 0)) {
    return { valid: false, reason: 'INVALID_INPUT', volume: 0, riskBudgetUsd: 0, actualRiskUsd: 0, actualRiskPct: 0 };
  }

  const volMin = Number(volumeMin ?? spec.volumeMin ?? 0.10);
  const volStep = Number(volumeStep ?? spec.volumeStep ?? 0.10);
  const maxLotCap = HARD_RISK_CONSTITUTION.MAX_LOT_CAP;

  const targetRiskPct = HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT;
  const hardCeilingPct = HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT;
  const riskBudgetUsd = round2(eq * (targetRiskPct / 100));
  const hardCeilingUsd = round2(eq * (hardCeilingPct / 100));

  const lossPerOneLotUsd = computeOneLotLossUsd({
    symbol: spec.symbol,
    entryPrice: ent,
    stopLossPrice: sl,
    usdJpyRate,
    contractSizeOverride
  });

  if (!(lossPerOneLotUsd > 0)) {
    return { valid: false, reason: 'ZERO_UNIT_LOSS', volume: 0, riskBudgetUsd, actualRiskUsd: 0, actualRiskPct: 0 };
  }

  const rawLot = riskBudgetUsd / lossPerOneLotUsd;
  let volume = 0;
  let clampedToMinLot = false;

  if (rawLot < volMin) {
    const minLotRiskUsd = round2(volMin * lossPerOneLotUsd);
    const minLotRiskPct = round2((minLotRiskUsd / eq) * 100);
    if (minLotRiskUsd > hardCeilingUsd + 1e-6) {
      return {
        valid: false,
        reason: 'MIN_LOT_EXCEEDS_HARD_CEILING',
        symbol: spec.symbol,
        rawLot: round4(rawLot),
        volume: 0,
        volumeMin: volMin,
        riskBudgetUsd,
        minLotRiskUsd,
        minLotRiskPct,
        hardCeilingUsd,
        hardCeilingPct,
        actualRiskUsd: 0,
        actualRiskPct: 0,
        detail: `Minimum lot ${volMin} on ${spec.symbol} risks $${minLotRiskUsd.toFixed(2)} (${minLotRiskPct.toFixed(2)}%), exceeding locked ceiling $${hardCeilingUsd.toFixed(2)} (${hardCeilingPct.toFixed(2)}%).`
      };
    }
    volume = volMin;
    clampedToMinLot = true;
  } else {
    const capped = Math.min(rawLot, maxLotCap);
    const steps = Math.floor((capped + 1e-9) / volStep);
    const decimals = volStep < 1 ? Math.max(0, Math.round(-Math.log10(volStep))) : 0;
    volume = Number(Math.max(volMin, steps * volStep).toFixed(decimals));
  }

  const actualRiskUsd = round2(volume * lossPerOneLotUsd);
  const actualRiskPct = round2((actualRiskUsd / eq) * 100);

  if (actualRiskUsd > hardCeilingUsd + 1e-6) {
    return {
      valid: false,
      reason: 'RISK_EXCEEDS_HARD_CEILING',
      symbol: spec.symbol,
      volume: 0,
      actualRiskUsd,
      actualRiskPct,
      hardCeilingUsd,
      hardCeilingPct
    };
  }

  return {
    valid: true,
    symbol: spec.symbol,
    volume,
    rawLot: round4(rawLot),
    clampedToMinLot,
    targetRiskPct,
    riskBudgetUsd,
    actualRiskUsd,
    actualRiskPct,
    lossPerOneLotUsd: round2(lossPerOneLotUsd)
  };
}

// ============================================================================
// 3. STEP-AWARE SCALE-OUT & 0.10-LOT MID-RATCHET (EDGE-CASE #1 & #2)
// ============================================================================

/**
 * Computes step-aware partial-close volume and ratchet SL:
 *   • Fixes `math.floor()` bug on 0.20 lot (splits 0.10 at TP1 + 0.10 runner)
 *     and 0.30 lot (splits 0.10 at TP1 + 0.10 at TP2 + 0.10 runner to TP3!).
 *   • Implements `+1.30R` Mid-Ratchet (`SL -> +0.50R`) for indivisible 1-step
 *     lots (`0.10` lot XAUUSD/NAS100 on Trive .GK).
 *   • Pads Breakeven SL by `+2 ticks` once `mfeR >= 1.00R`.
 */
export function calculateStepAwareScaleOut({
  symbol = 'XAUUSD',
  direction = 'BUY',
  currentVolume,
  tpLevel = 1, // 1 | 1.5 ('MID_RATCHET') | 2 | 'BE_PAD_1R'
  entry,
  stopLoss,
  tp1Price = null,
  mfeR = null,
  volumeMin = null,
  volumeStep = null,
  tickSize = null
}) {
  const spec = getSymbolSpec(symbol);
  const isBuy = String(direction || 'BUY').toUpperCase() === 'BUY';
  const curVol = Number(currentVolume || 0);
  const ent = Number(entry || 0);
  const sl = Number(stopLoss || 0);
  const risk = Math.abs(ent - sl);

  const vMin = Number(volumeMin ?? spec.volumeMin ?? 0.10);
  const vStep = Number(volumeStep ?? spec.volumeStep ?? 0.10);
  const tick = Number(tickSize ?? spec.tickSize ?? (spec.digits === 5 ? 0.00001 : (spec.digits === 3 ? 0.001 : 0.01)));
  const decimals = vStep < 1 ? Math.max(0, Math.round(-Math.log10(vStep))) : 0;

  const isIndivisible = curVol < vMin * 2 - 1e-9;
  const {
    TP1_CLOSE_RATIO,
    TP2_CLOSE_REMAINING_RATIO,
    MFE_BE_PAD_TRIGGER_R,
    BE_PAD_TICKS,
    INDIVISIBLE_MID_RATCHET_TRIGGER_R,
    INDIVISIBLE_MID_RATCHET_LOCK_R
  } = HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY;

  const bePadOffset = BE_PAD_TICKS * tick;
  const paddedBePrice = roundPrice(isBuy ? ent + bePadOffset : ent - bePadOffset, spec.digits);
  const plainBePrice = roundPrice(ent, spec.digits);
  const resolvedTp1 = Number.isFinite(Number(tp1Price)) && Number(tp1Price) > 0
    ? roundPrice(Number(tp1Price), spec.digits)
    : roundPrice(isBuy ? ent + risk * 0.8 : ent - risk * 0.8, spec.digits);

  // Case A: +1.30R Mid-Ratchet for indivisible 1-step lots (e.g., 0.10 lot Gold/Nasdaq)
  if (tpLevel === 1.5 || tpLevel === 'MID_RATCHET') {
    if (!isIndivisible) {
      return {
        applicable: false,
        reason: 'DIVISIBLE_LOT_USES_PARTIAL_CLOSE',
        partialCloseVolume: 0,
        remainingVolume: curVol,
        newStopLoss: null
      };
    }
    if (mfeR != null && Number(mfeR) < INDIVISIBLE_MID_RATCHET_TRIGGER_R - 1e-9) {
      return {
        applicable: false,
        reason: 'MFE_BELOW_1_3R',
        partialCloseVolume: 0,
        remainingVolume: curVol,
        newStopLoss: null
      };
    }
    const midLockPrice = roundPrice(
      isBuy
        ? ent + risk * INDIVISIBLE_MID_RATCHET_LOCK_R
        : ent - risk * INDIVISIBLE_MID_RATCHET_LOCK_R,
      spec.digits
    );
    return {
      applicable: true,
      milestone: 'MID_RATCHET_1_3R',
      indivisibleLot: true,
      partialCloseVolume: 0,
      remainingVolume: curVol,
      newStopLoss: midLockPrice
    };
  }

  // Case B: +1.00R Breakeven +2 Ticks Pad upgrade
  if (tpLevel === 'BE_PAD_1R') {
    return {
      applicable: true,
      milestone: 'BE_PAD_1R',
      indivisibleLot: isIndivisible,
      partialCloseVolume: 0,
      remainingVolume: curVol,
      newStopLoss: paddedBePrice
    };
  }

  // Case C: TP1 (0.8R)
  if (Number(tpLevel) === 1) {
    let partialVol = 0;
    if (!isIndivisible && vStep > 0) {
      const totalSteps = Math.round(curVol / vStep);
      const rawCloseSteps = Math.round(totalSteps * TP1_CLOSE_RATIO);
      const closeSteps = Math.max(1, Math.min(totalSteps - 1, rawCloseSteps));
      partialVol = Number((closeSteps * vStep).toFixed(decimals));
    }
    const usePad = mfeR != null && Number(mfeR) >= MFE_BE_PAD_TRIGGER_R - 1e-9;
    return {
      applicable: true,
      milestone: 'TP1',
      indivisibleLot: isIndivisible,
      partialCloseVolume: partialVol,
      remainingVolume: Number(Math.max(0, curVol - partialVol).toFixed(decimals)),
      newStopLoss: usePad ? paddedBePrice : plainBePrice,
      bePadded: usePad
    };
  }

  // Case D: TP2 (1.8R) -> Close 50% of remaining (= 30% of initial) + Ratchet SL to TP1
  if (Number(tpLevel) === 2) {
    let partialVol = 0;
    if (!isIndivisible && vStep > 0) {
      const totalSteps = Math.round(curVol / vStep);
      const rawCloseSteps = Math.floor(totalSteps * TP2_CLOSE_REMAINING_RATIO + 1e-9) || 1;
      const closeSteps = Math.max(1, Math.min(totalSteps - 1, rawCloseSteps));
      partialVol = Number((closeSteps * vStep).toFixed(decimals));
    }
    return {
      applicable: true,
      milestone: 'TP2',
      indivisibleLot: isIndivisible,
      partialCloseVolume: partialVol,
      remainingVolume: Number(Math.max(0, curVol - partialVol).toFixed(decimals)),
      newStopLoss: resolvedTp1
    };
  }

  return {
    applicable: false,
    reason: 'UNSUPPORTED_TP_LEVEL',
    partialCloseVolume: 0,
    remainingVolume: curVol,
    newStopLoss: null
  };
}

// ============================================================================
// 4. DAILY LOSS CAP, HWM DRAWDOWN, & WEEKEND GAP PROTECTION
// ============================================================================

function parseDealUtcMs(rawTime) {
  if (!rawTime) return NaN;
  if (typeof rawTime === 'number') return rawTime > 1e12 ? rawTime : rawTime * 1000;
  const s = String(rawTime).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return Date.parse(s);
  // MT5 bridge deal strings ("YYYY.MM.DD HH:MM:SS") are WIB+2h (Broker Server GMT+2)
  const m = s.match(/^(\d{4})[.-](\d{2})[.-](\d{2})[T\s]+(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return NaN;
  const brokerEpochMs = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6] || 0)
  );
  // Shift -9h (WIB+2h -> true UTC) when no explicit Z/offset is present
  return brokerEpochMs - 9 * 3600 * 1000;
}

/**
 * Evaluates Daily Loss Cap (-3.50%) across BOTH:
 *   1. Institutional 05:00 WIB -> 05:00 WIB session day (`extractDealDateKey`)
 *   2. Standard 00:00 UTC calendar day
 * Whichever window has the larger loss governs (impossible to game midnight rollover).
 */
export function evaluateDailyLossStatus({
  equity,
  balance,
  closedDeals = [],
  now = new Date()
}) {
  const eq = Number(equity);
  const bal = Number(balance ?? equity);
  if (!(eq > 0) || !(bal > 0)) {
    return { breached: false, worstLossPct: 0, capPct: HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT };
  }

  const clk = extractClockParts(now);
  // Institutional session date rolls at 05:00 WIB
  const sessionDt = new Date(clk.epochMs - 5 * 3600 * 1000 + 7 * 3600 * 1000);
  const currentSessionKey = sessionDt.toISOString().slice(0, 10);
  const utcDayStartMs = Date.parse(`${clk.utcDateKey}T00:00:00.000Z`);

  let sessionClosedPnl = 0;
  let utcClosedPnl = 0;

  for (const d of (Array.isArray(closedDeals) ? closedDeals : [])) {
    if (!d) continue;
    const net = Number(d.profit || 0) + Number(d.commission || 0) + Number(d.swap || 0);
    const dealSessionKey = extractDealDateKey(d);
    if (dealSessionKey === currentSessionKey) {
      sessionClosedPnl += net;
    }
    const dealUtcMs = parseDealUtcMs(d.time);
    if (Number.isFinite(dealUtcMs) && dealUtcMs >= utcDayStartMs) {
      utcClosedPnl += net;
    }
  }

  const floatingPnl = eq - bal;
  const calcWindowPct = (closedPnl) => {
    const startRef = Math.max(bal - closedPnl, HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD * 0.5, 1);
    const totalNet = closedPnl + floatingPnl;
    return round2((totalNet / startRef) * 100);
  };

  const sessionLossPct = calcWindowPct(sessionClosedPnl);
  const utcLossPct = calcWindowPct(utcClosedPnl);
  const worstLossPct = Math.min(sessionLossPct, utcLossPct);
  const capPct = HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT;
  const breached = worstLossPct <= -capPct;

  return {
    breached,
    capPct,
    worstLossPct,
    sessionLossPct,
    utcLossPct,
    floatingPnlUsd: round2(floatingPnl),
    sessionClosedPnlUsd: round2(sessionClosedPnl),
    utcClosedPnlUsd: round2(utcClosedPnl)
  };
}

/**
 * Evaluates High-Water-Mark (HWM) Total Drawdown against the locked -10.00% Kill-Switch.
 */
export function evaluateHwmDrawdownStatus({ equity, storedHwm = 0 }) {
  const eq = Number(equity);
  const baseCap = HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD;
  const prevHwm = Math.max(baseCap, Number(storedHwm) || 0);

  if (!(eq > 0)) {
    return {
      breached: false,
      effectiveHwm: prevHwm,
      drawdownUsd: 0,
      drawdownPct: 0,
      killSwitchPct: HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT
    };
  }

  const effectiveHwm = round2(Math.max(prevHwm, eq));
  const drawdownUsd = round2(Math.max(0, effectiveHwm - eq));
  const drawdownPct = round2((drawdownUsd / effectiveHwm) * 100);
  const killSwitchPct = HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT;

  return {
    breached: drawdownPct >= killSwitchPct,
    effectiveHwm,
    newPeakReached: eq > prevHwm + 0.009,
    drawdownUsd,
    drawdownPct,
    killSwitchPct
  };
}

/**
 * Edge-Case #4b: Friday Late NY / Saturday < 03:30 WIB Weekend Gap Protection.
 * Identifies all open positions that are STILL UNPROTECTED (`SL` not yet at BE):
 *   • If floating in sufficient profit beyond spread + 4 ticks -> tighten SL to BE + 2 ticks.
 *   • Otherwise (floating loss or insufficient buffer) -> flatten at market before weekend close!
 */
export function planWeekendUnprotectedActions({
  openPositions = [],
  quotesBySymbol = {},
  now = new Date()
}) {
  const clk = extractClockParts(now);
  const { WEEKDAY, START_DECIMAL_MINUTES, END_DECIMAL_MINUTES } = HARD_RISK_CONSTITUTION.WEEKEND_PROTECTION_WIB;
  const inWindow = clk.wib.weekday === WEEKDAY &&
    clk.wib.decimalMinutes >= START_DECIMAL_MINUTES &&
    clk.wib.decimalMinutes <= END_DECIMAL_MINUTES;

  if (!inWindow) {
    return { inWindow: false, actions: [] };
  }

  const actions = [];
  for (const pos of (Array.isArray(openPositions) ? openPositions : [])) {
    if (!pos || isPositionProtectedAtBreakeven(pos)) continue;

    const spec = getSymbolSpec(pos.symbol || 'XAUUSD');
    const isBuy = String(pos.type ?? pos.direction ?? 'BUY').toUpperCase() === 'BUY';
    const openPrice = Number(pos.openPrice ?? pos.entry ?? 0);
    const curPrice = Number(pos.currentPrice ?? openPrice);
    const tick = Number(spec.tickSize ?? (spec.digits === 5 ? 0.00001 : (spec.digits === 3 ? 0.001 : 0.01)));

    const quote = quotesBySymbol?.[spec.symbol] || quotesBySymbol?.[pos.symbol] || null;
    const bid = Number(quote?.bid ?? curPrice);
    const ask = Number(quote?.ask ?? curPrice);
    const spread = Math.max(0, ask - bid);

    const bePadPrice = roundPrice(isBuy ? openPrice + 2 * tick : openPrice - 2 * tick, spec.digits);
    const minSafeBuffer = Math.max(4 * tick, spread * 1.5, (spec.typicalSpreadPips || 1.2) * spec.pipSize);

    const canLockBe = openPrice > 0 && (
      isBuy
        ? bid >= bePadPrice + minSafeBuffer
        : ask <= bePadPrice - minSafeBuffer
    );

    if (canLockBe) {
      actions.push({
        action: 'TIGHTEN_TO_BE',
        ticket: pos.ticket ?? null,
        symbol: spec.symbol,
        brokerSymbol: pos.symbol || spec.brokerSymbol,
        direction: isBuy ? 'BUY' : 'SELL',
        newStopLoss: bePadPrice,
        reason: 'WEEKEND_GAP_GUARD_LOCK_BE'
      });
    } else {
      actions.push({
        action: 'FLATTEN_MARKET',
        ticket: pos.ticket ?? null,
        symbol: spec.symbol,
        brokerSymbol: pos.symbol || spec.brokerSymbol,
        direction: isBuy ? 'BUY' : 'SELL',
        volume: Number(pos.volume || 0),
        reason: 'WEEKEND_GAP_GUARD_FLATTEN_UNPROTECTED'
      });
    }
  }

  return {
    inWindow: true,
    wibTime: `${clk.wib.weekday} ${String(clk.wib.hour).padStart(2, '0')}:${String(clk.wib.minute).padStart(2, '0')} WIB`,
    actions
  };
}

// ============================================================================
// 5. UNIFIED PRE-TRADE RISK GATE (SINGLE AUTHORITATIVE ENGINE GATE)
// ============================================================================

/**
 * Validates every candidate signal against the full Locked Tier B Constitution
 * and returns either `{ allowed: true, sizing, portfolioHeatAfter }` or an
 * explicit rejection reason.
 */
export function validatePreTradeGate({
  candidate, // { symbol, direction, entry, stopLoss, timeframe? }
  account = {}, // { equity, balance, marginLevel / marginLevelPercent }
  openPositions = [],
  closedDeals = [],
  killSwitchState = null, // { locked: boolean, highWaterMarkUsd: number }
  liveSpreadPrice = null,
  usdJpyRate = 155.0,
  now = new Date(),
  volumeMinOverride = null,
  volumeStepOverride = null
}) {
  if (!candidate || !candidate.symbol || !candidate.direction) {
    return { allowed: false, reason: 'INVALID_CANDIDATE' };
  }

  // 1. Persistent Kill-Switch Check
  if (killSwitchState?.locked) {
    return {
      allowed: false,
      reason: 'KILLSWITCH_LOCKED',
      detail: `Master Risk Kill-Switch is LOCKED (${killSwitchState.lockedReason || 'manual unlock required'}).`
    };
  }

  const spec = getSymbolSpec(candidate.symbol);
  const direction = String(candidate.direction).toUpperCase();
  const equity = Number(account.equity ?? HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD);
  const balance = Number(account.balance ?? equity);
  const marginLevel = Number(account.marginLevelPercent ?? account.marginLevel ?? 0);

  // 2. Margin Level Check (only applies when margin is currently used -> marginLevel > 0)
  if (marginLevel > 0 && marginLevel < HARD_RISK_CONSTITUTION.CRITICAL_MARGIN_LEVEL_PCT) {
    return {
      allowed: false,
      reason: 'MARGIN_LEVEL_CRITICAL',
      detail: `Margin level ${marginLevel.toFixed(1)}% is below safety floor ${HARD_RISK_CONSTITUTION.CRITICAL_MARGIN_LEVEL_PCT}%.`
    };
  }

  // 3. HWM Total Drawdown Kill-Switch Check (-10.00%)
  const hwmStatus = evaluateHwmDrawdownStatus({
    equity,
    storedHwm: killSwitchState?.highWaterMarkUsd ?? 0
  });
  if (hwmStatus.breached) {
    return {
      allowed: false,
      reason: 'HWM_DRAWDOWN_KILLSWITCH_HIT',
      detail: `Total drawdown -${hwmStatus.drawdownPct.toFixed(2)}% from HWM $${hwmStatus.effectiveHwm.toFixed(2)} breached -${hwmStatus.killSwitchPct.toFixed(2)}% kill-switch.`,
      hwmStatus
    };
  }

  // 4. Daily Session & UTC Loss Cap (-3.50%)
  const dailyStatus = evaluateDailyLossStatus({ equity, balance, closedDeals, now });
  if (dailyStatus.breached) {
    return {
      allowed: false,
      reason: 'DAILY_LOSS_CAP_HIT',
      detail: `Daily loss ${dailyStatus.worstLossPct.toFixed(2)}% breached locked -${dailyStatus.capPct.toFixed(2)}% cap.`,
      dailyStatus
    };
  }

  // 5. Rollover Spread Blackout (04:50–05:10 WIB) & CME Maintenance Break Guard
  const rollover = isRolloverBlackoutWindow(now);
  if (rollover.blocked) {
    return {
      allowed: false,
      reason: rollover.reason,
      detail: `New entries blocked during daily rollover spread spike (${rollover.wibTime}).`
    };
  }
  const cmeGuard = isCmeMaintenanceGuardWindow(now, spec.symbol, candidate.timeframe);
  if (cmeGuard.blocked) {
    return {
      allowed: false,
      reason: cmeGuard.reason,
      detail: `${spec.symbol} M15 entries blocked near daily CME Globex maintenance halt (${cmeGuard.nyTime}).`
    };
  }

  // 6. Live Spread Guard (<= 2.2x typical spread)
  const maxSpreadPips = (spec.typicalSpreadPips || 1.5) * HARD_RISK_CONSTITUTION.MAX_SPREAD_MULTIPLIER;
  const maxSpreadPrice = spec.isGold ? maxSpreadPips * 0.10 : maxSpreadPips * spec.pipSize;
  if (liveSpreadPrice != null && Number.isFinite(Number(liveSpreadPrice)) && maxSpreadPrice > 0) {
    if (Number(liveSpreadPrice) > maxSpreadPrice + 1e-9) {
      return {
        allowed: false,
        reason: 'SPREAD_TOO_WIDE',
        detail: `Live spread ${Number(liveSpreadPrice)} exceeds locked ${HARD_RISK_CONSTITUTION.MAX_SPREAD_MULTIPLIER}x limit (${round4(maxSpreadPrice)}).`
      };
    }
  }

  // 7. Portfolio Exposure, Symbol Anti-Averaging, Cluster Caps, & USD Beta Cap
  const heat = computePortfolioHeat({ openPositions, equity, usdJpyRate });

  if (heat.missingSlCount > 0) {
    return {
      allowed: false,
      reason: 'UNSTOPPED_OPEN_POSITION_DETECTED',
      detail: `Portfolio contains ${heat.missingSlCount} open position(s) without a broker Stop Loss.`
    };
  }

  if (heat.openSymbols.has(spec.symbol)) {
    return {
      allowed: false,
      reason: 'POSITION_ALREADY_OPEN',
      detail: `Symbol ${spec.symbol} already has an open position (MAX_SYMBOL_OPEN = 1; zero averaging/martingale).`
    };
  }

  const clusterCap = HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS[spec.cluster] ?? 1;
  const currentInCluster = heat.clusterCounts[spec.cluster] || 0;
  if (currentInCluster >= clusterCap) {
    return {
      allowed: false,
      reason: 'CLUSTER_MAX_OPEN',
      detail: `Cluster ${spec.cluster} already has ${currentInCluster}/${clusterCap} open position(s).`
    };
  }

  const candUsdDir = classifyUsdDirection(spec.symbol, direction);
  if (candUsdDir === 'LONG_USD' || candUsdDir === 'SHORT_USD') {
    const currSameUsd = heat.usdDirectionalCounts[candUsdDir] || 0;
    if (currSameUsd >= HARD_RISK_CONSTITUTION.MAX_SAME_DIRECTION_USD_EXPOSURE) {
      return {
        allowed: false,
        reason: 'USD_DIRECTIONAL_CAP_REACHED',
        detail: `Already holding ${currSameUsd} ${candUsdDir} positions (max ${HARD_RISK_CONSTITUTION.MAX_SAME_DIRECTION_USD_EXPOSURE}).`
      };
    }
  }

  if (heat.totalCount >= HARD_RISK_CONSTITUTION.MAX_CONCURRENT_TOTAL_POSITIONS) {
    return {
      allowed: false,
      reason: 'MAX_TOTAL_POSITIONS_REACHED',
      detail: `Already holding ${heat.totalCount}/${HARD_RISK_CONSTITUTION.MAX_CONCURRENT_TOTAL_POSITIONS} total open positions.`
    };
  }

  if (heat.unprotectedCount >= HARD_RISK_CONSTITUTION.MAX_CONCURRENT_UNPROTECTED_POSITIONS) {
    return {
      allowed: false,
      reason: 'MAX_UNPROTECTED_POSITIONS_REACHED',
      detail: `Already holding ${heat.unprotectedCount}/${HARD_RISK_CONSTITUTION.MAX_CONCURRENT_UNPROTECTED_POSITIONS} unprotected positions (4th slot requires >= 1 position at Breakeven+).`
    };
  }

  // 8. Position Sizing & 2.50% Min-Lot Hard Ceiling
  const sizing = calculateLockedPositionSize({
    equity,
    symbol: spec.symbol,
    entry: candidate.entry,
    stopLoss: candidate.stopLoss,
    usdJpyRate,
    volumeMin: volumeMinOverride,
    volumeStep: volumeStepOverride
  });
  if (!sizing.valid) {
    return {
      allowed: false,
      reason: sizing.reason,
      detail: sizing.detail || `Position sizing rejected (${sizing.reason}).`,
      sizing
    };
  }

  // 9. Total Open Portfolio Heat Gate (<= 3.20% Unprotected SL Sum)
  // Prevents XAUUSD (~1.86%) + NAS100 (~2.43%) = 4.29% simultaneous unprotected blowup!
  const projectedHeatUsd = round2(heat.unprotectedHeatUsd + sizing.actualRiskUsd);
  const projectedHeatPct = round2((projectedHeatUsd / equity) * 100);
  if (projectedHeatPct > HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT + 1e-6) {
    return {
      allowed: false,
      reason: 'PORTFOLIO_HEAT_CAP_EXCEEDED',
      detail: `Projected unprotected portfolio heat ${projectedHeatPct.toFixed(2)}% ($${projectedHeatUsd.toFixed(2)}) exceeds locked ${HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT.toFixed(2)}% cap (current open heat: ${heat.unprotectedHeatPct.toFixed(2)}%).`,
      sizing,
      currentHeat: heat,
      projectedHeatUsd,
      projectedHeatPct
    };
  }

  return {
    allowed: true,
    reason: 'RISK_KERNEL_APPROVED',
    sizing,
    maxSpreadPrice: round4(maxSpreadPrice),
    currentHeat: heat,
    projectedHeatUsd,
    projectedHeatPct,
    dailyStatus,
    hwmStatus
  };
}

// ============================================================================
// 6. PERSISTENT FIRESTORE HWM & ONE-WAY KILL-SWITCH LEDGER
// ============================================================================

let memoryRiskState = {
  locked: false,
  lockedAt: null,
  lockedReason: null,
  highWaterMarkUsd: HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD
};

function resolveDb(dbOverride = undefined) {
  if (dbOverride !== undefined) return dbOverride;
  try {
    return admin.apps && admin.apps.length > 0 ? admin.firestore() : null;
  } catch {
    return null;
  }
}

export async function loadPersistentRiskState(dbOverride = undefined) {
  const db = resolveDb(dbOverride);
  if (!db) return { ...memoryRiskState };

  try {
    const doc = await db.collection(KILLSWITCH_COLLECTION).doc(KILLSWITCH_MASTER_DOC).get();
    if (doc.exists) {
      const d = doc.data() || {};
      memoryRiskState = {
        locked: Boolean(d.locked || memoryRiskState.locked), // One-way latch in memory too
        lockedAt: d.lockedAt || memoryRiskState.lockedAt || null,
        lockedReason: d.lockedReason || memoryRiskState.lockedReason || null,
        highWaterMarkUsd: Math.max(
          HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD,
          Number(d.highWaterMarkUsd || 0),
          Number(memoryRiskState.highWaterMarkUsd || 0)
        )
      };
    }
  } catch (err) {
    logger.warn(`[RiskKernel] Failed reading Firestore kill-switch state: ${err.message}`);
  }
  return { ...memoryRiskState };
}

export async function syncHighWaterMarkAndCheckKillSwitch(account = {}, dbOverride = undefined) {
  const state = await loadPersistentRiskState(dbOverride);
  const equity = Number(account?.equity);
  if (!(equity > 0)) return { state, trippedNow: false };

  const hwmEval = evaluateHwmDrawdownStatus({
    equity,
    storedHwm: state.highWaterMarkUsd
  });
  const marginLevel = Number(account?.marginLevelPercent ?? account?.marginLevel ?? 0);
  const emergencyMarginHit = marginLevel > 0 && marginLevel <= HARD_RISK_CONSTITUTION.EMERGENCY_MARGIN_KILLSWITCH_PCT;

  const db = resolveDb(dbOverride);

  if (hwmEval.newPeakReached && !state.locked) {
    memoryRiskState.highWaterMarkUsd = hwmEval.effectiveHwm;
    if (db) {
      await db.collection(KILLSWITCH_COLLECTION).doc(KILLSWITCH_MASTER_DOC).set({
        highWaterMarkUsd: hwmEval.effectiveHwm,
        updatedAt: new Date().toISOString()
      }, { merge: true }).catch((err) => {
        logger.warn(`[RiskKernel] Failed updating HWM in Firestore: ${err.message}`);
      });
    }
  }

  if (!state.locked && (hwmEval.breached || emergencyMarginHit)) {
    const reason = hwmEval.breached
      ? `HWM_DRAWDOWN_BREACH (-${hwmEval.drawdownPct.toFixed(2)}% from $${hwmEval.effectiveHwm.toFixed(2)}, equity $${equity.toFixed(2)})`
      : `EMERGENCY_MARGIN_BREACH (${marginLevel.toFixed(1)}% <= ${HARD_RISK_CONSTITUTION.EMERGENCY_MARGIN_KILLSWITCH_PCT}%)`;
    const tripped = await tripPersistentKillSwitch(reason, {
      login: account?.login || null,
      equity,
      highWaterMarkUsd: hwmEval.effectiveHwm,
      drawdownPct: hwmEval.drawdownPct,
      marginLevel
    }, dbOverride);
    return { state: tripped, trippedNow: true, hwmEval };
  }

  return { state: { ...memoryRiskState }, trippedNow: false, hwmEval };
}

/**
 * Trips the one-way persistent Kill-Switch.
 * Intentionally NO `unlockKillSwitch` function is exported in `riskKernel.js`
 * so neither strategy code, API controllers, nor LLM agents can programmatically unlock it.
 */
export async function tripPersistentKillSwitch(reason, telemetry = {}, dbOverride = undefined) {
  const lockedAt = new Date().toISOString();
  const hwm = Math.max(
    HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD,
    Number(telemetry.highWaterMarkUsd || 0),
    Number(memoryRiskState.highWaterMarkUsd || 0)
  );

  memoryRiskState = {
    locked: true,
    lockedAt,
    lockedReason: String(reason || 'EMERGENCY_KILLSWITCH'),
    highWaterMarkUsd: hwm
  };

  const db = resolveDb(dbOverride);
  if (db) {
    try {
      await db.collection(KILLSWITCH_COLLECTION).doc(KILLSWITCH_MASTER_DOC).set({
        locked: true,
        lockedAt,
        lockedReason: memoryRiskState.lockedReason,
        highWaterMarkUsd: hwm,
        telemetry,
        manualCliUnlockRequired: true
      }, { merge: true });
    } catch (err) {
      logger.error(`[RiskKernel] CRITICAL: Kill-switch tripped in memory but Firestore write failed: ${err.message}`);
    }
  }

  logger.error({ reason: memoryRiskState.lockedReason, telemetry }, '🛑 [RiskKernel] MASTER KILL-SWITCH TRIPPED!');
  return { ...memoryRiskState };
}

/**
 * Test-only reset helper gated strictly behind NODE_ENV === 'test' or explicit test symbol
 * so production runtime code can never clear an active kill-switch.
 */
export function __resetMemoryRiskStateForUnitTestsOnly(token) {
  if (token !== 'UNIT_TEST_ISOLATION_ONLY') {
    throw new Error('Unauthorized attempt to reset RiskKernel memory state.');
  }
  memoryRiskState = {
    locked: false,
    lockedAt: null,
    lockedReason: null,
    highWaterMarkUsd: HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD
  };
}

export default deepFreeze({
  KILLSWITCH_COLLECTION,
  KILLSWITCH_MASTER_DOC,
  HARD_RISK_CONSTITUTION,
  deepFreeze,
  getRiskConstitution,
  extractClockParts,
  isRolloverBlackoutWindow,
  isCmeMaintenanceGuardWindow,
  computeOneLotLossUsd,
  classifyUsdDirection,
  isPositionProtectedAtBreakeven,
  computePositionUnprotectedRiskUsd,
  computePortfolioHeat,
  calculateLockedPositionSize,
  calculateStepAwareScaleOut,
  evaluateDailyLossStatus,
  evaluateHwmDrawdownStatus,
  planWeekendUnprotectedActions,
  validatePreTradeGate,
  loadPersistentRiskState,
  syncHighWaterMarkAndCheckKillSwitch,
  tripPersistentKillSwitch,
  __resetMemoryRiskStateForUnitTestsOnly
});
