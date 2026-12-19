/**
 * ============================================================================
 * regimeAdaptive2026.strategy.js — Pure Baseline Alpha Strategy (v1.0.0)
 * ============================================================================
 * STRICT ZERO-IMPORT, ZERO-I/O, DETERMINISTIC PURE STRATEGY MODULE.
 *
 * Isolation Invariants:
 *   • ZERO import / require statements
 *   • ZERO environment reads, filesystem, network, database, or broker calls
 *   • ZERO clock reads or random calls (derives time strictly from snapshot/ISO)
 *   • ZERO account equity, lot sizing, or risk constitution access
 *   • Pure synchronous evaluation: identical frozen snapshot -> bit-for-bit
 *     identical StrategySignalIntent[].
 * ============================================================================
 */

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

export const manifest = deepFreeze({
  id: 'strat_regime_adaptive_2026_session_regime_combo_20bi_c2',
  version: '1.5.0',
  parentVersionId: 'strat_regime_adaptive_2026_session_regime_combo_20bi_c2@1.4.0',
  createdBy: 'LLM_CANDIDATE',
  supportedSymbols: [
    'XAUUSD',
    'NAS100',
    'GBPUSD',
    'EURUSD',
    'AUDUSD',
    'NZDUSD',
    'USDJPY',
    'USDCHF',
    'EURJPY',
    'GBPJPY',
    'AUDJPY'
  ],
  warmupBars: 210,
  hypothesis: 'Blinded OOS forensics on the Gen-4 parent (ae75eaa7) prove ALL alpha comes from CLEAN_TREND (+25.29R, PF 1.50) and VOLATILITY_SHOCK (+14.53R, PF 2.17), while ALL drawdown (FULL_IS 2024-05-17 HWM killswitch breach AND the Fold-4 5.34% trough cluster) is driven by COMPRESSED_BREAKOUT (102 trades, -9.89R, PF 0.81, 7.34% DD) and MEAN_REVERT_CHOP (9 trades, -2.08R, PF 0.50). A focused 2-dimension stationary closure inside evaluateSnapshotWithDiagnostics immediately after buildPlanForInstrument — (1) tightening the asset-class relative stop ceiling to Gold 0.0061 / Index 0.0056 / Forex 0.0052, and (2) calling toolkit.classifyAdaptiveRegime(inst.closedCandles) and rejecting entries whose regime is MEAN_REVERT_CHOP or COMPRESSED_BREAKOUT with reason ADAPTIVE_REGIME_COMPRESSION_CHOP_BLOCK — will amputate the negative-expectancy regime tail while explicitly preserving CLEAN_TREND and VOLATILITY_SHOCK entries, the parent\'s REGIME_CONFLUENCE entry indicators, UTC session surcharges, FX confluence surcharge, CHOP/VOL regime gate, anti-exhaustion band, friction stop floor, and SL/TP geometry. Only scale-invariant ratios and stateless regime classification are used (no nominal dollar/pip/point caps, no weekday bans, no symbol-direction locks), so the gate remains stationary as Gold and indices appreciate.'
});

export const DEFAULT_TP_MULTIPLIERS = Object.freeze([0.8, 1.8, 3.0]);

export const PAIR_STRATEGY_PARAMS = deepFreeze({
  XAUUSD: {
    signalTimeframe: 'M15',
    asiaScorePenalty: 1,
    baseScorePenalty: 0,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 3.0,
    tpMultipliers: [0.8, 1.8, 3.0],
    minSlPips: 0,
    roundNumberStep: 0,
    adrExhaustionRatio: 1.25
  },
  NAS100: {
    signalTimeframe: 'M15',
    asiaScorePenalty: 2,
    baseScorePenalty: 0,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.8,
    tpMultipliers: [0.85, 1.8, 3.0],
    minSlPips: 35,
    roundNumberStep: 250,
    adrExhaustionRatio: 1.25
  },
  GBPUSD: {
    signalTimeframe: 'H1',
    asiaScorePenalty: 2,
    baseScorePenalty: 0,
    slAtrMultiplier: 2.1,
    maxSlAtrMultiplier: 2.9,
    tpMultipliers: [0.9, 2.1, 3.2],
    minSlPips: 14,
    roundNumberStep: 0.0050,
    adrExhaustionRatio: 0.92
  },
  EURUSD: {
    signalTimeframe: 'H1',
    asiaScorePenalty: 2,
    baseScorePenalty: 0,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.7,
    tpMultipliers: [0.85, 1.85, 2.8],
    minSlPips: 10,
    roundNumberStep: 0.0050,
    adrExhaustionRatio: 0.88
  },
  AUDUSD: {
    signalTimeframe: 'H1',
    asiaScorePenalty: 0,
    baseScorePenalty: 0,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.7,
    tpMultipliers: [0.85, 1.85, 2.8],
    minSlPips: 10,
    roundNumberStep: 0.0050,
    adrExhaustionRatio: 0.88
  },
  NZDUSD: {
    signalTimeframe: 'H1',
    asiaScorePenalty: 1,
    baseScorePenalty: 0,
    slAtrMultiplier: 2.1,
    maxSlAtrMultiplier: 2.8,
    tpMultipliers: [0.85, 1.85, 2.8],
    minSlPips: 10,
    roundNumberStep: 0.0050,
    adrExhaustionRatio: 0.88
  },
  USDCHF: {
    signalTimeframe: 'H1',
    asiaScorePenalty: 2,
    baseScorePenalty: 1,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.7,
    tpMultipliers: [0.85, 1.85, 2.8],
    minSlPips: 10,
    roundNumberStep: 0.0050,
    adrExhaustionRatio: 0.88
  },
  USDJPY: {
    signalTimeframe: 'H1',
    asiaScorePenalty: 0,
    baseScorePenalty: 2,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.9,
    tpMultipliers: [0.9, 2.1, 3.2],
    minSlPips: 14,
    roundNumberStep: 0.50,
    adrExhaustionRatio: 1.05
  },
  EURJPY: {
    signalTimeframe: 'H1',
    asiaScorePenalty: 0,
    baseScorePenalty: 0,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.9,
    tpMultipliers: [0.9, 2.1, 3.2],
    minSlPips: 15,
    roundNumberStep: 0.50,
    adrExhaustionRatio: 1.05
  },
  GBPJPY: {
    signalTimeframe: 'H1',
    asiaScorePenalty: 0,
    baseScorePenalty: 0,
    slAtrMultiplier: 2.1,
    maxSlAtrMultiplier: 3.0,
    tpMultipliers: [0.9, 2.2, 3.4],
    minSlPips: 18,
    roundNumberStep: 0.50,
    adrExhaustionRatio: 1.10
  },
  AUDJPY: {
    signalTimeframe: 'H1',
    asiaScorePenalty: 0,
    baseScorePenalty: 2,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.9,
    tpMultipliers: [0.9, 2.1, 3.2],
    minSlPips: 14,
    roundNumberStep: 0.50,
    adrExhaustionRatio: 1.05
  }
});

const SIGNAL_THRESHOLDS = Object.freeze([
  { min: 5, label: 'STRONG BUY' },
  { min: 3, label: 'BUY' },
  { min: -2, label: 'NEUTRAL' },
  { min: -4, label: 'SELL' },
  { min: -Infinity, label: 'STRONG SELL' }
]);

const FOREX_MATRIX_UNIVERSE = Object.freeze([
  'GBPUSD',
  'EURUSD',
  'AUDUSD',
  'NZDUSD',
  'USDCHF',
  'USDJPY',
  'EURJPY',
  'GBPJPY',
  'AUDJPY'
]);

function roundDigits(value, digits = 2) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

function candleTimeOf(c) {
  return c?.timeUtcIso || c?.time || null;
}

export function getPairStrategyParams(symbol, instrumentMeta = null) {
  const sym = String(symbol || 'XAUUSD').toUpperCase();
  if (PAIR_STRATEGY_PARAMS[sym]) return PAIR_STRATEGY_PARAMS[sym];
  const isJpy = Boolean(instrumentMeta?.isJpyPair || sym.endsWith('JPY'));
  return {
    signalTimeframe: instrumentMeta?.signalTimeframe || 'H1',
    asiaScorePenalty: isJpy ? 0 : 1,
    baseScorePenalty: 0,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.9,
    tpMultipliers: isJpy ? [1.0, 2.0, 3.0] : [1.0, 1.9, 2.6],
    minSlPips: isJpy ? 14 : 10,
    roundNumberStep: isJpy ? 0.50 : 0.0050,
    adrExhaustionRatio: isJpy ? 1.05 : 0.88
  };
}

export function scoreToSignal(total) {
  return SIGNAL_THRESHOLDS.find((t) => total >= t.min).label;
}

// ============================================================================
// 1. SESSION ARCHETYPE DETECTORS (B1: LONDON JUDASKISS, B2: NY CASH ORB, PULLBACK)
// ============================================================================

