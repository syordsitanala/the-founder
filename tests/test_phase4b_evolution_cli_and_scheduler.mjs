/**
 * ============================================================================
 * test_phase4b_evolution_cli_and_scheduler.mjs — Phase 4B Verification Suite
 * ============================================================================
 * Verifies all Phase 4B requirements offline with ZERO live MT5 calls and
 * ZERO edits to locked Phase 1 / Phase 2 files:
 *   1. Stage-2 Absolute Floor Gate (`REJECTED_STAGE2_ABSOLUTE_FLOOR`, 0 Holdout
 *      budget consumed when candidate merely "loses less than baseline")
 *   2. CLI Runner End-to-End (`--provider mock --dry-run`, Holdout blinding,
 *      surgical patch staging, SHA-256 registry persistence, hard cap=5)
 *   3. Baseline Shadow Mirror (`ensureBaselineShadowMirror` idempotency, Slot 1
 *      protection, 2 challenger slots, `MAX_CONCURRENT_SHADOW = 3`, parity log)
 *   4. Scheduler Non-Blocking & Fault Isolation (`ENABLE_PHASE4_SHADOW_MODE`,
 *      500ms slow + throwing shadow hook -> live returns in < 25ms, 0 unhandled)
 *   5. Degraded Quote Resilience (missing/null `referenceQuote` handled cleanly)
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateStage2AbsoluteFloors,
  judgePreHoldoutScreening
} from '../src/validation/promotionJudge.js';
import {
  MAX_CONCURRENT_SHADOW,
  BASELINE_MIRROR_KEY,
  createStrategyRegistry,
  ensureBaselineShadowMirror,
  computeSourceSha256
} from '../src/evolution/strategyRegistry.js';
import { validateAndStageCandidate } from '../src/evolution/candidateValidationOrchestrator.js';
import {
  createShadowLedger,
  evaluateShadowCandidatesOnSnapshot
} from '../src/evolution/shadowModeRunner.js';
import { dispatchPhase4ShadowHook } from '../src/services/goldReportScheduler.js';
import { buildPortfolioMarketSnapshot } from '../src/core/marketSnapshotBuilder.js';
import {
  parseCliArgs,
  runEvolutionCycle
} from '../scripts/run_phase4_evolution_cycle.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
function ok(msg) {
  console.log(`  ✅ [PASS] ${msg}`);
  passed++;
}

function buildCompactFixtureDataset({ barCount = 900, startUtcMs = Date.UTC(2025, 6, 1, 0, 0, 0) } = {}) {
  const makePair = (basePrice, step, phaseOffset) => {
    const bars = [];
    let p = basePrice;
    let currMs = startUtcMs;
    for (let i = 0; i < barCount; i++) {
      let dow = new Date(currMs).getUTCDay();
      while (dow === 0 || dow === 6) {
        currMs += 3600 * 1000;
        dow = new Date(currMs).getUTCDay();
      }
      const macroSign = Math.sin((i + phaseOffset) / 65) >= 0 ? 1 : -1;
      const cyclePos = (i + phaseOffset) % 20;
      const mult = (cyclePos >= 15 && cyclePos <= 17) ? -0.6 : (cyclePos === 18 ? 1.4 : 0.55);
      const open = p;
      const close = Math.max(basePrice * 0.5, open + step * macroSign * mult);
      const wick = Math.abs(step) * 0.3;
      bars.push({
        time: new Date(currMs).toISOString(),
        open,
        high: Math.max(open, close) + wick,
        low: Math.min(open, close) - wick,
        close,
        volume: 2000
      });
      p = close;
      currMs += 3600 * 1000;
    }
    return bars;
  };
  return {
    exportedAt: '2026-01-01T00:00:00.000Z',
    years: 0.2,
    timeframe: 'H1',
    brokerServer: 'Mock-Fixture',
    realTickSpreadStats: {
      GBPUSD: { medianSpreadPips: 2.1, p95SpreadPips: 2.1 },
      EURUSD: { medianSpreadPips: 1.6, p95SpreadPips: 1.6 },
      NZDUSD: { medianSpreadPips: 2.5, p95SpreadPips: 2.5 },
      EURJPY: { medianSpreadPips: 3.2, p95SpreadPips: 3.2 }
    },
    candlesBySymbol: {
      GBPUSD: makePair(1.27, 0.001, 0),
      EURUSD: makePair(1.085, 0.0008, 3),
      NZDUSD: makePair(0.61, 0.0007, 6),
      EURJPY: makePair(162.5, 0.12, 9)
    }
  };
}

console.log('======================================================================');
console.log('🚀 PHASE 4B VERIFICATION — ABSOLUTE FLOORS • CLI • MIRROR • SCHEDULER');
console.log('======================================================================\n');

// ============================================================================
// 1. STAGE-2 ABSOLUTE FLOOR GATE (ZERO HOLDOUT CONSUMPTION ON "LOSES LESS")
// ============================================================================
console.log('1️⃣  Stage-2 Absolute Floor Gate (Prevents Negative-Baseline Holdout Burn)');
{
  const losingBaseline = {
    valid: true, astPassed: true, sandboxErrors: 0, riskViolationsCount: 0,
    strategy: { id: 'strat_regime_adaptive_2026', version: '1.0.0' },
    combinedOos: {
      totalTrades: 348, netR: -50.87, expectancyR: -0.15, profitFactor: 0.70,
      sharpeRatio: -2.11, sortinoRatio: -2.96, maxDrawdownPct: 34.42
    },
    stress2x: { survived: false, netR: -55.02, profitFactor: 0.51, killSwitchTrippedFolds: 4 },
    perturbation: { survivalCount: 0, totalRuns: 3, survivalPct: 0 }
  };

  // Candidate A: "loses less than baseline" (-5.00R vs -50.87R, PF 0.90 vs 0.70)
  const losesLessCand = {
    valid: true, astPassed: true, sandboxErrors: 0, riskViolationsCount: 0,
    strategy: { id: 'strat_loses_less', version: '1.0.1', hypothesis: 'Loses less than baseline' },
    folds: [
      { fold: 1, oosTrades: 20, oosMaxDrawdownPct: 1.5 },
      { fold: 2, oosTrades: 20, oosMaxDrawdownPct: 1.8 },
      { fold: 3, oosTrades: 20, oosMaxDrawdownPct: 1.2 },
      { fold: 4, oosTrades: 20, oosMaxDrawdownPct: 1.6 }
    ],
    worstFoldMaxDrawdownPct: 1.8,
    activeOosFolds: 4, profitableOosFolds: 3, profitableFoldRatio: 0.75,
    combinedOos: {
      totalTrades: 80, netR: -5.00, expectancyR: -0.06, profitFactor: 0.90,
      sharpeRatio: -0.35, sortinoRatio: -0.50, maxDrawdownPct: 3.10
    },
    stress2x: { survived: false, totalTrades: 80, netR: -11.2, profitFactor: 0.78, killSwitchTrippedFolds: 0 },
    perturbation: {
      survivalCount: 1, totalRuns: 3, survivalPct: 33.33,
      runs: [
        { scenario: 'SCORE_MINUS_1', positive: false, killSwitchTrippedFolds: 0 },
        { scenario: 'SCORE_PLUS_1', positive: true, killSwitchTrippedFolds: 0 },
        { scenario: 'BAR_JITTER_NOISE', positive: false, killSwitchTrippedFolds: 0 }
      ]
    }
  };

  const absRes = evaluateStage2AbsoluteFloors({ candidateReport: losesLessCand, baselineReport: losingBaseline });
  assert.strictEqual(absRes.passed, false, 'Candidate losing -5.00R MUST fail absolute floors');
  assert.ok(absRes.failureReasons.some((r) => r.startsWith('ABS_OOS_NET_R_POSITIVE')));
  assert.ok(absRes.failureReasons.some((r) => r.startsWith('ABS_OOS_PROFIT_FACTOR')));
  assert.ok(absRes.failureReasons.some((r) => r.startsWith('ABS_STRESS_2X_SURVIVAL')));
  assert.ok(absRes.failureReasons.some((r) => r.startsWith('ABS_PERTURBATION_2_OF_3')));

  const preJudge = judgePreHoldoutScreening({ candidateReport: losesLessCand, baselineReport: losingBaseline });
  assert.strictEqual(preJudge.verdict, 'REJECTED_STAGE2_ABSOLUTE_FLOOR');

  // Also test candidate with positive OOS (+8R, PF 1.35) BUT < 2/3 perturbations -> MUST fail absolute floor!
  const badPertCand = {
    ...losesLessCand,
    combinedOos: {
      totalTrades: 80, netR: 8.0, expectancyR: 0.10, profitFactor: 1.35,
      sharpeRatio: 1.2, sortinoRatio: 1.8, maxDrawdownPct: 2.4
    },
    stress2x: { survived: true, totalTrades: 80, netR: 3.2, profitFactor: 1.15, killSwitchTrippedFolds: 0 },
    perturbation: {
      survivalCount: 1, totalRuns: 3, survivalPct: 33.33,
      runs: [
        { scenario: 'SCORE_MINUS_1', positive: true, killSwitchTrippedFolds: 0 },
        { scenario: 'SCORE_PLUS_1', positive: false, killSwitchTrippedFolds: 1 },
        { scenario: 'BAR_JITTER_NOISE', positive: false, killSwitchTrippedFolds: 0 }
      ]
    }
  };
  assert.strictEqual(
    judgePreHoldoutScreening({ candidateReport: badPertCand, baselineReport: losingBaseline }).verdict,
    'REJECTED_STAGE2_ABSOLUTE_FLOOR'
  );

  // Full orchestrator verification: screeningStride=1 short-circuits as REJECTED_STAGE2_ABSOLUTE_FLOOR with 0 Holdout budget spent!
  const reg = createStrategyRegistry({ mode: 'memory', holdoutBudgetLimit: 10 });
  const fixture = buildCompactFixtureDataset({ barCount: 700 });
  const noopCand = `
    export const manifest = Object.freeze({ id:'strat_abs_floor_noop', version:'1.0.1', supportedSymbols:['GBPUSD'], warmupBars:60, createdBy:'TEST', hypothesis:'Fails absolute sample and R floor' });
    export function evaluateSnapshot() { return []; }
  `;
  const orchRes = await validateAndStageCandidate({
    candidateId: 'strat_abs_floor_noop',
    version: '1.0.1',
    candidateSource: noopCand,
    hypothesis: 'Candidate failing absolute floors at Stage 2 must never consume Holdout budget',
    changedDimensions: ['baseScorePenalty'],
    baselineReport: losingBaseline,
    candlesBySymbol: fixture,
    registry: reg,
    wfaOptions: { folds: 4, embargoBars: 60, holdoutRatio: 0.20, warmupBars: 100, alreadyUtc: true, enforceTradingHours: false },
    screeningStride: 1
  });
  assert.strictEqual(orchRes.finalState, 'REJECTED_STAGE2_ABSOLUTE_FLOOR');
  assert.strictEqual(orchRes.stageReached, 'STAGE_2_ABSOLUTE_FLOOR');
  assert.strictEqual(orchRes.holdoutEvaluated, false);
  assert.strictEqual(reg.getHoldoutBudgetStatus().usedInWindow, 0, 'Holdout budget MUST remain 0/10');
  ok('Stage-2 Absolute Floor Gate rejects losing/weak candidates as REJECTED_STAGE2_ABSOLUTE_FLOOR with 0 Holdout budget burned');
}

// ============================================================================
// 2. CLI RUNNER END-TO-END (--provider mock --dry-run)
// ============================================================================
console.log('\n2️⃣  CLI Runner End-to-End (--provider mock --dry-run + Surgical Patch Staging)');
{
  // Verify hard --max-candidates cap of 5
  const parsedCap = parseCliArgs(['--provider', 'mock', '--max-candidates', '99', '--dry-run']);
  assert.strictEqual(parsedCap.maxCandidates, 5, '--max-candidates hard capped at 5');
  assert.strictEqual(parsedCap.dryRun, true);
  assert.strictEqual(parsedCap.provider, 'mock');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teruna-p4b-cli-'));
  try {
    const fixture = buildCompactFixtureDataset({ barCount: 950 });
    const fixturePath = path.join(tmpDir, 'mt5_history_fixture.json');
    fs.writeFileSync(fixturePath, JSON.stringify(fixture), 'utf8');

    const baselineMockArtifact = {
      realTickSpreadStats: fixture.realTickSpreadStats,
      baselineReport: {
        valid: true,
        strategy: { id: 'strat_regime_adaptive_2026', version: '1.0.0', hypothesis: 'Baseline' },
        config: { folds: 4, embargoBars: 160, warmupBars: 220, holdoutStartIso: '2026-04-30T00:00:00.000Z' },
        fullInSample: { totalTrades: 50, netR: -4.0, expectancyR: -0.08, profitFactor: 0.85, maxDrawdownPct: 5.0 },
        folds: [
          { fold: 1, oosWindow: { start: '2025-09-01T00:00:00.000Z', end: '2025-11-01T00:00:00.000Z', bars: 200 }, oosTrades: 20, oosNetR: -2.0, oosExpectancyR: -0.1, oosProfitFactor: 0.8, oosMaxDrawdownPct: 4.0 }
        ],
        profitableFolds: '0/4',
        combinedOos: {
          totalTrades: 80, netR: -12.0, expectancyR: -0.15, profitFactor: 0.72,
          sharpeRatio: -1.5, sortinoRatio: -2.1, maxDrawdownPct: 8.5, byCluster: {}, bySymbol: {}, trades: []
        },
        stress2x: { scope: 'OOS_FOLDS_ONLY', totalTrades: 80, netR: -18.0, profitFactor: 0.6, survived: false, killSwitchTrippedFolds: 1 },
        perturbation: { scope: 'OOS_FOLDS_ONLY', survivalCount: 0, totalRuns: 3, survivalPct: 0, runs: [] }
      }
    };
    const baseCalPath = path.join(tmpDir, 'baseline_cal.json');
    fs.writeFileSync(baseCalPath, JSON.stringify(baselineMockArtifact), 'utf8');

    const regPath = path.join(tmpDir, 'evolution_registry.json');
    const stagingDir = path.join(tmpDir, 'staging');
    const baselineSrcBefore = fs.readFileSync(path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js'), 'utf8');
    const baselineShaBefore = computeSourceSha256(baselineSrcBefore);

    const cycleRes = await runEvolutionCycle({
      provider: 'mock',
      maxCandidates: 1,
      registryMode: 'file',
      registryPath: regPath,
      baselineCalibrationPath: baseCalPath,
      datasetPath: fixturePath,
      stagingDir,
      dryRun: true,
      screeningStride: 2,
      silent: true
    });

    assert.strictEqual(cycleRes.provider, 'mock');
    assert.strictEqual(cycleRes.results.length, 1);
    const c1 = cycleRes.results[0];
    assert.strictEqual(c1.generated, true);
    assert.ok(c1.stagingFilePath.startsWith(path.resolve(stagingDir)), 'Staged file strictly inside stagingDir');
    assert.ok(fs.existsSync(c1.stagingFilePath), 'Staged .strategy.js file exists on disk');
    assert.ok(fs.existsSync(regPath), 'Registry file persisted on disk');
    assert.notStrictEqual(c1.finalState, 'LIVE', 'Zero automated promotion to LIVE');

    // Verify locked baseline strategy file was NEVER modified
    const baselineShaAfter = computeSourceSha256(
      fs.readFileSync(path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js'), 'utf8')
    );
    assert.strictEqual(baselineShaAfter, baselineShaBefore, 'Locked baseline SHA-256 100% untouched');

    // Verify persisted registry contains SHA-256 + Baseline Shadow Mirror Slot 1
    const persisted = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    assert.ok(persisted.strategies[BASELINE_MIRROR_KEY]?.isBaselineMirror === true, 'Baseline Shadow Mirror registered in persisted ledger');
    assert.strictEqual(persisted.strategies[c1.strategyKey]?.sha256, c1.sha256, 'Candidate SHA-256 recorded cleanly');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  ok('CLI runner (--provider mock --dry-run) verified end-to-end (Holdout blinding, surgical patch staging, SHA-256 ledger, baseline untouched)');
}

// ============================================================================
// 3. BASELINE SHADOW MIRROR + SLOT ACCOUNTING + PARITY TELEMETRY
// ============================================================================
console.log('\n3️⃣  Baseline Shadow Mirror (Idempotency, Slot 1 Protection, & Mirror Parity)');
{
  const reg = createStrategyRegistry({ mode: 'memory', maxConcurrentShadow: MAX_CONCURRENT_SHADOW });

  // Idempotent calls (3x) reserve exactly 1 mirror slot, leaving 2 challenger slots
  const m1 = await ensureBaselineShadowMirror(reg);
  const m2 = await ensureBaselineShadowMirror(reg);
  const m3 = await ensureBaselineShadowMirror(reg);
  assert.strictEqual(m1.strategyKey, BASELINE_MIRROR_KEY);
  assert.strictEqual(m2.strategyKey, BASELINE_MIRROR_KEY);
  assert.strictEqual(m3.isBaselineMirror, true);
  assert.strictEqual(m3.role, 'SHADOW_MIRROR');

  let usage = reg.getShadowSlotUsage();
  assert.strictEqual(usage.activeTotal, 1);
  assert.strictEqual(usage.mirrorCount, 1);
  assert.strictEqual(usage.challengerCount, 0);
  assert.strictEqual(usage.remainingSlots, 2);

  // Add 2 LLM challengers -> fills 3/3 slots
  const stubCode = `export const manifest = Object.freeze({ id:'c', version:'1.0.0', supportedSymbols:['GBPUSD'], warmupBars:30, createdBy:'LLM', hypothesis:'Challenger test' }); export function evaluateSnapshot() { return []; }`;
  for (let i = 1; i <= 2; i++) {
    await reg.registerCandidate({
      id: `strat_challenger_${i}`, version: '1.0.0', sourceCode: stubCode,
      hypothesis: `Challenger #${i} testing shadow slot accounting`, changedDimensions: ['baseScorePenalty']
    });
    await reg.transitionState(`strat_challenger_${i}@1.0.0`, 'SHADOW');
  }
  usage = reg.getShadowSlotUsage();
  assert.strictEqual(usage.activeTotal, 3);
  assert.strictEqual(usage.mirrorCount, 1);
  assert.strictEqual(usage.challengerCount, 2);
  assert.strictEqual(usage.remainingSlots, 0);

  // 3rd challenger without eviction throws SHADOW_CAPACITY_FULL
  await reg.registerCandidate({
    id: 'strat_challenger_3', version: '1.0.0', sourceCode: stubCode,
    hypothesis: 'Challenger #3 exceeds cap without eviction', changedDimensions: ['baseScorePenalty']
  });
  let capHit = false;
  try {
    await reg.transitionState('strat_challenger_3@1.0.0', 'SHADOW');
  } catch (err) {
    capHit = err.code === 'SHADOW_CAPACITY_FULL';
  }
  assert.strictEqual(capHit, true);

  // With evictOldestShadow: true -> evicts oldest CHALLENGER, NEVER the Baseline Mirror!
  await reg.transitionState('strat_challenger_3@1.0.0', 'SHADOW', { evictOldestShadow: true });
  const activeKeys = reg.getActiveShadowStrategies().map((r) => r.strategyKey);
  assert.strictEqual(activeKeys.length, 3);
  assert.strictEqual(activeKeys[0], BASELINE_MIRROR_KEY, 'Baseline Shadow Mirror MUST stay protected in Slot 1');
  assert.strictEqual(reg.getStrategy('strat_challenger_1@1.0.0').state, 'RETIRED', 'Oldest challenger retired cleanly');
  ok('Baseline Shadow Mirror idempotency, Slot 1 protection, 2 challenger slots, & MAX_CONCURRENT_SHADOW=3 verified');
}

// ============================================================================
// 4. SCHEDULER NON-BLOCKING & FAULT ISOLATION PROOF (< 25ms LIVE RETURN)
// ============================================================================
console.log('\n4️⃣  Scheduler Non-Blocking Dispatch (< 25ms) & Zero Unhandled Rejections');
{
  let unhandledCount = 0;
  const onUnhandled = () => { unhandledCount++; };
  process.on('unhandledRejection', onUnhandled);

  try {
    const startMs = Date.UTC(2026, 10, 25, 10, 0, 0);
    const candles = Array.from({ length: 40 }, (_, i) => ({
      time: new Date(startMs + i * 3600000).toISOString(),
      open: 1.27 + i * 0.0005, high: 1.272 + i * 0.0005, low: 1.269 + i * 0.0005, close: 1.271 + i * 0.0005, volume: 1500
    }));
    const snap = buildPortfolioMarketSnapshot({
      slotUtcIso: candles[candles.length - 1].time,
      candlesBySymbol: { GBPUSD: { timeframe: 'H1', source: 'MT5_LIVE', candles } },
      dueSymbols: ['GBPUSD'],
      alreadyUtc: true,
      stripFormingBar: false
    });

    // 4a. Disabled by default (ENABLE_PHASE4_SHADOW_MODE !== 'true')
    let invokedWhenDisabled = false;
    const offRes = dispatchPhase4ShadowHook({
      snapshot: snap,
      liveWinners: [],
      slot: '2026-11-25T10:00',
      envOverride: 'false',
      shadowRunnerFn: async () => { invokedWhenDisabled = true; }
    });
    assert.strictEqual(offRes.dispatched, false);
    assert.strictEqual(offRes.reason, 'SHADOW_MODE_DISABLED');
    assert.strictEqual(invokedWhenDisabled, false);

    // 4b. Enabled with slow (500ms) + throwing shadow runner -> live callback MUST resolve in < 25ms!
    let shadowStarted = false;
    let shadowThrew = false;
    const t0 = Date.now();
    const liveCallback = async () => {
      const livePayload = { success: true, released: true, symbol: 'GBPUSD' };
      const hookRes = dispatchPhase4ShadowHook({
        snapshot: snap,
        liveWinners: [{ symbol: 'GBPUSD', direction: 'BUY' }],
        slot: '2026-11-25T10:00',
        envOverride: 'true',
        shadowRunnerFn: async () => {
          shadowStarted = true;
          await new Promise((r) => setTimeout(r, 500));
          shadowThrew = true;
          throw new Error('SIMULATED_500MS_SHADOW_FAILURE');
        }
      });
      assert.strictEqual(hookRes.dispatched, true);
      assert.strictEqual(hookRes.nonBlocking, true);
      return livePayload;
    };

    const liveOut = await liveCallback();
    const liveElapsedMs = Date.now() - t0;
    assert.strictEqual(liveOut.success, true);
    assert.ok(liveElapsedMs < 25, `Live scheduler callback MUST resolve in < 25ms (took ${liveElapsedMs}ms)`);

    // Wait 600ms to confirm detached rejection is cleanly swallowed with 0 unhandled rejections
    await new Promise((r) => setTimeout(r, 600));
    assert.strictEqual(shadowStarted, true, 'Detached shadow task did execute in background');
    assert.strictEqual(shadowThrew, true, 'Detached shadow task threw as simulated');
    assert.strictEqual(unhandledCount, 0, 'ZERO unhandled promise rejections leaked to process');
    ok(`Scheduler non-blocking hook verified (live resolved in ${liveElapsedMs}ms < 25ms while 500ms failing shadow isolated with 0 unhandled rejections)`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

// ============================================================================
// 5. DEGRADED QUOTE RESILIENCE + MIRROR PARITY RECORDING
// ============================================================================
console.log('\n5️⃣  Degraded Quote Resilience (Missing referenceQuote) & Mirror Parity Recording');
{
  const startMs = Date.UTC(2026, 10, 25, 10, 0, 0);
  const candles = Array.from({ length: 45 }, (_, i) => ({
    time: new Date(startMs + i * 3600000).toISOString(),
    open: 1.27 + i * 0.0005, high: 1.272 + i * 0.0005, low: 1.269 + i * 0.0005, close: 1.271 + i * 0.0005, volume: 1800
  }));

  // Snapshot with ZERO live quotes (simulates VPS MT5 bridge 500 auth outage!)
  const degradedSnap = buildPortfolioMarketSnapshot({
    slotUtcIso: candles[candles.length - 1].time,
    candlesBySymbol: { GBPUSD: { timeframe: 'H1', source: 'MT5_LIVE', candles } },
    quotesBySymbol: null,
    dueSymbols: ['GBPUSD'],
    alreadyUtc: true,
    stripFormingBar: false
  });
  assert.strictEqual(degradedSnap.instruments.GBPUSD.referenceQuote, null);

  const mirrorProbeCode = `
    export const manifest = Object.freeze({
      id: 'strat_regime_adaptive_2026', version: '1.0.0', supportedSymbols: ['GBPUSD'],
      warmupBars: 30, createdBy: 'HUMAN_BASELINE', hypothesis: 'Mirror parity + degraded quote probe'
    });
    export function evaluateSnapshot(snapshot) {
      const p = snapshot.instruments.GBPUSD.lastClosedPrice;
      return [{
        symbol: 'GBPUSD', direction: 'BUY', confidenceScore: 8, archetype: 'MIRROR_TEST',
        entryReferencePrice: p, stopLossPrice: p - 0.0040,
        takeProfitPrices: [p + 0.0036, p + 0.0076, p + 0.0120]
      }];
    }
  `;

  const ledger = createShadowLedger({ mode: 'memory' });
  const report = await evaluateShadowCandidatesOnSnapshot({
    snapshot: degradedSnap,
    activeShadows: [{
      strategyKey: BASELINE_MIRROR_KEY,
      sourceCode: mirrorProbeCode,
      isBaselineMirror: true,
      role: 'SHADOW_MIRROR'
    }],
    ledger,
    liveIntents: [{ symbol: 'GBPUSD', direction: 'BUY' }]
  });

  assert.strictEqual(report.results.length, 1);
  assert.strictEqual(report.results[0].ok, true, 'Missing referenceQuote MUST NOT crash shadow runner');
  assert.strictEqual(report.results[0].degradedQuoteBar, true, 'Degraded quote bar flagged cleanly');
  assert.strictEqual(report.results[0].openedCount, 1);

  const mirrorAcc = ledger.getStrategyAccount(BASELINE_MIRROR_KEY);
  assert.strictEqual(mirrorAcc.isBaselineMirror, true);
  assert.strictEqual(mirrorAcc.degradedQuoteCount, 1);
  assert.strictEqual(mirrorAcc.mirrorParityLog.length, 1);
  assert.strictEqual(mirrorAcc.mirrorParityLog[0].exactParity, true, 'Live vs Shadow Mirror exact parity recorded');
  assert.strictEqual(mirrorAcc.mirrorParityLog[0].degradedQuoteBar, true);
  assert.strictEqual(mirrorAcc.openPositions[0].entrySpreadSource, 'TYPICAL_FALLBACK');
  assert.strictEqual(mirrorAcc.openPositions[0].mirrorParity.directionMatch, true);
  ok('Degraded quote resilience (null referenceQuote -> TYPICAL_FALLBACK, 0 crash) & Baseline Mirror parity telemetry verified');
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed} PHASE 4B CLI, ABSOLUTE FLOOR, MIRROR, & SCHEDULER CHECKS PASSED!`);
console.log('======================================================================');
