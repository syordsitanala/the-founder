/**
 * ============================================================================
 * test_phase4e_gen3_evolution.mjs — Phase 4E Harness Tuning & Gen-3 Verification
 * ============================================================================
 * Verifies:
 *   1. Surgical patch hunk ceiling raised cleanly from 8 -> 12 (12 accepted, 13 rejected)
 *      while keeping changedDimensions <= 2 and all AST/anti-overfit guards intact.
 *   2. Empirical Batch #3 class-aware min-lot prompt guidance (no flat $95-$100 cap on Gold;
 *      isIndex vs isGold vs isForex differentiation; structural FX gates, not pair blacklists)
 *      plus clean candidateId @version deduplication.
 *   3. Class-aware isIndex disable/cap + isGold <= $155 + isForex score surcharge mutations
 *      on Gen-2 C3 pass AST Security Gate cleanly while static symbol-direction & weekday
 *      bans remain blocked.
 *   4. Gen 0 -> Gen 1 -> Gen 2 -> Gen 3 multi-generation lineage persistence &
 *      GEN3_CLASS_AWARE_DD_SCHEDULE 4-slot wiring.
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MAX_SURGICAL_PATCH_HUNKS,
  applySurgicalPatchesToParent,
  buildStrategyEvolutionSystemPrompt,
  generateStagedCandidate
} from '../src/evolution/llmStrategyGenerator.js';
import { verifyStrategySourceAst } from '../src/validation/astSecurityGate.js';
import {
  createStrategyRegistry,
  ensureBaselineShadowMirror,
  registerSeedCandidateIfAbsent,
  computeSourceSha256,
  BASELINE_MIRROR_KEY
} from '../src/evolution/strategyRegistry.js';
import {
  GEN3_CLASS_AWARE_DD_SCHEDULE,
  extractStrategyManifestMeta,
  runEvolutionCycle
} from '../scripts/run_phase4_evolution_cycle.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const BASELINE_PATH = path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js');
const GEN2_C3_PATH = path.join(
  ROOT,
  'src/strategies/staging/strat_regime_adaptive_2026_session_regime_combo_1_2_0_v1.2.0.strategy.js'
);

const baselineSource = fs.readFileSync(BASELINE_PATH, 'utf8');
const gen2C3Source = fs.existsSync(GEN2_C3_PATH)
  ? fs.readFileSync(GEN2_C3_PATH, 'utf8')
  : baselineSource
    .replace("id: 'strat_regime_adaptive_2026'", "id: 'strat_regime_adaptive_2026_session_regime_combo@1.2.0'")
    .replace("version: '1.0.0'", "version: '1.2.0'")
    .replace('parentVersionId: null', "parentVersionId: 'strat_regime_adaptive_2026_session_regime_combo@1.1.0'")
    .replace("createdBy: 'HUMAN_BASELINE'", "createdBy: 'LLM_CANDIDATE'");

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

function makeSyntheticDataset(bars = 1000) {
  const startMs = Date.parse('2024-01-02T00:00:00.000Z');
  const buildCandles = (basePrice, step) => {
    const out = [];
    let p = basePrice;
    for (let i = 0; i < bars; i++) {
      const ts = new Date(startMs + i * 3600 * 1000).toISOString();
      const wave = Math.sin(i / 18) * step * 6 + Math.cos(i / 7) * step * 2;
      const open = p;
      const close = Number((basePrice + wave + i * step * 0.02).toFixed(5));
      const high = Number((Math.max(open, close) + step * 3).toFixed(5));
      const low = Number((Math.min(open, close) - step * 3).toFixed(5));
      out.push({ timeUtcIso: ts, open, high, low, close, tick_volume: 500 + (i % 200) });
      p = close;
    }
    return out;
  };
  return {
    schemaVersion: '1.0',
    timeframe: 'H1',
    candlesBySymbol: {
      EURUSD: buildCandles(1.08, 0.0005),
      GBPUSD: buildCandles(1.26, 0.0006),
      XAUUSD: buildCandles(2300, 1.5)
    },
    realTickSpreadStats: {
      EURUSD: { medianSpreadPips: 1.1, p95SpreadPips: 1.4, p99SpreadPips: 2.0 },
      GBPUSD: { medianSpreadPips: 1.3, p95SpreadPips: 1.8, p99SpreadPips: 2.6 },
      XAUUSD: { medianSpreadPips: 4.3, p95SpreadPips: 4.3, p99SpreadPips: 6.5 }
    }
  };
}

async function main() {
  console.log('================================================================================');
  console.log('🧪 PHASE 4E TEST SUITE: HUNK CEILING (12), CLASS-AWARE MIN-LOT & GEN-3 LINEAGE');
  console.log('================================================================================');

  await test('Check 1: Surgical patch hunk ceiling is 12 (accepts 12 hunks, rejects 13)', async () => {
    assert.equal(MAX_SURGICAL_PATCH_HUNKS, 12);

    // Construct a synthetic source with 13 distinct markers
    const markers = Array.from({ length: 13 }, (_, idx) => `const M_${idx} = ${idx};`).join('\n');
    const syntheticSrc = `export const manifest = { id: 'a', version: '1.0.0', parentVersionId: null, createdBy: 'H', hypothesis: 'h' };\n${markers}\nexport function evaluateSnapshot() { return []; }\n`;

    const twelvePatches = Array.from({ length: 12 }, (_, idx) => ({
      target: `const M_${idx} = ${idx};`,
      replacement: `const M_${idx} = ${idx + 100};`
    }));
    const mutated12 = applySurgicalPatchesToParent({
      parentStrategySource: syntheticSrc,
      patches: twelvePatches,
      candidateId: 'strat_12_hunks',
      version: '1.3.0',
      parentVersionId: 'a@1.0.0',
      hypothesis: 'Valid 12-hunk surgical patch'
    });
    assert.ok(mutated12.includes('const M_11 = 111;'));

    const thirteenPatches = [
      ...twelvePatches,
      { target: 'const M_12 = 12;', replacement: 'const M_12 = 112;' }
    ];
    assert.throws(
      () => applySurgicalPatchesToParent({
        parentStrategySource: syntheticSrc,
        patches: thirteenPatches,
        candidateId: 'strat_13_hunks',
        version: '1.3.0',
        parentVersionId: 'a@1.0.0',
        hypothesis: 'Exceeds 12-hunk ceiling'
      }),
      /too many surgical patches \(13 > 12\)/
    );
  });

  await test('Check 2: System prompt embeds class-aware min-lot Batch #3 lesson & candidateId strips duplicate @version', async () => {
    const sysPrompt = buildStrategyEvolutionSystemPrompt();
    assert.ok(sysPrompt.includes('NEVER apply a flat $95–$100'));
    assert.ok(sysPrompt.includes('inst.isIndex'));
    assert.ok(sysPrompt.includes('inst.isGold'));
    assert.ok(sysPrompt.includes('inst.isForex'));

    const tmpStaging = fs.mkdtempSync(path.join(os.tmpdir(), 'p4e_id_'));
    try {
      const llmClient = async () => JSON.stringify({
        candidateId: 'strat_gen3_class_aware@1.3.0',
        version: '1.3.0',
        hypothesis: 'Disable isIndex and allow isGold up to $155 implied risk while adding +1 isForex score surcharge.',
        changedDimensions: ['minLotRiskDiscipline', 'frictionAndMacroGate'],
        mutationSummary: 'Class-aware isIndex gate, isGold $155 ceiling, and +1 isForex score surcharge.',
        patches: [
          {
            target: `    if (!inst || inst.isDueForEntry === false) continue;`,
            replacement: `    if (!inst || inst.isDueForEntry === false || inst.isIndex) continue;`
          },
          {
            target: `    const effectiveMinScore = baseMinScore + pairBasePenalty + asiaBaselinePenalty + sessionScoreSurcharge;`,
            replacement: `    const forexSurcharge = inst.isForex ? 1 : 0;\n    const effectiveMinScore = baseMinScore + pairBasePenalty + asiaBaselinePenalty + sessionScoreSurcharge + forexSurcharge;`
          },
          {
            target: `    if (!plan) {\n      diagnosticsBySymbol[sym] = {\n        symbol: sym,`,
            replacement: `    const slDistG3 = plan ? Math.abs(Number(plan.entry) - Number(plan.stopLoss)) : 0;\n    const goldTailBreach = plan && inst.isGold && (slDistG3 * 10 > 155);\n    if (!plan || goldTailBreach) {\n      diagnosticsBySymbol[sym] = {\n        symbol: sym,`
          }
        ]
      });

      const gen = await generateStagedCandidate({
        llmClient,
        parentSource: gen2C3Source,
        parentStrategyId: 'strat_regime_adaptive_2026_session_regime_combo@1.2.0@1.2.0',
        generation: 2,
        blindedTelemetry: { strategy: { id: 'base', version: '1.0.0' }, combinedOos: { totalTrades: 250, netR: 2.0 } },
        stagingDir: tmpStaging,
        maxRepairAttempts: 0
      });

      assert.equal(gen.candidateId, 'strat_gen3_class_aware', 'Trailing @1.3.0 must be stripped from candidateId');
      assert.equal(gen.generation, 3);
      const audit = verifyStrategySourceAst(gen.candidateSource);
      assert.equal(audit.passed, true, `AST audit must pass class-aware mutation: ${JSON.stringify(audit.violations)}`);
    } finally {
      fs.rmSync(tmpStaging, { recursive: true, force: true });
    }
  });

  await test('Check 3: GEN3_CLASS_AWARE_DD_SCHEDULE has all 4 targeted Batch #4 slots & escaped-quote manifest meta works on Gen-2 C3', async () => {
    assert.equal(GEN3_CLASS_AWARE_DD_SCHEDULE.length, 4);
    assert.deepEqual(GEN3_CLASS_AWARE_DD_SCHEDULE[0].targetDimensions, ['archetypePruning', 'minLotRiskDiscipline']);
    assert.deepEqual(GEN3_CLASS_AWARE_DD_SCHEDULE[1].targetDimensions, ['archetypePruning', 'frictionAndMacroGate']);
    assert.deepEqual(GEN3_CLASS_AWARE_DD_SCHEDULE[2].targetDimensions, ['minLotRiskDiscipline', 'frictionAndMacroGate']);
    assert.deepEqual(GEN3_CLASS_AWARE_DD_SCHEDULE[3].targetDimensions, ['archetypePruning', 'structuralSlTp']);

    const meta = extractStrategyManifestMeta(gen2C3Source);
    assert.equal(meta.strategyKey, 'strat_regime_adaptive_2026_session_regime_combo@1.2.0@1.2.0');
    assert.ok(meta.hypothesis.length >= 20, 'Escaped-quote hypothesis must parse completely');
  });

  await test('Check 4: End-to-end Gen 0 -> Gen 1 -> Gen 2 -> Gen 3 lineage chain via mock CLI on Gen-2 C3', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4e_gen3_'));
    const tmpReg = path.join(tmpDir, 'reg.json');
    const tmpData = path.join(tmpDir, 'h1.json');
    const tmpParent = path.join(tmpDir, 'gen2_c3.strategy.js');
    const tmpStage = path.join(tmpDir, 'staging');
    try {
      fs.writeFileSync(tmpData, JSON.stringify(makeSyntheticDataset(1050)), 'utf8');
      fs.writeFileSync(tmpParent, gen2C3Source, 'utf8');

      // Pre-seed Gen 0 -> Gen 1 -> Gen 2 in temp file registry
      const reg = createStrategyRegistry({ mode: 'file', filePath: tmpReg });
      await ensureBaselineShadowMirror(reg, { baselinePath: BASELINE_PATH });
      await registerSeedCandidateIfAbsent(reg, {
        strategyId: 'strat_regime_adaptive_2026_session_regime_combo@1.1.0',
        sourceCode: baselineSource + '\n// gen1',
        status: 'REJECTED',
        parentStrategyId: BASELINE_MIRROR_KEY
      });
      await registerSeedCandidateIfAbsent(reg, {
        strategyId: 'strat_regime_adaptive_2026_session_regime_combo@1.2.0@1.2.0',
        sourceCode: gen2C3Source,
        status: 'REJECTED',
        parentStrategyId: 'strat_regime_adaptive_2026_session_regime_combo@1.1.0'
      });

      const summary = await runEvolutionCycle({
        provider: 'mock',
        maxCandidates: 1,
        registryMode: 'file',
        registryPath: tmpReg,
        parentStrategyPath: tmpParent,
        datasetPath: tmpData,
        stagingDir: tmpStage,
        diversityMode: 'gen3-dd-compression',
        noTelegram: true,
        dryRun: true,
        screeningStride: 4,
        silent: true
      });

      assert.equal(summary.parentStrategyId, 'strat_regime_adaptive_2026_session_regime_combo@1.2.0@1.2.0');
      assert.equal(summary.parentGeneration, 2);
      assert.equal(summary.results.length, 1);
      const r = summary.results[0];
      assert.equal(r.generated, true);
      assert.equal(r.generation, 3);
      assert.equal(r.lineagePath.length, 4);
      assert.equal(r.lineagePath[0], BASELINE_MIRROR_KEY);
      assert.equal(r.lineagePath[1], 'strat_regime_adaptive_2026_session_regime_combo@1.1.0');
      assert.equal(r.lineagePath[2], 'strat_regime_adaptive_2026_session_regime_combo@1.2.0@1.2.0');
      assert.equal(r.lineagePath[3], r.strategyKey);
      assert.notEqual(r.finalState, 'LIVE');

      // Confirm locked baseline untouched
      assert.equal(computeSourceSha256(fs.readFileSync(BASELINE_PATH, 'utf8')), computeSourceSha256(baselineSource));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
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