export function detectLondonJudaskiss({
  candles,
  atrValue,
  adrAnalysis = null,
  htfAnchor = null,
  volumeAnalysis = null,
  symbol = null,
  digits = 2,
  toolkit
}) {
  const inactive = { active: false, score: 0, direction: null, event: null, asiaHigh: null, asiaLow: null, plan: null };
  const baseSym = symbol ? String(symbol).toUpperCase() : null;
  if (baseSym && !['XAUUSD', 'GBPUSD', 'EURUSD'].includes(baseSym)) return inactive;
  if (!Array.isArray(candles) || candles.length < 20 || !(atrValue > 0)) return inactive;

  const last = candles[candles.length - 1];
  const lastWib = toolkit.getWibPartsFromIso(candleTimeOf(last));
  if (!lastWib) return inactive;

  // Frankfurt/London Open Killzone (13:45 - 17:00 WIB)
  if (lastWib.decimalHour < 13.75 || lastWib.decimalHour > 17.0) return inactive;

  const asianBars = [];
  const killzoneBars = [];
  for (let i = Math.max(0, candles.length - 96); i < candles.length; i++) {
    const c = candles[i];
    const w = toolkit.getWibPartsFromIso(candleTimeOf(c));
    if (!w || w.dateKey !== lastWib.dateKey) continue;
    if (w.decimalHour >= 6.0 && w.decimalHour <= 13.5) {
      asianBars.push(c);
    } else if (w.decimalHour >= 13.75 && w.decimalHour <= 17.0) {
      killzoneBars.push(c);
    }
  }

  if (asianBars.length < 4 || !killzoneBars.length) return inactive;

  const asiaHigh = Math.max(...asianBars.map((b) => b.high));
  const asiaLow = Math.min(...asianBars.map((b) => b.low));
  const asiaWidth = asiaHigh - asiaLow;
  const asiaMid = (asiaHigh + asiaLow) / 2;
  if (!(asiaWidth > 0)) return inactive;

  const adrVal = Number(adrAnalysis?.adr);
  if (Number.isFinite(adrVal) && adrVal > 0) {
    if (asiaWidth > adrVal * 0.72 || asiaWidth < adrVal * 0.12) return inactive;
  } else if (asiaWidth > atrValue * 7.5 || asiaWidth < atrValue * 1.1) {
    return inactive;
  }

  const recentKz = killzoneBars.slice(-3);
  const sweepHigh = Math.max(...recentKz.map((b) => b.high));
  const sweepLow = Math.min(...recentKz.map((b) => b.low));
  const minPenetration = atrValue * 0.08;
  const maxRunaway = atrValue * 1.35;
  const rvol = Number(volumeAnalysis?.rvol ?? 1.0);
  const h4Bias = htfAnchor?.h4Bias || 'NEUTRAL';

  if (
    sweepLow <= asiaLow - minPenetration &&
    sweepLow >= asiaLow - maxRunaway &&
    last.close > asiaLow &&
    last.close > last.open &&
    rvol >= 1.15 &&
    h4Bias !== 'BEARISH'
  ) {
    const sl = roundDigits(sweepLow - atrValue * 0.45, digits);
    const risk = Math.max(Math.abs(last.close - sl), atrValue);
    return {
      active: true,
      score: 3,
      direction: 'BUY',
      event: 'BULLISH_LONDON_JUDASKISS',
      asiaHigh: roundDigits(asiaHigh, digits),
      asiaLow: roundDigits(asiaLow, digits),
      asiaMid: roundDigits(asiaMid, digits),
      sweepExtreme: roundDigits(sweepLow, digits),
      plan: {
        stopLoss: sl,
        tp1: roundDigits(Math.max(asiaMid, last.close + risk * 0.9), digits),
        tp2: roundDigits(Math.max(asiaHigh, last.close + risk * 1.9), digits),
        tp3: roundDigits(Math.max(asiaHigh + asiaWidth * 0.618, last.close + risk * 3.0), digits)
      }
    };
  }

  if (
    sweepHigh >= asiaHigh + minPenetration &&
    sweepHigh <= asiaHigh + maxRunaway &&
    last.close < asiaHigh &&
    last.close < last.open &&
    rvol >= 1.15 &&
    h4Bias !== 'BULLISH'
  ) {
    const sl = roundDigits(sweepHigh + atrValue * 0.45, digits);
    const risk = Math.max(Math.abs(sl - last.close), atrValue);
    return {
      active: true,
      score: -3,
      direction: 'SELL',
      event: 'BEARISH_LONDON_JUDASKISS',
      asiaHigh: roundDigits(asiaHigh, digits),
      asiaLow: roundDigits(asiaLow, digits),
      asiaMid: roundDigits(asiaMid, digits),
      sweepExtreme: roundDigits(sweepHigh, digits),
      plan: {
        stopLoss: sl,
        tp1: roundDigits(Math.min(asiaMid, last.close - risk * 0.9), digits),
        tp2: roundDigits(Math.min(asiaLow, last.close - risk * 1.9), digits),
        tp3: roundDigits(Math.min(asiaLow - asiaWidth * 0.618, last.close - risk * 3.0), digits)
      }
    };
  }

  return {
    ...inactive,
    asiaHigh: roundDigits(asiaHigh, digits),
    asiaLow: roundDigits(asiaLow, digits)
  };
}

export function detectNyCashOrb({
  candles,
  atrValue,
  vwapAnalysis = null,
  volumeAnalysis = null,
  symbol = null,
  timeframe = 'M15',
  digits = 2,
  toolkit
}) {
  const inactive = { active: false, score: 0, direction: null, event: null, orbHigh: null, orbLow: null, plan: null };
  if (timeframe !== 'M15') return inactive;
  const baseSym = symbol ? String(symbol).toUpperCase() : null;
  if (baseSym && !['NAS100', 'XAUUSD'].includes(baseSym)) return inactive;
  if (!Array.isArray(candles) || candles.length < 20 || !(atrValue > 0)) return inactive;

  const last = candles[candles.length - 1];
  const lastNy = toolkit.getNyPartsFromIso(candleTimeOf(last));
  if (!lastNy) return inactive;

  if (lastNy.decimalHour < 9.75 || lastNy.decimalHour > 11.25) return inactive;

  let orbBar = null;
  const postOrbBars = [];
  for (let i = Math.max(0, candles.length - 20); i < candles.length; i++) {
    const c = candles[i];
    const ny = toolkit.getNyPartsFromIso(candleTimeOf(c));
    if (!ny || ny.dateKey !== lastNy.dateKey) continue;
    if (ny.hour === 9 && ny.minute === 30) {
      orbBar = c;
    } else if (ny.decimalHour >= 9.75 && ny.decimalHour <= 11.25) {
      postOrbBars.push(c);
    }
  }

  if (!orbBar) return inactive;

  const orbHigh = orbBar.high;
  const orbLow = orbBar.low;
  const orbWidth = orbHigh - orbLow;
  const orbMid = (orbHigh + orbLow) / 2;
  if (orbWidth < atrValue * 0.35 || orbWidth > atrValue * 2.8) {
    return { ...inactive, orbHigh: roundDigits(orbHigh, digits), orbLow: roundDigits(orbLow, digits) };
  }

  const earlierBars = postOrbBars.slice(0, -1);
  const alreadyRanUp = earlierBars.some((b) => b.close > orbHigh + atrValue * 1.6);
  const alreadyRanDown = earlierBars.some((b) => b.close < orbLow - atrValue * 1.6);

  const rvol = Number(volumeAnalysis?.rvol ?? 1.0);
  const vwap = vwapAnalysis?.vwap;

  if (
    !alreadyRanUp &&
    last.close > orbHigh + atrValue * 0.06 &&
    last.close <= orbHigh + atrValue * 1.8 &&
    last.close > last.open &&
    (vwap == null || last.close >= vwap) &&
    rvol >= 1.2
  ) {
    const sl = roundDigits(Math.min(orbMid, last.close - atrValue * 1.2), digits);
    return {
      active: true,
      score: 3,
      direction: 'BUY',
      event: 'BULLISH_NY_CASH_ORB',
      orbHigh: roundDigits(orbHigh, digits),
      orbLow: roundDigits(orbLow, digits),
      orbMid: roundDigits(orbMid, digits),
      plan: { stopLoss: sl }
    };
  }

  if (
    !alreadyRanDown &&
    last.close < orbLow - atrValue * 0.06 &&
    last.close >= orbLow - atrValue * 1.8 &&
    last.close < last.open &&
    (vwap == null || last.close <= vwap) &&
    rvol >= 1.2
  ) {
    const sl = roundDigits(Math.max(orbMid, last.close + atrValue * 1.2), digits);
    return {
      active: true,
      score: -3,
      direction: 'SELL',
      event: 'BEARISH_NY_CASH_ORB',
      orbHigh: roundDigits(orbHigh, digits),
      orbLow: roundDigits(orbLow, digits),
      orbMid: roundDigits(orbMid, digits),
      plan: { stopLoss: sl }
    };
  }

  return {
    ...inactive,
    orbHigh: roundDigits(orbHigh, digits),
    orbLow: roundDigits(orbLow, digits)
  };
}

export function evaluateRegimePullback({ candles, ma20, ma50, atrValue, htfAnchor, vwapAnalysis, fib, marketStructure }) {
  const neutral = { score: 0, mode: 'NEUTRAL', distEma20Atr: null, distEma50Atr: null };
  if (!Array.isArray(candles) || !candles.length || !(atrValue > 0)) return neutral;

  const last = candles[candles.length - 1];
  const prev = candles.length >= 2 ? candles[candles.length - 2] : last;
  const close = last.close;
  const isBullBar = last.close > last.open;
  const isBearBar = last.close < last.open;

  const h1Bias = htfAnchor?.bias || 'NEUTRAL';
  const h4Bias = htfAnchor?.h4Bias || 'NEUTRAL';
  const trendUp = h1Bias === 'BULLISH' && h4Bias !== 'BEARISH';
  const trendDown = h1Bias === 'BEARISH' && h4Bias !== 'BULLISH';

  const dist20 = ma20 != null ? Math.abs(close - ma20) / atrValue : null;
  const dist50 = ma50 != null ? Math.abs(close - ma50) / atrValue : null;
  const hasSweep = Boolean(marketStructure?.event?.includes('SWEEP'));

  if (dist50 != null && dist50 > 2.1 && !hasSweep) {
    if (trendUp && close > ma50) {
      return { score: -1, mode: 'LATE_BULL_CHASE', distEma20Atr: roundDigits(dist20, 2), distEma50Atr: roundDigits(dist50, 2) };
    }
    if (trendDown && close < ma50) {
      return { score: -1, mode: 'LATE_BEAR_CHASE', distEma20Atr: roundDigits(dist20, 2), distEma50Atr: roundDigits(dist50, 2) };
    }
  }

  if (trendUp && isBullBar) {
    const touchedValue =
      (ma20 != null && Math.min(last.low, prev.low) <= ma20 + atrValue * 0.45 && close >= ma20) ||
      (ma50 != null && Math.min(last.low, prev.low) <= ma50 + atrValue * 0.5 && close >= ma50) ||
      (vwapAnalysis?.vwap != null && last.low <= vwapAnalysis.vwap + atrValue * 0.4 && close > vwapAnalysis.vwap) ||
      Boolean(fib?.direction === 'UP' && fib?.inGoldenPocket);

    if (touchedValue && (dist50 == null || dist50 <= 1.8)) {
      const strongAlign = h4Bias === 'BULLISH' ? 2 : 1;
      return { score: strongAlign, mode: 'BULLISH_TREND_PULLBACK', distEma20Atr: roundDigits(dist20, 2), distEma50Atr: roundDigits(dist50, 2) };
    }
  }

  if (trendDown && isBearBar) {
    const touchedValue =
      (ma20 != null && Math.max(last.high, prev.high) >= ma20 - atrValue * 0.45 && close <= ma20) ||
      (ma50 != null && Math.max(last.high, prev.high) >= ma50 - atrValue * 0.5 && close <= ma50) ||
      (vwapAnalysis?.vwap != null && last.high >= vwapAnalysis.vwap - atrValue * 0.4 && close < vwapAnalysis.vwap) ||
      Boolean(fib?.direction === 'DOWN' && fib?.inGoldenPocket);

    if (touchedValue && (dist50 == null || dist50 <= 1.8)) {
      const strongAlign = h4Bias === 'BEARISH' ? -2 : -1;
      return { score: strongAlign, mode: 'BEARISH_TREND_PULLBACK', distEma20Atr: roundDigits(dist20, 2), distEma50Atr: roundDigits(dist50, 2) };
    }
  }

  return { score: 0, mode: 'NEUTRAL', distEma20Atr: roundDigits(dist20, 2), distEma50Atr: roundDigits(dist50, 2) };
}

