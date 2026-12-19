/**
 * ============================================================================
 * test_phase4h_ex_nas100_and_shadow_graduation.mjs — Phase 4H Verification Suite
 * ============================================================================
 * Covers:
 *   1. Blinded firewall (`assertNoHoldoutLeakage`) on `phase4h_ex_nas100_audit_blinded.json`
 *      + strict Holdout budget cap (`selectPhase4hStage3Winner` returns <= 1 winner;
 *      `0` if no Stage-2 winner; M2-exNAS native prioritized over M1-exNAS micro).
 *   2. `shadowGuardrails.js`: auto-quarantine at `4.52% >= 4.50%` virtual DD
 *      (`SHADOW_DD_CAP_BREACH`), immediate kill on single `SANDBOX_TIMEOUT` /
 *      `STRATEGY_CONTRACT_VIOLATION`, rolling 20-bar `> 250ms` p95 latency warning,
 *      and Slot-1 Baseline Mirror protection (NEVER auto-quarantined).
 *   3. `shadowGraduationJudge.js`: `CONTINUE_SHADOW` on `< 15` days / `< 25` trades,
 *      mirror parity block (`< 98%` or `> 0.15R` drift), severe decay block (`< 65%`
 *      of sealed Holdout ExpR), and full 5/5 PASS -> `READY_FOR_PHASE5_FOUNDER_APPROVAL`
 *      + valid frozen `ticketSha256` with `PHASE4_LIVE_PROMOTION_FORBIDDEN` intact.
 *   4. CLI smoke test: `scripts/run_shadow_graduation_check.mjs --dry-run` exits cleanly.
 * ============================================================================
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PHASE4H_SCENARIOS,
  selectPhase4hStage3Winner,
  DEFAULT_PHASE4H_OUT_PATH
} from '../scripts/run_phase4h_ex_nas100_gate.mjs';
import {
  SHADOW_GUARDRAIL_THRESHOLDS,
  evaluateShadowCandidateHealth,
  enforceShadowCandidateHealth
} from '../src/evolution/shadowGuardrails.js';
import {
  SHADOW_GRADUATION_THRESHOLDS,
  judgeShadowGraduation
} from '../src/evolution/shadowGraduationJudge.js';
import {
  createStrategyRegistry,
  ensureBaselineShadowMirror
} from '../src/evolution/strategyRegistry.js';
import { assertNoHoldoutLeakage } from '../src/evolution/telemetryCollector.js';
import { runShadowGraduationCheck } from '../scripts/run_shadow_graduation_check.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const BASELINE_PATH = path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js');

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

function makeSyntheticClosedTrades({ count = 28, days = 18, avgR = 0.25, winR = 1.5, lossR = -0.8 } = {}) {
  const trades = [];
  const startMs = Date.parse('2026-06-01T08:00:00.000Z');
  // Alternate wins & losses to hit target positive PF & expectancy
  for (let i = 0; i < count; i++) {
    const dayIdx = i % days;
    const openIso = new Date(startMs + dayIdx * 86400000 + (i % 4) * 3600000).toISOString();
    const closeIso = new Date(startMs + dayIdx * 86400000 + ((i % 4) + 2) * 3600000).toISOString();
    const isWin = i % 2 === 0;
    const r = avgR <= 0
      ? (isWin ? 0.35 : -0.60)
      : (isWin ? winR : lossR);
    trades.push({
      tradeId: `sh_tr_${i}`,
      symbol: i % 3 === 0 ? 'XAUUSD' : 'EURUSD',
      openedAtUtc: openIso,
      closedAtUtc: closeIso,
      realizedR: r,
      netPnlUsd: r * 60
    });
  }
  return trades;
}

function makeHealthyMirrorAccount({ matchPct = 99.0, driftR = 0.04, degradedPct = 1.0, maxDdPct = 2.5 } = {}) {
  const slots = 100;
  const matched = Math.round((matchPct / 100) * slots);
  const mirrorOnly = slots - matched;
  const degradedCount = Math.round((degradedPct / 100) * slots);
  return {
    strategyKey: 'strat_regime_adaptive_2026@1.0.0',
    isBaselineMirror: true,
    equityUsd: 10000 * (1 - maxDdPct / 100),
    highWaterMarkUsd: 10000,
    maxDrawdownPct: maxDdPct,
    evaluationCount: slots,
    degradedQuoteCount: degradedCount,
    divergenceStats: {
      slotsCompared: slots,
      matchingDirectionSlots: matched,
      shadowOnlySignals: mirrorOnly,
      liveOnlySignals: 0
    },
    mirrorParityLog: Array.from({ length: 20 }, (_, i) => ({
      slotUtcIso: `2026-06-${String(i + 1).padStart(2, '0')}T12:00:00.000Z`,
      exactParity: i < Math.round((matchPct / 100) * 20),
      degradedQuoteBar: i < Math.round((degradedPct / 100) * 20),
      fillDriftR: driftR
    })),
    closedTrades: []
  };
}

async function main() {
  console.log('================================================================================');
  console.log('🧪 PHASE 4H TEST SUITE: ex-NAS100 GATE, GUARDRAILS & 5-GATE SHADOW GRADUATION');
  console.log('================================================================================');

  // --------------------------------------------------------------------------
  // CHECK 1: Blinded Firewall + Strict <= 1 Stage-3 Holdout Selector
  // --------------------------------------------------------------------------
  await test('Check 1: Phase 4H ex-NAS100 scenarios, <= 1 Stage-3 priority selector (M2-exNAS > M1-exNAS), & Holdout firewall', async () => {
    assert.equal(PHASE4H_SCENARIOS.length, 2);
    assert.deepEqual(PHASE4H_SCENARIOS[0].excludeSymbols, ['NAS100']);
    assert.deepEqual(PHASE4H_SCENARIOS[1].excludeSymbols, ['NAS100']);

    // Zero qualifying pairs -> returns null (0 Holdout consumed!)
    assert.equal(selectPhase4hStage3Winner([
      { scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', scenarioPriority: 1, stage2Passed: false, absoluteFloorsPassed: false, candidateOos: { killSwitchFolds: 0, continuousScore: 1.5 } },
      { scenarioId: 'M1_10K_MICRO_001_EX_NAS100', scenarioPriority: 2, stage2Passed: true, absoluteFloorsPassed: true, candidateOos: { killSwitchFolds: 1, continuousScore: 2.2 } }
    ]), null);

    // M2-exNAS native prioritized over M1-exNAS micro; highest score wins inside M2-exNAS
    const winner = selectPhase4hStage3Winner([
      { strategyKey: 'microBest@1.4.0', scenarioId: 'M1_10K_MICRO_001_EX_NAS100', scenarioPriority: 2, stage2Passed: true, absoluteFloorsPassed: true, candidateOos: { killSwitchFolds: 0, continuousScore: 3.1 } },
      { strategyKey: 'nativeLow@1.4.0', scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', scenarioPriority: 1, stage2Passed: true, absoluteFloorsPassed: true, candidateOos: { killSwitchFolds: 0, continuousScore: 1.2 } },
      { strategyKey: 'nativeHigh@1.4.0', scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', scenarioPriority: 1, stage2Passed: true, absoluteFloorsPassed: true, candidateOos: { killSwitchFolds: 0, continuousScore: 1.8 } }
    ]);
    assert.equal(winner.strategyKey, 'nativeHigh@1.4.0');
    assert.equal(winner.scenarioId, 'M2_25K_NATIVE_010_EX_NAS100');

    if (fs.existsSync(DEFAULT_PHASE4H_OUT_PATH)) {
      const art = JSON.parse(fs.readFileSync(DEFAULT_PHASE4H_OUT_PATH, 'utf8'));
      const mixedCalPath = path.join(ROOT, 'data/baseline_3y_mixed_calibration.json');
      const holdoutStartIso = fs.existsSync(mixedCalPath)
        ? JSON.parse(fs.readFileSync(mixedCalPath, 'utf8'))?.baselineReport?.config?.holdoutStartIso || '2026-04-24T13:00:00.000Z'
        : '2026-04-24T13:00:00.000Z';
      assertNoHoldoutLeakage(art, { holdoutStartIso });
      assert.equal(art.matrix.length, 8);
    }
  });

  // --------------------------------------------------------------------------
  // CHECK 2: Shadow Auto-Quarantine Guardrails (DD >= 4.50%, Runtime Kill, Latency Drift, Mirror Protection)
  // --------------------------------------------------------------------------
  await test('Check 2: shadowGuardrails auto-quarantines at 4.52% DD & single SANDBOX_TIMEOUT/CONTRACT violation, warns >250ms p95, protects Mirror', async () => {
    assert.equal(SHADOW_GUARDRAIL_THRESHOLDS.MAX_VIRTUAL_DD_PCT, 4.5);

    // 2A. Hard Virtual DD Rollback (4.52% >= 4.50%) -> QUARANTINED in registry
    const reg = createStrategyRegistry({ mode: 'memory' });
    await ensureBaselineShadowMirror(reg, { baselinePath: BASELINE_PATH });
    const cand = await reg.registerCandidate({
      id: 'strat_shadow_dd_test',
      version: '1.4.0',
      sourceCode: 'export const manifest = {}; export function evaluateSnapshot() { return []; }',
      hypothesis: 'Test challenger auto-quarantine at 4.52% virtual DD.',
      changedDimensions: ['volatilityShockCeiling']
    });
    await reg.transitionState(cand.strategyKey, 'SHADOW');

    const ddHealth = await enforceShadowCandidateHealth({
      candidateRecord: cand,
      virtualEquity: 9548, // 4.52% DD from $10,000 HWM
      virtualHighWaterMark: 10000,
      runtimeEvents: [],
      recentLatenciesMs: [40, 45, 50],
      registry: reg
    });
    assert.equal(ddHealth.quarantined, true);
    assert.equal(ddHealth.reason, 'SHADOW_DD_CAP_BREACH');
    assert.equal(ddHealth.virtualDdPct, 4.52);
    assert.equal(ddHealth.adminAlert.level, 'CRITICAL');
    assert.equal(reg.getStrategy(cand.strategyKey).state, 'QUARANTINED');

    // 2B. Single SANDBOX_TIMEOUT / STRATEGY_CONTRACT_VIOLATION -> immediate quarantine
    const rtTimeout = evaluateShadowCandidateHealth({
      candidateRecord: { strategyKey: 'strat_rt@1.4.0' },
      virtualEquity: 10000,
      virtualHighWaterMark: 10000,
      runtimeEvents: [{ code: 'SANDBOX_TIMEOUT', message: 'Exceeded 2000ms' }]
    });
    assert.equal(rtTimeout.quarantined, true);
    assert.equal(rtTimeout.reason, 'SHADOW_RUNTIME_VIOLATION');

    const rtContract = evaluateShadowCandidateHealth({
      candidateRecord: { strategyKey: 'strat_rt@1.4.0' },
      virtualEquity: 10000,
      virtualHighWaterMark: 10000,
      runtimeEvents: [{ code: 'STRATEGY_CONTRACT_VIOLATION', message: 'Invalid intent' }]
    });
    assert.equal(rtContract.quarantined, true);
    assert.equal(rtContract.reason, 'SHADOW_RUNTIME_VIOLATION');

    // 2C. Rolling 20-bar p95 latency > 250ms -> non-fatal SHADOW_LATENCY_DRIFT warning
    const latencies = Array.from({ length: 20 }, (_, i) => (i < 18 ? 120 : 285));
    const latHealth = evaluateShadowCandidateHealth({
      candidateRecord: { strategyKey: 'strat_lat@1.4.0' },
      virtualEquity: 9900,
      virtualHighWaterMark: 10000,
      recentLatenciesMs: latencies
    });
    assert.equal(latHealth.quarantined, false);
    assert.equal(latHealth.action, 'WARN_ONLY');
    assert.equal(latHealth.reason, 'SHADOW_LATENCY_DRIFT');
    assert.ok(latHealth.p95LatencyMs > 250);

    // 2D. Slot-1 Baseline Shadow Mirror NEVER auto-quarantined even at 8% DD
    const mirror = reg.getStrategy('strat_regime_adaptive_2026@1.0.0');
    const mirrorHealth = await enforceShadowCandidateHealth({
      candidateRecord: mirror,
      virtualEquity: 9200, // 8.00% DD
      virtualHighWaterMark: 10000,
      degradedQuoteBar: true,
      mirrorParityDrift: true,
      registry: reg
    });
    assert.equal(mirrorHealth.quarantined, false);
    assert.equal(mirrorHealth.isBaselineMirror, true);
    assert.equal(reg.getStrategy('strat_regime_adaptive_2026@1.0.0').state, 'SHADOW');
  });

  // --------------------------------------------------------------------------
  // CHECK 3: 5-Gate Shadow Graduation Judge & Tamper-Evident Phase 5 Ticket
  // --------------------------------------------------------------------------
  await test('Check 3: shadowGraduationJudge enforces CONTINUE_SHADOW, parity/decay blocks, and 5/5 READY_FOR_PHASE5_FOUNDER_APPROVAL ticket with no-LIVE lock', async () => {
    assert.equal(SHADOW_GRADUATION_THRESHOLDS.MIN_SHADOW_TRADING_DAYS, 15);
    assert.equal(SHADOW_GRADUATION_THRESHOLDS.MIN_SHADOW_CLOSED_TRADES, 25);

    const challengerRec = {
      strategyKey: 'strat_gen4_winner@1.4.0',
      sha256: 'ae75eaa785d50000000000000000000000000000000000000000000000000000',
      generation: 4,
      lineagePath: ['strat_regime_adaptive_2026@1.0.0', 'strat_gen4_winner@1.4.0'],
      state: 'SHADOW',
      deploymentProfile: { scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', initialEquityUsd: 25000, minLot: 0.10, lotStep: 0.10, excludeSymbols: ['NAS100'] },
      _sealedAdminOnly: { trades: 40, netR: 12.0, expectancyR: 0.30, profitFactor: 1.55, maxDrawdownPct: 2.8 }
    };

    // 3A. Insufficient days/trades (< 15 days / < 25 trades) -> CONTINUE_SHADOW
    const early = judgeShadowGraduation({
      challengerRecord: challengerRec,
      challengerAccount: {
        equityUsd: 25400,
        highWaterMarkUsd: 25600,
        maxDrawdownPct: 1.2,
        closedTrades: makeSyntheticClosedTrades({ count: 10, days: 8, avgR: 0.30, winR: 1.4, lossR: -0.8 }),
        runtimeEvents: []
      },
      mirrorAccount: makeHealthyMirrorAccount({ matchPct: 99.0, driftR: 0.05 })
    });
    assert.equal(early.verdict, 'CONTINUE_SHADOW');
    assert.equal(early.handoffTicket, null);

    // 3B. Mirror parity block (< 98% match or > 0.15R drift)
    const badParity = judgeShadowGraduation({
      challengerRecord: challengerRec,
      challengerAccount: {
        equityUsd: 26200,
        highWaterMarkUsd: 26500,
        maxDrawdownPct: 2.1,
        closedTrades: makeSyntheticClosedTrades({ count: 30, days: 18, avgR: 0.35, winR: 1.5, lossR: -0.8 }),
        runtimeEvents: []
      },
      mirrorAccount: makeHealthyMirrorAccount({ matchPct: 95.0, driftR: 0.22 })
    });
    assert.equal(badParity.verdict, 'CONTINUE_SHADOW');
    assert.equal(badParity.gates.find((g) => g.name === 'BASELINE_MIRROR_PARITY').passed, false);

    // 3C. Severe decay block (< 65% of sealed Holdout ExpR 0.30 -> requires >= 0.195R)
    const decayed = judgeShadowGraduation({
      challengerRecord: challengerRec,
      challengerAccount: {
        equityUsd: 25200,
        highWaterMarkUsd: 25600,
        maxDrawdownPct: 2.0,
        // avgR = (0.95 - 0.85) / 2 = +0.05R (< 65% of 0.30R!)
        closedTrades: makeSyntheticClosedTrades({ count: 30, days: 18, avgR: 0.05, winR: 0.95, lossR: -0.85 }),
        runtimeEvents: []
      },
      mirrorAccount: makeHealthyMirrorAccount({ matchPct: 99.0, driftR: 0.04 })
    });
    assert.equal(decayed.verdict, 'QUARANTINED');
    assert.equal(decayed.gates.find((g) => g.name === 'LIVE_VS_HOLDOUT_DECAY_CHECK').passed, false);

    // 3D. Full 5/5 PASS -> READY_FOR_PHASE5_FOUNDER_APPROVAL + tamper-evident frozen ticket + PHASE4_LIVE_PROMOTION_FORBIDDEN intact
    const tmpTickets = fs.mkdtempSync(path.join(os.tmpdir(), 'p4h_tickets_'));
    try {
      const grad = judgeShadowGraduation({
        challengerRecord: challengerRec,
        challengerAccount: {
          equityUsd: 26800,
          highWaterMarkUsd: 27200,
          maxDrawdownPct: 2.4,
          // avgR = (1.5 - 0.8) / 2 = +0.35R (>= 65% of 0.30R), PF = 1.88 >= 1.10
          closedTrades: makeSyntheticClosedTrades({ count: 30, days: 18, avgR: 0.35, winR: 1.5, lossR: -0.8 }),
          runtimeEvents: []
        },
        mirrorAccount: makeHealthyMirrorAccount({ matchPct: 99.0, driftR: 0.05, degradedPct: 1.0, maxDdPct: 2.5 }),
        ticketsDir: tmpTickets,
        writeTicket: true,
        nowIso: '2026-06-25T00:00:00.000Z'
      });

      assert.equal(grad.verdict, 'READY_FOR_PHASE5_FOUNDER_APPROVAL');
      assert.equal(grad.passedGates, 5);
      assert.ok(Object.isFrozen(grad));
      assert.ok(grad.handoffTicket && Object.isFrozen(grad.handoffTicket));
      assert.equal(grad.handoffTicket.requiredManualApproval, true);
      assert.equal(grad.handoffTicket.autoLivePromotionForbidden, true);
      assert.equal(grad.handoffTicket.autoRollbackDdPct, 4.5);
      assert.ok(fs.existsSync(grad.ticketFilePath));

      // Verify tamper-evident ticketSha256 matches canonical ticket body
      const { ticketSha256, ...body } = grad.handoffTicket;
      const recomputed = crypto.createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
      assert.equal(ticketSha256, recomputed);

      // Confirm PHASE4_LIVE_PROMOTION_FORBIDDEN remains strictly enforced in strategyRegistry!
      const reg = createStrategyRegistry({ mode: 'memory' });
      const rec = await reg.registerCandidate({
        id: 'strat_gen4_winner',
        version: '1.4.0',
        sourceCode: 'export const manifest = {}; export function evaluateSnapshot() { return []; }',
        hypothesis: 'Verify LIVE promotion remains forbidden even after graduation ticket.',
        changedDimensions: ['volatilityShockCeiling']
      });
      await assert.rejects(
        () => reg.transitionState(rec.strategyKey, 'LIVE'),
        (err) => err.code === 'PHASE4_LIVE_PROMOTION_FORBIDDEN'
      );
    } finally {
      fs.rmSync(tmpTickets, { recursive: true, force: true });
    }
  });

  // --------------------------------------------------------------------------
  // CHECK 4: Daily Shadow Graduation CLI Smoke Test (--dry-run)
  // --------------------------------------------------------------------------
  await test('Check 4: run_shadow_graduation_check CLI --dry-run runs cleanly & formats admin digest', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4h_cli_'));
    try {
      const regFile = path.join(tmpDir, 'reg.json');
      const ledgerFile = path.join(tmpDir, 'ledger.json');
      const reg = createStrategyRegistry({ mode: 'file', filePath: regFile });
      await ensureBaselineShadowMirror(reg, { baselinePath: BASELINE_PATH });

      const out = await runShadowGraduationCheck({
        registryPath: regFile,
        ledgerPath: ledgerFile,
        dryRun: true,
        noTelegram: true,
        silent: true
      });
      assert.equal(out.slotUsage.activeTotal, 1);
      assert.equal(out.slotUsage.mirrorCount, 1);
      assert.ok(out.digest.includes('DAILY SHADOW MODE HEALTH'));
      assert.ok(out.digest.includes('ZERO automated LIVE promotions'));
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
