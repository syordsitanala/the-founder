/**
 * ============================================================================
 * indicatorLibrary.js — Pure Deterministic Zero-I/O Technical Math Toolkit
 * ============================================================================
 * Phase 2 Hard Isolation Invariant:
 *   • ZERO `process.env` reads
 *   • ZERO filesystem, network, Firestore, or broker I/O
 *   • ZERO mutable module state and ZERO `Date.now()` / `Math.random()`
 *   • Accepts both normalized UTC candles (`timeUtcIso`) and legacy (`time`).
 *   • Injected as a deeply frozen `toolkit` argument into pure Strategy Modules
 *     so candidates require ZERO `import` statements.
 * ============================================================================
 */

import { roundPrice, priceDiffToPips } from '../config/instrumentSpecs.js';

function roundDigits(value, digits = 2) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

function candleTimeOf(c) {
  return c?.timeUtcIso || c?.time || null;
}

// ============================================================================
// 0. DETERMINISTIC TIMESTAMP HELPERS (DERIVED SOLELY FROM CANDLE ISO STRINGS)
// ============================================================================

const NY_INTL_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hour12: false
});

export function getNyPartsFromIso(isoStr) {
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return null;
  const parts = NY_INTL_FORMATTER.formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return {
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    weekday: get('weekday'),
    hour,
    minute,
    decimalHour: hour + minute / 60
  };
}

export function getWibPartsFromIso(isoStr) {
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return null;
  const wibDate = new Date(ms + 7 * 3600 * 1000);
  const hour = wibDate.getUTCHours();
  const minute = wibDate.getUTCMinutes();
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return {
    dateKey: wibDate.toISOString().slice(0, 10),
    weekday: weekdays[wibDate.getUTCDay()],
    hour,
    minute,
    decimalHour: hour + minute / 60
  };
}

// ============================================================================
// 1. MOVING AVERAGES
// ============================================================================

export function sma(values, period) {
  const out = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;

  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;

  const k = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];

  let prev = seed / period;
  out[period - 1] = prev;

  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function movingAverage(values, period, type = 'EMA') {
  return String(type).toUpperCase() === 'SMA' ? sma(values, period) : ema(values, period);
}

// ============================================================================
// 2. RSI (WILDER)
// ============================================================================

export function rsi(closes, period = 8) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const delta = closes[i] - closes[i - 1];
    if (delta >= 0) gainSum += delta;
    else lossSum -= delta;
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const delta = closes[i] - closes[i - 1];
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

// ============================================================================
// 3. TRUE RANGE, ATR, & ADX (WILDER)
// ============================================================================

function trueRangeSeries(candles) {
  const out = new Array(candles.length).fill(null);
  for (let i = 1; i < candles.length; i++) {
    const { high, low } = candles[i];
    const prevClose = candles[i - 1].close;
    out[i] = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
  }
  return out;
}

export function atr(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period + 1) return null;

  const tr = trueRangeSeries(candles);
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  let value = sum / period;

  for (let i = period + 1; i < candles.length; i++) {
    value = (value * (period - 1) + tr[i]) / period;
  }
  return value;
}

export function adx(candles, period = 14) {
  const empty = { adx: null, plusDI: null, minusDI: null, previousAdx: null };
  if (!Array.isArray(candles) || candles.length < period * 2 + 2) return empty;

  const tr = [];
  const plusDM = [];
  const minusDM = [];

  for (let i = 1; i < candles.length; i++) {
    const curr = candles[i];
    const prev = candles[i - 1];

    tr.push(Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prev.close),
      Math.abs(curr.low - prev.close)
    ));

    const upMove = curr.high - prev.high;
    const downMove = prev.low - curr.low;
    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }

  const smooth = (arr) => {
    const out = new Array(arr.length).fill(null);
    let total = 0;
    for (let i = 0; i < period; i++) total += arr[i];
    out[period - 1] = total;
    for (let i = period; i < arr.length; i++) {
      total = total - total / period + arr[i];
      out[i] = total;
    }
    return out;
  };

  const trS = smooth(tr);
  const plusS = smooth(plusDM);
  const minusS = smooth(minusDM);

  const plusDIs = new Array(tr.length).fill(null);
  const minusDIs = new Array(tr.length).fill(null);
  const dx = new Array(tr.length).fill(null);

  for (let i = period - 1; i < tr.length; i++) {
    if (!trS[i]) continue;
    const pdi = (100 * plusS[i]) / trS[i];
    const mdi = (100 * minusS[i]) / trS[i];
    plusDIs[i] = pdi;
    minusDIs[i] = mdi;
    const denom = pdi + mdi;
    dx[i] = denom === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / denom;
  }

  const firstDx = period - 1;
  const firstAdxIdx = firstDx + period - 1;
  if (firstAdxIdx >= dx.length) return empty;

  let dxSum = 0;
  for (let i = firstDx; i <= firstAdxIdx; i++) dxSum += dx[i];

  let adxValue = dxSum / period;
  let previousAdx = null;

  for (let i = firstAdxIdx + 1; i < dx.length; i++) {
    previousAdx = adxValue;
    adxValue = (adxValue * (period - 1) + dx[i]) / period;
  }

  const last = tr.length - 1;
  return {
    adx: adxValue,
    plusDI: plusDIs[last],
    minusDI: minusDIs[last],
    previousAdx
  };
}

// ============================================================================
// 4. SWING STRUCTURE & FIBONACCI
// ============================================================================

export function findSwings(candles, lookback = 5) {
  const highs = [];
  const lows = [];

  for (let i = lookback; i < candles.length - lookback; i++) {
    let isHigh = true;
    let isLow = true;

    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      if (candles[j].high >= candles[i].high) isHigh = false;
      if (candles[j].low <= candles[i].low) isLow = false;
      if (!isHigh && !isLow) break;
    }

    const t = candleTimeOf(candles[i]);
    if (isHigh) highs.push({ index: i, price: candles[i].high, time: t });
    if (isLow) lows.push({ index: i, price: candles[i].low, time: t });
  }

  return { highs, lows };
}

