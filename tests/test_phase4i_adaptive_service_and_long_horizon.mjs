/**
 * ============================================================================
 * test_phase4i_adaptive_service_and_long_horizon.mjs — Phase 4I Offline Suite
 * ============================================================================
 * Verifies:
 *   1. Stateless Adaptive Regime Toolkit (`computeKaufmanER`,
 *      `computeRollingPercentileRank`, `computeVarianceRatioRegime`,
 *      `classifyAdaptiveRegime`) — math accuracy, zero-lookahead causality,
 *      scale invariance, and deterministic VM execution inside `sandboxRunner.js`.
 *   2. AST Security Gate compatibility for the new `toolkit.*` methods while
 *      preserving all existing zero-trust security / stationarity guards.
 *   3. `shadowModeRunner.js` `adaptiveRegimeSnapshot` attachment on bar
 *      evaluation, opened positions, and closed trades + ZERO MT5 write imports
 *      across `src/evolution/`.
 *   4. `assertNoHoldoutLeakage` strict Holdout Firewall enforcement on all
 *      blinded Phase 4I JSON artifacts (plus poisoning rejection).
 *   5. Python `mt5_10y_backtest_exporter.py` `normalize_and_validate_bars()`
 *      pure unit test + `selectPhase4iStage3Winner` <= 1 Holdout & 0-violation
 *      / <= 4.50% DD gate invariant.
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  computeKaufmanER,
  computeRollingPercentileRank,
  computeVarianceRatioRegime,
  classifyAdaptiveRegime
} from '../src/indicators/indicatorLibrary.js';
import { verifyStrategySourceAst } from '../src/validation/astSecurityGate.js';
import {
  createSandboxSession,
  runCandidateInSandbox,
  verifyStatelessDeterminism
} from '../src/validation/sandboxRunner.js';
import { buildPortfolioMarketSnapshot } from '../src/core/marketSnapshotBuilder.js';
import {
  createShadowLedger,
  evaluateShadowCandidatesOnSnapshot
} from '../src/evolution/shadowModeRunner.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';
import { selectPhase4iStage3Winner } from '../scripts/run_phase4i_gen5_closure_gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    failed++;
  }
}

function makeCandles(closes, { spread = 0.5, startMs = Date.parse('2025-01-01T00:00:00.000Z'), stepMs = 900_000 } = {}) {
  return closes.map((c, idx) => {
    const prev = idx > 0 ? closes[idx - 1] : c;
    const o = prev;
    const h = Math.max(o, c) + spread;
    const l = Math.min(o, c) - spread;
    return {
      time: new Date(startMs + idx * stepMs).toISOString(),
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 100
    };
  });
}

console.log('========================================================================');
console.log('🧪 PHASE 4I OFFLINE VERIFICATION SUITE (ADAPTIVE TOOLKIT & CLOSURE GATE)');
console.log('========================================================================');

await runTest('1A. Kaufman ER, Rolling Percentile Rank, & Variance Ratio math accuracy', async () => {
  // Monotonic linear uptrend -> ER == 1.0, VR > 1.05
  const trendCloses = Array.from({ length: 160 }, (_, i) => 2000 + i * 2.5);
  const trendCandles = makeCandles(trendCloses, { spread: 1.0 });
  const erTrend = computeKaufmanER(trendCandles, 14);
  assert.ok(erTrend >= 0.99, `Expected trend ER ~1.0, got ${erTrend}`);

  // Alternating zig-zag chop -> ER ~ 0, VR < 0.90
  const chopCloses = Array.from({ length: 160 }, (_, i) => 2000 + (i % 2 === 0 ? 4 : -4));
  const chopCandles = makeCandles(chopCloses, { spread: 1.5 });
  const erChop = computeKaufmanER(chopCandles, 14);
  const vrChop = computeVarianceRatioRegime(chopCandles, 4, 48);
  assert.ok(erChop <= 0.10, `Expected chop ER <= 0.10, got ${erChop}`);
  assert.ok(vrChop.varianceRatio < 0.50, `Expected chop VR < 0.50, got ${vrChop.varianceRatio}`);
  assert.equal(vrChop.regime, 'MEAN_REVERT_CHOP');

  // Rolling percentile rank: strict ordering & bounds [0, 100]
  const vals = Array.from({ length: 120 }, (_, i) => i + 1);
  const pctHigh = computeRollingPercentileRank(vals, 100);
  assert.ok(pctHigh >= 99.0 && pctHigh <= 100, `Expected max value percentile ~99.5, got ${pctHigh}`);
  const valsLow = [...vals, 0.5];
  const pctLow = computeRollingPercentileRank(valsLow, 100);
  assert.ok(pctLow <= 1.0, `Expected min value percentile <= 1.0, got ${pctLow}`);

  // Scale invariance: 10x price scaling produces identical ER, volPercentile, & VR!
  const scaledTrend = trendCandles.map((c) => ({
    ...c, open: c.open * 10, high: c.high * 10, low: c.low * 10, close: c.close * 10
  }));
  const reg1 = classifyAdaptiveRegime(trendCandles);
  const reg10 = classifyAdaptiveRegime(scaledTrend);
  assert.equal(reg1.regime, reg10.regime);
  assert.equal(reg1.er, reg10.er);
  assert.equal(reg1.volPercentile, reg10.volPercentile);
  assert.equal(reg1.varianceRatio, reg10.varianceRatio);
});

await runTest('1B. classifyAdaptiveRegime detects VOLATILITY_SHOCK, MEAN_REVERT_CHOP, & zero-lookahead causality', async () => {
  // Shock spike at final bar -> VOLATILITY_SHOCK + STAND_DOWN
  const baseCloses = Array.from({ length: 150 }, (_, i) => 2500 + Math.sin(i * 0.2) * 3);
  const shockCandles = makeCandles(baseCloses, { spread: 1.5 });
  const last = shockCandles[shockCandles.length - 1];
  shockCandles[shockCandles.length - 1] = {
    ...last,
    high: last.close + 45,
    low: last.close - 45,
    close: last.close + 30
  };
  const shockRes = classifyAdaptiveRegime(shockCandles);
  assert.equal(shockRes.regime, 'VOLATILITY_SHOCK');
  assert.equal(shockRes.recommendedPosture, 'STAND_DOWN');
  assert.ok(Number.isFinite(shockRes.volPercentile) && shockRes.volPercentile >= 90, `Expected volPercentile >= 90, got ${shockRes.volPercentile}`);

  // Zero-lookahead causality: mutating future bars [120..] cannot change classification at slice [0..120]
  const fullSeries = makeCandles(Array.from({ length: 180 }, (_, i) => 2400 + i * 1.1 + Math.sin(i * 0.3) * 4), { spread: 1.2 });
  const tIdx = 120;
  const regBefore = classifyAdaptiveRegime(fullSeries.slice(0, tIdx));
  const mutated = fullSeries.map((c, idx) => (idx >= tIdx ? { ...c, high: c.high + 500, low: c.low - 500, close: c.close + 400 } : c));
  const regAfter = classifyAdaptiveRegime(mutated.slice(0, tIdx));
  assert.deepEqual(regBefore, regAfter);
});

await runTest('1C + 2. Sandbox VM determinism & AST Security Gate with adaptiveRegimeClassifier', async () => {
  const validAdaptiveStrategy = `
    export const manifest = Object.freeze({
      id: 'strat_phase4i_test_adaptive',
      version: '1.0.0',
      supportedSymbols: ['XAUUSD'],
      warmupBars: 30,
      createdBy: 'PHASE4I_TEST',
      hypothesis: 'Uses toolkit.classifyAdaptiveRegime deterministically'
    });
    export function evaluateSnapshot(snapshot, toolkit) {
      const intents = [];
      for (const sym of Object.keys(snapshot.instruments || {})) {
        const inst = snapshot.instruments[sym];
        if (!inst || !inst.isDueForEntry) continue;
        const reg = toolkit.classifyAdaptiveRegime(inst.closedCandles || []);
        const er = toolkit.computeKaufmanER(inst.closedCandles || [], 14);
        const vr = toolkit.computeVarianceRatioRegime(inst.closedCandles || [], 4, 48);
        const p = toolkit.computeRollingPercentileRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 10);
        if (reg && reg.regime !== 'MEAN_REVERT_CHOP' && er !== null && vr && p !== null) {
          const last = inst.lastClosedPrice;
          intents.push({
            symbol: sym,
            direction: 'BUY',
            archetype: 'REGIME_CONFLUENCE',
            confidenceScore: 7,
            entryReferencePrice: last,
            stopLossPrice: last - 10,
            takeProfitPrices: [last + 15, last + 25, last + 35]
          });
        }
      }
      return intents;
    }
  `;

  const astPass = verifyStrategySourceAst(validAdaptiveStrategy);
  assert.equal(astPass.passed, true, `Expected AST PASS, got ${JSON.stringify(astPass.violations)}`);

  // Verify AST gate still blocks forbidden globals / non-determinism
  const evilSource = validAdaptiveStrategy.replace('const intents = [];', 'const intents = []; const bad = Date.now(); eval("1+1");');
  const astFail = verifyStrategySourceAst(evilSource);
  assert.equal(astFail.passed, false, 'Expected AST gate to reject Date.now / eval');

  // Execute in isolated VM sandbox & verify stateless determinism (A -> B -> A)
  const candlesA = makeCandles(Array.from({ length: 160 }, (_, i) => 2600 + i * 1.5), { spread: 1.2 });
  const candlesB = makeCandles(Array.from({ length: 160 }, (_, i) => 2700 + i * 1.2), { spread: 1.4 });
  const snapA = buildPortfolioMarketSnapshot({
    slotUtcIso: candlesA[candlesA.length - 1].time,
    candlesBySymbol: { XAUUSD: { timeframe: 'M15', source: 'TEST', candles: candlesA } },
    quotesBySymbol: { XAUUSD: { bid: candlesA[candlesA.length - 1].close - 0.15, ask: candlesA[candlesA.length - 1].close + 0.15, spreadPips: 3.0 } },
    dueSymbols: ['XAUUSD'],
    alreadyUtc: true,
    stripFormingBar: false
  });
  const snapB = buildPortfolioMarketSnapshot({
    slotUtcIso: candlesB[candlesB.length - 1].time,
    candlesBySymbol: { XAUUSD: { timeframe: 'M15', source: 'TEST', candles: candlesB } },
    quotesBySymbol: { XAUUSD: { bid: candlesB[candlesB.length - 1].close - 0.15, ask: candlesB[candlesB.length - 1].close + 0.15, spreadPips: 3.0 } },
    dueSymbols: ['XAUUSD'],
    alreadyUtc: true,
    stripFormingBar: false
  });

  const run1 = await runCandidateInSandbox(validAdaptiveStrategy, snapA, { timeoutMs: 1000 });
  assert.equal(run1.ok, true, `Sandbox execution failed: ${run1.error}`);
  assert.equal(run1.intents.length, 1);

  const session = await createSandboxSession(validAdaptiveStrategy, { timeoutMs: 1000 });
  try {
    const det = await verifyStatelessDeterminism(session, snapA, snapB);
    assert.equal(det.deterministic, true, `Determinism failed: ${JSON.stringify(det)}`);
  } finally {
    await session.close();
  }
});

await runTest('3. shadowModeRunner attaches adaptiveRegimeSnapshot & src/evolution/ has ZERO MT5 write imports', async () => {
  // Check ZERO MT5 write/execution imports across all src/evolution/*.js
  const evoDir = path.join(ROOT, 'src/evolution');
  const evoFiles = fs.readdirSync(evoDir).filter((f) => f.endsWith('.js'));
  const forbiddenImportRe = /(mt5_trade_executor|mt5_bridge|mt5_fastapi_bridge|mt5_lock|placeOrder|executeTrade|closePosition)/i;
  for (const f of evoFiles) {
    const content = fs.readFileSync(path.join(evoDir, f), 'utf8');
    const importLines = content.split('\n').filter((l) => /^\s*import\s/.test(l));
    for (const line of importLines) {
      assert.ok(!forbiddenImportRe.test(line), `Forbidden MT5 execution import in src/evolution/${f}: ${line}`);
    }
  }

  // Run shadow evaluation on a 2-bar sequence (open on bar 1, hit TP3 close on bar 2)
  const stratSrc = `
    export const manifest = Object.freeze({
      id: 'strat_shadow_adaptive_probe',
      version: '1.0.0',
      supportedSymbols: ['XAUUSD'],
      warmupBars: 30,
      createdBy: 'PHASE4I_TEST',
      hypothesis: 'Probes adaptiveRegimeSnapshot propagation'
    });
    export function evaluateSnapshot(snapshot) {
      const inst = snapshot.instruments.XAUUSD;
      if (!inst || !inst.isDueForEntry) return [];
      const last = inst.lastClosedPrice;
      return [{
        symbol: 'XAUUSD',
        direction: 'BUY',
        archetype: 'REGIME_CONFLUENCE',
        confidenceScore: 7,
        entryReferencePrice: last,
        stopLossPrice: last - 8,
        takeProfitPrices: [last + 10, last + 16, last + 22]
      }];
    }
  `;

  const candles1 = makeCandles(Array.from({ length: 150 }, (_, i) => 2500 + i * 1.2), { spread: 1.0 });
  const last1 = candles1[candles1.length - 1];
  const snap1 = buildPortfolioMarketSnapshot({
    slotUtcIso: last1.time,
    candlesBySymbol: { XAUUSD: { timeframe: 'M15', source: 'TEST', candles: candles1 } },
    quotesBySymbol: { XAUUSD: { bid: last1.close - 0.1, ask: last1.close + 0.1, spreadPips: 2.0 } },
    dueSymbols: ['XAUUSD'],
    alreadyUtc: true,
    stripFormingBar: false
  });

  const ledger = createShadowLedger({ mode: 'memory' });
  const shadowSpec = {
    strategyKey: 'strat_shadow_adaptive_probe@1.0.0',
    sourceCode: stratSrc,
    isBaselineMirror: false,
    deploymentProfile: { scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', initialEquityUsd: 25000, minLot: 0.10, lotStep: 0.10, excludeSymbols: ['NAS100'] }
  };

  const eval1 = await evaluateShadowCandidatesOnSnapshot({
    snapshot: snap1,
    activeShadows: [shadowSpec],
    ledger
  });
  assert.equal(eval1.results[0].ok, true, `Shadow bar 1 failed: ${eval1.results[0].error}`);
  assert.ok(eval1.results[0].adaptiveRegimeSnapshot?.XAUUSD, 'Expected adaptiveRegimeSnapshot on bar 1 result');
  assert.ok(eval1.results[0].openedCount === 1, 'Expected 1 virtual position opened');
  const acc = ledger.ensureAccount(shadowSpec.strategyKey);
  assert.ok(acc.openPositions[0].adaptiveRegimeSnapshot?.regime, 'Expected adaptiveRegimeSnapshot on opened position');
  assert.ok(Number.isFinite(acc.openPositions[0].adaptiveRegimeSnapshot.volPercentile), 'Expected numeric volPercentile on opened position');

  // Bar 2 hits TP3 (+30 above entry) -> closedTrade preserves adaptiveRegimeSnapshot!
  const bar2 = {
    time: new Date(Date.parse(last1.time) + 900_000).toISOString(),
    open: last1.close,
    high: last1.close + 30,
    low: last1.close - 1,
    close: last1.close + 28,
    volume: 150
  };
  const candles2 = [...candles1, bar2];
  const snap2 = buildPortfolioMarketSnapshot({
    slotUtcIso: bar2.time,
    candlesBySymbol: { XAUUSD: { timeframe: 'M15', source: 'TEST', candles: candles2 } },
    quotesBySymbol: { XAUUSD: { bid: bar2.close - 0.1, ask: bar2.close + 0.1, spreadPips: 2.0 } },
    dueSymbols: ['XAUUSD'],
    alreadyUtc: true,
    stripFormingBar: false
  });
  const eval2 = await evaluateShadowCandidatesOnSnapshot({
    snapshot: snap2,
    activeShadows: [shadowSpec],
    ledger
  });
  assert.equal(eval2.results[0].ok, true, `Shadow bar 2 failed: ${eval2.results[0].error}`);
  assert.ok(acc.closedTrades.length >= 1, 'Expected closed trade after TP3 hit');
  assert.ok(acc.closedTrades[0].adaptiveRegimeSnapshot?.regime, 'Expected adaptiveRegimeSnapshot persisted on closed trade');
});

await runTest('4. Holdout Blinding Firewall on Phase 4I artifacts & leakage rejection', async () => {
  const cutoffIso = '2026-04-24T13:00:00.000Z';
  const candidateArtifacts = [
    path.join(ROOT, 'data/ae75_m2_exnas_residual_forensics_blinded.json'),
    path.join(ROOT, 'data/phase4i_gen5_closure_audit_blinded.json'),
    path.join(ROOT, 'data/phase4i_long_horizon_deep_dive_blinded.json')
  ];
  let checked = 0;
  for (const fp of candidateArtifacts) {
    if (!fs.existsSync(fp)) continue;
    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    assertNoHoldoutLeakage(obj, { holdoutStartIso: cutoffIso });
    checked++;
  }
  assert.ok(checked >= 1, 'Expected at least 1 blinded Phase 4I artifact on disk to verify');

  // Verify poisoned payload with forbidden key OR holdout date throws!
  assert.throws(() => assertNoHoldoutLeakage({ sealedHoldoutNetR: 12.3 }, { holdoutStartIso: cutoffIso }));
  assert.throws(() => assertNoHoldoutLeakage({ atUtc: '2026-05-01T10:00:00.000Z' }, { holdoutStartIso: cutoffIso }));
});

await runTest('5. Python normalize_and_validate_bars() & Phase 4I <= 1 Stage-3 winner gate', async () => {
  const pyCode = `
import json, sys
sys.path.insert(0, r'${path.join(ROOT, 'scripts').replace(/\\/g, '\\\\')}')
from mt5_10y_backtest_exporter import normalize_and_validate_bars
raw = [
    {"epoch": 1704067200, "open": 2000.0, "high": 2010.0, "low": 1995.0, "close": 2005.0, "volume": 100},
    {"epoch": 1704070800, "open": 2005.0, "high": 2012.0, "low": 2001.0, "close": 2008.0, "volume": 120},
    # Duplicate timestamp (should deduplicate)
    {"epoch": 1704070800, "open": 2005.0, "high": 2013.0, "low": 2001.0, "close": 2009.0, "volume": 125},
    # Invalid NaN close (should drop)
    {"epoch": 1704074400, "open": 2009.0, "high": 2015.0, "low": 2002.0, "close": float("nan"), "volume": 50},
    # Inverted high < low (should drop)
    {"epoch": 1704078000, "open": 2009.0, "high": 1990.0, "low": 2010.0, "close": 2005.0, "volume": 50},
    # Intraday gap (+10 hours on H1 -> 1 gap)
    {"epoch": 1704106800, "open": 2010.0, "high": 2020.0, "low": 2008.0, "close": 2018.0, "volume": 140},
]
bars, meta = normalize_and_validate_bars(raw, tf_label="H1")
print(json.dumps({"count": len(bars), "meta": meta, "times": [b["time"] for b in bars]}))
`;
  const py = spawnSync('python', ['-c', pyCode], { encoding: 'utf8' });
  assert.equal(py.status, 0, `Python validator failed: ${py.stderr}`);
  const out = JSON.parse(py.stdout.trim());
  assert.equal(out.count, 3, 'Expected 3 valid deduplicated bars');
  assert.equal(out.meta.droppedInvalidBars, 2, 'Expected 2 invalid bars dropped (NaN + inverted OHLC)');
  assert.equal(out.meta.intradayGapCount, 1, 'Expected 1 intraday gap counted');
  assert.ok(out.times[0] < out.times[1] && out.times[1] < out.times[2], 'Expected strict ascending UTC order');

  // Stage-3 selector enforces 0 violations, <= 4.50% DD, excludes control, prioritizes M2 > M1
  const mockRows = [
    {
      isControl: true, scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', scenarioPriority: 1,
      stage2Passed: true, absoluteFloorsPassed: true, passedGates: 7, totalGates: 7,
      candidateOos: { riskViolationsCount: 0, killSwitchFolds: 0, chainedMaxDrawdownPct: 3.1, worstFoldMaxDrawdownPct: 3.2, continuousScore: 9.9, netR: 99 },
      stress2x: { killSwitchTrippedFolds: 0 }, perturbation: { runs: [{ killSwitchTrippedFolds: 0 }] }
    },
    {
      isControl: false, strategyKey: 'gen5_viol', scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', scenarioPriority: 1,
      stage2Passed: true, absoluteFloorsPassed: true, passedGates: 7, totalGates: 7,
      candidateOos: { riskViolationsCount: 1, killSwitchFolds: 0, chainedMaxDrawdownPct: 3.5, worstFoldMaxDrawdownPct: 3.8, continuousScore: 5.0, netR: 40 },
      stress2x: { killSwitchTrippedFolds: 0 }, perturbation: { runs: [{ killSwitchTrippedFolds: 0 }] }
    },
    {
      isControl: false, strategyKey: 'gen5_m1_pass', scenarioId: 'M1_10K_MICRO_001_EX_NAS100', scenarioPriority: 2,
      stage2Passed: true, absoluteFloorsPassed: true, passedGates: 7, totalGates: 7,
      candidateOos: { riskViolationsCount: 0, killSwitchFolds: 0, chainedMaxDrawdownPct: 3.9, worstFoldMaxDrawdownPct: 4.1, continuousScore: 3.5, netR: 35 },
      stress2x: { killSwitchTrippedFolds: 0 }, perturbation: { runs: [{ killSwitchTrippedFolds: 0 }] }
    },
    {
      isControl: false, strategyKey: 'gen5_m2_pass', scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', scenarioPriority: 1,
      stage2Passed: true, absoluteFloorsPassed: true, passedGates: 7, totalGates: 7,
      candidateOos: { riskViolationsCount: 0, killSwitchFolds: 0, chainedMaxDrawdownPct: 4.2, worstFoldMaxDrawdownPct: 4.4, continuousScore: 2.1, netR: 30 },
      stress2x: { killSwitchTrippedFolds: 0 }, perturbation: { runs: [{ killSwitchTrippedFolds: 0 }] }
    }
  ];
  const winner = selectPhase4iStage3Winner(mockRows);
  assert.equal(winner?.strategyKey, 'gen5_m2_pass', 'Expected M2-exNAS 0-violation qualifier to beat M1 and exclude control/violators');

  // If all exceed 4.50% DD -> returns null (preserving 10/10 Holdout budget!)
  const none = selectPhase4iStage3Winner([{
    isControl: false, strategyKey: 'gen5_dd', scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', scenarioPriority: 1,
    stage2Passed: true, absoluteFloorsPassed: true, passedGates: 7, totalGates: 7,
    candidateOos: { riskViolationsCount: 0, killSwitchFolds: 0, chainedMaxDrawdownPct: 4.6, worstFoldMaxDrawdownPct: 4.6, continuousScore: 4.0, netR: 40 },
    stress2x: { killSwitchTrippedFolds: 0 }, perturbation: { runs: [{ killSwitchTrippedFolds: 0 }] }
  }]);
  assert.equal(none, null, 'Expected null when DD > 4.50%');
});

console.log('========================================================================');
console.log(`📊 PHASE 4I OFFLINE SUITE: ${passed} passed, ${failed} failed`);
console.log('========================================================================');
if (failed > 0) process.exit(1);
