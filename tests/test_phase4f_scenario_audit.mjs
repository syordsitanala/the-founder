/**
 * ============================================================================
 * test_phase4f_scenario_audit.mjs — Phase 4F Unit & Firewall Verification Suite
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PHASE4F_SCENARIOS,
  computeScenarioTradeAttribution,
  selectHighestPriorityQualifyingScenario,
  DEFAULT_BLINDED_OUT_PATH
} from '../scripts/run_phase4f_gen3_c2_scenario_audit.mjs';
import { runPurgedWalkForwardValidation } from '../src/utils/quantValidationSuite.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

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
  console.log('🧪 PHASE 4F TEST SUITE: SCENARIO AUDIT, EQUITY PARITY & HOLDOUT PRIORITY GATE');
  console.log('================================================================================');

  await test('Check 1: PHASE4F_SCENARIOS defines A ($10k), B1 ($20k), B2 ($25k), C ($10k ex-NAS100) with priority A > C > B1 > B2', async () => {
    assert.equal(PHASE4F_SCENARIOS.length, 4);
    const byId = Object.fromEntries(PHASE4F_SCENARIOS.map((s) => [s.id, s]));
    assert.equal(byId.A_10K_FULL.initialEquityUsd, 10000);
    assert.equal(byId.A_10K_FULL.priority, 1);
    assert.equal(byId.C_10K_NO_NAS100.initialEquityUsd, 10000);
    assert.deepEqual(byId.C_10K_NO_NAS100.excludeSymbols, ['NAS100']);
    assert.equal(byId.C_10K_NO_NAS100.priority, 2);
    assert.equal(byId.B1_20K_FULL.initialEquityUsd, 20000);
    assert.equal(byId.B1_20K_FULL.priority, 3);
    assert.equal(byId.B2_25K_FULL.initialEquityUsd, 25000);
    assert.equal(byId.B2_25K_FULL.priority, 4);
  });

  await test('Check 2: selectHighestPriorityQualifyingScenario returns null when none pass (0 Holdout spent) & picks highest priority otherwise', async () => {
    const nonePass = [
      { id: 'A_10K_FULL', priority: 1, stage2Passed: false, absoluteFloorsPassed: false },
      { id: 'B1_20K_FULL', priority: 3, stage2Passed: true, absoluteFloorsPassed: false }
    ];
    assert.equal(selectHighestPriorityQualifyingScenario(nonePass), null);

    const multiplePass = [
      { id: 'B2_25K_FULL', priority: 4, stage2Passed: true, absoluteFloorsPassed: true },
      { id: 'B1_20K_FULL', priority: 3, stage2Passed: true, absoluteFloorsPassed: true },
      { id: 'C_10K_NO_NAS100', priority: 2, stage2Passed: true, absoluteFloorsPassed: true }
    ];
    assert.equal(selectHighestPriorityQualifyingScenario(multiplePass).id, 'C_10K_NO_NAS100');
  });

  await test('Check 3: computeScenarioTradeAttribution accurately separates actual min-lot DD vs fixed-0.60% normalized DD', async () => {
    const folds = [
      { fold: 1, oosWindow: { start: '2025-01-01T00:00:00.000Z', end: '2025-02-01T00:00:00.000Z' } }
    ];
    const trades = [
      { symbol: 'NAS100', archetype: 'REGIME_CONFLUENCE', openedAt: '2025-01-05T12:00:00.000Z', realizedR: -1.0, netPnlUsd: -150, initialLots: 0.1, initialRiskPct: 1.5, forcedMinLot: true },
      { symbol: 'NAS100', archetype: 'REGIME_CONFLUENCE', openedAt: '2025-01-06T12:00:00.000Z', realizedR: -1.0, netPnlUsd: -150, initialLots: 0.1, initialRiskPct: 1.5, forcedMinLot: true },
      { symbol: 'XAUUSD', archetype: 'REGIME_CONFLUENCE', openedAt: '2025-01-10T12:00:00.000Z', realizedR: 2.5, netPnlUsd: 300, initialLots: 0.1, initialRiskPct: 1.2, forcedMinLot: true }
    ];
    const attr = computeScenarioTradeAttribution(trades, folds, 10000);
    // 2 losses of -$150 on $10k = 3.00% actual DD vs 2 losses of -$60 (0.60%) = 1.20% fixed DD -> 2.50x amp
    assert.equal(attr.dualDrawdown.actualChainedMaxDdPct, 3);
    assert.equal(attr.dualDrawdown.fixed060ChainedMaxDdPct, 1.2);
    assert.equal(attr.dualDrawdown.minLotDdAmplificationRatio, 2.5);
    assert.equal(attr.dualDrawdown.troughContribBySym.NAS100, -300);
    assert.equal(attr.byArchetype.REGIME_CONFLUENCE.trades, 3);
  });

  await test('Check 4: runPurgedWalkForwardValidation propagates custom initialEquityUsd ($25,000) into report.config & equity metrics', async () => {
    const startMs = Date.parse('2024-01-02T00:00:00.000Z');
    const bars = Array.from({ length: 1050 }, (_, i) => {
      const ts = new Date(startMs + i * 3600000).toISOString();
      const p = 1.10 + Math.sin(i / 14) * 0.004;
      return { timeUtcIso: ts, open: p, high: p + 0.001, low: p - 0.001, close: p + 0.0002, tick_volume: 400 };
    });
    const dummyStrategy = {
      manifest: { id: 'strat_eq_probe', version: '1.0.0', supportedSymbols: ['EURUSD'], warmupBars: 50 },
      evaluateSnapshot() { return []; }
    };
    const report = await runPurgedWalkForwardValidation({
      strategyModule: dummyStrategy,
      candlesBySymbol: { EURUSD: bars },
      options: {
        alreadyUtc: true,
        folds: 2,
        embargoBars: 40,
        warmupBars: 60,
        holdoutRatio: 0.2,
        initialEquityUsd: 25000,
        runHoldout: false,
        runStress2x: false,
        runPerturbation: false,
        evaluationStride: 4
      }
    });
    assert.equal(report.valid, true);
    assert.equal(report.config.initialEquityUsd, 25000);
    assert.equal(report.combinedOos.finalEquityUsd, 25000);
  });

  await test('Check 5: Blinded Phase 4F audit artifact (when present) passes assertNoHoldoutLeakage firewall', async () => {
    if (!fs.existsSync(DEFAULT_BLINDED_OUT_PATH)) {
      console.log('   (Skipped — artifact not yet generated on disk)');
      return;
    }
    const artifact = JSON.parse(fs.readFileSync(DEFAULT_BLINDED_OUT_PATH, 'utf8'));
    const mixedCalPath = path.join(ROOT, 'data/baseline_3y_mixed_calibration.json');
    const holdoutStartIso = fs.existsSync(mixedCalPath)
      ? JSON.parse(fs.readFileSync(mixedCalPath, 'utf8'))?.baselineReport?.config?.holdoutStartIso || '2026-04-24T13:00:00.000Z'
      : '2026-04-24T13:00:00.000Z';
    assertNoHoldoutLeakage(artifact, { holdoutStartIso });
    assert.equal(artifact.scenarios.length, 4);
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
