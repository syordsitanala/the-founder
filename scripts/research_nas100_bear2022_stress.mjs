#!/usr/bin/env node
/**
 * ============================================================================
 * research_nas100_bear2022_stress.mjs
 * ============================================================================
 * Pure Offline Quantitative Stress Test for NAS100 Sleeve #2:
 *   • Real NATIVE Broker MT5 `NQ20R.GK` H1 History (2020-11 -> 2023-12)
 *     stitched bit-for-bit seamlessly with pre-Holdout `mt5_history_3y_mixed.json`
 *     (2023-12 -> 2026-04-23, strictly < 2026-04-24T00:00:00.000Z).
 *   • Step 2: 2022 Secular Bear Market (-33.14% / -37.07% peak-to-trough)
 *     Quarterly Forensics & Passive Guard Audit (`V1 — A2` vs `V3 — H` vs
 *     `V3b — H + Pure-H1 Passive Guard` + M15 Noise-Area Passive reference).
 *   • Step 3: Risk Calibration Sweep (0.35% / 0.40% / 0.45% / 0.60% <= locked
 *     0.60% riskKernel cap), 27-Grid 2021–2023 Bear Plateau, Capital/Lot Matrix,
 *     and Combined Portfolio Synergy vs. Gen-5 `fde8d623` (ex-NAS100).
 *   • Step 4: Strict 5-Gate Objective Go/No-Go Verdict + `assertNoHoldoutLeakage`.
 *
 * ZERO Holdout consumption; ZERO mutation of `evolution_registry.json` (9/10);
 * ZERO modification of locked Phase 1–2 files; ZERO synthetic candles.
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HARD_RISK_CONSTITUTION, extractClockParts } from '../src/core/riskKernel.js';
import { getInstrumentSpec } from '../src/config/instrumentSpecs.js';
import {
  PURGED_WFA_DEFAULTS,
  TIMEFRAME_MINUTES,
  normalizeHistoricalMt5DatasetToUtc,
  runStrategyBacktest
} from '../src/utils/quantValidationSuite.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const HIST_2123_PATH = path.join(ROOT, 'data', 'nas100_real_history_2021_2023.json');
const HIST_3Y_PATH = path.join(ROOT, 'data', 'mt5_history_3y_mixed.json');
const OUTPUT_JSON_PATH = path.join(ROOT, 'data', 'nas100_bear2022_stress_blinded.json');
const GEN5_STRATEGY_PATH = path.join(
  ROOT,
  'src',
  'strategies',
  'staging',
  'strat_regime_adaptive_2026_session_regime_combo_20bi_c2_k33f_c3_v1.5.0.strategy.js'
);

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const r3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;
const r4 = (n) => Math.round(Number(n || 0) * 10000) / 10000;

const t0 = Date.now();

// ============================================================================
// 1. LOAD, NORMALIZE, AUDIT & STITCH REAL NATIVE MT5 NQ20R.GK (2020-11 -> 2026-04-23)
// ============================================================================
const raw2123 = JSON.parse(fs.readFileSync(HIST_2123_PATH, 'utf8'));
const raw3y = JSON.parse(fs.readFileSync(HIST_3Y_PATH, 'utf8'));
const norm3yAll = normalizeHistoricalMt5DatasetToUtc(raw3y, { alreadyUtc: false });

// Derive canonical pre-cutoff WFA boundaries identical to Gen-5 (`phase4i`)
const warmupBars = PURGED_WFA_DEFAULTS.WARMUP_BARS;
let maxTfMin = 0;
let commonWarmupIso = null;
for (const d of norm3yAll.candlesBySymbol.values()) {
  if (d.candles.length <= warmupBars + 5) continue;
  const tfm = TIMEFRAME_MINUTES[d.timeframe] || 60;
  if (tfm > maxTfMin) maxTfMin = tfm;
  const wIso = d.candles[warmupBars].timeUtcIso;
  if (!commonWarmupIso || wIso > commonWarmupIso) commonWarmupIso = wIso;
}
const coarseSet = new Set();
for (const d of norm3yAll.candlesBySymbol.values()) {
  if (d.candles.length <= warmupBars + 5) continue;
  if ((TIMEFRAME_MINUTES[d.timeframe] || 60) !== maxTfMin) continue;
  for (let i = warmupBars; i < d.candles.length; i++) {
    const iso = d.candles[i].timeUtcIso;
    if (iso >= commonWarmupIso) coarseSet.add(iso);
  }
}
const coarseSorted = Array.from(coarseSet).sort();
const sealedTailLen = Math.floor(coarseSorted.length * PURGED_WFA_DEFAULTS.HOLDOUT_RATIO);
const sealedCutoffIdx = coarseSorted.length - sealedTailLen;
const canonicalCutoffIso = coarseSorted[sealedCutoffIdx]; // 2026-04-24T11:00:00.000Z
const preCutoffFloorIso = `${canonicalCutoffIso.slice(0, 10)}T00:00:00.000Z`; // 2026-04-24T00:00:00.000Z
const wfaUsableEndIdx = sealedCutoffIdx - PURGED_WFA_DEFAULTS.EMBARGO_BARS;
const canonicalWfaEndIso = coarseSorted[wfaUsableEndIdx]; // 2026-04-15T19:00:00.000Z

const minIsLen = Math.max(60, Math.floor(wfaUsableEndIdx * 0.28));
const oosStart0Idx = minIsLen + PURGED_WFA_DEFAULTS.EMBARGO_BARS;
const oosSliceLen = Math.floor((wfaUsableEndIdx - oosStart0Idx) / PURGED_WFA_DEFAULTS.FOLDS);
const WFA_FOLDS = [];
for (let f = 0; f < PURGED_WFA_DEFAULTS.FOLDS; f++) {
  const sIdx = oosStart0Idx + f * oosSliceLen;
  const eIdx = f === PURGED_WFA_DEFAULTS.FOLDS - 1 ? wfaUsableEndIdx : (sIdx + oosSliceLen);
  WFA_FOLDS.push({ fold: f + 1, startIso: coarseSorted[sIdx], endIso: coarseSorted[eIdx] });
}

// Normalize 2020-11 -> 2023-12 native H1
const norm2123H1 = normalizeHistoricalMt5DatasetToUtc({
  candlesBySymbol: { NAS100: raw2123.candlesByTimeframe.H1 },
  timeframesBySymbol: { NAS100: 'H1' }
}, { alreadyUtc: false }).candlesBySymbol.get('NAS100').candles;

// Normalize 2023-12 -> 2026-04-23 native M15 (strictly pre-cutoff) & resample to H1
const m15Pre3y = norm3yAll.candlesBySymbol.get('NAS100').candles.filter((c) => c.timeUtcIso < preCutoffFloorIso);
function resampleToBars(bars, minutes) {
  const stepMs = minutes * 60 * 1000;
  const out = [];
  let cur = null;
  for (const b of bars) {
    const t = Date.parse(b.timeUtcIso);
    const bucket = Math.floor(t / stepMs) * stepMs;
    if (!cur || cur.bucket !== bucket) {
      if (cur) out.push(cur);
      cur = {
        bucket,
        closeTimeMs: bucket + stepMs,
        timeUtcIso: new Date(bucket).toISOString(),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: Number(b.volume || 0)
      };
    } else {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += Number(b.volume || 0);
    }
  }
  if (cur) out.push(cur);
  return out;
}

const h1From3yM15 = resampleToBars(m15Pre3y, 60);
const h1Map3y = new Map(h1From3yM15.map((b) => [b.timeUtcIso, b]));

// Overlap & integrity audit
let badOhlc = 0;
let zeroVol = 0;
let bigWeekdayGaps = 0;
const ovA = [];
const ovB = [];
const ovAbsDiffs = [];
const ovRangeDiffBps = [];

for (let i = 0; i < norm2123H1.length; i++) {
  const b = norm2123H1[i];
  if (b.high < Math.max(b.open, b.close) - 1e-6 || b.low > Math.min(b.open, b.close) + 1e-6) badOhlc++;
  if (!(b.volume > 0)) zeroVol++;
  if (i > 0) {
    const dtHr = (Date.parse(b.timeUtcIso) - Date.parse(norm2123H1[i - 1].timeUtcIso)) / 3600000;
    const prevDow = new Date(norm2123H1[i - 1].timeUtcIso).getUTCDay();
    if (dtHr > 4 && prevDow !== 5 && prevDow !== 6) bigWeekdayGaps++;
  }
  const m = h1Map3y.get(b.timeUtcIso);
  if (m) {
    ovA.push(b.close);
    ovB.push(m.close);
    ovAbsDiffs.push(Math.abs(b.close - m.close));
    ovRangeDiffBps.push(Math.abs((b.high - b.low) / b.close - (m.high - m.low) / m.close) * 10000);
  }
}
ovAbsDiffs.sort((a, b) => a - b);
ovRangeDiffBps.sort((a, b) => a - b);

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 2) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    dx += (xs[i] - mx) ** 2;
    dy += (ys[i] - my) ** 2;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}

// Stitch seamless 5.3y native H1 series: 2020-11-01 -> 2023-12-03T22:00Z + 2023-12-03T23:00Z -> 2026-04-23T23:00Z
const first3yIso = h1From3yM15[0].timeUtcIso;
const h1Stitched = [
  ...norm2123H1
    .filter((b) => b.timeUtcIso < first3yIso)
    .map((b) => {
      const ms = Date.parse(b.timeUtcIso);
      return {
        bucket: ms,
        closeTimeMs: ms + 3600000,
        timeUtcIso: b.timeUtcIso,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: Number(b.volume || 0)
      };
    }),
  ...h1From3yM15
];
const h4Stitched = resampleToBars(h1Stitched, 240);

// Market regime audit by year
const marketYearlyStats = {};
for (const y of ['2021', '2022', '2023', '2024', '2025', '2026']) {
  const yb = h1Stitched.filter((b) => b.timeUtcIso.startsWith(y));
  if (!yb.length) continue;
  const o = yb[0].open;
  const c = yb[yb.length - 1].close;
  let pk = -Infinity, mdd = 0, hi = -Infinity, lo = Infinity;
  for (const b of yb) {
    if (b.high > hi) hi = b.high;
    if (b.low < lo) lo = b.low;
    if (b.high > pk) pk = b.high;
    mdd = Math.max(mdd, ((pk - b.low) / pk) * 100);
  }
  marketYearlyStats[y] = {
    h1Bars: yb.length,
    open: o,
    close: c,
    returnPct: r2(((c - o) / o) * 100),
    high: hi,
    low: lo,
    peakToTroughDdPct: r2(-mdd)
  };
}

const dataProvenanceAudit = {
  provenance: 'BROKER_MT5_NATIVE',
  brokerSymbol: raw2123.brokerSymbol || 'NQ20R.GK',
  canonicalSymbol: 'NAS100',
  m15Available2021to2023: raw2123.candlesByTimeframe.M15.length > 0,
  h12021to2023Slice: {
    startUtc: norm2123H1[0].timeUtcIso,
    endUtc: norm2123H1[norm2123H1.length - 1].timeUtcIso,
    totalBarsInclWarmup: norm2123H1.length,
    bars2021to2023: norm2123H1.filter((b) => b.timeUtcIso >= '2021-01-01T00:00:00.000Z').length,
    badOhlcBars: badOhlc,
    zeroVolumeBars: zeroVol,
    holidayWeekdayGapsGt4h: bigWeekdayGaps
  },
  overlapCrossCheckDec2023: {
    matchedH1Bars: ovA.length,
    closeCorrelation: Math.round(pearson(ovA, ovB) * 1e6) / 1e6,
    medianAbsPriceDiffPts: ovAbsDiffs.length ? ovAbsDiffs[Math.floor(ovAbsDiffs.length / 2)] : null,
    maxAbsPriceDiffPts: ovAbsDiffs.length ? ovAbsDiffs[ovAbsDiffs.length - 1] : null,
    medianRangeDiffBps: ovRangeDiffBps.length ? r3(ovRangeDiffBps[Math.floor(ovRangeDiffBps.length / 2)]) : null
  },
  stitched5ySeries: {
    startUtc: h1Stitched[0].timeUtcIso,
    endUtc: h1Stitched[h1Stitched.length - 1].timeUtcIso,
    totalH1Bars: h1Stitched.length,
    totalH4Bars: h4Stitched.length,
    wfaUsableEndUtc: canonicalWfaEndIso
  },
  marketYearlyStats
};

console.log('=== STEP 1: DATA PROVENANCE, INTEGRITY & OVERLAP AUDIT ===');
console.log(JSON.stringify(dataProvenanceAudit, null, 2));

// ============================================================================
// 2. CAUSAL INDICATORS ON UNIFIED 5.3-YEAR H1 + H4 SERIES
// ============================================================================
function atrArr(bars, period = 14) {
  const out = new Array(bars.length).fill(NaN);
  let sum = 0;
  for (let i = 1; i < bars.length; i++) {
    const tr = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - bars[i - 1].close),
      Math.abs(bars[i].low - bars[i - 1].close)
    );
    if (i <= period) {
      sum += tr;
      if (i === period) out[i] = sum / period;
    } else {
      out[i] = (out[i - 1] * (period - 1) + tr) / period;
    }
  }
  return out;
}

function emaArr(vals, period) {
  const out = new Array(vals.length).fill(NaN);
  const k = 2 / (period + 1);
  let s = 0;
  for (let i = 0; i < vals.length; i++) {
    if (i < period) {
      s += vals[i];
      if (i === period - 1) out[i] = s / period;
    } else {
      out[i] = vals[i] * k + out[i - 1] * (1 - k);
    }
  }
  return out;
}

function smaArr(vals, period) {
  const out = new Array(vals.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < vals.length; i++) {
    s += vals[i];
    if (i >= period) s -= vals[i - period];
    if (i >= period - 1) out[i] = s / period;
  }
  return out;
}

function rsiArr(closes, period = 2) {
  const out = new Array(closes.length).fill(NaN);
  let ag = 0, al = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    if (i <= period) {
      ag += g; al += l;
      if (i === period) {
        ag /= period; al /= period;
        out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
      }
    } else {
      ag = (ag * (period - 1) + g) / period;
      al = (al * (period - 1) + l) / period;
      out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    }
  }
  return out;
}

function zScoreArr(closes, period = 20) {
  const out = new Array(closes.length).fill(NaN);
  for (let i = period - 1; i < closes.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j];
    const mean = sum / period;
    let v = 0;
    for (let j = i - period + 1; j <= i; j++) v += (closes[j] - mean) ** 2;
    const sd = Math.sqrt(v / period);
    out[i] = sd > 0 ? (closes[i] - mean) / sd : 0;
  }
  return out;
}

function kaufmanErArr(closes, period = 14) {
  const out = new Array(closes.length).fill(0);
  for (let i = period; i < closes.length; i++) {
    let pl = 0;
    for (let k = i - period + 1; k <= i; k++) pl += Math.abs(closes[k] - closes[k - 1]);
    out[i] = pl > 0 ? Math.abs(closes[i] - closes[i - period]) / pl : 0;
  }
  return out;
}

const h1C = h1Stitched.map((b) => b.close);
const h1Atr14 = atrArr(h1Stitched, 14);
const h1Ema20 = emaArr(h1C, 20);
const h1Ema50 = emaArr(h1C, 50);
const h1Ema200 = emaArr(h1C, 200);
const h1Sma5 = smaArr(h1C, 5);
const h1Rsi2 = rsiArr(h1C, 2);
const h1Z20 = zScoreArr(h1C, 20);
const h1Er14 = kaufmanErArr(h1C, 14);
const h1UtcHours = h1Stitched.map((b) => Number(b.timeUtcIso.slice(11, 13)));
const h1UtcDates = h1Stitched.map((b) => b.timeUtcIso.slice(0, 10));

const h4C = h4Stitched.map((b) => b.close);
const h4Ema100 = emaArr(h4C, 100);
const h4Atr14 = atrArr(h4Stitched, 14);

// Strictly causal map: latest fully closed H4 bar whose closeTimeMs <= h1[i].closeTimeMs
const h1ToClosedH4 = new Array(h1Stitched.length).fill(-1);
{
  let j4 = 0;
  for (let i = 0; i < h1Stitched.length; i++) {
    const closeMs = h1Stitched[i].closeTimeMs;
    while (j4 + 1 < h4Stitched.length && h4Stitched[j4 + 1].closeTimeMs <= closeMs) j4++;
    if (h4Stitched[j4].closeTimeMs <= closeMs) h1ToClosedH4[i] = j4;
  }
}

// ============================================================================
// 3. EXACT BROKER .GK FRICTION & RISK KERNEL SIZING SIMULATOR (H1 TIMELINE)
// ============================================================================
const nasSpreadStats = norm3yAll.realTickSpreadStats?.NAS100 || raw3y.realTickSpreadStats?.NAS100 || {};
const nasPhys = getInstrumentSpec('NAS100');
const BASE_SPREAD_PTS = Number(nasSpreadStats.medianSpreadPips || nasPhys.typicalSpreadPips || 2.0);
const BASE_SLIPPAGE_SIDE_PTS = PURGED_WFA_DEFAULTS.DEFAULT_SLIPPAGE_PIPS * nasPhys.pipSize; // 0.30 pt/side
const COMM_PER_LOT_RT_USD = PURGED_WFA_DEFAULTS.COMMISSION_PER_LOT_RT_USD; // $7.00
const SWAP_PER_LOT_DAY_USD = PURGED_WFA_DEFAULTS.SWAP_PER_LOT_PER_DAY_USD; // $4.50 (3x Wed)
const PT_VAL_USD = HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.NAS100; // $20/point/1.00 lot

function quantizeLotToStep(rawLot, minLot, lotStep, maxLot) {
  const safeMin = Math.max(0.01, Number(minLot) || 0.10);
  const safeStep = Math.max(0.01, Number(lotStep) || 0.10);
  const safeMax = Math.max(safeMin, Number(maxLot) || 5.0);
  if (!(rawLot >= safeMin)) return safeMin;
  const steps = Math.floor((rawLot + 1e-9) / safeStep);
  const q = Math.round(steps * safeStep * 100) / 100;
  return Math.max(safeMin, Math.min(safeMax, q));
}

/**
 * Strictly honors HARD_RISK_CONSTITUTION ceilings:
 *   • targetRiskPct clamped <= 0.60% (never loosens locked cap)
 *   • rejects when actualRiskPct > 2.50% (MIN_LOT_HARD_RISK_CEILING_PCT)
 */