// ============================================================================
// 2. SINGLE-INSTRUMENT DETERMINISTIC SCORING RUBRIC (a-k)
// ============================================================================

export function analyzeInstrument(candles, instrumentMeta = null, toolkit, options = {}) {
  const {
    timeframe = instrumentMeta?.signalTimeframe || 'UNKNOWN',
    maType = 'EMA',
    rsiPeriod = 8,
    adxPeriod = 14,
    digits: explicitDigits = null
  } = options;

  const symbol = instrumentMeta?.symbol || options.symbol || null;
  const digits = explicitDigits ?? (instrumentMeta ? instrumentMeta.digits : 2);
  const isAtrNormalizedAsset = Boolean(instrumentMeta?.isForex || instrumentMeta?.isIndex);

  if (!Array.isArray(candles) || candles.length < 30) {
    return {
      timeframe,
      error: `Data tidak cukup untuk analisa (hanya ${candles?.length || 0} candle, minimal 30).`,
      candleCount: candles?.length || 0
    };
  }

  const closes = candles.map((c) => c.close);
  const n = candles.length;
  const last = candles[n - 1];
  const lastPrice = last.close;
  const round2 = (v) => roundDigits(v, digits);

  const maSeries = {
    20: toolkit.movingAverage(closes, 20, maType),
    50: toolkit.movingAverage(closes, 50, maType),
    100: toolkit.movingAverage(closes, 100, maType),
    200: toolkit.movingAverage(closes, 200, maType)
  };

  const atrValue = toolkit.atr(candles, 14);

  const maValue = (p) => maSeries[p][n - 1];
  const maSlope = (p) => {
    const curr = maSeries[p][n - 1];
    const prev = maSeries[p][n - 6];
    if (curr == null || prev == null) return 'N/A';
    if (isAtrNormalizedAsset && atrValue && atrValue > 0) {
      const deltaAtr = (curr - prev) / atrValue;
      if (deltaAtr > 0.35) return 'NAIK';
      if (deltaAtr < -0.35) return 'TURUN';
      return 'DATAR';
    }
    const diff = ((curr - prev) / prev) * 100;
    if (diff > 0.05) return 'NAIK';
    if (diff < -0.05) return 'TURUN';
    return 'DATAR';
  };

  const ma50 = maValue(50);
  const ma100 = maValue(100);
  const ma200 = maValue(200);

  let stack = 'TANGLED';
  if (ma50 != null && ma100 != null && ma200 != null) {
    if (ma50 > ma100 && ma100 > ma200) stack = 'BULLISH_STACK';
    else if (ma50 < ma100 && ma100 < ma200) stack = 'BEARISH_STACK';
  }

  let recentCross = null;
  for (let i = n - 1; i >= Math.max(1, n - 10); i--) {
    const a = maSeries[50][i];
    const b = maSeries[200][i];
    const aPrev = maSeries[50][i - 1];
    const bPrev = maSeries[200][i - 1];
    if (a == null || b == null || aPrev == null || bPrev == null) continue;
    if (aPrev <= bPrev && a > b) { recentCross = { type: 'GOLDEN_CROSS', barsAgo: n - 1 - i }; break; }
    if (aPrev >= bPrev && a < b) { recentCross = { type: 'DEATH_CROSS', barsAgo: n - 1 - i }; break; }
  }

  const rsiSeries = toolkit.rsi(closes, rsiPeriod);
  const rsiValue = rsiSeries[n - 1];
  const rsiPrev = rsiSeries[n - 4];
  let rsiZone = 'NETRAL';
  if (rsiValue != null) {
    if (rsiValue >= 70) rsiZone = 'OVERBOUGHT';
    else if (rsiValue <= 30) rsiZone = 'OVERSOLD';
  }
  const rsiMomentum = rsiValue == null || rsiPrev == null
    ? 'N/A'
    : (rsiValue > rsiPrev ? 'MENGUAT' : rsiValue < rsiPrev ? 'MELEMAH' : 'DATAR');

  const adxResult = toolkit.adx(candles, adxPeriod);
  let adxRegime = 'N/A';
  if (adxResult.adx != null) {
    if (adxResult.adx < 20) adxRegime = 'TIDAK ADA TREN';
    else if (adxResult.adx < 25) adxRegime = 'TREN MULAI TERBENTUK';
    else if (adxResult.adx < 40) adxRegime = 'TREN KUAT';
    else adxRegime = 'TREN SANGAT KUAT';
  }

  const isSniperTf = timeframe === 'M15' || timeframe === 'H1';
  const swingLookback = isSniperTf ? 4 : 5;
  const swings = toolkit.findSwings(candles, swingLookback);
  const fib = toolkit.fibonacciRetracement(swings, lastPrice, candles);
  const orderBlocks = toolkit.detectOrderBlocks(candles, atrValue);
  const patterns = toolkit.detectCandlestickPatterns(candles, 5);
  const divergence = toolkit.detectRsiDivergence(swings, rsiSeries, digits);
  const htfAnchor = isSniperTf ? toolkit.synthesizeHtf(candles, maType, digits, timeframe) : null;
  const marketStructure = toolkit.detectMarketStructure(candles, swings, atrValue, digits);
  const volumeAnalysis = toolkit.analyzeTickVolume(candles, 20);
  const sessionContext = toolkit.analyzeSessionAndExtension(candles, ma50, atrValue);
  const vwapAnalysis = toolkit.calculateIntradayVwap(candles, digits);
  const choppiness = toolkit.choppinessIndex(candles, 14);
  const adrAnalysis = isSniperTf ? toolkit.analyzeDailyRangeAndLiquidity(candles, digits) : null;
  const shockwave = isSniperTf ? toolkit.detectVolatilityShockwave(candles, atrValue, 8) : null;
  const londonJudaskiss = isSniperTf
    ? detectLondonJudaskiss({ candles, atrValue, adrAnalysis, htfAnchor, volumeAnalysis, symbol, digits, toolkit })
    : null;
  const nyCashOrb = isSniperTf
    ? detectNyCashOrb({ candles, atrValue, vwapAnalysis, volumeAnalysis, symbol, timeframe, digits, toolkit })
    : null;
  const regimePullback = isSniperTf
    ? evaluateRegimePullback({
      candles,
      ma20: maValue(20),
      ma50,
      atrValue,
      htfAnchor,
      vwapAnalysis,
      fib,
      marketStructure
    })
    : null;

  const scores = {};

  // (a) Candlestick
  const leadPattern = patterns.find((p) => p.bias !== 'NEUTRAL' && p.barsAgo <= 2);
  scores.candlestick = leadPattern
    ? (leadPattern.bias === 'BULLISH' ? 1 : -1) * (leadPattern.strength >= 3 ? 2 : 1)
    : 0;

  // (b) MA stack & slope
  if (stack === 'BULLISH_STACK') scores.maStack = maSlope(50) === 'NAIK' ? 2 : 1;
  else if (stack === 'BEARISH_STACK') scores.maStack = maSlope(50) === 'TURUN' ? -2 : -1;
  else scores.maStack = 0;

  // (c) Price vs MA200
  if (ma200 == null) {
    scores.priceVsMa200 = 0;
  } else if (isAtrNormalizedAsset && atrValue && atrValue > 0) {
    const gapAtr = (lastPrice - ma200) / atrValue;
    if (gapAtr > 2.2) scores.priceVsMa200 = 2;
    else if (gapAtr > 0) scores.priceVsMa200 = 1;
    else if (gapAtr > -2.2) scores.priceVsMa200 = -1;
    else scores.priceVsMa200 = -2;
  } else {
    const gapPct = ((lastPrice - ma200) / ma200) * 100;
    if (gapPct > 0.5) scores.priceVsMa200 = 2;
    else if (gapPct > 0) scores.priceVsMa200 = 1;
    else if (gapPct > -0.5) scores.priceVsMa200 = -1;
    else scores.priceVsMa200 = -2;
  }

  // (d) RSI
  if (rsiValue == null) {
    scores.rsi = 0;
  } else if (rsiValue >= 70) {
    scores.rsi = -1;
  } else if (rsiValue <= 30) {
    scores.rsi = 1;
  } else if (rsiValue > 55) {
    scores.rsi = rsiMomentum === 'MENGUAT' ? 2 : 1;
  } else if (rsiValue < 45) {
    scores.rsi = rsiMomentum === 'MELEMAH' ? -2 : -1;
  } else {
    scores.rsi = 0;
  }
  if (divergence?.type === 'BEARISH_REGULAR') scores.rsi = Math.min(scores.rsi, -1);
  if (divergence?.type === 'BULLISH_REGULAR') scores.rsi = Math.max(scores.rsi, 1);

  // (e) ADX
  if (adxResult.adx == null || adxResult.adx < 20) {
    scores.adx = 0;
  } else {
    const strength = adxResult.adx >= 25 ? 2 : 1;
    scores.adx = adxResult.plusDI > adxResult.minusDI ? strength : -strength;
  }

  // (f) Fibonacci
  if (!fib) {
    scores.fibonacci = 0;
  } else if (fib.direction === 'UP') {
    scores.fibonacci = fib.inGoldenPocket ? 2 : (fib.retracedPct < 50 ? 1 : (fib.retracedPct > 100 ? -2 : 0));
  } else {
    scores.fibonacci = fib.inGoldenPocket ? -2 : (fib.retracedPct < 50 ? -1 : (fib.retracedPct > 100 ? 2 : 0));
  }

  // (g) Order Block
  scores.orderBlock = 0;
  const bullOb = orderBlocks.bullish;
  const bearOb = orderBlocks.bearish;
  if (isAtrNormalizedAsset && atrValue && atrValue > 0) {
    const bullAtr = bullOb ? (lastPrice - bullOb.high) / atrValue : null;
    const bearAtr = bearOb ? (bearOb.low - lastPrice) / atrValue : null;
    if (bullOb && !bullOb.mitigated && bullAtr >= 0 && bullAtr < 4.0) {
      scores.orderBlock = 2;
    } else if (bullOb && bullAtr >= 0 && bullAtr < 8.0) {
      scores.orderBlock = 1;
    }
    if (bearOb && !bearOb.mitigated && bearAtr >= 0 && bearAtr < 4.0) {
      scores.orderBlock = scores.orderBlock > 0 ? 0 : -2;
    } else if (bearOb && bearAtr >= 0 && bearAtr < 8.0 && scores.orderBlock === 0) {
      scores.orderBlock = -1;
    }
  } else {
    if (bullOb && !bullOb.mitigated && bullOb.distancePct >= 0 && bullOb.distancePct < 1.5) {
      scores.orderBlock = 2;
    } else if (bullOb && bullOb.distancePct >= 0 && bullOb.distancePct < 3) {
      scores.orderBlock = 1;
    }
    if (bearOb && !bearOb.mitigated && bearOb.distancePct >= 0 && bearOb.distancePct < 1.5) {
      scores.orderBlock = scores.orderBlock > 0 ? 0 : -2;
    } else if (bearOb && bearOb.distancePct >= 0 && bearOb.distancePct < 3 && scores.orderBlock === 0) {
      scores.orderBlock = -1;
    }
  }

  // (h) HTF Trend Anchor
  if (htfAnchor) {
    if (htfAnchor.bias === 'BULLISH') scores.htfAnchor = (htfAnchor.htfAdx && htfAnchor.htfAdx >= 22) ? 2 : 1;
    else if (htfAnchor.bias === 'BEARISH') scores.htfAnchor = (htfAnchor.htfAdx && htfAnchor.htfAdx >= 22) ? -2 : -1;
    else scores.htfAnchor = 0;
  }

  // (i) Liquidity Sweep & BOS
  scores.structure = marketStructure && marketStructure.score !== 0 ? marketStructure.score : 0;

  // (j) Institutional RVOL
  scores.volume = volumeAnalysis?.score || 0;

  // (k) VWAP, Pullback, London Judaskiss, NY Cash ORB
  if (isSniperTf) {
    scores.vwap = vwapAnalysis?.score || 0;
    if (regimePullback && regimePullback.score !== 0) {
      scores.regimePullback = regimePullback.score;
    }
    if (londonJudaskiss?.active && londonJudaskiss.score !== 0) {
      scores.londonJudaskiss = londonJudaskiss.score;
    }
    if (nyCashOrb?.active && nyCashOrb.score !== 0) {
      scores.nyCashOrb = nyCashOrb.score;
    }
  }

  const total = Object.values(scores).reduce((a, b) => a + b, 0);
  const signal = scoreToSignal(total);

  let plan = null;
  if (atrValue && signal !== 'NEUTRAL') {
    const isBuy = signal.includes('BUY');
    const entry = lastPrice;
    const structuralStop = isBuy
      ? Math.min(bullOb?.low ?? Infinity, swings.lows[swings.lows.length - 1]?.price ?? Infinity)
      : Math.max(bearOb?.high ?? -Infinity, swings.highs[swings.highs.length - 1]?.price ?? -Infinity);

    const effectiveBuffer = Math.max(atrValue * 1.8, (htfAnchor?.htfAtr || 0) * 0.85);
    const atrStop = isBuy ? entry - effectiveBuffer : entry + effectiveBuffer;
    const stopLoss = Number.isFinite(structuralStop)
      ? (isBuy ? Math.min(structuralStop, atrStop) : Math.max(structuralStop, atrStop))
      : atrStop;

    const risk = Math.abs(entry - stopLoss);
    const tpSpec = [
      { level: 'TP1', rr: 0.8 },
      { level: 'TP2', rr: 1.8 },
      { level: 'TP3', rr: 3.0 }
    ];
    plan = {
      direction: isBuy ? 'BUY' : 'SELL',
      entry: round2(entry),
      stopLoss: round2(stopLoss),
      riskUsd: round2(risk),
      ...(isAtrNormalizedAsset && symbol ? { riskPips: toolkit.priceDiffToPips(risk, symbol) } : {}),
      takeProfits: tpSpec.map(({ level, rr }) => ({
        level,
        price: round2(isBuy ? entry + risk * rr : entry - risk * rr),
        riskReward: `1:${rr}`,
        rMultiple: rr
      }))
    };
  }

  const resistances = swings.highs.slice(-3).map((s) => round2(s.price)).filter((p) => p > lastPrice);
  const supports = swings.lows.slice(-3).map((s) => round2(s.price)).filter((p) => p < lastPrice);

  return {
    timeframe,
    candleCount: n,
    lastCandleTime: candleTimeOf(last),
    lastPrice: round2(lastPrice),
    maType,
    movingAverages: {
      ma50: round2(ma50),
      ma100: round2(ma100),
      ma200: round2(ma200),
      slope50: maSlope(50),
      slope100: maSlope(100),
      slope200: maSlope(200),
      stack,
      priceVsMa50: ma50 == null ? 'N/A' : (lastPrice > ma50 ? 'DI ATAS' : 'DI BAWAH'),
      priceVsMa100: ma100 == null ? 'N/A' : (lastPrice > ma100 ? 'DI ATAS' : 'DI BAWAH'),
      priceVsMa200: ma200 == null ? 'N/A' : (lastPrice > ma200 ? 'DI ATAS' : 'DI BAWAH'),
      recentCross
    },
    rsi: {
      period: rsiPeriod,
      value: rsiValue == null ? null : Math.round(rsiValue * 10) / 10,
      zone: rsiZone,
      momentum: rsiMomentum,
      divergence
    },
    adx: {
      period: adxPeriod,
      value: adxResult.adx == null ? null : Math.round(adxResult.adx * 10) / 10,
      plusDI: adxResult.plusDI == null ? null : Math.round(adxResult.plusDI * 10) / 10,
      minusDI: adxResult.minusDI == null ? null : Math.round(adxResult.minusDI * 10) / 10,
      regime: adxRegime,
      direction: adxResult.plusDI == null ? 'N/A' : (adxResult.plusDI > adxResult.minusDI ? '+DI DOMINAN (BULLISH)' : '-DI DOMINAN (BEARISH)')
    },
    atr: round2(atrValue),
    htfAnchor,
    marketStructure,
    volumeAnalysis,
    sessionContext,
    vwapAnalysis,
    choppiness,
    adrAnalysis,
    shockwave,
    londonJudaskiss,
    nyCashOrb,
    regimePullback,
    fibonacci: fib && {
      direction: fib.direction,
      swingHigh: round2(fib.swingHigh.price),
      swingHighTime: fib.swingHigh.time,
      swingLow: round2(fib.swingLow.price),
      swingLowTime: fib.swingLow.time,
      levels: Object.fromEntries(Object.entries(fib.levels).map(([k, v]) => [k, round2(v)])),
      extensions: Object.fromEntries(Object.entries(fib.extensions).map(([k, v]) => [k, round2(v)])),
      goldenPocket: { from: round2(fib.goldenPocket.from), to: round2(fib.goldenPocket.to) },
      inGoldenPocket: fib.inGoldenPocket,
      retracedPct: Math.round(fib.retracedPct * 10) / 10
    },
    orderBlocks: {
      bullish: bullOb && { ...bullOb, low: round2(bullOb.low), high: round2(bullOb.high), distancePct: Math.round(bullOb.distancePct * 100) / 100 },
      bearish: bearOb && { ...bearOb, low: round2(bearOb.low), high: round2(bearOb.high), distancePct: Math.round(bearOb.distancePct * 100) / 100 },
      fairValueGaps: orderBlocks.fairValueGaps.map((g) => ({ ...g, from: round2(g.from), to: round2(g.to) }))
    },
    candlestickPatterns: patterns.slice(0, 4),
    levels: { supports, resistances },
    scores,
    totalScore: total,
    signal,
    plan
  };
}

