#!/usr/bin/env node
/**
 * ============================================================================
 * research_nas100_sleeve2_final_v4.mjs
 * ============================================================================
 * NAS100 Sleeve #2 Final Gate 3 Closure — Structural A1 -> A2 (Skip NY Open
 * 13-15 UTC) & F3 Efficiency Ablation (`5/5 GO` Verification):
 *   • C1: A2 (Skip NY Open 13-15 UTC) + F3 (ER >= 0.40) [Simplest]
 *   • C2: A2 (Skip NY Open + Causal D1 EMA200) + F3 (ER >= 0.40)
 *   • C3: A2 (Skip NY Open 13-15 UTC) + F3 (ER >= 0.45)
 *   • C4: A2 (Skip NY Open + Causal D1 EMA200) + F3 (ER >= 0.45)
 *
 * Strictly uses ONLY real local 5.3y NQ20R.GK data (`nas100_real_history_2021_2023.json`
 * + pre-Holdout slice of `mt5_history_3y_mixed.json` < 2026-04-24T00:00:00Z).
 * ZERO Holdout consumption; ZERO mutation of locked files or registry (9/10).
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';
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
const OUTPUT_JSON_PATH = path.join(ROOT, 'data', 'nas100_sleeve2_final_v4_blinded.json');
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
// 1. LOAD & STITCH REAL NATIVE 5.3-YEAR NQ20R.GK H1/H4/D1 (PRE-HOLDOUT STRICT)
// ============================================================================
const raw2123 = JSON.parse(fs.readFileSync(HIST_2123_PATH, 'utf8'));
const raw3y = JSON.parse(fs.readFileSync(HIST_3Y_PATH, 'utf8'));
const norm3yAll = normalizeHistoricalMt5DatasetToUtc(raw3y, { alreadyUtc: false });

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
const preCutoffFloorIso = `${canonicalCutoffIso.slice(0, 10)}T00:00:00.000Z`;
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

const norm2123H1 = normalizeHistoricalMt5DatasetToUtc({
  candlesBySymbol: { NAS100: raw2123.candlesByTimeframe.H1 },
  timeframesBySymbol: { NAS100: 'H1' }
}, { alreadyUtc: false }).candlesBySymbol.get('NAS100').candles;

const m15Pre3y = norm3yAll.candlesBySymbol.get('NAS100').candles.filter((c) => c.timeUtcIso < preCutoffFloorIso);
function resampleBars(bars, minutes) {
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
        open: b.open, high: b.high, low: b.low, close: b.close, volume: Number(b.volume || 0)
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

const h1From3yM15 = resampleBars(m15Pre3y, 60);
const first3yIso = h1From3yM15[0].timeUtcIso;
const h1Stitched = [
  ...norm2123H1
    .filter((b) => b.timeUtcIso < first3yIso)
    .map((b) => {
      const ms = Date.parse(b.timeUtcIso);
      return {
        bucket: ms, closeTimeMs: ms + 3600000, timeUtcIso: b.timeUtcIso,
        open: b.open, high: b.high, low: b.low, close: b.close, volume: Number(b.volume || 0)
      };
    }),
  ...h1From3yM15
];
const h4Stitched = resampleBars(h1Stitched, 240);

// Strictly causal completed UTC trading days (>= 6 H1 bars/day)
const d1Completed = [];
{
  let cur = null;
  for (let i = 0; i < h1Stitched.length; i++) {
    const b = h1Stitched[i];
    const dk = b.timeUtcIso.slice(0, 10);
    if (!cur || cur.dateKey !== dk) {
      if (cur && cur.bars >= 6) d1Completed.push(cur);
      cur = { dateKey: dk, closeTimeMs: b.closeTimeMs, open: b.open, high: b.high, low: b.low, close: b.close, bars: 1 };
    } else {
      cur.closeTimeMs = b.closeTimeMs;
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.bars++;
    }
  }
  if (cur && cur.bars >= 6) d1Completed.push(cur);
}

const h1ToPrevD1 = new Array(h1Stitched.length).fill(-1);
{
  let j = -1;
  for (let i = 0; i < h1Stitched.length; i++) {
    const dk = h1Stitched[i].timeUtcIso.slice(0, 10);
    while (j + 1 < d1Completed.length && d1Completed[j + 1].dateKey < dk && d1Completed[j + 1].closeTimeMs <= h1Stitched[i].closeTimeMs) {
      j++;
    }
    h1ToPrevD1[i] = j;
    if (j >= 0 && !(d1Completed[j].dateKey < dk && d1Completed[j].closeTimeMs <= h1Stitched[i].closeTimeMs)) {
      throw new Error('CAUSAL_D1_LOOKAHEAD_VIOLATION');
    }
  }
}

// ============================================================================
// 2. CAUSAL INDICATORS
// ============================================================================
function atrArr(bars, period = 14) {
  const out = new Array(bars.length).fill(NaN);
  let sum = 0;
  for (let i = 1; i < bars.length; i++) {
    const tr = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
    if (i <= period) { sum += tr; if (i === period) out[i] = sum / period; }
    else out[i] = (out[i - 1] * (period - 1) + tr) / period;
  }
  return out;
}
function emaArr(vals, period) {
  const out = new Array(vals.length).fill(NaN);
  const k = 2 / (period + 1);
  let s = 0;
  for (let i = 0; i < vals.length; i++) {
    if (i < period) { s += vals[i]; if (i === period - 1) out[i] = s / period; }
    else out[i] = vals[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}
function emaRecursiveArr(vals, period) {
  const out = new Array(vals.length);
  const k = 2 / (period + 1);
  out[0] = vals[0];
  for (let i = 1; i < vals.length; i++) out[i] = vals[i] * k + out[i - 1] * (1 - k);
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
    const g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
    if (i <= period) {
      ag += g; al += l;
      if (i === period) { ag /= period; al /= period; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); }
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
const h1ToClosedH4 = new Array(h1Stitched.length).fill(-1);
{
  let j4 = 0;
  for (let i = 0; i < h1Stitched.length; i++) {
    const closeMs = h1Stitched[i].closeTimeMs;
    while (j4 + 1 < h4Stitched.length && h4Stitched[j4 + 1].closeTimeMs <= closeMs) j4++;
    if (h4Stitched[j4].closeTimeMs <= closeMs) h1ToClosedH4[i] = j4;
  }
}

const d1C = d1Completed.map((d) => d.close);
const d1EmaCache = new Map();
function getD1Ema(period) {
  if (!d1EmaCache.has(period)) d1EmaCache.set(period, emaRecursiveArr(d1C, period));
  return d1EmaCache.get(period);
}
for (const p of [150, 200, 250]) getD1Ema(p);

// ============================================================================
// 3. EXACT BROKER .GK FRICTION & RISK KERNEL SIZING SIMULATOR
// ============================================================================
const nasSpreadStats = norm3yAll.realTickSpreadStats?.NAS100 || raw3y.realTickSpreadStats?.NAS100 || {};
const nasPhys = getInstrumentSpec('NAS100');
const BASE_SPREAD_PTS = Number(nasSpreadStats.medianSpreadPips || nasPhys.typicalSpreadPips || 2.0);
const BASE_SLIPPAGE_SIDE_PTS = PURGED_WFA_DEFAULTS.DEFAULT_SLIPPAGE_PIPS * nasPhys.pipSize; // 0.30 pt/side
const COMM_PER_LOT_RT_USD = PURGED_WFA_DEFAULTS.COMMISSION_PER_LOT_RT_USD; // $7.00
const SWAP_PER_LOT_DAY_USD = PURGED_WFA_DEFAULTS.SWAP_PER_LOT_PER_DAY_USD; // $4.50 (3x Wed)
const PT_VAL_USD = HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.NAS100; // $20/pt

function quantizeLotToStep(rawLot, minLot, lotStep, maxLot) {
  const safeMin = Math.max(0.01, Number(minLot) || 0.10);
  const safeStep = Math.max(0.01, Number(lotStep) || 0.10);
  const safeMax = Math.max(safeMin, Number(maxLot) || 5.0);
  if (!(rawLot >= safeMin)) return safeMin;
  const steps = Math.floor((rawLot + 1e-9) / safeStep);
  const q = Math.round(steps * safeStep * 100) / 100;
  return Math.max(safeMin, Math.min(safeMax, q));
}

function sizeNas100TierB({ equityUsd, slDist, targetRiskPct = 0.60, minLot = 0.01, lotStep = 0.01 }) {
  if (!(slDist > 0) || !(equityUsd > 0)) return { allowed: false, reason: 'INVALID_INPUT' };
  const clampedTarget = Math.min(Number(targetRiskPct), HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT);
  const riskPerLotUsd = slDist * PT_VAL_USD;
  const rawLots = (equityUsd * (clampedTarget / 100)) / riskPerLotUsd;
  const lots = quantizeLotToStep(rawLots, minLot, lotStep, HARD_RISK_CONSTITUTION.MAX_LOT_CAP);
  const actualRiskUsd = lots * riskPerLotUsd;
  const actualRiskPct = (actualRiskUsd / equityUsd) * 100;
  if (actualRiskPct > HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT) {
    return { allowed: false, reason: 'MIN_LOT_CEILING_BREACH' };
  }
  return { allowed: true, lots, actualRiskUsd, actualRiskPct: r2(actualRiskPct) };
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
// 4. STRUCTURAL ABLATION CANDIDATES: C1, C2, C3, C4 (ALL USE A2 SKIP NY OPEN!)
// ============================================================================
function makeA2({ zTh = -1.6, ibsTh = 0.25, rsiTh = 10, slMult = 2.2, slPctCap = 0.0080, useD1MacroGate = false, d1EmaPeriod = 200 } = {}) {
  const d1Ema = useD1MacroGate ? getD1Ema(d1EmaPeriod) : null;
  return (i, b) => {
    if (i < 205) return null;
    const hr = h1UtcHours[i];
    // Core structural rule: Skip NY Cash Open Shakeout Window (13:00-15:59 UTC)
    if (hr >= 13 && hr <= 15) return null;

    const h4i = h1ToClosedH4[i];
    if (h4i < 105) return null;

    if (useD1MacroGate) {
      const di = h1ToPrevD1[i];
      if (di < 0 || !(d1Completed[di].close > d1Ema[di])) return null;
    }

    const a = h1Atr14[i];
    const e200 = h1Ema200[i];
    const r2v = h1Rsi2[i];
    const z = h1Z20[i];
    if (!Number.isFinite(a) || !Number.isFinite(e200) || !Number.isFinite(z) || !Number.isFinite(r2v)) return null;
    const rng = b.high - b.low;
    if (!(rng > 0)) return null;
    const ibs = (b.close - b.low) / rng;

    if (b.close > e200 && h4Stitched[h4i].close > h4Ema100[h4i] && z < zTh && ibs < ibsTh && r2v < rsiTh) {
      const slDist = Math.min(a * slMult, b.close * slPctCap);
      return {
        engine: 'A2_LONG',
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

function makeF3({ erTh = 0.40, slPctCap = 0.0055, maxAtrPct = 0.0035 } = {}) {
  return (i, b) => {
    if (i < 205) return null;
    const hr = h1UtcHours[i];
    if (hr >= 13 && hr <= 15) return null;
    const a = h1Atr14[i];
    const e20 = h1Ema20[i];
    const e50 = h1Ema50[i];
    const e200 = h1Ema200[i];
    if (!Number.isFinite(a) || !Number.isFinite(e200)) return null;
    if ((a / b.close) > maxAtrPct) return null;
    if (h1Er14[i] < erTh) return null;

    let prevHi = -Infinity;
    let prevLo = Infinity;
    for (let k = i - 10; k < i; k++) {
      if (h1Stitched[k].high > prevHi) prevHi = h1Stitched[k].high;
      if (h1Stitched[k].low < prevLo) prevLo = h1Stitched[k].low;
    }
    const slDist = Math.min(a * 2.2, b.close * slPctCap);
    if (b.close > prevHi && e20 > e50 && b.close > e200) {
      return { engine: 'F3_LONG', dir: 'BUY', slDist, tpDist: slDist * 2.5, maxHoldBars: 48, checkDynamicExit: null };
    }
    if (b.close < prevLo && e20 < e50 && b.close < e200) {
      return { engine: 'F3_SHORT', dir: 'SELL', slDist, tpDist: slDist * 2.5, maxHoldBars: 48, checkDynamicExit: null };
    }
    return null;
  };
}

const VARIANT_DEFS = {
  C1: { id: 'C1', label: 'C1 — A2 (Skip NY Open) + F3 (ER >= 0.40) [Simplest]', useD1: false, baseEr: 0.40 },
  C2: { id: 'C2', label: 'C2 — A2 (Skip NY Open + D1 EMA200) + F3 (ER >= 0.40)', useD1: true, baseEr: 0.40 },
  C3: { id: 'C3', label: 'C3 — A2 (Skip NY Open) + F3 (ER >= 0.45)', useD1: false, baseEr: 0.45 },
  C4: { id: 'C4', label: 'C4 — A2 (Skip NY Open + D1 EMA200) + F3 (ER >= 0.45)', useD1: true, baseEr: 0.45 }
};

function makeCandidateFn(cid, overrides = {}) {
  const def = VARIANT_DEFS[cid];
  const a2 = makeA2({
    zTh: overrides.mrZTh ?? -1.6,
    ibsTh: overrides.mrIbsTh ?? 0.25,
    useD1MacroGate: def.useD1,
    d1EmaPeriod: overrides.d1EmaPeriod ?? 200
  });
  const f3 = makeF3({
    erTh: overrides.trendErTh ?? def.baseEr,
    slPctCap: overrides.trendSlPctCap ?? 0.0055
  });
  return (i, b) => a2(i, b) || f3(i, b);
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

  let pos = null;
  let pendingEntry = null;
  let pendingExitReason = null;
  let curUtcDay = null;
  let dailyRealizedUsd = 0;

  const trades = [];

  const closePosition = (rawExitPrice, barIso, reason, applySlippage = true) => {
    const isBuy = pos.dir === 'BUY';
    const exitSlip = applySlippage ? slipSide : 0;
    const fillExit = isBuy ? (rawExitPrice - halfSpread - exitSlip) : (rawExitPrice + halfSpread + exitSlip);

    const grossPts = isBuy ? (rawExitPrice - pos.rawEntryOpen) : (pos.rawEntryOpen - rawExitPrice);
    const grossUsd = grossPts * pos.lots * PT_VAL_USD;
    const commUsd = COMM_PER_LOT_RT_USD * pos.lots;
    const totalFrictionUsd = pos.entrySpreadUsd + halfSpread * pos.lots * PT_VAL_USD + pos.entrySlipUsd + exitSlip * pos.lots * PT_VAL_USD + commUsd + pos.swapUsd;

    const netPts = isBuy ? (fillExit - pos.fillEntry) : (pos.fillEntry - fillExit);
    const netUsd = netPts * pos.lots * PT_VAL_USD - commUsd - pos.swapUsd;

    const grossR = pos.initRiskUsd > 0 ? grossUsd / pos.initRiskUsd : 0;
    const frictionR = pos.initRiskUsd > 0 ? totalFrictionUsd / pos.initRiskUsd : 0;
    const netR = pos.initRiskUsd > 0 ? netUsd / pos.initRiskUsd : 0;

    const settleDelta = netUsd + pos.swapUsd;
    equityUsd += settleDelta;
    dailyRealizedUsd += settleDelta;

    trades.push({
      engine: pos.engine, dir: pos.dir, openedAt: pos.openedAt, resolvedAt: barIso, reason,
      lots: pos.lots, grossUsd: r2(grossUsd), frictionUsd: r2(totalFrictionUsd), netUsd: r2(netUsd),
      grossR: r4(grossR), frictionR: r4(frictionR), netR: r4(netR)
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
    if (utcDay !== curUtcDay) { curUtcDay = utcDay; dailyRealizedUsd = 0; }

    if (pos && pendingExitReason) closePosition(b.open, iso, pendingExitReason, true);

    if (pendingEntry && !pos && !killSwitchTripped) {
      const ord = pendingEntry;
      pendingEntry = null;
      const isBuy = ord.dir === 'BUY';
      const rawOpen = b.open;
      const fillEntry = isBuy ? (rawOpen + halfSpread + slipSide) : (rawOpen - halfSpread - slipSide);
      const slPrice = isBuy ? (fillEntry - ord.slDist) : (fillEntry + ord.slDist);
      const tpPrice = ord.tpDist ? (isBuy ? (fillEntry + ord.tpDist) : (fillEntry - ord.tpDist)) : null;

      const sz = sizeNas100TierB({ equityUsd, slDist: ord.slDist, targetRiskPct, minLot, lotStep });
      if (sz.allowed) {
        pos = {
          engine: ord.engine, dir: ord.dir, openedAt: iso, lastBarIso: iso, rawEntryOpen: rawOpen,
          fillEntry, slPrice, tpPrice, slDist: ord.slDist, lots: sz.lots,
          initRiskUsd: ord.slDist * sz.lots * PT_VAL_USD,
          entrySpreadUsd: halfSpread * sz.lots * PT_VAL_USD,
          entrySlipUsd: slipSide * sz.lots * PT_VAL_USD,
          swapUsd: 0, barsHeld: 0, maxHoldBars: ord.maxHoldBars, checkDynamicExit: ord.checkDynamicExit
        };
      }
    } else {
      pendingEntry = null;
    }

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
      if (hitSl) closePosition(pos.slPrice, iso, 'SL', true);
      else if (hitTp) closePosition(pos.tpPrice, iso, 'TP', false);
      else if (pos.checkDynamicExit && pos.checkDynamicExit(i, b)) pendingExitReason = 'MR_EXIT';
      else if (pos.barsHeld >= pos.maxHoldBars) pendingExitReason = 'TIME_EXIT';
    }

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
      if (pos) closePosition(b.close, iso, 'KILLSWITCH_FLATTEN', true);
      break;
    }

    const dailyPct = ((dailyRealizedUsd + floatingUsd) / Math.max(equityUsd, 1)) * 100;
    if (dailyPct <= -HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT) continue;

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
    trades, initialEquityUsd, finalEquityUsd: r2(equityUsd),
    netPnlUsd: r2(equityUsd - initialEquityUsd), maxDrawdownPct: r2(maxDrawdownPct), killSwitchTripped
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

  let eq = initialEquityUsd, pk = initialEquityUsd, tradeDd = 0;
  for (const t of trades) {
    eq += t.netUsd;
    if (eq > pk) pk = eq;
    const d = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
    if (d > tradeDd) tradeDd = d;
  }

  const byEngine = {};
  for (const t of trades) {
    if (!byEngine[t.engine]) byEngine[t.engine] = { trades: 0, wins: 0, netR: 0 };
    byEngine[t.engine].trades++;
    if (t.netR > 0) byEngine[t.engine].wins++;
    byEngine[t.engine].netR += t.netR;
  }
  for (const k of Object.keys(byEngine)) {
    byEngine[k].wrPct = r2((byEngine[k].wins / Math.max(1, byEngine[k].trades)) * 100);
    byEngine[k].netR = r2(byEngine[k].netR);
  }

  const cagrPct = spanYears >= 0.5 && initialEquityUsd > 0 && (initialEquityUsd + netUsd) > 0
    ? r2((Math.pow((initialEquityUsd + netUsd) / initialEquityUsd, 1 / spanYears) - 1) * 100)
    : 0;

  return {
    trades: n, winRatePct: n ? r2((wins.length / n) * 100) : 0,
    grossR: r2(grossR), frictionR: r2(frictionR), netR: r2(netR), expectancyR: r3(meanR),
    profitFactor: negR > 0 ? r2(posR / negR) : (posR > 0 ? 99 : 0),
    sharpeRatio: r2(sharpe), maxDrawdownPct: r2(maxDrawdownPct !== null ? maxDrawdownPct : tradeDd),
    netPnlUsd: r2(netUsd), cagrPct, byEngine
  };
}

function run4FoldOosH1(sigFn, opts = {}) {
  const allTrades = [];
  let posFolds = 0, ksFolds = 0, worstFoldDd = 0;
  const foldNetRs = [];
  for (const f of WFA_FOLDS) {
    const res = runH1SliceSim(sigFn, { ...opts, startIso: f.startIso, endIso: f.endIso });
    const fSpan = (Date.parse(f.endIso) - Date.parse(f.startIso)) / (365.25 * 86400000);
    const s = summarize(res.trades, { initialEquityUsd: opts.initialEquityUsd || 10000, spanYears: fSpan, maxDrawdownPct: res.maxDrawdownPct });
    if (s.netR > 0 && !res.killSwitchTripped) posFolds++;
    if (res.killSwitchTripped) ksFolds++;
    if (res.maxDrawdownPct > worstFoldDd) worstFoldDd = res.maxDrawdownPct;
    foldNetRs.push(s.netR);
    allTrades.push(...res.trades);
  }
  let eq = opts.initialEquityUsd || 10000, pk = eq, chDd = 0;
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
    ...sum, chainedMaxDrawdownPct: r2(effDd), worstFoldMaxDrawdownPct: r2(worstFoldDd),
    profitableFolds: `${posFolds}/${WFA_FOLDS.length}`, foldNetRs, killSwitchFolds: ksFolds, tradesList: allTrades
  };
}

// ============================================================================
// 5. STEP 1: CLEAN 4-WAY STRUCTURAL ABLATION (C1 vs C2 vs C3 vs C4)
// ============================================================================
const YEARS_5Y = [
  { id: '2021', s: '2021-01-01', e: '2021-12-31' },
  { id: '2022', s: '2022-01-01', e: '2022-12-31' },
  { id: '2023', s: '2023-01-01', e: '2023-12-31' },
  { id: '2024', s: '2024-01-01', e: '2024-12-31' },
  { id: '2025', s: '2025-01-01', e: '2025-12-31' },
  { id: '2026_YTD', s: '2026-01-01', e: '2026-04-15' }
];

console.log('=== STEP 1: 4-WAY STRUCTURAL ABLATION (C1..C4, $10k/0.01 @ 0.60% Base & 0.25% Calibrated) ===');
const step1Ablation = {};

for (const cid of ['C1', 'C2', 'C3', 'C4']) {
  const def = VARIANT_DEFS[cid];
  const fn = makeCandidateFn(cid);
  const o60_1 = { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.60, spreadMult: 1.0, slippageMult: 1.0 };
  const o60_2 = { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.60, spreadMult: 2.0, slippageMult: 2.0 };
  const o25_1 = { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.25, spreadMult: 1.0, slippageMult: 1.0 };
  const o25_2 = { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.25, spreadMult: 2.0, slippageMult: 2.0 };

  const b22_60_1 = runH1SliceSim(fn, { ...o60_1, startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z' });
  const b22_25_1 = runH1SliceSim(fn, { ...o25_1, startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z' });
  const b22_25_2 = runH1SliceSim(fn, { ...o25_2, startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z' });
  const p21_60_1 = runH1SliceSim(fn, { ...o60_1, startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z' });
  const p21_60_2 = runH1SliceSim(fn, { ...o60_2, startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z' });
  const p21_25_2 = runH1SliceSim(fn, { ...o25_2, startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z' });
  const oos_60_1 = run4FoldOosH1(fn, o60_1);
  const oos_60_2 = run4FoldOosH1(fn, o60_2);
  const oos_25_1 = run4FoldOosH1(fn, o25_1);
  const oos_25_2 = run4FoldOosH1(fn, o25_2);
  const c53_60_1 = runH1SliceSim(fn, { ...o60_1, startIso: '2021-01-01T00:00:00.000Z', endIso: canonicalWfaEndIso });
  const c53_25_1 = runH1SliceSim(fn, { ...o25_1, startIso: '2021-01-01T00:00:00.000Z', endIso: canonicalWfaEndIso });

  const s22_60 = summarize(b22_60_1.trades, { spanYears: 1.0, maxDrawdownPct: b22_60_1.maxDrawdownPct });
  const s22_25 = summarize(b22_25_1.trades, { spanYears: 1.0, maxDrawdownPct: b22_25_1.maxDrawdownPct });
  const s22_25_2 = summarize(b22_25_2.trades, { spanYears: 1.0, maxDrawdownPct: b22_25_2.maxDrawdownPct });
  const s21_60_1 = summarize(p21_60_1.trades, { spanYears: 3.0, maxDrawdownPct: p21_60_1.maxDrawdownPct });
  const s21_60_2 = summarize(p21_60_2.trades, { spanYears: 3.0, maxDrawdownPct: p21_60_2.maxDrawdownPct });
  const s21_25_2 = summarize(p21_25_2.trades, { spanYears: 3.0, maxDrawdownPct: p21_25_2.maxDrawdownPct });
  const s53_60 = summarize(c53_60_1.trades, { spanYears: 5.29, maxDrawdownPct: c53_60_1.maxDrawdownPct });
  const s53_25 = summarize(c53_25_1.trades, { spanYears: 5.29, maxDrawdownPct: c53_25_1.maxDrawdownPct });

  const yearly = {};
  for (const yr of YEARS_5Y) {
    const yt = c53_60_1.trades.filter((t) => { const d = t.openedAt.slice(0, 10); return d >= yr.s && d <= yr.e; });
    yearly[yr.id] = summarize(yt, { spanYears: yr.id === '2026_YTD' ? 0.3 : 1.0 });
  }

  const gate3Pass = s21_60_1.netR > 0 && oos_60_1.netR > 0 && s21_60_2.profitFactor >= 1.15 && oos_60_2.profitFactor >= 1.15;
  const strip = ({ tradesList, ...rest }) => rest;

  step1Ablation[cid] = {
    id: cid, label: def.label,
    bear2022: { ...s22_60, ddAt025Pct: s22_25.maxDrawdownPct, stress2xNetR: s22_25_2.netR, stress2xPf: s22_25_2.profitFactor, ks2x: b22_25_2.killSwitchTripped ? 1 : 0 },
    period2021to2023_1x: { ...s21_60_1, ks: p21_60_1.killSwitchTripped ? 1 : 0 },
    period2021to2023_2x: { trades: s21_60_2.trades, netR: s21_60_2.netR, pf: s21_60_2.profitFactor, ddAt060Pct: s21_60_2.maxDrawdownPct, ddAt025Pct: s21_25_2.maxDrawdownPct, ks: p21_60_2.killSwitchTripped ? 1 : 0 },
    oos2023to2026_1x: { ...strip(oos_60_1), ddAt025Pct: oos_25_1.chainedMaxDrawdownPct },
    oos2023to2026_2x: { netR: oos_60_2.netR, pf: oos_60_2.profitFactor, ddAt060Pct: oos_60_2.chainedMaxDrawdownPct, ddAt025Pct: oos_25_2.chainedMaxDrawdownPct, ks: oos_60_2.killSwitchFolds },
    cont53y: { ...s53_60, ddAt025Pct: s53_25.maxDrawdownPct, netUsdAt025: s53_25.netPnlUsd, cagrAt025Pct: s53_25.cagrPct, ks: c53_60_1.killSwitchTripped ? 1 : 0 },
    yearly5y: yearly,
    gate3Passed: gate3Pass
  };

  console.log(`\n▶ ${def.label}`);
  console.log(`  2022 Bear    : ${s22_60.trades}tr | Net ${s22_60.netR}R | PF ${s22_60.profitFactor} | DD@0.25% ${s22_25.maxDrawdownPct}% | 2x: ${s22_25_2.netR}R (PF ${s22_25_2.profitFactor}) | Split ${JSON.stringify(s22_60.byEngine)}`);
  console.log(`  2021-2023 3y : 1x: ${s21_60_1.trades}tr ${s21_60_1.netR}R PF=${s21_60_1.profitFactor} DD@0.60=${s21_60_1.maxDrawdownPct}% | 2x: ${s21_60_2.netR}R PF=${s21_60_2.profitFactor} DD@0.25=${s21_25_2.maxDrawdownPct}% KS=${p21_60_2.killSwitchTripped?1:0} | Split ${JSON.stringify(s21_60_1.byEngine)}`);
  console.log(`  2023-2026 OOS: 1x: ${oos_60_1.trades}tr ${oos_60_1.netR}R PF=${oos_60_1.profitFactor} Sh=${oos_60_1.sharpeRatio} Folds=${oos_60_1.profitableFolds} DD@0.25=${oos_25_1.chainedMaxDrawdownPct}% | 2x: ${oos_60_2.netR}R PF=${oos_60_2.profitFactor} KS=${oos_60_2.killSwitchFolds}`);
  console.log(`  5.3y Cont    : ${s53_60.trades}tr | Net ${s53_60.netR}R | PF ${s53_60.profitFactor} | DD@0.25=${s53_25.maxDrawdownPct}% | Yearly: ${YEARS_5Y.map((y) => `${y.id}:${yearly[y.id].netR}R`).join(' | ')}`);
  console.log(`  Gate 3 (2x PF >= 1.15 BOTH windows): ${gate3Pass ? 'PASS ✅' : 'FAIL ❌'}`);
}

// Strict parsimony order C1 -> C2 -> C3 -> C4
const passingCands = ['C1', 'C2', 'C3', 'C4'].filter((id) => step1Ablation[id].gate3Passed);
console.log(`\n>>> GATE 3 PASSING CANDIDATES (in parsimony order): [${passingCands.join(', ')}]`);

// ============================================================================
// 6. STEP 2: CENTERED DUAL-WINDOW 27-GRID ANTI-OVERFIT PLATEAU (ON ALL PASSING CANDIDATES, OR TOP 2)
// ============================================================================
const plateauTargets = passingCands.length > 0 ? passingCands : ['C3', 'C4'];
const dualPlateauByCandidate = {};

function runCentered27Grid(cid) {
  const def = VARIANT_DEFS[cid];
  const erGrid = def.baseEr === 0.45 ? [0.42, 0.45, 0.48] : [0.35, 0.40, 0.45];
  const zGrid = [-1.4, -1.6, -1.8];
  const thirdGrid = def.useD1 ? [150, 200, 250] : [0.0048, 0.0055, 0.0062];
  const thirdName = def.useD1 ? 'd1EmaPeriod' : 'trendSlPctCap';

  const rows = [];
  for (const trendErTh of erGrid) {
    for (const mrZTh of zGrid) {
      for (const v3 of thirdGrid) {
        const cfg = { trendErTh, mrZTh, [thirdName]: v3 };
        const fn = makeCandidateFn(cid, cfg);
        const wA1 = runH1SliceSim(fn, { startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z', initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.25 });
        const wA2 = runH1SliceSim(fn, { startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z', initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.25, spreadMult: 2.0, slippageMult: 2.0 });
        const b22 = runH1SliceSim(fn, { startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z', initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.25 });
        const wB1 = run4FoldOosH1(fn, { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.25 });
        const wB2 = run4FoldOosH1(fn, { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, targetRiskPct: 0.25, spreadMult: 2.0, slippageMult: 2.0 });

        const sA1 = summarize(wA1.trades, { spanYears: 3.0, maxDrawdownPct: wA1.maxDrawdownPct });
        const sA2 = summarize(wA2.trades, { spanYears: 3.0, maxDrawdownPct: wA2.maxDrawdownPct });
        const s22 = summarize(b22.trades, { spanYears: 1.0, maxDrawdownPct: b22.maxDrawdownPct });

        rows.push({
          cfg,
          a_netR: sA1.netR, a_pf2x: sA2.profitFactor, a_dd: sA1.maxDrawdownPct, a_ks: (wA1.killSwitchTripped || wA2.killSwitchTripped) ? 1 : 0,
          b22_netR: s22.netR, b22_dd: s22.maxDrawdownPct,
          b_netR: wB1.netR, b_pf2x: wB2.profitFactor, b_sharpe: wB1.sharpeRatio, b_dd: wB1.chainedMaxDrawdownPct, b_ks: (wB1.killSwitchFolds > 0 || wB2.killSwitchFolds > 0) ? 1 : 0
        });
      }
    }
  }
  const n = rows.length;
  const pct = (c) => r2((c / n) * 100);
  const rng = (arr) => { const s = arr.slice().sort((a, b) => a - b); return [s[0], s[Math.floor(s.length / 2)], s[s.length - 1]]; };

  return {
    candidateId: cid,
    gridAxes: { trendErTh: erGrid, mrZTh: zGrid, [thirdName]: thirdGrid },
    gridSize: n,
    windowA_2021to2023: {
      profitablePct: pct(rows.filter((x) => x.a_netR > 0).length),
      zeroKsPct: pct(rows.filter((x) => x.a_ks === 0).length),
      bear2022Ge0RPct: pct(rows.filter((x) => x.b22_netR >= 0).length),
      bear2022GeMinus1RAndZeroKsPct: pct(rows.filter((x) => x.b22_netR >= -1.0 && x.a_ks === 0).length),
      stress2xPfGe115Pct: pct(rows.filter((x) => x.a_pf2x >= 1.15).length),
      netRRange: rng(rows.map((x) => x.a_netR)),
      stress2xPfRange: rng(rows.map((x) => x.a_pf2x)),
      maxDdRangePct: rng(rows.map((x) => x.a_dd)),
      bear2022NetRRange: rng(rows.map((x) => x.b22_netR))
    },
    windowB_2023to2026OOS: {
      profitablePct: pct(rows.filter((x) => x.b_netR > 0).length),
      zeroKsPct: pct(rows.filter((x) => x.b_ks === 0).length),
      stress2xPfGe115Pct: pct(rows.filter((x) => x.b_pf2x >= 1.15).length),
      sharpeGe125Pct: pct(rows.filter((x) => x.b_sharpe >= 1.25).length),
      netRRange: rng(rows.map((x) => x.b_netR)),
      stress2xPfRange: rng(rows.map((x) => x.b_pf2x)),
      sharpeRange: rng(rows.map((x) => x.b_sharpe)),
      maxDdRangePct: rng(rows.map((x) => x.b_dd))
    }
  };
}

console.log('\n=== STEP 2: CENTERED DUAL-WINDOW 27-GRID ANTI-OVERFIT PLATEAU ===');
for (const cid of plateauTargets) {
  const res = runCentered27Grid(cid);
  dualPlateauByCandidate[cid] = res;
  console.log(`\n▶ ${cid} Centered 27-Grid ${JSON.stringify(res.gridAxes)}:`);
  console.log(`  WinA (21-23): Prof=${res.windowA_2021to2023.profitablePct}% | 0KS=${res.windowA_2021to2023.zeroKsPct}% | 2022>=0R=${res.windowA_2021to2023.bear2022Ge0RPct}% | 2xPF>=1.15=${res.windowA_2021to2023.stress2xPfGe115Pct}% | NetR=${JSON.stringify(res.windowA_2021to2023.netRRange)} | 2xPF=${JSON.stringify(res.windowA_2021to2023.stress2xPfRange)} | DD=${JSON.stringify(res.windowA_2021to2023.maxDdRangePct)}`);
  console.log(`  WinB (OOS)  : Prof=${res.windowB_2023to2026OOS.profitablePct}% | 0KS=${res.windowB_2023to2026OOS.zeroKsPct}% | 2xPF>=1.15=${res.windowB_2023to2026OOS.stress2xPfGe115Pct}% | Sh>=1.25=${res.windowB_2023to2026OOS.sharpeGe125Pct}% | NetR=${JSON.stringify(res.windowB_2023to2026OOS.netRRange)} | 2xPF=${JSON.stringify(res.windowB_2023to2026OOS.stress2xPfRange)} | Sh=${JSON.stringify(res.windowB_2023to2026OOS.sharpeRange)}`);
}

// Select winner: simplest Gate-3-passing candidate whose centered plateau is broad (preferring simplest passing, checking if a higher candidate is strictly needed for broad >=75% 2xPF plateau)
let selectedWinnerId = passingCands[0] || plateauTargets[0];
// If simplest passing candidate has < 75% WinA 2xPF>=1.15 while another passing candidate has >= 75%, note both and prefer the one clearing broad plateau!
const broadPlateauPassers = passingCands.filter((cid) => dualPlateauByCandidate[cid].windowA_2021to2023.stress2xPfGe115Pct >= 75.0 && dualPlateauByCandidate[cid].windowB_2023to2026OOS.stress2xPfGe115Pct >= 75.0);
if (broadPlateauPassers.length > 0) {
  selectedWinnerId = broadPlateauPassers[0]; // simplest candidate with >= 75% broad plateau in BOTH windows!
}
console.log(`\n>>> SELECTED WINNER FOR STEP 3 & STEP 4: ${selectedWinnerId} (${VARIANT_DEFS[selectedWinnerId].label})`);

// ============================================================================
// 7. STEP 3: MICRO-LOT RISK CALIBRATION (0.20%, 0.25%, 0.30%) & GEN-5 SYNERGY
// ============================================================================
console.log(`\n=== STEP 3: MICRO-LOT RISK CALIBRATION & GEN-5 SYNERGY (${selectedWinnerId}) ===`);
const RISK_TIERS = [0.20, 0.25, 0.30];
const MICRO_PROFILES = [
  { id: 'MICRO_10K_001', label: '$10k / 0.01 (Micro)', equity: 10000, minLot: 0.01, lotStep: 0.01 },
  { id: 'MICRO_25K_001', label: '$25k / 0.01 (Micro)', equity: 25000, minLot: 0.01, lotStep: 0.01 }
];

const winFn = makeCandidateFn(selectedWinnerId);
const standaloneByProfile = {};
const nasOosTrades = {};

for (const p of MICRO_PROFILES) {
  standaloneByProfile[p.id] = {};
  nasOosTrades[p.id] = {};
  for (const riskPct of RISK_TIERS) {
    const rk = `${riskPct.toFixed(2)}%`;
    const bo = { initialEquityUsd: p.equity, minLot: p.minLot, lotStep: p.lotStep, targetRiskPct: riskPct };
    const b22_1 = runH1SliceSim(winFn, { ...bo, startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z' });
    const b22_2 = runH1SliceSim(winFn, { ...bo, startIso: '2022-01-01T00:00:00.000Z', endIso: '2023-01-01T00:00:00.000Z', spreadMult: 2.0, slippageMult: 2.0 });
    const p21_1 = runH1SliceSim(winFn, { ...bo, startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z' });
    const p21_2 = runH1SliceSim(winFn, { ...bo, startIso: '2021-01-01T00:00:00.000Z', endIso: '2024-01-01T00:00:00.000Z', spreadMult: 2.0, slippageMult: 2.0 });
    const oos1 = run4FoldOosH1(winFn, bo);
    const oos2 = run4FoldOosH1(winFn, { ...bo, spreadMult: 2.0, slippageMult: 2.0 });
    const c53 = runH1SliceSim(winFn, { ...bo, startIso: '2021-01-01T00:00:00.000Z', endIso: canonicalWfaEndIso });

    nasOosTrades[p.id][rk] = oos1.tradesList;

    const s22_1 = summarize(b22_1.trades, { initialEquityUsd: p.equity, spanYears: 1.0, maxDrawdownPct: b22_1.maxDrawdownPct });
    const s22_2 = summarize(b22_2.trades, { initialEquityUsd: p.equity, spanYears: 1.0, maxDrawdownPct: b22_2.maxDrawdownPct });
    const s21_1 = summarize(p21_1.trades, { initialEquityUsd: p.equity, spanYears: 3.0, maxDrawdownPct: p21_1.maxDrawdownPct });
    const s21_2 = summarize(p21_2.trades, { initialEquityUsd: p.equity, spanYears: 3.0, maxDrawdownPct: p21_2.maxDrawdownPct });
    const s53 = summarize(c53.trades, { initialEquityUsd: p.equity, spanYears: 5.29, maxDrawdownPct: c53.maxDrawdownPct });

    standaloneByProfile[p.id][rk] = {
      bear2022: { netR: s22_1.netR, pf: s22_1.profitFactor, maxDdPct: s22_1.maxDrawdownPct, stress2xNetR: s22_2.netR, stress2xPf: s22_2.profitFactor, ks: b22_1.killSwitchTripped ? 1 : 0, ks2x: b22_2.killSwitchTripped ? 1 : 0 },
      period2021to2023_1x: { trades: s21_1.trades, netR: s21_1.netR, pf: s21_1.profitFactor, maxDdPct: s21_1.maxDrawdownPct, ks: p21_1.killSwitchTripped ? 1 : 0 },
      period2021to2023_2x: { netR: s21_2.netR, pf: s21_2.profitFactor, maxDdPct: s21_2.maxDrawdownPct, ks: p21_2.killSwitchTripped ? 1 : 0 },
      oos2023to2026_1x: { trades: oos1.trades, netR: oos1.netR, pf: oos1.profitFactor, sharpe: oos1.sharpeRatio, maxDdPct: oos1.chainedMaxDrawdownPct, folds: oos1.profitableFolds, ks: oos1.killSwitchFolds },
      oos2023to2026_2x: { netR: oos2.netR, pf: oos2.profitFactor, maxDdPct: oos2.chainedMaxDrawdownPct, ks: oos2.killSwitchFolds },
      cont53y: { trades: s53.trades, netR: s53.netR, netPnlUsd: s53.netPnlUsd, cagrPct: s53.cagrPct, pf: s53.profitFactor, maxDdPct: s53.maxDrawdownPct, ks: c53.killSwitchTripped ? 1 : 0 }
    };

    console.log(`  ${p.id.padEnd(13)} @ ${rk} | 22Bear DD=${s22_1.maxDrawdownPct}% (${s22_1.netR}R, 2x=${s22_2.netR}R) | 21-23 2x PF=${s21_2.profitFactor} DD=${s21_2.maxDrawdownPct}% | OOS ${oos1.netR}R PF=${oos1.profitFactor} Sh=${oos1.sharpeRatio} DD=${oos1.chainedMaxDrawdownPct}% (2x PF=${oos2.profitFactor}) | 5.3y $${s53.netPnlUsd} (CAGR ${s53.cagrPct}%, DD ${s53.maxDrawdownPct}%) KS=${c53.killSwitchTripped?1:0}`);
  }
}

// Gen-5 fde8d623 exact 4-Fold OOS synergy across BOTH micro profiles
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
        _preNormalized: true, startTimeIso: f.startIso, endTimeIso: f.endIso,
        evaluationStride: 1, initialEquityUsd, minLotOverride: minLot, lotStepOverride: lotStep
      }
    });
    const fDd = Number(rep.summary?.maxDrawdownPct ?? rep.metrics?.maxDrawdownPct ?? 0);
    if (fDd > worstFoldDd) worstFoldDd = fDd;
    for (const t of (rep.trades || [])) {
      allTrades.push({ ts: t.resolvedAt || t.exitTimeUtcIso || t.closedAtUtc || t.openedAt, usd: Number(t.netPnlUsd ?? t.pnlUsd ?? 0) });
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

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 2) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); dx += (xs[i] - mx) ** 2; dy += (ys[i] - my) ** 2; }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}
function monthlyMap(events) {
  const m = new Map();
  for (const e of events) { const ym = String(e.ts || '').slice(0, 7); if (ym) m.set(ym, (m.get(ym) || 0) + e.usd); }
  return m;
}
function monthlySharpe(vals) {
  if (vals.length < 2) return 0;
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (vals.length - 1));
  return sd > 0 ? (mean / sd) * Math.sqrt(12) : 0;
}

console.log('\n--- Combined Portfolio Synergy vs Gen-5 fde8d623 (Exact 4-Fold OOS) ---');
const combinedSynergy = {};
for (const p of MICRO_PROFILES) {
  const g5 = await runGen5Exact4FoldOos({ initialEquityUsd: p.equity, minLot: p.minLot, lotStep: p.lotStep });
  const g5Mo = monthlyMap(g5.trades);
  const g5MSharpe = r2(monthlySharpe(Array.from(g5Mo.keys()).sort().map((ym) => g5Mo.get(ym) || 0)));

  console.log(`\n  Profile ${p.id} (${p.label}) — Gen-5 Alone: ${g5.trades.length}tr | Net $${g5.netPnlUsd} | MaxDD ${g5.maxDrawdownPct}% | MoSharpe ${g5MSharpe}`);
  combinedSynergy[p.id] = {
    gen5Standalone: { trades: g5.trades.length, netPnlUsd: g5.netPnlUsd, maxDrawdownPct: g5.maxDrawdownPct, monthlySharpe: g5MSharpe },
    byRiskTier: {}
  };

  for (const riskPct of RISK_TIERS) {
    const rk = `${riskPct.toFixed(2)}%`;
    const nasEvents = nasOosTrades[p.id][rk].map((t) => ({ ts: t.resolvedAt, usd: t.netUsd }));
    const nMo = monthlyMap(nasEvents);
    const months = Array.from(new Set([...g5Mo.keys(), ...nMo.keys()])).sort();
    const xs = months.map((ym) => g5Mo.get(ym) || 0);
    const ys = months.map((ym) => nMo.get(ym) || 0);
    const combMo = months.map((_, idx) => xs[idx] + ys[idx]);
    const corr = r2(pearson(xs, ys));
    const combMSharpe = r2(monthlySharpe(combMo));

    const combinedEvents = [...g5.trades, ...nasEvents].sort((a, b) => a.ts.localeCompare(b.ts));
    let eq = p.equity, pk = p.equity, mdd = 0;
    const dayPnl = new Map();
    const dayStartEq = new Map();
    for (const e of combinedEvents) {
      const dk = String(e.ts || '').slice(0, 10);
      if (dk && !dayStartEq.has(dk)) dayStartEq.set(dk, eq);
      eq += e.usd;
      if (dk) dayPnl.set(dk, (dayPnl.get(dk) || 0) + e.usd);
      if (eq > pk) pk = eq;
      const d = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
      if (d > mdd) mdd = d;
    }
    let worstDayLossPct = 0;
    for (const [dk, pnl] of dayPnl.entries()) {
      const dayPct = (pnl / Math.max(dayStartEq.get(dk) || p.equity, 1)) * 100;
      if (dayPct < worstDayLossPct) worstDayLossPct = dayPct;
    }

    const nasUsd = r2(nasEvents.reduce((s, e) => s + e.usd, 0));
    const combNetUsd = r2(eq - p.equity);
    const liftPct = g5.netPnlUsd > 0 ? r2(((combNetUsd - g5.netPnlUsd) / g5.netPnlUsd) * 100) : 0;

    const row = {
      monthlyCorrVsGen5: corr, nasOnlyNetUsd: nasUsd, combinedNetPnlUsd: combNetUsd,
      netLiftPctOverGen5: liftPct, combinedMaxDrawdownPct: r2(mdd), marginBelow450Pct: r2(4.50 - mdd),
      gen5MonthlySharpe: g5MSharpe, combinedMonthlySharpe: combMSharpe, sharpeDelta: r2(combMSharpe - g5MSharpe),
      worstSingleDayPct: r2(worstDayLossPct), withinDailyCap350: worstDayLossPct > -3.50
    };
    combinedSynergy[p.id].byRiskTier[rk] = row;
    console.log(`    @ ${rk}: Corr=${String(corr).padStart(5)} | CombNet=$${combNetUsd} (+${liftPct}%) | CombDD=${row.combinedMaxDrawdownPct}% (margin ${row.marginBelow450Pct>=0?'+':''}${row.marginBelow450Pct}%) | MoSharpe ${g5MSharpe} -> ${combMSharpe} (${row.sharpeDelta>=0?'+':''}${row.sharpeDelta}) | WorstDay=${row.worstSingleDayPct}%`);
  }
}

// ============================================================================
// 8. STEP 4: FINAL UNCOMPROMISED 5-GATE SIGN-OFF
// ============================================================================
const winPlateau = dualPlateauByCandidate[selectedWinnerId];
const finalVerdicts = {};
for (const p of MICRO_PROFILES) {
  let chosenRisk = 0.25;
  let bestSharpe = -Infinity;
  let found = false;
  for (const rp of RISK_TIERS) {
    const rk = `${rp.toFixed(2)}%`;
    const syn = combinedSynergy[p.id].byRiskTier[rk];
    if (syn.combinedMaxDrawdownPct <= 4.50 && syn.withinDailyCap350 && syn.combinedMonthlySharpe > bestSharpe) {
      bestSharpe = syn.combinedMonthlySharpe;
      chosenRisk = rp;
      found = true;
    }
  }
  if (!found) {
    let minDd = Infinity;
    for (const rp of RISK_TIERS) {
      const dd = combinedSynergy[p.id].byRiskTier[`${rp.toFixed(2)}%`].combinedMaxDrawdownPct;
      if (dd < minDd) { minDd = dd; chosenRisk = rp; }
    }
  }
  const rk = `${chosenRisk.toFixed(2)}%`;
  const st = standaloneByProfile[p.id][rk];
  const syn = combinedSynergy[p.id].byRiskTier[rk];

  const g1 = st.bear2022.ks === 0 && st.bear2022.ks2x === 0 && st.period2021to2023_1x.ks === 0 && st.period2021to2023_2x.ks === 0 && st.oos2023to2026_1x.ks === 0 && st.oos2023to2026_2x.ks === 0 && st.cont53y.ks === 0;
  const g2 = st.bear2022.maxDdPct <= 4.50 && st.bear2022.netR >= 0 && st.bear2022.stress2xNetR >= 0;
  const g3 = st.period2021to2023_1x.netR > 0 && st.oos2023to2026_1x.netR > 0 && st.period2021to2023_2x.pf >= 1.15 && st.oos2023to2026_2x.pf >= 1.15;
  const g4 = syn.combinedMaxDrawdownPct <= 4.50 && syn.withinDailyCap350 && syn.combinedMonthlySharpe > syn.gen5MonthlySharpe;
  const g5 = winPlateau.windowA_2021to2023.profitablePct >= 75.0 &&
    winPlateau.windowA_2021to2023.zeroKsPct >= 75.0 &&
    winPlateau.windowA_2021to2023.bear2022GeMinus1RAndZeroKsPct >= 75.0 &&
    winPlateau.windowB_2023to2026OOS.profitablePct >= 75.0 &&
    winPlateau.windowB_2023to2026OOS.zeroKsPct >= 75.0;

  const passedCount = [g1, g2, g3, g4, g5].filter(Boolean).length;
  finalVerdicts[p.id] = {
    profileId: p.id,
    candidateId: selectedWinnerId,
    calibratedRiskPct: chosenRisk,
    gates: {
      GATE_1_SURVIVAL_ZERO_KS_2X: { passed: g1, actual: { ks22_2x: st.bear2022.ks2x, ks2123_2x: st.period2021to2023_2x.ks, ksOos_2x: st.oos2023to2026_2x.ks, ks53y: st.cont53y.ks } },
      GATE_2_2022_BEAR_RESILIENCE: { passed: g2, actual: { bear2022MaxDdPct: st.bear2022.maxDdPct, bear2022NetR: st.bear2022.netR, bear2022_2xNetR: st.bear2022.stress2xNetR } },
      GATE_3_DUAL_ERA_2X_PF_GE_115: { passed: g3, actual: { netR2123: st.period2021to2023_1x.netR, pf2123_2x: st.period2021to2023_2x.pf, netROos: st.oos2023to2026_1x.netR, pfOos_2x: st.oos2023to2026_2x.pf } },
      GATE_4_COMBINED_PORTFOLIO_CAP: { passed: g4, actual: { combinedMaxDdPct: syn.combinedMaxDrawdownPct, marginBelow450Pct: syn.marginBelow450Pct, worstDayPct: syn.worstSingleDayPct, gen5MoSharpe: syn.gen5MonthlySharpe, combMoSharpe: syn.combinedMonthlySharpe } },
      GATE_5_CENTERED_DUAL_PLATEAU: { passed: g5, actual: { winA_profPct: winPlateau.windowA_2021to2023.profitablePct, winA_bear22CleanPct: winPlateau.windowA_2021to2023.bear2022GeMinus1RAndZeroKsPct, winA_2xPf115Pct: winPlateau.windowA_2021to2023.stress2xPfGe115Pct, winB_profPct: winPlateau.windowB_2023to2026OOS.profitablePct, winB_2xPf115Pct: winPlateau.windowB_2023to2026OOS.stress2xPfGe115Pct } }
    },
    gatesPassed: `${passedCount}/5`,
    verdict: passedCount === 5 ? 'GO_5_OF_5' : 'NO_GO'
  };
}

console.log('\n=== STEP 4: FINAL UNCOMPROMISED 5-GATE SIGN-OFF ===');
console.log(JSON.stringify(finalVerdicts, null, 2));

const blindedPayload = {
  schema: 'NAS100_SLEEVE2_FINAL_V4_BLINDED_V1',
  runTimestampEpochMs: Date.now(),
  elapsedSeconds: r2((Date.now() - t0) / 1000),
  antiLeakageScope: {
    preSliceOnly: true,
    wfaUsableEndUtc: canonicalWfaEndIso,
    sealedTailExcluded: true,
    lockedFilesModified: 0,
    registryMutated: false
  },
  step1Ablation,
  gate3PassingCandidates: passingCands,
  selectedWinnerId,
  step2CenteredDualPlateau: dualPlateauByCandidate,
  step3StandaloneMicro: standaloneByProfile,
  step3CombinedSynergyVsGen5: combinedSynergy,
  step4FinalVerdicts: finalVerdicts
};

assertNoHoldoutLeakage(blindedPayload, { holdoutStartIso: canonicalCutoffIso });
fs.writeFileSync(OUTPUT_JSON_PATH, JSON.stringify(blindedPayload, null, 2), 'utf8');
console.log(`\n[OK] assertNoHoldoutLeakage PASSED (0 violations). Saved blinded audit -> ${OUTPUT_JSON_PATH}`);
