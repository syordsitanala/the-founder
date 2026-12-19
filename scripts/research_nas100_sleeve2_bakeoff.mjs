#!/usr/bin/env node
/**
 * ============================================================================
 * research_nas100_sleeve2_bakeoff.mjs
 * ============================================================================
 * Pure Offline Head-to-Head Research Bake-Off for NAS100 Sleeve #2:
 *   V1 — A2            : H1 Mean-Reversion Long-Only (Skip NY Open 13-15 UTC)
 *   V2 — NB            : M15 Causal 14-Day Noise Area + Session VWAP Momentum
 *                        (Zarattini et al. 2025/2026 adaptation, flat 15:45 ET)
 *   V3 — H             : H1 Dual-Regime Hybrid (A1 MR + F3 Vol-Shielded Trend)
 *   V4 — Triple-Engine : Adaptive Mutex (A2+ Anti-Falling-Knife + NB + F3)
 *
 * STRICT SAFETY & ANTI-LEAKAGE INVARIANTS:
 *   • Strictly pre-Holdout slice ONLY (`< canonicalHoldoutStartIso`), enforced
 *     via `assertNoHoldoutLeakage` from `src/evolution/telemetryCollector.js`.
 *   • Zero Stage 3 Sealed evaluation; zero mutation of `evolution_registry.json`.
 *   • Uses exact locked `HARD_RISK_CONSTITUTION`, `extractClockParts` (DST-aware
 *     America/New_York), and `calculateTierBBacktestSize` from the repository.
 *   • 100% causal bar-by-bar M15 simulation (next-bar open fills, conservative
 *     intra-bar stop-first evaluation, realistic .GK spread/slippage/comm/swap).
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  HARD_RISK_CONSTITUTION,
  extractClockParts
} from '../src/core/riskKernel.js';
import { getInstrumentSpec } from '../src/config/instrumentSpecs.js';
import {
  PURGED_WFA_DEFAULTS,
  TIMEFRAME_MINUTES,
  normalizeHistoricalMt5DatasetToUtc,
  calculateTierBBacktestSize,
  runStrategyBacktest
} from '../src/utils/quantValidationSuite.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const DATASET_PATH = path.join(ROOT, 'data', 'mt5_history_3y_mixed.json');
const OUTPUT_JSON_PATH = path.join(ROOT, 'data', 'nas100_sleeve2_bakeoff_blinded.json');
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

// ============================================================================
// 1. LOAD DATASET & DERIVE CANONICAL PRE-CUTOFF 4-FOLD WFA BOUNDARIES
// ============================================================================
const t0 = Date.now();
const rawDataset = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8'));
const normAll = normalizeHistoricalMt5DatasetToUtc(rawDataset, { alreadyUtc: false });

const warmupBars = PURGED_WFA_DEFAULTS.WARMUP_BARS;
let maxTfMin = 0;
let commonWarmupIso = null;
for (const d of normAll.candlesBySymbol.values()) {
  if (d.candles.length <= warmupBars + 5) continue;
  const tfm = TIMEFRAME_MINUTES[d.timeframe] || 60;
  if (tfm > maxTfMin) maxTfMin = tfm;
  const wIso = d.candles[warmupBars].timeUtcIso;
  if (!commonWarmupIso || wIso > commonWarmupIso) commonWarmupIso = wIso;
}
const coarseTimeSet = new Set();
for (const d of normAll.candlesBySymbol.values()) {
  if (d.candles.length <= warmupBars + 5) continue;
  if ((TIMEFRAME_MINUTES[d.timeframe] || 60) !== maxTfMin) continue;
  for (let i = warmupBars; i < d.candles.length; i++) {
    const iso = d.candles[i].timeUtcIso;
    if (iso >= commonWarmupIso) coarseTimeSet.add(iso);
  }
}
const coarseSorted = Array.from(coarseTimeSet).sort();
const totalCoarse = coarseSorted.length;
const sealedTailLen = Math.floor(totalCoarse * PURGED_WFA_DEFAULTS.HOLDOUT_RATIO);
const sealedCutoffIdx = totalCoarse - sealedTailLen;
const canonicalCutoffIso = coarseSorted[sealedCutoffIdx]; // 2026-04-24T11:00:00.000Z
// Strictly exclude entire calendar date of cutoff (2026-04-24) -> exact pre-slice 2023-12-03 -> 2026-04-23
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
  WFA_FOLDS.push({
    fold: f + 1,
    startIso: coarseSorted[sIdx],
    endIso: coarseSorted[eIdx]
  });
}

// HARD PRE-CUTOFF FILTER ON NAS100 M15 BARS (Strictly <= 2026-04-23, ZERO access to sealed tail!)
const nasRawInfo = normAll.candlesBySymbol.get('NAS100');
const m15 = nasRawInfo.candles.filter((c) => c.timeUtcIso < preCutoffFloorIso);
const nasSpreadStats = normAll.realTickSpreadStats?.NAS100 || rawDataset.realTickSpreadStats?.NAS100 || {};
const nasPhysSpec = getInstrumentSpec('NAS100');
const BASE_SPREAD_PTS = Number(nasSpreadStats.medianSpreadPips || nasPhysSpec.typicalSpreadPips || 2.0);
const BASE_SLIPPAGE_SIDE_PTS = PURGED_WFA_DEFAULTS.DEFAULT_SLIPPAGE_PIPS * nasPhysSpec.pipSize; // 0.30 pt per side = 0.60 pt RT
const COMM_PER_LOT_RT_USD = PURGED_WFA_DEFAULTS.COMMISSION_PER_LOT_RT_USD; // $7.00
const SWAP_PER_LOT_DAY_USD = PURGED_WFA_DEFAULTS.SWAP_PER_LOT_PER_DAY_USD; // $4.50 (3x Wed)
const PT_VAL_USD = HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.NAS100; // $20/point/1.00 lot

// ============================================================================
// 2. AUDIT DATA GRANULARITY, DST ALIGNMENT, AND VOLUME / VWAP COVERAGE
// ============================================================================
let posVolBars = 0;
let zeroVolBars = 0;
let missingVolBars = 0;
let minVol = Infinity;
let maxVol = 0;
let rthBarsTotal = 0;
let rthBarsPosVol = 0;

const barClock = new Array(m15.length);
const rthDayMeta = new Map(); // nyDateKey -> { bars: [{idx, nyMin, ...}], weekday }

for (let i = 0; i < m15.length; i++) {
  const b = m15[i];
  const v = b.volume;
  if (v === undefined || v === null || Number.isNaN(Number(v))) missingVolBars++;
  else if (Number(v) <= 0) zeroVolBars++;
  else {
    posVolBars++;
    if (v < minVol) minVol = v;
    if (v > maxVol) maxVol = v;
  }

  const clk = extractClockParts(b.timeUtcIso);
  const nyMin = clk.ny.hour * 60 + clk.ny.minute;
  const utcHour = Number(b.timeUtcIso.slice(11, 13));
  const utcMin = Number(b.timeUtcIso.slice(14, 16));
  const ms = Date.parse(b.timeUtcIso);

  const rec = {
    ms,
    utcDateKey: clk.utcDateKey,
    utcHour,
    utcMin,
    nyDateKey: clk.ny.dateKey,
    nyWeekday: clk.ny.weekday,
    nyHour: clk.ny.hour,
    nyMinute: clk.ny.minute,
    nyMin,
    isRth: clk.ny.weekday !== 'Sat' && clk.ny.weekday !== 'Sun' && nyMin >= 570 && nyMin < 960
  };
  barClock[i] = rec;

  if (rec.isRth) {
    rthBarsTotal++;
    if (Number(v) > 0) rthBarsPosVol++;
    if (!rthDayMeta.has(rec.nyDateKey)) {
      rthDayMeta.set(rec.nyDateKey, { indices: [], weekday: rec.nyWeekday });
    }
    rthDayMeta.get(rec.nyDateKey).indices.push(i);
  }
}

let rthDaysWith0930 = 0;
let rthDaysWith1545 = 0;
let rthEarlyCloseDays = 0;
const rthLastIdxByDay = new Map();
for (const [dk, meta] of rthDayMeta.entries()) {
  const lastIdx = meta.indices[meta.indices.length - 1];
  rthLastIdxByDay.set(dk, lastIdx);
  if (meta.indices.some((idx) => barClock[idx].nyMin === 570)) rthDaysWith0930++;
  if (meta.indices.some((idx) => barClock[idx].nyMin === 945)) rthDaysWith1545++;
  else rthEarlyCloseDays++;
}

const dataMicrostructureAudit = {
  preSliceStartUtc: m15[0].timeUtcIso,
  preSliceEndUtc: m15[m15.length - 1].timeUtcIso,
  wfaUsableEndUtc: canonicalWfaEndIso,
  totalM15Bars: m15.length,
  tickVolumeAudit: {
    positiveVolumeBars: posVolBars,
    zeroVolumeBars: zeroVolBars,
    missingVolumeBars: missingVolBars,
    coveragePct: r2((posVolBars / m15.length) * 100),
    rthCoveragePct: r2((rthBarsPosVol / Math.max(1, rthBarsTotal)) * 100),
    minVolume: minVol,
    maxVolume: maxVol,
    vwapModeUsed: posVolBars === m15.length ? 'TRUE_INTRADAY_TICK_VOLUME_VWAP' : 'CAUSAL_TWAP_FALLBACK'
  },
  nySessionDstAudit: {
    timezone: 'America/New_York',
    rthTradingDays: rthDayMeta.size,
    daysWithExact0930EtBar: rthDaysWith0930,
    daysWithExact1545EtBar: rthDaysWith1545,
    earlyCloseHolidayDays: rthEarlyCloseDays
  },
  frictionModel: {
    contractMultiplierUsdPerPoint: PT_VAL_USD,
    baseMedianSpreadPts: BASE_SPREAD_PTS,
    baseSlippagePerSidePts: BASE_SLIPPAGE_SIDE_PTS,
    commissionPerLotRtUsd: COMM_PER_LOT_RT_USD,
    swapPerLotPerDayUsd: SWAP_PER_LOT_DAY_USD,
    realTickSpreadSamples: nasSpreadStats.ticksSampled || 0
  },
  wfaFolds: WFA_FOLDS
};

// ============================================================================
// 3. CAUSAL INDICATOR & RESAMPLED TIMEFRAME ARRAYS (M15, H1, H4)
// ============================================================================
function resampleBars(bars, minutes) {
  const stepMs = minutes * 60 * 1000;
  const out = [];
  let cur = null;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const t = barClock[i].ms;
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
  let ag = 0;
  let al = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    if (i <= period) {
      ag += g;
      al += l;
      if (i === period) {
        ag /= period;
        al /= period;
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
    let pathLen = 0;
    for (let k = i - period + 1; k <= i; k++) pathLen += Math.abs(closes[k] - closes[k - 1]);
    out[i] = pathLen > 0 ? Math.abs(closes[i] - closes[i - period]) / pathLen : 0;
  }
  return out;
}

const m15Atr14 = atrArr(m15, 14);
const h1 = resampleBars(m15, 60);
const h4 = resampleBars(m15, 240);

const h1C = h1.map((b) => b.close);
const h1Atr14 = atrArr(h1, 14);
const h1Ema20 = emaArr(h1C, 20);
const h1Ema50 = emaArr(h1C, 50);
const h1Ema200 = emaArr(h1C, 200);
const h1Sma5 = smaArr(h1C, 5);
const h1Rsi2 = rsiArr(h1C, 2);
const h1Z20 = zScoreArr(h1C, 20);
const h1Er14 = kaufmanErArr(h1C, 14);

const h4C = h4.map((b) => b.close);
const h4Ema100 = emaArr(h4C, 100);

// Strictly causal map: at M15 bar i (whose close time is ms + 15m), what is the
// latest FULLY CLOSED H1 bar index and H4 bar index?
const m15ToClosedH1 = new Array(m15.length).fill(-1);
const m15IsH1Close = new Array(m15.length).fill(false);
const m15ToClosedH4 = new Array(m15.length).fill(-1);
{
  let j1 = 0;
  let j4 = 0;
  let prevClosedH1 = -1;
  for (let i = 0; i < m15.length; i++) {
    const m15CloseMs = barClock[i].ms + 15 * 60 * 1000;
    while (j1 + 1 < h1.length && h1[j1 + 1].closeTimeMs <= m15CloseMs) j1++;
    if (h1[j1].closeTimeMs <= m15CloseMs) {
      m15ToClosedH1[i] = j1;
      if (j1 !== prevClosedH1) {
        m15IsH1Close[i] = true;
        prevClosedH1 = j1;
      }
    }
    while (j4 + 1 < h4.length && h4[j4 + 1].closeTimeMs <= m15CloseMs) j4++;
    if (h4[j4].closeTimeMs <= m15CloseMs) {
      m15ToClosedH4[i] = j4;
    }
  }
}

// ============================================================================
// 4. CAUSAL SESSION VWAP + ROLLING NOISE AREA BUILDER (PARAMETERIZED BY LOOKBACK)
// ============================================================================
function buildCausalNoiseAreaAndVwap(lookbackDays = 14) {
  const sessionVwap = new Float64Array(m15.length).fill(NaN);
  const sigmaAtBar = new Float64Array(m15.length).fill(NaN);
  const upperAnchor = new Float64Array(m15.length).fill(NaN); // max(Open_0930, PrevClose_1600)
  const lowerAnchor = new Float64Array(m15.length).fill(NaN); // min(Open_0930, PrevClose_1600)
  const open0930AtBar = new Float64Array(m15.length).fill(NaN);
  const prevClose1600AtBar = new Float64Array(m15.length).fill(NaN);
  const isRthFinalBar = new Uint8Array(m15.length);

  // Rolling history per slot (nyMin -> array of last `lookbackDays` COMPLETED days' abs(close/open0930 - 1))
  const histBySlot = new Map();
  let curDayKey = null;
  let curOpen0930 = NaN;
  let prevCompletedClose1600 = NaN;
  let curLastRthClose = NaN;
  let cumPV = 0;
  let cumV = 0;
  let todaySlotMoves = new Map(); // staged moves committed ONLY when day ends (100% causal!)

  const commitCompletedDay = () => {
    if (!curDayKey) return;
    if (Number.isFinite(curLastRthClose)) {
      prevCompletedClose1600 = curLastRthClose;
    }
    for (const [slot, mv] of todaySlotMoves.entries()) {
      let arr = histBySlot.get(slot);
      if (!arr) {
        arr = [];
        histBySlot.set(slot, arr);
      }
      arr.push(mv);
      if (arr.length > lookbackDays) arr.shift();
    }
    todaySlotMoves = new Map();
  };

  for (let i = 0; i < m15.length; i++) {
    const clk = barClock[i];
    const b = m15[i];

    // Commit previous RTH day strictly when NY date advances
    if (curDayKey && clk.nyDateKey !== curDayKey) {
      commitCompletedDay();
      curDayKey = null;
      curOpen0930 = NaN;
      curLastRthClose = NaN;
      cumPV = 0;
      cumV = 0;
    }

    if (!clk.isRth) continue;

    if (!curDayKey) {
      curDayKey = clk.nyDateKey;
      curOpen0930 = NaN;
      curLastRthClose = NaN;
      cumPV = 0;
      cumV = 0;
      todaySlotMoves = new Map();
    }

    if (clk.nyMin === 570 && !Number.isFinite(curOpen0930)) {
      curOpen0930 = b.open;
    }

    // Cumulative Session VWAP (100% tick-volume coverage verified above)
    const tp = (b.high + b.low + b.close) / 3;
    const vol = Number(b.volume) > 0 ? Number(b.volume) : 1;
    cumPV += tp * vol;
    cumV += vol;
    sessionVwap[i] = cumPV / cumV;

    curLastRthClose = b.close;
    open0930AtBar[i] = curOpen0930;
    prevClose1600AtBar[i] = prevCompletedClose1600;

    if (rthLastIdxByDay.get(clk.nyDateKey) === i || clk.nyMin >= 945) {
      isRthFinalBar[i] = 1;
    }

    if (Number.isFinite(curOpen0930) && curOpen0930 > 0) {
      const slot = clk.nyMin;
      // Read ONLY past completed days' sigma_t BEFORE recording today's move
      const pastMoves = histBySlot.get(slot);
      if (pastMoves && pastMoves.length >= lookbackDays && Number.isFinite(prevCompletedClose1600)) {
        let sum = 0;
        for (let k = 0; k < pastMoves.length; k++) sum += pastMoves[k];
        sigmaAtBar[i] = sum / pastMoves.length;
        upperAnchor[i] = Math.max(curOpen0930, prevCompletedClose1600);
        lowerAnchor[i] = Math.min(curOpen0930, prevCompletedClose1600);
      }
      todaySlotMoves.set(slot, Math.abs(b.close / curOpen0930 - 1));
    }
  }

  return {
    lookbackDays,
    sessionVwap,
    sigmaAtBar,
    upperAnchor,
    lowerAnchor,
    open0930AtBar,
    prevClose1600AtBar,
    isRthFinalBar
  };
}

const noiseCache = new Map();
function getNoiseSurface(lookbackDays = 14) {
  if (!noiseCache.has(lookbackDays)) {
    noiseCache.set(lookbackDays, buildCausalNoiseAreaAndVwap(lookbackDays));
  }
  return noiseCache.get(lookbackDays);
}
// Pre-build default 14-day surface
getNoiseSurface(14);

// ============================================================================
// 5. SIGNAL GENERATORS FOR ALL 4 VARIANTS (STATELESS & 100% SCALE-INVARIANT)
// ============================================================================
function makeA2Generator({ zTh = -1.6, ibsTh = 0.25, rsiTh = 10, slMult = 2.2, slPctCap = 0.0080, skipNyOpen = true, requireNotBelowLowerBand = false, nbLookback = 14, nbMult = 1.0 } = {}) {
  const ns = requireNotBelowLowerBand ? getNoiseSurface(nbLookback) : null;
  return (i, b) => {
    if (!m15IsH1Close[i]) return null;
    const clk = barClock[i];
    if (skipNyOpen && clk.utcHour >= 13 && clk.utcHour <= 15) return null;

    const h1i = m15ToClosedH1[i];
    const h4i = m15ToClosedH4[i];
    if (h1i < 205 || h4i < 105) return null;

    // Anti-falling-knife gate (for A2+ inside Triple-Engine): refuse BUY if inside NY RTH and broken below LowerBand_t
    if (requireNotBelowLowerBand && clk.isRth) {
      const sig = ns.sigmaAtBar[i];
      const la = ns.lowerAnchor[i];
      if (Number.isFinite(sig) && Number.isFinite(la)) {
        const lowerBand = la * (1 - nbMult * sig);
        if (b.close < lowerBand) return null;
      }
    }

    const hb = h1[h1i];
    const a = h1Atr14[h1i];
    const e200 = h1Ema200[h1i];
    const r2v = h1Rsi2[h1i];
    const z = h1Z20[h1i];
    if (!Number.isFinite(a) || !Number.isFinite(e200) || !Number.isFinite(z) || !Number.isFinite(r2v)) return null;
    const rng = hb.high - hb.low;
    if (!(rng > 0)) return null;
    const ibs = (hb.close - hb.low) / rng;

    if (hb.close > e200 && h4[h4i].close > h4Ema100[h4i] && z < zTh && ibs < ibsTh && r2v < rsiTh) {
      const slDist = Math.min(a * slMult, hb.close * slPctCap);
      return {
        engine: requireNotBelowLowerBand ? 'A2_PLUS' : (skipNyOpen ? 'A2' : 'A1'),
        dir: 'BUY',
        slDist,
        tpDist: slDist * 2.0,
        maxHoldM15Bars: 36 * 4,
        eodFlat: false,
        checkDynamicExit: (idx) => {
          if (!m15IsH1Close[idx]) return false;
          const ci = m15ToClosedH1[idx];
          if (ci < 5) return false;
          return h1[ci].close > h1Sma5[ci] && h1[ci].close > h1[ci - 1].high;
        }
      };
    }
    return null;
  };
}

function makeF3Generator({ erTh = 0.40, lookback = 10, tpMult = 2.5, slMult = 2.2, slPctCap = 0.0055, maxAtrPct = 0.0035, skipNyOpen = true, deferOutsideNoiseAreaInRth = false, nbLookback = 14, nbMult = 1.0 } = {}) {
  const ns = deferOutsideNoiseAreaInRth ? getNoiseSurface(nbLookback) : null;
  return (i, b) => {
    if (!m15IsH1Close[i]) return null;
    const clk = barClock[i];
    if (skipNyOpen && clk.utcHour >= 13 && clk.utcHour <= 15) return null;

    if (deferOutsideNoiseAreaInRth && clk.isRth) {
      const sig = ns.sigmaAtBar[i];
      const ua = ns.upperAnchor[i];
      const la = ns.lowerAnchor[i];
      if (Number.isFinite(sig) && Number.isFinite(ua) && Number.isFinite(la)) {
        const ub = ua * (1 + nbMult * sig);
        const lb = la * (1 - nbMult * sig);
        if (b.close > ub || b.close < lb) return null;
      }
    }

    const h1i = m15ToClosedH1[i];
    if (h1i < 205) return null;
    const hb = h1[h1i];
    const a = h1Atr14[h1i];
    const e20 = h1Ema20[h1i];
    const e50 = h1Ema50[h1i];
    const e200 = h1Ema200[h1i];
    if (!Number.isFinite(a) || !Number.isFinite(e200)) return null;
    if ((a / hb.close) > maxAtrPct) return null;
    if (h1Er14[h1i] < erTh) return null;

    let prevHi = -Infinity;
    let prevLo = Infinity;
    for (let k = h1i - lookback; k < h1i; k++) {
      if (h1[k].high > prevHi) prevHi = h1[k].high;
      if (h1[k].low < prevLo) prevLo = h1[k].low;
    }

    const slDist = Math.min(a * slMult, hb.close * slPctCap);
    if (hb.close > prevHi && e20 > e50 && hb.close > e200) {
      return {
        engine: 'F3',
        dir: 'BUY',
        slDist,
        tpDist: slDist * tpMult,
        maxHoldM15Bars: 48 * 4,
        eodFlat: false,
        checkDynamicExit: null
      };
    }
    if (hb.close < prevLo && e20 < e50 && hb.close < e200) {
      return {
        engine: 'F3',
        dir: 'SELL',
        slDist,
        tpDist: slDist * tpMult,
        maxHoldM15Bars: 48 * 4,
        eodFlat: false,
        checkDynamicExit: null
      };
    }
    return null;
  };
}

function makeNBGenerator({ lookbackDays = 14, bandMult = 1.0, slPctCap = 0.0055, minSlPct = 0.0018, maxEntriesPerDay = 2, cadenceMin = 15 } = {}) {
  const ns = getNoiseSurface(lookbackDays);
  return (i, b, ctx) => {
    const clk = barClock[i];
    // Evaluate M15 (or M30 on :15/:45 bar closes) strictly from 10:00 ET (600m) through 15:15 ET (915m)
    if (!clk.isRth || clk.nyMin < 600 || clk.nyMin > 915) return null;
    if (cadenceMin === 30 && (clk.nyMin % 30 !== 15)) return null;
    if (ctx.nbEntriesToday >= maxEntriesPerDay) return null;

    const sig = ns.sigmaAtBar[i];
    const ua = ns.upperAnchor[i];
    const la = ns.lowerAnchor[i];
    const vwap = ns.sessionVwap[i];
    const atr = m15Atr14[i];
    if (!Number.isFinite(sig) || !Number.isFinite(ua) || !Number.isFinite(la) || !Number.isFinite(vwap) || !Number.isFinite(atr)) {
      return null;
    }

    const upperBand = ua * (1 + bandMult * sig);
    const lowerBand = la * (1 - bandMult * sig);
    const maxAllowedSl = b.close * slPctCap;
    const minAllowedSl = b.close * minSlPct;

    // BUY breakout above UpperBand AND above Session VWAP
    if (b.close > upperBand && b.close > vwap) {
      const trailAnchor = Math.max(upperBand, vwap);
      const extension = b.close - trailAnchor;
      // Anti-overextension: do not chase if already stretched past slPctCap beyond band/VWAP
      if (extension > maxAllowedSl) return null;

      // Scale-invariant emergency hard SL: structural distance to lower of (UpperBand, VWAP) or 1.5x M15 ATR, clamped to [minSlPct, slPctCap]
      const structDist = Math.max(b.close - Math.min(upperBand, vwap), atr * 1.5, minAllowedSl);
      const slDist = Math.min(structDist, maxAllowedSl);

      return {
        engine: 'NB',
        dir: 'BUY',
        slDist,
        tpDist: null, // Pure Zarattini trailing exit + 15:45 ET EOD close
        maxHoldM15Bars: 26,
        eodFlat: true,
        checkDynamicExit: (idx, bar) => {
          const s2 = ns.sigmaAtBar[idx];
          const u2 = ns.upperAnchor[idx];
          const v2 = ns.sessionVwap[idx];
          if (!Number.isFinite(s2) || !Number.isFinite(u2) || !Number.isFinite(v2)) return false;
          const ub2 = u2 * (1 + bandMult * s2);
          return bar.close < Math.max(ub2, v2);
        }
      };
    }

    // SELL breakdown below LowerBand AND below Session VWAP
    if (b.close < lowerBand && b.close < vwap) {
      const trailAnchor = Math.min(lowerBand, vwap);
      const extension = trailAnchor - b.close;
      if (extension > maxAllowedSl) return null;

      const structDist = Math.max(Math.max(lowerBand, vwap) - b.close, atr * 1.5, minAllowedSl);
      const slDist = Math.min(structDist, maxAllowedSl);

      return {
        engine: 'NB',
        dir: 'SELL',
        slDist,
        tpDist: null,
        maxHoldM15Bars: 26,
        eodFlat: true,
        checkDynamicExit: (idx, bar) => {
          const s2 = ns.sigmaAtBar[idx];
          const l2 = ns.lowerAnchor[idx];
          const v2 = ns.sessionVwap[idx];
          if (!Number.isFinite(s2) || !Number.isFinite(l2) || !Number.isFinite(v2)) return false;
          const lb2 = l2 * (1 - bandMult * s2);
          return bar.close > Math.min(lb2, v2);
        }
      };
    }

    return null;
  };
}

function makeVariantFn(variantId, params = {}) {
  if (variantId === 'V1_A2') {
    return makeA2Generator({ skipNyOpen: true, ...params });
  }
  if (variantId === 'V2_NB') {
    return makeNBGenerator({ ...params });
  }
  if (variantId === 'V3_H_HYBRID') {
    const a1 = makeA2Generator({ skipNyOpen: false, zTh: params.mrZTh ?? -1.6, ibsTh: params.mrIbsTh ?? 0.25, slMult: params.mrSlMult ?? 2.2 });
    const f3 = makeF3Generator({ skipNyOpen: true, erTh: params.trendErTh ?? 0.40, slPctCap: params.trendSlPctCap ?? 0.0055, maxAtrPct: params.trendMaxAtrPct ?? 0.0035 });
    return (i, b, ctx) => a1(i, b, ctx) || f3(i, b, ctx);
  }
  if (variantId === 'V4_TRIPLE_ENGINE') {
    const nbLb = params.nbLookback ?? 14;
    const nbMult = params.nbBandMult ?? 1.0;
    const a2Plus = makeA2Generator({
      skipNyOpen: true,
      zTh: params.mrZTh ?? -1.6,
      ibsTh: params.mrIbsTh ?? 0.25,
      requireNotBelowLowerBand: true,
      nbLookback: nbLb,
      nbMult
    });
    const nb = makeNBGenerator({
      lookbackDays: nbLb,
      bandMult: nbMult,
      slPctCap: params.nbSlPctCap ?? 0.0055,
      maxEntriesPerDay: params.nbMaxEntriesPerDay ?? 2
    });
    const f3 = makeF3Generator({
      skipNyOpen: true,
      erTh: params.trendErTh ?? 0.40,
      slPctCap: params.trendSlPctCap ?? 0.0055,
      maxAtrPct: params.trendMaxAtrPct ?? 0.0035,
      deferOutsideNoiseAreaInRth: true,
      nbLookback: nbLb,
      nbMult
    });
    // Strict 1-position NAS100 mutex enforced in simulator; priority: NB during active NY breakout > A2+ > F3
    return (i, b, ctx) => nb(i, b, ctx) || a2Plus(i, b, ctx) || f3(i, b, ctx);
  }
  throw new Error(`Unknown variant: ${variantId}`);
}

// ============================================================================
// 6. UNIFIED M15 CAUSAL BACKTEST ENGINE (EXACT RISK KERNEL & .GK FRICTION)
// ============================================================================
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

function runM15SliceSimulation(sigFn, {
  startIso,
  endIso,
  initialEquityUsd = 10000,
  minLot = 0.01,
  lotStep = 0.01,
  frictionMult = 1.0,
  nbLookback = 14
} = {}) {
  const halfSpread = (BASE_SPREAD_PTS * frictionMult) / 2;
  const slipSide = BASE_SLIPPAGE_SIDE_PTS * frictionMult;
  const ns = getNoiseSurface(nbLookback);

  let equityUsd = initialEquityUsd;
  let highWaterMarkUsd = initialEquityUsd;
  let maxDrawdownPct = 0;
  let killSwitchTripped = false;
  let killSwitchAt = null;

  let pos = null;
  let pendingEntry = null;
  let pendingExitReason = null;

  let rejectedMinLot = 0;
  let rejectedDailyCap = 0;
  let forcedMinLotTrades = 0;

  let curUtcDay = null;
  let dailyRealizedUsd = 0;
  let curNyDay = null;
  let nbEntriesToday = 0;

  const trades = [];

  const closePosition = (rawExitPrice, barIso, reason, applySlippage = true) => {
    const isBuy = pos.dir === 'BUY';
    const exitSlip = applySlippage ? slipSide : 0;
    const fillExit = isBuy ? (rawExitPrice - halfSpread - exitSlip) : (rawExitPrice + halfSpread + exitSlip);

    // Gross move strictly raw-entry to raw-exit (before ALL friction)
    const grossPts = isBuy ? (rawExitPrice - pos.rawEntryOpen) : (pos.rawEntryOpen - rawExitPrice);
    const grossUsd = grossPts * pos.lots * PT_VAL_USD;

    // Exact round-trip friction components
    const exitSpreadUsd = halfSpread * pos.lots * PT_VAL_USD;
    const exitSlipUsd = exitSlip * pos.lots * PT_VAL_USD;
    const commUsd = COMM_PER_LOT_RT_USD * pos.lots;
    const totalFrictionUsd = pos.entrySpreadUsd + exitSpreadUsd + pos.entrySlipUsd + exitSlipUsd + commUsd + pos.swapUsd;

    // Exact net PnL (also cross-checked against fillEntry -> fillExit - comm - swap)
    const netPts = isBuy ? (fillExit - pos.fillEntry) : (pos.fillEntry - fillExit);
    const netUsd = netPts * pos.lots * PT_VAL_USD - commUsd - pos.swapUsd;

    const initRiskUsd = pos.initRiskUsd;
    const grossR = initRiskUsd > 0 ? grossUsd / initRiskUsd : 0;
    const frictionR = initRiskUsd > 0 ? totalFrictionUsd / initRiskUsd : 0;
    const netR = initRiskUsd > 0 ? netUsd / initRiskUsd : 0;

    // Add realized PnL excluding already-deducted swap during holding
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

  for (let i = 0; i < m15.length; i++) {
    const b = m15[i];
    const iso = b.timeUtcIso;
    if (iso < startIso) continue;
    if (iso >= endIso) break;

    const clk = barClock[i];
    if (clk.utcDateKey !== curUtcDay) {
      curUtcDay = clk.utcDateKey;
      dailyRealizedUsd = 0;
    }
    if (clk.nyDateKey !== curNyDay) {
      curNyDay = clk.nyDateKey;
      nbEntriesToday = 0;
    }

    // 1. Execute pending signal-driven exit at THIS bar's open (zero close-fill lookahead!)
    if (pos && pendingExitReason) {
      closePosition(b.open, iso, pendingExitReason, true);
    }

    // 2. Execute pending entry at THIS bar's open (zero lookahead!)
    if (pendingEntry && !pos && !killSwitchTripped) {
      const ord = pendingEntry;
      pendingEntry = null;

      const isBuy = ord.dir === 'BUY';
      const rawOpen = b.open;
      const fillEntry = isBuy ? (rawOpen + halfSpread + slipSide) : (rawOpen - halfSpread - slipSide);
      const slPrice = isBuy ? (fillEntry - ord.slDist) : (fillEntry + ord.slDist);
      const tpPrice = ord.tpDist ? (isBuy ? (fillEntry + ord.tpDist) : (fillEntry - ord.tpDist)) : null;

      const sizeRes = calculateTierBBacktestSize({
        symbol: 'NAS100',
        equityUsd,
        entryPrice: fillEntry,
        stopLossPrice: slPrice,
        minLotOverride: minLot,
        lotStepOverride: lotStep
      });

      if (!sizeRes.allowed) {
        rejectedMinLot++;
      } else {
        if (sizeRes.forcedMinLot) forcedMinLotTrades++;
        if (ord.engine === 'NB') nbEntriesToday++;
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
          lots: sizeRes.lots,
          forcedMinLot: sizeRes.forcedMinLot,
          initRiskUsd: ord.slDist * sizeRes.lots * PT_VAL_USD,
          entrySpreadUsd: halfSpread * sizeRes.lots * PT_VAL_USD,
          entrySlipUsd: slipSide * sizeRes.lots * PT_VAL_USD,
          swapUsd: 0,
          barsHeld: 0,
          maxHoldM15Bars: ord.maxHoldM15Bars,
          eodFlat: ord.eodFlat,
          checkDynamicExit: ord.checkDynamicExit
        };
      }
    } else {
      pendingEntry = null;
    }

    // 3. Step open position on THIS bar (conservative: SL checked BEFORE TP!)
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
      } else if (pos.eodFlat && (ns.isRthFinalBar[i] === 1 || !clk.isRth || clk.nyMin >= 945)) {
        // Mandatory EOD Flat at 15:45 ET bar close (16:00 ET cash close) — zero overnight gap!
        closePosition(b.close, iso, 'EOD_FLAT', true);
      } else if (pos.checkDynamicExit && pos.checkDynamicExit(i, b)) {
        // Trigger exit on NEXT bar open (strictly causal)
        pendingExitReason = pos.engine === 'NB' ? 'NB_TRAIL' : 'MR_EXIT';
      } else if (pos.barsHeld >= pos.maxHoldM15Bars) {
        pendingExitReason = 'TIME_EXIT';
      }
    }

    // 4. Mark-to-market HWM & enforce locked -10.00% HWM Kill-Switch + -3.50% Daily Loss Cap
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
      if (!pos) rejectedDailyCap++;
      continue;
    }

    // 5. Evaluate new signal on THIS bar close -> fills at NEXT bar open (strict 1-pos mutex!)
    if (!pos && !pendingEntry && i + 1 < m15.length && m15[i + 1].timeUtcIso < endIso) {
      const sig = sigFn(i, b, { nbEntriesToday });
      if (sig) pendingEntry = sig;
    }
  }

  // Close any open position cleanly at slice end
  if (pos) {
    let lastBar = null;
    for (let i = m15.length - 1; i >= 0; i--) {
      if (m15[i].timeUtcIso < endIso) { lastBar = m15[i]; break; }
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
    rejectedDailyCap,
    forcedMinLotTrades
  };
}

function summarizeTrades(trades, { initialEquityUsd = 10000, spanYears = 1.65, maxDrawdownPct = null } = {}) {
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
  const avgWinR = wins.length ? posR / wins.length : 0;
  const avgLossR = losses.length ? negR / losses.length : 0;

  let computedDd = maxDrawdownPct;
  if (computedDd === null) {
    let eq = initialEquityUsd;
    let pk = initialEquityUsd;
    let mdd = 0;
    for (const t of trades) {
      eq += t.netUsd;
      if (eq > pk) pk = eq;
      const d = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
      if (d > mdd) mdd = d;
    }
    computedDd = mdd;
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

  return {
    trades: n,
    winRatePct: n ? r2((wins.length / n) * 100) : 0,
    payoffRatio: avgLossR > 0 ? r2(avgWinR / avgLossR) : 0,
    grossR: r2(grossR),
    frictionR: r2(frictionR),
    netR: r2(netR),
    expectancyR: r3(meanR),
    profitFactor: negR > 0 ? r2(posR / negR) : (posR > 0 ? 99 : 0),
    sharpeRatio: r2(sharpe),
    maxDrawdownPct: r2(computedDd),
    netPnlUsd: r2(netUsd),
    byEngine
  };
}

// 4-Fold Purged WFA Runner (matches official quantValidationSuite fold semantics!)
function run4FoldWfa(sigFn, { initialEquityUsd = 10000, minLot = 0.01, lotStep = 0.01, frictionMult = 1.0, nbLookback = 14 } = {}) {
  const allOosTrades = [];
  const foldSummaries = [];
  let profitableFolds = 0;
  let killSwitchFolds = 0;
  let worstFoldDdPct = 0;
  let totalRejMinLot = 0;
  let totalRejDaily = 0;
  let totalForced = 0;

  for (const f of WFA_FOLDS) {
    const res = runM15SliceSimulation(sigFn, {
      startIso: f.startIso,
      endIso: f.endIso,
      initialEquityUsd,
      minLot,
      lotStep,
      frictionMult,
      nbLookback
    });
    const fSpanYrs = (Date.parse(f.endIso) - Date.parse(f.startIso)) / (365.25 * 86400000);
    const sum = summarizeTrades(res.trades, { initialEquityUsd, spanYears: fSpanYrs, maxDrawdownPct: res.maxDrawdownPct });
    if (sum.netR > 0 && !res.killSwitchTripped) profitableFolds++;
    if (res.killSwitchTripped) killSwitchFolds++;
    if (res.maxDrawdownPct > worstFoldDdPct) worstFoldDdPct = res.maxDrawdownPct;
    totalRejMinLot += res.rejectedMinLot;
    totalRejDaily += res.rejectedDailyCap;
    totalForced += res.forcedMinLotTrades;
    allOosTrades.push(...res.trades);
    foldSummaries.push({
      fold: f.fold,
      startIso: f.startIso,
      endIso: f.endIso,
      trades: sum.trades,
      netR: sum.netR,
      profitFactor: sum.profitFactor,
      maxDrawdownPct: res.maxDrawdownPct,
      killSwitchTripped: res.killSwitchTripped
    });
  }

  // Chained OOS MaxDD across all 4 sequential folds
  let chainedEq = initialEquityUsd;
  let chainedPk = initialEquityUsd;
  let chainedDd = 0;
  for (const t of allOosTrades) {
    chainedEq += t.netUsd;
    if (chainedEq > chainedPk) chainedPk = chainedEq;
    const d = chainedPk > 0 ? ((chainedPk - chainedEq) / chainedPk) * 100 : 0;
    if (d > chainedDd) chainedDd = d;
  }
  const effectiveChainedDd = Math.max(chainedDd, worstFoldDdPct);
  const totalOosSpanYrs = (Date.parse(WFA_FOLDS[3].endIso) - Date.parse(WFA_FOLDS[0].startIso)) / (365.25 * 86400000);
  const combined = summarizeTrades(allOosTrades, {
    initialEquityUsd,
    spanYears: totalOosSpanYrs,
    maxDrawdownPct: effectiveChainedDd
  });

  return {
    ...combined,
    chainedMaxDrawdownPct: r2(effectiveChainedDd),
    worstFoldMaxDrawdownPct: r2(worstFoldDdPct),
    profitableFolds: `${profitableFolds}/${WFA_FOLDS.length}`,
    profitableFoldsCount: profitableFolds,
    killSwitchFolds,
    rejectedMinLot: totalRejMinLot,
    rejectedDailyCap: totalRejDaily,
    rejectedTotal: totalRejMinLot + totalRejDaily,
    forcedMinLotPct: combined.trades ? r2((totalForced / combined.trades) * 100) : 0,
    folds: foldSummaries,
    tradesList: allOosTrades
  };
}

// ============================================================================
// 7. RUN FULL 4-VARIANT BAKE-OFF (OOS, 2x STRESS, 2.4Y CONTINUOUS, 5 SEMESTERS)
// ============================================================================
const VARIANTS = [
  { id: 'V1_A2', label: 'V1 — A2 (H1 Mean-Reversion Konservatif, Skip NY Open)' },
  { id: 'V2_NB', label: 'V2 — NB (M15 Noise Area 14D + Session VWAP Momentum)' },
  { id: 'V3_H_HYBRID', label: 'V3 — H (Dual-Regime Hybrid H1: A1 MR + F3 Vol-Shielded Trend)' },
  { id: 'V4_TRIPLE_ENGINE', label: 'V4 — Triple-Engine Adaptive (A2+ + NB + F3, 1-Pos Mutex)' }
];

const ERAS = [
  { id: '2024_H1', label: '2024 H1 (Bull Steady)', start: '2024-01-01', end: '2024-06-30' },
  { id: '2024_H2', label: '2024 H2 (Chop+Rally)', start: '2024-07-01', end: '2024-12-31' },
  { id: '2025_H1', label: '2025 H1 (Tariff Crash -26.5%)', start: '2025-01-01', end: '2025-06-30' },
  { id: '2025_H2', label: '2025 H2 (AI Rally)', start: '2025-07-01', end: '2025-12-31' },
  { id: '2026_YTD', label: '2026 YTD (High-Vol Chop)', start: '2026-01-01', end: '2026-04-15' }
];

const CAPITAL_PROFILES = [
  { id: 'LIVE_10K_010', label: '$10k / 0.10 (Live #39353843)', equity: 10000, minLot: 0.10, lotStep: 0.10 },
  { id: 'MICRO_10K_001', label: '$10k / 0.01 (Micro Lot)', equity: 10000, minLot: 0.01, lotStep: 0.01 },
  { id: 'STD_25K_010', label: '$25k / 0.10 (Standard .GK)', equity: 25000, minLot: 0.10, lotStep: 0.10 },
  { id: 'PRO_50K_010', label: '$50k / 0.10 (Institutional .GK)', equity: 50000, minLot: 0.10, lotStep: 0.10 }
];

console.log('=== STEP 1: DATA GRANULARITY, DST & VOLUME AUDIT ===');
console.log(JSON.stringify(dataMicrostructureAudit, null, 2));

const variantResults = {};
const variantOosTradesByProfile = {};

console.log('\n=== STEP 2: 4-VARIANT HEAD-TO-HEAD BAKE-OFF (PRE-CUTOFF STRICT) ===');
for (const v of VARIANTS) {
  const fn = makeVariantFn(v.id);
  const oosMicro = run4FoldWfa(fn, { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, frictionMult: 1.0 });
  const stress2x = run4FoldWfa(fn, { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, frictionMult: 2.0 });

  const contStart = '2023-12-03T00:00:00.000Z';
  const contEnd = canonicalWfaEndIso;
  const contRaw = runM15SliceSimulation(fn, {
    startIso: contStart,
    endIso: contEnd,
    initialEquityUsd: 10000,
    minLot: 0.01,
    lotStep: 0.01,
    frictionMult: 1.0
  });
  const contSpanYrs = (Date.parse(contEnd) - Date.parse(contStart)) / (365.25 * 86400000);
  const contSummary = summarizeTrades(contRaw.trades, {
    initialEquityUsd: 10000,
    spanYears: contSpanYrs,
    maxDrawdownPct: contRaw.maxDrawdownPct
  });

  // 5-Semester Breakdown on Continuous 2.4y ($10k/0.01)
  const eraBreakdown = {};
  let posEras = 0;
  for (const era of ERAS) {
    const et = contRaw.trades.filter((t) => {
      const d = t.openedAt.slice(0, 10);
      return d >= era.start && d <= era.end;
    });
    const es = summarizeTrades(et, { initialEquityUsd: 10000, spanYears: 0.5 });
    if (es.netR > 0) posEras++;
    eraBreakdown[era.id] = {
      label: era.label,
      trades: es.trades,
      winRatePct: es.winRatePct,
      netR: es.netR,
      profitFactor: es.profitFactor,
      netPnlUsd: es.netPnlUsd
    };
  }

  // Capital & Lot Sizing Matrix (4-Fold OOS across all 4 profiles)
  const capitalMatrix = {};
  variantOosTradesByProfile[v.id] = {};
  for (const p of CAPITAL_PROFILES) {
    const res = p.id === 'MICRO_10K_001'
      ? oosMicro
      : run4FoldWfa(fn, { initialEquityUsd: p.equity, minLot: p.minLot, lotStep: p.lotStep, frictionMult: 1.0 });
    variantOosTradesByProfile[v.id][p.id] = res.tradesList;
    capitalMatrix[p.id] = {
      label: p.label,
      trades: res.trades,
      rejectedMinLot: res.rejectedMinLot,
      rejectedDailyCap: res.rejectedDailyCap,
      rejectedTotal: res.rejectedTotal,
      forcedMinLotPct: res.forcedMinLotPct,
      netR: res.netR,
      netPnlUsd: res.netPnlUsd,
      profitFactor: res.profitFactor,
      sharpeRatio: res.sharpeRatio,
      chainedMaxDrawdownPct: res.chainedMaxDrawdownPct,
      worstFoldMaxDrawdownPct: res.worstFoldMaxDrawdownPct,
      profitableFolds: res.profitableFolds,
      killSwitchFolds: res.killSwitchFolds
    };
  }

  const stripTrades = ({ tradesList, ...rest }) => rest;
  variantResults[v.id] = {
    id: v.id,
    label: v.label,
    oosMicro: stripTrades(oosMicro),
    stress2xMicro: stripTrades(stress2x),
    continuous24yMicro: {
      ...contSummary,
      killSwitchTripped: contRaw.killSwitchTripped,
      killSwitchAt: contRaw.killSwitchAt
    },
    positiveEras: `${posEras}/${ERAS.length}`,
    eraBreakdown,
    capitalMatrix
  };

  console.log(`\n▶ ${v.label}`);
  console.log(`  OOS $10k/0.01  : ${oosMicro.trades}tr | WR ${oosMicro.winRatePct}% | Pay ${oosMicro.payoffRatio}x | Gross ${oosMicro.grossR}R - Fric ${oosMicro.frictionR}R = Net ${oosMicro.netR}R | Exp ${oosMicro.expectancyR}R | PF ${oosMicro.profitFactor} | Sh ${oosMicro.sharpeRatio} | DD ${oosMicro.chainedMaxDrawdownPct}% (wF ${oosMicro.worstFoldMaxDrawdownPct}%) | Folds ${oosMicro.profitableFolds} [${oosMicro.folds.map((x) => x.netR).join(', ')}] | KS ${oosMicro.killSwitchFolds}`);
  console.log(`  Stress 2.0x    : ${stress2x.trades}tr | Net ${stress2x.netR}R | PF ${stress2x.profitFactor} | DD ${stress2x.chainedMaxDrawdownPct}% | KS ${stress2x.killSwitchFolds}`);
  console.log(`  Cont 2.4y      : ${contSummary.trades}tr | WR ${contSummary.winRatePct}% | Net ${contSummary.netR}R | PF ${contSummary.profitFactor} | Sh ${contSummary.sharpeRatio} | DD ${contSummary.maxDrawdownPct}% | PosEras ${posEras}/5`);
  console.log(`  By Engine (OOS): ${JSON.stringify(oosMicro.byEngine)}`);
}

// ============================================================================
// 8. PARAMETER PLATEAU ANTI-OVERFIT CHECK (±15-20% NEIGHBOR GRID)
// ============================================================================
console.log('\n=== STEP 3A: PARAMETER PLATEAU CHECK (27-NEIGHBOR GRID, OOS $10k/0.01) ===');
function runPlateauGrid(name, configs, buildFn) {
  const rows = [];
  for (const cfg of configs) {
    const fn = buildFn(cfg);
    const res = run4FoldWfa(fn, { initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, frictionMult: 1.0, nbLookback: cfg.lookbackDays || cfg.nbLookback || 14 });
    rows.push({
      cfg,
      trades: res.trades,
      netR: res.netR,
      pf: res.profitFactor,
      sharpe: res.sharpeRatio,
      dd: res.chainedMaxDrawdownPct,
      ks: res.killSwitchFolds
    });
  }
  const n = rows.length;
  const pos = rows.filter((x) => x.netR > 0).length;
  const pf115 = rows.filter((x) => x.pf >= 1.15).length;
  const dd45 = rows.filter((x) => x.dd <= 4.50 && x.ks === 0).length;
  const sortedR = rows.map((x) => x.netR).sort((a, b) => a - b);
  const sortedPf = rows.map((x) => x.pf).sort((a, b) => a - b);
  const sortedDd = rows.map((x) => x.dd).sort((a, b) => a - b);
  const medIdx = Math.floor(n / 2);

  const summary = {
    gridSize: n,
    profitableCount: pos,
    profitablePct: r2((pos / n) * 100),
    pfGe115Count: pf115,
    pfGe115Pct: r2((pf115 / n) * 100),
    ddLe450Count: dd45,
    ddLe450Pct: r2((dd45 / n) * 100),
    netRMin: sortedR[0],
    netRMedian: sortedR[medIdx],
    netRMax: sortedR[n - 1],
    pfMedian: sortedPf[medIdx],
    ddMedian: sortedDd[medIdx]
  };
  console.log(`  ${name.padEnd(22)}: Profit=${pos}/${n} (${summary.profitablePct}%) | PF>=1.15=${pf115}/${n} | DD<=4.5%=${dd45}/${n} | NetR [${summary.netRMin}, med ${summary.netRMedian}, ${summary.netRMax}] | medPF=${summary.pfMedian} | medDD=${summary.ddMedian}%`);
  return summary;
}

const plateauAudit = {};

// V1_A2 27-grid
{
  const cfgs = [];
  for (const zTh of [-1.4, -1.6, -1.8]) {
    for (const ibsTh of [0.20, 0.25, 0.30]) {
      for (const slMult of [1.8, 2.2, 2.6]) cfgs.push({ zTh, ibsTh, slMult });
    }
  }
  plateauAudit.V1_A2 = runPlateauGrid('V1_A2 (27-Grid)', cfgs, (c) => makeVariantFn('V1_A2', c));
}

// V2_NB 27-grid (lookback 10/14/20 x bandMult 0.85/1.0/1.15 x slPctCap 0.45%/0.55%/0.65%)
{
  const cfgs = [];
  for (const lookbackDays of [10, 14, 20]) {
    for (const bandMult of [0.85, 1.0, 1.15]) {
      for (const slPctCap of [0.0045, 0.0055, 0.0065]) cfgs.push({ lookbackDays, bandMult, slPctCap });
    }
  }
  plateauAudit.V2_NB = runPlateauGrid('V2_NB (27-Grid)', cfgs, (c) => makeVariantFn('V2_NB', c));
}

// V3_H_HYBRID 27-grid
{
  const cfgs = [];
  for (const mrZTh of [-1.4, -1.6, -1.8]) {
    for (const trendErTh of [0.35, 0.40, 0.45]) {
      for (const trendSlPctCap of [0.0045, 0.0055, 0.0065]) cfgs.push({ mrZTh, trendErTh, trendSlPctCap });
    }
  }
  plateauAudit.V3_H_HYBRID = runPlateauGrid('V3_H_HYBRID (27-Grid)', cfgs, (c) => makeVariantFn('V3_H_HYBRID', c));
}

// V4_TRIPLE_ENGINE 27-grid
{
  const cfgs = [];
  for (const nbBandMult of [0.85, 1.0, 1.15]) {
    for (const mrZTh of [-1.4, -1.6, -1.8]) {
      for (const trendErTh of [0.35, 0.40, 0.45]) cfgs.push({ nbBandMult, mrZTh, trendErTh });
    }
  }
  plateauAudit.V4_TRIPLE_ENGINE = runPlateauGrid('V4_TRIPLE_ENGINE (27-Grid)', cfgs, (c) => makeVariantFn('V4_TRIPLE_ENGINE', c));
}

// ============================================================================
// 9. PORTFOLIO SYNERGY VS GEN-5 fde8d623 (XAUUSD + 9 FX EX-NAS100)
// ============================================================================
console.log('\n=== STEP 3B: PORTFOLIO SYNERGY VS GEN-5 fde8d623 (EX-NAS100, EXACT 4-FOLD OOS) ===');
const gen5ModRaw = await import(pathToFileURL(GEN5_STRATEGY_PATH).href);
const gen5Mod = gen5ModRaw.default || gen5ModRaw;

// Strictly slice ALL ex-NAS100 symbols < preCutoffFloorIso (ZERO sealed access!)
const preExNasMap = new Map();
for (const [sym, info] of normAll.candlesBySymbol.entries()) {
  if (sym === 'NAS100') continue;
  preExNasMap.set(sym, {
    ...info,
    candles: info.candles.filter((c) => c.timeUtcIso < preCutoffFloorIso)
  });
}

async function runGen5Exact4FoldOos({ initialEquityUsd, minLot, lotStep }) {
  const allTrades = [];
  let worstFoldDd = 0;
  for (const f of WFA_FOLDS) {
    const rep = await runStrategyBacktest({
      strategyModule: gen5Mod,
      candlesBySymbol: preExNasMap,
      realTickSpreadStats: normAll.realTickSpreadStats || {},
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
  let eq = initialEquityUsd;
  let pk = initialEquityUsd;
  let chDd = 0;
  for (const t of allTrades) {
    eq += t.usd;
    if (eq > pk) pk = eq;
    const d = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
    if (d > chDd) chDd = d;
  }
  return {
    trades: allTrades,
    netPnlUsd: r2(eq - initialEquityUsd),
    maxDrawdownPct: r2(Math.max(chDd, worstFoldDd))
  };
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

function monthlySharpe(vals) {
  if (vals.length < 2) return 0;
  const m = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - m) ** 2, 0) / (vals.length - 1));
  return sd > 0 ? (m / sd) * Math.sqrt(12) : 0;
}

const portfolioSynergy = {};
const SYNERGY_SCENARIOS = [
  { id: 'MICRO_10K_001', equity: 10000, minLot: 0.01, lotStep: 0.01 },
  { id: 'STD_25K_010', equity: 25000, minLot: 0.10, lotStep: 0.10 }
];

for (const sc of SYNERGY_SCENARIOS) {
  const g5 = await runGen5Exact4FoldOos({ initialEquityUsd: sc.equity, minLot: sc.minLot, lotStep: sc.lotStep });
  const g5Mo = monthlyMap(g5.trades);
  const g5Months = Array.from(g5Mo.keys()).sort();
  const g5MSharpe = r2(monthlySharpe(g5Months.map((ym) => g5Mo.get(ym) || 0)));

  console.log(`\n  Scenario ${sc.id} ($${sc.equity}/${sc.minLot}) — Gen-5 Baseline: ${g5.trades.length}tr | Net $${g5.netPnlUsd} | MaxDD ${g5.maxDrawdownPct}% | Monthly Sharpe ${g5MSharpe}`);
  portfolioSynergy[sc.id] = {
    gen5Standalone: {
      trades: g5.trades.length,
      netPnlUsd: g5.netPnlUsd,
      maxDrawdownPct: g5.maxDrawdownPct,
      monthlySharpe: g5MSharpe
    },
    withVariants: {}
  };

  for (const v of VARIANTS) {
    const nasEvents = variantOosTradesByProfile[v.id][sc.id].map((t) => ({ ts: t.resolvedAt, usd: t.netUsd }));
    const nMo = monthlyMap(nasEvents);
    const months = Array.from(new Set([...g5Mo.keys(), ...nMo.keys()])).sort();
    const xs = months.map((ym) => g5Mo.get(ym) || 0);
    const ys = months.map((ym) => nMo.get(ym) || 0);
    const combMo = months.map((_, idx) => xs[idx] + ys[idx]);

    const corr = r2(pearson(xs, ys));
    const combMSharpe = r2(monthlySharpe(combMo));

    const combinedEvents = [...g5.trades, ...nasEvents].sort((a, b) => a.ts.localeCompare(b.ts));
    let eq = sc.equity;
    let pk = sc.equity;
    let mdd = 0;
    for (const e of combinedEvents) {
      eq += e.usd;
      if (eq > pk) pk = eq;
      const d = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
      if (d > mdd) mdd = d;
    }

    const nasUsd = r2(nasEvents.reduce((s, e) => s + e.usd, 0));
    const entry = {
      monthlyCorrVsGen5: corr,
      nasOnlyNetUsd: nasUsd,
      combinedNetPnlUsd: r2(eq - sc.equity),
      combinedMaxDrawdownPct: r2(mdd),
      gen5MonthlySharpe: g5MSharpe,
      combinedMonthlySharpe: combMSharpe,
      sharpeDelta: r2(combMSharpe - g5MSharpe)
    };
    portfolioSynergy[sc.id].withVariants[v.id] = entry;
    console.log(`    + ${v.id.padEnd(17)}: Corr=${String(corr).padStart(5)} | CombNet=$${entry.combinedNetPnlUsd} (NAS $${nasUsd}) | CombDD=${entry.combinedMaxDrawdownPct}% | MoSharpe ${g5MSharpe} -> ${combMSharpe} (${entry.sharpeDelta >= 0 ? '+' : ''}${entry.sharpeDelta})`);
  }
}

// ============================================================================
// 10. OBJECTIVE PROMOTION GATE EVALUATION & BLINDED JSON OUTPUT
// ============================================================================
const v2 = variantResults.V2_NB;
const v3 = variantResults.V3_H_HYBRID;
const v4 = variantResults.V4_TRIPLE_ENGINE;

const nbStandalonePass = (
  v2.oosMicro.netR > 0 &&
  v2.stress2xMicro.netR > 0 &&
  plateauAudit.V2_NB.profitablePct >= 75.0
);

const tripleBeatsHybrid = (
  v4.oosMicro.sharpeRatio > v3.oosMicro.sharpeRatio &&
  v4.oosMicro.chainedMaxDrawdownPct <= 4.50 &&
  v4.oosMicro.chainedMaxDrawdownPct <= v3.oosMicro.chainedMaxDrawdownPct &&
  v4.stress2xMicro.netR > 0 &&
  v4.stress2xMicro.profitFactor > 1.0 &&
  v4.stress2xMicro.chainedMaxDrawdownPct <= 4.50
);

const promotionGateVerdict = {
  nbStandaloneGate: {
    passed: nbStandalonePass,
    criteria: {
      oosNetRPositive: v2.oosMicro.netR > 0,
      stress2xNetRPositive: v2.stress2xMicro.netR > 0,
      plateauProfitableGe75Pct: plateauAudit.V2_NB.profitablePct >= 75.0
    },
    observed: {
      oosNetR: v2.oosMicro.netR,
      stress2xNetR: v2.stress2xMicro.netR,
      plateauProfitablePct: plateauAudit.V2_NB.profitablePct
    }
  },
  tripleVsHybridGate: {
    tripleBeatsHybrid,
    criteria: {
      higherOosSharpe: v4.oosMicro.sharpeRatio > v3.oosMicro.sharpeRatio,
      ddLe450AndNotWorseThanHybrid: v4.oosMicro.chainedMaxDrawdownPct <= 4.50 && v4.oosMicro.chainedMaxDrawdownPct <= v3.oosMicro.chainedMaxDrawdownPct,
      cleanAfter2xFriction: v4.stress2xMicro.netR > 0 && v4.stress2xMicro.chainedMaxDrawdownPct <= 4.50
    },
    observed: {
      v3Sharpe: v3.oosMicro.sharpeRatio,
      v4Sharpe: v4.oosMicro.sharpeRatio,
      v3MaxDdPct: v3.oosMicro.chainedMaxDrawdownPct,
      v4MaxDdPct: v4.oosMicro.chainedMaxDrawdownPct,
      v3Stress2xNetR: v3.stress2xMicro.netR,
      v4Stress2xNetR: v4.stress2xMicro.netR
    }
  },
  selectedSingleWinner: tripleBeatsHybrid ? 'V4_TRIPLE_ENGINE' : 'V3_H_HYBRID'
};

// NB Cadence Sensitivity Audit (M15 vs M30 Zarattini 30-min cadence, 1 vs 2 entries/day)
const nbCadenceDiagnostic = {};
for (const cfg of [
  { id: 'NB_M15_MAX2_1X', cadenceMin: 15, maxEntriesPerDay: 2, frictionMult: 1.0 },
  { id: 'NB_M15_MAX1_1X', cadenceMin: 15, maxEntriesPerDay: 1, frictionMult: 1.0 },
  { id: 'NB_M30_MAX1_1X', cadenceMin: 30, maxEntriesPerDay: 1, frictionMult: 1.0 },
  { id: 'NB_M30_MAX1_2X', cadenceMin: 30, maxEntriesPerDay: 1, frictionMult: 2.0 },
  { id: 'NB_M30_MAX2_1X', cadenceMin: 30, maxEntriesPerDay: 2, frictionMult: 1.0 }
]) {
  const r = run4FoldWfa(makeNBGenerator({ cadenceMin: cfg.cadenceMin, maxEntriesPerDay: cfg.maxEntriesPerDay }), {
    initialEquityUsd: 10000,
    minLot: 0.01,
    lotStep: 0.01,
    frictionMult: cfg.frictionMult
  });
  nbCadenceDiagnostic[cfg.id] = {
    trades: r.trades,
    winRatePct: r.winRatePct,
    grossR: r.grossR,
    frictionR: r.frictionR,
    netR: r.netR,
    profitFactor: r.profitFactor,
    sharpeRatio: r.sharpeRatio,
    chainedMaxDrawdownPct: r.chainedMaxDrawdownPct,
    profitableFolds: r.profitableFolds
  };
}

console.log('\n=== NB CADENCE DIAGNOSTIC (M15 vs M30 ZARATTINI, OOS $10k/0.01) ===');
for (const [k, val] of Object.entries(nbCadenceDiagnostic)) {
  console.log(`  ${k.padEnd(16)}: ${val.trades}tr | WR ${val.winRatePct}% | Gross ${val.grossR}R - Fric ${val.frictionR}R = Net ${val.netR}R | PF ${val.profitFactor} | Sh ${val.sharpeRatio} | DD ${val.chainedMaxDrawdownPct}% | Folds ${val.profitableFolds}`);
}

console.log('\n=== STEP 4: STRICT PROMOTION GATE VERDICT ===');
console.log(JSON.stringify(promotionGateVerdict, null, 2));

const blindedPayload = {
  schema: 'NAS100_SLEEVE2_BAKEOFF_BLINDED_V1',
  runTimestampEpochMs: Date.now(),
  elapsedSeconds: r2((Date.now() - t0) / 1000),
  antiLeakageScope: {
    preSliceOnly: true,
    wfaUsableEndUtc: canonicalWfaEndIso,
    sealedTailExcluded: true,
    lockedFilesModified: 0,
    registryMutated: false
  },
  dataMicrostructureAudit,
  variants: variantResults,
  nbCadenceDiagnostic,
  plateauAudit,
  portfolioSynergy,
  promotionGateVerdict
};

// HARD ANTI-LEAKAGE FIREWALL CHECK ON THE ENTIRE SERIALIZED PAYLOAD BEFORE WRITING TO DISK!
assertNoHoldoutLeakage(blindedPayload, { holdoutStartIso: canonicalCutoffIso });

fs.writeFileSync(OUTPUT_JSON_PATH, JSON.stringify(blindedPayload, null, 2), 'utf8');
console.log(`\n[OK] assertNoHoldoutLeakage PASSED (0 violations). Saved blinded audit -> ${OUTPUT_JSON_PATH}`);