// ============================================================================
// 3. CONFLUENCE GATE, STRUCTURAL SL/TP, LIQUIDITY SNAPPING, ROOM-TO-RUN, BREADTH
// ============================================================================

export function evaluateConfluenceRules(analysis, instrumentMeta, pairParams, options = {}) {
  const minScore = Number(options.minScore ?? 5);
  const tf = analysis?.timeframe || instrumentMeta?.signalTimeframe || 'M15';

  if (!analysis || analysis.error || !Number.isFinite(Number(analysis.totalScore))) {
    return {
      aligned: false,
      direction: null,
      reason: 'DATA_TIDAK_LENGKAP',
      detail: analysis?.error || 'Skor analisa tidak lengkap',
      scores: {},
      minScore
    };
  }

  const totalScore = Number(analysis.totalScore);
  const scores = { [tf]: totalScore };
  const htfInfo = analysis.htfAnchor?.bias
    ? ` (H1:${analysis.htfAnchor.bias}` +
      (analysis.htfAnchor?.h4Bias && analysis.htfAnchor.h4Bias !== 'NEUTRAL' ? `/H4:${analysis.htfAnchor.h4Bias}` : '') +
      (analysis.marketStructure?.event ? `, Struct:${analysis.marketStructure.event}` : '') +
      (analysis.regimePullback?.mode && analysis.regimePullback.mode !== 'NEUTRAL' ? `, Mode:${analysis.regimePullback.mode}` : '') +
      (analysis.volumeAnalysis?.rvol ? `, RVOL:${analysis.volumeAnalysis.rvol}x` : '') + ')'
    : '';
  const ringkasan = `${tf} ${totalScore >= 0 ? '+' : ''}${totalScore}${htfInfo}`;

  // 0. Friday Night Weekend-Gap Shield (Fri >= 20:00 WIB)
  if (options.weekday === 'Fri' && Number.isFinite(Number(options.hourWib)) && Number(options.hourWib) >= 20) {
    return {
      aligned: false,
      direction: null,
      reason: 'FRIDAY_NIGHT_SHIELD',
      detail: `Pasar mendekati penutupan pekan (Jumat ${String(options.hourWib).padStart(2, '0')}:00 WIB >= 20:00 WIB) — tahan posisi baru`,
      scores,
      minScore
    };
  }

  // 1a. Anti-Overextension (Climax Guard)
  if (analysis.sessionContext?.overextended) {
    return {
      aligned: false,
      direction: null,
      reason: 'CLIMAX_OVEREXTENDED',
      detail: `Harga terlalu jauh melompat (${analysis.sessionContext.lastBarAtr}x ATR bar, ${analysis.sessionContext.distanceAtr}x ATR dari rata-rata) — tunggu pullback`,
      scores,
      minScore
    };
  }

  // 1b. BoJ / MoF Volatility Shockwave Cooldown (JPY pairs)
  if (instrumentMeta?.isJpyPair && analysis.shockwave?.active) {
    return {
      aligned: false,
      direction: null,
      reason: 'BOJ_SHOCKWAVE_COOLDOWN',
      detail: `${analysis.shockwave.detail} — tahan posisi JPY sampai guncangan likuiditas reda`,
      scores,
      minScore
    };
  }

  // 1c. Choppiness Index (CHOP 14) Guard with Session Archetype Breakout Override
  const hasSessionArchetypeTrigger = false;
  const strategyArchetype = 'REGIME_CONFLUENCE';

  const chopValue = Number(analysis.choppiness?.value);
  const volRatio = Number(analysis.volumeAnalysis?.volRatio ?? analysis.volumeAnalysis?.rvol ?? 1.0);
  const chopTrendingBase = Number.isFinite(chopValue) && chopValue < 38.2;
  const volCompressedBase = Number.isFinite(volRatio) && volRatio < 0.85;
  if (!hasSessionArchetypeTrigger && (analysis.choppiness?.isChoppy || (Number.isFinite(chopValue) && chopValue > 48.0))) {
    return {
      aligned: false,
      direction: null,
      reason: 'CHOPPY_MARKET',
      detail: `Pasar sideways/konsolidasi rapat (CHOP ${analysis.choppiness.value} > 48.0) — tahan sinyal`,
      scores,
      minScore
    };
  }
  if (!hasSessionArchetypeTrigger && Number.isFinite(chopValue) && chopValue >= 38.2 && chopValue <= 48.0 && !chopTrendingBase && !volCompressedBase) {
    return {
      aligned: false,
      direction: null,
      reason: 'CHOP_TRANSITION_BAND',
      detail: `CHOP ${chopValue} di band transisi 38.2-48.0 tanpa basis tren (<38.2) atau kompresi volatilitas (VOL_RATIO<0.85) — tahan sinyal`,
      scores,
      minScore
    };
  }

  // 1c-bis. Anti-Exhaustion Band: prune late-trend chase and borderline MARGIN_0 noise
  const exhaustionSweep = Boolean(analysis.marketStructure?.event?.includes('SWEEP'));
  const exhaustionArchetype = Boolean(analysis.nyCashOrb?.active || analysis.londonJudaskiss?.active);
  const ema20Ref = Number(analysis.movingAverages?.ma50);
  const ema50Ref = Number(analysis.movingAverages?.ma200);
  const atrRef = Number(analysis.atr);
  const lastCloseRef = Number(analysis.lastPrice);
  const htfBiasRef = analysis.htfAnchor?.bias || 'NEUTRAL';
  let exhaustionPenalty = 0;
  if (atrRef > 0 && Number.isFinite(lastCloseRef)) {
    const distEma50Atr = Number.isFinite(ema50Ref) ? Math.abs(lastCloseRef - ema50Ref) / atrRef : null;
    const distEma20Atr = Number.isFinite(ema20Ref) ? Math.abs(lastCloseRef - ema20Ref) / atrRef : null;
    const alignedWithHtf = (htfBiasRef === 'BULLISH' && lastCloseRef > (ema50Ref || lastCloseRef)) || (htfBiasRef === 'BEARISH' && lastCloseRef < (ema50Ref || lastCloseRef));
    if (!exhaustionSweep && alignedWithHtf) {
      if (distEma50Atr != null && distEma50Atr > 2.4) exhaustionPenalty = 2;
      else if (distEma20Atr != null && distEma20Atr > 1.8) exhaustionPenalty = 2;
      else if (distEma50Atr != null && distEma50Atr > 1.8) exhaustionPenalty = 1;
    }
  }
  const adjustedScore = totalScore - (totalScore > 0 ? exhaustionPenalty : (totalScore < 0 ? -exhaustionPenalty : 0));
  const marginFloorProbe = Math.abs(adjustedScore) - minScore;
  if (!exhaustionSweep && !exhaustionArchetype && marginFloorProbe >= 0 && marginFloorProbe < 0.5) {
    return {
      aligned: false,
      direction: null,
      reason: 'MARGIN_0_NOISE_FLOOR',
      detail: `Skor ${adjustedScore} berada di batas ambang (MARGIN_0) tanpa archetype sesi atau sweep — tahan sinyal`,
      scores,
      minScore
    };
  }

  // 1d. HTF Regime Alignment & Anti-Chasing Protection (Forex)
  const htfBias = analysis.htfAnchor?.bias;
  const h4Bias = analysis.htfAnchor?.h4Bias;
  const htfAvailable = Boolean(analysis.htfAnchor && Number(analysis.htfAnchor.barsCount) >= 30);
  const htfStrong = Number(analysis.htfAnchor?.htfAdx) >= 26 || (htfBias && htfBias === h4Bias && htfBias !== 'NEUTRAL');
  const hasSweep = Boolean(analysis.marketStructure?.event?.includes('SWEEP'));
  const pullbackMode = analysis.regimePullback?.mode || 'NEUTRAL';

  if (instrumentMeta?.isForex) {
    const currAdx = Number(analysis.adx?.value);
    const anchorAdx = Number(analysis.htfAnchor?.htfAdx);
    const hasAdxData = Number.isFinite(currAdx) || Number.isFinite(anchorAdx);
    if (hasAdxData) {
      const minCurrAdx = hasSweep ? 18 : 21;
      const minAnchorAdx = hasSweep ? 20 : 22;
      const trendActive = (Number.isFinite(currAdx) && currAdx >= minCurrAdx) ||
        (Number.isFinite(anchorAdx) && anchorAdx >= minAnchorAdx);
      if (!trendActive) {
        return {
          aligned: false,
          direction: null,
          reason: 'LOW_ADX_RANGING',
          detail: `Pasar ${instrumentMeta.symbol} belum memiliki kekuatan tren (ADX ${currAdx || 'N/A'} < ${minCurrAdx}, HTF ADX ${anchorAdx || 'N/A'} < ${minAnchorAdx})`,
          scores,
          minScore
        };
      }
      if (!hasSweep && Number.isFinite(currAdx) && currAdx >= 20 && currAdx < 25) {
        return {
          aligned: false,
          direction: null,
          reason: 'ADX_WHIPSAW_DEADZONE',
          detail: `ADX ${instrumentMeta.symbol} di zona whipsaw 20-25 (${currAdx}) tanpa sweep — tahan sinyal`,
          scores,
          minScore
        };
      }
      if (!hasSweep && Number.isFinite(currAdx) && currAdx >= 25 && currAdx < 35) {
        return {
          aligned: false,
          direction: null,
          reason: 'ADX_MIDTREND_WHIPSAW',
          detail: `ADX ${instrumentMeta.symbol} di band mid-trend 25-35 (${currAdx}) tanpa sweep — tahan sinyal`,
          scores,
          minScore
        };
      }
    }

    if (htfAvailable && (pullbackMode === 'LATE_BULL_CHASE' || pullbackMode === 'LATE_BEAR_CHASE')) {
      return {
        aligned: false,
        direction: null,
        reason: 'LATE_BREAKOUT_CHASE',
        detail: `Harga ${instrumentMeta.symbol} terlalu jauh dari EMA50 (${analysis.regimePullback.distEma50Atr}x ATR) tanpa sweep`,
        scores,
        minScore
      };
    }
  }

  const buyThreshold = (htfBias === 'BEARISH' && htfStrong && !hasSweep) ? minScore + 2 : minScore;
  const sellThreshold = (htfBias === 'BULLISH' && htfStrong && !hasSweep) ? minScore + 2 : minScore;

  const checkForexHtfAlignment = (dir) => {
    if (!instrumentMeta?.isForex || !htfAvailable || hasSweep) return null;
    if (dir === 'BUY' && (htfBias === 'BEARISH' || h4Bias === 'BEARISH')) {
      return {
        aligned: false,
        direction: null,
        reason: 'HTF_COUNTER_TREND',
        detail: `Sinyal BUY ${instrumentMeta.symbol} melawan arus utama HTF (H1:${htfBias}, H4:${h4Bias || 'N/A'})`,
        scores,
        minScore
      };
    }
    if (dir === 'SELL' && (htfBias === 'BULLISH' || h4Bias === 'BULLISH')) {
      return {
        aligned: false,
        direction: null,
        reason: 'HTF_COUNTER_TREND',
        detail: `Sinyal SELL ${instrumentMeta.symbol} melawan arus utama HTF (H1:${htfBias}, H4:${h4Bias || 'N/A'})`,
        scores,
        minScore
      };
    }
    return null;
  };

  const checkAdrExhaustion = (dir) => {
    if (!instrumentMeta?.isForex || !analysis.adrAnalysis?.usedRatio || !analysis.adrAnalysis?.adr) return null;
    const maxAdr = Number(pairParams?.adrExhaustionRatio || 1.0);
    const strongMomentum = Number(analysis.adx?.value) >= 30 && Number(analysis.volumeAnalysis?.rvol) >= 1.4;
    const effectiveMaxAdr = (instrumentMeta.isJpyPair && strongMomentum) ? maxAdr + 0.15 : maxAdr;

    if (analysis.adrAnalysis.usedRatio >= effectiveMaxAdr && !hasSweep) {
      const lastP = Number(analysis.lastPrice);
      const tHigh = Number(analysis.adrAnalysis.todayHigh);
      const tLow = Number(analysis.adrAnalysis.todayLow);
      const daySpan = Math.max(tHigh - tLow, 1e-9);
      const posInDay = (lastP - tLow) / daySpan;
      if (analysis.adrAnalysis.usedRatio >= 1.08 || (dir === 'BUY' && posInDay > 0.60) || (dir === 'SELL' && posInDay < 0.40)) {
        return {
          aligned: false,
          direction: null,
          reason: 'ADR_EXHAUSTED',
          detail: `ADR ${instrumentMeta.symbol} sudah terpakai ${Math.round(analysis.adrAnalysis.usedRatio * 100)}% (batas ${Math.round(effectiveMaxAdr * 100)}%)`,
          scores,
          minScore
        };
      }
    }
    return null;
  };

  const isFreshNyOrb = Boolean(analysis.nyCashOrb?.active && Number(analysis.volumeAnalysis?.rvol ?? 1.2) >= 1.2);

  if (totalScore >= buyThreshold) {
    if (!isFreshNyOrb && (analysis.vwapAnalysis?.overbought2Sd || analysis.vwapAnalysis?.position === 'ABOVE_UPPER_2SD')) {
      return {
        aligned: false,
        direction: null,
        reason: 'VWAP_OVEREXTENDED',
        detail: `Harga di atas VWAP +2 SD (${analysis.vwapAnalysis.upperBand2 ?? 'Overbought'}) — dilarang BUY di pucuk`,
        scores,
        minScore
      };
    }
    const htfBlock = checkForexHtfAlignment('BUY');
    if (htfBlock) return htfBlock;
    const adrBlock = checkAdrExhaustion('BUY');
    if (adrBlock) return adrBlock;
    return { aligned: true, direction: 'BUY', reason: 'KONFIRM_BUY', strategyArchetype, detail: ringkasan, scores, minScore };
  }

  if (totalScore <= -sellThreshold) {
    if (!isFreshNyOrb && (analysis.vwapAnalysis?.oversold2Sd || analysis.vwapAnalysis?.position === 'BELOW_LOWER_2SD')) {
      return {
        aligned: false,
        direction: null,
        reason: 'VWAP_OVEREXTENDED',
        detail: `Harga di bawah VWAP -2 SD (${analysis.vwapAnalysis.lowerBand2 ?? 'Oversold'}) — dilarang SELL di dasar`,
        scores,
        minScore
      };
    }
    const htfBlock = checkForexHtfAlignment('SELL');
    if (htfBlock) return htfBlock;
    const adrBlock = checkAdrExhaustion('SELL');
    if (adrBlock) return adrBlock;
    return { aligned: true, direction: 'SELL', reason: 'KONFIRM_SELL', strategyArchetype, detail: ringkasan, scores, minScore };
  }

  return {
    aligned: false,
    direction: null,
    reason: 'BELUM_KONFIRM',
    detail: `Butuh ${tf} >= +${buyThreshold} (BUY) atau <= -${sellThreshold} (SELL); sekarang ${ringkasan}`,
    scores,
    minScore
  };
}

