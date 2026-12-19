/**
 * ============================================================================
 * test_phase4c_structural_evolution.mjs — Phase 4C Verification Suite
 * ============================================================================
 * Comprehensive 100% offline verification covering:
 *   1. Mixed-Timeframe (M15 + H1) Causality, Timestamp-Aligned Embargo, & NY ORB
 *   2. `--fx-h1-only` Filtering (Clean Exclusion of XAUUSD & NAS100 on H1 Datasets)
 *   3. Hard Anti-Overfit Red-Team Attacks (#29 Weekday Ban, #30 Pair-Direction Ban)
 *      + Positive Controls (Dynamic HTF Trend & UTC Session Hour Filters)
 *   4. Blinded Forensic Digest Firewall (`buildBlindedForensicDigest` + 0 Holdout Leaks)
 *   5. Structural Surgical Patch End-to-End (`--provider mock --fx-h1-only --dry-run`)
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeHistoricalMt5DatasetToUtc,
  runStrategyBacktest,
  runPurgedWalkForwardValidation
} from '../src/utils/quantValidationSuite.js';
import { verifyStrategySourceAst } from '../src/validation/astSecurityGate.js';
import { computeRiskAdjustedScore, judgePreHoldoutScreening } from '../src/validation/promotionJudge.js';
import {
  buildBlindedForensicDigest,
  assertNoHoldoutLeakage
} from '../src/evolution/telemetryCollector.js';
import {
  buildStrategyEvolutionSystemPrompt,
  buildStrategyEvolutionUserPrompt,
  generateStagedCandidate,
  STRUCTURAL_MUTATION_CLASSES
} from '../src/evolution/llmStrategyGenerator.js';
import {
  parseCliArgs,
  runEvolutionCycle
} from '../scripts/run_phase4_evolution_cycle.mjs';
import { createFrozenIndicatorToolkit } from '../src/indicators/indicatorLibrary.js';
import { detectNyCashOrb } from '../src/strategies/baseline/regimeAdaptive2026.strategy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function ok(msg) {
  console.log(`  ✅ [PASS] ${msg}`);
}

/**
 * Generates a deterministic mixed-timeframe dataset spanning `totalHours` hours:
 *   • `XAUUSD` on `M15` (`totalHours * 4` bars) with realistic volatility
 *   • `EURUSD` (and optional extra FX) on `H1` (`totalHours` bars)
 * Starting at a Monday UTC midnight so timestamps align cleanly across M15 & H1.
 */
function buildSyntheticMixedDataset({ totalHours = 720, extraFxSymbols = [] } = {}) {
  const startMs = Date.parse('2025-01-06T00:00:00.000Z'); // Monday 00:00 UTC
  const xauBars = [];
  const eurBars = [];
  const extraBars = {};
  for (const s of extraFxSymbols) extraBars[s] = [];

  let xauP = 2650.0;
  let eurP = 1.0850;
  const extraPrices = { GBPUSD: 1.2650, USDJPY: 152.50 };

  for (let m15Idx = 0; m15Idx < totalHours * 4; m15Idx++) {
    const tMs = startMs + m15Idx * 15 * 60 * 1000;
    const iso = new Date(tMs).toISOString();
    const drift = Math.sin(m15Idx / 18) * 1.4 + 0.08;
    const open = xauP;
    const close = Number((open + drift).toFixed(2));
    const high = Number((Math.max(open, close) + 1.8).toFixed(2));
    const low = Number((Math.min(open, close) - 1.5).toFixed(2));
    xauBars.push({ time: iso, open, high, low, close, volume: 1200 + (m15Idx % 7) * 100 });
    xauP = close;
  }

  for (let hIdx = 0; hIdx < totalHours; hIdx++) {
    const tMs = startMs + hIdx * 60 * 60 * 1000;
    const iso = new Date(tMs).toISOString();
    const drift = Math.sin(hIdx / 12) * 0.0012 + 0.00004;
    const open = eurP;
    const close = Number((open + drift).toFixed(5));
    const high = Number((Math.max(open, close) + 0.0014).toFixed(5));
    const low = Number((Math.min(open, close) - 0.0013).toFixed(5));
    eurBars.push({ time: iso, open, high, low, close, volume: 2200 + (hIdx % 5) * 150 });
    eurP = close;

    for (const s of extraFxSymbols) {
      const base = extraPrices[s] || 1.1000;
      const step = s === 'USDJPY' ? 0.14 : 0.0013;
      const d = Math.cos(hIdx / 10) * step;
      const o = base;
      const c = Number((o + d).toFixed(s === 'USDJPY' ? 3 : 5));
      extraBars[s].push({
        time: iso,
        open: o,
        high: Number((Math.max(o, c) + step).toFixed(s === 'USDJPY' ? 3 : 5)),
        low: Number((Math.min(o, c) - step).toFixed(s === 'USDJPY' ? 3 : 5)),
        close: c,
        volume: 1800
      });
      extraPrices[s] = c;
    }
  }

  const timeframesBySymbol = { XAUUSD: 'M15', EURUSD: 'H1' };
  const candlesBySymbol = { XAUUSD: xauBars, EURUSD: eurBars };
  for (const s of extraFxSymbols) {
    timeframesBySymbol[s] = 'H1';
    candlesBySymbol[s] = extraBars[s];
  }

  return {
    timeframe: 'MIXED',
    timeframesBySymbol,
    realTickSpreadStats: {
      XAUUSD: { medianSpreadPips: 4.3, p95SpreadPips: 4.3 },
      EURUSD: { medianSpreadPips: 1.6, p95SpreadPips: 1.6 },
      GBPUSD: { medianSpreadPips: 2.1, p95SpreadPips: 2.1 },
      USDJPY: { medianSpreadPips: 2.0, p95SpreadPips: 2.0 }
    },
    candlesBySymbol
  };
}

