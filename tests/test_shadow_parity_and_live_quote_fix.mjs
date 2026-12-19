#!/usr/bin/env node
/**
 * ============================================================================
 * test_shadow_parity_and_live_quote_fix.mjs — Pure Offline Regression Suite
 * ============================================================================
 * Verifies the two surgical root-cause fixes for Phase 4 Shadow Mode:
 *   1. Cause A (Degraded: 100% -> 0%): Live MT5 bid/ask tick propagation via
 *      `extractLiveQuotesFromTickInfo()`, `attachLiveQuotesToSnapshot()`, and
 *      non-blocking post-live cold-start hydration inside `dispatchPhase4ShadowHook`.
 *   2. Cause B (Signal Match: 18.18% -> 100%): True 1:1 apples-to-apples
 *      strategy-level parity comparing live Gen-0 `engineTick.rawIntents`
 *      against Slot-1 Baseline Shadow Mirror (`regimeAdaptive2026.strategy.js`),
 *      even when live release guards (`1-Setup-Per-Symbol`, `Cluster Sniper`,
 *      `News Shield`) suppress `engineTick.winners` to `[]`.
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import baselineStrategy from '../src/strategies/baseline/regimeAdaptive2026.strategy.js';
import { buildPortfolioMarketSnapshot } from '../src/core/marketSnapshotBuilder.js';
import { evaluatePortfolioTick } from '../src/core/tradingEngineService.js';
import {
  extractLiveQuotesFromTickInfo,
  attachLiveQuotesToSnapshot,
  dispatchPhase4ShadowHook,
  flushPendingPhase4Shadow
} from '../src/services/goldReportScheduler.js';
import {
  createStrategyRegistry,
  ensureBaselineShadowMirror,
  BASELINE_MIRROR_KEY
} from '../src/evolution/strategyRegistry.js';
import { createShadowLedger } from '../src/evolution/shadowModeRunner.js';
import { computeBaselineMirrorParityStats } from '../src/evolution/shadowGraduationJudge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
function ok(label) {
  passed++;
  console.log(`  ✅ [${passed}] ${label}`);
}

console.log('======================================================================');
console.log('🧪 SHADOW PARITY (100%) & LIVE QUOTE PROPAGATION (0% DEGRADED) TESTS');
console.log('======================================================================');

// ============================================================================
// 1. LIVE TICK QUOTE EXTRACTION & SNAPSHOT HYDRATION
// ============================================================================
console.log('\n1️⃣  Live Tick Quote Extraction & Pure Snapshot Hydration');
{
  // Valid live MT5 tick -> extracts canonical base symbol + exact bid/ask
  const liveQuotes = extractLiveQuotesFromTickInfo({
    symbol: 'XAUUSD.GK',
    bid: 3763.72,
    ask: 3763.99,
    spread: 27,
    source: 'LIVE_TICK'
  });
  assert.deepStrictEqual(liveQuotes, { XAUUSD: { bid: 3763.72, ask: 3763.99 } });

  // Closed-market fallback LAST_M1_CLOSE MUST NOT masquerade as live quote
  const closedQuotes = extractLiveQuotesFromTickInfo({
    symbol: 'XAUUSD.GK',
    bid: 3763.72,
    ask: 3763.72,
    spread: 0,
    source: 'LAST_M1_CLOSE'
  });
  assert.deepStrictEqual(closedQuotes, {});

  // Missing / inverted bid-ask rejected cleanly
  assert.deepStrictEqual(extractLiveQuotesFromTickInfo({ symbol: 'XAUUSD.GK', bid: null, ask: 3763.99, source: 'LIVE_TICK' }), {});
  assert.deepStrictEqual(extractLiveQuotesFromTickInfo({ symbol: 'XAUUSD.GK', bid: 3764.5, ask: 3763.99, source: 'LIVE_TICK' }), {});
  assert.deepStrictEqual(extractLiveQuotesFromTickInfo(null), {});
  ok('extractLiveQuotesFromTickInfo validates LIVE_TICK bid/ask & rejects closed-market/invalid quotes');

  // Verify attachLiveQuotesToSnapshot preserves immutability and computes exact live spreadPips
  const startMs = Date.UTC(2026, 10, 25, 10, 0, 0);
  const candles = Array.from({ length: 40 }, (_, i) => ({
    time: new Date(startMs + i * 900000).toISOString(),
    open: 3760 + i * 0.1,
    high: 3761 + i * 0.1,
    low: 3759.5 + i * 0.1,
    close: 3760.5 + i * 0.1,
    volume: 1200
  }));
  const coldSnap = buildPortfolioMarketSnapshot({
    slotUtcIso: candles[candles.length - 1].time,
    candlesBySymbol: { XAUUSD: { timeframe: 'M15', source: 'MT5_LIVE', candles } },
    quotesBySymbol: null,
    dueSymbols: ['XAUUSD'],
    alreadyUtc: true,
    stripFormingBar: false
  });
  assert.strictEqual(coldSnap.instruments.XAUUSD.referenceQuote, null);

  const hydrated = attachLiveQuotesToSnapshot(coldSnap, liveQuotes);
  assert.strictEqual(coldSnap.instruments.XAUUSD.referenceQuote, null, 'Original frozen snapshot MUST stay unmutated');
  assert.strictEqual(Object.isFrozen(hydrated), true);
  assert.strictEqual(Object.isFrozen(hydrated.instruments.XAUUSD.referenceQuote), true);
  assert.strictEqual(hydrated.instruments.XAUUSD.referenceQuote.bid, 3763.72);
  assert.strictEqual(hydrated.instruments.XAUUSD.referenceQuote.ask, 3763.99);
  assert.strictEqual(hydrated.instruments.XAUUSD.referenceQuote.spreadPips, 2.7);
  assert.strictEqual(hydrated.instruments.XAUUSD.closedCandles, coldSnap.instruments.XAUUSD.closedCandles, 'closedCandles 100% byte-identical');
  ok('attachLiveQuotesToSnapshot hydrates real bid/ask/spreadPips (2.7p) into a deeply frozen clone without touching closedCandles');
}

// ============================================================================
// 2. END-TO-END LIVE GEN-0 VS SLOT-1 MIRROR (100% SIGNAL MATCH + 0% DEGRADED)
//    EVEN WHEN LIVE RELEASE GUARDS SUPPRESS winners TO []!
// ============================================================================
console.log('\n2️⃣  Live Gen-0 vs Slot-1 Mirror Parity (Real regimeAdaptive2026 + Guard Suppression)');
{
  // Build a realistic 300-bar uptrend pullback M15 XAUUSD snapshot guaranteed to fire a real Gen-0 signal
  // (using real pre-Holdout XAUUSD bars from repo history to trigger actual regimeAdaptive2026.strategy.js!)
  const datasetPath = path.join(ROOT, 'data', 'mt5_history_3y_mixed.json');
  const rawDs = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
  const xauRaw = rawDs.candlesBySymbol?.XAUUSD || [];
  // Scan pre-Holdout slice (strictly < 2026-04-24) to locate 2 genuine bars where real Gen-0 emits an intent
  const preXau = xauRaw.filter((c) => String(c.time) < '2026-04-20');
  const triggeringSnapshots = [];

  for (let idx = 320; idx < Math.min(preXau.length, 4500) && triggeringSnapshots.length < 2; idx += 3) {
    const slice = preXau.slice(idx - 300, idx + 1);
    const lastBar = slice[slice.length - 1];
    const snap = buildPortfolioMarketSnapshot({
      slotUtcIso: lastBar.time,
      candlesBySymbol: { XAUUSD: { timeframe: 'M15', source: 'MT5_LIVE', candles: slice } },
      quotesBySymbol: null, // Simulate cold-start missing quote at snapshot build time
      dueSymbols: ['XAUUSD'],
      alreadyUtc: true,
      stripFormingBar: false
    });
    const probe = evaluatePortfolioTick({
      strategyModule: baselineStrategy,
      snapshot: snap,
      requireLiveDataSource: true
    });
    if (probe.rawIntents.length > 0) {
      triggeringSnapshots.push({ snap, rawIntent: probe.rawIntents[0], lastBar });
    }
  }

  assert.ok(triggeringSnapshots.length >= 2, `Expected >= 2 real Gen-0 signal bars in fixture scan (found ${triggeringSnapshots.length})`);

  const registry = createStrategyRegistry({ mode: 'memory' });
  await ensureBaselineShadowMirror(registry);
  const ledger = createShadowLedger({ mode: 'memory' });

  for (let i = 0; i < triggeringSnapshots.length; i++) {
    const { snap, rawIntent, lastBar } = triggeringSnapshots[i];

    // On tick #0: simulate live 1-Setup-Per-Symbol / Cluster cap suppressing winners to []!
    // (Exact reproduction of Dec 3 production bug where liveWinners=[] caused false 18.18% match!)
    const simulatedOpenSignals = i === 0
      ? [{
        symbol: 'XAUUSD',
        cluster: 'GOLD',
        status: 'OPEN',
        direction: rawIntent.direction,
        entry: lastBar.close,
        stopLoss: rawIntent.stopLossPrice,
        releasedAt: snap.slotUtcIso
      }]
      : [];

    const engineTick = evaluatePortfolioTick({
      strategyModule: baselineStrategy,
      snapshot: snap,
      openSignals: simulatedOpenSignals,
      requireLiveDataSource: true
    });

    assert.strictEqual(engineTick.rawIntents.length, 1, 'Live Gen-0 MUST emit 1 raw strategy intent');
    if (i === 0) {
      assert.strictEqual(engineTick.winners.length, 0, 'Live Cluster/1-Setup guard MUST suppress winners to 0 on tick #0');
    } else {
      assert.strictEqual(engineTick.winners.length, 1, 'Live tick #1 MUST release 1 winner');
    }

    const liveBid = Number((lastBar.close - 0.13).toFixed(2));
    const liveAsk = Number((lastBar.close + 0.14).toFixed(2));

    const t0 = Date.now();
    const hookRes = dispatchPhase4ShadowHook({
      snapshot: snap,
      liveRawIntents: engineTick.rawIntents,
      liveWinners: engineTick.winners,
      slot: `test-slot-${i}`,
      envOverride: 'true',
      registryOverride: registry,
      ledgerOverride: ledger,
      liveQuoteResolver: async () => {
        // Simulate 40ms cold-start /api/mt5/live coalescing delay — MUST NOT block caller!
        await new Promise((r) => setTimeout(r, 40));
        return { XAUUSD: { bid: liveBid, ask: liveAsk } };
      }
    });
    const hookReturnMs = Date.now() - t0;
    assert.strictEqual(hookRes.dispatched, true);
    assert.strictEqual(hookRes.nonBlocking, true);
    assert.ok(hookReturnMs < 25, `dispatchPhase4ShadowHook MUST stay non-blocking (< 25ms, took ${hookReturnMs}ms)`);

    const flushRes = await flushPendingPhase4Shadow({ timeoutMs: 8000 });
    assert.strictEqual(flushRes.flushed, true);
  }

  const mirrorAcc = ledger.getStrategyAccount(BASELINE_MIRROR_KEY);
  const parity = computeBaselineMirrorParityStats(mirrorAcc);

  assert.strictEqual(mirrorAcc.evaluationCount, 2);
  assert.strictEqual(mirrorAcc.errorCount, 0);
  assert.strictEqual(mirrorAcc.degradedQuoteCount, 0, 'Degraded quote count MUST be 0 when live quote is hydrated');
  assert.strictEqual(parity.available, true);
  assert.strictEqual(parity.signalMatchPct, 100, `Signal Match MUST be 100% (got ${parity.signalMatchPct}%)`);
  assert.strictEqual(parity.degradedQuoteSharePct, 0, `Degraded quote share MUST be 0% (got ${parity.degradedQuoteSharePct}%)`);
  assert.strictEqual(mirrorAcc.divergenceStats.shadowOnlySignals, 0, 'ZERO false shadow-only signals');
  assert.strictEqual(mirrorAcc.divergenceStats.liveOnlySignals, 0, 'ZERO false live-only signals');
  assert.strictEqual(mirrorAcc.divergenceStats.matchingDirectionSlots, 2, '2/2 signal slots matched 100%');
  assert.strictEqual(mirrorAcc.mirrorParityLog.every((e) => e.exactParity === true && e.degradedQuoteBar === false), true);
  assert.strictEqual(mirrorAcc.mirrorParityLog[0].spreadSnapshot.XAUUSD.spreadSource, 'LIVE_QUOTE');
  assert.strictEqual(mirrorAcc.mirrorParityLog[0].spreadSnapshot.XAUUSD.spreadPips, 2.7);
  ok(`Real Gen-0 vs Slot-1 Mirror verified: Signal Match=${parity.signalMatchPct}% (2/2 incl. guard-suppressed tick), Degraded=${parity.degradedQuoteSharePct}%, spreadSource=LIVE_QUOTE (2.7p)`);
}

// ============================================================================
// 3. EVOLUTION ISOLATION INVARIANT (ZERO MT5 EXECUTION IMPORTS IN src/evolution/)
// ============================================================================
console.log('\n3️⃣  Evolution Isolation Invariant Check');
{
  const evoDir = path.join(ROOT, 'src', 'evolution');
  const files = fs.readdirSync(evoDir).filter((f) => f.endsWith('.js') || f.endsWith('.mjs'));
  for (const f of files) {
    const src = fs.readFileSync(path.join(evoDir, f), 'utf8');
    assert.ok(!src.includes('mt5BridgeService'), `${f} must not import mt5BridgeService`);
    assert.ok(!src.includes('mt5AutoExecutionService'), `${f} must not import mt5AutoExecutionService`);
    assert.ok(!src.includes('mt5_trade_executor'), `${f} must not reference mt5_trade_executor`);
  }
  ok(`Verified 0 MT5 execution imports across ${files.length} files in src/evolution/`);
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed} SHADOW PARITY & LIVE QUOTE REGRESSION CHECKS PASSED!`);
console.log('======================================================================');