export function snapTakeProfitToLiquidity({ rawTpPrice, entry, risk, isBuy, minR, instrumentMeta, pairParams, analysis }) {
  const digits = instrumentMeta?.digits ?? 2;
  if ((!instrumentMeta?.isForex && !instrumentMeta?.isIndex) || !(risk > 0)) {
    return roundDigits(rawTpPrice, digits);
  }

  const frontRunBuffer = instrumentMeta.pipSize * (instrumentMeta.isIndex ? 5.0 : 2.5);
  const maxSnapBack = risk * 0.35;
  const walls = [];

  if (isBuy && Number.isFinite(analysis?.adrAnalysis?.pdh)) walls.push(Number(analysis.adrAnalysis.pdh));
  if (!isBuy && Number.isFinite(analysis?.adrAnalysis?.pdl)) walls.push(Number(analysis.adrAnalysis.pdl));

  if (isBuy && Array.isArray(analysis?.levels?.resistances)) {
    for (const r of analysis.levels.resistances) if (Number.isFinite(Number(r))) walls.push(Number(r));
  }
  if (!isBuy && Array.isArray(analysis?.levels?.supports)) {
    for (const s of analysis.levels.supports) if (Number.isFinite(Number(s))) walls.push(Number(s));
  }

  const step = Number(pairParams?.roundNumberStep || 0);
  if (step > 0) {
    if (isBuy) {
      const nextRound = Math.ceil((entry + instrumentMeta.pipSize * 5) / step) * step;
      if (nextRound > entry) walls.push(nextRound);
      if (nextRound + step > entry) walls.push(nextRound + step);
    } else {
      const prevRound = Math.floor((entry - instrumentMeta.pipSize * 5) / step) * step;
      if (prevRound < entry) walls.push(prevRound);
      if (prevRound - step < entry) walls.push(prevRound - step);
    }
  }

  let bestTp = rawTpPrice;
  for (const w of walls) {
    if (isBuy) {
      const overshoot = rawTpPrice - w;
      if (w > entry && overshoot >= -frontRunBuffer && overshoot <= maxSnapBack) {
        const candidate = w - frontRunBuffer;
        const candidateR = (candidate - entry) / risk;
        if (candidateR >= minR && candidate < bestTp) {
          bestTp = candidate;
        }
      }
    } else {
      const overshoot = w - rawTpPrice;
      if (w < entry && overshoot >= -frontRunBuffer && overshoot <= maxSnapBack) {
        const candidate = w + frontRunBuffer;
        const candidateR = (entry - candidate) / risk;
        if (candidateR >= minR && candidate > bestTp) {
          bestTp = candidate;
        }
      }
    }
  }

  return roundDigits(bestTp, digits);
}