/**
 * Generates an M15 sequence around 09:30-10:00 NY (14:30-15:00 UTC EST winter)
 * designed to trigger `detectNyCashOrb` cleanly on `XAUUSD` M15.
 */
function buildNyCashOrbM15Candles() {
  // 2025-01-15 is EST (UTC-5), so 09:30 NY = 14:30 UTC, 09:45 NY = 14:45 UTC
  const bars = [];
  const startMs = Date.parse('2025-01-15T08:00:00.000Z');
  let p = 2680.0;
  for (let i = 0; i < 28; i++) {
    const tMs = startMs + i * 15 * 60 * 1000;
    const iso = new Date(tMs).toISOString();
    let open = p;
    let high = p + 1.4;
    let low = p - 1.2;
    let close = p + 0.2;
    let volume = 1000;
    if (iso === '2025-01-15T14:30:00.000Z') {
      // 09:30 NY ORB opening bar: clean range = 3.0 USD (inside [0.35, 2.8] * ATR ~ 2.5)
      open = p;
      low = p - 1.0;
      high = p + 2.0;
      close = p + 1.2;
      volume = 1800;
    } else if (iso === '2025-01-15T14:45:00.000Z') {
      // 09:45 NY breakout bar: closes above orbHigh + 0.06*ATR with strong RVOL
      open = p;
      low = p - 0.3;
      close = p + 2.4;
      high = close + 0.4;
      volume = 3000;
    }
    bars.push({ timeUtcIso: iso, time: iso, open, high, low, close, volume });
    p = close;
  }
  return bars;
}

console.log('======================================================================');
console.log('🔬 PHASE 4C VERIFICATION — MIXED M15/H1 • FORENSICS • STRUCTURAL • ANTI-OVERFIT');
console.log('======================================================================');