export function fibonacciRetracement(swings, lastPrice, candles = null) {
  let lastHigh = swings.highs[swings.highs.length - 1];
  let lastLow = swings.lows[swings.lows.length - 1];

  if ((!lastHigh || !lastLow) && Array.isArray(candles) && candles.length) {
    if (!lastHigh) {
      let best = 0;
      for (let i = 1; i < candles.length; i++) {
        if (candles[i].high > candles[best].high) best = i;
      }
      lastHigh = { index: best, price: candles[best].high, time: candleTimeOf(candles[best]) };
    }
    if (!lastLow) {
      let best = 0;
      for (let i = 1; i < candles.length; i++) {
        if (candles[i].low < candles[best].low) best = i;
      }
      lastLow = { index: best, price: candles[best].low, time: candleTimeOf(candles[best]) };
    }
  }

  if (!lastHigh || !lastLow) return null;

  const range = lastHigh.price - lastLow.price;
  if (range <= 0) return null;

  const direction = lastHigh.index > lastLow.index ? 'UP' : 'DOWN';
  const ratios = [0, 0.236, 0.382, 0.5, 0.618, 0.705, 0.786, 1];

  const levels = {};
  for (const r of ratios) {
    levels[r.toFixed(3)] = direction === 'UP'
      ? lastHigh.price - range * r
      : lastLow.price + range * r;
  }

  const extensions = {
    '1.272': direction === 'UP' ? lastHigh.price + range * 0.272 : lastLow.price - range * 0.272,
    '1.618': direction === 'UP' ? lastHigh.price + range * 0.618 : lastLow.price - range * 0.618
  };

  const gpA = levels['0.618'];
  const gpB = levels['0.705'];
  const goldenPocket = { from: Math.min(gpA, gpB), to: Math.max(gpA, gpB) };
  const inGoldenPocket = lastPrice >= goldenPocket.from && lastPrice <= goldenPocket.to;

  const retracedPct = direction === 'UP'
    ? ((lastHigh.price - lastPrice) / range) * 100
    : ((lastPrice - lastLow.price) / range) * 100;

  return {
    direction,
    swingHigh: { price: lastHigh.price, time: lastHigh.time },
    swingLow: { price: lastLow.price, time: lastLow.time },
    range,
    levels,
    extensions,
    goldenPocket,
    inGoldenPocket,
    retracedPct
  };
}

// ============================================================================
// 5. CANDLESTICK PATTERNS, ORDER BLOCKS, FVG, & RSI DIVERGENCE
// ============================================================================

export function detectCandlestickPatterns(candles, scan = 5) {
  const found = [];
  const n = candles.length;
  if (n < 4) return found;

  const bodyOf = (c) => Math.abs(c.close - c.open);
  const rangeOf = (c) => Math.max(c.high - c.low, 1e-9);
  const upperWick = (c) => c.high - Math.max(c.open, c.close);
  const lowerWick = (c) => c.low === undefined ? 0 : Math.min(c.open, c.close) - c.low;
  const isBull = (c) => c.close > c.open;
  const isBear = (c) => c.close < c.open;

  const start = Math.max(2, n - scan);

  for (let i = start; i < n; i++) {
    const c = candles[i];
    const p1 = candles[i - 1];
    const p2 = candles[i - 2];
    const barsAgo = n - 1 - i;
    const body = bodyOf(c);
    const range = rangeOf(c);

    if (body / range < 0.1) {
      found.push({ name: 'Doji', bias: 'NEUTRAL', barsAgo, strength: 1 });
    }
    if (body / range > 0.9) {
      found.push({
        name: isBull(c) ? 'Bullish Marubozu' : 'Bearish Marubozu',
        bias: isBull(c) ? 'BULLISH' : 'BEARISH',
        barsAgo,
        strength: 2
      });
    }
    if (body / range < 0.35) {
      const upperRatio = upperWick(c) / range;
      const lowerRatio = lowerWick(c) / range;

      if (lowerRatio > 0.6 && upperRatio < 0.15) {
        found.push({ name: 'Hammer / Bullish Pin Bar', bias: 'BULLISH', barsAgo, strength: 2 });
      }
      if (upperRatio > 0.6 && lowerRatio < 0.15) {
        found.push({ name: 'Shooting Star / Bearish Pin Bar', bias: 'BEARISH', barsAgo, strength: 2 });
      }
    }
    if (isBull(c) && isBear(p1) && c.close >= p1.open && c.open <= p1.close && body > bodyOf(p1)) {
      found.push({ name: 'Bullish Engulfing', bias: 'BULLISH', barsAgo, strength: 3 });
    }
    if (isBear(c) && isBull(p1) && c.close <= p1.open && c.open >= p1.close && body > bodyOf(p1)) {
      found.push({ name: 'Bearish Engulfing', bias: 'BEARISH', barsAgo, strength: 3 });
    }
    if (c.high < p1.high && c.low > p1.low) {
      found.push({ name: 'Inside Bar', bias: 'NEUTRAL', barsAgo, strength: 1 });
    }
    const smallMiddle = bodyOf(p1) < bodyOf(p2) * 0.5;
    if (isBear(p2) && smallMiddle && isBull(c) && c.close > (p2.open + p2.close) / 2) {
      found.push({ name: 'Morning Star', bias: 'BULLISH', barsAgo, strength: 3 });
    }
    if (isBull(p2) && smallMiddle && isBear(c) && c.close < (p2.open + p2.close) / 2) {
      found.push({ name: 'Evening Star', bias: 'BEARISH', barsAgo, strength: 3 });
    }
    const tol = range * 0.1;
    if (Math.abs(c.low - p1.low) < tol && isBear(p1) && isBull(c)) {
      found.push({ name: 'Tweezer Bottom', bias: 'BULLISH', barsAgo, strength: 2 });
    }
    if (Math.abs(c.high - p1.high) < tol && isBull(p1) && isBear(c)) {
      found.push({ name: 'Tweezer Top', bias: 'BEARISH', barsAgo, strength: 2 });
    }
  }

  return found.sort((a, b) => a.barsAgo - b.barsAgo || b.strength - a.strength);
}

