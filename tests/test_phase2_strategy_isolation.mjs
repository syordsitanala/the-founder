/**
 * ============================================================================
 * test_phase2_strategy_isolation.mjs
 * Comprehensive Phase 2 Verification Suite
 * ============================================================================
 * Verifies all 4 strict Phase 2 invariants locally without touching live MT5:
 *   1. Zero-Import, Zero-I/O, Zero-Env Purity & Contract Enforcement
 *   2. Dynamic MT5 Broker TZ Calibration (GMT+2 Winter & GMT+3 Summer -> UTC)
 *      + Strict Forming-Bar & Future-Bar Causality Firewall
 *   3. Golden-Fixture Bit-for-Bit Parity (Legacy Pipeline vs Decoupled
 *      `regimeAdaptive2026.strategy.js` via `tradingEngineService`)
 *   4. Stateless Parity (Zero Mid-Evaluation Firestore `getAdaptiveThresholdForHour`),
 *      Closed-Recipe Presentation Separation, & Locked Phase 1 Tier B Integrity
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import instrumentSpecs, { PHYSICAL_INSTRUMENT_SPECS } from '../src/config/instrumentSpecs.js';
import { createFrozenIndicatorToolkit } from '../src/indicators/indicatorLibrary.js';
import {
  calibrateBrokerUtcOffsetSeconds,
  normalizeCandlesToUtcClosedBars,
  buildPortfolioMarketSnapshot,
  assertSnapshotPurity
} from '../src/core/marketSnapshotBuilder.js';
import {
  validateStrategyModule,
  validateSignalIntent,
  executeStrategyModule
} from '../src/strategies/contract/strategyContract.js';
import baselineStrategy from '../src/strategies/baseline/regimeAdaptive2026.strategy.js';
import { evaluatePortfolioTick, intentToSignalPlan } from '../src/core/tradingEngineService.js';
import { HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';
import * as ti from '../src/utils/technicalIndicators.js';
import * as goldSignalService from '../src/services/goldSignalService.js';
import * as presentation from '../src/services/signalPresentationService.js';
import goldAnalysisService from '../src/services/goldAnalysisService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const toolkit = createFrozenIndicatorToolkit();

let passed = 0;
function ok(label) {
  console.log(`  ✅ [PASS] ${label}`);
  passed++;
}

console.log('======================================================================');
console.log('🧪 PHASE 2 VERIFICATION — PURE TOOLKIT • UTC SNAPSHOT • ISOLATED ALPHA');
console.log('======================================================================\n');

// ============================================================================
// HELPER FIXTURE GENERATORS (NORMALIZED TRUE UTC)
// ============================================================================

function buildTrendingCandles({ startPrice, step, count, startUtcMs, tfMinutes = 15, pullLast = false, volumeBase = 1500 }) {
  const out = [];
  let p = startPrice;
  for (let i = 0; i < count; i++) {
    const t = new Date(startUtcMs + i * tfMinutes * 60 * 1000).toISOString();
    const wave = (i % 7 === 0 ? -step * 0.45 : step * (1 + (i % 3) * 0.15));
    const open = p;
    const close = open + wave;
    const wick = Math.abs(step) * 0.7;
    const isLast = i === count - 1;
    out.push({
      time: t,
      open,
      high: Math.max(open, close) + (isLast && pullLast ? wick * 0.3 : wick),
      low: Math.min(open, close) - wick,
      close,
      volume: isLast ? volumeBase * 2.1 : volumeBase + (i % 5) * 80
    });
    p = close;
  }
  return out;
}

/** NAS100 Wall Street Cash Open ORB fixture in true UTC (EST winter: 09:30 ET = 14:30 UTC). */
function buildNas100NyOrbUtcFixture() {
  const nasCandles = [];
  for (let i = 0; i < 32; i++) {
    const startMs = Date.UTC(2026, 10, 30, 6, 30) + i * 15 * 60 * 1000; // 06:30..14:15 UTC
    const p = 26800 + (i % 2 === 0 ? 18 : -18);
    nasCandles.push({
      time: new Date(startMs).toISOString(),
      open: p - 8,
      high: 26830,
      low: 26770,
      close: p + 8,
      volume: 1100
    });
  }
  // 09:30 ET (14:30 UTC) Opening Range Box
  nasCandles.push({
    time: '2026-11-30T14:30:00.000Z',
    open: 26800,
    high: 26860,
    low: 26780,
    close: 26845,
    volume: 2400
  });
  // 09:45 ET (14:45 UTC) Breakout bar
  nasCandles.push({
    time: '2026-11-30T14:45:00.000Z',
    open: 26848,
    high: 26905,
    low: 26840,
    close: 26895,
    volume: 3200
  });
  return nasCandles;
}