export function buildPlanForInstrument({ analysis, direction, instrumentMeta, pairParams, entryPriceOverride = null }) {
  if (!analysis || analysis.error) return null;
  const digits = instrumentMeta?.digits ?? 2;
  const rPrice = (n) => roundDigits(n, digits);
  const isBuy = direction === 'BUY';

  const entry = rPrice(Number(entryPriceOverride) || Number(analysis.lastPrice));
  if (!Number.isFinite(entry) || entry <= 0) return null;

  const effectiveSlMult = Number(pairParams?.slAtrMultiplier ?? 1.8);
  const atrM15 = Number(analysis.atr) > 0 ? Number(analysis.atr) : null;
  const atrHtf = Number(analysis.htfAnchor?.htfAtr) > 0 ? Number(analysis.htfAnchor.htfAtr) : null;
  const minFloorPrice = (instrumentMeta.isForex || instrumentMeta.isIndex) && Number(pairParams?.minSlPips) > 0
    ? Number(pairParams.minSlPips) * instrumentMeta.pipSize
    : 0;

  const atrBasedBuffer = atrM15
    ? Math.max(atrM15 * effectiveSlMult, (atrHtf || 0) * 0.85)
    : (atrHtf ? atrHtf * 0.85 : null);

  const effectiveBuffer = atrBasedBuffer != null
    ? Math.max(atrBasedBuffer, minFloorPrice)
    : (minFloorPrice > 0 ? minFloorPrice : null);

  let stopLoss = Number(analysis.plan?.stopLoss);
  const strategyArchetype = 'REGIME_CONFLUENCE';

  const stopOnWrongSide = isBuy ? !(stopLoss < entry) : !(stopLoss > entry);
  const minSafeDistance = Math.max(atrM15 ? atrM15 * 1.15 : 0, minFloorPrice);
  const stopTooTight = Number.isFinite(stopLoss) && Math.abs(entry - stopLoss) < minSafeDistance;
  const hasMaxSlCap = Number.isFinite(Number(pairParams?.maxSlAtrMultiplier)) && Number(pairParams.maxSlAtrMultiplier) > 0;
  const maxSafeDistance = hasMaxSlCap && effectiveBuffer
    ? Math.max(effectiveBuffer * 1.35, atrM15 ? atrM15 * Number(pairParams.maxSlAtrMultiplier) : effectiveBuffer * 1.35)
    : Infinity;
  const stopTooWide = hasMaxSlCap && Number.isFinite(stopLoss) && Math.abs(entry - stopLoss) > maxSafeDistance;

  if (!Number.isFinite(stopLoss) || stopOnWrongSide || stopTooTight || stopTooWide) {
    if (!effectiveBuffer) return null;
    const clampedDist = stopTooWide ? maxSafeDistance : effectiveBuffer;
    stopLoss = isBuy ? entry - clampedDist : entry + clampedDist;
  }

  const typicalSpreadPips = Number(
    instrumentMeta?.spreadPips ??
    instrumentMeta?.typicalSpreadPips ??
    instrumentMeta?.medianSpreadPips ??
    0
  );
  if (Number.isFinite(typicalSpreadPips) && typicalSpreadPips > 0 && Number(instrumentMeta?.pipSize) > 0) {
    const frictionFloorPrice = 18 * typicalSpreadPips * Number(instrumentMeta.pipSize);
    const currentDist = Math.abs(entry - stopLoss);
    if (currentDist < frictionFloorPrice) {
      const widenedDist = Math.min(frictionFloorPrice, Number.isFinite(maxSafeDistance) ? maxSafeDistance : frictionFloorPrice);
      stopLoss = isBuy ? entry - widenedDist : entry + widenedDist;
    }
  }

  const roundedStop = rPrice(stopLoss);
  const risk = Math.abs(entry - roundedStop);
  if (!(risk > 0)) return null;

  const multipliers = Array.isArray(pairParams?.tpMultipliers) && pairParams.tpMultipliers.length === 3
    ? pairParams.tpMultipliers
    : DEFAULT_TP_MULTIPLIERS;

  const rawAt = (rr) => (isBuy ? entry + risk * rr : entry - risk * rr);

  const tp1Price = rPrice(rawAt(multipliers[0]));
  const tp2Price = snapTakeProfitToLiquidity({
    rawTpPrice: rawAt(multipliers[1]),
    entry,
    risk,
    isBuy,
    minR: Math.max(1.15, multipliers[0] + 0.35),
    instrumentMeta,
    pairParams,
    analysis
  });
  const tp3Price = snapTakeProfitToLiquidity({
    rawTpPrice: rawAt(multipliers[2]),
    entry,
    risk,
    isBuy,
    minR: Math.max(1.85, multipliers[1] + 0.4),
    instrumentMeta,
    pairParams,
    analysis
  });

  const tpPrices = [tp1Price, tp2Price, tp3Price];
  const takeProfits = tpPrices.map((price, idx) => {
    const actualR = instrumentMeta.isGold
      ? multipliers[idx]
      : Math.round((Math.abs(price - entry) / risk) * 100) / 100;
    const cleanR = Number.isInteger(actualR * 10) ? Number(actualR.toFixed(1)) : actualR;
    return {
      level: `TP${idx + 1}`,
      price,
      riskReward: `1:${cleanR}`,
      rMultiple: cleanR
    };
  });

  return {
    symbol: instrumentMeta.symbol,
    cluster: instrumentMeta.cluster,
    strategyArchetype,
    digits,
    direction,
    entry,
    stopLoss: roundedStop,
    riskUsd: rPrice(risk),
    takeProfits,
    trailingStep: rPrice(effectiveBuffer || risk)
  };
}