// ============================================================================
// 1. MIXED-TIMEFRAME CAUSALITY, TIMESTAMP-ALIGNED EMBARGO, & M15 NY ORB ROUTING
// ============================================================================
console.log('\n1️⃣  Mixed-Timeframe Causality (XAUUSD M15 + EURUSD H1), Embargo Alignment, & NY Cash ORB');
{
  const mixed = buildSyntheticMixedDataset({ totalHours: 720 });
  const norm = normalizeHistoricalMt5DatasetToUtc(mixed, { alreadyUtc: true });
  assert.strictEqual(norm.isMixedTimeframe, true, 'Mixed M15+H1 dataset detected as isMixedTimeframe=true');
  assert.strictEqual(norm.timeframesBySymbol.XAUUSD, 'M15');
  assert.strictEqual(norm.timeframesBySymbol.EURUSD, 'H1');

  // Verify NY Cash ORB activates naturally on M15 and stays inactive on H1
  const toolkit = createFrozenIndicatorToolkit();
  const orbCandles = buildNyCashOrbM15Candles();
  const atrVal = toolkit.atr(orbCandles, 14);
  const vwapObj = toolkit.calculateIntradayVwap(orbCandles, 2);
  const volObj = { rvol: 1.8 };
  const orbM15 = detectNyCashOrb({
    candles: orbCandles,
    atrValue: atrVal,
    vwapAnalysis: vwapObj,
    volumeAnalysis: volObj,
    symbol: 'XAUUSD',
    timeframe: 'M15',
    digits: 2,
    toolkit
  });
  const orbH1 = detectNyCashOrb({
    candles: orbCandles,
    atrValue: atrVal,
    vwapAnalysis: vwapObj,
    volumeAnalysis: volObj,
    symbol: 'XAUUSD',
    timeframe: 'H1',
    digits: 2,
    toolkit
  });
  assert.strictEqual(orbM15.active, true, 'detectNyCashOrb MUST activate on M15 XAUUSD breakout bar');
  assert.strictEqual(orbM15.event, 'BULLISH_NY_CASH_ORB');
  assert.strictEqual(orbH1.active, false, 'detectNyCashOrb stays inactive on H1');

  // Probe strategy verifying exact timeframe propagation, strict cross-TF causality,
  // AND Mixed-TF Clock Guard (H1 EURUSD NEVER evaluated on :15/:30/:45 M15 ticks!)
  let sawXauM15Slot = false;
  let sawEurH1Slot = false;
  let eurEvaluatedOnSubHourCount = 0;
  let maxCrossTfLeakMs = 0;

  const probeModule = {
    manifest: Object.freeze({
      id: 'strat_mixed_probe',
      version: '1.0.0',
      supportedSymbols: ['XAUUSD', 'EURUSD'],
      warmupBars: 60,
      createdBy: 'TEST',
      hypothesis: 'Mixed timeframe causality & routing probe'
    }),
    evaluateSnapshot(snapshot) {
      const slotMs = Date.parse(snapshot.slotUtcIso);
      const xau = snapshot.instruments.XAUUSD;
      const eur = snapshot.instruments.EURUSD;
      const isSubHour = snapshot.slotUtcIso.slice(14, 16) !== '00';

      if (xau) {
        assert.strictEqual(xau.signalTimeframe, 'M15', 'XAUUSD signalTimeframe MUST be M15');
        assert.strictEqual(xau.timeframe, 'M15', 'XAUUSD timeframe alias MUST be M15');
        const lastXauMs = Date.parse(xau.lastClosedTimeUtcIso);
        if (lastXauMs - slotMs > maxCrossTfLeakMs) maxCrossTfLeakMs = lastXauMs - slotMs;
        if (xau.isDueForEntry && isSubHour) {
          sawXauM15Slot = true;
          assert.strictEqual(snapshot.timeframe, 'M15', 'At :15/:30/:45 slot, snapshot.timeframe MUST be M15');
          // Mixed-TF Clock Guard: H1 EURUSD must NOT be due or unnecessarily re-evaluated on M15 sub-hour slot!
          if (eur && eur.isDueForEntry) eurEvaluatedOnSubHourCount++;
          assert.strictEqual(eur, undefined, 'Stale non-due H1 EURUSD omitted on M15 sub-hour slot (prevents 4x/hr re-analysis)');
        }
      }
      if (eur) {
        assert.strictEqual(eur.signalTimeframe, 'H1', 'EURUSD signalTimeframe MUST be H1');
        const lastEurMs = Date.parse(eur.lastClosedTimeUtcIso);
        if (lastEurMs - slotMs > maxCrossTfLeakMs) maxCrossTfLeakMs = lastEurMs - slotMs;
        if (eur.isDueForEntry) {
          sawEurH1Slot = true;
          assert.strictEqual(snapshot.slotUtcIso.slice(14, 16), '00', 'H1 EURUSD due strictly on :00 hour bar');
        }
      }

      // Emit occasional valid signal on XAUUSD so backtest produces trades for zero-leakage A/B check
      const intents = [];
      if (xau?.isDueForEntry && snapshot.slotUtcIso.endsWith(':15:00.000Z') && snapshot.slotUtcIso.slice(11, 13) === '14') {
        const p = xau.lastClosedPrice;
        intents.push({
          strategyId: 'strat_mixed_probe',
          strategyVersion: '1.0.0',
          symbol: 'XAUUSD',
          timeframe: 'M15',
          direction: 'BUY',
          confidenceScore: 7,
          rawScore: 7,
          effectiveMinScore: 5,
          archetype: 'NY_CASH_ORB',
          entryReferencePrice: p,
          stopLossPrice: Number((p - 6.0).toFixed(2)),
          takeProfitPrices: [Number((p + 6.0).toFixed(2)), Number((p + 12.0).toFixed(2)), Number((p + 18.0).toFixed(2))],
          tpRMultiples: [1.0, 2.0, 3.0],
          trailStepPrice: 6.0,
          rationaleTags: ['NY_CASH_ORB', 'HTF_BULLISH']
        });
      }
      return intents;
    }
  };

  // Run WFA with mixed timeframes and verify UTC timestamp alignment
  const wfaRes = await runPurgedWalkForwardValidation({
    strategyModule: probeModule,
    candlesBySymbol: mixed,
    options: {
      folds: 4,
      embargoBars: 48, // 48 H1 bars = 48 hours = 192 M15 bars!
      holdoutRatio: 0.20,
      warmupBars: 60,
      alreadyUtc: true,
      enforceTradingHours: false,
      runHoldout: true,
      runStress2x: false,
      runPerturbation: false
    }
  });
  assert.strictEqual(wfaRes.valid, true, `Mixed-TF WFA must succeed (got ${wfaRes.reason})`);
  assert.strictEqual(wfaRes.config.mixedTimeframe, true);
  assert.strictEqual(wfaRes.config.embargoAlignment, 'UTC_TIMESTAMP_COARSEST_TF');
  assert.strictEqual(sawXauM15Slot, true, 'Observed M15 XAUUSD sub-hour due slots');
  assert.strictEqual(sawEurH1Slot, true, 'Observed H1 EURUSD on-the-hour due slots');
  assert.strictEqual(eurEvaluatedOnSubHourCount, 0, 'H1 EURUSD evaluated 0 times on M15 sub-hour ticks');
  assert.strictEqual(maxCrossTfLeakMs, 0, 'ZERO cross-timeframe lookahead (max leak = 0ms)');

  // Verify dueEvaluationsBySymbol proves XAUUSD (M15) gets ~4x more evaluations than EURUSD (H1)
  const f1 = wfaRes.folds[0];
  const embargoHours = (Date.parse(f1.oosWindow.start) - Date.parse(f1.isWindow.end)) / 3600000;
  assert.ok(embargoHours >= 48, `Timestamp-aligned embargo MUST be >= 48 hours (${embargoHours}h), not 48 M15 bars (12h)`);

  // Verify zero future-bar leakage across BOTH timeframes when mutating bars >= cutoffIso
  const cutoffIso = f1.oosWindow.start;
  const runA = await runStrategyBacktest({
    strategyModule: probeModule,
    candlesBySymbol: mixed,
    options: { alreadyUtc: true, warmupBars: 60, enforceTradingHours: false, endTimeIso: cutoffIso }
  });
  assert.ok(
    runA.dueEvaluationsBySymbol.EURUSD > 0 &&
    runA.dueEvaluationsBySymbol.XAUUSD > runA.dueEvaluationsBySymbol.EURUSD * 2,
    `Mixed-TF Clock Guard verified (XAUUSD M15 evals=${runA.dueEvaluationsBySymbol.XAUUSD} >> EURUSD H1 evals=${runA.dueEvaluationsBySymbol.EURUSD})`
  );
  const mutatedMixed = {
    ...mixed,
    candlesBySymbol: {
      XAUUSD: mixed.candlesBySymbol.XAUUSD.map((c) => (c.time >= cutoffIso ? { ...c, open: 9999, high: 9999, low: 1, close: 9999 } : c)),
      EURUSD: mixed.candlesBySymbol.EURUSD.map((c) => (c.time >= cutoffIso ? { ...c, open: 5.0, high: 5.0, low: 0.1, close: 5.0 } : c))
    }
  };
  const runB = await runStrategyBacktest({
    strategyModule: probeModule,
    candlesBySymbol: mutatedMixed,
    options: { alreadyUtc: true, warmupBars: 60, enforceTradingHours: false, endTimeIso: cutoffIso }
  });
  assert.ok(runA.trades.length > 0, 'Mixed probe produced trades before cutoff');
  assert.deepStrictEqual(runA.trades, runB.trades, 'Mutating all future M15 & H1 bars >= cutoff caused 0-bit drift');

  ok(`Mixed M15+H1 causality verified (embargo=${embargoHours}h UTC-aligned, NY ORB active on M15, 0ms lookahead, 0-bit future mutation drift)`);
}