function sizeNas100TierB({ equityUsd, slDist, targetRiskPct = 0.60, minLot = 0.01, lotStep = 0.01 }) {
  if (!(slDist > 0) || !(equityUsd > 0)) return { allowed: false, reason: 'INVALID_INPUT' };
  const clampedTarget = Math.min(Number(targetRiskPct), HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT);
  const riskPerLotUsd = slDist * PT_VAL_USD;
  const rawLots = (equityUsd * (clampedTarget / 100)) / riskPerLotUsd;
  const lots = quantizeLotToStep(rawLots, minLot, lotStep, HARD_RISK_CONSTITUTION.MAX_LOT_CAP);
  const forcedMinLot = rawLots < minLot - 1e-9;
  const actualRiskUsd = lots * riskPerLotUsd;
  const actualRiskPct = (actualRiskUsd / equityUsd) * 100;
  if (actualRiskPct > HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT) {
    return { allowed: false, reason: 'MIN_LOT_CEILING_BREACH', actualRiskPct: r2(actualRiskPct) };
  }
  return { allowed: true, lots, forcedMinLot, actualRiskUsd, actualRiskPct: r2(actualRiskPct) };
}

function countSwapUnits(prevIso, currIso) {
  if (!prevIso || !currIso) return 0;
  const pDay = prevIso.slice(0, 10);
  const cDay = currIso.slice(0, 10);
  if (cDay <= pDay) return 0;
  const sMs = Date.parse(`${pDay}T00:00:00.000Z`);
  const eMs = Date.parse(`${cDay}T00:00:00.000Z`);
  let units = 0;
  for (let ms = sMs; ms < eMs; ms += 86400000) {
    const dow = new Date(ms).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    units += dow === 3 ? 3 : 1;
  }
  return units;
}