export function detectOrderBlocks(candles, atrValue, maxLookback = 80) {
  const n = candles.length;
  const result = { bullish: null, bearish: null, fairValueGaps: [] };
  if (n < 10 || !atrValue) return result;

  const displacementMin = atrValue * 1.2;
  const scanFrom = Math.max(1, n - maxLookback);
  const lastPrice = candles[n - 1].close;

  for (let i = n - 3; i >= scanFrom; i--) {
    const ob = candles[i];
    const next = candles[i + 1];
    const nextRange = next.high - next.low;

    if (!result.bullish && ob.close < ob.open && next.close > ob.high && nextRange > displacementMin) {
      const zone = { low: ob.low, high: ob.high };
      let mitigated = false;
      for (let j = i + 2; j < n; j++) {
        if (candles[j].low <= zone.high) { mitigated = true; break; }
      }
      result.bullish = {
        ...zone,
        barsAgo: n - 1 - i,
        time: candleTimeOf(ob),
        mitigated,
        distancePct: ((lastPrice - zone.high) / lastPrice) * 100
      };
    }

    if (!result.bearish && ob.close > ob.open && next.close < ob.low && nextRange > displacementMin) {
      const zone = { low: ob.low, high: ob.high };
      let mitigated = false;
      for (let j = i + 2; j < n; j++) {
        if (candles[j].high >= zone.low) { mitigated = true; break; }
      }
      result.bearish = {
        ...zone,
        barsAgo: n - 1 - i,
        time: candleTimeOf(ob),
        mitigated,
        distancePct: ((zone.low - lastPrice) / lastPrice) * 100
      };
    }

    if (result.bullish && result.bearish) break;
  }

  for (let i = n - 2; i >= Math.max(1, n - 40); i--) {
    const prev = candles[i - 1];
    const next = candles[i + 1];

    if (prev.high < next.low) {
      result.fairValueGaps.push({ type: 'BULLISH', from: prev.high, to: next.low, barsAgo: n - 1 - i });
    } else if (prev.low > next.high) {
      result.fairValueGaps.push({ type: 'BEARISH', from: next.high, to: prev.low, barsAgo: n - 1 - i });
    }
    if (result.fairValueGaps.length >= 3) break;
  }

  return result;
}

export function detectRsiDivergence(swings, rsiSeries, digits = 2) {
  const pickRsi = (idx) => (idx < rsiSeries.length ? rsiSeries[idx] : null);

  const [h1, h2] = swings.highs.slice(-2);
  if (h1 && h2) {
    const r1 = pickRsi(h1.index);
    const r2 = pickRsi(h2.index);
    if (r1 != null && r2 != null && h2.price > h1.price && r2 < r1) {
      return {
        type: 'BEARISH_REGULAR',
        detail: `Harga higher high (${h1.price.toFixed(digits)} → ${h2.price.toFixed(digits)}) tetapi RSI lower high (${r1.toFixed(1)} → ${r2.toFixed(1)})`
      };
    }
  }

  const [l1, l2] = swings.lows.slice(-2);
  if (l1 && l2) {
    const r1 = pickRsi(l1.index);
    const r2 = pickRsi(l2.index);
    if (r1 != null && r2 != null && l2.price < l1.price && r2 > r1) {
      return {
        type: 'BULLISH_REGULAR',
        detail: `Harga lower low (${l1.price.toFixed(digits)} → ${l2.price.toFixed(digits)}) tetapi RSI higher low (${r1.toFixed(1)} → ${r2.toFixed(1)})`
      };
    }
  }

  return null;
}

// ============================================================================
// 6. HTF RESAMPLING, STRUCTURE, VOLUME, VWAP, CHOP, ADR, & SHOCKWAVE
// ============================================================================

