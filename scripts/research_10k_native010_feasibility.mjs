#!/usr/bin/env node
/**
 * ============================================================================
 * research_10k_native010_feasibility.mjs
 * ============================================================================
 * Offline Reality Check — $10,000 / 0.10 Native .GK Lot Stress Simulation:
 *   • Gen-0 : Baseline regimeAdaptive2026 (All 11 pairs)
 *   • S1    : Gen-5 fde8d623 (Gold + 9 FX) [Current Shadow Mode universe]
 *   • S2    : Gen-5 fde8d623 (9 FX Only, Ex-Gold & Ex-NAS100)
 *   • S3    : Gen-5 fde8d623 (Gold + 9 FX) + NAS100 C4 (H1 Hybrid: A2+D1 EMA200 + F3 ER>=0.45)
 *   • S4    : Gen-5 fde8d623 (9 FX Only) + NAS100 A2 (H1 Conservative: Skip NY + D1 EMA200)
 *
 * Strictly enforces:
 *   • Exact #39353843 Trive .GK specs ($10,000 equity, minLot=0.10, lotStep=0.10,
 *     XAUUSD=$100/lot/$1, NQ20R=$20/lot/pt, 9 FX H1)
 *   • Exact HARD_RISK_CONSTITUTION rules (0.60% target risk, 2.50% min-lot hard
 *     ceiling, 3.20% open heat, 3 unprotected / 4 total positions, cluster caps
 *     incl. JPY=1, USD directional cap=2, -3.50% daily cap, -4.50% Phase 5
 *     auto-rollback threshold, -10.00% HWM kill-switch)
 *   • Shared unified RiskKernel state across Sleeve #1 + Sleeve #2 in S3 & S4
 *   • Pre-Holdout slice ONLY of `mt5_history_3y_mixed.json` (< 2026-04-24T00:00:00Z,
 *     canonical 4-Fold Purged WFA stride=1 + Continuous 2.4y pre-Holdout)
 *   • ZERO Holdout consumption; ZERO mutation of locked files, datasets, or registry.
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';
import { getInstrumentSpec } from '../src/config/instrumentSpecs.js';
import { roundPrice } from '../src/config/symbolSpecs.js';
import {
  SNAPSHOT_CONTRACT_VERSION,
  assertSnapshotPurity,
  buildPortfolioMarketSnapshot
} from '../src/core/marketSnapshotBuilder.js';
import { executeStrategyModule } from '../src/strategies/contract/strategyContract.js';
import { createFrozenIndicatorToolkit } from '../src/indicators/indicatorLibrary.js';
import { intentToSignalPlan } from '../src/core/tradingEngineService.js';
import { selectClusterWinners } from '../src/services/goldSignalService.js';
import {
  PURGED_WFA_DEFAULTS,
  TIMEFRAME_MINUTES,
  normalizeHistoricalMt5DatasetToUtc,
  calculateTierBBacktestSize,
  computeStepAwarePartialCloseLots,
  runStrategyBacktest
} from '../src/utils/quantValidationSuite.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const HIST_3Y_PATH = path.join(ROOT, 'data', 'mt5_history_3y_mixed.json');
const HIST_2123_PATH = path.join(ROOT, 'data', 'nas100_real_history_2021_2023.json');
const OUTPUT_JSON_PATH = path.join(ROOT, 'data', 'research_10k_native010_feasibility_blinded.json');

const GEN0_STRATEGY_PATH = path.join(ROOT, 'src', 'strategies', 'baseline', 'regimeAdaptive2026.strategy.js');
const GEN5_STRATEGY_PATH = path.join(
  ROOT,
  'src',
  'strategies',
  'staging',
  'strat_regime_adaptive_2026_session_regime_combo_20bi_c2_k33f_c3_v1.5.0.strategy.js'
);

const FROZEN_TOOLKIT = createFrozenIndicatorToolkit();
const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const r3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;
const r4 = (n) => Math.round(Number(n || 0) * 10000) / 10000;
const t0 = Date.now();

// ============================================================================
// 1. LOAD PRE-HOLDOUT DATASET & DERIVE CANONICAL WFA FOLDS (STRICT ZERO LEAKAGE)
// ============================================================================
const raw3y = JSON.parse(fs.readFileSync(HIST_3Y_PATH, 'utf8'));
const norm3yAll = normalizeHistoricalMt5DatasetToUtc(raw3y, { alreadyUtc: false });
const spreadStats = { ...(norm3yAll.realTickSpreadStats || {}), ...(raw3y.realTickSpreadStats || {}) };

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
const contStartIso = coarseSorted[0]; // 2023-12-14T16:00:00.000Z

const minIsLen = Math.max(60, Math.floor(wfaUsableEndIdx * 0.28));
const oosStart0Idx = minIsLen + PURGED_WFA_DEFAULTS.EMBARGO_BARS;
const oosSliceLen = Math.floor((wfaUsableEndIdx - oosStart0Idx) / PURGED_WFA_DEFAULTS.FOLDS);
const WFA_FOLDS = [];
for (let f = 0; f < PURGED_WFA_DEFAULTS.FOLDS; f++) {
  const sIdx = oosStart0Idx + f * oosSliceLen;
  const eIdx = f === PURGED_WFA_DEFAULTS.FOLDS - 1 ? wfaUsableEndIdx : (sIdx + oosSliceLen);
  WFA_FOLDS.push({ fold: f + 1, startIso: coarseSorted[sIdx], endIso: coarseSorted[eIdx] });
}

// Strictly slice ALL symbols < preCutoffFloorIso so sealed holdout bars are physically absent
const preCandlesAll11 = new Map();
for (const [sym, data] of norm3yAll.candlesBySymbol.entries()) {
  preCandlesAll11.set(sym, {
    ...data,
    candles: data.candles.filter((c) => c.timeUtcIso < preCutoffFloorIso)
  });
}

const FX9_SYMBOLS = ['GBPUSD', 'EURUSD', 'AUDUSD', 'NZDUSD', 'USDJPY', 'USDCHF', 'EURJPY', 'GBPJPY', 'AUDJPY'];
const GOLD_FX9_SYMBOLS = ['XAUUSD', ...FX9_SYMBOLS];
const ALL11_SYMBOLS = ['XAUUSD', 'NAS100', ...FX9_SYMBOLS];

function subsetCandlesMap(symbols) {
  const out = new Map();
  for (const sym of symbols) {
    if (preCandlesAll11.has(sym)) out.set(sym, preCandlesAll11.get(sym));
  }
  return out;
}

console.log(`Loaded pre-Holdout dataset (< ${preCutoffFloorIso}).`);
console.log(`Continuous 2.4y window : ${contStartIso} -> ${canonicalWfaEndIso} (${r3((Date.parse(canonicalWfaEndIso) - Date.parse(contStartIso)) / (365.25 * 86400000))}y)`);
console.log(`Canonical 4-Fold OOS   : ${WFA_FOLDS[0].startIso} -> ${WFA_FOLDS[3].endIso}`);

// ============================================================================
// 2. PREPARE CAUSAL H1/H4/D1 NAS100 SERIES FOR FROZEN C4 & A2 SLEEVE #2
//    (Uses real pre-2023-12-03 MT5 bars ONLY for backward-looking D1/H4 warmup;
//     ZERO trades ever execute outside mt5_history_3y_mixed pre-Holdout slice!)
// ============================================================================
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

const nasM15Pre = preCandlesAll11.get('NAS100').candles;
const nasH1From3y = resampleBars(nasM15Pre, 60);
const first3yNasH1Iso = nasH1From3y[0].timeUtcIso;

let nasH1Full = nasH1From3y;
if (fs.existsSync(HIST_2123_PATH)) {
  const raw2123 = JSON.parse(fs.readFileSync(HIST_2123_PATH, 'utf8'));
  const norm2123H1 = normalizeHistoricalMt5DatasetToUtc({
    candlesBySymbol: { NAS100: raw2123.candlesByTimeframe.H1 },
    timeframesBySymbol: { NAS100: 'H1' }
  }, { alreadyUtc: false }).candlesBySymbol.get('NAS100').candles;
  const warmupPre = norm2123H1
    .filter((b) => b.timeUtcIso < first3yNasH1Iso)
    .map((b) => {
      const ms = Date.parse(b.timeUtcIso);
      return {
        bucket: ms, closeTimeMs: ms + 3600000, timeUtcIso: b.timeUtcIso,
        open: b.open, high: b.high, low: b.low, close: b.close, volume: Number(b.volume || 0)
      };
    });
  nasH1Full = [...warmupPre, ...nasH1From3y];
}

const nasH4Full = resampleBars(nasH1Full, 240);
const nasD1Completed = [];
{
  let cur = null;
  for (let i = 0; i < nasH1Full.length; i++) {
    const b = nasH1Full[i];
    const dk = b.timeUtcIso.slice(0, 10);
    if (!cur || cur.dateKey !== dk) {
      if (cur && cur.bars >= 6) nasD1Completed.push(cur);
      cur = { dateKey: dk, closeTimeMs: b.closeTimeMs, open: b.open, high: b.high, low: b.low, close: b.close, bars: 1 };
    } else {
      cur.closeTimeMs = b.closeTimeMs;
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.bars++;
    }
  }
  if (cur && cur.bars >= 6) nasD1Completed.push(cur);
}

const nasH1ToPrevD1 = new Array(nasH1Full.length).fill(-1);
{
  let j = -1;
  for (let i = 0; i < nasH1Full.length; i++) {
    const dk = nasH1Full[i].timeUtcIso.slice(0, 10);
    while (j + 1 < nasD1Completed.length && nasD1Completed[j + 1].dateKey < dk && nasD1Completed[j + 1].closeTimeMs <= nasH1Full[i].closeTimeMs) {
      j++;
    }
    nasH1ToPrevD1[i] = j;
  }
}

const nasH1ToClosedH4 = new Array(nasH1Full.length).fill(-1);
{
  let j4 = 0;
  for (let i = 0; i < nasH1Full.length; i++) {
    const closeMs = nasH1Full[i].closeTimeMs;
    while (j4 + 1 < nasH4Full.length && nasH4Full[j4 + 1].closeTimeMs <= closeMs) j4++;
    if (nasH4Full[j4].closeTimeMs <= closeMs) nasH1ToClosedH4[i] = j4;
  }
}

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

const nasH1C = nasH1Full.map((b) => b.close);
const nasH1Atr14 = atrArr(nasH1Full, 14);
const nasH1Ema20 = emaArr(nasH1C, 20);
const nasH1Ema50 = emaArr(nasH1C, 50);
const nasH1Ema200 = emaArr(nasH1C, 200);
const nasH1Sma5 = smaArr(nasH1C, 5);
const nasH1Rsi2 = rsiArr(nasH1C, 2);
const nasH1Z20 = zScoreArr(nasH1C, 20);
const nasH1Er14 = kaufmanErArr(nasH1C, 14);
const nasH1UtcHours = nasH1Full.map((b) => Number(b.timeUtcIso.slice(11, 13)));
const nasH4Ema100 = emaArr(nasH4Full.map((b) => b.close), 100);
const nasD1Ema200 = emaRecursiveArr(nasD1Completed.map((d) => d.close), 200);

const nasH1TimeToIdx = new Map();
for (let i = 0; i < nasH1Full.length; i++) nasH1TimeToIdx.set(nasH1Full[i].timeUtcIso, i);

function evalNasA2D1(i) {
  if (i < 205) return null;
  const hr = nasH1UtcHours[i];
  if (hr >= 13 && hr <= 15) return null; // Skip NY Cash Open 13:00-15:59 UTC
  const h4i = nasH1ToClosedH4[i];
  if (h4i < 105) return null;
  const di = nasH1ToPrevD1[i];
  if (di < 0 || !(nasD1Completed[di].close > nasD1Ema200[di])) return null;

  const b = nasH1Full[i];
  const a = nasH1Atr14[i];
  const e200 = nasH1Ema200[i];
  const r2v = nasH1Rsi2[i];
  const z = nasH1Z20[i];
  if (!Number.isFinite(a) || !Number.isFinite(e200) || !Number.isFinite(z) || !Number.isFinite(r2v)) return null;
  const rng = b.high - b.low;
  if (!(rng > 0)) return null;
  const ibs = (b.close - b.low) / rng;

  if (b.close > e200 && nasH4Full[h4i].close > nasH4Ema100[h4i] && z < -1.6 && ibs < 0.25 && r2v < 10) {
    const slDist = Math.min(a * 2.2, b.close * 0.0080);
    return {
      engine: 'A2_LONG',
      direction: 'BUY',
      slDist,
      tpDist: slDist * 2.0,
      maxHoldBars: 36,
      checkDynamicExit: (idx) => idx >= 5 && nasH1Full[idx].close > nasH1Sma5[idx] && nasH1Full[idx].close > nasH1Full[idx - 1].high
    };
  }
  return null;
}

function evalNasF3Er45(i) {
  if (i < 205) return null;
  const hr = nasH1UtcHours[i];
  if (hr >= 13 && hr <= 15) return null;
  const b = nasH1Full[i];
  const a = nasH1Atr14[i];
  const e20 = nasH1Ema20[i];
  const e50 = nasH1Ema50[i];
  const e200 = nasH1Ema200[i];
  if (!Number.isFinite(a) || !Number.isFinite(e200)) return null;
  if ((a / b.close) > 0.0035) return null;
  if (nasH1Er14[i] < 0.45) return null;

  let prevHi = -Infinity;
  let prevLo = Infinity;
  for (let k = i - 10; k < i; k++) {
    if (nasH1Full[k].high > prevHi) prevHi = nasH1Full[k].high;
    if (nasH1Full[k].low < prevLo) prevLo = nasH1Full[k].low;
  }
  const slDist = Math.min(a * 2.2, b.close * 0.0055);
  if (b.close > prevHi && e20 > e50 && b.close > e200) {
    return { engine: 'F3_LONG', direction: 'BUY', slDist, tpDist: slDist * 2.5, maxHoldBars: 48, checkDynamicExit: null };
  }
  if (b.close < prevLo && e20 < e50 && b.close < e200) {
    return { engine: 'F3_SHORT', direction: 'SELL', slDist, tpDist: slDist * 2.5, maxHoldBars: 48, checkDynamicExit: null };
  }
  return null;
}

function evalNasSleeve2(mode, h1Idx) {
  if (mode === 'A2') return evalNasA2D1(h1Idx);
  if (mode === 'C4') return evalNasA2D1(h1Idx) || evalNasF3Er45(h1Idx);
  return null;
}

// ============================================================================
// 3. PRECOMPUTE STATELESS STRATEGY INTENTS ONCE PER STRATEGY (100% DETERMINISTIC)
// ============================================================================
const gen0ModRaw = await import(pathToFileURL(GEN0_STRATEGY_PATH).href);
const gen0Mod = gen0ModRaw.default || gen0ModRaw;
const gen5ModRaw = await import(pathToFileURL(GEN5_STRATEGY_PATH).href);
const gen5Mod = gen5ModRaw.default || gen5ModRaw;

function precomputeStatelessIntents(strategyModule, symbols, { startIso, endIso, maxLookbackBars = 300 } = {}) {
  const swStart = Date.now();
  const seriesBySym = new Map();
  const specMetaBySym = new Map();
  const timeToIndexBySym = new Map();
  const timelineSet = new Set();

  for (const sym of symbols) {
    const data = preCandlesAll11.get(sym);
    if (!data) continue;
    const cutoffBars = data.candles.filter((c) => c.timeUtcIso < endIso);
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
      if (i >= warmupBars && iso >= startIso) timelineSet.add(iso);
    }
    timeToIndexBySym.set(sym, idxMap);
  }

  const timeline = Array.from(timelineSet).sort();
  const distinctTfs = new Set(Array.from(specMetaBySym.values()).map((m) => m.signalTimeframe));
  const isMixedTimeframe = distinctTfs.size > 1;
  const lastClosedIdxBySym = new Map();
  for (const sym of seriesBySym.keys()) lastClosedIdxBySym.set(sym, -1);

  const clockCache = new Map();
  const intentsByTs = new Map();
  let purityChecked = false;
  let totalIntents = 0;

  for (let tIdx = 0; tIdx < timeline.length; tIdx++) {
    const ts = timeline[tIdx];
    for (const [sym, data] of seriesBySym.entries()) {
      const exactIdx = timeToIndexBySym.get(sym)?.get(ts);
      if (exactIdx !== undefined) {
        lastClosedIdxBySym.set(sym, exactIdx);
      } else {
        let cur = lastClosedIdxBySym.get(sym);
        const bars = data.candles;
        while (cur + 1 < bars.length && bars[cur + 1].timeUtcIso <= ts) cur++;
        lastClosedIdxBySym.set(sym, cur);
      }
    }

    // Match quantValidationSuite trading hours guard (06:00-22:59 WIB)
    const hrUtc = Number(ts.slice(11, 13));
    const hrWib = Number.isFinite(hrUtc) ? (hrUtc + 7) % 24 : 14;
    if (hrWib < 6 || hrWib > 22) continue;

    const dueSymbols = [];
    const dueSet = new Set();
    let hasAnyDueForex = false;
    for (const [sym, data] of seriesBySym.entries()) {
      const exactIdx = timeToIndexBySym.get(sym)?.get(ts);
      if (exactIdx === undefined || exactIdx < warmupBars || exactIdx >= data.candles.length - 1) continue;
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

      instruments[sym] = Object.freeze({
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
        closedCandles: Object.freeze(closedCandles),
        lastClosedTimeUtcIso: lastClosed.timeUtcIso,
        lastClosedPrice: roundPrice(lastClosed.close, meta.digits),
        referenceQuote: null
      });
    }

    let clock = clockCache.get(ts);
    if (!clock) {
      clock = buildPortfolioMarketSnapshot({ slotUtcIso: ts, candlesBySymbol: {}, alreadyUtc: true }).clock;
      clockCache.set(ts, clock);
    }
    const dueTfs = new Set(dueSymbols.map((s) => specMetaBySym.get(s)?.signalTimeframe).filter(Boolean));
    const snapshot = Object.freeze({
      contractVersion: SNAPSHOT_CONTRACT_VERSION,
      snapshotId: `snap_${ts}`,
      slotUtcIso: ts,
      timeframe: dueTfs.size === 1 ? Array.from(dueTfs)[0] : 'MIXED',
      brokerUtcOffsetSeconds: 0,
      brokerUtcCalibrationSource: 'ALREADY_UTC',
      maType: 'EMA',
      baseMinScore: 5,
      clock,
      dueSymbols: Object.freeze(dueSymbols),
      instruments: Object.freeze(instruments)
    });
    if (!purityChecked) {
      assertSnapshotPurity(snapshot);
      purityChecked = true;
    }
    const intents = executeStrategyModule(strategyModule, snapshot, FROZEN_TOOLKIT);
    if (intents.length > 0) {
      intentsByTs.set(ts, intents);
      totalIntents += intents.length;
    }
  }

  console.log(`  [Intent Cache] ${strategyModule.manifest.id}@${strategyModule.manifest.version} (${symbols.length} pairs): ${totalIntents} raw intents cached in ${r2((Date.now() - swStart) / 1000)}s`);
  return intentsByTs;
}

console.log('\nPrecomputing stateless strategy intents (single pass each)...');
const gen0IntentsCache = precomputeStatelessIntents(gen0Mod, ALL11_SYMBOLS, {
  startIso: contStartIso,
  endIso: canonicalWfaEndIso
});
const gen5IntentsCache = precomputeStatelessIntents(gen5Mod, GOLD_FX9_SYMBOLS, {
  startIso: contStartIso,
  endIso: canonicalWfaEndIso
});

// ============================================================================
// 4. UNIFIED CHRONOLOGICAL TIER B RISK KERNEL ENGINE (EXACT PARITY + SLEEVE #2)
// ============================================================================
function priceMoveToUsdPerLot(symbol, priceDelta, referencePrice, usdJpyRate = 152.0, usdChfRate = 0.88) {
  const phys = getInstrumentSpec(symbol);
  const absDelta = Math.abs(Number(priceDelta) || 0);
  if (phys.isGold) return absDelta * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.XAUUSD;
  if (phys.isIndex) return absDelta * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.NAS100;
  const units = HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.FOREX_STANDARD;
  if (phys.quoteCurrency === 'USD') return absDelta * units;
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

function getUsdDirectionForPosition(symbol, direction) {
  const phys = getInstrumentSpec(symbol);
  const isBuy = direction === 'BUY';
  if (phys.baseCurrency === 'USD') return isBuy ? 'LONG_USD' : 'SHORT_USD';
  if (phys.quoteCurrency === 'USD') return isBuy ? 'SHORT_USD' : 'LONG_USD';
  return null;
}

function countOvernightSwapUnits(prevIso, currIso) {
  if (!prevIso || !currIso) return 0;
  const prevDay = prevIso.slice(0, 10);
  const currDay = currIso.slice(0, 10);
  if (prevDay === currDay) return 0;
  const startMs = Date.parse(`${prevDay}T00:00:00.000Z`);
  const endMs = Date.parse(`${currDay}T00:00:00.000Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  let units = 0;
  for (let ms = startMs; ms < endMs; ms += 86400000) {
    const dow = new Date(ms).getUTCDay();
    if (dow === 6 || dow === 0) continue;
    units += dow === 3 ? 3 : 1;
  }
  return units;
}

function getUnprotectedRiskUsd(pos) {
  const isBuy = pos.direction === 'BUY';
  if (isBuy && pos.activeStop >= pos.entryPrice - 1e-9) return 0;
  if (!isBuy && pos.activeStop <= pos.entryPrice + 1e-9) return 0;
  const dist = Math.abs(pos.entryPrice - pos.activeStop);
  return pos.openLots * priceMoveToUsdPerLot(pos.symbol, dist, pos.entryPrice, pos.usdJpyRate, pos.usdChfRate);
}

// Exact replica of quantValidationSuite.js stepOpenTierBPositionOnBar (for Sleeve #1 / Gen-0)
function stepTierBPos(pos, bar, frictionConfig) {
  const phys = getInstrumentSpec(pos.symbol);
  const isBuy = pos.direction === 'BUY';
  const high = Number(bar.high);
  const low = Number(bar.low);
  const close = Number(bar.close);
  const halfSpreadPrice = pos.halfSpreadPrice;
  const slippagePrice = pos.slippagePrice;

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
    pos.openLots = Math.round((pos.openLots - lots) * 100) / 100;
    return grossUsd - commUsd;
  };

  const hitStop = isBuy ? (low - halfSpreadPrice <= pos.activeStop) : (high + halfSpreadPrice >= pos.activeStop);
  if (hitStop) {
    realizedDeltaUsd += closePortionAt(pos.activeStop, pos.openLots, true);
    pos.resolved = true;
    pos.resolvedAt = bar.timeUtcIso;
    if (pos.maxTpHit >= 2) pos.outcome = 'TP2_RATCHET_LOCK';
    else if (pos.midRatchetActive) pos.outcome = 'MID_RATCHET_LOCK';
    else if (pos.maxTpHit >= 1 || pos.beLocked) pos.outcome = 'TP1_BEP';
    else pos.outcome = 'SL';
    pos.floatingPnlUsd = 0;
    return { closed: true, realizedPnlDeltaUsd: realizedDeltaUsd };
  }

  const favorableDist = isBuy ? (high - pos.entryPrice) : (pos.entryPrice - low);
  const barMfeR = pos.initialRiskPrice > 0 ? favorableDist / pos.initialRiskPrice : 0;
  if (barMfeR > pos.maxMfeR) pos.maxMfeR = barMfeR;

  const bePadPrice = HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.BE_PAD_TICKS * phys.tickSize;
  const bePaddedLevel = isBuy ? pos.entryPrice + bePadPrice : pos.entryPrice - bePadPrice;
  const reachTarget = (target) => (isBuy ? (high - halfSpreadPrice >= target) : (low + halfSpreadPrice <= target));

  const effStep = pos.lotStep || phys.volumeStep;
  const effMin = pos.minLot || phys.volumeMin;

  if (pos.maxTpHit < 1 && Number.isFinite(pos.tp1Price) && reachTarget(pos.tp1Price)) {
    pos.maxTpHit = 1;
    const partialLots = computeStepAwarePartialCloseLots(pos.initialLots, pos.openLots, 1, effStep, effMin);
    if (partialLots > 0) {
      realizedDeltaUsd += closePortionAt(pos.tp1Price, partialLots, false);
    }
    pos.activeStop = isBuy ? Math.max(pos.activeStop, pos.entryPrice) : Math.min(pos.activeStop, pos.entryPrice);
    pos.beLocked = true;
  }

  if (pos.maxMfeR >= HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.MFE_BE_PAD_TRIGGER_R && !pos.bePadded) {
    pos.bePadded = true;
    pos.beLocked = true;
    pos.activeStop = isBuy ? Math.max(pos.activeStop, bePaddedLevel) : Math.min(pos.activeStop, bePaddedLevel);
  }

  if (
    Math.abs(pos.initialLots - effMin) < 1e-6 &&
    !pos.midRatchetActive &&
    pos.maxMfeR >= HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.INDIVISIBLE_MID_RATCHET_TRIGGER_R
  ) {
    const lockDist = pos.initialRiskPrice * HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.INDIVISIBLE_MID_RATCHET_LOCK_R;
    const midLockLevel = isBuy ? pos.entryPrice + lockDist : pos.entryPrice - lockDist;
    pos.activeStop = isBuy ? Math.max(pos.activeStop, midLockLevel) : Math.min(pos.activeStop, midLockLevel);
    pos.midRatchetActive = true;
    pos.beLocked = true;
  }

  if (pos.maxTpHit < 2 && Number.isFinite(pos.tp2Price) && reachTarget(pos.tp2Price)) {
    pos.maxTpHit = 2;
    const partialLots = computeStepAwarePartialCloseLots(pos.initialLots, pos.openLots, 2, effStep, effMin);
    if (partialLots > 0) {
      realizedDeltaUsd += closePortionAt(pos.tp2Price, partialLots, false);
    }
    pos.activeStop = isBuy ? Math.max(pos.activeStop, pos.tp1Price) : Math.min(pos.activeStop, pos.tp1Price);
  }

  if (pos.maxTpHit < 3 && Number.isFinite(pos.tp3Price) && reachTarget(pos.tp3Price)) {
    pos.maxTpHit = 3;
    realizedDeltaUsd += closePortionAt(pos.tp3Price, pos.openLots, false);
    pos.resolved = true;
    pos.resolvedAt = bar.timeUtcIso;
    pos.outcome = 'TP3_FULL';
    pos.floatingPnlUsd = 0;
    return { closed: true, realizedPnlDeltaUsd: realizedDeltaUsd };
  }

  if (pos.maxTpHit >= 2 && pos.trailStepPrice > 0) {
    if (isBuy) {
      const trailCand = high - pos.trailStepPrice;
      if (trailCand > pos.tp1Price && trailCand > pos.activeStop) pos.activeStop = trailCand;
    } else {
      const trailCand = low + pos.trailStepPrice;
      if (trailCand < pos.tp1Price && trailCand < pos.activeStop) pos.activeStop = trailCand;
    }
  }

  const mtmExit = isBuy ? (close - halfSpreadPrice) : (close + halfSpreadPrice);
  const mtmSigned = isBuy ? (mtmExit - pos.entryPrice) : (pos.entryPrice - mtmExit);
  pos.floatingPnlUsd = (mtmSigned >= 0 ? 1 : -1) *
    priceMoveToUsdPerLot(pos.symbol, Math.abs(mtmSigned), close, pos.usdJpyRate, pos.usdChfRate) *
    pos.openLots;

  return { closed: false, realizedPnlDeltaUsd: realizedDeltaUsd };
}

// Exact frozen Sleeve #2 NAS100 H1 bar stepper (SL -> TP -> Dynamic MR_EXIT -> TIME_EXIT)
function closeNasSleeve2At(pos, rawExitPrice, barIso, outcome, applySlippage, frictionConfig) {
  const isBuy = pos.direction === 'BUY';
  const exitAdj = applySlippage ? pos.slippagePrice : 0;
  const fillExit = isBuy
    ? rawExitPrice - pos.halfSpreadPrice - exitAdj
    : rawExitPrice + pos.halfSpreadPrice + exitAdj;
  const signedDelta = isBuy ? (fillExit - pos.entryPrice) : (pos.entryPrice - fillExit);
  const grossUsd = (signedDelta >= 0 ? 1 : -1) *
    priceMoveToUsdPerLot('NAS100', Math.abs(signedDelta), fillExit) *
    pos.openLots;
  const commUsd = pos.openLots * frictionConfig.commissionPerLotRtUsd;
  pos.commissionUsd += commUsd;
  pos.realizedGrossUsd += grossUsd;
  pos.openLots = 0;
  pos.floatingPnlUsd = 0;
  pos.resolved = true;
  pos.resolvedAt = barIso;
  pos.outcome = outcome;
  pos.pendingExitReason = null;
  return grossUsd - commUsd;
}

function stepNasSleeve2OnH1Bar(pos, h1Bar, h1Idx, frictionConfig) {
  const isBuy = pos.direction === 'BUY';
  const swapUnits = countOvernightSwapUnits(pos.lastBarIso, h1Bar.timeUtcIso);
  let swapCost = 0;
  if (swapUnits > 0 && frictionConfig.swapPerLotPerDayUsd > 0) {
    swapCost = pos.openLots * frictionConfig.swapPerLotPerDayUsd * swapUnits;
    pos.swapUsd += swapCost;
  }
  pos.lastBarIso = h1Bar.timeUtcIso;
  pos.barsHeld += 1;

  let realizedDeltaUsd = -swapCost;

  const hitSl = isBuy
    ? (h1Bar.low - pos.halfSpreadPrice <= pos.activeStop)
    : (h1Bar.high + pos.halfSpreadPrice >= pos.activeStop);
  const hitTp = pos.tp1Price !== null && (
    isBuy ? (h1Bar.high - pos.halfSpreadPrice >= pos.tp1Price) : (h1Bar.low + pos.halfSpreadPrice <= pos.tp1Price)
  );

  if (hitSl) {
    realizedDeltaUsd += closeNasSleeve2At(pos, pos.activeStop, h1Bar.timeUtcIso, 'SL', true, frictionConfig);
    return { closed: true, realizedPnlDeltaUsd: realizedDeltaUsd };
  }
  if (hitTp) {
    realizedDeltaUsd += closeNasSleeve2At(pos, pos.tp1Price, h1Bar.timeUtcIso, 'TP', false, frictionConfig);
    return { closed: true, realizedPnlDeltaUsd: realizedDeltaUsd };
  }
  if (pos.checkDynamicExit && pos.checkDynamicExit(h1Idx)) {
    pos.pendingExitReason = 'MR_EXIT';
  } else if (pos.barsHeld >= pos.maxHoldBars) {
    pos.pendingExitReason = 'TIME_EXIT';
  }

  const mtmExit = isBuy ? (h1Bar.close - pos.halfSpreadPrice) : (h1Bar.close + pos.halfSpreadPrice);
  const mtmSigned = isBuy ? (mtmExit - pos.entryPrice) : (pos.entryPrice - mtmExit);
  pos.floatingPnlUsd = (mtmSigned >= 0 ? 1 : -1) *
    priceMoveToUsdPerLot('NAS100', Math.abs(mtmSigned), h1Bar.close) *
    pos.openLots;

  return { closed: false, realizedPnlDeltaUsd: realizedDeltaUsd };
}

function forcePurgePos(pos, lastBar, frictionConfig) {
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
  pos.openLots = 0;
  pos.floatingPnlUsd = 0;
  pos.resolved = true;
  pos.resolvedAt = lastBar.timeUtcIso;
  pos.outcome = 'PURGED_MARK_TO_MARKET';
  return grossUsd - commUsd;
}

function assetBucket(symbol) {
  if (symbol === 'XAUUSD') return 'GOLD';
  if (symbol === 'NAS100') return 'NAS100';
  return 'FX';
}

function runUnifiedSlice({
  primarySymbols,
  intentsCache,
  nas100Sleeve2Mode = 'NONE', // 'NONE' | 'C4' | 'A2'
  startIso,
  endIso,
  initialEquityUsd = 10000,
  minLot = 0.10,
  lotStep = 0.10,
  spreadMultiplier = 1.0,
  slippageMultiplier = 1.0
}) {
  const frictionConfig = {
    commissionPerLotRtUsd: PURGED_WFA_DEFAULTS.COMMISSION_PER_LOT_RT_USD,
    swapPerLotPerDayUsd: PURGED_WFA_DEFAULTS.SWAP_PER_LOT_PER_DAY_USD
  };
  const slippagePips = PURGED_WFA_DEFAULTS.DEFAULT_SLIPPAGE_PIPS;

  const seriesBySym = new Map();
  const timeToIndexBySym = new Map();
  const timelineSet = new Set();

  const primarySet = new Set(primarySymbols);
  for (const sym of primarySymbols) {
    const data = preCandlesAll11.get(sym);
    if (!data) continue;
    const cutoffBars = data.candles.filter((c) => c.timeUtcIso < endIso);
    if (cutoffBars.length <= warmupBars + 2) continue;
    seriesBySym.set(sym, { ...data, candles: cutoffBars });
    const idxMap = new Map();
    for (let i = 0; i < cutoffBars.length; i++) {
      const iso = cutoffBars[i].timeUtcIso;
      idxMap.set(iso, i);
      if (i >= warmupBars && iso >= startIso) timelineSet.add(iso);
    }
    timeToIndexBySym.set(sym, idxMap);
  }

  // If Sleeve #2 NAS100 H1 is enabled, include NAS100 H1 timestamps in the unified timeline
  // and keep NAS100 M15 map for intermediate MTM updates (when Gold M15 is also present).
  const nasM15Cutoff = nas100Sleeve2Mode !== 'NONE'
    ? preCandlesAll11.get('NAS100').candles.filter((c) => c.timeUtcIso < endIso)
    : [];
  const nasM15IdxByIso = new Map();
  if (nas100Sleeve2Mode !== 'NONE') {
    for (let i = 0; i < nasM15Cutoff.length; i++) nasM15IdxByIso.set(nasM15Cutoff[i].timeUtcIso, i);
    for (let i = 0; i < nasH1Full.length; i++) {
      const iso = nasH1Full[i].timeUtcIso;
      if (iso >= startIso && iso < endIso) timelineSet.add(iso);
    }
  }

  const timeline = Array.from(timelineSet).sort();
  const lastClosedIdxBySym = new Map();
  for (const sym of seriesBySym.keys()) lastClosedIdxBySym.set(sym, -1);

  let equityUsd = Number(initialEquityUsd);
  let highWaterMarkUsd = equityUsd;
  let maxMtmDrawdownPct = 0;
  let killSwitchTripped = false;
  let worstSingleDayMtmPct = 0;

  const openPositions = [];
  const pendingOrders = [];
  let pendingNasOrder = null;
  const closedTrades = [];

  // Signal-level rejection telemetry (strictly separated from bar-level DAILY_LOSS_CAP)
  let totalSignalsAttempted = 0;
  const signalRejectsByReason = {};
  const signalRejectsByAsset = { GOLD: 0, NAS100: 0, FX: 0 };
  const signalAttemptsByAsset = { GOLD: 0, NAS100: 0, FX: 0 };
  const minLotRejectsByAsset = { GOLD: 0, NAS100: 0, FX: 0 };
  const heatRejectsByAsset = { GOLD: 0, NAS100: 0, FX: 0 };
  const dailyLossCapBlockedDays = new Set();

  const dailyRealizedPnlUsd = new Map();
  const dayStartEquityUsd = new Map();

  const recordSignalReject = (symbol, reason) => {
    signalRejectsByReason[reason] = (signalRejectsByReason[reason] || 0) + 1;
    const bkt = assetBucket(symbol);
    signalRejectsByAsset[bkt] = (signalRejectsByAsset[bkt] || 0) + 1;
    if (reason === 'MIN_LOT_CEILING_BREACH') minLotRejectsByAsset[bkt] = (minLotRejectsByAsset[bkt] || 0) + 1;
    if (reason === 'PORTFOLIO_HEAT_CAP') heatRejectsByAsset[bkt] = (heatRejectsByAsset[bkt] || 0) + 1;
  };

  const toTradeRecord = (p) => {
    const netPnlUsd = p.realizedGrossUsd - p.commissionUsd - p.swapUsd;
    const riskDenom = p.initialRiskUsd > 0 ? p.initialRiskUsd : 0;
    return {
      symbol: p.symbol,
      assetBucket: assetBucket(p.symbol),
      engine: p.engine || p.archetype || 'PRIMARY',
      direction: p.direction,
      openedAt: p.openedAt,
      resolvedAt: p.resolvedAt,
      outcome: p.outcome,
      initialLots: p.initialLots,
      rawLots: p.rawLots,
      forcedMinLot: Boolean(p.forcedMinLot),
      initialRiskUsd: r2(p.initialRiskUsd),
      initialRiskPct: r2(p.initialRiskPct),
      netPnlUsd: r2(netPnlUsd),
      commissionUsd: r2(p.commissionUsd),
      swapUsd: r2(p.swapUsd),
      realizedR: riskDenom > 0 ? r2(netPnlUsd / riskDenom) : 0
    };
  };

  const getRateAtTs = (sym, fallback) => {
    const s = seriesBySym.get(sym);
    if (!s) return fallback;
    const idx = lastClosedIdxBySym.get(sym);
    if (idx !== undefined && idx >= 0 && idx < s.candles.length) return s.candles[idx].close;
    return fallback;
  };

  let lastProcessedTs = null;
  let lastNasM15Idx = -1;

  for (let tIdx = 0; tIdx < timeline.length; tIdx++) {
    const ts = timeline[tIdx];
    lastProcessedTs = ts;
    const dayKey = ts.slice(0, 10);
    if (!dayStartEquityUsd.has(dayKey)) dayStartEquityUsd.set(dayKey, equityUsd);

    for (const [sym, data] of seriesBySym.entries()) {
      const exactIdx = timeToIndexBySym.get(sym)?.get(ts);
      if (exactIdx !== undefined) {
        lastClosedIdxBySym.set(sym, exactIdx);
      } else {
        let cur = lastClosedIdxBySym.get(sym);
        const bars = data.candles;
        while (cur + 1 < bars.length && bars[cur + 1].timeUtcIso <= ts) cur++;
        lastClosedIdxBySym.set(sym, cur);
      }
    }
    if (nas100Sleeve2Mode !== 'NONE') {
      const mIdx = nasM15IdxByIso.get(ts);
      if (mIdx !== undefined) lastNasM15Idx = mIdx;
      else {
        while (lastNasM15Idx + 1 < nasM15Cutoff.length && nasM15Cutoff[lastNasM15Idx + 1].timeUtcIso <= ts) lastNasM15Idx++;
      }
    }

    const usdJpyRate = getRateAtTs('USDJPY', 152.0);
    const usdChfRate = getRateAtTs('USDCHF', 0.88);
    const h1Idx = nas100Sleeve2Mode !== 'NONE' ? nasH1TimeToIdx.get(ts) : undefined;
    const isNasH1Bar = h1Idx !== undefined;

    // A0. If NAS100 Sleeve #2 has a pending dynamic/time exit from previous H1 bar close, close at current H1 open
    if (isNasH1Bar) {
      for (let i = openPositions.length - 1; i >= 0; i--) {
        const pos = openPositions[i];
        if (pos.isSleeve2Nas100 && pos.pendingExitReason) {
          const delta = closeNasSleeve2At(pos, nasH1Full[h1Idx].open, ts, pos.pendingExitReason, true, frictionConfig);
          equityUsd += delta;
          dailyRealizedPnlUsd.set(dayKey, (dailyRealizedPnlUsd.get(dayKey) || 0) + delta);
          openPositions.splice(i, 1);
          closedTrades.push(toTradeRecord(pos));
        }
      }
    }

    // A1. Fill pending primary (Gen-0 / Gen-5) next-bar-open orders
    for (let pIdx = pendingOrders.length - 1; pIdx >= 0; pIdx--) {
      const ord = pendingOrders[pIdx];
      const s = seriesBySym.get(ord.symbol);
      const idx = timeToIndexBySym.get(ord.symbol)?.get(ts);
      if (!s || idx === undefined) continue;
      pendingOrders.splice(pIdx, 1);

      totalSignalsAttempted++;
      signalAttemptsByAsset[assetBucket(ord.symbol)]++;

      if (killSwitchTripped) { recordSignalReject(ord.symbol, 'KILLSWITCH_HALTED'); continue; }
      if (openPositions.some((p) => p.symbol === ord.symbol)) { recordSignalReject(ord.symbol, 'SYMBOL_ALREADY_OPEN'); continue; }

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
      if (isBuy ? !(stopLoss < fillEntry) : !(stopLoss > fillEntry)) {
        recordSignalReject(ord.symbol, 'GAP_THROUGH_STOP');
        continue;
      }

      const tp1 = ord.plan.takeProfits[0].price;
      const tp2 = ord.plan.takeProfits[1].price;
      const tp3 = ord.plan.takeProfits[2].price;
      if (isBuy ? !(tp1 > fillEntry) : !(tp1 < fillEntry)) {
        recordSignalReject(ord.symbol, 'GAP_THROUGH_TP1');
        continue;
      }

      const sizeRes = calculateTierBBacktestSize({
        symbol: ord.symbol,
        equityUsd,
        entryPrice: fillEntry,
        stopLossPrice: stopLoss,
        usdJpyRate,
        usdChfRate,
        minLotOverride: minLot,
        lotStepOverride: lotStep
      });
      if (!sizeRes.allowed) {
        recordSignalReject(ord.symbol, sizeRes.reason);
        continue;
      }

      const currentHeatUsd = openPositions.reduce((acc, p) => acc + getUnprotectedRiskUsd(p), 0);
      const projectedHeatPct = ((currentHeatUsd + sizeRes.actualRiskUsd) / equityUsd) * 100;
      if (projectedHeatPct > HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT + 1e-6) {
        recordSignalReject(ord.symbol, 'PORTFOLIO_HEAT_CAP');
        continue;
      }

      const unprotectedCount = openPositions.filter((p) => getUnprotectedRiskUsd(p) > 0).length;
      if (
        unprotectedCount >= HARD_RISK_CONSTITUTION.MAX_CONCURRENT_UNPROTECTED_POSITIONS ||
        openPositions.length >= HARD_RISK_CONSTITUTION.MAX_CONCURRENT_TOTAL_POSITIONS
      ) {
        recordSignalReject(ord.symbol, 'MAX_CONCURRENT_POSITIONS');
        continue;
      }

      const clusterCap = HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS[phys.cluster] ?? 1;
      const clusterOpen = openPositions.filter((p) => p.cluster === phys.cluster).length;
      if (clusterOpen >= clusterCap) {
        recordSignalReject(ord.symbol, 'CLUSTER_OPEN_CAP');
        continue;
      }

      const usdDir = getUsdDirectionForPosition(ord.symbol, ord.plan.direction);
      if (usdDir) {
        const sameUsd = openPositions.filter((p) => getUsdDirectionForPosition(p.symbol, p.direction) === usdDir).length;
        if (sameUsd >= HARD_RISK_CONSTITUTION.MAX_SAME_DIRECTION_USD_EXPOSURE) {
          recordSignalReject(ord.symbol, 'MAX_USD_DIRECTIONAL_CAP');
          continue;
        }
      }

      const pos = {
        isSleeve2Nas100: false,
        symbol: ord.symbol,
        cluster: phys.cluster,
        direction: ord.plan.direction,
        archetype: ord.plan.strategyArchetype,
        openedAt: ts,
        lastBarIso: ts,
        entryPrice: fillEntry,
        initialStopLoss: stopLoss,
        activeStop: stopLoss,
        initialRiskPrice: Math.abs(fillEntry - stopLoss),
        initialRiskUsd: sizeRes.actualRiskUsd,
        initialRiskPct: sizeRes.actualRiskPct,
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
        maxTpHit: 0,
        maxMfeR: 0,
        beLocked: false,
        bePadded: false,
        midRatchetActive: false,
        barsHeld: 0,
        realizedGrossUsd: 0,
        commissionUsd: 0,
        swapUsd: 0,
        floatingPnlUsd: 0,
        resolved: false,
        resolvedAt: null,
        outcome: 'OPEN'
      };

      const stepRes = stepTierBPos(pos, fillBar, frictionConfig);
      equityUsd += stepRes.realizedPnlDeltaUsd;
      dailyRealizedPnlUsd.set(dayKey, (dailyRealizedPnlUsd.get(dayKey) || 0) + stepRes.realizedPnlDeltaUsd);
      if (stepRes.closed) closedTrades.push(toTradeRecord(pos));
      else openPositions.push(pos);
    }

    // A2. Fill pending Sleeve #2 NAS100 H1 order on exact H1 bar open (SHARED RiskKernel!)
    if (isNasH1Bar && pendingNasOrder) {
      const ord = pendingNasOrder;
      pendingNasOrder = null;
      totalSignalsAttempted++;
      signalAttemptsByAsset.NAS100++;

      if (killSwitchTripped) {
        recordSignalReject('NAS100', 'KILLSWITCH_HALTED');
      } else if (openPositions.some((p) => p.symbol === 'NAS100')) {
        recordSignalReject('NAS100', 'SYMBOL_ALREADY_OPEN');
      } else {
        const phys = getInstrumentSpec('NAS100');
        const baseSpreadPts = Number(spreadStats.NAS100?.medianSpreadPips || phys.typicalSpreadPips || 2.0);
        const halfSpreadPrice = (baseSpreadPts * spreadMultiplier * phys.pipSize) / 2;
        const slipPrice = slippagePips * slippageMultiplier * phys.pipSize;
        const isBuy = ord.direction === 'BUY';
        const h1Bar = nasH1Full[h1Idx];

        const fillEntry = roundPrice(
          isBuy ? (h1Bar.open + halfSpreadPrice + slipPrice) : (h1Bar.open - halfSpreadPrice - slipPrice),
          phys.digits
        );
        const stopLoss = roundPrice(isBuy ? (fillEntry - ord.slDist) : (fillEntry + ord.slDist), phys.digits);
        const tpPrice = ord.tpDist
          ? roundPrice(isBuy ? (fillEntry + ord.tpDist) : (fillEntry - ord.tpDist), phys.digits)
          : null;

        const sizeRes = calculateTierBBacktestSize({
          symbol: 'NAS100',
          equityUsd,
          entryPrice: fillEntry,
          stopLossPrice: stopLoss,
          usdJpyRate,
          usdChfRate,
          minLotOverride: minLot,
          lotStepOverride: lotStep
        });

        let allowed = true;
        if (!sizeRes.allowed) {
          recordSignalReject('NAS100', sizeRes.reason);
          allowed = false;
        }
        if (allowed) {
          const currentHeatUsd = openPositions.reduce((acc, p) => acc + getUnprotectedRiskUsd(p), 0);
          const projectedHeatPct = ((currentHeatUsd + sizeRes.actualRiskUsd) / equityUsd) * 100;
          if (projectedHeatPct > HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT + 1e-6) {
            recordSignalReject('NAS100', 'PORTFOLIO_HEAT_CAP');
            allowed = false;
          }
        }
        if (allowed) {
          const unprotectedCount = openPositions.filter((p) => getUnprotectedRiskUsd(p) > 0).length;
          if (
            unprotectedCount >= HARD_RISK_CONSTITUTION.MAX_CONCURRENT_UNPROTECTED_POSITIONS ||
            openPositions.length >= HARD_RISK_CONSTITUTION.MAX_CONCURRENT_TOTAL_POSITIONS
          ) {
            recordSignalReject('NAS100', 'MAX_CONCURRENT_POSITIONS');
            allowed = false;
          }
        }
        if (allowed) {
          const clusterCap = HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS.INDICES ?? 1;
          const clusterOpen = openPositions.filter((p) => p.cluster === 'INDICES').length;
          if (clusterOpen >= clusterCap) {
            recordSignalReject('NAS100', 'CLUSTER_OPEN_CAP');
            allowed = false;
          }
        }

        if (allowed) {
          const pos = {
            isSleeve2Nas100: true,
            symbol: 'NAS100',
            cluster: 'INDICES',
            engine: ord.engine,
            direction: ord.direction,
            openedAt: ts,
            lastBarIso: ts,
            entryPrice: fillEntry,
            initialStopLoss: stopLoss,
            activeStop: stopLoss,
            initialRiskPrice: Math.abs(fillEntry - stopLoss),
            initialRiskUsd: sizeRes.actualRiskUsd,
            initialRiskPct: sizeRes.actualRiskPct,
            initialLots: sizeRes.lots,
            minLot: sizeRes.minLot,
            lotStep: sizeRes.lotStep,
            rawLots: sizeRes.rawLots,
            forcedMinLot: Boolean(sizeRes.forcedMinLot),
            openLots: sizeRes.lots,
            tp1Price: tpPrice,
            maxHoldBars: ord.maxHoldBars,
            checkDynamicExit: ord.checkDynamicExit,
            pendingExitReason: null,
            halfSpreadPrice,
            slippagePrice: slipPrice,
            usdJpyRate,
            usdChfRate,
            barsHeld: 0,
            realizedGrossUsd: 0,
            commissionUsd: 0,
            swapUsd: 0,
            floatingPnlUsd: 0,
            resolved: false,
            resolvedAt: null,
            outcome: 'OPEN'
          };

          const stepRes = stepNasSleeve2OnH1Bar(pos, h1Bar, h1Idx, frictionConfig);
          equityUsd += stepRes.realizedPnlDeltaUsd;
          dailyRealizedPnlUsd.set(dayKey, (dailyRealizedPnlUsd.get(dayKey) || 0) + stepRes.realizedPnlDeltaUsd);
          if (stepRes.closed) closedTrades.push(toTradeRecord(pos));
          else openPositions.push(pos);
        }
      }
    }

    // B. Advance all previously open positions on bar `ts`
    for (let i = openPositions.length - 1; i >= 0; i--) {
      const pos = openPositions[i];
      if (pos.openedAt === ts) continue;

      if (pos.isSleeve2Nas100) {
        if (isNasH1Bar) {
          const stepRes = stepNasSleeve2OnH1Bar(pos, nasH1Full[h1Idx], h1Idx, frictionConfig);
          equityUsd += stepRes.realizedPnlDeltaUsd;
          dailyRealizedPnlUsd.set(dayKey, (dailyRealizedPnlUsd.get(dayKey) || 0) + stepRes.realizedPnlDeltaUsd);
          if (stepRes.closed) {
            openPositions.splice(i, 1);
            closedTrades.push(toTradeRecord(pos));
          }
        } else if (lastNasM15Idx >= 0) {
          // Intermediate M15 mark-to-market refresh so shared HWM & Daily Loss Cap stay synchronized
          const cPrice = nasM15Cutoff[lastNasM15Idx].close;
          const isBuy = pos.direction === 'BUY';
          const mtmExit = isBuy ? (cPrice - pos.halfSpreadPrice) : (cPrice + pos.halfSpreadPrice);
          const mtmSigned = isBuy ? (mtmExit - pos.entryPrice) : (pos.entryPrice - mtmExit);
          pos.floatingPnlUsd = (mtmSigned >= 0 ? 1 : -1) *
            priceMoveToUsdPerLot('NAS100', Math.abs(mtmSigned), cPrice) *
            pos.openLots;
        }
        continue;
      }

      const s = seriesBySym.get(pos.symbol);
      const idx = timeToIndexBySym.get(pos.symbol)?.get(ts);
      if (!s || idx === undefined) continue;
      pos.usdJpyRate = usdJpyRate;
      pos.usdChfRate = usdChfRate;
      const stepRes = stepTierBPos(pos, s.candles[idx], frictionConfig);
      equityUsd += stepRes.realizedPnlDeltaUsd;
      dailyRealizedPnlUsd.set(dayKey, (dailyRealizedPnlUsd.get(dayKey) || 0) + stepRes.realizedPnlDeltaUsd);
      if (stepRes.closed) {
        openPositions.splice(i, 1);
        closedTrades.push(toTradeRecord(pos));
      }
    }

    // C. Shared HWM Kill-Switch (-10.00%) & Shared Daily Loss Cap (-3.50%)
    const floatingSum = openPositions.reduce((acc, p) => acc + (p.floatingPnlUsd || 0), 0);
    const mtmEquity = equityUsd + floatingSum;
    if (mtmEquity > highWaterMarkUsd) highWaterMarkUsd = mtmEquity;
    const hwmDdPct = highWaterMarkUsd > 0 ? ((highWaterMarkUsd - mtmEquity) / highWaterMarkUsd) * 100 : 0;
    if (hwmDdPct > maxMtmDrawdownPct) maxMtmDrawdownPct = hwmDdPct;

    const dayBaseEq = Math.max(dayStartEquityUsd.get(dayKey) || equityUsd, 1);
    const dayMtmPct = (((dailyRealizedPnlUsd.get(dayKey) || 0) + floatingSum) / dayBaseEq) * 100;
    if (dayMtmPct < worstSingleDayMtmPct) worstSingleDayMtmPct = dayMtmPct;

    if (!killSwitchTripped && hwmDdPct >= HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT) {
      killSwitchTripped = true;
      break;
    }

    const dailyTotalPct = (((dailyRealizedPnlUsd.get(dayKey) || 0) + floatingSum) / Math.max(equityUsd, 1)) * 100;
    if (dailyTotalPct <= -HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT) {
      dailyLossCapBlockedDays.add(dayKey);
      continue;
    }

    if (tIdx >= timeline.length - 1) continue;

    // D1. Queue Primary Strategy (Gen-0 / Gen-5) intents from precomputed stateless cache
    const rawIntents = intentsCache.get(ts);
    if (rawIntents && rawIntents.length > 0) {
      const dueSet = new Set();
      for (const sym of primarySymbols) {
        const s = seriesBySym.get(sym);
        const exactIdx = timeToIndexBySym.get(sym)?.get(ts);
        if (s && exactIdx !== undefined && exactIdx >= warmupBars && exactIdx < s.candles.length - 1 && !openPositions.some((p) => p.symbol === sym)) {
          dueSet.add(sym);
        }
      }
      const candObjs = rawIntents
        .filter((it) => primarySet.has(it.symbol) && dueSet.has(it.symbol))
        .map((it) => ({ symbol: it.symbol, intent: it, plan: intentToSignalPlan(it) }));

      if (candObjs.length > 0) {
        const openStubs = openPositions.map((p) => ({ symbol: p.symbol, status: 'OPEN' }));
        const { winners } = selectClusterWinners(candObjs, openStubs, HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS);
        for (const w of winners) {
          pendingOrders.push({ symbol: w.symbol, plan: w.plan, intent: w.intent, emittedAt: ts });
        }
      }
    }

    // D2. Queue Sleeve #2 NAS100 H1 signal (C4 or A2) when an H1 bar closes (with next H1 bar inside window)
    if (
      isNasH1Bar &&
      !pendingNasOrder &&
      !openPositions.some((p) => p.symbol === 'NAS100') &&
      h1Idx + 1 < nasH1Full.length &&
      nasH1Full[h1Idx + 1].timeUtcIso < endIso
    ) {
      const sig = evalNasSleeve2(nas100Sleeve2Mode, h1Idx);
      if (sig) pendingNasOrder = sig;
    }
  }

  // H. Force Mark-To-Market Purge at window end or kill-switch halt
  for (const pos of openPositions) {
    let purgeBar = null;
    if (pos.isSleeve2Nas100) {
      for (let j = nasH1Full.length - 1; j >= 0; j--) {
        if (nasH1Full[j].timeUtcIso <= lastProcessedTs) { purgeBar = nasH1Full[j]; break; }
      }
    } else {
      const s = seriesBySym.get(pos.symbol);
      if (s?.candles?.length) {
        const exactIdx = timeToIndexBySym.get(pos.symbol)?.get(lastProcessedTs);
        if (exactIdx !== undefined) purgeBar = s.candles[exactIdx];
        else {
          for (let j = s.candles.length - 1; j >= 0; j--) {
            if (s.candles[j].timeUtcIso <= lastProcessedTs) { purgeBar = s.candles[j]; break; }
          }
        }
      }
    }
    if (!purgeBar) continue;
    const mtmDelta = forcePurgePos(pos, purgeBar, frictionConfig);
    if (killSwitchTripped) pos.outcome = 'KILLSWITCH_FLATTEN';
    equityUsd += mtmDelta;
    closedTrades.push(toTradeRecord(pos));
  }

  closedTrades.sort((a, b) => (a.resolvedAt < b.resolvedAt ? -1 : (a.resolvedAt > b.resolvedAt ? 1 : 0)));

  return {
    trades: closedTrades,
    initialEquityUsd,
    finalEquityUsd: r2(equityUsd),
    netPnlUsd: r2(equityUsd - initialEquityUsd),
    maxMtmDrawdownPct: r2(maxMtmDrawdownPct),
    worstSingleDayMtmPct: r2(worstSingleDayMtmPct),
    killSwitchTripped,
    totalSignalsAttempted,
    signalRejectsByReason,
    signalRejectsByAsset,
    signalAttemptsByAsset,
    minLotRejectsByAsset,
    heatRejectsByAsset,
    dailyLossCapBlockedDays: dailyLossCapBlockedDays.size
  };
}

// ============================================================================
// 5. BIT-FOR-BIT PARITY SELF-CHECK AGAINST CANONICAL runStrategyBacktest
// ============================================================================
console.log('\n=== PARITY SELF-CHECK vs CANONICAL runStrategyBacktest (Fold 1, $10K / 0.10) ===');
async function verifyParity(label, strategyMod, symbols, cache) {
  const f = WFA_FOLDS[0];
  const canonical = await runStrategyBacktest({
    strategyModule: strategyMod,
    candlesBySymbol: subsetCandlesMap(symbols),
    realTickSpreadStats: spreadStats,
    options: {
      _preNormalized: true,
      startTimeIso: f.startIso,
      endTimeIso: f.endIso,
      evaluationStride: 1,
      initialEquityUsd: 10000,
      minLotOverride: 0.10,
      lotStepOverride: 0.10
    }
  });
  const unified = runUnifiedSlice({
    primarySymbols: symbols,
    intentsCache: cache,
    nas100Sleeve2Mode: 'NONE',
    startIso: f.startIso,
    endIso: f.endIso,
    initialEquityUsd: 10000,
    minLot: 0.10,
    lotStep: 0.10
  });
  const tradeDiff = Math.abs((canonical.totalTrades || 0) - unified.trades.length);
  const pnlDiff = Math.abs(Number(canonical.netPnlUsd || 0) - unified.netPnlUsd);
  console.log(`  [${label}] Canonical: ${canonical.totalTrades}tr $${canonical.netPnlUsd} | Unified: ${unified.trades.length}tr $${unified.netPnlUsd} | diff: ${tradeDiff}tr $${r2(pnlDiff)}`);
  if (tradeDiff !== 0 || pnlDiff > 0.05) {
    throw new Error(`PARITY_MISMATCH on ${label}: canonical=${canonical.totalTrades}tr/$${canonical.netPnlUsd} vs unified=${unified.trades.length}tr/$${unified.netPnlUsd}`);
  }
}

await verifyParity('Gen-0 All11', gen0Mod, ALL11_SYMBOLS, gen0IntentsCache);
await verifyParity('S1 Gen-5 Gold+9FX', gen5Mod, GOLD_FX9_SYMBOLS, gen5IntentsCache);
await verifyParity('S2 Gen-5 9FX-Only', gen5Mod, FX9_SYMBOLS, gen5IntentsCache);
console.log('  [OK] 100.00% Bit-for-Bit Parity VERIFIED across Gen-0, S1, and S2!\n');

// ============================================================================
// 6. ANALYTICS & FORENSICS AGGREGATOR
// ============================================================================
function quantile(sortedArr, q) {
  if (!sortedArr.length) return 0;
  const pos = (sortedArr.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sortedArr[base + 1] !== undefined) return sortedArr[base] + rest * (sortedArr[base + 1] - sortedArr[base]);
  return sortedArr[base];
}

function summarizeRun(slices, { initialEquityUsd = 10000, spanStartIso, spanEndIso }) {
  const allTrades = [];
  let totalSignalsAttempted = 0;
  const rejectsByReason = {};
  const rejectsByAsset = { GOLD: 0, NAS100: 0, FX: 0 };
  const attemptsByAsset = { GOLD: 0, NAS100: 0, FX: 0 };
  const minLotRejectsByAsset = { GOLD: 0, NAS100: 0, FX: 0 };
  const heatRejectsByAsset = { GOLD: 0, NAS100: 0, FX: 0 };
  let dailyLossCapBlockedDays = 0;
  let killSwitchHits = 0;
  let worstSliceMtmDdPct = 0;
  let worstSingleDayMtmPct = 0;
  const sliceBreakdown = [];

  for (let i = 0; i < slices.length; i++) {
    const sl = slices[i];
    allTrades.push(...sl.trades);
    totalSignalsAttempted += sl.totalSignalsAttempted;
    dailyLossCapBlockedDays += sl.dailyLossCapBlockedDays;
    if (sl.killSwitchTripped) killSwitchHits++;
    if (sl.maxMtmDrawdownPct > worstSliceMtmDdPct) worstSliceMtmDdPct = sl.maxMtmDrawdownPct;
    if (sl.worstSingleDayMtmPct < worstSingleDayMtmPct) worstSingleDayMtmPct = sl.worstSingleDayMtmPct;

    for (const [k, v] of Object.entries(sl.signalRejectsByReason)) rejectsByReason[k] = (rejectsByReason[k] || 0) + v;
    for (const b of ['GOLD', 'NAS100', 'FX']) {
      rejectsByAsset[b] += sl.signalRejectsByAsset[b] || 0;
      attemptsByAsset[b] += sl.signalAttemptsByAsset[b] || 0;
      minLotRejectsByAsset[b] += sl.minLotRejectsByAsset[b] || 0;
      heatRejectsByAsset[b] += sl.heatRejectsByAsset[b] || 0;
    }

    const slNetR = r2(sl.trades.reduce((s, t) => s + t.realizedR, 0));
    sliceBreakdown.push({
      slice: i + 1,
      trades: sl.trades.length,
      netR: slNetR,
      netPnlUsd: sl.netPnlUsd,
      mtmMaxDdPct: sl.maxMtmDrawdownPct,
      killSwitchTripped: sl.killSwitchTripped
    });
  }

  allTrades.sort((a, b) => (a.resolvedAt < b.resolvedAt ? -1 : (a.resolvedAt > b.resolvedAt ? 1 : 0)));
  const n = allTrades.length;

  let netR = 0, posR = 0, negR = 0;
  let netUsd = 0, posUsd = 0, negUsd = 0;
  let forcedMinLotCount = 0;
  let curLoseStreak = 0, maxLoseStreak = 0;

  let eq = initialEquityUsd, pk = initialEquityUsd, chainedClosedDdPct = 0;
  const monthlyMap = new Map();
  const realizedDayPnl = new Map();
  const realizedDayStartEq = new Map();

  const riskPcts = [];
  const byAsset = {
    GOLD: { trades: 0, netR: 0, netUsd: 0, forcedMinLot: 0, riskPcts: [] },
    NAS100: { trades: 0, netR: 0, netUsd: 0, forcedMinLot: 0, riskPcts: [] },
    FX: { trades: 0, netR: 0, netUsd: 0, forcedMinLot: 0, riskPcts: [] }
  };

  // Pre-seed all calendar months in span so quiet months contribute 0 instead of inflating Sharpe
  if (spanStartIso && spanEndIso) {
    let cur = new Date(`${spanStartIso.slice(0, 7)}-01T00:00:00.000Z`);
    const end = new Date(`${spanEndIso.slice(0, 7)}-01T00:00:00.000Z`);
    while (cur <= end) {
      monthlyMap.set(cur.toISOString().slice(0, 7), 0);
      cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1));
    }
  }

  for (const t of allTrades) {
    netR += t.realizedR;
    if (t.realizedR > 0) { posR += t.realizedR; curLoseStreak = 0; }
    else { negR += Math.abs(t.realizedR); if (t.realizedR < 0) { curLoseStreak++; if (curLoseStreak > maxLoseStreak) maxLoseStreak = curLoseStreak; } }

    netUsd += t.netPnlUsd;
    if (t.netPnlUsd > 0) posUsd += t.netPnlUsd;
    else negUsd += Math.abs(t.netPnlUsd);

    if (t.forcedMinLot) forcedMinLotCount++;
    riskPcts.push(t.initialRiskPct);

    const ab = byAsset[t.assetBucket];
    ab.trades++;
    ab.netR += t.realizedR;
    ab.netUsd += t.netPnlUsd;
    if (t.forcedMinLot) ab.forcedMinLot++;
    ab.riskPcts.push(t.initialRiskPct);

    const dk = t.resolvedAt.slice(0, 10);
    if (!realizedDayStartEq.has(dk)) realizedDayStartEq.set(dk, eq);
    eq += t.netPnlUsd;
    realizedDayPnl.set(dk, (realizedDayPnl.get(dk) || 0) + t.netPnlUsd);

    const ym = t.resolvedAt.slice(0, 7);
    monthlyMap.set(ym, (monthlyMap.get(ym) || 0) + t.netPnlUsd);

    if (eq > pk) pk = eq;
    const dd = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
    if (dd > chainedClosedDdPct) chainedClosedDdPct = dd;
  }

  let worstRealizedDayPct = 0;
  for (const [dk, pnl] of realizedDayPnl.entries()) {
    const pct = (pnl / Math.max(realizedDayStartEq.get(dk) || initialEquityUsd, 1)) * 100;
    if (pct < worstRealizedDayPct) worstRealizedDayPct = pct;
  }

  const moVals = Array.from(monthlyMap.keys()).sort().map((ym) => monthlyMap.get(ym) || 0);
  let monthlySharpe = 0;
  if (moVals.length >= 2) {
    const mean = moVals.reduce((a, b) => a + b, 0) / moVals.length;
    const sd = Math.sqrt(moVals.reduce((a, b) => a + (b - mean) ** 2, 0) / (moVals.length - 1));
    monthlySharpe = sd > 0 ? (mean / sd) * Math.sqrt(12) : 0;
  }

  riskPcts.sort((a, b) => a - b);
  const meanRiskPct = n ? riskPcts.reduce((a, b) => a + b, 0) / n : 0;
  const medianRiskPct = quantile(riskPcts, 0.50);
  const p95RiskPct = quantile(riskPcts, 0.95);
  const maxRiskPct = n ? riskPcts[n - 1] : 0;

  const totalRejectedSignals = Object.values(rejectsByReason).reduce((a, b) => a + b, 0);
  const rejectedPct = totalSignalsAttempted > 0 ? (totalRejectedSignals / totalSignalsAttempted) * 100 : 0;
  const forcedMinLotPct = n > 0 ? (forcedMinLotCount / n) * 100 : 0;

  const effectiveMaxDdPct = Math.max(chainedClosedDdPct, worstSliceMtmDdPct);
  const worstSingleDayPct = Math.min(worstRealizedDayPct, worstSingleDayMtmPct);

  const byAssetSummary = {};
  for (const b of ['GOLD', 'NAS100', 'FX']) {
    const x = byAsset[b];
    x.riskPcts.sort((a, c) => a - c);
    byAssetSummary[b] = {
      signalsAttempted: attemptsByAsset[b],
      executedTrades: x.trades,
      rejectedSignals: rejectsByAsset[b],
      rejectedPct: attemptsByAsset[b] > 0 ? r2((rejectsByAsset[b] / attemptsByAsset[b]) * 100) : 0,
      minLotCeilingRejects: minLotRejectsByAsset[b],
      heatCapRejects: heatRejectsByAsset[b],
      forcedMinLotPct: x.trades > 0 ? r2((x.forcedMinLot / x.trades) * 100) : 0,
      medianRiskPct: r2(quantile(x.riskPcts, 0.50)),
      p95RiskPct: r2(quantile(x.riskPcts, 0.95)),
      netR: r2(x.netR),
      netPnlUsd: r2(x.netUsd)
    };
  }

  const profitableSlices = sliceBreakdown.filter((s) => s.trades > 0 && s.netPnlUsd > 0 && !s.killSwitchTripped).length;

  return {
    signalsAttempted: totalSignalsAttempted,
    executedTrades: n,
    rejectedSignals: totalRejectedSignals,
    rejectedPct: r2(rejectedPct),
    rejectsByReason,
    dailyLossCapBlockedDays,
    forcedMinLotCount,
    forcedMinLotPct: r2(forcedMinLotPct),
    riskPerTradePct: {
      target: HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT,
      mean: r2(meanRiskPct),
      median: r2(medianRiskPct),
      p95: r2(p95RiskPct),
      max: r2(maxRiskPct)
    },
    netR: r2(netR),
    netPnlUsd: r2(netUsd),
    netReturnPct: r2((netUsd / initialEquityUsd) * 100),
    profitFactorR: negR > 0 ? r2(posR / negR) : (posR > 0 ? 99 : 0),
    profitFactorUsd: negUsd > 0 ? r2(posUsd / negUsd) : (posUsd > 0 ? 99 : 0),
    monthlySharpe: r2(monthlySharpe),
    closedTradeMaxDdPct: r2(chainedClosedDdPct),
    mtmMaxDdPct: r2(worstSliceMtmDdPct),
    effectiveMaxDdPct: r2(effectiveMaxDdPct),
    breaches450Rollback: effectiveMaxDdPct > HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT,
    marginBelow450Pct: r2(HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT - effectiveMaxDdPct),
    maxLosingStreak: maxLoseStreak,
    breaches6SlStreakRollback: maxLoseStreak >= HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_SL_STREAK,
    worstRealizedDayPct: r2(worstRealizedDayPct),
    worstMtmDayPct: r2(worstSingleDayMtmPct),
    worstSingleDayPct: r2(worstSingleDayPct),
    withinDailyCap350: worstSingleDayPct > -HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT,
    killSwitchHits,
    profitableFolds: slices.length > 1 ? `${profitableSlices}/${slices.length}` : undefined,
    sliceBreakdown: slices.length > 1 ? sliceBreakdown : undefined,
    byAsset: byAssetSummary
  };
}

// ============================================================================
// 7. EXECUTE ALL 5 SCENARIOS ON $10,000 / 0.10 NATIVE .GK LOT (OOS + CONT 2.4y, 1x & 2x)
// ============================================================================
const SCENARIOS = [
  {
    id: 'GEN0',
    label: 'Gen-0 Baseline (All 11 Pairs — Live Control)',
    primarySymbols: ALL11_SYMBOLS,
    intentsCache: gen0IntentsCache,
    nas100Sleeve2Mode: 'NONE'
  },
  {
    id: 'S1',
    label: 'S1 — Gen-5 fde8d623 (Gold + 9 FX) [Current Shadow]',
    primarySymbols: GOLD_FX9_SYMBOLS,
    intentsCache: gen5IntentsCache,
    nas100Sleeve2Mode: 'NONE'
  },
  {
    id: 'S2',
    label: 'S2 — Gen-5 fde8d623 (9 FX Only, Ex-Gold & Ex-NAS100)',
    primarySymbols: FX9_SYMBOLS,
    intentsCache: gen5IntentsCache,
    nas100Sleeve2Mode: 'NONE'
  },
  {
    id: 'S3',
    label: 'S3 — Gen-5 fde8d623 (Gold + 9 FX) + NAS100 C4 (H1 Hybrid)',
    primarySymbols: GOLD_FX9_SYMBOLS,
    intentsCache: gen5IntentsCache,
    nas100Sleeve2Mode: 'C4'
  },
  {
    id: 'S4',
    label: 'S4 — Gen-5 fde8d623 (9 FX Only) + NAS100 A2 (H1 Conservative)',
    primarySymbols: FX9_SYMBOLS,
    intentsCache: gen5IntentsCache,
    nas100Sleeve2Mode: 'A2'
  }
];

function evaluateScenarioOnProfile(sc, { initialEquityUsd, minLot, lotStep }) {
  const oos1Slices = WFA_FOLDS.map((f) => runUnifiedSlice({
    primarySymbols: sc.primarySymbols,
    intentsCache: sc.intentsCache,
    nas100Sleeve2Mode: sc.nas100Sleeve2Mode,
    startIso: f.startIso,
    endIso: f.endIso,
    initialEquityUsd,
    minLot,
    lotStep,
    spreadMultiplier: 1.0,
    slippageMultiplier: 1.0
  }));
  const oos2Slices = WFA_FOLDS.map((f) => runUnifiedSlice({
    primarySymbols: sc.primarySymbols,
    intentsCache: sc.intentsCache,
    nas100Sleeve2Mode: sc.nas100Sleeve2Mode,
    startIso: f.startIso,
    endIso: f.endIso,
    initialEquityUsd,
    minLot,
    lotStep,
    spreadMultiplier: 2.0,
    slippageMultiplier: 2.0
  }));

  const cont1Slice = runUnifiedSlice({
    primarySymbols: sc.primarySymbols,
    intentsCache: sc.intentsCache,
    nas100Sleeve2Mode: sc.nas100Sleeve2Mode,
    startIso: contStartIso,
    endIso: canonicalWfaEndIso,
    initialEquityUsd,
    minLot,
    lotStep,
    spreadMultiplier: 1.0,
    slippageMultiplier: 1.0
  });
  const cont2Slice = runUnifiedSlice({
    primarySymbols: sc.primarySymbols,
    intentsCache: sc.intentsCache,
    nas100Sleeve2Mode: sc.nas100Sleeve2Mode,
    startIso: contStartIso,
    endIso: canonicalWfaEndIso,
    initialEquityUsd,
    minLot,
    lotStep,
    spreadMultiplier: 2.0,
    slippageMultiplier: 2.0
  });

  const oos1 = summarizeRun(oos1Slices, {
    initialEquityUsd,
    spanStartIso: WFA_FOLDS[0].startIso,
    spanEndIso: WFA_FOLDS[3].endIso
  });
  const oos2 = summarizeRun(oos2Slices, {
    initialEquityUsd,
    spanStartIso: WFA_FOLDS[0].startIso,
    spanEndIso: WFA_FOLDS[3].endIso
  });
  const cont1 = summarizeRun([cont1Slice], {
    initialEquityUsd,
    spanStartIso: contStartIso,
    spanEndIso: canonicalWfaEndIso
  });
  const cont2 = summarizeRun([cont2Slice], {
    initialEquityUsd,
    spanStartIso: contStartIso,
    spanEndIso: canonicalWfaEndIso
  });

  return {
    id: sc.id,
    label: sc.label,
    oos4Fold_1x: oos1,
    oos4Fold_2x: {
      executedTrades: oos2.executedTrades,
      netR: oos2.netR,
      netPnlUsd: oos2.netPnlUsd,
      profitFactorR: oos2.profitFactorR,
      profitFactorUsd: oos2.profitFactorUsd,
      effectiveMaxDdPct: oos2.effectiveMaxDdPct,
      killSwitchHits: oos2.killSwitchHits
    },
    continuous24y_1x: cont1,
    continuous24y_2x: {
      executedTrades: cont2.executedTrades,
      netR: cont2.netR,
      netPnlUsd: cont2.netPnlUsd,
      profitFactorR: cont2.profitFactorR,
      profitFactorUsd: cont2.profitFactorUsd,
      effectiveMaxDdPct: cont2.effectiveMaxDdPct,
      killSwitchHits: cont2.killSwitchHits
    }
  };
}

console.log('=== STEP 1 & 2: $10,000 / 0.10 NATIVE .GK LOT SIMULATION (5 SCENARIOS) ===');
const native10kResults = {};
for (const sc of SCENARIOS) {
  const res = evaluateScenarioOnProfile(sc, { initialEquityUsd: 10000, minLot: 0.10, lotStep: 0.10 });
  native10kResults[sc.id] = res;
  const o = res.oos4Fold_1x;
  const o2 = res.oos4Fold_2x;
  const c = res.continuous24y_1x;
  const c2 = res.continuous24y_2x;
  console.log(`\n▶ ${sc.label}`);
  console.log(`  [4-Fold OOS]  Tr=${o.executedTrades}/${o.signalsAttempted} (Rej ${o.rejectedSignals}=${o.rejectedPct}%) | Forced0.10=${o.forcedMinLotPct}% | Risk Med/p95=${o.riskPerTradePct.median}%/${o.riskPerTradePct.p95}%`);
  console.log(`                Net=${o.netR}R / $${o.netPnlUsd} | PF(USD/R)=${o.profitFactorUsd}/${o.profitFactorR} | MoSh=${o.monthlySharpe} | MaxDD=${o.effectiveMaxDdPct}% (Closed ${o.closedTradeMaxDdPct}% / MTM ${o.mtmMaxDdPct}%) ${o.breaches450Rollback ? 'BREACH>4.5%' : 'OK<=4.5%'} | WorstDay=${o.worstSingleDayPct}% | KS=${o.killSwitchHits} | 2x=$${o2.netPnlUsd} (PF ${o2.profitFactorUsd}/${o2.profitFactorR})`);
  console.log(`                RejectReasons=${JSON.stringify(o.rejectsByReason)}`);
  console.log(`  [Cont 2.4y ]  Tr=${c.executedTrades}/${c.signalsAttempted} (Rej ${c.rejectedSignals}=${c.rejectedPct}%) | Forced0.10=${c.forcedMinLotPct}% | Risk Med/p95=${c.riskPerTradePct.median}%/${c.riskPerTradePct.p95}%`);
  console.log(`                Net=${c.netR}R / $${c.netPnlUsd} | PF(USD/R)=${c.profitFactorUsd}/${c.profitFactorR} | MoSh=${c.monthlySharpe} | MaxDD=${c.effectiveMaxDdPct}% (Closed ${c.closedTradeMaxDdPct}% / MTM ${c.mtmMaxDdPct}%) ${c.breaches450Rollback ? 'BREACH>4.5%' : 'OK<=4.5%'} | WorstDay=${c.worstSingleDayPct}% | KS=${c.killSwitchHits} | 2x=$${c2.netPnlUsd} (PF ${c2.profitFactorUsd}/${c2.profitFactorR})`);
  console.log(`                RejectReasons=${JSON.stringify(c.rejectsByReason)}`);
}

// ============================================================================
// 8. COUNTERFACTUAL CONTROLS ($10K / 0.01 MICRO & $25K / 0.10 NATIVE) FOR STEP 3
// ============================================================================
console.log('\n=== STEP 3 SUPPORTING COUNTERFACTUALS ($10K/0.01 MICRO vs $25K/0.10 NATIVE) ===');
const counterfactuals = {};
for (const profile of [
  { id: 'MICRO_10K_001', label: '$10,000 / 0.01 Micro-Lot', initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01 },
  { id: 'NATIVE_25K_010', label: '$25,000 / 0.10 Native Lot', initialEquityUsd: 25000, minLot: 0.10, lotStep: 0.10 }
]) {
  counterfactuals[profile.id] = {};
  for (const scId of ['S1', 'S2']) {
    const sc = SCENARIOS.find((x) => x.id === scId);
    const res = evaluateScenarioOnProfile(sc, profile);
    counterfactuals[profile.id][scId] = {
      oos4Fold: {
        executedTrades: res.oos4Fold_1x.executedTrades,
        rejectedPct: res.oos4Fold_1x.rejectedPct,
        forcedMinLotPct: res.oos4Fold_1x.forcedMinLotPct,
        riskMedianPct: res.oos4Fold_1x.riskPerTradePct.median,
        riskP95Pct: res.oos4Fold_1x.riskPerTradePct.p95,
        netR: res.oos4Fold_1x.netR,
        netPnlUsd: res.oos4Fold_1x.netPnlUsd,
        profitFactorUsd: res.oos4Fold_1x.profitFactorUsd,
        monthlySharpe: res.oos4Fold_1x.monthlySharpe,
        effectiveMaxDdPct: res.oos4Fold_1x.effectiveMaxDdPct,
        breaches450Rollback: res.oos4Fold_1x.breaches450Rollback,
        worstSingleDayPct: res.oos4Fold_1x.worstSingleDayPct,
        killSwitchHits: res.oos4Fold_1x.killSwitchHits,
        stress2xNetUsd: res.oos4Fold_2x.netPnlUsd,
        stress2xPfUsd: res.oos4Fold_2x.profitFactorUsd
      },
      continuous24y: {
        executedTrades: res.continuous24y_1x.executedTrades,
        rejectedPct: res.continuous24y_1x.rejectedPct,
        forcedMinLotPct: res.continuous24y_1x.forcedMinLotPct,
        riskMedianPct: res.continuous24y_1x.riskPerTradePct.median,
        riskP95Pct: res.continuous24y_1x.riskPerTradePct.p95,
        netR: res.continuous24y_1x.netR,
        netPnlUsd: res.continuous24y_1x.netPnlUsd,
        profitFactorUsd: res.continuous24y_1x.profitFactorUsd,
        monthlySharpe: res.continuous24y_1x.monthlySharpe,
        effectiveMaxDdPct: res.continuous24y_1x.effectiveMaxDdPct,
        breaches450Rollback: res.continuous24y_1x.breaches450Rollback,
        worstSingleDayPct: res.continuous24y_1x.worstSingleDayPct,
        killSwitchHits: res.continuous24y_1x.killSwitchHits,
        stress2xNetUsd: res.continuous24y_2x.netPnlUsd,
        stress2xPfUsd: res.continuous24y_2x.profitFactorUsd
      }
    };
    const o = counterfactuals[profile.id][scId].oos4Fold;
    const c = counterfactuals[profile.id][scId].continuous24y;
    console.log(`  [${profile.id} | ${scId}] OOS: Tr=${o.executedTrades} Rej=${o.rejectedPct}% Forced=${o.forcedMinLotPct}% Med/p95=${o.riskMedianPct}%/${o.riskP95Pct}% Net=$${o.netPnlUsd} PF=${o.profitFactorUsd} Sh=${o.monthlySharpe} DD=${o.effectiveMaxDdPct}% | Cont2.4y: Net=$${c.netPnlUsd} DD=${c.effectiveMaxDdPct}% KS=${c.killSwitchHits}`);
  }
}

// ============================================================================
// 9. SAVE BLINDED AUDIT JSON WITH STRICT assertNoHoldoutLeakage VERIFICATION
// ============================================================================
const payload = {
  schema: 'RESEARCH_10K_NATIVE010_FEASIBILITY_BLINDED_V1',
  runTimestampEpochMs: Date.now(),
  elapsedSeconds: r2((Date.now() - t0) / 1000),
  antiLeakageScope: {
    preSliceOnly: true,
    continuousStartUtc: contStartIso,
    wfaUsableEndUtc: canonicalWfaEndIso,
    wfaFolds: WFA_FOLDS,
    sealedTailExcluded: true,
    lockedFilesModified: 0,
    registryMutated: false
  },
  accountSpecs: {
    initialEquityUsd: 10000,
    minLot: 0.10,
    lotStep: 0.10,
    targetRiskPct: HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT,
    minLotHardCeilingPct: HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT,
    maxOpenHeatPct: HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT,
    dailyLossCapPct: HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT,
    phase5RollbackDdPct: HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT,
    hwmKillSwitchPct: HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT,
    clusterOpenCaps: HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS
  },
  native10k010Results: native10kResults,
  supportingCounterfactuals: counterfactuals
};

assertNoHoldoutLeakage(payload, { holdoutStartIso: canonicalCutoffIso });
fs.writeFileSync(OUTPUT_JSON_PATH, JSON.stringify(payload, null, 2), 'utf8');
console.log(`\n[OK] assertNoHoldoutLeakage PASSED (0 violations). Saved blinded audit -> ${OUTPUT_JSON_PATH}`);