// ============================================================================
// 4. SIGNAL GENERATORS: V1 (A2), V3 (H HYBRID), V3b (H + PURE-H1 PASSIVE GUARD)
// ============================================================================
function makeA1OrA2({
  zTh = -1.6,
  ibsTh = 0.25,
  rsiTh = 10,
  slMult = 2.2,
  slPctCap = 0.0080,
  skipNyOpen = false,
  passiveBearShockGuard = false,
  bearShockErTh = 0.45,
  bearShockMaxAtrPct = 0.0045
} = {}) {
  return (i, b) => {
    if (i < 205) return null;
    const h4i = h1ToClosedH4[i];
    if (h4i < 105) return null;
    const hr = h1UtcHours[i];
    if (skipNyOpen && hr >= 13 && hr <= 15) return null;

    const a = h1Atr14[i];
    const e200 = h1Ema200[i];
    const r2v = h1Rsi2[i];
    const z = h1Z20[i];
    if (!Number.isFinite(a) || !Number.isFinite(e200) || !Number.isFinite(z) || !Number.isFinite(r2v)) return null;

    // Pure-H1 Passive Bear-Shock / Negative-Gamma Guard (blocks A1 Long dip-buys ONLY during active liquidation cascades)
    if (passiveBearShockGuard) {
      const atrPct = a / b.close;
      const isDownCascade = h1Er14[i] >= bearShockErTh && b.close < h1Stitched[i - 14].close;
      if (isDownCascade || atrPct > bearShockMaxAtrPct) return null;
    }

    const rng = b.high - b.low;
    if (!(rng > 0)) return null;
    const ibs = (b.close - b.low) / rng;
    if (b.close > e200 && h4Stitched[h4i].close > h4Ema100[h4i] && z < zTh && ibs < ibsTh && r2v < rsiTh) {
      const slDist = Math.min(a * slMult, b.close * slPctCap);
      return {
        engine: skipNyOpen ? 'A2_LONG' : 'A1_LONG',
        dir: 'BUY',
        slDist,
        tpDist: slDist * 2.0,
        maxHoldBars: 36,
        checkDynamicExit: (idx) => idx >= 5 && h1Stitched[idx].close > h1Sma5[idx] && h1Stitched[idx].close > h1Stitched[idx - 1].high
      };
    }
    return null;
  };
}

function makeF3({
  erTh = 0.40,
  lookback = 10,
  tpMult = 2.5,
  slMult = 2.2,
  slPctCap = 0.0055,
  maxAtrPct = 0.0035,
  skipNyOpen = true
} = {}) {
  return (i, b) => {
    if (i < 205) return null;
    const hr = h1UtcHours[i];
    if (skipNyOpen && hr >= 13 && hr <= 15) return null;

    const a = h1Atr14[i];
    const e20 = h1Ema20[i];
    const e50 = h1Ema50[i];
    const e200 = h1Ema200[i];
    if (!Number.isFinite(a) || !Number.isFinite(e200)) return null;
    if ((a / b.close) > maxAtrPct) return null;
    if (h1Er14[i] < erTh) return null;

    let prevHi = -Infinity;
    let prevLo = Infinity;
    for (let k = i - lookback; k < i; k++) {
      if (h1Stitched[k].high > prevHi) prevHi = h1Stitched[k].high;
      if (h1Stitched[k].low < prevLo) prevLo = h1Stitched[k].low;
    }

    const slDist = Math.min(a * slMult, b.close * slPctCap);
    if (b.close > prevHi && e20 > e50 && b.close > e200) {
      return { engine: 'F3_LONG', dir: 'BUY', slDist, tpDist: slDist * tpMult, maxHoldBars: 48, checkDynamicExit: null };
    }
    if (b.close < prevLo && e20 < e50 && b.close < e200) {
      return { engine: 'F3_SHORT', dir: 'SELL', slDist, tpDist: slDist * tpMult, maxHoldBars: 48, checkDynamicExit: null };
    }
    return null;
  };
}

function makeCandidateFn(id, params = {}) {
  if (id === 'V1_A2') {
    return makeA1OrA2({ skipNyOpen: true, ...params });
  }
  if (id === 'V3_H_HYBRID') {
    const a1 = makeA1OrA2({ skipNyOpen: false, zTh: params.mrZTh ?? -1.6, ibsTh: params.mrIbsTh ?? 0.25, slMult: params.mrSlMult ?? 2.2 });
    const f3 = makeF3({ erTh: params.trendErTh ?? 0.40, slPctCap: params.trendSlPctCap ?? 0.0055, maxAtrPct: params.trendMaxAtrPct ?? 0.0035 });
    return (i, b) => a1(i, b) || f3(i, b);
  }
  if (id === 'V3b_H_PASSIVE_H1') {
    const a1g = makeA1OrA2({
      skipNyOpen: false,
      zTh: params.mrZTh ?? -1.6,
      ibsTh: params.mrIbsTh ?? 0.25,
      slMult: params.mrSlMult ?? 2.2,
      passiveBearShockGuard: true,
      bearShockErTh: params.bearShockErTh ?? 0.45,
      bearShockMaxAtrPct: params.bearShockMaxAtrPct ?? 0.0045
    });
    const f3 = makeF3({ erTh: params.trendErTh ?? 0.40, slPctCap: params.trendSlPctCap ?? 0.0055, maxAtrPct: params.trendMaxAtrPct ?? 0.0035 });
    return (i, b) => a1g(i, b) || f3(i, b);
  }
  throw new Error(`Unknown candidate: ${id}`);
}