export function synthesizeHtf(candles, maType = 'EMA', digits = 2, baseTimeframe = 'M15') {
  const empty = {
    bias: 'NEUTRAL',
    h4Bias: 'NEUTRAL',
    htfAtr: null,
    htfEma20: null,
    htfEma50: null,
    htfAdx: null,
    h4Ema20: null,
    h4Adx: null,
    barsCount: 0,
    h4BarsCount: 0
  };
  if (!Array.isArray(candles) || candles.length < 80) return empty;

  const isH1Base = String(baseTimeframe || 'M15').toUpperCase() === 'H1';
  const buckets = new Map();
  const macroBuckets = new Map();

  for (let idx = 0; idx < candles.length; idx++) {
    const c = candles[idx];
    const tStr = candleTimeOf(c);
    let primaryKey;
    let macroKey;

    if (isH1Base) {
      if (typeof tStr === 'string' && tStr.length >= 13) {
        const dayPart = tStr.slice(0, 10);
        const hr = Number(tStr.slice(11, 13));
        const h4Block = Number.isFinite(hr) ? Math.floor(hr / 4) * 4 : 0;
        primaryKey = `${dayPart}T${String(h4Block).padStart(2, '0')}`;
        macroKey = dayPart;
      } else {
        primaryKey = `h4_${Math.floor(idx / 4)}`;
        macroKey = `d1_${Math.floor(idx / 24)}`;
      }
    } else {
      primaryKey = typeof tStr === 'string' && tStr.length >= 13
        ? tStr.slice(0, 13)
        : `idx_${Math.floor(idx / 4)}`;
      if (typeof tStr === 'string' && tStr.length >= 13) {
        const dayPart = tStr.slice(0, 10);
        const hr = Number(tStr.slice(11, 13));
        const h4Block = Number.isFinite(hr) ? Math.floor(hr / 4) * 4 : 0;
        macroKey = `${dayPart}T${String(h4Block).padStart(2, '0')}`;
      } else {
        macroKey = `h4_${Math.floor(idx / 16)}`;
      }
    }

    if (!buckets.has(primaryKey)) {
      buckets.set(primaryKey, {
        time: primaryKey.length === 13 ? `${primaryKey}:00:00.000Z` : `${primaryKey}T00:00:00.000Z`,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: Number(c.volume || 0)
      });
    } else {
      const b = buckets.get(primaryKey);
      if (c.high > b.high) b.high = c.high;
      if (c.low < b.low) b.low = c.low;
      b.close = c.close;
      b.volume += Number(c.volume || 0);
    }

    if (!macroBuckets.has(macroKey)) {
      macroBuckets.set(macroKey, {
        time: macroKey.length === 10 ? `${macroKey}T00:00:00.000Z` : `${macroKey}:00:00.000Z`,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: Number(c.volume || 0)
      });
    } else {
      const b4 = macroBuckets.get(macroKey);
      if (c.high > b4.high) b4.high = c.high;
      if (c.low < b4.low) b4.low = c.low;
      b4.close = c.close;
      b4.volume += Number(c.volume || 0);
    }
  }

  const htfCandles = Array.from(buckets.values());
  if (htfCandles.length < 25) return empty;

  const htfCloses = htfCandles.map((c) => c.close);
  const n = htfCandles.length;
  const lastClose = htfCloses[n - 1];
  const ema20Arr = movingAverage(htfCloses, 20, maType);
  const slowPeriod = n >= 50 ? 50 : Math.max(25, n - 2);
  const ema50Arr = movingAverage(htfCloses, slowPeriod, maType);
  const htfEma20 = ema20Arr[n - 1];
  const htfEma50 = ema50Arr[n - 1];
  const htfAtrVal = atr(htfCandles, 14);
  const htfAdxObj = adx(htfCandles, 14);

  let bias = 'NEUTRAL';
  if (htfEma20 != null && htfEma50 != null) {
    if (lastClose > htfEma20 && htfEma20 > htfEma50) bias = 'BULLISH';
    else if (lastClose < htfEma20 && htfEma20 < htfEma50) bias = 'BEARISH';
  }

  const h4Candles = Array.from(macroBuckets.values());
  let h4Bias = 'NEUTRAL';
  let h4Ema20 = null;
  let h4Adx = null;
  const minMacroBars = isH1Base ? 10 : 20;
  if (h4Candles.length >= minMacroBars) {
    const h4Closes = h4Candles.map((c) => c.close);
    const fastP = isH1Base ? 5 : 10;
    const slowP = isH1Base ? Math.min(12, h4Closes.length) : 20;
    const h4Ema10Arr = movingAverage(h4Closes, fastP, maType);
    const h4Ema20Arr = movingAverage(h4Closes, slowP, maType);
    const e10 = h4Ema10Arr[h4Closes.length - 1];
    const e20 = h4Ema20Arr[h4Closes.length - 1];
    h4Ema20 = e20;
    const h4AdxObj = adx(h4Candles, Math.min(7, Math.max(4, h4Candles.length - 3)));
    h4Adx = h4AdxObj.adx == null ? null : Math.round(h4AdxObj.adx * 10) / 10;
    if (e10 != null && e20 != null) {
      if (lastClose > e20 && e10 >= e20) h4Bias = 'BULLISH';
      else if (lastClose < e20 && e10 <= e20) h4Bias = 'BEARISH';
    }
  }

  return {
    bias,
    h4Bias,
    htfAtr: roundDigits(htfAtrVal, digits),
    htfEma20: roundDigits(htfEma20, digits),
    htfEma50: roundDigits(htfEma50, digits),
    htfAdx: htfAdxObj.adx == null ? null : Math.round(htfAdxObj.adx * 10) / 10,
    h4Ema20: roundDigits(h4Ema20, digits),
    h4Adx,
    barsCount: n,
    h4BarsCount: h4Candles.length
  };
}

export const synthesizeHtfFromM15 = synthesizeHtf;

export function detectMarketStructure(candles, swings, atrValue, digits = 2) {
  const neutral = { event: null, bias: 'NEUTRAL', score: 0, detail: null };
  if (!Array.isArray(candles) || candles.length < 15 || !swings) return neutral;

  const n = candles.length;
  const recentHighs = swings.highs.filter((h) => h.index < n - 2).slice(-3);
  const recentLows = swings.lows.filter((l) => l.index < n - 2).slice(-3);
  const lastSwingHigh = recentHighs[recentHighs.length - 1];
  const lastSwingLow = recentLows[recentLows.length - 1];
  const tol = (atrValue || 1) * 1.2;

  for (let i = n - 1; i >= Math.max(0, n - 3); i--) {
    const c = candles[i];
    if (lastSwingLow && c.low < lastSwingLow.price && (lastSwingLow.price - c.low) <= tol && c.close > lastSwingLow.price) {
      return {
        event: 'BULLISH_LIQUIDITY_SWEEP',
        bias: 'BULLISH',
        score: 2,
        detail: `Stop-hunt di bawah swing low ${lastSwingLow.price.toFixed(digits)} (low ${c.low.toFixed(digits)}) lalu ditutup kembali di ${c.close.toFixed(digits)}`
      };
    }
    if (lastSwingHigh && c.high > lastSwingHigh.price && (c.high - lastSwingHigh.price) <= tol && c.close < lastSwingHigh.price) {
      return {
        event: 'BEARISH_LIQUIDITY_SWEEP',
        bias: 'BEARISH',
        score: -2,
        detail: `Stop-hunt di atas swing high ${lastSwingHigh.price.toFixed(digits)} (high ${c.high.toFixed(digits)}) lalu ditutup kembali di ${c.close.toFixed(digits)}`
      };
    }
  }

  const last = candles[n - 1];
  const prev = candles[n - 2];
  if (lastSwingHigh && last.close > lastSwingHigh.price && prev.close <= lastSwingHigh.price) {
    return {
      event: 'BULLISH_BOS',
      bias: 'BULLISH',
      score: 1,
      detail: `Break of Structure (BOS) menembus swing high ${lastSwingHigh.price.toFixed(digits)}`
    };
  }
  if (lastSwingLow && last.close < lastSwingLow.price && prev.close >= lastSwingLow.price) {
    return {
      event: 'BEARISH_BOS',
      bias: 'BEARISH',
      score: -1,
      detail: `Break of Structure (BOS) menembus swing low ${lastSwingLow.price.toFixed(digits)}`
    };
  }

  return neutral;
}