export function evaluateRoomToRunForInstrument({ plan, analysis, instrumentMeta }) {
  if (!plan || !Number.isFinite(Number(plan.entry)) || !analysis) {
    return { blocked: false, reason: 'CLEAR_ROOM_TO_RUN', detail: '', wall: null, roomToRunUsd: null, requiredTp1Usd: null };
  }

  const digits = instrumentMeta?.digits ?? 2;
  const rPrice = (n) => roundDigits(n, digits);
  const entry = Number(plan.entry);
  const isBuy = plan.direction === 'BUY';
  const tp1Price = Number(plan.takeProfits?.[0]?.price);
  const tp1Distance = Number.isFinite(tp1Price)
    ? Math.abs(tp1Price - entry)
    : Number(plan.riskUsd || 0) * DEFAULT_TP_MULTIPLIERS[0];

  if (!(tp1Distance > 0)) {
    return { blocked: false, reason: 'NO_TP1_DISTANCE', detail: '', wall: null, roomToRunUsd: null, requiredTp1Usd: null };
  }

  const candidateWalls = [];
  if (isBuy) {
    const bearOb = analysis.orderBlocks?.bearish;
    if (bearOb && !bearOb.mitigated && Number(bearOb.low) > entry) {
      candidateWalls.push({
        type: 'BEARISH_ORDER_BLOCK',
        price: rPrice(bearOb.low),
        distance: rPrice(Number(bearOb.low) - entry)
      });
    }
    if (analysis.marketStructure?.event !== 'BULLISH_BOS' && Array.isArray(analysis.levels?.resistances)) {
      for (const r of analysis.levels.resistances) {
        const rp = Number(r);
        if (Number.isFinite(rp) && rp > entry) {
          candidateWalls.push({
            type: 'SWING_RESISTANCE',
            price: rPrice(rp),
            distance: rPrice(rp - entry)
          });
        }
      }
    }
  } else {
    const bullOb = analysis.orderBlocks?.bullish;
    if (bullOb && !bullOb.mitigated && Number(bullOb.high) < entry) {
      candidateWalls.push({
        type: 'BULLISH_ORDER_BLOCK',
        price: rPrice(bullOb.high),
        distance: rPrice(entry - Number(bullOb.high))
      });
    }
    if (analysis.marketStructure?.event !== 'BEARISH_BOS' && Array.isArray(analysis.levels?.supports)) {
      for (const s of analysis.levels.supports) {
        const sp = Number(s);
        if (Number.isFinite(sp) && sp < entry) {
          candidateWalls.push({
            type: 'SWING_SUPPORT',
            price: rPrice(sp),
            distance: rPrice(entry - sp)
          });
        }
      }
    }
  }

  if (!candidateWalls.length) {
    return { blocked: false, reason: 'CLEAR_ROOM_TO_RUN', detail: '', wall: null, roomToRunUsd: null, requiredTp1Usd: rPrice(tp1Distance) };
  }

  candidateWalls.sort((a, b) => a.distance - b.distance);
  const nearest = candidateWalls[0];

  if (nearest.distance < tp1Distance) {
    return {
      blocked: true,
      reason: 'BLOCKED_BY_OPPOSING_ZONE',
      detail: `Ruang gerak menuju ${nearest.type} (${nearest.price}) kurang dari jarak menuju TP1`,
      wall: nearest,
      roomToRunUsd: nearest.distance,
      requiredTp1Usd: rPrice(tp1Distance)
    };
  }

  return {
    blocked: false,
    reason: 'CLEAR_ROOM_TO_RUN',
    detail: `Ruang gerak bersih ${nearest.distance} >= TP1 ${rPrice(tp1Distance)}`,
    wall: nearest,
    roomToRunUsd: nearest.distance,
    requiredTp1Usd: rPrice(tp1Distance)
  };
}

export function computeCurrencyStrengthMatrix(analysesBySymbol = {}, instrumentsBySymbol = {}) {
  const sums = {};
  const counts = {};
  const add = (ccy, val) => {
    sums[ccy] = (sums[ccy] || 0) + val;
    counts[ccy] = (counts[ccy] || 0) + 1;
  };

  let jpyBullPairs = 0;
  let jpyBearPairs = 0;
  let jpyObserved = 0;
  let usdStrongPairs = 0;
  let usdWeakPairs = 0;
  let usdObserved = 0;

  for (const sym of FOREX_MATRIX_UNIVERSE) {
    const a = analysesBySymbol[sym];
    if (!a || a.error || !Number.isFinite(Number(a.totalScore))) continue;
    const meta = instrumentsBySymbol[sym] || {
      baseCurrency: sym.slice(0, 3),
      quoteCurrency: sym.slice(3, 6)
    };
    const sc = Number(a.totalScore);
    const htfSign = a.htfAnchor?.bias === 'BULLISH' ? 1.5 : (a.htfAnchor?.bias === 'BEARISH' ? -1.5 : 0);
    const composite = sc + htfSign;

    add(meta.baseCurrency, composite);
    add(meta.quoteCurrency, -composite);

    if (meta.quoteCurrency === 'JPY') {
      jpyObserved++;
      if (composite >= 1.5) jpyBullPairs++;
      else if (composite <= -1.5) jpyBearPairs++;
    }

    if (meta.baseCurrency === 'USD') {
      usdObserved++;
      if (composite >= 1.5) usdStrongPairs++;
      else if (composite <= -1.5) usdWeakPairs++;
    } else if (meta.quoteCurrency === 'USD') {
      usdObserved++;
      if (composite <= -1.5) usdStrongPairs++;
      else if (composite >= 1.5) usdWeakPairs++;
    }
  }

  const strengths = {};
  for (const [ccy, total] of Object.entries(sums)) {
    strengths[ccy] = Math.round((total / Math.max(counts[ccy], 1)) * 100) / 100;
  }

  return {
    strengths,
    jpyBreadth: { observed: jpyObserved, yenWeakCount: jpyBullPairs, yenStrongCount: jpyBearPairs },
    usdBreadth: { observed: usdObserved, usdStrongCount: usdStrongPairs, usdWeakCount: usdWeakPairs }
  };
}

export function evaluateCurrencyBreadthForInstrument({ instrumentMeta, direction, matrix, analysesBySymbol = {} }) {
  if (!instrumentMeta?.isForex || !matrix?.strengths) {
    return { allowed: true, reason: 'BREADTH_OK', detail: '' };
  }

  const isBuy = direction === 'BUY';
  const baseStr = matrix.strengths[instrumentMeta.baseCurrency];
  const quoteStr = matrix.strengths[instrumentMeta.quoteCurrency];

  if (Number.isFinite(baseStr) && Number.isFinite(quoteStr)) {
    const diff = isBuy ? (baseStr - quoteStr) : (quoteStr - baseStr);
    if (diff < -1.0) {
      return {
        allowed: false,
        reason: 'CURRENCY_TUG_OF_WAR',
        detail: `Kekuatan mata uang berlawanan (${instrumentMeta.baseCurrency}: ${baseStr} vs ${instrumentMeta.quoteCurrency}: ${quoteStr})`
      };
    }
  }

  if (instrumentMeta.isJpyPair && matrix.jpyBreadth?.observed >= 3) {
    if (isBuy && matrix.jpyBreadth.yenWeakCount < 2) {
      return {
        allowed: false,
        reason: 'JPY_BREADTH_WEAK',
        detail: `Pelemahan JPY belum merata lintas-pair (${matrix.jpyBreadth.yenWeakCount}/${matrix.jpyBreadth.observed} bullish)`
      };
    }
    if (!isBuy && matrix.jpyBreadth.yenStrongCount < 2) {
      return {
        allowed: false,
        reason: 'JPY_BREADTH_WEAK',
        detail: `Penguatan JPY belum merata lintas-pair (${matrix.jpyBreadth.yenStrongCount}/${matrix.jpyBreadth.observed} bearish)`
      };
    }
  }

  if (instrumentMeta.symbol === 'EURUSD' || instrumentMeta.symbol === 'USDCHF') {
    const mirrorSym = instrumentMeta.symbol === 'EURUSD' ? 'USDCHF' : 'EURUSD';
    const mirrorA = analysesBySymbol[mirrorSym];
    if (mirrorA && Number.isFinite(Number(mirrorA.totalScore))) {
      const mScore = Number(mirrorA.totalScore);
      if ((isBuy && mScore >= 4) || (!isBuy && mScore <= -4)) {
        return {
          allowed: false,
          reason: 'MIRROR_PAIR_DIVERGENCE',
          detail: `Anomali korelasi cermin: ${instrumentMeta.symbol} ${direction} tetapi ${mirrorSym} searah kuat (skor ${mScore >= 0 ? '+' : ''}${mScore})`
        };
      }
    }
  }

  return {
    allowed: true,
    reason: 'BREADTH_CONFIRMED',
    detail: Number.isFinite(baseStr) && Number.isFinite(quoteStr)
      ? `Strength ${instrumentMeta.baseCurrency} (${baseStr}) vs ${instrumentMeta.quoteCurrency} (${quoteStr})`
      : ''
  };
}

// ============================================================================
// 4. STRATEGY CONTRACT v1 ENTRYPOINT (PURE, SYNCHRONOUS, DETERMINISTIC)
// ============================================================================