function runH1SliceSim(sigFn, {
  startIso,
  endIso,
  initialEquityUsd = 10000,
  minLot = 0.01,
  lotStep = 0.01,
  targetRiskPct = 0.60,
  spreadMult = 1.0,
  slippageMult = 1.0
} = {}) {
  const halfSpread = (BASE_SPREAD_PTS * spreadMult) / 2;
  const slipSide = BASE_SLIPPAGE_SIDE_PTS * slippageMult;

  let equityUsd = initialEquityUsd;
  let highWaterMarkUsd = initialEquityUsd;
  let maxDrawdownPct = 0;
  let killSwitchTripped = false;
  let killSwitchAt = null;

  let pos = null;
  let pendingEntry = null;
  let pendingExitReason = null;

  let rejectedMinLot = 0;
  let dailyCapHits = 0;
  let forcedMinLotTrades = 0;
  let curUtcDay = null;
  let dailyRealizedUsd = 0;
  let dailyCapCountedToday = false;

  const trades = [];

  const closePosition = (rawExitPrice, barIso, reason, applySlippage = true) => {
    const isBuy = pos.dir === 'BUY';
    const exitSlip = applySlippage ? slipSide : 0;
    const fillExit = isBuy ? (rawExitPrice - halfSpread - exitSlip) : (rawExitPrice + halfSpread + exitSlip);

    const grossPts = isBuy ? (rawExitPrice - pos.rawEntryOpen) : (pos.rawEntryOpen - rawExitPrice);
    const grossUsd = grossPts * pos.lots * PT_VAL_USD;

    const exitSpreadUsd = halfSpread * pos.lots * PT_VAL_USD;
    const exitSlipUsd = exitSlip * pos.lots * PT_VAL_USD;
    const commUsd = COMM_PER_LOT_RT_USD * pos.lots;
    const totalFrictionUsd = pos.entrySpreadUsd + exitSpreadUsd + pos.entrySlipUsd + exitSlipUsd + commUsd + pos.swapUsd;

    const netPts = isBuy ? (fillExit - pos.fillEntry) : (pos.fillEntry - fillExit);
    const netUsd = netPts * pos.lots * PT_VAL_USD - commUsd - pos.swapUsd;

    const grossR = pos.initRiskUsd > 0 ? grossUsd / pos.initRiskUsd : 0;
    const frictionR = pos.initRiskUsd > 0 ? totalFrictionUsd / pos.initRiskUsd : 0;
    const netR = pos.initRiskUsd > 0 ? netUsd / pos.initRiskUsd : 0;

    const settleDelta = netUsd + pos.swapUsd;
    equityUsd += settleDelta;
    dailyRealizedUsd += settleDelta;

    trades.push({
      engine: pos.engine,
      dir: pos.dir,
      openedAt: pos.openedAt,
      resolvedAt: barIso,
      reason,
      lots: pos.lots,
      forcedMinLot: pos.forcedMinLot,
      riskPts: r2(pos.slDist),
      grossUsd: r2(grossUsd),
      frictionUsd: r2(totalFrictionUsd),
      netUsd: r2(netUsd),
      grossR: r4(grossR),
      frictionR: r4(frictionR),
      netR: r4(netR)
    });
    pos = null;
    pendingExitReason = null;
  };

  for (let i = 0; i < h1Stitched.length; i++) {
    const b = h1Stitched[i];
    const iso = b.timeUtcIso;
    if (iso < startIso) continue;
    if (iso >= endIso) break;

    const utcDay = h1UtcDates[i];
    if (utcDay !== curUtcDay) {
      curUtcDay = utcDay;
      dailyRealizedUsd = 0;
      dailyCapCountedToday = false;
    }

    // 1. Pending signal exit on THIS bar open
    if (pos && pendingExitReason) {
      closePosition(b.open, iso, pendingExitReason, true);
    }

    // 2. Pending entry on THIS bar open (zero lookahead!)
    if (pendingEntry && !pos && !killSwitchTripped) {
      const ord = pendingEntry;
      pendingEntry = null;
      const isBuy = ord.dir === 'BUY';
      const rawOpen = b.open;
      const fillEntry = isBuy ? (rawOpen + halfSpread + slipSide) : (rawOpen - halfSpread - slipSide);
      const slPrice = isBuy ? (fillEntry - ord.slDist) : (fillEntry + ord.slDist);
      const tpPrice = ord.tpDist ? (isBuy ? (fillEntry + ord.tpDist) : (fillEntry - ord.tpDist)) : null;

      const sz = sizeNas100TierB({ equityUsd, slDist: ord.slDist, targetRiskPct, minLot, lotStep });
      if (!sz.allowed) {
        rejectedMinLot++;
      } else {
        if (sz.forcedMinLot) forcedMinLotTrades++;
        pos = {
          engine: ord.engine,
          dir: ord.dir,
          openedAt: iso,
          lastBarIso: iso,
          rawEntryOpen: rawOpen,
          fillEntry,
          slPrice,
          tpPrice,
          slDist: ord.slDist,
          lots: sz.lots,
          forcedMinLot: sz.forcedMinLot,
          initRiskUsd: ord.slDist * sz.lots * PT_VAL_USD,
          entrySpreadUsd: halfSpread * sz.lots * PT_VAL_USD,
          entrySlipUsd: slipSide * sz.lots * PT_VAL_USD,
          swapUsd: 0,
          barsHeld: 0,
          maxHoldBars: ord.maxHoldBars,
          checkDynamicExit: ord.checkDynamicExit
        };
      }
    } else {
      pendingEntry = null;
    }

    // 3. Step open position (conservative SL checked BEFORE TP!)
    if (pos) {
      const swapUnits = countSwapUnits(pos.lastBarIso, iso);
      if (swapUnits > 0 && SWAP_PER_LOT_DAY_USD > 0) {
        const swapCost = pos.lots * SWAP_PER_LOT_DAY_USD * swapUnits;
        pos.swapUsd += swapCost;
        equityUsd -= swapCost;
        dailyRealizedUsd -= swapCost;
      }
      pos.lastBarIso = iso;
      pos.barsHeld++;

      const isBuy = pos.dir === 'BUY';
      const hitSl = isBuy ? (b.low - halfSpread <= pos.slPrice) : (b.high + halfSpread >= pos.slPrice);
      const hitTp = pos.tpPrice !== null && (isBuy ? (b.high - halfSpread >= pos.tpPrice) : (b.low + halfSpread <= pos.tpPrice));

      if (hitSl) {
        closePosition(pos.slPrice, iso, 'SL', true);
      } else if (hitTp) {
        closePosition(pos.tpPrice, iso, 'TP', false);
      } else if (pos.checkDynamicExit && pos.checkDynamicExit(i, b)) {
        pendingExitReason = 'MR_EXIT';
      } else if (pos.barsHeld >= pos.maxHoldBars) {
        pendingExitReason = 'TIME_EXIT';
      }
    }

    // 4. Mark-to-market HWM & enforce locked -10.00% Kill-Switch + -3.50% Daily Loss Cap
    let floatingUsd = 0;
    if (pos) {
      const isBuy = pos.dir === 'BUY';
      const markExit = isBuy ? (b.close - halfSpread) : (b.close + halfSpread);
      const markPts = isBuy ? (markExit - pos.fillEntry) : (pos.fillEntry - markExit);
      floatingUsd = markPts * pos.lots * PT_VAL_USD;
    }
    const mtmEq = equityUsd + floatingUsd;
    if (mtmEq > highWaterMarkUsd) highWaterMarkUsd = mtmEq;
    const ddPct = highWaterMarkUsd > 0 ? ((highWaterMarkUsd - mtmEq) / highWaterMarkUsd) * 100 : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    if (!killSwitchTripped && ddPct >= HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT) {
      killSwitchTripped = true;
      killSwitchAt = iso;
      if (pos) closePosition(b.close, iso, 'KILLSWITCH_FLATTEN', true);
      break;
    }

    const dailyPct = ((dailyRealizedUsd + floatingUsd) / Math.max(equityUsd, 1)) * 100;
    if (dailyPct <= -HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT) {
      if (!dailyCapCountedToday) {
        dailyCapHits++;
        dailyCapCountedToday = true;
      }
      continue;
    }

    // 5. Evaluate new signal on THIS H1 bar close -> fills at NEXT H1 bar open
    if (!pos && !pendingEntry && i + 1 < h1Stitched.length && h1Stitched[i + 1].timeUtcIso < endIso) {
      const sig = sigFn(i, b);
      if (sig) pendingEntry = sig;
    }
  }

  if (pos) {
    let lastBar = null;
    for (let i = h1Stitched.length - 1; i >= 0; i--) {
      if (h1Stitched[i].timeUtcIso < endIso) { lastBar = h1Stitched[i]; break; }
    }
    if (lastBar) closePosition(lastBar.close, lastBar.timeUtcIso, 'SLICE_END', true);
  }

  return {
    trades,
    initialEquityUsd,
    finalEquityUsd: r2(equityUsd),
    netPnlUsd: r2(equityUsd - initialEquityUsd),
    maxDrawdownPct: r2(maxDrawdownPct),
    killSwitchTripped,
    killSwitchAt,
    rejectedMinLot,
    dailyCapHits,
    forcedMinLotTrades
  };
}

function summarize(trades, { initialEquityUsd = 10000, spanYears = 1.0, maxDrawdownPct = null } = {}) {
  const n = trades.length;
  const wins = trades.filter((t) => t.netR > 0);
  const losses = trades.filter((t) => t.netR < 0);
  const grossR = trades.reduce((s, t) => s + t.grossR, 0);
  const frictionR = trades.reduce((s, t) => s + t.frictionR, 0);
  const netR = trades.reduce((s, t) => s + t.netR, 0);
  const posR = wins.reduce((s, t) => s + t.netR, 0);
  const negR = losses.reduce((s, t) => s + Math.abs(t.netR), 0);
  const netUsd = trades.reduce((s, t) => s + t.netUsd, 0);
  const meanR = n ? netR / n : 0;
  const stdR = n > 1 ? Math.sqrt(trades.reduce((s, t) => s + (t.netR - meanR) ** 2, 0) / (n - 1)) : 0;
  const sharpe = stdR > 0 ? (meanR / stdR) * Math.sqrt(Math.max(1, n / Math.max(0.25, spanYears))) : 0;

  let curStreak = 0;
  let worstStreak = 0;
  let eq = initialEquityUsd;
  let pk = initialEquityUsd;
  let tradeDd = 0;
  for (const t of trades) {
    if (t.netR < 0) {
      curStreak++;
      if (curStreak > worstStreak) worstStreak = curStreak;
    } else if (t.netR > 0) {
      curStreak = 0;
    }
    eq += t.netUsd;
    if (eq > pk) pk = eq;
    const d = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
    if (d > tradeDd) tradeDd = d;
  }

  const byEngine = {};
  for (const t of trades) {
    if (!byEngine[t.engine]) byEngine[t.engine] = { trades: 0, wins: 0, netR: 0, netUsd: 0 };
    byEngine[t.engine].trades++;
    if (t.netR > 0) byEngine[t.engine].wins++;
    byEngine[t.engine].netR += t.netR;
    byEngine[t.engine].netUsd += t.netUsd;
  }
  for (const k of Object.keys(byEngine)) {
    byEngine[k].wrPct = r2((byEngine[k].wins / Math.max(1, byEngine[k].trades)) * 100);
    byEngine[k].netR = r2(byEngine[k].netR);
    byEngine[k].netUsd = r2(byEngine[k].netUsd);
  }

  const cagrPct = spanYears >= 0.5 && initialEquityUsd > 0 && (initialEquityUsd + netUsd) > 0
    ? r2((Math.pow((initialEquityUsd + netUsd) / initialEquityUsd, 1 / spanYears) - 1) * 100)
    : 0;

  return {
    trades: n,
    winRatePct: n ? r2((wins.length / n) * 100) : 0,
    grossR: r2(grossR),
    frictionR: r2(frictionR),
    netR: r2(netR),
    expectancyR: r3(meanR),
    profitFactor: negR > 0 ? r2(posR / negR) : (posR > 0 ? 99 : 0),
    sharpeRatio: r2(sharpe),
    maxDrawdownPct: r2(maxDrawdownPct !== null ? maxDrawdownPct : tradeDd),
    worstLossStreak: worstStreak,
    netPnlUsd: r2(netUsd),
    cagrPct,
    byEngine
  };
}

function run4FoldOosH1(sigFn, opts = {}) {
  const allTrades = [];
  let posFolds = 0;
  let ksFolds = 0;
  let worstFoldDd = 0;
  let rejMinLot = 0;
  let dailyCaps = 0;
  let forced = 0;
  const foldNetRs = [];

  for (const f of WFA_FOLDS) {
    const res = runH1SliceSim(sigFn, { ...opts, startIso: f.startIso, endIso: f.endIso });
    const fSpan = (Date.parse(f.endIso) - Date.parse(f.startIso)) / (365.25 * 86400000);
    const s = summarize(res.trades, { initialEquityUsd: opts.initialEquityUsd || 10000, spanYears: fSpan, maxDrawdownPct: res.maxDrawdownPct });
    if (s.netR > 0 && !res.killSwitchTripped) posFolds++;
    if (res.killSwitchTripped) ksFolds++;
    if (res.maxDrawdownPct > worstFoldDd) worstFoldDd = res.maxDrawdownPct;
    rejMinLot += res.rejectedMinLot;
    dailyCaps += res.dailyCapHits;
    forced += res.forcedMinLotTrades;
    foldNetRs.push(s.netR);
    allTrades.push(...res.trades);
  }

  let eq = opts.initialEquityUsd || 10000;
  let pk = eq;
  let chDd = 0;
  for (const t of allTrades) {
    eq += t.netUsd;
    if (eq > pk) pk = eq;
    const d = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
    if (d > chDd) chDd = d;
  }
  const effDd = Math.max(chDd, worstFoldDd);
  const spanYrs = (Date.parse(WFA_FOLDS[3].endIso) - Date.parse(WFA_FOLDS[0].startIso)) / (365.25 * 86400000);
  const sum = summarize(allTrades, { initialEquityUsd: opts.initialEquityUsd || 10000, spanYears: spanYrs, maxDrawdownPct: effDd });

  return {
    ...sum,
    chainedMaxDrawdownPct: r2(effDd),
    worstFoldMaxDrawdownPct: r2(worstFoldDd),
    profitableFolds: `${posFolds}/${WFA_FOLDS.length}`,
    foldNetRs,
    killSwitchFolds: ksFolds,
    rejectedMinLot: rejMinLot,
    dailyCapHits: dailyCaps,
    forcedMinLotPct: sum.trades ? r2((forced / sum.trades) * 100) : 0,
    tradesList: allTrades
  };
}