export function analyzeTickVolume(candles, period = 20) {
  if (!Array.isArray(candles) || candles.length < period + 1) {
    return { rvol: null, regime: 'N/A', score: 0 };
  }
  const n = candles.length;
  const last = candles[n - 1];
  const lastVol = Number(last.volume || 0);
  if (!(lastVol > 0)) return { rvol: null, regime: 'N/A', score: 0 };

  let sum = 0;
  let count = 0;
  for (let i = n - 1 - period; i < n - 1; i++) {
    const v = Number(candles[i]?.volume || 0);
    if (v > 0) { sum += v; count++; }
  }
  if (!count || sum === 0) return { rvol: null, regime: 'N/A', score: 0 };

  const avg = sum / count;
  const rvol = Math.round((lastVol / avg) * 100) / 100;
  const body = last.close - last.open;
  const range = Math.max(last.high - last.low, 1e-9);
  const strongBody = Math.abs(body) / range >= 0.55;

  let regime = 'NORMAL';
  let score = 0;
  if (rvol >= 1.35) {
    regime = 'INSTITUTIONAL_PARTICIPATION';
    if (strongBody) score = body > 0 ? 1 : -1;
  } else if (rvol < 0.55) {
    regime = 'LOW_LIQUIDITY';
  }

  return { rvol, regime, score };
}

export function analyzeSessionAndExtension(candles, ma50, atrValue) {
  const n = candles?.length || 0;
  const last = n ? candles[n - 1] : null;
  let hourWib = 14;
  const tStr = candleTimeOf(last);
  if (tStr) {
    const w = getWibPartsFromIso(tStr);
    if (w) hourWib = w.hour;
  }

  let session = 'ASIA_RANGE';
  let isKillzone = false;
  if (hourWib >= 14 && hourWib < 19) {
    session = 'LONDON_KILLZONE';
    isKillzone = true;
  } else if (hourWib >= 19 && hourWib <= 23) {
    session = 'LONDON_NY_OVERLAP';
    isKillzone = true;
  } else if (hourWib >= 0 && hourWib < 5) {
    session = 'NEWYORK_LATE';
  }

  if (!last || !atrValue || !(atrValue > 0)) {
    return { session, isKillzone, overextended: false, distanceAtr: null, lastBarAtr: null };
  }

  const lastRange = last.high - last.low;
  const lastBarAtr = Math.round((lastRange / atrValue) * 100) / 100;
  const distFromMa50 = ma50 != null ? Math.abs(last.close - ma50) : 0;
  const distanceAtr = ma50 != null ? Math.round((distFromMa50 / atrValue) * 100) / 100 : null;
  const overextended = lastBarAtr > 2.8 && (distanceAtr != null && distanceAtr > 3.0);

  return { session, isKillzone, overextended, distanceAtr, lastBarAtr };
}

export function calculateIntradayVwap(candles, digits = 2) {
  const empty = {
    vwap: null,
    sd: null,
    upperBand1: null,
    lowerBand1: null,
    upperBand2: null,
    lowerBand2: null,
    position: 'N/A',
    overbought2Sd: false,
    oversold2Sd: false,
    score: 0,
    barsUsed: 0
  };
  if (!Array.isArray(candles) || candles.length < 8) return empty;

  const n = candles.length;
  const last = candles[n - 1];
  const lastT = candleTimeOf(last);
  const lastDay = typeof lastT === 'string' && lastT.length >= 10 ? lastT.slice(0, 10) : null;

  let sessionCandles = lastDay
    ? candles.filter((c) => {
      const ts = candleTimeOf(c);
      return typeof ts === 'string' && ts.slice(0, 10) === lastDay;
    })
    : [];

  if (sessionCandles.length < 16) {
    sessionCandles = candles.slice(-Math.min(n, 32));
  }

  let sumPV = 0;
  let sumV = 0;
  const tps = [];
  const vols = [];

  for (const c of sessionCandles) {
    const tp = (Number(c.high) + Number(c.low) + Number(c.close)) / 3;
    const v = Number(c.volume) > 0 ? Number(c.volume) : 1;
    tps.push(tp);
    vols.push(v);
    sumPV += tp * v;
    sumV += v;
  }

  if (!(sumV > 0)) return empty;

  const vwap = sumPV / sumV;
  let sumVar = 0;
  for (let i = 0; i < tps.length; i++) {
    const diff = tps[i] - vwap;
    sumVar += vols[i] * diff * diff;
  }
  const sd = Math.sqrt(sumVar / sumV);

  const upperBand1 = vwap + sd;
  const lowerBand1 = vwap - sd;
  const upperBand2 = vwap + 2 * sd;
  const lowerBand2 = vwap - 2 * sd;

  const close = Number(last.close);
  const open = Number(last.open);
  const low = Number(last.low);
  const high = Number(last.high);

  const overbought2Sd = sd > 0 && close > upperBand2;
  const oversold2Sd = sd > 0 && close < lowerBand2;

  let position = 'AT_VWAP';
  if (overbought2Sd) position = 'ABOVE_UPPER_2SD';
  else if (oversold2Sd) position = 'BELOW_LOWER_2SD';
  else if (close >= vwap) position = 'ABOVE_VWAP';
  else position = 'BELOW_VWAP';

  const avgVol = sumV / sessionCandles.length;
  const lastVol = vols[vols.length - 1] || 0;
  const hasVolumeSupport = avgVol > 0 && lastVol >= avgVol * 1.05;

  let score = 0;
  if (overbought2Sd) {
    score = -1;
  } else if (oversold2Sd) {
    score = 1;
  } else if (sd > 0) {
    const nearAboveVwap = close > vwap && close <= upperBand1 && (low <= vwap + sd * 0.35);
    const nearBelowVwap = close < vwap && close >= lowerBand1 && (high >= vwap - sd * 0.35);

    if (nearAboveVwap && close > open && hasVolumeSupport) score = 2;
    else if (close > vwap && close <= upperBand1 && close > open && hasVolumeSupport) score = 1;
    else if (nearBelowVwap && close < open && hasVolumeSupport) score = -2;
    else if (close < vwap && close >= lowerBand1 && close < open && hasVolumeSupport) score = -1;
  }

  const roundP = (v) => roundDigits(v, digits);
  return {
    vwap: roundP(vwap),
    sd: roundP(sd),
    upperBand1: roundP(upperBand1),
    lowerBand1: roundP(lowerBand1),
    upperBand2: roundP(upperBand2),
    lowerBand2: roundP(lowerBand2),
    position,
    overbought2Sd,
    oversold2Sd,
    score,
    barsUsed: sessionCandles.length
  };
}