/** GBPUSD London Judaskiss fixture in true UTC (14:00-14:15 WIB = 07:00-07:15 UTC). */
function buildGbpUsdLondonJudaskissUtcFixture() {
  const candles = [];
  // Prior day (2026-11-25) for ~80 pip ADR
  for (let i = 0; i < 32; i++) {
    const base = 1.30100 + Math.sin(i / 4) * 0.00350;
    candles.push({
      time: new Date(Date.UTC(2026, 10, 25, 8, i * 15)).toISOString(),
      open: base,
      high: base + 0.00100,
      low: base - 0.00100,
      close: base + 0.00020,
      volume: 1000
    });
  }
  // Today Asia Box (00:00-06:30 UTC = 07:00-13:30 WIB)
  for (let i = 0; i <= 26; i++) {
    const up = i % 2 === 0;
    candles.push({
      time: new Date(Date.UTC(2026, 10, 26, 0, i * 15)).toISOString(),
      open: up ? 1.30060 : 1.30180,
      high: 1.30240,
      low: 1.30000,
      close: up ? 1.30180 : 1.30060,
      volume: 950
    });
  }
  // 14:00 WIB (07:00 UTC) Asian Low sweep
  candles.push({
    time: '2026-11-26T07:00:00.000Z',
    open: 1.30050,
    high: 1.30070,
    low: 1.29920,
    close: 1.29960,
    volume: 1800
  });
  // 14:15 WIB (07:15 UTC) Bullish Reclaim inside Asian Box
  candles.push({
    time: '2026-11-26T07:15:00.000Z',
    open: 1.29960,
    high: 1.30130,
    low: 1.29940,
    close: 1.30110,
    volume: 2600
  });
  return candles;
}