// ============================================================================
// 5. STEP 2: 2022 BEAR MARKET STRESS TEST & PASSIVE GUARD HEAD-TO-HEAD
// ============================================================================
const CANDIDATES = [
  { id: 'V1_A2', label: 'V1 — A2 (Long-Only H1 Mean-Reversion, Skip NY Open)' },
  { id: 'V3_H_HYBRID', label: 'V3 — H (Dual-Regime Hybrid H1: A1 MR + F3 Vol-Shielded Trend)' },
  { id: 'V3b_H_PASSIVE_H1', label: 'V3b — H + Pure-H1 Passive Guard (Bear-Shock ER/ATR Gate on A1 Long)' }
];

const FRICTION_TIERS = [
  { id: 'BASE_1X', label: '1.0x Base (.GK 2.0pt)', spreadMult: 1.0, slippageMult: 1.0 },
  { id: 'VIX_SPREAD_15X', label: '1.5x High-VIX Spread (3.0pt)', spreadMult: 1.5, slippageMult: 1.0 },
  { id: 'STRESS_2X', label: '2.0x Full Stress (4.0pt + 2x Slip)', spreadMult: 2.0, slippageMult: 2.0 }
];

const QUARTERS_2022 = [
  { id: '2022_Q1', start: '2022-01-01T00:00:00.000Z', end: '2022-04-01T00:00:00.000Z' },
  { id: '2022_Q2', start: '2022-04-01T00:00:00.000Z', end: '2022-07-01T00:00:00.000Z' },
  { id: '2022_Q3', start: '2022-07-01T00:00:00.000Z', end: '2022-10-01T00:00:00.000Z' },
  { id: '2022_Q4', start: '2022-10-01T00:00:00.000Z', end: '2023-01-01T00:00:00.000Z' }
];

const YEARS_5Y = [
  { id: '2021', start: '2021-01-01', end: '2021-12-31' },
  { id: '2022', start: '2022-01-01', end: '2022-12-31' },
  { id: '2023', start: '2023-01-01', end: '2023-12-31' },
  { id: '2024', start: '2024-01-01', end: '2024-12-31' },
  { id: '2025', start: '2025-01-01', end: '2025-12-31' },
  { id: '2026_YTD', start: '2026-01-01', end: '2026-04-15' }
];

console.log('\n=== STEP 2: 2022 BEAR MARKET STRESS & PASSIVE GUARD HEAD-TO-HEAD ($10k/0.01 @ 0.60% base) ===');
const step2Results = {};