export function choppinessIndex(candles, period = 14) {
  const threshold = 61.8;
  const empty = { value: null, period, isChoppy: false, regime: 'N/A', threshold };
  if (!Array.isArray(candles) || candles.length < period + 1 || period <= 1) return empty;

  const tr = trueRangeSeries(candles);
  const n = candles.length;
  let sumTr = 0;
  let maxHigh = -Infinity;
  let minLow = Infinity;

  for (let i = n - period; i < n; i++) {
    const trVal = Number(tr[i]);
    if (!Number.isFinite(trVal)) return empty;
    sumTr += trVal;
    if (candles[i].high > maxHigh) maxHigh = candles[i].high;
    if (candles[i].low < minLow) minLow = candles[i].low;
  }

  const hlRange = maxHigh - minLow;
  if (!(hlRange > 0) || !(sumTr > 0)) return empty;

  const raw = 100 * (Math.log10(sumTr / hlRange) / Math.log10(period));
  const clamped = Math.max(0, Math.min(100, raw));
  const value = Math.round(clamped * 10) / 10;
  const isChoppy = value > threshold;
  const regime = isChoppy ? 'CHOPPY_SIDEWAYS' : (value < 38.2 ? 'STRONG_TREND' : 'TRANSITION');

  return { value, period, isChoppy, regime, threshold };
}

export function analyzeDailyRangeAndLiquidity(candles, digits = 2) {
  const empty = {
    adr: null,
    todayRange: null,
    usedRatio: null,
    remainingRange: null,
    todayHigh: null,
    todayLow: null,
    pdh: null,
    pdl: null,
    asianHigh: null,
    asianLow: null,
    daysCount: 0
  };
  if (!Array.isArray(candles) || candles.length < 40) return empty;

  const dayMap = new Map();
  for (const c of candles) {
    const tStr = candleTimeOf(c);
    if (typeof tStr !== 'string' || tStr.length < 10) continue;
    const dKey = tStr.slice(0, 10);
    const hrUtc = Number(tStr.slice(11, 13));
    const hrWib = Number.isFinite(hrUtc) ? (hrUtc + 7) % 24 : null;

    if (!dayMap.has(dKey)) {
      dayMap.set(dKey, {
        date: dKey,
        high: c.high,
        low: c.low,
        asianHigh: hrWib !== null && hrWib >= 5 && hrWib < 14 ? c.high : -Infinity,
        asianLow: hrWib !== null && hrWib >= 5 && hrWib < 14 ? c.low : Infinity,
        bars: 1
      });
    } else {
      const rec = dayMap.get(dKey);
      if (c.high > rec.high) rec.high = c.high;
      if (c.low < rec.low) rec.low = c.low;
      if (hrWib !== null && hrWib >= 5 && hrWib < 14) {
        if (c.high > rec.asianHigh) rec.asianHigh = c.high;
        if (c.low < rec.asianLow) rec.asianLow = c.low;
      }
      rec.bars++;
    }
  }

  const days = Array.from(dayMap.values()).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (days.length < 2) return empty;

  const today = days[days.length - 1];
  const t0 = candleTimeOf(candles[0]);
  const t1 = candleTimeOf(candles[1]);
  const gapMs = candles.length >= 2 && t0 && t1 ? Math.abs(Date.parse(t1) - Date.parse(t0)) : 900000;
  const minBarsPerDay = gapMs >= 3000000 ? 10 : 24;
  const completedDays = days.slice(0, -1).filter((d) => d.bars >= minBarsPerDay);
  if (!completedDays.length) return empty;

  const prevDay = completedDays[completedDays.length - 1];
  const recentDays = completedDays.slice(-14);
  const adrRaw = recentDays.reduce((s, d) => s + (d.high - d.low), 0) / recentDays.length;
  const todayRangeRaw = today.high - today.low;
  const usedRatio = adrRaw > 0 ? Math.round((todayRangeRaw / adrRaw) * 100) / 100 : null;
  const remRaw = Math.max(0, adrRaw - todayRangeRaw);

  return {
    adr: roundDigits(adrRaw, digits),
    todayRange: roundDigits(todayRangeRaw, digits),
    usedRatio,
    remainingRange: roundDigits(remRaw, digits),
    todayHigh: roundDigits(today.high, digits),
    todayLow: roundDigits(today.low, digits),
    pdh: roundDigits(prevDay.high, digits),
    pdl: roundDigits(prevDay.low, digits),
    asianHigh: Number.isFinite(today.asianHigh) ? roundDigits(today.asianHigh, digits) : null,
    asianLow: Number.isFinite(today.asianLow) ? roundDigits(today.asianLow, digits) : null,
    daysCount: recentDays.length
  };
}

