/**
 * ============================================================================
 * test_phase4d_lineage_evolution.mjs — Phase 4D Lineage, Parent-Aware Patching,
 * Blinded Parent Forensics, & Multi-Generation CLI Verification Suite
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createStrategyRegistry,
  ensureBaselineShadowMirror,
  registerSeedCandidateIfAbsent,
  computeSourceSha256,
  BASELINE_MIRROR_KEY
} from '../src/evolution/strategyRegistry.js';
import {
  buildBlindedForensicDigest,
  assertNoHoldoutLeakage
} from '../src/evolution/telemetryCollector.js';
import {
  generateStagedCandidate,
  buildStrategyEvolutionUserPrompt
} from '../src/evolution/llmStrategyGenerator.js';
import { verifyStrategySourceAst, AST_GATE_LIMITS } from '../src/validation/astSecurityGate.js';
import { runEvolutionCycle, parseCliArgs } from '../scripts/run_phase4_evolution_cycle.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const BASELINE_PATH = path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js');
const CANDIDATE4_PATH = path.join(
  ROOT,
  'src/strategies/staging/strat_regime_adaptive_2026_session_regime_combo_v1.1.0.strategy.js'
);
const CANDIDATE4_FORENSICS_PATH = path.join(ROOT, 'data/candidate4_3y_mixed_forensics_blinded.json');

const baselineSource = fs.readFileSync(BASELINE_PATH, 'utf8');
const baselineSha = computeSourceSha256(baselineSource);

// Build a clean synthetic custom Gen-1 parent if Candidate #4 staging file is absent (e.g. fresh CI checkout)
const candidate4Source = fs.existsSync(CANDIDATE4_PATH)
  ? fs.readFileSync(CANDIDATE4_PATH, 'utf8')
  : baselineSource
    .replace("id: 'strat_regime_adaptive_2026'", "id: 'strat_regime_adaptive_2026_session_regime_combo'")
    .replace("version: '1.0.0'", "version: '1.1.0'")
    .replace('parentVersionId: null', "parentVersionId: 'strat_regime_adaptive_2026@1.0.0'")
    .replace("createdBy: 'HUMAN_BASELINE'", "createdBy: 'LLM_CANDIDATE'")
    .replace(
      'if (!hasSessionArchetypeTrigger && (analysis.choppiness?.isChoppy || Number(analysis.choppiness?.value) > 61.8)) {',
      'if (!hasSessionArchetypeTrigger && (analysis.choppiness?.isChoppy || Number(analysis.choppiness?.value) > 48.0)) {'
    );
const candidate4Sha = computeSourceSha256(candidate4Source);
const CANDIDATE4_KEY = 'strat_regime_adaptive_2026_session_regime_combo@1.1.0';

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

function buildMinimalBlindedTelemetry() {
  return {
    strategy: { id: 'strat_regime_adaptive_2026', version: '1.0.0', hypothesis: 'baseline' },
    wfaConfig: { folds: 4, embargoBars: 160, warmupBars: 220 },
    folds: [],
    combinedOos: {
      totalTrades: 250,
      profitableFolds: '2/4',
      netR: 2.03,
      expectancyR: 0.008,
      profitFactor: 1.02,
      chainedMaxDrawdownPct: 14.66,
      worstFoldMaxDrawdownPct: 11.07
    },
    recentAttemptHistory: []
  };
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
  console.log('🧪 PHASE 4D TEST SUITE: LINEAGE, PARENT-AWARE PATCHING, & BLINDED PARENT DIGEST');
  console.log('================================================================================');

  // --------------------------------------------------------------------------
  // CHECK 1: Lineage Persistence (Gen 0 -> Gen 1 -> Gen 2), Seed Helper, Legacy Backfill, & No-LIVE Guard
  // --------------------------------------------------------------------------
  await test('Check 1A: Lineage persistence across Gen 0 -> Gen 1 -> Gen 2 in file registry + legacy backfill', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4d_lineage_'));
    const regFile = path.join(tmpDir, 'evolution_registry.json');
    try {
      // Seed a legacy pre-Phase-4D registry file (missing generation / lineagePath)
      const legacyState = {
        schemaVersion: '1.0',
        strategies: {
          [BASELINE_MIRROR_KEY]: {
            strategyKey: BASELINE_MIRROR_KEY,
            id: 'strat_regime_adaptive_2026',
            version: '1.0.0',
            parentVersionId: null,
            isBaselineMirror: true,
            role: 'SHADOW_MIRROR',
            sha256: baselineSha,
            state: 'SHADOW',
            opaqueStatusForLlm: 'PROMOTED_TO_SHADOW',
            createdAtUtc: '2026-04-01T00:00:00.000Z',
            updatedAtUtc: '2026-04-01T00:00:00.000Z',
            stateHistory: []
          },
          [CANDIDATE4_KEY]: {
            strategyKey: CANDIDATE4_KEY,
            id: 'strat_regime_adaptive_2026_session_regime_combo',
            version: '1.1.0',
            parentVersionId: BASELINE_MIRROR_KEY,
            isBaselineMirror: false,
            role: 'CHALLENGER',
            sha256: candidate4Sha,
            state: 'REJECTED',
            opaqueStatusForLlm: 'REJECTED',
            createdAtUtc: '2026-04-02T00:00:00.000Z',
            updatedAtUtc: '2026-04-02T00:00:00.000Z',
            stateHistory: []
          }
        },
        holdoutBudget: { totalAllTime: 0, evalLog: [] }
      };
      fs.writeFileSync(regFile, JSON.stringify(legacyState, null, 2), 'utf8');

      const reg = createStrategyRegistry({ mode: 'file', filePath: regFile });

      // Ensure baseline mirror backfills Gen 0 lineage without altering state
      const gen0 = await ensureBaselineShadowMirror(reg, { baselinePath: BASELINE_PATH });
      assert.equal(gen0.generation, 0);
      assert.equal(gen0.parentStrategyId, null);
      assert.deepEqual(gen0.lineagePath, [BASELINE_MIRROR_KEY]);
      assert.equal(gen0.state, 'SHADOW');

      // Seed helper backfills Gen 1 lineage on legacy Candidate #4 without mutating state
      const gen1 = await registerSeedCandidateIfAbsent(reg, {
        strategyId: CANDIDATE4_KEY,
        sourceCode: candidate4Source,
        sha256: candidate4Sha,
        status: 'REJECTED_STAGE2_ABSOLUTE_FLOOR',
        parentStrategyId: BASELINE_MIRROR_KEY
      });
      assert.equal(gen1.generation, 1);
      assert.equal(gen1.parentStrategyId, BASELINE_MIRROR_KEY);
      assert.equal(gen1.parentSha256, baselineSha);
      assert.deepEqual(gen1.lineagePath, [BASELINE_MIRROR_KEY, CANDIDATE4_KEY]);
      assert.equal(gen1.state, 'REJECTED'); // Preserved legacy state cleanly

      // Register fresh Generation-2 child from Candidate #4
      const gen2 = await reg.registerCandidate({
        id: 'strat_gen2_dd_compress',
        version: '1.2.0',
        parentStrategyId: CANDIDATE4_KEY,
        parentSha256: candidate4Sha,
        sourceCode: candidate4Source + '\n// gen2 marker',
        hypothesis: 'Compress min-lot tail DD via dynamic 0.10-lot SL-width ceiling and archetype pruning.',
        changedDimensions: ['minLotRiskDiscipline', 'archetypePruning']
      });
      assert.equal(gen2.generation, 2);
      assert.equal(gen2.parentStrategyId, CANDIDATE4_KEY);
      assert.equal(gen2.parentSha256, candidate4Sha);
      assert.deepEqual(gen2.lineagePath, [
        BASELINE_MIRROR_KEY,
        CANDIDATE4_KEY,
        'strat_gen2_dd_compress@1.2.0'
      ]);

      // Reload from disk and verify persistence + LLM-visible history lineage
      const reloaded = createStrategyRegistry({ mode: 'file', filePath: regFile });
      const persistedGen2 = reloaded.getStrategy('strat_gen2_dd_compress@1.2.0');
      assert.equal(persistedGen2.generation, 2);
      assert.equal(persistedGen2.parentSha256, candidate4Sha);
      assert.deepEqual(persistedGen2.lineagePath, gen2.lineagePath);

      const history = reloaded.getLlmVisibleHistory({ limit: 5 });
      const histGen2 = history.find((h) => h.strategyKey === 'strat_gen2_dd_compress@1.2.0');
      assert.ok(histGen2, 'Gen-2 strategy must appear in LLM-visible history');
      assert.equal(histGen2.generation, 2);
      assert.equal(histGen2.parentStrategyId, CANDIDATE4_KEY);
      assert.equal(histGen2.lineagePath.length, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('Check 1B: registerSeedCandidateIfAbsent registers brand-new seed & strictly blocks LIVE status', async () => {
    const reg = createStrategyRegistry({ mode: 'memory' });
    await ensureBaselineShadowMirror(reg, { baselinePath: BASELINE_PATH });

    await assert.rejects(
      () => registerSeedCandidateIfAbsent(reg, {
        strategyId: 'strat_illegal_live@1.0.0',
        sourceCode: candidate4Source,
        status: 'LIVE'
      }),
      (err) => err.code === 'PHASE4_LIVE_PROMOTION_FORBIDDEN'
    );

    const seeded = await registerSeedCandidateIfAbsent(reg, {
      strategyId: CANDIDATE4_KEY,
      sourceCode: candidate4Source,
      sha256: candidate4Sha,
      status: 'REJECTED_STAGE2_ABSOLUTE_FLOOR',
      parentStrategyId: BASELINE_MIRROR_KEY
    });
    assert.equal(seeded.generation, 1);
    assert.equal(seeded.state, 'REJECTED_STAGE2_ABSOLUTE_FLOOR');
    assert.equal(seeded.parentSha256, baselineSha);
  });

  // --------------------------------------------------------------------------
  // CHECK 2: Parent-Aware Mode A Surgical Patching + Legal Min-Lot Risk Check + Anti-Overfit Intact
  // --------------------------------------------------------------------------
  await test('Check 2A: Mode A surgical patch against custom Gen-1 parent with dynamic min-lot SL cap passes AST Gate', async () => {
    const tmpStaging = fs.mkdtempSync(path.join(os.tmpdir(), 'p4d_stage_'));
    try {
      const mockLlmClient = async ({ userPrompt }) => {
        // Verify multi-generation lineage prompt context was injected
        assert.ok(userPrompt.includes('EVOLVING GENERATION 1 PARENT -> GENERATION 2'));
        assert.ok(userPrompt.includes(CANDIDATE4_KEY));
        return JSON.stringify({
          candidateId: 'strat_gen2_minlot_arch_prune',
          version: '1.2.0',
          hypothesis: 'Prune negative-expectancy NY_CASH_ORB/LONDON_JUDASKISS archetypes and cap implied 0.10-lot SL risk at $95 to compress worst-fold DD below 4.5%.',
          changedDimensions: ['minLotRiskDiscipline', 'archetypePruning'],
          mutationSummary: 'Added dynamic 0.10-lot USD SL-width risk cap (<= $95) and disabled non-REGIME_CONFLUENCE archetypes.',
          patches: [
            {
              target: `    if (!plan) {\n      diagnosticsBySymbol[sym] = {\n        symbol: sym,`,
              replacement: `    const slDist = plan ? Math.abs(Number(plan.entry) - Number(plan.stopLoss)) : 0;\n    const impliedMinLotUsd = plan\n      ? (inst.isIndex ? slDist * 2 : (inst.isGold ? slDist * 10 : (inst.isJpyPair ? (slDist / inst.pipSize) * (100 / Math.max(1, inst.lastClosedPrice)) : (slDist / inst.pipSize))))\n      : 0;\n    const isPrunedArchetype = plan && (plan.strategyArchetype === 'NY_CASH_ORB' || plan.strategyArchetype === 'LONDON_JUDASKISS');\n    if (!plan || isPrunedArchetype || impliedMinLotUsd > 95) {\n      diagnosticsBySymbol[sym] = {\n        symbol: sym,`
            }
          ]
        });
      };

      const gen = await generateStagedCandidate({
        llmClient: mockLlmClient,
        parentSource: candidate4Source,
        parentStrategyId: CANDIDATE4_KEY,
        generation: 1,
        blindedTelemetry: buildMinimalBlindedTelemetry(),
        holdoutStartIso: '2026-04-15T18:00:00.000Z',
        stagingDir: tmpStaging,
        maxRepairAttempts: 1
      });

      assert.equal(gen.parentStrategyId, CANDIDATE4_KEY);
      assert.equal(gen.generation, 2);
      assert.ok(gen.astStats.bytes <= AST_GATE_LIMITS.MAX_SOURCE_BYTES);
      assert.ok(gen.astStats.nodeCount <= AST_GATE_LIMITS.MAX_AST_NODES);
      assert.ok(gen.candidateSource.includes(`parentVersionId: '${CANDIDATE4_KEY}'`));
      assert.ok(gen.candidateSource.includes('impliedMinLotUsd > 95'));
      // Verify AST gate independently confirms ZERO security or anti-overfit violations
      const audit = verifyStrategySourceAst(gen.candidateSource);
      assert.equal(audit.passed, true, `AST audit failed: ${JSON.stringify(audit.violations)}`);
      // Verify no illegal volume/riskPercent overrides in intent block
      assert.ok(!/volume\s*:\s*0\./.test(gen.candidateSource.slice(gen.candidateSource.indexOf('const intent ='))));
    } finally {
      fs.rmSync(tmpStaging, { recursive: true, force: true });
    }
  });

  await test('Check 2B: Anti-overfit AST guards still block weekday ban & hardcoded pair-direction on custom Gen-1 parent', async () => {
    const tmpStaging = fs.mkdtempSync(path.join(os.tmpdir(), 'p4d_guard_'));
    try {
      const badWeekdayClient = async () => JSON.stringify({
        candidateId: 'strat_bad_weekday_gen2',
        version: '1.2.1',
        hypothesis: 'Attempt illegal mid-week Wednesday ban on custom parent.',
        changedDimensions: ['sessionVolatilityGate'],
        mutationSummary: 'Illegal weekday ban test',
        patches: [
          {
            target: `    const evaluation = evaluateConfluenceRules(analysis, inst, pairParams, {`,
            replacement: `    if (snapshot.clock?.utcDay === 3) continue;\n    const evaluation = evaluateConfluenceRules(analysis, inst, pairParams, {`
          }
        ]
      });

      await assert.rejects(
        () => generateStagedCandidate({
          llmClient: badWeekdayClient,
          parentSource: candidate4Source,
          parentStrategyId: CANDIDATE4_KEY,
          generation: 1,
          blindedTelemetry: buildMinimalBlindedTelemetry(),
          stagingDir: tmpStaging,
          maxRepairAttempts: 0
        }),
        /ANTI_OVERFIT_WEEKDAY_BAN|AST/
      );

      const badPairDirClient = async () => JSON.stringify({
        candidateId: 'strat_bad_pairdir_gen2',
        version: '1.2.2',
        hypothesis: 'Attempt illegal hardcoded XAUUSD SELL ban on custom parent.',
        changedDimensions: ['frictionAndMacroGate'],
        mutationSummary: 'Illegal static pair direction lock test',
        patches: [
          {
            target: `    if (!evaluation.aligned) {`,
            replacement: `    if (sym === 'XAUUSD' && evaluation.direction === 'SELL') continue;\n    if (!evaluation.aligned) {`
          }
        ]
      });

      await assert.rejects(
        () => generateStagedCandidate({
          llmClient: badPairDirClient,
          parentSource: candidate4Source,
          parentStrategyId: CANDIDATE4_KEY,
          generation: 1,
          blindedTelemetry: buildMinimalBlindedTelemetry(),
          stagingDir: tmpStaging,
          maxRepairAttempts: 0
        }),
        /ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION|AST/
      );
    } finally {
      fs.rmSync(tmpStaging, { recursive: true, force: true });
    }
  });

  // --------------------------------------------------------------------------
  // CHECK 3: Blinded Parent Forensics Digest (`candidate4_3y_mixed_forensics_blinded.json`)
  // --------------------------------------------------------------------------
  await test('Check 3: buildBlindedForensicDigest on Candidate #4 forensics passes Holdout Firewall & surfaces DD/Archetype attribution', async () => {
    assert.ok(fs.existsSync(CANDIDATE4_FORENSICS_PATH), 'data/candidate4_3y_mixed_forensics_blinded.json must exist');
    const rawForensics = JSON.parse(fs.readFileSync(CANDIDATE4_FORENSICS_PATH, 'utf8'));
    const mixedCalPath = path.join(ROOT, 'data/baseline_3y_mixed_calibration.json');
    const holdoutStartIso = fs.existsSync(mixedCalPath)
      ? JSON.parse(fs.readFileSync(mixedCalPath, 'utf8'))?.baselineReport?.config?.holdoutStartIso || '2026-04-24T13:00:00.000Z'
      : '2026-04-24T13:00:00.000Z';

    const digest = buildBlindedForensicDigest(rawForensics, { holdoutStartIso });
    assertNoHoldoutLeakage(digest, { holdoutStartIso });

    // Confirm Candidate #4 stride=1 headline, min-lot DD attribution, archetypes, and 4 folds are surfaced
    assert.equal(digest.alphaVsFriction.stride1.trades, 250);
    assert.equal(digest.alphaVsFriction.stride1.netR, 2.03);
    assert.equal(digest.minLotDrawdownAttribution.actualMaxDdPct, 14.66);
    assert.equal(digest.minLotDrawdownAttribution.fixed060PctRiskMaxDdPct, 7.47);
    assert.equal(digest.minLotDrawdownAttribution.minLotDdAmplificationRatio, 1.96);
    assert.equal(digest.minLotDrawdownAttribution.troughContribBySym.NAS100, -1285.68);
    assert.equal(digest.archetypeBreakdown.REGIME_CONFLUENCE.trades, 219);
    assert.equal(digest.archetypeBreakdown.NY_CASH_ORB.trades, 26);
    assert.equal(digest.perFoldSummary.length, 4);

    // Verify user prompt assembly with parentForensicsDigest passes firewall
    const userPrompt = buildStrategyEvolutionUserPrompt({
      parentSource: candidate4Source,
      parentStrategyId: CANDIDATE4_KEY,
      generation: 1,
      blindedTelemetry: buildMinimalBlindedTelemetry(),
      parentForensicsDigest: digest,
      holdoutStartIso
    });
    assert.ok(userPrompt.includes('PARENT FORENSIC ROOT-CAUSE DIGEST'));
    assert.ok(userPrompt.includes('minLotDdAmplificationRatio'));

    // Verify firewall throws if a Holdout key OR Holdout-window date is poisoned into digest
    const poisonedKey = { ...JSON.parse(JSON.stringify(digest)), holdoutSummary: { netR: 99 } };
    assert.throws(() => assertNoHoldoutLeakage(poisonedKey, { holdoutStartIso }), /HOLDOUT_LEAKAGE/);
    const poisonedDate = { ...JSON.parse(JSON.stringify(digest)), leakedDate: '2026-05-01' };
    assert.throws(() => assertNoHoldoutLeakage(poisonedDate, { holdoutStartIso }), /HOLDOUT_LEAKAGE/);
  });

  // --------------------------------------------------------------------------
  // CHECK 4: CLI `--provider mock --parent-strategy <custom> --parent-forensics ... --max-candidates 1 --dry-run`
  // --------------------------------------------------------------------------
  await test('Check 4: End-to-end CLI parse & mock run with --parent-strategy + --parent-forensics produces Gen-2 lineage & zero LIVE transitions', async () => {
    const parsed = parseCliArgs([
      '--provider', 'mock',
      '--parent-strategy', 'src/strategies/staging/strat_regime_adaptive_2026_session_regime_combo_v1.1.0.strategy.js',
      '--parent-forensics', 'data/candidate4_3y_mixed_forensics_blinded.json',
      '--max-candidates', '1',
      '--no-telegram',
      '--dry-run'
    ]);
    assert.equal(parsed.provider, 'mock');
    assert.equal(parsed.maxCandidates, 1);
    assert.equal(parsed.diversityMode, 'dd-compression');
    assert.equal(parsed.noTelegram, true);
    assert.equal(parsed.dryRun, true);
    assert.ok(parsed.parentStrategyPath.includes('session_regime_combo'));
    assert.ok(parsed.parentForensicsPath.includes('candidate4_3y_mixed_forensics_blinded.json'));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4d_cli_'));
    const tmpDatasetPath = path.join(tmpDir, 'synthetic_h1.json');
    const tmpParentPath = path.join(tmpDir, 'custom_parent.strategy.js');
    const tmpRegPath = path.join(tmpDir, 'registry.json');
    const tmpStagingDir = path.join(tmpDir, 'staging');
    try {
      fs.writeFileSync(tmpDatasetPath, JSON.stringify(makeSyntheticDataset(1050)), 'utf8');
      fs.writeFileSync(tmpParentPath, candidate4Source, 'utf8');

      const summary = await runEvolutionCycle({
        provider: 'mock',
        maxCandidates: 1,
        registryMode: 'file',
        registryPath: tmpRegPath,
        parentStrategyPath: tmpParentPath,
        parentForensicsPath: CANDIDATE4_FORENSICS_PATH,
        datasetPath: tmpDatasetPath,
        stagingDir: tmpStagingDir,
        noTelegram: true,
        dryRun: true,
        screeningStride: 4,
        silent: true
      });

      assert.equal(summary.parentStrategyId, CANDIDATE4_KEY);
      assert.equal(summary.parentGeneration, 1);
      assert.equal(summary.results.length, 1);
      const r = summary.results[0];
      assert.equal(r.generated, true);
      assert.equal(r.parentStrategyId, CANDIDATE4_KEY);
      assert.equal(r.parentSha256, candidate4Sha);
      assert.equal(r.generation, 2);
      assert.deepEqual(r.lineagePath, [BASELINE_MIRROR_KEY, CANDIDATE4_KEY, r.strategyKey]);
      assert.notEqual(r.finalState, 'LIVE');

      // Confirm persisted registry has Gen 0, Gen 1, Gen 2 and ZERO LIVE entries
      const persisted = JSON.parse(fs.readFileSync(tmpRegPath, 'utf8'));
      assert.equal(persisted.strategies[BASELINE_MIRROR_KEY].generation, 0);
      assert.equal(persisted.strategies[CANDIDATE4_KEY].generation, 1);
      assert.equal(persisted.strategies[r.strategyKey].generation, 2);
      for (const rec of Object.values(persisted.strategies)) {
        assert.notEqual(rec.state, 'LIVE');
      }

      // Confirm locked baseline strategy file was untouched
      assert.equal(computeSourceSha256(fs.readFileSync(BASELINE_PATH, 'utf8')), baselineSha);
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