export function evaluateSnapshotWithDiagnostics(snapshot, toolkit) {
  const instruments = snapshot?.instruments || {};
  const maType = snapshot?.maType || 'EMA';
  const baseMinScore = Number(snapshot?.baseMinScore ?? 5);
  const wibHour = snapshot?.clock?.wibHour;
  const wibWeekday = snapshot?.clock?.wibWeekday;
  const isAsiaSession = Number.isFinite(wibHour) && wibHour >= 5 && wibHour < 14;
  const rawUtcHour = Number(snapshot?.clock?.utcHour);
  const utcHour = Number.isFinite(rawUtcHour)
    ? rawUtcHour
    : (Number.isFinite(wibHour) ? ((wibHour - 7) % 24 + 24) % 24 : null);
  let sessionScoreSurcharge = 0;
  if (Number.isFinite(utcHour)) {
    if (utcHour >= 12 && utcHour < 16) {
      sessionScoreSurcharge = 0;
    } else if ((utcHour >= 7 && utcHour < 9) || (utcHour >= 0 && utcHour < 4)) {
      sessionScoreSurcharge = 2;
    } else {
      sessionScoreSurcharge = 1;
    }
  }

  // Step 1: Analyze all available instruments so cross-pair Currency Strength Matrix is populated
  const analysesBySymbol = {};
  for (const [sym, inst] of Object.entries(instruments)) {
    if (!inst || !Array.isArray(inst.closedCandles)) continue;
    analysesBySymbol[sym] = analyzeInstrument(inst.closedCandles, inst, toolkit, {
      timeframe: inst.signalTimeframe,
      maType,
      digits: inst.digits
    });
  }

  // Step 2: Cross-pair currency strength matrix across all observed FX instruments
  const currencyMatrix = computeCurrencyStrengthMatrix(analysesBySymbol, instruments);

  // Step 3: Evaluate each due instrument strictly deterministically
  const intents = [];
  const diagnosticsBySymbol = {};

  for (const [sym, inst] of Object.entries(instruments)) {
    if (!inst || inst.isDueForEntry === false) continue;

    const pairParams = getPairStrategyParams(sym, inst);
    const analysis = analysesBySymbol[sym];
    const pairBasePenalty = Number(pairParams.baseScorePenalty || 0);
    const asiaBaselinePenalty = isAsiaSession ? Number(pairParams.asiaScorePenalty || 0) : 0;
    const forexConfluenceSurcharge = inst.isForex ? 1 : 0;
    const effectiveMinScore = baseMinScore + pairBasePenalty + asiaBaselinePenalty + sessionScoreSurcharge + forexConfluenceSurcharge;

    const evaluation = evaluateConfluenceRules(analysis, inst, pairParams, {
      minScore: effectiveMinScore,
      weekday: wibWeekday,
      hourWib: wibHour
    });

    if (!evaluation.aligned) {
      diagnosticsBySymbol[sym] = {
        symbol: sym,
        timeframe: inst.signalTimeframe,
        aligned: false,
        effectiveMinScore,
        asiaBaselinePenalty,
        pairBasePenalty,
        analysis,
        evaluation,
        plan: null,
        roomToRun: null,
        currencyBreadth: null,
        rejectedReason: evaluation.reason,
        rejectedDetail: evaluation.detail
      };
      continue;
    }

    const plan = buildPlanForInstrument({
      analysis,
      direction: evaluation.direction,
      instrumentMeta: inst,
      pairParams,
      entryPriceOverride: inst.lastClosedPrice
    });

    if (!plan) {
      diagnosticsBySymbol[sym] = {
        symbol: sym,
        timeframe: inst.signalTimeframe,
        aligned: true,
        effectiveMinScore,
        asiaBaselinePenalty,
        pairBasePenalty,
        analysis,
        evaluation,
        plan: null,
        roomToRun: null,
        currencyBreadth: null,
        rejectedReason: 'RENCANA_TIDAK_TERSUSUN',
        rejectedDetail: 'Struktur harga dan ATR tidak cukup untuk menempatkan stop loss.'
      };
      continue;
    }

    // Volatility-Shock SL% Ceiling (strictly STATIONARY, scale-invariant)
    const slPctOfPrice = Math.abs(Number(plan.entry) - Number(plan.stopLoss)) / Math.max(Math.abs(Number(plan.entry)), 1e-9);
    const slPctCap = inst.isGold ? 0.0061 : (inst.isIndex ? 0.0056 : (inst.isForex ? 0.0052 : 0.0070));
    if (Number.isFinite(slPctOfPrice) && slPctOfPrice > slPctCap) {
      diagnosticsBySymbol[sym] = {
        symbol: sym,
        timeframe: inst.signalTimeframe,
        aligned: true,
        effectiveMinScore,
        asiaBaselinePenalty,
        pairBasePenalty,
        analysis,
        evaluation,
        plan,
        roomToRun: null,
        currencyBreadth: null,
        rejectedReason: 'VOLATILITY_SHOCK_SL_PCT_CAP',
        rejectedDetail: `Stop struktural ${(slPctOfPrice * 100).toFixed(3)}% dari harga melampaui batas kelas ${(slPctCap * 100).toFixed(2)}% — tahan sinyal saat ekspansi volatilitas`
      };
      continue;
    }

    // Adaptive Regime Compression/Chop Gate (strictly STATIONARY, stateless)
    const adaptive = (toolkit && typeof toolkit.classifyAdaptiveRegime === 'function')
      ? toolkit.classifyAdaptiveRegime(inst.closedCandles)
      : null;
    const adaptiveRegime = adaptive && adaptive.regime ? adaptive.regime : null;
    if (adaptiveRegime === 'MEAN_REVERT_CHOP' || adaptiveRegime === 'COMPRESSED_BREAKOUT') {
      diagnosticsBySymbol[sym] = {
        symbol: sym,
        timeframe: inst.signalTimeframe,
        aligned: true,
        effectiveMinScore,
        asiaBaselinePenalty,
        pairBasePenalty,
        analysis,
        evaluation,
        plan,
        roomToRun: null,
        currencyBreadth: null,
        rejectedReason: 'ADAPTIVE_REGIME_COMPRESSION_CHOP_BLOCK',
        rejectedDetail: `Rezim adaptif ${adaptiveRegime} (ER ${adaptive && adaptive.er != null ? adaptive.er : 'N/A'}, volPct ${adaptive && adaptive.volPercentile != null ? adaptive.volPercentile : 'N/A'}) tidak membawa ekspektansi positif — tahan sinyal`
      };
      continue;
    }

    const roomGuard = evaluateRoomToRunForInstrument({
      plan,
      analysis,
      instrumentMeta: inst
    });
    if (roomGuard.blocked) {
      diagnosticsBySymbol[sym] = {
        symbol: sym,
        timeframe: inst.signalTimeframe,
        aligned: true,
        effectiveMinScore,
        asiaBaselinePenalty,
        pairBasePenalty,
        analysis,
        evaluation,
        plan,
        roomToRun: roomGuard,
        currencyBreadth: null,
        rejectedReason: roomGuard.reason,
        rejectedDetail: roomGuard.detail
      };
      continue;
    }

    const breadth = evaluateCurrencyBreadthForInstrument({
      instrumentMeta: inst,
      direction: evaluation.direction,
      matrix: currencyMatrix,
      analysesBySymbol
    });
    if (!breadth.allowed) {
      diagnosticsBySymbol[sym] = {
        symbol: sym,
        timeframe: inst.signalTimeframe,
        aligned: true,
        effectiveMinScore,
        asiaBaselinePenalty,
        pairBasePenalty,
        analysis,
        evaluation,
        plan,
        roomToRun: roomGuard,
        currencyBreadth: breadth,
        rejectedReason: breadth.reason,
        rejectedDetail: breadth.detail
      };
      continue;
    }

    const rationaleTags = [
      plan.strategyArchetype,
      analysis.htfAnchor?.bias ? `HTF_${analysis.htfAnchor.bias}` : null,
      analysis.marketStructure?.event || null,
      analysis.regimePullback?.mode && analysis.regimePullback.mode !== 'NEUTRAL' ? analysis.regimePullback.mode : null,
      analysis.volumeAnalysis?.regime && analysis.volumeAnalysis.regime !== 'N/A' ? `VOL_${analysis.volumeAnalysis.regime}` : null
    ].filter(Boolean);

    const roomToRunRatio = roomGuard.roomToRunUsd == null
      ? 999
      : (Number(roomGuard.requiredTp1Usd) > 0 ? Number(roomGuard.roomToRunUsd) / Number(roomGuard.requiredTp1Usd) : 1);

    const intent = {
      strategyId: manifest.id,
      strategyVersion: manifest.version,
      symbol: sym,
      timeframe: inst.signalTimeframe,
      direction: evaluation.direction,
      confidenceScore: Math.abs(Number(analysis.totalScore)),
      rawScore: Number(analysis.totalScore),
      effectiveMinScore,
      archetype: plan.strategyArchetype,
      entryReferencePrice: plan.entry,
      stopLossPrice: plan.stopLoss,
      takeProfitPrices: [
        plan.takeProfits[0].price,
        plan.takeProfits[1].price,
        plan.takeProfits[2].price
      ],
      tpRMultiples: [
        plan.takeProfits[0].rMultiple,
        plan.takeProfits[1].rMultiple,
        plan.takeProfits[2].rMultiple
      ],
      trailStepPrice: plan.trailingStep,
      rvol: analysis.volumeAnalysis?.rvol ?? null,
      roomToRunDistance: roomGuard.roomToRunUsd ?? null,
      requiredTp1Distance: roomGuard.requiredTp1Usd ?? null,
      roomToRunRatio,
      rationaleTags
    };

    intents.push(intent);
    diagnosticsBySymbol[sym] = {
      symbol: sym,
      timeframe: inst.signalTimeframe,
      aligned: true,
      effectiveMinScore,
      asiaBaselinePenalty,
      pairBasePenalty,
      analysis,
      evaluation,
      plan,
      roomToRun: roomGuard,
      currencyBreadth: breadth,
      intent,
      rejectedReason: null,
      rejectedDetail: ''
    };
  }

  return {
    intents,
    analysesBySymbol,
    currencyMatrix,
    diagnosticsBySymbol
  };
}

/**
 * Pure `StrategyContract v1` entrypoint.
 * Strictly synchronous, zero imports, zero side effects, returns `StrategySignalIntent[]`.
 */
export function evaluateSnapshot(snapshot, toolkit) {
  return evaluateSnapshotWithDiagnostics(snapshot, toolkit).intents;
}

export default Object.freeze({
  manifest,
  DEFAULT_TP_MULTIPLIERS,
  PAIR_STRATEGY_PARAMS,
  getPairStrategyParams,
  scoreToSignal,
  detectLondonJudaskiss,
  detectNyCashOrb,
  evaluateRegimePullback,
  analyzeInstrument,
  evaluateConfluenceRules,
  snapTakeProfitToLiquidity,
  buildPlanForInstrument,
  evaluateRoomToRunForInstrument,
  computeCurrencyStrengthMatrix,
  evaluateCurrencyBreadthForInstrument,
  evaluateSnapshotWithDiagnostics,
  evaluateSnapshot
});