export function detectVolatilityShockwave(candles, atrValue, lookback = 8) {
  const calm = { active: false, maxBarAtr: 0, whipsawDetected: false, barsAgo: null, detail: null };
  if (!Array.isArray(candles) || candles.length < lookback + 2 || !(atrValue > 0)) return calm;

  const n = candles.length;
  let maxBarAtr = 0;
  let shockIdx = -1;
  let whipsaw = false;

  for (let i = n - lookback; i < n; i++) {
    const c = candles[i];
    const rng = c.high - c.low;
    const barAtr = rng / atrValue;
    if (barAtr > maxBarAtr) {
      maxBarAtr = barAtr;
      shockIdx = i;
    }
    const body = Math.abs(c.close - c.open);
    if (barAtr >= 3.2 && body / Math.max(rng, 1e-9) < 0.45) {
      whipsaw = true;
    }
    if (i > n - lookback && barAtr >= 2.6) {
      const prev = candles[i - 1];
      const prevAtr = (prev.high - prev.low) / atrValue;
      const opposite = (c.close - c.open) * (prev.close - prev.open) < 0;
      if (prevAtr >= 2.6 && opposite) whipsaw = true;
    }
  }

  const roundedMax = Math.round(maxBarAtr * 100) / 100;
  const active = maxBarAtr >= 4.0 || (maxBarAtr >= 3.2 && whipsaw);

  return {
    active,
    maxBarAtr: roundedMax,
    whipsawDetected: whipsaw,
    barsAgo: shockIdx >= 0 ? n - 1 - shockIdx : null,
    detail: active
      ? `Terdeteksi guncangan volatilitas ${roundedMax}x ATR (${n - 1 - shockIdx} bar lalu${whipsaw ? ', pola whipsaw/intervensi' : ''})`
      : null
  };
}

/**
 * Kaufman Efficiency Ratio (ER) in [0, 1] — strictly stateless & zero-lookahead.
 * Separates persistent directional trend (ER > 0.35-0.45) from noisy whipsaw (ER < 0.20).
 */
export function computeKaufmanER(candles, period = 14) {
  const p = Math.max(2, Math.floor(Number(period) || 14));
  if (!Array.isArray(candles) || candles.length < p + 1) return null;
  const n = candles.length;
  const startClose = Number(candles[n - 1 - p]?.close);
  const endClose = Number(candles[n - 1]?.close);
  if (!Number.isFinite(startClose) || !Number.isFinite(endClose)) return null;

  const direction = Math.abs(endClose - startClose);
  let volatility = 0;
  for (let i = n - p; i < n; i++) {
    const c1 = Number(candles[i]?.close);
    const c0 = Number(candles[i - 1]?.close);
    if (!Number.isFinite(c1) || !Number.isFinite(c0)) return null;
    volatility += Math.abs(c1 - c0);
  }
  if (!(volatility > 0)) return 0;
  const er = Math.max(0, Math.min(1, direction / volatility));
  return Math.round(er * 1000) / 1000;
}

/**
 * Scale-invariant rolling percentile rank in [0, 100] for the latest value
 * over the trailing `lookback` observations (mid-rank convention, zero lookahead).
 */
export function computeRollingPercentileRank(values, lookback = 100) {
  if (!Array.isArray(values) || values.length < 2) return null;
  const win = Math.max(2, Math.floor(Number(lookback) || 100));
  const slice = values.slice(-win).map(Number).filter((v) => Number.isFinite(v));
  if (slice.length < 2) return null;
  const current = slice[slice.length - 1];
  let less = 0;
  let equal = 0;
  for (let i = 0; i < slice.length; i++) {
    if (slice[i] < current) less++;
    else if (slice[i] === current) equal++;
  }
  const pct = ((less + 0.5 * equal) / slice.length) * 100;
  return Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10;
}

/**
 * Stateless Lo-MacKinlay Variance Ratio VR(q) over trailing `lookback` log returns.
 * Distinguishes persistent trend (VR > 1.05) from mean-reverting chop (VR < 0.90)
 * and random walk (~1.00), using only closed bars <= current index.
 */
export function computeVarianceRatioRegime(candles, q = 4, lookback = 48) {
  const stepQ = Math.max(2, Math.floor(Number(q) || 4));
  const m = Math.max(stepQ * 4, Math.floor(Number(lookback) || 48));
  const empty = { varianceRatio: null, q: stepQ, lookback: m, regime: 'INSUFFICIENT_DATA' };
  if (!Array.isArray(candles) || candles.length < m + 1) return empty;

  const n = candles.length;
  const startIdx = n - 1 - m;
  const logPrices = [];
  for (let i = startIdx; i < n; i++) {
    const c = Number(candles[i]?.close);
    if (!(c > 0)) return empty;
    logPrices.push(Math.log(c));
  }

  const r1 = [];
  let sum1 = 0;
  for (let i = 1; i < logPrices.length; i++) {
    const ret = logPrices[i] - logPrices[i - 1];
    r1.push(ret);
    sum1 += ret;
  }
  const mu = sum1 / r1.length;

  let ss1 = 0;
  for (let i = 0; i < r1.length; i++) {
    const d = r1[i] - mu;
    ss1 += d * d;
  }
  const var1 = r1.length > 1 ? ss1 / (r1.length - 1) : 0;
  if (!(var1 > 1e-18)) {
    return { varianceRatio: 1, q: stepQ, lookback: m, regime: 'RANDOM_WALK' };
  }

  const qCount = logPrices.length - stepQ;
  let ssQ = 0;
  for (let i = stepQ; i < logPrices.length; i++) {
    const retQ = logPrices[i] - logPrices[i - stepQ];
    const d = retQ - stepQ * mu;
    ssQ += d * d;
  }
  const denomFactor = Math.max(1, qCount * (1 - stepQ / m));
  const varQ = ssQ / denomFactor;
  const rawVr = varQ / (stepQ * var1);
  const vr = Math.round(Math.max(0, Math.min(5, rawVr)) * 1000) / 1000;
  const regime = vr > 1.05 ? 'PERSISTENT_TREND' : (vr < 0.90 ? 'MEAN_REVERT_CHOP' : 'RANDOM_WALK');

  return { varianceRatio: vr, q: stepQ, lookback: m, regime };
}

/**
 * Deterministic stateless adaptive market regime classifier combining Kaufman ER,
 * rolling scale-invariant ATR/price percentile, Lo-MacKinlay Variance Ratio,
 * Choppiness Index, and True-Range expansion ratio. Zero lookahead; zero mutable state.
 */
