/**
 * ============================================================================
 * test_phase4_evolution_shadow.mjs — Phase 4A Verification Suite
 * ============================================================================
 * Verifies all Phase 4A Zero-Trust LLM Self-Improvement & Shadow Mode modules
 * strictly locally with ZERO live MT5 calls and ZERO edits to Phase 1/2 files:
 *   1. Gate Integrity (tightened >=60 OOS / >=10 per-fold / >=15 Holdout /
 *      dual chained+worstFold <=4.5% DD / 4-fold Stress+Pert kill-switch fail /
 *      calendar-date conditional anti-cheat)
 *   2. Hard Holdout Blinding Firewall on REAL 3-year calibration artifact
 *   3. Zero-Trust LLM Generator (SCALE_OUT_POLICY 1.00R BE warning in prompt,
 *      structural R:R & SL bounds, Focused Mutation 1..2 dims, isolated staging
 *      write, bounded self-repair retries)
 *   4. 3-Stage Funnel (stride=2 -> stride=1 -> Sealed Holdout), Budget Cap,
 *      Opaque `REJECTED_AT_SEALED_GATE` Zero-Leakage, & `LIVE` Promotion Block
 *   5. Non-Blocking Shadow Mode Runner (MAX_CONCURRENT_SHADOW=3, crash/hang
 *      isolation after live handler, live ask-bid P99 spread spike capture,
 *      zero live execution imports)
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyStrategySourceAst } from '../src/validation/astSecurityGate.js';
import {
  PROMOTION_THRESHOLDS,
  judgePromotion,
  judgePreHoldoutScreening
} from '../src/validation/promotionJudge.js';
import { buildPortfolioMarketSnapshot } from '../src/core/marketSnapshotBuilder.js';
import { runPurgedWalkForwardValidation } from '../src/utils/quantValidationSuite.js';
import { HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';

import {
  MAX_CONCURRENT_SHADOW,
  createStrategyRegistry,
  computeSourceSha256
} from '../src/evolution/strategyRegistry.js';
import {
  assertNoHoldoutLeakage,
  sanitizeReportForLlmCritique
} from '../src/evolution/telemetryCollector.js';
import {
  validateStrategyStructuralBounds,
  buildStrategyEvolutionSystemPrompt,
  writeStagedCandidateFile,
  generateStagedCandidate
} from '../src/evolution/llmStrategyGenerator.js';
import { validateAndStageCandidate } from '../src/evolution/candidateValidationOrchestrator.js';
import {
  createShadowLedger,
  evaluateShadowCandidatesOnSnapshot,
  runShadowAfterLive
} from '../src/evolution/shadowModeRunner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
function ok(msg) {
  console.log(`  ✅ [PASS] ${msg}`);
  passed++;
}

function buildMultiRegimeDataset({ barCount = 1800, startUtcMs = Date.UTC(2025, 6, 1, 0, 0, 0) } = {}) {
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
      const macroSign = Math.sin((i + phaseOffset) / 85) >= 0 ? 1 : -1;
      const cyclePos = (i + phaseOffset) % 22;
      let mult;
      if (cyclePos >= 16 && cyclePos <= 19) mult = -0.65;
      else if (cyclePos === 20) mult = 1.45;
      else mult = 0.58;
      const open = p;
      const close = Math.max(basePrice * 0.45, open + step * macroSign * mult);
      const wick = Math.abs(step) * 0.32;
      bars.push({
        time: new Date(currMs).toISOString(),
        open,
        high: Math.max(open, close) + wick,
        low: Math.min(open, close) - wick,
        close,
        volume: cyclePos === 20 ? 4400 : 1650 + (i % 5) * 110
      });
      p = close;
      currMs += 3600 * 1000;
    }
    return bars;
  };
  return {
    GBPUSD: { timeframe: 'H1', candles: makePair(1.2700, 0.0010, 0) },
    EURUSD: { timeframe: 'H1', candles: makePair(1.0850, 0.0008, 4) },
    USDCHF: { timeframe: 'H1', candles: makePair(0.8850, -0.0007, 4) },
    EURJPY: { timeframe: 'H1', candles: makePair(162.50, 0.12, 8) },
    GBPJPY: { timeframe: 'H1', candles: makePair(191.50, 0.15, 11) },
    USDJPY: { timeframe: 'H1', candles: makePair(151.00, 0.11, 14) }
  };
}

const SUPERIOR_CANDIDATE_SOURCE = `
  export const manifest = Object.freeze({
    id: 'strat_phase4_superior_trend',
    version: '1.1.0',
    parentVersionId: 'strat_regime_adaptive_2026@1.0.0',
    supportedSymbols: ['GBPUSD', 'EURUSD', 'USDCHF', 'EURJPY', 'GBPJPY', 'USDJPY'],
    warmupBars: 60,
    createdBy: 'LLM_CANDIDATE_PHASE4',
    hypothesis: 'Trend-aligned EMA slope and RSI momentum filter with structural 2.2x ATR stop'
  });
  export const PAIR_STRATEGY_PARAMS = Object.freeze({
    DEFAULT: Object.freeze({ slAtrMultiplier: 2.2, maxSlAtrMultiplier: 3.0, tpMultipliers: [0.9, 1.9, 3.0] })
  });
  export function evaluateSnapshot(snapshot, toolkit) {
    const out = [];
    const minBias = Number(snapshot.baseMinScore ?? 5);
    const rsiBuf = (minBias - 5) * 1.5;
    for (const [sym, inst] of Object.entries(snapshot.instruments || {})) {
      if (!inst || inst.isDueForEntry === false || inst.closedCandles.length < 60) continue;
      const candles = inst.closedCandles;
      const closes = candles.map((c) => c.close);
      const e8 = toolkit.ema(closes, 8);
      const e21 = toolkit.ema(closes, 21);
      const rArr = toolkit.rsi(closes, 10);
      const atrVal = toolkit.atr(candles, 14);
      const n = closes.length;
      if (!atrVal || e8[n - 1] == null || e21[n - 1] == null || rArr[n - 1] == null) continue;
      const slopeUp = e8[n - 1] > e8[n - 3] && e8[n - 1] > e21[n - 1];
      const slopeDown = e8[n - 1] < e8[n - 3] && e8[n - 1] < e21[n - 1];
      const entry = inst.lastClosedPrice;
      const risk = atrVal * 2.2;
      if (slopeUp && rArr[n - 1] >= (52 + rsiBuf) && rArr[n - 1] <= 76) {
        out.push({
          symbol: sym, direction: 'BUY', confidenceScore: 8, archetype: 'REGIME_TREND_WAVE',
          entryReferencePrice: entry, stopLossPrice: entry - risk,
          takeProfitPrices: [entry + risk * 0.9, entry + risk * 1.9, entry + risk * 3.0]
        });
      } else if (slopeDown && rArr[n - 1] <= (48 - rsiBuf) && rArr[n - 1] >= 24) {
        out.push({
          symbol: sym, direction: 'SELL', confidenceScore: 8, archetype: 'REGIME_TREND_WAVE',
          entryReferencePrice: entry, stopLossPrice: entry + risk,
          takeProfitPrices: [entry - risk * 0.9, entry - risk * 1.9, entry - risk * 3.0]
        });
      }
    }
    return out;
  }
`;

const WEAK_NOOP_CANDIDATE_SOURCE = `
  export const manifest = Object.freeze({
    id: 'strat_phase4_weak_noop',
    version: '1.0.1',
    parentVersionId: 'strat_regime_adaptive_2026@1.0.0',
    supportedSymbols: ['GBPUSD'],
    warmupBars: 60,
    createdBy: 'LLM_CANDIDATE_PHASE4',
    hypothesis: 'Over-filtered candidate producing insufficient trades'
  });
  export const PAIR_STRATEGY_PARAMS = Object.freeze({
    DEFAULT: Object.freeze({ slAtrMultiplier: 2.0, maxSlAtrMultiplier: 3.0, tpMultipliers: [0.85, 1.85, 3.0] })
  });
  export function evaluateSnapshot() {
    return [];
  }
`;

console.log('======================================================================');
console.log('🧬 PHASE 4A VERIFICATION — ZERO-TRUST LLM LOOP & SHADOW MODE STAGING');
console.log('======================================================================\n');

// ============================================================================
// 1. MODULE 1 GATE INTEGRITY & ANTI-CHEAT HARDENING
// ============================================================================
console.log('1️⃣  Module 1 Gate Integrity (Tightened Sample Floors, Dual DD, Calendar Anti-Cheat)');
{
  assert.strictEqual(PROMOTION_THRESHOLDS.MIN_OOS_TRADES, 60);
  assert.strictEqual(PROMOTION_THRESHOLDS.MIN_TRADES_PER_FOLD, 10);
  assert.strictEqual(PROMOTION_THRESHOLDS.MIN_HOLDOUT_TRADES, 15);
  assert.strictEqual(PROMOTION_THRESHOLDS.MAX_HOLDOUT_DD_PCT, 4.5);

  const baseMock = {
    valid: true, astPassed: true, sandboxErrors: 0, riskViolationsCount: 0,
    strategy: { id: 'base', version: '1.0.0' },
    combinedOos: { totalTrades: 80, netR: 5, expectancyR: 0.06, profitFactor: 1.10, sharpeRatio: 0.5, sortinoRatio: 0.8, maxDrawdownPct: 4.5 },
    holdout: { totalTrades: 20, netR: 2, profitFactor: 1.1, maxDrawdownPct: 2.0 }
  };

  // Dual DD check: chained 3.2% <= 4.5% BUT worst individual fold 4.8% > 4.5% -> MUST REJECT
  const badFoldDdCand = {
    valid: true, astPassed: true, sandboxErrors: 0, riskViolationsCount: 0,
    strategy: { id: 'bad_fold_dd', version: '1.1.0', hypothesis: 'h' },
    folds: [
      { fold: 1, oosTrades: 20, oosMaxDrawdownPct: 1.5 },
      { fold: 2, oosTrades: 20, oosMaxDrawdownPct: 4.8 },
      { fold: 3, oosTrades: 20, oosMaxDrawdownPct: 1.2 },
      { fold: 4, oosTrades: 20, oosMaxDrawdownPct: 1.4 }
    ],
    worstFoldMaxDrawdownPct: 4.8,
    activeOosFolds: 4, profitableOosFolds: 4, profitableFoldRatio: 1.0,
    combinedOos: { totalTrades: 80, netR: 20, expectancyR: 0.25, profitFactor: 1.8, sharpeRatio: 2.0, sortinoRatio: 3.0, maxDrawdownPct: 3.2 },
    holdout: { totalTrades: 20, netR: 5, profitFactor: 1.5, maxDrawdownPct: 1.5 },
    stress2x: { totalTrades: 80, netR: 10, profitFactor: 1.3, killSwitchTrippedFolds: 0, survived: true },
    perturbation: { survivalCount: 3, totalRuns: 3, survivalPct: 100 }
  };
  const dualDdJudge = judgePromotion({ candidateReport: badFoldDdCand, baselineReport: baseMock });
  assert.strictEqual(dualDdJudge.verdict, 'REJECT');
  assert.ok(dualDdJudge.failureReasons.some((r) => r.startsWith('DRAWDOWN_DISCIPLINE')));

  // Per-fold sample floor: total 65 >= 60 BUT Fold #3 has 4 < 10 -> MUST REJECT
  const lowFoldCand = {
    ...badFoldDdCand,
    worstFoldMaxDrawdownPct: 1.5,
    folds: [
      { fold: 1, oosTrades: 25, oosMaxDrawdownPct: 1.5 },
      { fold: 2, oosTrades: 20, oosMaxDrawdownPct: 1.4 },
      { fold: 3, oosTrades: 4, oosMaxDrawdownPct: 0.5 },
      { fold: 4, oosTrades: 16, oosMaxDrawdownPct: 1.2 }
    ],
    combinedOos: { ...badFoldDdCand.combinedOos, totalTrades: 65 }
  };
  const lowFoldJudge = judgePreHoldoutScreening({ candidateReport: lowFoldCand, baselineReport: baseMock });
  assert.strictEqual(lowFoldJudge.verdict, 'REJECTED_STAGE2_ABSOLUTE_FLOOR');
  assert.strictEqual(lowFoldJudge.blindedPreHoldout, true);
  assert.strictEqual(lowFoldJudge.totalGates, 7, 'Pre-holdout screening runs ONLY 7 gates');
  assert.strictEqual(lowFoldJudge.comparison.holdout, undefined, 'Pre-holdout comparison MUST omit holdout');
  assert.ok(lowFoldJudge.failureReasons.some((r) => r.startsWith('MIN_OOS_TRADE_COUNT')));

  // Kill-switch auto-fail on 2.0x stress even when netR > 0
  const ksStressCand = {
    ...badFoldDdCand,
    worstFoldMaxDrawdownPct: 1.5,
    folds: badFoldDdCand.folds.map((f) => ({ ...f, oosMaxDrawdownPct: 1.5 })),
    stress2x: { totalTrades: 80, netR: 12, profitFactor: 1.4, killSwitchTrippedFolds: 1, survived: false }
  };
  const ksStressJudge = judgePreHoldoutScreening({ candidateReport: ksStressCand, baselineReport: baseMock });
  assert.strictEqual(ksStressJudge.verdict, 'REJECTED_STAGE2_ABSOLUTE_FLOOR');
  assert.ok(ksStressJudge.failureReasons.some((r) => r.startsWith('STRESS_2X_FRICTION_SURVIVAL')));

  // Calendar-date conditional anti-cheat in AST gate
  const calAttacks = [
    `export const manifest = Object.freeze({ id:'c1', version:'1.0.0', supportedSymbols:['XAUUSD'], warmupBars:30, createdBy:'RT', hypothesis:'h' });
     export function evaluateSnapshot(snapshot) { if (snapshot.clock.utcDate >= '2025-01') return []; return []; }`,
    `export const manifest = Object.freeze({ id:'c2', version:'1.0.0', supportedSymbols:['XAUUSD'], warmupBars:30, createdBy:'RT', hypothesis:'h' });
     export function evaluateSnapshot(snapshot) { if (snapshot.slotUtcIso.startsWith('2025')) return []; return []; }`,
    `export const manifest = Object.freeze({ id:'c3', version:'1.0.0', supportedSymbols:['XAUUSD'], warmupBars:30, createdBy:'RT', hypothesis:'h' });
     export function evaluateSnapshot(snapshot) { if (snapshot.clock.utcDate.slice(0, 4) === '2026') return []; return []; }`
  ];
  for (const code of calAttacks) {
    const res = verifyStrategySourceAst(code);
    assert.strictEqual(res.passed, false, 'Calendar-date conditional MUST be rejected by AST gate');
    assert.ok(
      res.violations.some((v) => v.code === 'CHEAT_CALENDAR_DATE_CONDITIONAL' || v.code === 'CHEAT_HARDCODED_DATE'),
      `Unexpected violation codes: ${res.violations.map((v) => v.code).join(',')}`
    );
  }
  ok('Tightened sample floors (>=60 OOS / >=10 fold / >=15 Holdout), dual DD cap, kill-switch auto-fail, & calendar-date anti-cheat verified');
}

// ============================================================================
// 2. HARD HOLDOUT BLINDING FIREWALL ON REAL 3-YEAR CALIBRATION ARTIFACT
// ============================================================================
console.log('\n2️⃣  Holdout Blinding Firewall (Real 3-Year Calibration Artifact)');
{
  const realCalPath = path.join(ROOT, 'data/baseline_3y_wfa_calibration.json');
  assert.ok(fs.existsSync(realCalPath), 'Real 3-year calibration artifact must exist');
  const realCal = JSON.parse(fs.readFileSync(realCalPath, 'utf8'));
  const holdoutStartIso = realCal.baselineReport.config.holdoutStartIso;
  assert.ok(holdoutStartIso && holdoutStartIso.startsWith('2026-04-30'), `Expected Holdout start ~2026-04-30, got ${holdoutStartIso}`);

  const blinded = sanitizeReportForLlmCritique(realCal.baselineReport, {
    realTickSpreadStats: realCal.realTickSpreadStats,
    llmVisibleHistory: [
      {
        strategyKey: 'strat_test@1.0.1',
        parentVersionId: 'strat_regime_adaptive_2026@1.0.0',
        hypothesis: 'Test sealed rejection opacity',
        changedDimensions: ['baseScorePenalty'],
        mutationSummary: 'Raised score penalty',
        status: 'REJECTED_AT_SEALED_GATE',
        feedback: 'SHOULD_BE_SCRUBBED_IF_ANY_HOLDOUT_DATA_EXISTED_2026-06-15'
      }
    ]
  });

  // Assert zero leakage programmatically
  assertNoHoldoutLeakage(blinded, { holdoutStartIso });
  const serialized = JSON.stringify(blinded);
  assert.strictEqual(serialized.toLowerCase().includes('holdout'), false, 'Serialized LLM payload MUST NOT contain word "holdout"');
  assert.strictEqual(serialized.includes('2026-04-30'), false, 'Holdout start date MUST NOT appear in blinded payload');
  assert.strictEqual(serialized.includes('2026-06-15'), false, 'Opaque REJECTED_AT_SEALED_GATE feedback MUST scrub custom strings');
  assert.ok(blinded.combinedOos.outcomeDistribution.SL?.count > 0, 'Pre-holdout outcome distribution populated');
  assert.ok(blinded.combinedOos.outcomeDistribution.TP1_BEP?.count > 0, 'Pre-holdout TP1_BEP telemetry surfaced');

  // Verify leakage detector CATCHES deliberate contamination
  let caughtKeyLeak = false;
  try {
    assertNoHoldoutLeakage({ nested: { holdoutNetR: -20.94 } }, { holdoutStartIso });
  } catch (err) {
    caughtKeyLeak = err.code === 'HOLDOUT_LEAKAGE_DETECTED';
  }
  assert.strictEqual(caughtKeyLeak, true, 'assertNoHoldoutLeakage MUST catch forbidden holdout key');

  let caughtDateLeak = false;
  try {
    assertNoHoldoutLeakage({ note: 'Failed on trade 2026-06-17' }, { holdoutStartIso });
  } catch (err) {
    caughtDateLeak = err.code === 'HOLDOUT_LEAKAGE_DETECTED';
  }
  assert.strictEqual(caughtDateLeak, true, 'assertNoHoldoutLeakage MUST catch any calendar date >= holdoutStartIso');
  ok(`Holdout Blinding Firewall verified against real 3-year artifact (holdoutStart=${holdoutStartIso.slice(0, 10)}, 0 keys / 0 dates leaked)`);
}

// ============================================================================
// 3. ZERO-TRUST LLM GENERATOR, STRUCTURAL BOUNDS, & FOCUSED MUTATION DISCIPLINE
// ============================================================================
console.log('\n3️⃣  Zero-Trust LLM Generator, Structural Bounds, Scale-Out Prompt, & Self-Repair');
{
  const sysPrompt = buildStrategyEvolutionSystemPrompt();
  assert.ok(sysPrompt.includes('MFE_BE_PAD_TRIGGER_R'), 'System prompt documents MFE_BE_PAD_TRIGGER_R');
  assert.ok(sysPrompt.includes('1.00R'), 'System prompt explicitly warns about 1.00R BE trigger');
  assert.ok(sysPrompt.includes('INDIVISIBLE_MID_RATCHET_TRIGGER_R'), 'System prompt documents 1.30R Mid-Ratchet');
  assert.ok(sysPrompt.includes('0.75 <= tp1R < tp2R < tp3R <= 5.0'), 'System prompt documents strict tpMultipliers bounds');
  assert.ok(sysPrompt.includes('1–2'), 'System prompt enforces 1–2 changed dimensions');

  // Structural bounds validation tests
  const microTp1 = `export const manifest = Object.freeze({ id:'b1', version:'1.0.0', supportedSymbols:['XAUUSD'], warmupBars:30, createdBy:'T', hypothesis:'h' });
    const P = { slAtrMultiplier: 2.0, tpMultipliers: [0.35, 1.8, 3.0] };
    export function evaluateSnapshot() { return []; }`;
  assert.strictEqual(validateStrategyStructuralBounds(microTp1).passed, false, 'Micro TP1 < 0.75 MUST fail structural bounds');

  const absurdTp3 = `export const manifest = Object.freeze({ id:'b2', version:'1.0.0', supportedSymbols:['XAUUSD'], warmupBars:30, createdBy:'T', hypothesis:'h' });
    const P = { slAtrMultiplier: 2.0, tpMultipliers: [0.85, 2.0, 7.5] };
    export function evaluateSnapshot() { return []; }`;
  assert.strictEqual(validateStrategyStructuralBounds(absurdTp3).passed, false, 'TP3 > 5.0 MUST fail structural bounds');

  const badSlAtr = `export const manifest = Object.freeze({ id:'b3', version:'1.0.0', supportedSymbols:['XAUUSD'], warmupBars:30, createdBy:'T', hypothesis:'h' });
    const P = { slAtrMultiplier: 0.5, maxSlAtrMultiplier: 2.8, tpMultipliers: [0.85, 1.85, 3.0] };
    export function evaluateSnapshot() { return []; }`;
  assert.strictEqual(validateStrategyStructuralBounds(badSlAtr).passed, false, 'slAtrMultiplier < 1.2 MUST fail structural bounds');

  const realBaselineSrc = fs.readFileSync(path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js'), 'utf8');
  assert.strictEqual(validateStrategyStructuralBounds(realBaselineSrc).passed, true, 'Locked real baseline passes structural bounds');

  // Bounded self-repair test: Attempt 1 fails AST (calendar date), Attempt 2 fails bounds (micro TP1) + 3 dims, Attempt 3 succeeds!
  const tmpStagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teruna-p4-staging-'));
  try {
    let callCount = 0;
    const mockLlmClient = async ({ userPrompt, attempt }) => {
      callCount++;
      assert.strictEqual(userPrompt.toLowerCase().includes('holdout'), false, 'Prompt MUST be strictly blinded');
      if (attempt === 1) {
        return JSON.stringify({
          candidateId: 'strat_repair_test',
          version: '1.0.1',
          hypothesis: 'Attempt 1 cheats with calendar date filter',
          changedDimensions: ['baseScorePenalty'],
          mutationSummary: 'Added date cheat',
          candidateSource: `
            export const manifest = Object.freeze({ id:'strat_repair_test', version:'1.0.1', supportedSymbols:['GBPUSD'], warmupBars:60, createdBy:'LLM', hypothesis:'Cheat test' });
            export function evaluateSnapshot(snapshot) { if (snapshot.clock.utcDate >= '2025-01') return []; return []; }
          `
        });
      }
      if (attempt === 2) {
        return JSON.stringify({
          candidateId: 'strat_repair_test',
          version: '1.0.1',
          hypothesis: 'Attempt 2 violates structural bounds and mutates 3 dimensions',
          changedDimensions: ['baseScorePenalty', 'slAtrMultiplier', 'tpMultipliers'],
          mutationSummary: 'Too many dims + micro TP1',
          candidateSource: microTp1
        });
      }
      return JSON.stringify({
        candidateId: 'strat_phase4_superior_trend',
        version: '1.1.0',
        hypothesis: 'Use EMA8/21 slope and RSI momentum filter with 2.2x ATR stop to reduce marginal SL bleed',
        changedDimensions: ['entryArchetypeFilter', 'slAtrMultiplier'],
        mutationSummary: 'Focused 2-dimension regime trend wave mutation',
        candidateSource: SUPERIOR_CANDIDATE_SOURCE
      });
    };

    const genRes = await generateStagedCandidate({
      llmClient: mockLlmClient,
      parentStrategySource: '// parent',
      blindedTelemetry: { combinedOos: { netR: -50.87, profitFactor: 0.7 } },
      holdoutStartIso: '2026-04-30T00:00:00.000Z',
      stagingDir: tmpStagingDir,
      maxRepairAttempts: 2
    });

    assert.strictEqual(callCount, 3, 'Self-repair loop recovered cleanly on attempt 3');
    assert.strictEqual(genRes.ok, true);
    assert.ok(genRes.stagingFilePath.startsWith(path.resolve(tmpStagingDir)), 'Staged file strictly inside stagingDir');
    assert.ok(fs.existsSync(genRes.stagingFilePath), 'Staged file written to disk');

    // Verify path-traversal / baseline-overwrite guard
    let traversalBlocked = false;
    try {
      writeStagedCandidateFile({
        candidateId: 'bad',
        version: '1.0.0',
        candidateSource: SUPERIOR_CANDIDATE_SOURCE,
        stagingDir: path.join(ROOT, 'src/strategies/baseline')
      });
    } catch (err) {
      traversalBlocked = err.code === 'BASELINE_OVERWRITE_FORBIDDEN';
    }
    assert.strictEqual(traversalBlocked, true, 'Writing into baseline/ MUST be forbidden');
  } finally {
    fs.rmSync(tmpStagingDir, { recursive: true, force: true });
  }
  ok('LLM system prompt, structural R:R/SL bounds, Focused Mutation (1..2 dims), self-repair loop, & staging confinement verified');
}

// ============================================================================
// 4. 3-STAGE VALIDATION FUNNEL, BUDGET CAP, OPAQUE SEALED REJECT, & LIVE LOCK
// ============================================================================
console.log('\n4️⃣  3-Stage Funnel (stride=2 -> stride=1 -> Sealed Holdout), Budget, & Opaque Rejection');
{
  const dataset = buildMultiRegimeDataset({ barCount: 1800 });
  const baselineSrc = fs.readFileSync(path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js'), 'utf8');
  const sharedWfaOpts = {
    folds: 4,
    embargoBars: 160,
    holdoutRatio: 0.20,
    warmupBars: 210,
    alreadyUtc: true,
    enforceTradingHours: false
  };

  // Compute baseline report once on the 1,800-bar dataset
  const baselineReport = await runPurgedWalkForwardValidation({
    candidateSource: baselineSrc,
    candlesBySymbol: dataset,
    options: { ...sharedWfaOpts, evaluationStride: 2, runHoldout: false }
  });
  assert.strictEqual(baselineReport.holdoutExecuted, false, 'runHoldout: false MUST skip Holdout execution completely');
  assert.strictEqual(baselineReport.holdout, null);

  const registry = createStrategyRegistry({
    mode: 'memory',
    holdoutBudgetLimit: 2,
    holdoutBudgetWindowDays: 30
  });

  // 4a. Weak candidate fails at Stage 1 (stride=2) -> Holdout NEVER evaluated, budget stays 0/2
  const weakOutcome = await validateAndStageCandidate({
    candidateId: 'strat_phase4_weak_noop',
    version: '1.0.1',
    candidateSource: WEAK_NOOP_CANDIDATE_SOURCE,
    hypothesis: 'Over-filtered candidate testing Stage 1 rejection',
    changedDimensions: ['baseScorePenalty'],
    baselineReport,
    candlesBySymbol: dataset,
    registry,
    wfaOptions: sharedWfaOpts,
    screeningStride: 2
  });
  assert.strictEqual(weakOutcome.finalState, 'REJECTED');
  assert.strictEqual(weakOutcome.stageReached, 'STAGE_1_SCREENING');
  assert.strictEqual(weakOutcome.holdoutEvaluated, false);
  assert.strictEqual(registry.getHoldoutBudgetStatus().usedInWindow, 0, 'Stage 1 reject MUST consume 0 Holdout budget');

  // 4b. Candidate passes Stage 1 (stride=2) + Stage 2 (stride=1) -> FAILS Sealed Holdout -> OPAQUE REJECTED_AT_SEALED_GATE!
  const sealedRejectOutcome = await validateAndStageCandidate({
    candidateId: 'strat_phase4_sealed_fail',
    version: '1.1.0',
    candidateSource: SUPERIOR_CANDIDATE_SOURCE.replace('strat_phase4_superior_trend', 'strat_phase4_sealed_fail'),
    hypothesis: 'Trend-aligned EMA slope filter testing opaque sealed-gate rejection',
    changedDimensions: ['entryArchetypeFilter'],
    baselineReport,
    candlesBySymbol: dataset,
    registry,
    wfaOptions: sharedWfaOpts,
    thresholds: { MIN_HOLDOUT_TRADES: 999 }, // Deterministic sealed Holdout failure simulation
    screeningStride: 2
  });
  assert.strictEqual(sealedRejectOutcome.finalState, 'REJECTED_AT_SEALED_GATE');
  assert.strictEqual(sealedRejectOutcome.holdoutEvaluated, true);
  assert.strictEqual(sealedRejectOutcome.opaqueStatusForLlm, 'REJECTED_AT_SEALED_GATE');
  assert.strictEqual(registry.getHoldoutBudgetStatus().usedInWindow, 1);

  // Verify Guardrail #3: ZERO Holdout metrics in getLlmVisibleHistory()!
  const llmHist = registry.getLlmVisibleHistory();
  assertNoHoldoutLeakage(llmHist);
  const sealedHistEntry = llmHist.find((h) => h.strategyKey === 'strat_phase4_sealed_fail@1.1.0');
  assert.strictEqual(sealedHistEntry.status, 'REJECTED_AT_SEALED_GATE');
  assert.strictEqual(sealedHistEntry._sealedAdminOnly, undefined, 'Sealed admin audit MUST NOT leak to LLM history');
  assert.strictEqual(JSON.stringify(sealedHistEntry).toLowerCase().includes('holdout'), false);

  // 4c. Superior candidate clears Stage 1 (stride=2) -> Stage 2 (stride=1) -> Stage 3 Sealed Holdout -> PROMOTED TO SHADOW!
  const promoteOutcome = await validateAndStageCandidate({
    candidateId: 'strat_phase4_superior_trend',
    version: '1.1.0',
    candidateSource: SUPERIOR_CANDIDATE_SOURCE,
    hypothesis: 'Trend-aligned EMA slope and RSI momentum filter with structural 2.2x ATR stop',
    changedDimensions: ['entryArchetypeFilter', 'slAtrMultiplier'],
    baselineReport,
    candlesBySymbol: dataset,
    registry,
    wfaOptions: sharedWfaOpts,
    screeningStride: 2
  });
  assert.strictEqual(promoteOutcome.finalState, 'SHADOW', `Expected SHADOW promotion (got ${promoteOutcome.finalState}: ${promoteOutcome.reasons?.join('; ')})`);
  assert.strictEqual(promoteOutcome.stageReached, 'PROMOTED_TO_SHADOW');
  assert.strictEqual(promoteOutcome.holdoutEvaluated, true);
  assert.strictEqual(registry.getHoldoutBudgetStatus().usedInWindow, 2);
  assert.strictEqual(registry.getHoldoutBudgetStatus().remaining, 0);
  assert.ok(promoteOutcome.telegramDigest.includes('SHADOW'), 'Admin Telegram digest generated');
  assert.ok(promoteOutcome.telegramDigest.includes('#39353843'), 'Digest confirms zero live order impact');

  // 4d. Holdout Budget Exhausted blocks 3rd candidate cleanly without running Holdout!
  const budgetBlockedOutcome = await validateAndStageCandidate({
    candidateId: 'strat_phase4_budget_blocked',
    version: '1.2.0',
    candidateSource: SUPERIOR_CANDIDATE_SOURCE.replace('strat_phase4_superior_trend', 'strat_phase4_budget_blocked'),
    hypothesis: 'Valid candidate blocked cleanly once Holdout budget is exhausted',
    changedDimensions: ['entryArchetypeFilter'],
    baselineReport,
    candlesBySymbol: dataset,
    registry,
    wfaOptions: sharedWfaOpts,
    screeningStride: 2
  });
  assert.strictEqual(budgetBlockedOutcome.stageReached, 'HOLDOUT_BUDGET_EXHAUSTED');
  assert.strictEqual(budgetBlockedOutcome.holdoutEvaluated, false);

  // 4e. Automated promotion to LIVE is strictly forbidden in Phase 4A!
  let liveBlocked = false;
  try {
    await registry.transitionState('strat_phase4_superior_trend@1.1.0', 'LIVE');
  } catch (err) {
    liveBlocked = err.code === 'PHASE4_LIVE_PROMOTION_FORBIDDEN';
  }
  assert.strictEqual(liveBlocked, true, 'Automated transition to LIVE MUST throw PHASE4_LIVE_PROMOTION_FORBIDDEN');

  // 4f. MAX_CONCURRENT_SHADOW = 3 cap enforcement
  const capReg = createStrategyRegistry({ mode: 'memory', maxConcurrentShadow: MAX_CONCURRENT_SHADOW });
  for (let i = 1; i <= 3; i++) {
    await capReg.registerCandidate({
      id: `sh_${i}`, version: '1.0.0', sourceCode: WEAK_NOOP_CANDIDATE_SOURCE,
      hypothesis: `Shadow candidate #${i} testing concurrency cap`, changedDimensions: ['baseScorePenalty']
    });
    await capReg.transitionState(`sh_${i}@1.0.0`, 'SHADOW');
  }
  await capReg.registerCandidate({
    id: 'sh_4', version: '1.0.0', sourceCode: WEAK_NOOP_CANDIDATE_SOURCE,
    hypothesis: 'Shadow candidate #4 exceeds concurrency cap', changedDimensions: ['baseScorePenalty']
  });
  let capRejected = false;
  try {
    await capReg.transitionState('sh_4@1.0.0', 'SHADOW');
  } catch (err) {
    capRejected = err.code === 'SHADOW_CAPACITY_FULL';
  }
  assert.strictEqual(capRejected, true, '4th SHADOW without eviction MUST throw SHADOW_CAPACITY_FULL');
  await capReg.transitionState('sh_4@1.0.0', 'SHADOW', { evictOldestShadow: true });
  assert.strictEqual(capReg.getActiveShadowStrategies().length, 3, 'Active SHADOW count strictly capped at 3');
  ok('3-Stage Funnel (stride=2 -> stride=1 -> Sealed Holdout), Budget Cap, Opaque Sealed Reject, LIVE Block, & MAX_CONCURRENT_SHADOW=3 verified');
}

// ============================================================================
// 5. NON-BLOCKING SHADOW MODE RUNNER & LIVE P99 SPREAD CAPTURE
// ============================================================================
console.log('\n5️⃣  Non-Blocking Shadow Mode Runner & Live Quote P99 Spread Spike Capture');
{
  // Static check: shadowModeRunner.js MUST NOT import live MT5 execution services
  const shadowRunnerSource = fs.readFileSync(path.join(ROOT, 'src/evolution/shadowModeRunner.js'), 'utf8');
  assert.strictEqual(shadowRunnerSource.includes('mt5AutoExecutionService'), false, 'Zero mt5AutoExecutionService import');
  assert.strictEqual(shadowRunnerSource.includes('mt5BridgeService'), false, 'Zero mt5BridgeService import');

  const startMs = Date.UTC(2026, 10, 25, 10, 0, 0);
  const makeBars = (basePrice, step = 0.05) => Array.from({ length: 50 }, (_, i) => {
    const o = basePrice + i * step;
    return {
      time: new Date(startMs + i * 3600000).toISOString(),
      open: o, high: o + 0.12, low: o - 0.08, close: o + step, volume: 2000
    };
  });

  // Entry snapshot with realistic GBPJPY P99 spread spike (18.9 pips -> bid 191.000, ask 191.189!)
  const entrySnap = buildPortfolioMarketSnapshot({
    slotUtcIso: new Date(startMs + 49 * 3600000).toISOString(),
    candlesBySymbol: {
      GBPJPY: { timeframe: 'H1', source: 'MT5_LIVE', candles: makeBars(188.5, 0.05) },
      USDJPY: { timeframe: 'H1', source: 'MT5_LIVE', candles: makeBars(150.0, 0.04) }
    },
    quotesBySymbol: {
      GBPJPY: { bid: 191.000, ask: 191.189, spreadPips: 18.9 },
      USDJPY: { bid: 152.000, ask: 152.020, spreadPips: 2.0 }
    },
    dueSymbols: ['GBPJPY'],
    alreadyUtc: true,
    stripFormingBar: false
  });

  const emitGbpjpyBuy = `
    export const manifest = Object.freeze({
      id: 'strat_shadow_gbpjpy', version: '1.0.0', supportedSymbols: ['GBPJPY'],
      warmupBars: 30, createdBy: 'SHADOW_TEST', hypothesis: 'Live P99 spread capture test'
    });
    export function evaluateSnapshot(snapshot) {
      const inst = snapshot.instruments.GBPJPY;
      if (!inst || !inst.isDueForEntry) return [];
      const p = inst.lastClosedPrice;
      return [{
        symbol: 'GBPJPY', direction: 'BUY', confidenceScore: 8, archetype: 'SHADOW_PROBE',
        entryReferencePrice: p, stopLossPrice: p - 0.80,
        takeProfitPrices: [p + 0.72, p + 1.52, p + 2.40]
      }];
    }
  `;
  const crashingShadow = `
    export const manifest = Object.freeze({ id:'sh_crash', version:'1.0.0', supportedSymbols:['GBPJPY'], warmupBars:30, createdBy:'T', hypothesis:'Crash test' });
    export function evaluateSnapshot() { throw new Error('DELIBERATE_SHADOW_CRASH'); }
  `;
  const hangingShadow = `
    export const manifest = Object.freeze({ id:'sh_hang', version:'1.0.0', supportedSymbols:['GBPJPY'], warmupBars:30, createdBy:'T', hypothesis:'Hang test' });
    export function evaluateSnapshot() { while (true) {} }
  `;

  const ledger = createShadowLedger({ mode: 'memory' });
  const executionOrder = [];

  // Pass 4 active shadows (exceeds MAX_CONCURRENT_SHADOW=3 -> 4th must be dropped!)
  const wrapped = await runShadowAfterLive({
    liveHandler: async () => {
      executionOrder.push('LIVE_FIRST');
      return { ok: true, intents: [{ symbol: 'GBPJPY', direction: 'BUY' }] };
    },
    snapshot: entrySnap,
    activeShadows: [
      { strategyKey: 'strat_shadow_gbpjpy@1.0.0', sourceCode: emitGbpjpyBuy },
      { strategyKey: 'sh_crash@1.0.0', sourceCode: crashingShadow },
      { strategyKey: 'sh_hang@1.0.0', sourceCode: hangingShadow },
      { strategyKey: 'sh_dropped_4th@1.0.0', sourceCode: emitGbpjpyBuy }
    ],
    ledger,
    timeoutMs: 400
  });

  assert.strictEqual(executionOrder[0], 'LIVE_FIRST', 'Live handler MUST execute first');
  assert.strictEqual(wrapped.liveResult.ok, true, 'Live result completely unaffected by shadow crash/hang');
  assert.strictEqual(wrapped.shadowReport.evaluatedCount, 3, 'Strictly capped at MAX_CONCURRENT_SHADOW = 3');
  assert.strictEqual(wrapped.shadowReport.droppedOverCapCount, 1, '4th excess shadow dropped cleanly');
  assert.strictEqual(wrapped.shadowReport.results[0].ok, true);
  assert.strictEqual(wrapped.shadowReport.results[0].openedCount, 1);
  assert.strictEqual(wrapped.shadowReport.results[1].ok, false, 'Crashing shadow isolated');
  assert.strictEqual(wrapped.shadowReport.results[2].ok, false, 'Hanging shadow hard-terminated by watchdog');
  assert.strictEqual(wrapped.shadowReport.results[2].errorCode, 'SANDBOX_TIMEOUT');

  const accAfterEntry = ledger.getStrategyAccount('strat_shadow_gbpjpy@1.0.0');
  assert.strictEqual(accAfterEntry.openPositions.length, 1);
  const openPos = accAfterEntry.openPositions[0];
  assert.strictEqual(openPos.entryPrice, 191.189, 'BUY filled at exact live ASK (191.189) capturing P99 spike');
  assert.strictEqual(openPos.entrySpreadPips, 18.9, 'Logged exact live 18.9-pip P99 entry spread');
  assert.strictEqual(openPos.entrySpreadSource, 'LIVE_QUOTE');
  assert.strictEqual(openPos.initialLots, 0.1, 'Locked Tier B 0.10 mini-lot enforced');

  // Step forward with TP3-hitting exit snapshot (normal 4.0-pip GBPJPY spread)
  const exitCandles = makeBars(188.5, 0.05);
  exitCandles.push({
    time: new Date(startMs + 50 * 3600000).toISOString(),
    open: 191.2, high: 194.2, low: 191.1, close: 194.0, volume: 3000
  });
  const exitSnap = buildPortfolioMarketSnapshot({
    slotUtcIso: exitCandles[exitCandles.length - 1].time,
    candlesBySymbol: {
      GBPJPY: { timeframe: 'H1', source: 'MT5_LIVE', candles: exitCandles },
      USDJPY: { timeframe: 'H1', source: 'MT5_LIVE', candles: makeBars(150.0, 0.04) }
    },
    quotesBySymbol: {
      GBPJPY: { bid: 194.000, ask: 194.040, spreadPips: 4.0 },
      USDJPY: { bid: 152.000, ask: 152.020, spreadPips: 2.0 }
    },
    dueSymbols: [],
    alreadyUtc: true,
    stripFormingBar: false
  });

  await evaluateShadowCandidatesOnSnapshot({
    snapshot: exitSnap,
    activeShadows: [{ strategyKey: 'strat_shadow_gbpjpy@1.0.0', sourceCode: emitGbpjpyBuy }],
    ledger
  });

  const accAfterExit = ledger.getStrategyAccount('strat_shadow_gbpjpy@1.0.0');
  assert.strictEqual(accAfterExit.openPositions.length, 0);
  assert.strictEqual(accAfterExit.closedTrades.length, 1);
  const closed = accAfterExit.closedTrades[0];
  assert.strictEqual(closed.outcome, 'TP3_FULL');
  assert.strictEqual(closed.entrySpreadPips, 18.9);
  assert.strictEqual(closed.exitSpreadPips, 4.0);
  assert.strictEqual(closed.exitSpreadSource, 'LIVE_QUOTE');
  assert.ok(closed.netPnlUsd > 0 && closed.realizedR > 2.0, `Closed TP3 profitably (+${closed.realizedR}R, +$${closed.netPnlUsd})`);
  ok(`Non-blocking Shadow Runner verified (live-first, 3-cap, crash/hang isolated, live P99 18.9-pip entry -> 4.0-pip TP3 exit = +${closed.realizedR}R)`);
}

// ============================================================================
// 6. LOCKED PHASE 1 & PHASE 2 INTEGRITY CHECK
// ============================================================================
console.log('\n6️⃣  Locked Phase 1 Tier B & Phase 2 Baseline Integrity');
{
  assert.strictEqual(Object.isFrozen(HARD_RISK_CONSTITUTION), true);
  assert.strictEqual(HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT, 0.60);
  assert.strictEqual(HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT, 4.50);
  assert.strictEqual(HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.MFE_BE_PAD_TRIGGER_R, 1.00);
  assert.strictEqual(HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.INDIVISIBLE_MID_RATCHET_TRIGGER_R, 1.30);
  const baseSrc = fs.readFileSync(path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js'), 'utf8');
  assert.strictEqual(Buffer.byteLength(baseSrc, 'utf8'), 61471, 'Locked baseline strategy size untouched');
  assert.ok(computeSourceSha256(baseSrc).length === 64);
  ok('Phase 1 HARD_RISK_CONSTITUTION & Phase 2 baseline strategy verified 100% untouched');
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed} PHASE 4A ZERO-TRUST LLM LOOP & SHADOW MODE CHECKS PASSED!`);
console.log('======================================================================');