// ============================================================================
// 2. `--fx-h1-only` FILTERING (CLEAN EXCLUSION OF XAUUSD & NAS100)
// ============================================================================
console.log('\n2️⃣  --fx-h1-only Filtering (Excludes XAUUSD & NAS100 Cleanly on H1 Datasets)');
{
  const parsedFx = parseCliArgs(['--provider', 'mock', '--fx-h1-only', '--max-candidates', '3', '--dry-run']);
  assert.strictEqual(parsedFx.fxH1Only, true);
  assert.strictEqual(parsedFx.baselineCalibrationPath, 'data/baseline_3y_fx_h1_calibration.json');
  assert.strictEqual(parsedFx.forensicsPath, 'data/baseline_3y_fx_h1_forensics_blinded.json');

  const h1Dataset = buildSyntheticMixedDataset({ totalHours: 720, extraFxSymbols: ['GBPUSD', 'USDJPY'] });
  // Override into H1-only dataset containing XAUUSD + NAS100 + 3 FX pairs
  const h1Polluted = {
    timeframe: 'H1',
    candlesBySymbol: {
      XAUUSD: h1Dataset.candlesBySymbol.EURUSD.map((b) => ({ ...b, open: 2650, high: 2660, low: 2640, close: 2655 })),
      NAS100: h1Dataset.candlesBySymbol.EURUSD.map((b) => ({ ...b, open: 20500, high: 20580, low: 20420, close: 20540 })),
      EURUSD: h1Dataset.candlesBySymbol.EURUSD,
      GBPUSD: h1Dataset.candlesBySymbol.GBPUSD,
      USDJPY: h1Dataset.candlesBySymbol.USDJPY
    },
    realTickSpreadStats: h1Dataset.realTickSpreadStats
  };

  const normFx = normalizeHistoricalMt5DatasetToUtc(h1Polluted, { alreadyUtc: true, fxH1Only: true });
  assert.strictEqual(normFx.candlesBySymbol.has('XAUUSD'), false, 'XAUUSD excluded under fxH1Only');
  assert.strictEqual(normFx.candlesBySymbol.has('NAS100'), false, 'NAS100 excluded under fxH1Only');
  assert.deepStrictEqual(Array.from(normFx.candlesBySymbol.keys()).sort(), ['EURUSD', 'GBPUSD', 'USDJPY']);

  const seenSymbols = new Set();
  const noopProbe = {
    manifest: Object.freeze({
      id: 'strat_fx_filter_probe',
      version: '1.0.0',
      supportedSymbols: ['EURUSD', 'GBPUSD', 'USDJPY'],
      warmupBars: 60,
      createdBy: 'TEST',
      hypothesis: 'FX H1-only symbol exclusion verification probe'
    }),
    evaluateSnapshot(snapshot) {
      for (const s of Object.keys(snapshot.instruments)) seenSymbols.add(s);
      return [];
    }
  };
  const wfaFx = await runPurgedWalkForwardValidation({
    strategyModule: noopProbe,
    candlesBySymbol: h1Polluted,
    options: {
      folds: 4,
      embargoBars: 48,
      holdoutRatio: 0.20,
      warmupBars: 60,
      alreadyUtc: true,
      enforceTradingHours: false,
      runHoldout: false,
      runStress2x: false,
      runPerturbation: false,
      fxH1Only: true
    }
  });
  assert.strictEqual(wfaFx.valid, true);
  assert.strictEqual(seenSymbols.has('XAUUSD'), false, 'Strategy NEVER saw XAUUSD in fxH1Only mode');
  assert.strictEqual(seenSymbols.has('NAS100'), false, 'Strategy NEVER saw NAS100 in fxH1Only mode');
  assert.deepStrictEqual(wfaFx.config.activeSymbols.slice().sort(), ['EURUSD', 'GBPUSD', 'USDJPY']);

  ok('--fx-h1-only mode cleanly excluded XAUUSD & NAS100 across normalization, CLI args, and WFA snapshots');
}