export function classifyAdaptiveRegime(candles, options = {}) {
  const erPeriod = Number(options.erPeriod) || 14;
  const volLookback = Number(options.volLookback) || 100;
  const vrQ = Number(options.vrQ) || 4;
  const vrLookback = Number(options.vrLookback) || 48;
  const shockVolPct = Number(options.shockVolPercentile) || 92;
  const shockVolRatio = Number(options.shockVolRatio) || 1.50;
  const shockBarAtr = Number(options.shockBarAtr) || 2.8;
  const chopErMax = Number(options.chopErMax) || 0.20;

  if (!Array.isArray(candles) || candles.length < 30) {
    return {
      regime: 'CLEAN_TREND',
      er: null,
      volPercentile: null,
      varianceRatio: null,
      chop: null,
      volRatio: null,
      barShockRatio: null,
      recommendedPosture: 'TREND_ACTIVE'
    };
  }

  const n = candles.length;
  const er = computeKaufmanER(candles, erPeriod);
  const vrRes = computeVarianceRatioRegime(candles, vrQ, vrLookback);
  const varianceRatio = vrRes.varianceRatio;
  const chopRes = choppinessIndex(candles, 14);
  const chop = chopRes.value;

  // Build rolling scale-invariant normalized Wilder ATR (ATR_14 / close) series
  // using only closed bars <= current index (zero lookahead, O(lookback)).
  const atrPeriod = 14;
  const tailStart = Math.max(0, n - (volLookback + atrPeriod + 20));
  const tailCandles = tailStart > 0 ? candles.slice(tailStart) : candles;
  const tr = trueRangeSeries(tailCandles);
  const normAtrSeries = [];
  if (tailCandles.length > atrPeriod) {
    let trSum = 0;
    for (let i = 1; i <= atrPeriod; i++) trSum += tr[i] || 0;
    let curAtr = trSum / atrPeriod;
    const c0 = Number(tailCandles[atrPeriod]?.close);
    if (Number.isFinite(curAtr) && curAtr > 0 && Number.isFinite(c0) && c0 > 0) {
      normAtrSeries.push(curAtr / c0);
    }
    for (let i = atrPeriod + 1; i < tailCandles.length; i++) {
      curAtr = (curAtr * (atrPeriod - 1) + (tr[i] || 0)) / atrPeriod;
      const cVal = Number(tailCandles[i]?.close);
      if (Number.isFinite(curAtr) && curAtr > 0 && Number.isFinite(cVal) && cVal > 0) {
        normAtrSeries.push(curAtr / cVal);
      }
    }
  }
  const volPercentile = computeRollingPercentileRank(normAtrSeries, volLookback);

  // Scale-invariant short (14) vs baseline (100) True Range expansion + bar shock
  const baseWin = Math.min(n - 1, volLookback);
  const shortWin = Math.min(baseWin, 14);
  let sumShortTr = 0;
  let sumBaseTr = 0;
  for (let i = n - baseWin; i < n; i++) {
    const c = candles[i];
    const prevC = candles[i - 1]?.close ?? c.open;
    const trVal = Math.max(
      Number(c.high) - Number(c.low),
      Math.abs(Number(c.high) - Number(prevC)),
      Math.abs(Number(c.low) - Number(prevC))
    );
    sumBaseTr += trVal;
    if (i >= n - shortWin) sumShortTr += trVal;
  }
  const shortTr = shortWin > 0 ? sumShortTr / shortWin : 0;
  const baseTr = baseWin > 0 ? sumBaseTr / baseWin : 0;
  const volRatio = baseTr > 0 ? Math.round((shortTr / baseTr) * 1000) / 1000 : null;
  const lastBar = candles[n - 1];
  const lastBarRng = Math.max(0, Number(lastBar.high) - Number(lastBar.low));
  const barShockRatio = shortTr > 0 ? Math.round((lastBarRng / shortTr) * 100) / 100 : null;

  let regime;
  let recommendedPosture;

  const isShock =
    (volPercentile !== null && volPercentile >= shockVolPct) ||
    (volRatio !== null && volRatio >= shockVolRatio) ||
    (barShockRatio !== null && barShockRatio >= shockBarAtr);

  const isMeanRevertChop =
    (er !== null && er < chopErMax) &&
    ((chop !== null && chop >= 52) || (varianceRatio !== null && varianceRatio < 0.90));

  const isCompressed =
    (volPercentile !== null && volPercentile <= 30) ||
    (volRatio !== null && volRatio < 0.85);

  if (isShock) {
    regime = 'VOLATILITY_SHOCK';
    recommendedPosture = 'STAND_DOWN';
  } else if (isMeanRevertChop) {
    regime = 'MEAN_REVERT_CHOP';
    recommendedPosture = 'STAND_DOWN';
  } else if (isCompressed) {
    regime = 'COMPRESSED_BREAKOUT';
    recommendedPosture = 'BREAKOUT_SELECTIVE';
  } else if (er !== null && er < 0.22 && chop !== null && chop > 50) {
    regime = 'MEAN_REVERT_CHOP';
    recommendedPosture = 'STAND_DOWN';
  } else {
    regime = 'CLEAN_TREND';
    recommendedPosture = 'TREND_ACTIVE';
  }

  return {
    regime,
    er,
    volPercentile,
    varianceRatio,
    chop,
    volRatio,
    barShockRatio,
    recommendedPosture
  };
}

export function createFrozenIndicatorToolkit() {
  return Object.freeze({
    sma,
    ema,
    movingAverage,
    rsi,
    atr,
    adx,
    findSwings,
    fibonacciRetracement,
    detectCandlestickPatterns,
    detectOrderBlocks,
    detectRsiDivergence,
    synthesizeHtf,
    synthesizeHtfFromM15,
    detectMarketStructure,
    analyzeTickVolume,
    analyzeSessionAndExtension,
    calculateIntradayVwap,
    choppinessIndex,
    analyzeDailyRangeAndLiquidity,
    detectVolatilityShockwave,
    computeKaufmanER,
    computeRollingPercentileRank,
    computeVarianceRatioRegime,
    classifyAdaptiveRegime,
    roundPrice,
    priceDiffToPips,
    getWibPartsFromIso,
    getNyPartsFromIso
  });
}

export { roundPrice, priceDiffToPips };

export default createFrozenIndicatorToolkit();