for (const c of CANDIDATES) {
  const fn = makeCandidateFn(c.id);
  const byFriction = {};

  for (const ft of FRICTION_TIERS) {
    const simOpts = { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.60, spreadMult: ft.spreadMult, slippageMult: ft.slippageMult };
    const sim2022 = runH1SliceSim(fn, { ...simOpts, startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z' });
    const sim2123 = runH1SliceSim(fn, { ...simOpts, startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z' });
    const sim5y = runH1SliceSim(fn, { ...simOpts, startIso: '2021-01-01T00:00:00.000Z', endIso: canonicalWfaEndIso });
    const oos3y = run4FoldOosH1(fn, simOpts);

    // 2022 Quarterly Forensics (isolated quarter + slice trades from full 2022 run)
    const quarterly2022 = {};
    for (const q of QUARTERS_2022) {
      const qSim = runH1SliceSim(fn, { ...simOpts, startIso: q.start, endIso: q.end });
      const qs = summarize(qSim.trades, { initialEquityUsd: 10000, spanYears: 0.25, maxDrawdownPct: qSim.maxDrawdownPct });
      quarterly2022[q.id] = {
        ...qs,
        dailyCapHits: qSim.dailyCapHits,
        killSwitchTripped: qSim.killSwitchTripped
      };
    }

    // Yearly breakdown across stitched 5.3y
    const yearly5y = {};
    for (const y of YEARS_5Y) {
      const yt = sim5y.trades.filter((t) => {
        const d = t.openedAt.slice(0, 10);
        return d >= y.start && d <= y.end;
      });
      yearly5y[y.id] = summarize(yt, { initialEquityUsd: 10000, spanYears: y.id === '2026_YTD' ? 0.3 : 1.0 });
    }

    const { tradesList, ...oosClean } = oos3y;
    byFriction[ft.id] = {
      bear2022: {
        ...summarize(sim2022.trades, { initialEquityUsd: 10000, spanYears: 1.0, maxDrawdownPct: sim2022.maxDrawdownPct }),
        dailyCapHits: sim2022.dailyCapHits,
        killSwitchTripped: sim2022.killSwitchTripped
      },
      period2021to2023: {
        ...summarize(sim2123.trades, { initialEquityUsd: 10000, spanYears: 3.0, maxDrawdownPct: sim2123.maxDrawdownPct }),
        dailyCapHits: sim2123.dailyCapHits,
        killSwitchTripped: sim2123.killSwitchTripped
      },
      oos2023to2026: oosClean,
      stitched5y: {
        ...summarize(sim5y.trades, { initialEquityUsd: 10000, spanYears: 5.29, maxDrawdownPct: sim5y.maxDrawdownPct }),
        dailyCapHits: sim5y.dailyCapHits,
        killSwitchTripped: sim5y.killSwitchTripped
      },
      quarterly2022,
      yearly5y
    };
  }

  step2Results[c.id] = { id: c.id, label: c.label, byFriction };
  const b1 = byFriction.BASE_1X;
  const b15 = byFriction.VIX_SPREAD_15X;
  const b2 = byFriction.STRESS_2X;
  console.log(`\n▶ ${c.label}`);
  console.log(`  2022 Bear (1.0x) : ${b1.bear2022.trades}tr | WR ${b1.bear2022.winRatePct}% | Net ${b1.bear2022.netR}R | PF ${b1.bear2022.profitFactor} | DD ${b1.bear2022.maxDrawdownPct}% | Streak ${b1.bear2022.worstLossStreak} | KS ${b1.bear2022.killSwitchTripped ? 1 : 0} | ByEng ${JSON.stringify(b1.bear2022.byEngine)}`);
  console.log(`  2022 (1.5x VIX)  : Net ${b15.bear2022.netR}R | PF ${b15.bear2022.profitFactor} | DD ${b15.bear2022.maxDrawdownPct}% | KS ${b15.bear2022.killSwitchTripped ? 1 : 0}`);
  console.log(`  2022 (2.0x Full) : Net ${b2.bear2022.netR}R | PF ${b2.bear2022.profitFactor} | DD ${b2.bear2022.maxDrawdownPct}% | KS ${b2.bear2022.killSwitchTripped ? 1 : 0}`);
  console.log(`  2021-2023 (1.0x) : ${b1.period2021to2023.trades}tr | Net ${b1.period2021to2023.netR}R | PF ${b1.period2021to2023.profitFactor} | DD ${b1.period2021to2023.maxDrawdownPct}% | KS ${b1.period2021to2023.killSwitchTripped ? 1 : 0} | 2x: ${b2.period2021to2023.netR}R (PF ${b2.period2021to2023.profitFactor})`);
  console.log(`  2023-2026 OOS    : ${b1.oos2023to2026.trades}tr | Net ${b1.oos2023to2026.netR}R | PF ${b1.oos2023to2026.profitFactor} | Sh ${b1.oos2023to2026.sharpeRatio} | DD ${b1.oos2023to2026.chainedMaxDrawdownPct}% | Folds ${b1.oos2023to2026.profitableFolds} | 2x: ${b2.oos2023to2026.netR}R (PF ${b2.oos2023to2026.profitFactor})`);
  console.log(`  Stitched 5.3y    : ${b1.stitched5y.trades}tr | Net ${b1.stitched5y.netR}R ($${b1.stitched5y.netPnlUsd}, CAGR ${b1.stitched5y.cagrPct}%) | PF ${b1.stitched5y.profitFactor} | Sh ${b1.stitched5y.sharpeRatio} | DD ${b1.stitched5y.maxDrawdownPct}% | KS ${b1.stitched5y.killSwitchTripped ? 1 : 0}`);
  for (const q of QUARTERS_2022) {
    const qd = b1.quarterly2022[q.id];
    console.log(`    ${q.id}: ${String(qd.trades).padStart(2)}tr | WR ${String(qd.winRatePct).padStart(5)}% | Net ${String(qd.netR).padStart(6)}R | PF ${String(qd.profitFactor).padStart(4)} | DD ${String(qd.maxDrawdownPct).padStart(4)}% | Strk ${qd.worstLossStreak} | DayCap ${qd.dailyCapHits} | KS ${qd.killSwitchTripped ? 1 : 0} | ${JSON.stringify(qd.byEngine)}`);
  }
}

// Evaluate strict V3b vs V3 passive-guard promotion rule across 27 neighbors!
let v3bBetterBothCount = 0;
for (const mrZTh of [-1.4, -1.6, -1.8]) {
  for (const trendErTh of [0.35, 0.40, 0.45]) {
    for (const trendSlPctCap of [0.0045, 0.0055, 0.0065]) {
      const f3 = makeCandidateFn('V3_H_HYBRID', { mrZTh, trendErTh, trendSlPctCap });
      const f3b = makeCandidateFn('V3b_H_PASSIVE_H1', { mrZTh, trendErTh, trendSlPctCap });
      const b3_22 = runH1SliceSim(f3, { startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z' });
      const b3b_22 = runH1SliceSim(f3b, { startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z' });
      const o3 = run4FoldOosH1(f3, { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01 });
      const o3b = run4FoldOosH1(f3b, { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01 });
      const s3_22 = summarize(b3_22.trades, { maxDrawdownPct: b3_22.maxDrawdownPct });
      const s3b_22 = summarize(b3b_22.trades, { maxDrawdownPct: b3b_22.maxDrawdownPct });
      const better22 = (s3b_22.maxDrawdownPct < s3_22.maxDrawdownPct || s3b_22.netR > s3_22.netR) && s3b_22.maxDrawdownPct <= s3_22.maxDrawdownPct && s3b_22.netR >= s3_22.netR;
      const betterOos = (o3b.sharpeRatio > o3.sharpeRatio || o3b.chainedMaxDrawdownPct < o3.chainedMaxDrawdownPct) && o3b.sharpeRatio >= o3.sharpeRatio && o3b.chainedMaxDrawdownPct <= o3.chainedMaxDrawdownPct;
      if (better22 && betterOos) v3bBetterBothCount++;
    }
  }
}
const v3bWinsPct = r2((v3bBetterBothCount / 27) * 100);
const v3bBeatsV3 = v3bWinsPct >= 75.0;
const winningHybridId = v3bBeatsV3 ? 'V3b_H_PASSIVE_H1' : 'V3_H_HYBRID';

console.log(`\n  [V3b vs V3 Passive-Guard Perturbation Check]: V3b strictly improves BOTH 2022 & OOS on ${v3bBetterBothCount}/27 (${v3bWinsPct}%) neighbors (req >= 75%) -> Selected Hybrid: ${winningHybridId}`);

// Also benchmark Passive 14-Day M15 Noise-Area Guard on 2023-2026 OOS (where native M15 exists) for transparency
let m15PassiveGuardRef = null;
{
  const barClk = m15Pre3y.map((b) => {
    const c = extractClockParts(b.timeUtcIso);
    const nm = c.ny.hour * 60 + c.ny.minute;
    return { dk: c.ny.dateKey, nm, isRth: c.ny.weekday !== 'Sat' && c.ny.weekday !== 'Sun' && nm >= 570 && nm < 960 };
  });
  const hist = new Map();
  let cd = null, o930 = NaN, prevC = NaN, lastC = NaN, today = new Map();
  const ubAt = new Float64Array(m15Pre3y.length).fill(NaN);
  const lbAt = new Float64Array(m15Pre3y.length).fill(NaN);
  for (let i = 0; i < m15Pre3y.length; i++) {
    const c = barClk[i], b = m15Pre3y[i];
    if (cd && c.dk !== cd) {
      if (Number.isFinite(lastC)) prevC = lastC;
      for (const [s, m] of today.entries()) { const a = hist.get(s) || []; a.push(m); if (a.length > 14) a.shift(); hist.set(s, a); }
      today = new Map(); cd = null; o930 = NaN; lastC = NaN;
    }
    if (!c.isRth) continue;
    if (!cd) { cd = c.dk; o930 = NaN; lastC = NaN; today = new Map(); }
    if (c.nm === 570 && !Number.isFinite(o930)) o930 = b.open;
    lastC = b.close;
    if (Number.isFinite(o930)) {
      const p = hist.get(c.nm);
      if (p && p.length >= 14 && Number.isFinite(prevC)) {
        const sig = p.reduce((x, y) => x + y, 0) / p.length;
        ubAt[i] = Math.max(o930, prevC) * (1 + sig);
        lbAt[i] = Math.min(o930, prevC) * (1 - sig);
      }
      today.set(c.nm, Math.abs(b.close / o930 - 1));
    }
  }
  // Map each H1 bar in 2023-2026 to its closing M15 bar's Noise Area band
  const h1IsoToBand = new Map();
  for (let i = 0; i < m15Pre3y.length; i++) {
    const bucket = Math.floor(Date.parse(m15Pre3y[i].timeUtcIso) / 3600000) * 3600000;
    const h1Iso = new Date(bucket).toISOString();
    h1IsoToBand.set(h1Iso, { isRth: barClk[i].isRth, ub: ubAt[i], lb: lbAt[i] });
  }
  const baseA1 = makeA1OrA2({ skipNyOpen: false });
  const baseF3 = makeF3({});
  const fnNoisePassive = (i, b) => {
    const band = h1IsoToBand.get(b.timeUtcIso);
    const aSig = baseA1(i, b);
    if (aSig) {
      if (band && band.isRth && Number.isFinite(band.lb) && b.close < band.lb) return null;
      return aSig;
    }
    const fSig = baseF3(i, b);
    if (fSig) {
      if (band && band.isRth && Number.isFinite(band.ub) && Number.isFinite(band.lb) && (b.close > band.ub || b.close < band.lb)) return null;
      return fSig;
    }
    return null;
  };
  const r1x = run4FoldOosH1(fnNoisePassive, { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.60 });
  const r2x = run4FoldOosH1(fnNoisePassive, { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.60, spreadMult: 2.0, slippageMult: 2.0 });
  m15PassiveGuardRef = {
    note: '2023-2026 OOS ONLY (broker M15 buffer unavailable prior to Dec 2023)',
    oos1x: { trades: r1x.trades, netR: r1x.netR, pf: r1x.profitFactor, sharpe: r1x.sharpeRatio, maxDdPct: r1x.chainedMaxDrawdownPct, folds: r1x.profitableFolds },
    oos2x: { netR: r2x.netR, pf: r2x.profitFactor, maxDdPct: r2x.chainedMaxDrawdownPct }
  };
  console.log(`  [M15 Noise-Area Passive Guard 2023-2026 OOS Ref]: ${r1x.trades}tr | Net ${r1x.netR}R | PF ${r1x.profitFactor} | Sh ${r1x.sharpeRatio} | DD ${r1x.chainedMaxDrawdownPct}% | Folds ${r1x.profitableFolds} | 2x: ${r2x.netR}R`);
}

// ============================================================================
// 6. STEP 3: RISK CALIBRATION SWEEP (0.35% / 0.40% / 0.45% / 0.60%) + GEN-5 SYNERGY + 2022 PLATEAU
// ============================================================================
console.log(`\n=== STEP 3A: RISK CALIBRATION SWEEP FOR ${winningHybridId} (0.35% -> 0.60%) ===`);
const RISK_TIERS = [0.35, 0.40, 0.45, 0.60];
const PROFILES = [
  { id: 'MICRO_10K_001', label: '$10k / 0.01 (Micro)', equity: 10000, minLot: 0.01, lotStep: 0.01 },
  { id: 'STD_25K_010', label: '$25k / 0.10 (Standard .GK)', equity: 25000, minLot: 0.10, lotStep: 0.10 },
  { id: 'PRO_50K_010', label: '$50k / 0.10 (Pro .GK)', equity: 50000, minLot: 0.10, lotStep: 0.10 },
  { id: 'LIVE_10K_010', label: '$10k / 0.10 (Live #39353843)', equity: 10000, minLot: 0.10, lotStep: 0.10 }
];

const winFn = makeCandidateFn(winningHybridId);
const riskCalibration = {};
const winOosTradesByRiskAndProfile = {};

for (const riskPct of RISK_TIERS) {
  const rk = `${riskPct.toFixed(2)}%`;
  riskCalibration[rk] = {};
  winOosTradesByRiskAndProfile[rk] = {};

  for (const p of PROFILES) {
    const baseOpts = { initialEquityUsd: p.equity, minLot: p.minLot, lotStep: p.lotStep, targetRiskPct: riskPct };
    const b22_1x = runH1SliceSim(winFn, { ...baseOpts, startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z', spreadMult: 1.0, slippageMult: 1.0 });
    const b22_15x = runH1SliceSim(winFn, { ...baseOpts, startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z', spreadMult: 1.5, slippageMult: 1.0 });
    const b22_2x = runH1SliceSim(winFn, { ...baseOpts, startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z', spreadMult: 2.0, slippageMult: 2.0 });
    const p2123_1x = runH1SliceSim(winFn, { ...baseOpts, startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z' });
    const p2123_2x = runH1SliceSim(winFn, { ...baseOpts, startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z', spreadMult: 2.0, slippageMult: 2.0 });
    const oos1x = run4FoldOosH1(winFn, baseOpts);
    const oos2x = run4FoldOosH1(winFn, { ...baseOpts, spreadMult: 2.0, slippageMult: 2.0 });
    const cont24 = runH1SliceSim(winFn, { ...baseOpts, startIso: '2023-12-03T23:00:00.000Z', endIso: canonicalWfaEndIso });
    const cont53 = runH1SliceSim(winFn, { ...baseOpts, startIso: '2021-01-01T00:00:00.000Z', endIso: canonicalWfaEndIso });

    winOosTradesByRiskAndProfile[rk][p.id] = oos1x.tradesList;

    const s22 = summarize(b22_1x.trades, { initialEquityUsd: p.equity, spanYears: 1.0, maxDrawdownPct: b22_1x.maxDrawdownPct });
    const s22_15 = summarize(b22_15x.trades, { initialEquityUsd: p.equity, spanYears: 1.0, maxDrawdownPct: b22_15x.maxDrawdownPct });
    const s22_2 = summarize(b22_2x.trades, { initialEquityUsd: p.equity, spanYears: 1.0, maxDrawdownPct: b22_2x.maxDrawdownPct });
    const s2123 = summarize(p2123_1x.trades, { initialEquityUsd: p.equity, spanYears: 3.0, maxDrawdownPct: p2123_1x.maxDrawdownPct });
    const s2123_2 = summarize(p2123_2x.trades, { initialEquityUsd: p.equity, spanYears: 3.0, maxDrawdownPct: p2123_2x.maxDrawdownPct });
    const sc24 = summarize(cont24.trades, { initialEquityUsd: p.equity, spanYears: 2.36, maxDrawdownPct: cont24.maxDrawdownPct });
    const sc53 = summarize(cont53.trades, { initialEquityUsd: p.equity, spanYears: 5.29, maxDrawdownPct: cont53.maxDrawdownPct });

    riskCalibration[rk][p.id] = {
      bear2022: { netR: s22.netR, pf: s22.profitFactor, maxDdPct: s22.maxDrawdownPct, ks: b22_1x.killSwitchTripped ? 1 : 0 },
      bear2022_vix15x: { netR: s22_15.netR, pf: s22_15.profitFactor, maxDdPct: s22_15.maxDrawdownPct, ks: b22_15x.killSwitchTripped ? 1 : 0 },
      bear2022_stress2x: { netR: s22_2.netR, pf: s22_2.profitFactor, maxDdPct: s22_2.maxDrawdownPct, ks: b22_2x.killSwitchTripped ? 1 : 0 },
      period2021to2023: { trades: s2123.trades, netR: s2123.netR, pf: s2123.profitFactor, maxDdPct: s2123.maxDrawdownPct, ks: p2123_1x.killSwitchTripped ? 1 : 0 },
      period2021to2023_stress2x: { netR: s2123_2.netR, pf: s2123_2.profitFactor, maxDdPct: s2123_2.maxDrawdownPct, ks: p2123_2x.killSwitchTripped ? 1 : 0 },
      oos2023to2026: { trades: oos1x.trades, netR: oos1x.netR, pf: oos1x.profitFactor, sharpe: oos1x.sharpeRatio, maxDdPct: oos1x.chainedMaxDrawdownPct, folds: oos1x.profitableFolds, ks: oos1x.killSwitchFolds, rej: oos1x.rejectedMinLot },
      oos2023to2026_stress2x: { netR: oos2x.netR, pf: oos2x.profitFactor, maxDdPct: oos2x.chainedMaxDrawdownPct, ks: oos2x.killSwitchFolds },
      cont24y: { netR: sc24.netR, maxDdPct: sc24.maxDrawdownPct, ks: cont24.killSwitchTripped ? 1 : 0 },
      cont53y: { trades: sc53.trades, netR: sc53.netR, netPnlUsd: sc53.netPnlUsd, cagrPct: sc53.cagrPct, pf: sc53.profitFactor, maxDdPct: sc53.maxDrawdownPct, ks: cont53.killSwitchTripped ? 1 : 0 }
    };

    console.log(`  Risk ${rk} | ${p.id.padEnd(13)} | 22Bear: ${String(s22.netR).padStart(6)}R DD=${String(s22.maxDrawdownPct).padStart(5)}% KS=${b22_1x.killSwitchTripped?1:0} (2xKS=${b22_2x.killSwitchTripped?1:0}) | 21-23: ${String(s2123.netR).padStart(6)}R DD=${String(s2123.maxDrawdownPct).padStart(5)}% | OOS: ${String(oos1x.netR).padStart(6)}R Sh=${oos1x.sharpeRatio} DD=${String(oos1x.chainedMaxDrawdownPct).padStart(5)}% KS=${oos1x.killSwitchFolds} | 5.3y: ${String(sc53.netR).padStart(6)}R ($${sc53.netPnlUsd}, CAGR ${sc53.cagrPct}%) DD=${sc53.maxDrawdownPct}%`);
  }
}

// ============================================================================
// 7. STEP 3B: COMBINED PORTFOLIO SYNERGY VS GEN-5 fde8d623 (2023-2026 4-FOLD OOS)
// ============================================================================
console.log('\n=== STEP 3B: COMBINED PORTFOLIO SYNERGY VS GEN-5 fde8d623 (EX-NAS100, EXACT 4-FOLD OOS) ===');
const gen5ModRaw = await import(pathToFileURL(GEN5_STRATEGY_PATH).href);
const gen5Mod = gen5ModRaw.default || gen5ModRaw;

const preExNasMap = new Map();
for (const [sym, info] of norm3yAll.candlesBySymbol.entries()) {
  if (sym === 'NAS100') continue;
  preExNasMap.set(sym, { ...info, candles: info.candles.filter((c) => c.timeUtcIso < preCutoffFloorIso) });
}

async function runGen5Exact4FoldOos({ initialEquityUsd, minLot, lotStep }) {
  const allTrades = [];
  let worstFoldDd = 0;
  for (const f of WFA_FOLDS) {
    const rep = await runStrategyBacktest({
      strategyModule: gen5Mod,
      candlesBySymbol: preExNasMap,
      realTickSpreadStats: norm3yAll.realTickSpreadStats || {},
      options: {
        _preNormalized: true,
        startTimeIso: f.startIso,
        endTimeIso: f.endIso,
        evaluationStride: 1,
        initialEquityUsd,
        minLotOverride: minLot,
        lotStepOverride: lotStep
      }
    });
    const fDd = Number(rep.summary?.maxDrawdownPct ?? rep.metrics?.maxDrawdownPct ?? 0);
    if (fDd > worstFoldDd) worstFoldDd = fDd;
    for (const t of (rep.trades || [])) {
      allTrades.push({
        ts: t.resolvedAt || t.exitTimeUtcIso || t.closedAtUtc || t.openedAt,
        usd: Number(t.netPnlUsd ?? t.pnlUsd ?? 0)
      });
    }
  }
  allTrades.sort((a, b) => a.ts.localeCompare(b.ts));
  let eq = initialEquityUsd, pk = initialEquityUsd, chDd = 0;
  for (const t of allTrades) {
    eq += t.usd;
    if (eq > pk) pk = eq;
    const d = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
    if (d > chDd) chDd = d;
  }
  return { trades: allTrades, netPnlUsd: r2(eq - initialEquityUsd), maxDrawdownPct: r2(Math.max(chDd, worstFoldDd)) };
}

function monthlyMap(events) {
  const m = new Map();
  for (const e of events) {
    const ym = String(e.ts || '').slice(0, 7);
    if (!ym) continue;
    m.set(ym, (m.get(ym) || 0) + e.usd);
  }
  return m;
}
function monthlySharpe(vals) {
  if (vals.length < 2) return 0;
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (vals.length - 1));
  return sd > 0 ? (mean / sd) * Math.sqrt(12) : 0;
}

const portfolioSynergyByRisk = {};
for (const sc of [
  { id: 'MICRO_10K_001', equity: 10000, minLot: 0.01, lotStep: 0.01 },
  { id: 'STD_25K_010', equity: 25000, minLot: 0.10, lotStep: 0.10 }
]) {
  const g5 = await runGen5Exact4FoldOos({ initialEquityUsd: sc.equity, minLot: sc.minLot, lotStep: sc.lotStep });
  const g5Mo = monthlyMap(g5.trades);
  const g5MSharpe = r2(monthlySharpe(Array.from(g5Mo.keys()).sort().map((ym) => g5Mo.get(ym) || 0)));

  console.log(`\n  Scenario ${sc.id} ($${sc.equity}/${sc.minLot}) — Gen-5 Baseline: ${g5.trades.length}tr | Net $${g5.netPnlUsd} | MaxDD ${g5.maxDrawdownPct}% | MoSharpe ${g5MSharpe}`);
  portfolioSynergyByRisk[sc.id] = {
    gen5Standalone: { trades: g5.trades.length, netPnlUsd: g5.netPnlUsd, maxDrawdownPct: g5.maxDrawdownPct, monthlySharpe: g5MSharpe },
    byRiskTier: {}
  };

  for (const riskPct of RISK_TIERS) {
    const rk = `${riskPct.toFixed(2)}%`;
    const nasEvents = winOosTradesByRiskAndProfile[rk][sc.id].map((t) => ({ ts: t.resolvedAt, usd: t.netUsd }));
    const nMo = monthlyMap(nasEvents);
    const months = Array.from(new Set([...g5Mo.keys(), ...nMo.keys()])).sort();
    const xs = months.map((ym) => g5Mo.get(ym) || 0);
    const ys = months.map((ym) => nMo.get(ym) || 0);
    const combMo = months.map((_, idx) => xs[idx] + ys[idx]);
    const corr = r2(pearson(xs, ys));
    const combMSharpe = r2(monthlySharpe(combMo));

    const combinedEvents = [...g5.trades, ...nasEvents].sort((a, b) => a.ts.localeCompare(b.ts));
    let eq = sc.equity, pk = sc.equity, mdd = 0;
    for (const e of combinedEvents) {
      eq += e.usd;
      if (eq > pk) pk = eq;
      const d = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
      if (d > mdd) mdd = d;
    }

    const nasUsd = r2(nasEvents.reduce((s, e) => s + e.usd, 0));
    const row = {
      monthlyCorrVsGen5: corr,
      nasOnlyNetUsd: nasUsd,
      combinedNetPnlUsd: r2(eq - sc.equity),
      combinedMaxDrawdownPct: r2(mdd),
      gen5MonthlySharpe: g5MSharpe,
      combinedMonthlySharpe: combMSharpe,
      sharpeDelta: r2(combMSharpe - g5MSharpe)
    };
    portfolioSynergyByRisk[sc.id].byRiskTier[rk] = row;
    console.log(`    + ${winningHybridId} @ ${rk}: Corr=${String(corr).padStart(5)} | CombNet=$${row.combinedNetPnlUsd} (NAS $${nasUsd}) | CombDD=${row.combinedMaxDrawdownPct}% | MoSharpe ${g5MSharpe} -> ${combMSharpe} (+${row.sharpeDelta})`);
  }
}

// Pick optimal calibrated risk tier strictly meeting BOTH 2022 DD <= 4.50% AND Combined OOS DD <= 4.50% (max Monthly Sharpe on $10k/0.01)
let optimalRiskPct = null;
let optimalSharpe = -Infinity;
for (const riskPct of [0.35, 0.40, 0.45]) {
  const rk = `${riskPct.toFixed(2)}%`;
  const rc = riskCalibration[rk].MICRO_10K_001;
  const syn = portfolioSynergyByRisk.MICRO_10K_001.byRiskTier[rk];
  if (rc.bear2022.maxDdPct <= 4.50 && syn.combinedMaxDrawdownPct <= 4.50 && syn.combinedMonthlySharpe > optimalSharpe) {
    optimalSharpe = syn.combinedMonthlySharpe;
    optimalRiskPct = riskPct;
  }
}
const calibratedRiskPct = optimalRiskPct ?? 0.35;
const calibratedRiskKey = `${calibratedRiskPct.toFixed(2)}%`;

// ============================================================================
// 8. STEP 3C: 27-GRID NEIGHBOR PLATEAU ON 2021–2023 BEAR MARKET WINDOW
// ============================================================================
console.log(`\n=== STEP 3C: 27-GRID PLATEAU CHECK ON 2021–2023 (${winningHybridId} @ ${calibratedRiskKey}, $10k/0.01) ===`);
const plateauRows = [];
for (const mrZTh of [-1.4, -1.6, -1.8]) {
  for (const trendErTh of [0.35, 0.40, 0.45]) {
    for (const trendSlPctCap of [0.0045, 0.0055, 0.0065]) {
      const fn = makeCandidateFn(winningHybridId, { mrZTh, trendErTh, trendSlPctCap });
      const r2123 = runH1SliceSim(fn, { startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z', initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: calibratedRiskPct });
      const r22 = runH1SliceSim(fn, { startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z', initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: calibratedRiskPct });
      const s2123 = summarize(r2123.trades, { initialEquityUsd: 10000, spanYears: 3.0, maxDrawdownPct: r2123.maxDrawdownPct });
      const s22 = summarize(r22.trades, { initialEquityUsd: 10000, spanYears: 1.0, maxDrawdownPct: r22.maxDrawdownPct });
      plateauRows.push({
        mrZTh, trendErTh, trendSlPctCap,
        netR2123: s2123.netR, pf2123: s2123.profitFactor, dd2123: s2123.maxDrawdownPct, ks2123: r2123.killSwitchTripped ? 1 : 0,
        netR2022: s22.netR, pf2022: s22.profitFactor, dd2022: s22.maxDrawdownPct, ks2022: r22.killSwitchTripped ? 1 : 0
      });
    }
  }
}

const nGrid = plateauRows.length;
const pos2123 = plateauRows.filter((x) => x.netR2123 > 0).length;
const zeroKs2123 = plateauRows.filter((x) => x.ks2123 === 0).length;
const bear22Clean = plateauRows.filter((x) => x.ks2123 === 0 && x.netR2022 >= -1.0).length;
const bear22Pos = plateauRows.filter((x) => x.netR2022 > 0).length;
const bear22Dd45 = plateauRows.filter((x) => x.dd2022 <= 4.50 && x.ks2022 === 0).length;
const sortBy = (arr, k) => arr.map((x) => x[k]).sort((a, b) => a - b);
const r2123Sorted = sortBy(plateauRows, 'netR2123');
const r22Sorted = sortBy(plateauRows, 'netR2022');
const dd22Sorted = sortBy(plateauRows, 'dd2022');
const medIdx = Math.floor(nGrid / 2);

const bear2022PlateauAudit = {
  strategyId: winningHybridId,
  calibratedRiskPct,
  gridSize: nGrid,
  profitable2021to2023Count: pos2123,
  profitable2021to2023Pct: r2((pos2123 / nGrid) * 100),
  zeroKillSwitchCount: zeroKs2123,
  zeroKillSwitchPct: r2((zeroKs2123 / nGrid) * 100),
  bear2022PositiveCount: bear22Pos,
  bear2022PositivePct: r2((bear22Pos / nGrid) * 100),
  bear2022GeMinus1RAndZeroKsCount: bear22Clean,
  bear2022GeMinus1RAndZeroKsPct: r2((bear22Clean / nGrid) * 100),
  bear2022DdLe450Count: bear22Dd45,
  bear2022DdLe450Pct: r2((bear22Dd45 / nGrid) * 100),
  netR2123Range: [r2123Sorted[0], r2123Sorted[medIdx], r2123Sorted[nGrid - 1]],
  netR2022Range: [r22Sorted[0], r22Sorted[medIdx], r22Sorted[nGrid - 1]],
  dd2022RangePct: [dd22Sorted[0], dd22Sorted[medIdx], dd22Sorted[nGrid - 1]]
};
console.log(JSON.stringify(bear2022PlateauAudit, null, 2));

// ============================================================================
// 9. STEP 4: STRICT 5-GATE OBJECTIVE GO / NO-GO VERDICT
// ============================================================================
const calMicro = riskCalibration[calibratedRiskKey].MICRO_10K_001;
const calSynMicro = portfolioSynergyByRisk.MICRO_10K_001.byRiskTier[calibratedRiskKey];

const gate1 = calMicro.period2021to2023.ks === 0 && calMicro.period2021to2023_stress2x.ks === 0 && calMicro.bear2022_stress2x.ks === 0;
const gate2 = calMicro.bear2022.maxDdPct <= 4.50;
const gate3 = calMicro.period2021to2023.netR > 0 && calMicro.oos2023to2026.netR > 0 && calMicro.period2021to2023_stress2x.pf >= 1.15 && calMicro.oos2023to2026_stress2x.pf >= 1.15;
const gate4 = calSynMicro.combinedMaxDrawdownPct <= 4.50 && calSynMicro.combinedMonthlySharpe > calSynMicro.gen5MonthlySharpe;
const gate5 = bear2022PlateauAudit.bear2022GeMinus1RAndZeroKsPct >= 75.0;

const gatesPassedCount = [gate1, gate2, gate3, gate4, gate5].filter(Boolean).length;
const finalVerdict = {
  selectedCandidate: winningHybridId,
  v3bBeatsV3StrictRule: { passed: v3bBeatsV3, winPctAcross27Neighbors: v3bWinsPct },
  calibratedRiskPct,
  optimalRiskMeetingBothDdCaps: optimalRiskPct,
  gates: {
    GATE_1_2022_SURVIVAL_ZERO_KS_2X: {
      passed: gate1,
      actual: { ks2123_1x: calMicro.period2021to2023.ks, ks2123_2x: calMicro.period2021to2023_stress2x.ks, ks2022_2x: calMicro.bear2022_stress2x.ks }
    },
    GATE_2_2022_BEAR_DD_LE_450: {
      passed: gate2,
      actual: { bear2022MaxDdPct: calMicro.bear2022.maxDdPct, bear2022NetR: calMicro.bear2022.netR, thresholdPct: 4.50 }
    },
    GATE_3_5Y_CONSISTENCY_AND_2X_PF: {
      passed: gate3,
      actual: { netR2123: calMicro.period2021to2023.netR, netROos2326: calMicro.oos2023to2026.netR, pf2123_2x: calMicro.period2021to2023_stress2x.pf, pfOos2326_2x: calMicro.oos2023to2026_stress2x.pf, minPf2x: 1.15 }
    },
    GATE_4_COMBINED_GEN5_PORTFOLIO_DD_AND_SHARPE: {
      passed: gate4,
      actual: { combinedMaxDdPct: calSynMicro.combinedMaxDrawdownPct, gen5MonthlySharpe: calSynMicro.gen5MonthlySharpe, combinedMonthlySharpe: calSynMicro.combinedMonthlySharpe, maxDdPct: 4.50 }
    },
    GATE_5_2022_PLATEAU_ANTI_OVERFIT: {
      passed: gate5,
      actual: { bear2022CleanPct: bear2022PlateauAudit.bear2022GeMinus1RAndZeroKsPct, zeroKsPct: bear2022PlateauAudit.zeroKillSwitchPct, thresholdPct: 75.0 }
    }
  },
  gatesPassed: `${gatesPassedCount}/5`,
  goNoGo: gatesPassedCount === 5 ? 'GO_CLEARED_FOR_SLEEVE2_SANDBOX_PACKAGING' : 'CONDITIONAL_OR_NO_GO'
};

console.log('\n=== STEP 4: OBJECTIVE 5-GATE GO / NO-GO VERDICT ===');
console.log(JSON.stringify(finalVerdict, null, 2));

const blindedPayload = {
  schema: 'NAS100_BEAR2022_STRESS_BLINDED_V1',
  runTimestampEpochMs: Date.now(),
  elapsedSeconds: r2((Date.now() - t0) / 1000),
  antiLeakageScope: {
    preSliceOnly: true,
    wfaUsableEndUtc: canonicalWfaEndIso,
    sealedTailExcluded: true,
    lockedFilesModified: 0,
    registryMutated: false
  },
  dataProvenanceAudit,
  step2BearMarketHeadToHead: step2Results,
  m15PassiveGuardReference2023to2026: m15PassiveGuardRef,
  step3RiskCalibration: riskCalibration,
  step3PortfolioSynergyVsGen5: portfolioSynergyByRisk,
  step3Bear2022PlateauAudit: bear2022PlateauAudit,
  step4FinalVerdict: finalVerdict
};

// HARD ANTI-LEAKAGE FIREWALL CHECK ON ENTIRE SAVED PAYLOAD!
assertNoHoldoutLeakage(blindedPayload, { holdoutStartIso: canonicalCutoffIso });

fs.writeFileSync(OUTPUT_JSON_PATH, JSON.stringify(blindedPayload, null, 2), 'utf8');
console.log(`\n[OK] assertNoHoldoutLeakage PASSED (0 violations). Saved blinded stress audit -> ${OUTPUT_JSON_PATH}`);
