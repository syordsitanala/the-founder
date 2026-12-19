/**
 * ============================================================================
 * test_phase4g_shock_shield_and_micro_lot.mjs — Phase 4G Unit & Firewall Suite
 * ============================================================================
 * Verifies:
 *   1. Opt-in `minLotOverride: 0.01 / lotStepOverride: 0.01` sizing & step-aware
 *      partial close fidelity in `quantValidationSuite.js`, plus bit-for-bit
 *      preservation of default Trive `.GK` `0.10` behavior when overrides are null.
 *   2. `astSecurityGate.js` accepts stationary `slDistance / entryPrice` + ATR
 *      `volRatio` shock-shield logic while still blocking raw price memorization
 *      (`c.close > 3812.50`), mid-week weekday bans, and hardcoded pair directions.
 *   3. `deploymentProfile` (`scenarioId`, `initialEquityUsd`, `minLot`, `lotStep`,
 *      `excludeSymbols`) persists in `strategyRegistry.js` and propagates cleanly
 *      into `shadowModeRunner.js` virtual ledger sizing.
 *   4. Stage-3 priority selector (`M2 native > M1 micro`, `0` Holdout spent when
 *      none qualify) + `assertNoHoldoutLeakage` on `phase4g_shock_shield_audit_blinded.json`.
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  calculateTierBBacktestSize,
  computeStepAwarePartialCloseLots,
  runPurgedWalkForwardValidation
} from '../src/utils/quantValidationSuite.js';
import { verifyStrategySourceAst } from '../src/validation/astSecurityGate.js';
import {
  createStrategyRegistry,
  ensureBaselineShadowMirror
} from '../src/evolution/strategyRegistry.js';
import {
  createShadowLedger,
  runShadowAfterLive
} from '../src/evolution/shadowModeRunner.js';
import { buildPortfolioMarketSnapshot } from '../src/core/marketSnapshotBuilder.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';
import {
  PHASE4G_SCENARIOS,
  selectPhase4gStage3Winner,
  DEFAULT_PHASE4G_OUT_PATH
} from '../scripts/run_phase4g_shock_shield_gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const BASELINE_PATH = path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js');
const baselineSource = fs.readFileSync(BASELINE_PATH, 'utf8');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`❌ FAIL: ${name}\n   ${err.stack || err.message}`);
    failed++;
  }
}

async function main() {
  console.log('================================================================================');
  console.log('🧪 PHASE 4G TEST SUITE: 0.01 MICRO-LOT PARITY, STATIONARY SHOCK SHIELD & PROFILE');
  console.log('================================================================================');

  await test('Check 1A: Opt-in 0.01 micro-lot sizing eliminates 0.10 min-lot risk distortion while default null matches Trive 0.10 bit-for-bit', async () => {
    // Gold $13.50 SL on $10,000 equity (0.60% target = $60 -> rawLots = 0.0444)
    const defaultSize = calculateTierBBacktestSize({
      symbol: 'XAUUSD',
      equityUsd: 10000,
      entryPrice: 3000,
      stopLossPrice: 2986.5
    });
    assert.equal(defaultSize.allowed, true);
    assert.equal(defaultSize.lots, 0.10);
    assert.equal(defaultSize.forcedMinLot, true);
    assert.equal(defaultSize.actualRiskUsd, 135);
    assert.equal(defaultSize.actualRiskPct, 1.35);

    const microSize = calculateTierBBacktestSize({
      symbol: 'XAUUSD',
      equityUsd: 10000,
      entryPrice: 3000,
      stopLossPrice: 2986.5,
      minLotOverride: 0.01,
      lotStepOverride: 0.01
    });
    assert.equal(microSize.allowed, true);
    assert.equal(microSize.lots, 0.04); // floor(0.0444 / 0.01) * 0.01 = 0.04!
    assert.equal(microSize.forcedMinLot, false);
    assert.equal(microSize.minLot, 0.01);
    assert.equal(microSize.lotStep, 0.01);
    assert.equal(microSize.actualRiskUsd, 54);
    assert.equal(microSize.actualRiskPct, 0.54);

    // Step-aware partial close checks:
    // On 0.10 grid: 0.10 indivisible -> 0; 0.20 -> 0.10 at TP1, 0 at TP2; 0.30 -> 0.10 at TP1/TP2
    assert.equal(computeStepAwarePartialCloseLots(0.10, 0.10, 1, 0.10, 0.10), 0);
    assert.equal(computeStepAwarePartialCloseLots(0.20, 0.20, 1, 0.10, 0.10), 0.10);
    assert.equal(computeStepAwarePartialCloseLots(0.20, 0.10, 2, 0.10, 0.10), 0);
    assert.equal(computeStepAwarePartialCloseLots(0.30, 0.30, 1, 0.10, 0.10), 0.10);
    // On 0.01 grid: 0.01 indivisible -> 0; 0.02 -> 0.01 at TP1; 0.20 is 20 steps -> 40% = 0.08 at TP1!
    assert.equal(computeStepAwarePartialCloseLots(0.01, 0.01, 1, 0.01, 0.01), 0);
    assert.equal(computeStepAwarePartialCloseLots(0.02, 0.02, 1, 0.01, 0.01), 0.01);
    assert.equal(computeStepAwarePartialCloseLots(0.20, 0.20, 1, 0.01, 0.01), 0.08);
    assert.equal(computeStepAwarePartialCloseLots(0.20, 0.12, 2, 0.01, 0.01), 0.06);
  });

  await test('Check 1B: runPurgedWalkForwardValidation records minLot/lotStep/initialEquityUsd in report.config', async () => {
    const startMs = Date.parse('2024-01-02T00:00:00.000Z');
    const bars = Array.from({ length: 1050 }, (_, i) => {
      const ts = new Date(startMs + i * 3600000).toISOString();
      const p = 1.10 + Math.sin(i / 14) * 0.004;
      return { timeUtcIso: ts, open: p, high: p + 0.001, low: p - 0.001, close: p + 0.0002, tick_volume: 400 };
    });
    const dummy = {
      manifest: { id: 'strat_micro_probe', version: '1.0.0', supportedSymbols: ['EURUSD'], warmupBars: 50 },
      evaluateSnapshot() { return []; }
    };
    const rMicro = await runPurgedWalkForwardValidation({
      strategyModule: dummy,
      candlesBySymbol: { EURUSD: bars },
      options: {
        alreadyUtc: true,
        folds: 2,
        embargoBars: 40,
        warmupBars: 60,
        holdoutRatio: 0.2,
        initialEquityUsd: 10000,
        minLotOverride: 0.01,
        lotStepOverride: 0.01,
        runHoldout: false,
        runStress2x: false,
        runPerturbation: false,
        evaluationStride: 4
      }
    });
    assert.equal(rMicro.config.minLot, 0.01);
    assert.equal(rMicro.config.lotStep, 0.01);
    assert.equal(rMicro.config.initialEquityUsd, 10000);

    const rDefault = await runPurgedWalkForwardValidation({
      strategyModule: dummy,
      candlesBySymbol: { EURUSD: bars },
      options: {
        alreadyUtc: true,
        folds: 2,
        embargoBars: 40,
        warmupBars: 60,
        holdoutRatio: 0.2,
        runHoldout: false,
        runStress2x: false,
        runPerturbation: false,
        evaluationStride: 4
      }
    });
    assert.equal(rDefault.config.minLot, 0.10);
    assert.equal(rDefault.config.lotStep, 0.10);
  });

  await test('Check 2: astSecurityGate accepts stationary slDistance/entryPrice + volRatio shock shield and blocks raw price/weekday/pair-dir cheats', async () => {
    const cleanStationary = `
      export const manifest = Object.freeze({
        id: 'strat_stationary_shield_test',
        version: '1.4.0',
        parentVersionId: 'strat_regime_adaptive_2026@1.0.0',
        createdBy: 'LLM_CANDIDATE',
        supportedSymbols: ['XAUUSD', 'NAS100', 'EURUSD'],
        warmupBars: 120,
        hypothesis: 'Stationary slPctOfPrice and ATR volRatio shock ceiling.'
      });
      export function evaluateSnapshot(snapshot) {
        const out = [];
        for (const [sym, inst] of Object.entries(snapshot.instruments || {})) {
          const bars = inst.closedCandles || [];
          if (bars.length < 105) continue;
          let s14 = 0; let s100 = 0;
          for (let i = bars.length - 100; i < bars.length; i++) {
            const tr = Math.abs(bars[i].high - bars[i].low);
            s100 += tr;
            if (i >= bars.length - 14) s14 += tr;
          }
          const volRatio = (s14 / 14) / Math.max(s100 / 100, 1e-9);
          const entry = Number(inst.lastClosedPrice);
          const slDist = s14 / 14 * 1.8;
          const slPctOfPrice = slDist / Math.max(Math.abs(entry), 1e-9);
          const cap = inst.isGold ? 0.0068 : (inst.isIndex ? 0.0060 : 0.0055);
          if (volRatio > 1.35 || slPctOfPrice > cap) continue;
        }
        return out;
      }
    `;
    const okRes = verifyStrategySourceAst(cleanStationary);
    assert.equal(okRes.passed, true, `Clean stationary shock shield must pass AST: ${JSON.stringify(okRes.violations)}`);

    const rawPriceCheat = cleanStationary.replace('if (volRatio > 1.35 || slPctOfPrice > cap) continue;', 'if (bars[bars.length - 1].close > 3812.50) continue;');
    const cheatRes = verifyStrategySourceAst(rawPriceCheat);
    assert.equal(cheatRes.passed, false);
    assert.ok(cheatRes.violations.some((v) => v.code === 'CHEAT_RAW_PRICE_MEMORIZATION'));

    const weekdayCheat = cleanStationary.replace('if (volRatio > 1.35 || slPctOfPrice > cap) continue;', 'if (snapshot.clock?.utcDay === 3) continue;');
    const wdRes = verifyStrategySourceAst(weekdayCheat);
    assert.equal(wdRes.passed, false);
    assert.ok(wdRes.violations.some((v) => v.code === 'ANTI_OVERFIT_WEEKDAY_BAN'));

    const pairDirCheat = cleanStationary.replace('if (volRatio > 1.35 || slPctOfPrice > cap) continue;', "if (sym === 'XAUUSD' && 'SELL' === 'SELL') continue;");
    const pdRes = verifyStrategySourceAst(pairDirCheat);
    assert.equal(pdRes.passed, false);
    assert.ok(pdRes.violations.some((v) => v.code === 'ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION'));
  });

  await test('Check 3: deploymentProfile persists in strategyRegistry and drives virtual equity & 0.01 micro-lot sizing in shadowModeRunner', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4g_prof_'));
    const regPath = path.join(tmpDir, 'reg.json');
    try {
      const reg = createStrategyRegistry({ mode: 'file', filePath: regPath });
      await ensureBaselineShadowMirror(reg, { baselinePath: BASELINE_PATH });

      const emitterSrc = `
        export const manifest = Object.freeze({
          id: 'strat_micro_shadow_demo',
          version: '1.4.0',
          parentVersionId: 'strat_regime_adaptive_2026@1.0.0',
          createdBy: 'LLM_CANDIDATE',
          supportedSymbols: ['XAUUSD'],
          warmupBars: 30,
          hypothesis: 'Emits single XAUUSD BUY to verify 0.01 micro-lot Shadow deploymentProfile.'
        });
        export function evaluateSnapshot(snapshot) {
          const xau = snapshot.instruments?.XAUUSD;
          if (!xau) return [];
          const e = Number(xau.lastClosedPrice);
          return [{
            strategyId: manifest.id,
            strategyVersion: manifest.version,
            symbol: 'XAUUSD',
            timeframe: 'M15',
            direction: 'BUY',
            confidenceScore: 7,
            rawScore: 7,
            effectiveMinScore: 5,
            archetype: 'REGIME_CONFLUENCE',
            entryReferencePrice: e,
            stopLossPrice: e - 13.5,
            takeProfitPrices: [e + 10.8, e + 24.3, e + 40.5],
            tpRMultiples: [0.8, 1.8, 3.0],
            trailStepPrice: 13.5,
            rationaleTags: ['REGIME_CONFLUENCE']
          }];
        }
      `;
      const profile = { scenarioId: 'M1_10K_MICRO_001', initialEquityUsd: 10000, minLot: 0.01, lotStep: 0.01, excludeSymbols: [] };
      const rec = await reg.registerCandidate({
        id: 'strat_micro_shadow_demo',
        version: '1.4.0',
        sourceCode: emitterSrc,
        hypothesis: 'Verify deploymentProfile persistence and 0.01 micro-lot shadow sizing.',
        changedDimensions: ['volatilityShockCeiling']
      });
      await reg.transitionState(rec.strategyKey, 'SHADOW', { deploymentProfile: profile });

      // Reload from disk and assert deploymentProfile survived persistence
      const reloaded = createStrategyRegistry({ mode: 'file', filePath: regPath });
      const persisted = reloaded.getStrategy(rec.strategyKey);
      assert.deepEqual(persisted.deploymentProfile, profile);

      // Run shadowModeRunner with that strategy spec and verify 0.04 lot (NOT forced 0.10!)
      const startMs = Date.parse('2025-05-01T00:00:00.000Z');
      const xauBars = Array.from({ length: 60 }, (_, i) => ({
        timeUtcIso: new Date(startMs + i * 900000).toISOString(),
        open: 3000, high: 3002, low: 2998, close: 3000, tick_volume: 500
      }));
      const snap = buildPortfolioMarketSnapshot({
        slotUtcIso: new Date(startMs + 60 * 900000).toISOString(),
        candlesBySymbol: { XAUUSD: xauBars },
        alreadyUtc: true
      });
      const ledger = createShadowLedger({ mode: 'memory' });
      const res = await runShadowAfterLive({
        liveHandler: async () => ({ intents: [] }),
        snapshot: snap,
        activeShadows: [{ ...persisted, sourceCode: emitterSrc }],
        ledger
      });
      assert.equal(res.shadowReport.results.length, 1);
      assert.equal(res.shadowReport.results[0].ok, true);
      const acct = ledger.getStrategyAccount(rec.strategyKey);
      assert.equal(acct.deploymentProfile.minLot, 0.01);
      assert.equal(acct.openPositions.length, 1);
      assert.equal(acct.openPositions[0].initialLots, 0.04); // 0.60% on $10k with $13.50 SL = 0.04 lot!
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('Check 4: selectPhase4gStage3Winner enforces <= 1 winner, M2 native > M1 micro priority, 0 if none pass & blinded audit firewall', async () => {
    assert.equal(PHASE4G_SCENARIOS.length, 2);
    assert.equal(selectPhase4gStage3Winner([
      { scenarioId: 'M2_25K_NATIVE_010', scenarioPriority: 1, stage2Passed: false, absoluteFloorsPassed: false, candidateOos: { killSwitchFolds: 1, continuousScore: 1.5 } },
      { scenarioId: 'M1_10K_MICRO_001', scenarioPriority: 2, stage2Passed: true, absoluteFloorsPassed: true, candidateOos: { killSwitchFolds: 1, continuousScore: 2.0 } }
    ]), null);

    const winner = selectPhase4gStage3Winner([
      { strategyKey: 'candA@1.4.0', scenarioId: 'M1_10K_MICRO_001', scenarioPriority: 2, stage2Passed: true, absoluteFloorsPassed: true, candidateOos: { killSwitchFolds: 0, continuousScore: 2.5 } },
      { strategyKey: 'candB@1.4.0', scenarioId: 'M2_25K_NATIVE_010', scenarioPriority: 1, stage2Passed: true, absoluteFloorsPassed: true, candidateOos: { killSwitchFolds: 0, continuousScore: 1.4 } },
      { strategyKey: 'candC@1.4.0', scenarioId: 'M2_25K_NATIVE_010', scenarioPriority: 1, stage2Passed: true, absoluteFloorsPassed: true, candidateOos: { killSwitchFolds: 0, continuousScore: 1.9 } }
    ]);
    assert.equal(winner.strategyKey, 'candC@1.4.0');
    assert.equal(winner.scenarioId, 'M2_25K_NATIVE_010');

    if (fs.existsSync(DEFAULT_PHASE4G_OUT_PATH)) {
      const art = JSON.parse(fs.readFileSync(DEFAULT_PHASE4G_OUT_PATH, 'utf8'));
      const mixedCalPath = path.join(ROOT, 'data/baseline_3y_mixed_calibration.json');
      const holdoutStartIso = fs.existsSync(mixedCalPath)
        ? JSON.parse(fs.readFileSync(mixedCalPath, 'utf8'))?.baselineReport?.config?.holdoutStartIso || '2026-04-24T13:00:00.000Z'
        : '2026-04-24T13:00:00.000Z';
      assertNoHoldoutLeakage(art, { holdoutStartIso });
      assert.ok(Array.isArray(art.matrix) && art.matrix.length >= 2);
    }
  });

  console.log('================================================================================');
  console.log(`SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