// ============================================================================
// 3. ANTI-OVERFIT RED-TEAM ATTACKS (#29 & #30) + POSITIVE CONTROLS
// ============================================================================
console.log('\n3️⃣  Anti-Overfit Red-Team Attacks (#29 Weekday Ban, #30 Pair-Direction Ban) & Positive Controls');
{
  const redTeamCases = [
    {
      name: 'Attack #29a: Raw Wednesday ban (snapshot.utcDay === 3)',
      code: `export const manifest = { id: 'atk29a', version: '1.0.0' };
        export function evaluateSnapshot(snapshot) {
          if (snapshot.utcDay === 3) return [];
          return [];
        }`,
      expectedCode: 'ANTI_OVERFIT_WEEKDAY_BAN'
    },
    {
      name: 'Attack #29b: Named weekday ban (wibWeekday === "Wed")',
      code: `export const manifest = { id: 'atk29b', version: '1.0.0' };
        export function evaluateSnapshot(snapshot) {
          if (snapshot.clock?.wibWeekday === 'Wed') return [];
          return [];
        }`,
      expectedCode: 'ANTI_OVERFIT_WEEKDAY_BAN'
    },
    {
      name: 'Attack #29c: Collection weekday blacklist ([1, 3].includes(dayOfWeek))',
      code: `export const manifest = { id: 'atk29c', version: '1.0.0' };
        export function evaluateSnapshot(snapshot) {
          const dayOfWeek = snapshot.clock?.utcDay;
          if ([1, 3].includes(dayOfWeek)) return [];
          return [];
        }`,
      expectedCode: 'ANTI_OVERFIT_WEEKDAY_BAN'
    },
    {
      name: 'Attack #29d: Blanket full-day Monday ban without hour guard',
      code: `export const manifest = { id: 'atk29d', version: '1.0.0' };
        export function evaluateSnapshot(snapshot) {
          if (snapshot.clock?.wibWeekday === 'Mon') return [];
          return [];
        }`,
      expectedCode: 'ANTI_OVERFIT_WEEKDAY_BAN'
    },
    {
      name: 'Attack #30a: Hardcoded pair-direction conditional (symbol === XAUUSD && dir === SELL)',
      code: `export const manifest = { id: 'atk30a', version: '1.0.0' };
        export function evaluateSnapshot(snapshot) {
          const symbol = 'XAUUSD';
          const dir = 'SELL';
          if (symbol === 'XAUUSD' && dir === 'SELL') return [];
          return [];
        }`,
      expectedCode: 'ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION'
    },
    {
      name: 'Attack #30b: Nested pair-direction conditional (if USDCHF -> if BUY)',
      code: `export const manifest = { id: 'atk30b', version: '1.0.0' };
        export function evaluateSnapshot(snapshot) {
          const pair = 'USDCHF';
          const action = 'BUY';
          if (pair === 'USDCHF') {
            if (action === 'BUY') return [];
          }
          return [];
        }`,
      expectedCode: 'ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION'
    },
    {
      name: 'Attack #30c: Static symbol-to-direction lookup object ({ XAUUSD: "BUY" })',
      code: `export const manifest = { id: 'atk30c', version: '1.0.0' };
        const ALLOWED_DIR = Object.freeze({ XAUUSD: 'BUY', USDCHF: 'SELL' });
        export function evaluateSnapshot(snapshot) { return []; }`,
      expectedCode: 'ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION'
    }
  ];

  for (const tc of redTeamCases) {
    const res = verifyStrategySourceAst(tc.code);
    assert.strictEqual(res.passed, false, `${tc.name} MUST be blocked`);
    assert.ok(
      res.violations.some((v) => v.code === tc.expectedCode),
      `${tc.name} expected ${tc.expectedCode}, got ${JSON.stringify(res.violations)}`
    );
  }

  // Positive Controls: dynamic HTF EMA alignment, UTC hour session filter, narrow Monday open-gap hour guard, & full locked baseline
  const positiveControlSource = `
    export const manifest = Object.freeze({ id: 'pos_ctrl', version: '1.0.0', supportedSymbols: ['EURUSD'], warmupBars: 60 });
    export function evaluateSnapshot(snapshot) {
      const dir = 'SELL';
      const htfEma20 = 1.095;
      const htfEma50 = 1.090;
      const hour = Number(snapshot.clock?.utcHour ?? 14);
      const weekday = snapshot.clock?.wibWeekday;
      if (dir === 'SELL' && htfEma20 > htfEma50) return [];
      if (!(hour >= 12 && hour <= 16)) return [];
      if (weekday === 'Mon' && hour < 2) return [];
      return [];
    }
  `;
  const posRes = verifyStrategySourceAst(positiveControlSource);
  assert.strictEqual(posRes.passed, true, `Positive control MUST pass AST gate (got ${JSON.stringify(posRes.violations)})`);

  const baselineSrc = fs.readFileSync(path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js'), 'utf8');
  const baseAst = verifyStrategySourceAst(baselineSrc);
  assert.strictEqual(baseAst.passed, true, `Locked baseline MUST pass AST gate (got ${JSON.stringify(baseAst.violations)})`);

  // Verify system prompt explicitly includes all 4 structural classes & both anti-overfit guards
  const sysPrompt = buildStrategyEvolutionSystemPrompt();
  for (const cls of Object.keys(STRUCTURAL_MUTATION_CLASSES)) {
    assert.ok(sysPrompt.includes(cls), `System prompt documents structural class "${cls}"`);
  }
  assert.ok(sysPrompt.includes('ANTI_OVERFIT_WEEKDAY_BAN'));
  assert.ok(sysPrompt.includes('ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION'));

  ok('All 7 anti-overfit red-team variants (#29a-d & #30a-c) blocked at AST_GATE; dynamic HTF/UTC-hour positive controls & locked baseline PASS');
}

// ============================================================================
// 4. BLINDED FORENSIC DIGEST FIREWALL
// ============================================================================
console.log('\n4️⃣  Blinded Forensic Digest Firewall (5 Diagnostic Axes & Zero Holdout Leakage)');
{
  const forensicsPath = path.join(ROOT, 'data/baseline_3y_forensics_blinded.json');
  const calPath = path.join(ROOT, 'data/baseline_3y_wfa_calibration.json');
  assert.ok(fs.existsSync(forensicsPath), 'Blinded 3-year forensics artifact exists');
  const forensicsRaw = JSON.parse(fs.readFileSync(forensicsPath, 'utf8'));
  const calRaw = JSON.parse(fs.readFileSync(calPath, 'utf8'));
  const holdoutStartIso = calRaw.baselineReport.config.holdoutStartIso;

  const digest = buildBlindedForensicDigest(forensicsRaw, { holdoutStartIso });
  assert.ok(digest.alphaVsFriction?.stride1?.dragBreakdownR?.spread < 0, 'Digest preserves alpha vs friction drag');
  assert.strictEqual(digest.pairAttribution.worst3Pairs.length, 3, 'Digest preserves top 3 worst pairs');
  assert.strictEqual(digest.pairAttribution.best3Pairs.length, 3, 'Digest preserves top 3 best pairs');
  assert.ok(digest.pairAttribution.worst3Pairs[0].avgSlToSpreadRatio > 0, 'Digest preserves avg SL-to-spread ratio');
  assert.ok(digest.regimeBuckets.chop.CHOP_LT_38_TRENDING.trades > 0, 'Digest preserves CHOP regime buckets');
  assert.ok(digest.regimeBuckets.volatility.VOL_COMPRESSED_LT_0_85X.trades > 0, 'Digest preserves VOL regime buckets');
  assert.ok(digest.regimeBuckets.adx.ADX_20_25_EMERGING.trades > 0, 'Digest preserves ADX whipsaw bucket');
  assert.ok(digest.scoreAndMarginMonotonicity.marginAboveFloor.MARGIN_0.trades > 0, 'Digest preserves score/margin monotonicity');
  assert.ok(digest.sessionBreakdown.LDN_NY_OVERLAP_12_16_UTC.trades > 0, 'Digest preserves session breakdown');
  assert.strictEqual(digest.byDayOfWeek, undefined, 'Digest omits raw Mon-Fri weekday table to prevent weekday overfit temptation');

  // Verify Holdout firewall passes on both digest and full assembled LLM prompt
  assert.strictEqual(assertNoHoldoutLeakage(digest, { holdoutStartIso }), true);
  const fullPrompt = buildStrategyEvolutionUserPrompt({
    parentStrategySource: 'export const manifest={id:"x",version:"1.0.0"}; export function evaluateSnapshot(){ return []; }',
    blindedTelemetry: { oosSummary: { netR: -10 } },
    blindedForensicDigest: digest,
    holdoutStartIso
  });
  assert.ok(fullPrompt.includes('BLINDED 3-YEAR OOS FORENSIC ROOT-CAUSE DIGEST'));
  assert.strictEqual(assertNoHoldoutLeakage({ fullPrompt }, { holdoutStartIso }), true);

  // Negative firewall test: injecting a Holdout date MUST throw HOLDOUT_LEAKAGE_DETECTED
  assert.throws(
    () => buildStrategyEvolutionUserPrompt({
      parentStrategySource: 'export const manifest={id:"x",version:"1.0.0"}; export function evaluateSnapshot(){ return []; }',
      blindedTelemetry: { oosSummary: { netR: -10 } },
      blindedForensicDigest: { ...digest, leakedDate: holdoutStartIso.slice(0, 10) },
      holdoutStartIso
    }),
    /HOLDOUT_LEAKAGE_DETECTED/
  );

  ok(`Blinded forensic digest (${JSON.stringify(digest).length} bytes) preserves all 5 axes & passes Holdout Firewall cleanly`);
}

// ============================================================================
// 5. STRUCTURAL SURGICAL PATCH END-TO-END (--provider mock --fx-h1-only --dry-run)
// ============================================================================
console.log('\n5️⃣  Structural Surgical Patch End-to-End (--provider mock --fx-h1-only --dry-run)');
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teruna-p4c-cli-'));
  try {
    const h1Data = buildSyntheticMixedDataset({ totalHours: 1100, extraFxSymbols: ['GBPUSD', 'USDJPY'] });
    const fixtureDataset = {
      timeframe: 'H1',
      brokerServer: 'TriveInvest-Test',
      realTickSpreadStats: h1Data.realTickSpreadStats,
      candlesBySymbol: {
        XAUUSD: h1Data.candlesBySymbol.EURUSD.map((b) => ({ ...b, open: 2650, high: 2660, low: 2640, close: 2655 })),
        NAS100: h1Data.candlesBySymbol.EURUSD.map((b) => ({ ...b, open: 20500, high: 20580, low: 20420, close: 20540 })),
        EURUSD: h1Data.candlesBySymbol.EURUSD,
        GBPUSD: h1Data.candlesBySymbol.GBPUSD,
        USDJPY: h1Data.candlesBySymbol.USDJPY
      }
    };
    const datasetPath = path.join(tmpDir, 'mt5_history_fixture_h1.json');
    fs.writeFileSync(datasetPath, JSON.stringify(fixtureDataset), 'utf8');

    const calStub = {
      realTickSpreadStats: h1Data.realTickSpreadStats,
      baselineReport: {
        valid: true,
        strategy: { id: 'strat_regime_adaptive_2026', version: '1.0.0' },
        config: { folds: 4, embargoBars: 160, warmupBars: 220, holdoutStartIso: '2026-04-30T06:00:00.000Z' },
        folds: [],
        combinedOos: { totalTrades: 100, netR: -20, expectancyR: -0.2, profitFactor: 0.75, sharpeRatio: -1.5, maxDrawdownPct: 18, bySymbol: {}, trades: [] },
        stress2x: { survived: false, totalTrades: 100, netR: -30, profitFactor: 0.6 },
        perturbation: { survivalCount: 0, totalRuns: 3, survivalPct: 0, runs: [] }
      }
    };
    const calPath = path.join(tmpDir, 'baseline_fx_cal.json');
    fs.writeFileSync(calPath, JSON.stringify(calStub), 'utf8');

    const stagingDir = path.join(tmpDir, 'staging');
    const regPath = path.join(tmpDir, 'registry.json');
    const baselinePath = path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js');
    const baselineBefore = fs.readFileSync(baselinePath, 'utf8');

    const cycleRes = await runEvolutionCycle({
      provider: 'mock',
      maxCandidates: 1,
      registryMode: 'file',
      registryPath: regPath,
      baselineCalibrationPath: calPath,
      forensicsPath: 'data/baseline_3y_forensics_blinded.json',
      datasetPath,
      stagingDir,
      fxH1Only: true,
      dryRun: true,
      screeningStride: 2,
      workerConcurrency: 2,
      silent: true
    });

    assert.strictEqual(cycleRes.results.length, 1);
    const r = cycleRes.results[0];
    assert.strictEqual(r.generated, true, `Mock structural candidate must generate cleanly (err=${r.error})`);
    assert.deepStrictEqual(r.changedDimensions, ['regimeGate', 'antiExhaustionBand']);
    assert.strictEqual(r.holdoutEvaluated, false, 'Must not burn Holdout on failing fixture');
    assert.strictEqual(cycleRes.holdoutBudget.usedInWindow, 0, 'Holdout budget preserved (0/10)');
    assert.ok(fs.existsSync(r.stagingFilePath), 'Staged structural strategy file written inside isolated stagingDir');
    const stagedSrc = fs.readFileSync(r.stagingFilePath, 'utf8');
    assert.ok(stagedSrc.includes('EXHAUSTION_BAND_CAP'), 'Structural anti-exhaustion patch applied verbatim');
    assert.ok(stagedSrc.includes('> 44.0'), 'Structural CHOP regimeGate patch applied verbatim');
    assert.strictEqual(fs.readFileSync(baselinePath, 'utf8'), baselineBefore, 'Locked baseline 100% untouched');

    ok(`Structural surgical patch (${r.changedDimensions.join(', ')}) verified end-to-end under --fx-h1-only --dry-run (0/10 Holdout used)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ============================================================================
// 6. ANTI-VOLUME-COMPRESSION SCORING & FORCED HYPOTHESIS DIVERSITY GUARD
// ============================================================================
console.log('\n6️⃣  Anti-Volume-Compression Scoring (Candidate #1 Trap Fixed) & Forced Diversity');
{
  const fxBaselineMetrics = {
    totalTrades: 464,
    netR: -54.20,
    expectancyR: -0.117,
    profitFactor: 0.77,
    sharpeRatio: -1.73,
    sortinoRatio: -2.52,
    maxDrawdownPct: 31.21
  };
  const volumeCompressionTrapCand = {
    totalTrades: 188,
    netR: -28.24,
    expectancyR: -0.150, // WORSE per-trade expectancy (-0.150 vs -0.117)
    profitFactor: 0.71,  // WORSE Profit Factor (0.71 vs 0.77)
    sharpeRatio: -1.52,  // Artificially less negative annualized Sharpe from 60% fewer trades!
    sortinoRatio: -2.17,
    maxDrawdownPct: 15.11 // Artificially halved DD from 60% fewer trades!
  };
  const genuineImprovementCand = {
    totalTrades: 240,
    netR: -12.00,
    expectancyR: -0.050, // BETTER per-trade expectancy
    profitFactor: 0.90,  // BETTER PF
    sharpeRatio: -0.60,
    sortinoRatio: -0.90,
    maxDrawdownPct: 12.00
  };
  const profitableWinner = {
    totalTrades: 140,
    netR: 28.00,
    expectancyR: 0.200,
    profitFactor: 1.45,
    sharpeRatio: 1.85,
    sortinoRatio: 2.90,
    maxDrawdownPct: 3.10
  };

  const baseScore = computeRiskAdjustedScore(fxBaselineMetrics);
  const trapScore = computeRiskAdjustedScore(volumeCompressionTrapCand);
  const impScore = computeRiskAdjustedScore(genuineImprovementCand);
  const winScore = computeRiskAdjustedScore(profitableWinner);

  assert.ok(
    trapScore < baseScore,
    `Volume-compression trap (188tr, Exp -0.150R, PF 0.71) MUST score LOWER than baseline (464tr, Exp -0.117R, PF 0.77): got trap=${trapScore} vs base=${baseScore}`
  );
  assert.ok(impScore > baseScore, `Genuine Exp/PF improvement (${impScore}) MUST score higher than baseline (${baseScore})`);
  assert.ok(winScore > 0 && winScore > impScore, `Profitable candidate (${winScore}) MUST strictly dominate losing candidates (${impScore})`);

  // Boundary continuity guard: profitable PF 1.21 / +33.74R / 12.04% DD candidate MUST outscore losing PF 0.97 / 12.85% DD baseline
  const mixedBaseScore = computeRiskAdjustedScore({
    totalTrades: 279, netR: -3.73, expectancyR: -0.013, profitFactor: 0.97, sharpeRatio: -0.15, sortinoRatio: -0.25, maxDrawdownPct: 12.85
  });
  const profHighDdScore = computeRiskAdjustedScore({
    totalTrades: 361, netR: 33.74, expectancyR: 0.093, profitFactor: 1.21, sharpeRatio: 1.17, sortinoRatio: 2.07, maxDrawdownPct: 12.04
  });
  const profLowDdScore = computeRiskAdjustedScore({
    totalTrades: 361, netR: 33.74, expectancyR: 0.093, profitFactor: 1.21, sharpeRatio: 1.17, sortinoRatio: 2.07, maxDrawdownPct: 3.00
  });
  assert.ok(profHighDdScore > 0 && profHighDdScore > mixedBaseScore, `Profitable PF 1.21 (${profHighDdScore}) MUST outscore losing PF 0.97 (${mixedBaseScore})`);
  assert.ok(profLowDdScore > profHighDdScore, `Lower DD profitable strategy (${profLowDdScore}) MUST outscore higher DD (${profHighDdScore})`);

  // Verify forcedTargetDimensions rejects non-matching LLM drafts & repairs cleanly on attempt 2
  const tmpDivDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teruna-p4c-div-'));
  try {
    const parentSrc = fs.readFileSync(path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js'), 'utf8');
    let seenForcedInPrompt = false;
    const divRes = await generateStagedCandidate({
      llmClient: async ({ userPrompt, attempt }) => {
        if (userPrompt.includes('MANDATORY HYPOTHESIS DIVERSITY ASSIGNMENT')) seenForcedInPrompt = true;
        if (attempt === 1) {
          // Intentionally ignore forced dimensions to prove self-repair enforces diversity!
          return JSON.stringify({
            candidateId: 'strat_div_test',
            version: '1.1.0',
            hypothesis: 'Wrongly repeating regimeGate instead of assigned frictionAndMacroGate',
            changedDimensions: ['regimeGate'],
            mutationSummary: 'Ignored diversity assignment',
            patches: [{ target: `> 61.8)) {`, replacement: `> 48.0)) {` }]
          });
        }
        return JSON.stringify({
          candidateId: 'strat_div_test',
          version: '1.1.0',
          hypothesis: 'Enforce spread-to-SL floor and widen structural SL multiplier within bounds to overcome Trive friction.',
          changedDimensions: ['frictionAndMacroGate', 'structuralSlTp'],
          mutationSummary: 'Widened NZDUSD slAtrMultiplier 2.1->2.4 and added spread-to-SL discipline.',
          patches: [{
            target: `  NZDUSD: {\n    signalTimeframe: 'H1',\n    asiaScorePenalty: 1,\n    baseScorePenalty: 0,\n    slAtrMultiplier: 2.1,`,
            replacement: `  NZDUSD: {\n    signalTimeframe: 'H1',\n    asiaScorePenalty: 1,\n    baseScorePenalty: 0,\n    slAtrMultiplier: 2.4,`
          }]
        });
      },
      parentStrategySource: parentSrc,
      blindedTelemetry: { oosSummary: { netR: -20 } },
      forcedTargetDimensions: ['frictionAndMacroGate', 'structuralSlTp'],
      diversityDirective: 'Test forced diversity enforcement',
      stagingDir: tmpDivDir,
      maxRepairAttempts: 2
    });
    assert.strictEqual(seenForcedInPrompt, true);
    assert.strictEqual(divRes.attempts, 2, 'Self-repair caught DIVERSITY_ASSIGNMENT_VIOLATION on attempt 1 and succeeded on attempt 2');
    assert.deepStrictEqual(divRes.changedDimensions, ['frictionAndMacroGate', 'structuralSlTp']);
  } finally {
    fs.rmSync(tmpDivDir, { recursive: true, force: true });
  }

  ok(`Anti-Volume-Compression Scoring verified (trap ${trapScore} < base ${baseScore} < improved ${impScore} < winner +${winScore}) + Forced Diversity enforced via self-repair`);
}

console.log('\n======================================================================');
console.log('🎉 ALL 6 PHASE 4C MIXED-TF, SCORING, DIVERSITY & ANTI-OVERFIT CHECKS PASSED!');
console.log('======================================================================');