function shiftCandlesByHours(candles, hours) {
  const deltaMs = hours * 3600 * 1000;
  return candles.map((c) => ({
    ...c,
    time: new Date(Date.parse(c.time) + deltaMs).toISOString()
  }));
}

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// ============================================================================
// 1. ZERO-IMPORT, ZERO-I/O, ZERO-ENV PURITY & CONTRACT ENFORCEMENT
// ============================================================================
console.log('1️⃣  Zero-Import & Purity Check + StrategyContract v1 Enforcement');
{
  // 1a. Verify physical specs purity & Phase 1 NAS100=20 contract multiplier
  const instrSrc = stripJsComments(fs.readFileSync(path.join(ROOT, 'src/config/instrumentSpecs.js'), 'utf8'));
  assert.ok(!/\bprocess\.env\b/.test(instrSrc), 'instrumentSpecs.js has zero process.env reads');
  assert.strictEqual(Object.isFrozen(PHYSICAL_INSTRUMENT_SPECS), true);
  assert.strictEqual(PHYSICAL_INSTRUMENT_SPECS.NAS100.contractSize, 20, 'NAS100 contractSize remains locked at 20');
  assert.strictEqual(PHYSICAL_INSTRUMENT_SPECS.XAUUSD.volumeMin, 0.10, 'Trive 0.10 mini-lot volumeMin locked');
  assert.strictEqual(PHYSICAL_INSTRUMENT_SPECS.XAUUSD.volumeStep, 0.10, 'Trive 0.10 mini-lot volumeStep locked');
  assert.strictEqual(PHYSICAL_INSTRUMENT_SPECS.XAUUSD.slAtrMultiplier, undefined, 'Strategy defaults excluded from instrumentSpecs.js');
  assert.strictEqual(instrumentSpecs.getInstrumentSpec('NQ20R.GK').contractSize, 20);

  // 1b. Verify indicatorLibrary.js purity
  const indSrc = stripJsComments(fs.readFileSync(path.join(ROOT, 'src/indicators/indicatorLibrary.js'), 'utf8'));
  assert.ok(!/\bprocess\.env\b/.test(indSrc), 'indicatorLibrary.js has zero process.env');
  assert.ok(!/\b(axios|fetch|firebase|firestore|fs|http|https|child_process)\b/.test(indSrc), 'indicatorLibrary.js has zero I/O');
  assert.ok(!/\bDate\.now\s*\(|\bMath\.random\s*\(/.test(indSrc), 'indicatorLibrary.js has zero Date.now()/Math.random()');
  assert.strictEqual(Object.isFrozen(toolkit), true, 'Frozen indicator toolkit is immutable');

  // 1c. Verify regimeAdaptive2026.strategy.js has ZERO import/require/env/IO/clock/random
  const stratPath = path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js');
  const stratCode = stripJsComments(fs.readFileSync(stratPath, 'utf8'));
  const forbiddenPatterns = [
    { name: 'ES import statement', re: /\bimport\s+[\s\S]*?\bfrom\b|\bimport\s*\(/ },
    { name: 'CommonJS require()', re: /\brequire\s*\(/ },
    { name: 'process.env / process', re: /\bprocess\./ },
    { name: 'network/fs/db/child_process', re: /\b(axios|fetch|firebase|firestore|child_process|worker_threads|fs\.|http\.|https\.)\b/ },
    { name: 'Date / Date.now / Math.random', re: /\bnew\s+Date\b|\bDate\.now\s*\(|\bMath\.random\s*\(/ },
    { name: 'eval / Function constructor', re: /\beval\s*\(|\bnew\s+Function\b/ }
  ];
  for (const rule of forbiddenPatterns) {
    assert.strictEqual(rule.re.test(stratCode), false, `regimeAdaptive2026.strategy.js MUST NOT contain ${rule.name}`);
  }
  assert.strictEqual(validateStrategyModule(baselineStrategy), true);
  assert.strictEqual(baselineStrategy.manifest.version, '1.0.0');
  assert.strictEqual(Object.isFrozen(baselineStrategy.manifest), true);
  ok('Zero-import, zero-require, zero-process.env, zero-I/O, zero-Date.now verified on baseline strategy & toolkit');

  // 1d. StrategyContract rejects async strategies, forbidden risk fields, & inverted SL/TP
  assert.throws(
    () => validateStrategyModule({ manifest: baselineStrategy.manifest, evaluateSnapshot: async () => [] }),
    /synchronous plain function/
  );
  assert.throws(
    () => validateSignalIntent({
      symbol: 'XAUUSD',
      direction: 'BUY',
      confidenceScore: 7,
      archetype: 'TEST',
      entryReferencePrice: 3800,
      stopLossPrice: 3790,
      takeProfitPrices: [3808, 3818, 3830],
      volume: 0.50 // FORBIDDEN!
    }),
    /SIGNAL_INTENT_FORBIDDEN_FIELD/
  );
  assert.throws(
    () => validateSignalIntent({
      symbol: 'XAUUSD',
      direction: 'BUY',
      confidenceScore: 7,
      archetype: 'TEST',
      entryReferencePrice: 3800,
      stopLossPrice: 3810, // Wrong side for BUY!
      takeProfitPrices: [3808, 3818, 3830]
    }),
    /stopLossPrice/
  );
  assert.throws(
    () => assertSnapshotPurity({ clock: {}, instruments: { XAUUSD: { equity: 10000 } } }),
    /SNAPSHOT_PURITY_VIOLATION/
  );

  // 1e. Repeatability check on identical frozen snapshot
  const nasOrb = buildNas100NyOrbUtcFixture();
  const snap = buildPortfolioMarketSnapshot({
    slotUtcIso: '2026-11-30T14:45:00.000Z',
    candlesBySymbol: { NAS100: { timeframe: 'M15', source: 'MT5_LIVE', candles: nasOrb } },
    dueSymbols: ['NAS100'],
    alreadyUtc: true,
    stripFormingBar: false
  });
  assert.strictEqual(Object.isFrozen(snap), true);
  assert.strictEqual(Object.isFrozen(snap.instruments.NAS100), true);
  assert.strictEqual(Object.isFrozen(snap.instruments.NAS100.closedCandles), true);
  assert.strictEqual(Object.isFrozen(snap.instruments.NAS100.closedCandles[0]), true);

  const run1 = executeStrategyModule(baselineStrategy, snap, toolkit);
  const run2 = executeStrategyModule(baselineStrategy, snap, toolkit);
  assert.strictEqual(run1.length, 1);
  assert.deepStrictEqual(run1, run2, 'Repeated execution on identical frozen snapshot must be bit-for-bit identical');
  ok('StrategyContract v1 rejects async/risk-override/bad-SL and confirms deep-freeze repeatability');
}

// ============================================================================
// 2. UTC NORMALIZATION (GMT+2 WINTER / GMT+3 SUMMER) & FORMING-BAR CAUSALITY
// ============================================================================
console.log('\n2️⃣  Dynamic UTC Calibration (GMT+2/+3) & Forming-Bar Causality Firewall');
{
  // 2a. Winter GMT+2 (+7200s): NAS100 NY Cash ORB shifted by +2h MT5 broker clock
  const trueNasUtc = buildNas100NyOrbUtcFixture(); // 14:30 UTC (09:30 ET) & 14:45 UTC (09:45 ET)
  const brokerGmt2Nas = shiftCandlesByHours(trueNasUtc, 2); // Fake-UTC 16:30Z & 16:45Z (11:30-11:45 ET -> outside ORB window!)

  // Proof of pre-fix bug: un-normalized GMT+2 candles miss NY Cash ORB window completely!
  const unnormalizedNas = ti.analyzeTimeframe(brokerGmt2Nas, { timeframe: 'M15', symbol: 'NAS100' });
  assert.strictEqual(unnormalizedNas.nyCashOrb.active, false, 'Without UTC normalization, GMT+2 broker shift breaks NY Cash ORB');

  // Dynamic calibration using broker tick epoch = realUtc + 7200s + 14s jitter -> snaps cleanly to +7200s (+2h)
  const realUtcMs = Date.parse('2026-11-30T15:00:12.000Z');
  const brokerTickEpochSec = Math.floor((realUtcMs + 7200 * 1000 + 14 * 1000) / 1000);
  const calWinter = calibrateBrokerUtcOffsetSeconds({ brokerTickEpochSec, realUtcNowMs: realUtcMs });
  assert.strictEqual(calWinter.offsetSeconds, 7200);
  assert.strictEqual(calWinter.source, 'DYNAMIC_TICK_CALIBRATION');

  // Append a live forming bar at broker 17:00Z (= true 15:00Z) and build causal snapshot
  const brokerWithForming = [
    ...brokerGmt2Nas,
    { time: '2026-11-30T17:00:00.000Z', open: 26895, high: 26920, low: 26880, close: 26910, volume: 500 }
  ];
  const snapWinter = buildPortfolioMarketSnapshot({
    slotUtcIso: '2026-11-30T15:00:00.000Z',
    candlesBySymbol: { NAS100: { timeframe: 'M15', source: 'MT5_LIVE', candles: brokerWithForming } },
    dueSymbols: ['NAS100'],
    brokerTickEpochSec,
    realUtcNowMs: realUtcMs,
    stripFormingBar: true
  });
  assert.strictEqual(snapWinter.brokerUtcOffsetSeconds, 7200);
  assert.strictEqual(snapWinter.instruments.NAS100.lastClosedTimeUtcIso, '2026-11-30T14:45:00.000Z');
  const winterIntents = executeStrategyModule(baselineStrategy, snapWinter, toolkit);
  assert.strictEqual(winterIntents.length, 1);
  assert.strictEqual(winterIntents[0].archetype, 'NY_CASH_ORB');
  assert.strictEqual(winterIntents[0].direction, 'BUY');
  ok('GMT+2 Winter broker shift (+7200s) dynamically normalized to true UTC -> fixes 2h NY Cash ORB shift bug');

  // 2b. Summer GMT+3 (+10800s): GBPUSD London Judaskiss shifted by +3h (07:15 UTC -> 10:15Z = 17:15 WIB > 17:00 WIB cutoff!)
  const trueGbpUtc = buildGbpUsdLondonJudaskissUtcFixture(); // last bar 07:15 UTC = 14:15 WIB
  const brokerGmt3Gbp = shiftCandlesByHours(trueGbpUtc, 3); // Fake-UTC 10:15Z = 17:15 WIB (outside 13:45-17:00 WIB!)

  // Proof of pre-fix bug: un-normalized GMT+3 candles miss London Judaskiss killzone!
  const unnormalizedGbp = ti.analyzeTimeframe(brokerGmt3Gbp, { timeframe: 'M15', symbol: 'GBPUSD' });
  assert.strictEqual(unnormalizedGbp.londonJudaskiss.active, false, 'Without UTC normalization, GMT+3 broker shift breaks London Judaskiss');

  // Verify algebraic VPS-local timezone cancellation too (VPS in WIB +7, Broker in EEST +3):
  // Real UTC = 07:30:00 -> VPS local = 14:30:00, Broker tick rendered on WIB VPS = 17:30:00 -> diff = +3h (+10800s)!
  const calSummerVps = calibrateBrokerUtcOffsetSeconds({
    brokerTickIso: '2026.11.26 17:30:05',
    brokerTickReferenceIso: '2026-11-26T14:30:00Z',
    realUtcNowMs: Date.parse('2026-11-26T07:30:00.000Z')
  });
  assert.strictEqual(calSummerVps.offsetSeconds, 10800);
  assert.strictEqual(calSummerVps.source, 'DYNAMIC_TICK_CALIBRATION');

  const normalizedGbp = normalizeCandlesToUtcClosedBars(brokerGmt3Gbp, {
    offsetSeconds: calSummerVps.offsetSeconds,
    stripFormingBar: false
  });
  assert.strictEqual(normalizedGbp[normalizedGbp.length - 1].timeUtcIso, '2026-11-26T07:15:00.000Z');
  const restoredGbp = ti.analyzeTimeframe(normalizedGbp, { timeframe: 'M15', symbol: 'GBPUSD' });
  assert.strictEqual(restoredGbp.londonJudaskiss.active, true, 'After GMT+3 -> UTC normalization, London Judaskiss restores cleanly');
  assert.strictEqual(restoredGbp.londonJudaskiss.direction, 'BUY');
  ok('GMT+3 Summer broker shift (+10800s, incl. VPS-local TZ cancellation) normalized -> fixes 3h London Judaskiss shift bug');

  // 2c. Weekend / Stale tick fallback protection (36h stale tick -> falls back safely to +2h env default)
  const calWeekend = calibrateBrokerUtcOffsetSeconds({
    brokerTickEpochSec: Math.floor((Date.parse('2026-11-27T23:59:00.000Z')) / 1000),
    realUtcNowMs: Date.parse('2026-11-29T12:00:00.000Z'),
    fallbackOffsetHours: 2
  });
  assert.strictEqual(calWeekend.source, 'FALLBACK_ENV_OFFSET');
  assert.strictEqual(calWeekend.offsetSeconds, 7200);
  ok('Stale weekend tick (>14h drift) cleanly rejected in favor of fallback offset');

  // 2d. Strict Forming-Bar & Future-Bar Causality Firewall
  const mutatedForming = [
    ...brokerGmt2Nas,
    // Violently mutate forming bar (price 2x, volume 100x) -> MUST produce ZERO change!
    { time: '2026-11-30T17:00:00.000Z', open: 55000, high: 65000, low: 10000, close: 12000, volume: 9999999 }
  ];
  const snapMutated = buildPortfolioMarketSnapshot({
    slotUtcIso: '2026-11-30T15:00:00.000Z',
    candlesBySymbol: { NAS100: { timeframe: 'M15', source: 'MT5_LIVE', candles: mutatedForming } },
    dueSymbols: ['NAS100'],
    brokerTickEpochSec,
    realUtcNowMs: realUtcMs,
    stripFormingBar: true
  });
  assert.deepStrictEqual(
    snapMutated.instruments.NAS100.closedCandles,
    snapWinter.instruments.NAS100.closedCandles,
    'Violently mutating forming bar must produce ZERO change in closedCandles'
  );
  assert.strictEqual(snapMutated.instruments.NAS100.lastClosedPrice, snapWinter.instruments.NAS100.lastClosedPrice);
  const mutatedIntents = executeStrategyModule(baselineStrategy, snapMutated, toolkit);
  assert.deepStrictEqual(mutatedIntents, winterIntents, 'Mutating forming bar must produce ZERO change in emitted signals');

  // Future bar beyond slotUtcIso is blocked even when stripFormingBar=false
  const withFutureBar = [
    ...trueNasUtc,
    { time: '2026-11-30T15:15:00.000Z', open: 26900, high: 27500, low: 26890, close: 27400, volume: 5000 }
  ];
  const causalSnap = buildPortfolioMarketSnapshot({
    slotUtcIso: '2026-11-30T14:45:00.000Z',
    candlesBySymbol: { NAS100: { timeframe: 'M15', source: 'MT5_LIVE', candles: withFutureBar } },
    dueSymbols: ['NAS100'],
    alreadyUtc: true,
    stripFormingBar: false,
    enforceSlotCausality: true
  });
  assert.strictEqual(causalSnap.instruments.NAS100.closedCandles.length, trueNasUtc.length);
  assert.strictEqual(causalSnap.instruments.NAS100.lastClosedTimeUtcIso, '2026-11-30T14:45:00.000Z');
  ok('Forming-bar mutation & future-bar lookahead strictly neutralized (0-bit signal change)');
}

// ============================================================================
// 3. GOLDEN-FIXTURE BIT-FOR-BIT PARITY (LEGACY PIPELINE VS DECOUPLED ENGINE)
// ============================================================================
console.log('\n3️⃣  Golden-Fixture Bit-for-Bit Parity Check (Gold + Nasdaq + Multi-Pair Forex)');
{
  const slotUtcIso = '2026-11-30T14:45:00.000Z'; // Mon 21:45 WIB (London-NY Overlap, 09:45 ET)

  // Construct normalized UTC golden fixtures across asset classes
  const xauCandles = buildTrendingCandles({
    startPrice: 3650,
    step: 1.8,
    count: 260,
    startUtcMs: Date.parse('2026-11-27T21:45:00.000Z'),
    tfMinutes: 15,
    volumeBase: 1400
  });
  // Anchor last bar cleanly <= slotUtcIso
  const xauEndShift = Date.parse(slotUtcIso) - Date.parse(xauCandles[xauCandles.length - 1].time);
  const xauAligned = xauCandles.map((c) => ({ ...c, time: new Date(Date.parse(c.time) + xauEndShift).toISOString() }));

  const nasAligned = buildNas100NyOrbUtcFixture();

  // Build realistic H1 Forex uptrend with healthy pullback to EMA20/50 (passes ADX, CHOP, non-chase, ADR & Currency Matrix)
  function buildForexPullbackH1(startPrice, step, endUtcMs, lastVol = 4400) {
    const bars = [];
    let p = startPrice;
    const count = 260;
    const startMs = endUtcMs - (count - 1) * 3600 * 1000;
    for (let i = 0; i < count; i++) {
      const t = new Date(startMs + i * 3600 * 1000).toISOString();
      let delta;
      if (i < 235) {
        delta = (i % 5 === 0) ? -step * 1.1 : step * 0.58;
      } else if (i < 254) {
        delta = -step * 0.32;
      } else if (i < 259) {
        delta = step * 0.35;
      } else {
        delta = step * 1.25;
      }
      const open = p;
      const close = open + delta;
      const wick = Math.abs(step) * 0.35;
      bars.push({
        time: t,
        open,
        high: Math.max(open, close) + wick,
        low: Math.min(open, close) - wick,
        close,
        volume: i === count - 1 ? lastVol : 1800 + (i % 4) * 120
      });
      p = close;
    }
    return bars;
  }

  const h1EndMs = Date.parse('2026-11-30T14:00:00.000Z');
  const gbpAligned = buildForexPullbackH1(1.25000, 0.00080, h1EndMs, 5200); // Highest RVOL in USD_MAJORS
  const eurusdAligned = buildForexPullbackH1(1.06000, 0.00060, h1EndMs, 4200);
  const usdchfAligned = buildForexPullbackH1(0.91000, -0.00050, h1EndMs, 4000); // Inverse mirror SELL
  const eurjpyAligned = buildForexPullbackH1(160.000, 0.090, h1EndMs, 4300);
  const gbpjpyAligned = buildForexPullbackH1(190.000, 0.110, h1EndMs, 5100); // Highest RVOL in JPY_CROSSES
  const usdjpyAligned = buildForexPullbackH1(150.000, 0.080, h1EndMs, 4100);

  const portfolioFeeds = {
    XAUUSD: { timeframe: 'M15', source: 'MT5_LIVE', candles: xauAligned },
    NAS100: { timeframe: 'M15', source: 'MT5_LIVE', candles: nasAligned },
    GBPUSD: { timeframe: 'H1', source: 'MT5_LIVE', candles: gbpAligned },
    EURUSD: { timeframe: 'H1', source: 'MT5_LIVE', candles: eurusdAligned },
    USDCHF: { timeframe: 'H1', source: 'MT5_LIVE', candles: usdchfAligned },
    EURJPY: { timeframe: 'H1', source: 'MT5_LIVE', candles: eurjpyAligned },
    GBPJPY: { timeframe: 'H1', source: 'MT5_LIVE', candles: gbpjpyAligned },
    USDJPY: { timeframe: 'H1', source: 'MT5_LIVE', candles: usdjpyAligned }
  };

  // --- PATH A: Legacy Pre-Refactor Pipeline (Stateless) ---
  const legacyAnalysesBySymbol = {};
  const legacyCandidates = [];
  for (const [sym, feed] of Object.entries(portfolioFeeds)) {
    const a = ti.analyzeTimeframe(feed.candles, { timeframe: feed.timeframe, symbol: sym });
    legacyAnalysesBySymbol[sym] = a;
  }
  const legacyMatrix = goldSignalService.computeCurrencyStrengthMatrix(legacyAnalysesBySymbol);

  for (const [sym, feed] of Object.entries(portfolioFeeds)) {
    const a = legacyAnalysesBySymbol[sym];
    const params = baselineStrategy.getPairStrategyParams(sym);
    const minScore = 5 + Number(params.baseScorePenalty || 0); // 21:45 WIB -> non-Asia (asiaPenalty = 0)
    const ev = goldSignalService.evaluateConfluence([a], { symbol: sym, minScore, hourWib: 21, weekday: 'Mon' });
    if (!ev.aligned) continue;
    const plan = goldSignalService.buildSignalPlan({ analyses: [a], direction: ev.direction, livePrice: a.lastPrice, symbol: sym });
    if (!plan) continue;
    const room = goldSignalService.evaluateRoomToRun({ plan, analyses: [a] });
    if (room.blocked) continue;
    const breadth = goldSignalService.evaluateCurrencyBreadth({
      symbol: sym,
      direction: ev.direction,
      matrix: legacyMatrix,
      analysesBySymbol: legacyAnalysesBySymbol
    });
    if (!breadth.allowed) continue;
    legacyCandidates.push({ symbol: sym, evaluation: ev, plan, roomToRun: room, analyses: [a] });
  }
  const legacySelected = goldSignalService.selectClusterWinners(legacyCandidates, [], HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS);

  // --- PATH B: Phase 2 Decoupled Pipeline (MarketSnapshotBuilder -> TradingEngineService -> regimeAdaptive2026) ---
  const snapshot = buildPortfolioMarketSnapshot({
    slotUtcIso,
    candlesBySymbol: portfolioFeeds,
    dueSymbols: Object.keys(portfolioFeeds),
    alreadyUtc: true,
    stripFormingBar: false,
    baseMinScore: 5
  });
  const engineRes = evaluatePortfolioTick({
    strategyModule: baselineStrategy,
    snapshot,
    openSignals: [],
    newsShield: null
  });

  // Ensure our fixtures exercise ALL 4 clusters (GOLD, INDICES, USD_MAJORS, JPY_CROSSES)
  assert.ok(legacyCandidates.length >= 6, `Golden fixture must generate >=6 raw candidates across all 4 clusters (got ${legacyCandidates.length}: ${legacyCandidates.map((c) => c.symbol).join(', ')})`);
  assert.strictEqual(engineRes.rawIntents.length, legacyCandidates.length, 'Raw intent count matches legacy pipeline 1:1');
  assert.strictEqual(engineRes.winners.length, 4, 'Cluster Sniper selects exactly 1 winner per cluster across all 4 clusters');
  assert.strictEqual(engineRes.winners.length, legacySelected.winners.length, 'Cluster winner count matches legacy pipeline 1:1');

  for (const legacyCand of legacyCandidates) {
    const matchIntent = engineRes.rawIntents.find((i) => i.symbol === legacyCand.symbol);
    assert.ok(matchIntent, `Decoupled strategy emitted intent for ${legacyCand.symbol}`);
    const enginePlan = intentToSignalPlan(matchIntent);
    assert.strictEqual(enginePlan.direction, legacyCand.plan.direction, `${legacyCand.symbol} direction bit-for-bit parity`);
    assert.strictEqual(enginePlan.strategyArchetype, legacyCand.plan.strategyArchetype, `${legacyCand.symbol} archetype parity`);
    assert.strictEqual(enginePlan.entry, legacyCand.plan.entry, `${legacyCand.symbol} entry bit-for-bit parity`);
    assert.strictEqual(enginePlan.stopLoss, legacyCand.plan.stopLoss, `${legacyCand.symbol} stopLoss bit-for-bit parity`);
    assert.deepStrictEqual(
      enginePlan.takeProfits.map((t) => t.price),
      legacyCand.plan.takeProfits.map((t) => t.price),
      `${legacyCand.symbol} TP1/TP2/TP3 bit-for-bit parity`
    );
    assert.strictEqual(enginePlan.riskUsd, legacyCand.plan.riskUsd, `${legacyCand.symbol} risk distance parity`);
  }

  assert.deepStrictEqual(
    engineRes.winners.map((w) => w.symbol).sort(),
    legacySelected.winners.map((w) => w.symbol).sort(),
    'Cluster Sniper winner selection matches bit-for-bit'
  );

  // Verify presentation layer produces zero closed-recipe leaks on engine-generated plans
  for (const win of engineRes.winners) {
    const card = presentation.formatSignalCard(win.plan, { livePrice: win.livePrice, waktu: '21:45 WIB • 30/11/2026' });
    assert.deepStrictEqual(presentation.findRecipeLeak(card), [], `Engine SignalCard for ${win.symbol} has zero recipe leaks`);
  }
  ok(`Bit-for-bit golden-fixture parity verified across ${legacyCandidates.map((c) => c.symbol).join(', ')} (winners: ${engineRes.winners.map((w) => w.symbol).join(', ')})`);
}

// ============================================================================
// 4. STATELESS PARITY (NO FIRESTORE LOOKUP) & PHASE 1 TIER B LOCK VERIFICATION
// ============================================================================
console.log('\n4️⃣  Stateless Parity (No getAdaptiveThresholdForHour) & Phase 1 Lock');
{
  // 4a. Confirm goldAnalysisService.js no longer references getAdaptiveThresholdForHour
  const analysisSrc = fs.readFileSync(path.join(ROOT, 'src/services/goldAnalysisService.js'), 'utf8');
  assert.strictEqual(/getAdaptiveThresholdForHour\s*\(/.test(analysisSrc), false, 'getAdaptiveThresholdForHour call removed from goldAnalysisService.js');

  // 4b. Run runSignalAnalysis completely offline with prefetched candles + extreme forming bar
  const nasOrb = buildNas100NyOrbUtcFixture();
  const withExtremeForming = [
    ...nasOrb,
    { time: '2026-11-30T15:00:00.000Z', open: 26895, high: 99999, low: 1000, close: 50000, volume: 999999 }
  ];
  const sigRes = await goldAnalysisService.runSignalAnalysis({
    symbol: 'NAS100',
    timeframe: 'M15',
    withNarrative: false,
    forceRefresh: true,
    hourWib: 21,
    weekday: 'Mon',
    prefetchedCandles: { timeframe: 'M15', source: 'MT5_LIVE', candles: withExtremeForming },
    prefetchedShield: null
  });
  assert.strictEqual(sigRes.adaptiveThreshold.reason, 'STATELESS_PARITY_MODE');
  assert.strictEqual(sigRes.adaptiveThreshold.adapted, false);
  assert.strictEqual(sigRes.adaptiveThreshold.bonusScore, 0);
  assert.strictEqual(sigRes.livePrice, 26895, 'runSignalAnalysis uses last closed bar (26895), NEVER un-dropped forming bar close (50000)');
  assert.strictEqual(sigRes.decision.release, true);
  assert.strictEqual(sigRes.plan.entry, 26895);
  ok('goldAnalysisService.runSignalAnalysis runs 100% stateless (zero Firestore, zero forming-bar close leakage)');

  // 4c. Confirm Phase 1 Locked Tier B invariants were NOT altered or loosened
  assert.strictEqual(Object.isFrozen(HARD_RISK_CONSTITUTION), true);
  assert.strictEqual(HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT, 0.60);
  assert.strictEqual(HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT, 2.50);
  assert.strictEqual(HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT, 3.20);
  assert.strictEqual(HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT, 3.50);
  assert.strictEqual(HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT, 10.00);
  assert.strictEqual(HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.NAS100, 20);
  assert.deepStrictEqual(HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS, {
    GOLD: 1,
    INDICES: 1,
    USD_MAJORS: 2,
    JPY_CROSSES: 1
  });
  ok('Phase 1 Locked Tier B HARD_RISK_CONSTITUTION invariants verified 100% intact');
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed} PHASE 2 STRATEGY ISOLATION & PARITY CHECKS PASSED!`);
console.log('======================================================================');
