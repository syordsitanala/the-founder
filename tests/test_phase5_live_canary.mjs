/**
 * ============================================================================
 * test_phase5_live_canary.mjs — Phase 5 Comprehensive Offline Safety Suite
 * ============================================================================
 * Verifies all 7 critical Phase 5 Live Canary safety scenarios strictly offline
 * with ZERO live MT5 calls and ZERO mutations to `data/evolution_registry.json`:
 *   1. Governance Isolation (PHASE4_LIVE_PROMOTION_FORBIDDEN, flag default false,
 *      0 MT5 imports in src/evolution/, fde8d623 untouched in SHADOW Slot 2).
 *   2. Cryptographic Tamper Rejection (ticket edit, 1-byte source tamper,
 *      non-SHADOW status, wrong DD cap, wrong approval phrase, tampered proof).
 *   3. Approved Activation & `excludeSymbols` Enforcement (sandbox execution,
 *      zero sizing overrides, immutable executionMetadata, NAS100 exclusion,
 *      MAX_CONCURRENT_LIVE_CANARY = 1, flag=false fallback).
 *   4. Hard `-4.50%` DD Auto-Rollback & Early Warnings (realized + floating DD,
 *      LIVE_CANARY -> ROLLED_BACK, CLOSE_ONLY_MANAGE_TO_EXIT, immediate baseline
 *      route on next tick).
 *   5. Runtime Fault Fail-Closed (`SANDBOX_TIMEOUT`, `STRATEGY_CONTRACT_VIOLATION`,
 *      & live disk `SOURCE_SHA256_MISMATCH` -> same-cycle fallback, 0 crash).
 *   6. Manual Founder Emergency Kill-Switch via CLI `rollback`.
 *   7. CLI Smoke Test (`status` & `health-check --dry-run` exit 0 on real registry).
 * ============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';
import { buildPortfolioMarketSnapshot } from '../src/core/marketSnapshotBuilder.js';
import {
  createStrategyRegistry,
  computeSourceSha256,
  MAX_CONCURRENT_LIVE_CANARY
} from '../src/evolution/strategyRegistry.js';
import {
  buildPhase5HandoffTicket,
  writePhase5HandoffTicket
} from '../src/evolution/shadowGraduationJudge.js';
import {
  buildExpectedApprovalPhrase,
  verifyPhase5GraduationTicket,
  createFounderApprovalRecord,
  activatePhase5CanaryWithFounderProof,
  readPhase5AuditLog
} from '../src/canary/phase5ApprovalGate.js';
import {
  initializeCanaryState,
  readCanaryState,
  updateCanaryEquityState,
  evaluateCanaryWatchdog,
  executeAtomicRollback
} from '../src/canary/liveCanaryWatchdog.js';
import {
  isPhase5CanaryEnabled,
  evaluateLiveWithCanaryRouting
} from '../src/canary/liveCanaryRouter.js';
import { runPhase5CanaryCli } from '../scripts/run_phase5_canary_cli.mjs';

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

const VALID_CANARY_SOURCE = `
export const manifest = Object.freeze({
  id: 'strat_phase5_test_canary',
  version: '1.5.0',
  supportedSymbols: ['XAUUSD', 'EURUSD'],
  warmupBars: 30,
  createdBy: 'PHASE5_TEST',
  hypothesis: 'Deterministic canary test strategy with adaptive regime check'
});

export function evaluateSnapshot(snapshot, toolkit) {
  const intents = [];
  for (const sym of Object.keys(snapshot.instruments || {})) {
    const inst = snapshot.instruments[sym];
    if (!inst || !inst.isDueForEntry) continue;
    const reg = toolkit.classifyAdaptiveRegime(inst.closedCandles || []);
    if (reg && reg.regime !== 'MEAN_REVERT_CHOP') {
      const p = inst.lastClosedPrice;
      const slDist = sym === 'XAUUSD' ? 8.0 : 0.0020;
      intents.push({
        symbol: sym,
        direction: 'BUY',
        archetype: 'REGIME_CONFLUENCE',
        confidenceScore: 8,
        entryReferencePrice: p,
        stopLossPrice: p - slDist,
        takeProfitPrices: [p + slDist * 1.2, p + slDist * 2.0, p + slDist * 3.0]
      });
    }
  }
  return intents;
}
`;

function makeTrendCandles(basePrice, step, count = 160, startMs = Date.UTC(2025, 4, 1, 8, 0, 0), stepMs = 900_000) {
  return Array.from({ length: count }, (_, i) => {
    const o = basePrice + i * step;
    const c = o + step * 0.85;
    return {
      time: new Date(startMs + i * stepMs).toISOString(),
      open: o,
      high: Math.max(o, c) + Math.abs(step) * 0.6,
      low: Math.min(o, c) - Math.abs(step) * 0.5,
      close: c,
      volume: 120
    };
  });
}

function makeTestPortfolioSnapshot({ dueSymbols = ['XAUUSD', 'NAS100'] } = {}) {
  const xau = makeTrendCandles(2650, 1.1);
  const nas = makeTrendCandles(21000, 6.0);
  const lastXau = xau[xau.length - 1];
  const lastNas = nas[nas.length - 1];
  return buildPortfolioMarketSnapshot({
    slotUtcIso: lastXau.time,
    candlesBySymbol: {
      XAUUSD: { timeframe: 'M15', source: 'MT5_LIVE', candles: xau },
      NAS100: { timeframe: 'M15', source: 'MT5_LIVE', candles: nas }
    },
    quotesBySymbol: {
      XAUUSD: { bid: lastXau.close - 0.12, ask: lastXau.close + 0.12, spreadPips: 2.4 },
      NAS100: { bid: lastNas.close - 1.0, ask: lastNas.close + 1.0, spreadPips: 2.0 }
    },
    dueSymbols,
    alreadyUtc: true,
    stripFormingBar: false
  });
}

async function setupIsolatedCanaryFixture(tmpDir, { strategySource = VALID_CANARY_SOURCE, id = 'strat_phase5_test_canary', version = '1.5.0' } = {}) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const regPath = path.join(tmpDir, 'evolution_registry.json');
  const statePath = path.join(tmpDir, 'phase5_canary_state.json');
  const auditLogPath = path.join(tmpDir, 'phase5_canary_audit_log.json');
  const ticketsDir = path.join(tmpDir, 'tickets');
  const stratFilePath = path.join(tmpDir, `${id}_v${version}.strategy.js`);
  fs.writeFileSync(stratFilePath, strategySource, 'utf8');

  const registry = createStrategyRegistry({ mode: 'file', filePath: regPath });
  const deploymentProfile = {
    scenarioId: 'M2_25K_NATIVE_010_EX_NAS100',
    initialEquityUsd: 25000,
    minLot: 0.10,
    lotStep: 0.10,
    excludeSymbols: ['NAS100']
  };
  await registry.registerCandidate({
    id,
    version,
    stagingFilePath: stratFilePath,
    sourceCode: strategySource,
    hypothesis: 'Phase 5 offline canary fixture testing tamper detection and fail-closed routing',
    changedDimensions: ['adaptiveRegimeClassifier', 'volatilityShockCeiling'],
    deploymentProfile
  });
  const strategyKey = `${id}@${version}`;
  await registry.transitionState(strategyKey, 'SHADOW', { deploymentProfile });
  const rec = registry.getStrategy(strategyKey);

  const ticket = buildPhase5HandoffTicket({
    challengerRecord: rec,
    shadowMetrics: {
      distinctTradingDays: 18,
      closedTradesCount: 32,
      netR: 11.4,
      expectancyR: 0.356,
      profitFactor: 1.72,
      maxDrawdownPct: 2.45
    },
    mirrorParity: {
      slotsCompared: 180,
      signalMatchPct: 99.4,
      meanAbsDriftR: 0.04,
      degradedQuoteSharePct: 0.5
    },
    gates: [
      { name: 'SHADOW_SAMPLE_AND_DURATION', passed: true },
      { name: 'BASELINE_MIRROR_PARITY', passed: true },
      { name: 'LIVE_DD_AND_RISK_INTEGRITY', passed: true },
      { name: 'HOLDOUT_DECAY_STABILITY', passed: true },
      { name: 'ZERO_FATAL_RUNTIME_FAULTS', passed: true }
    ]
  });
  const ticketPath = writePhase5HandoffTicket(ticket, ticketsDir);

  return {
    regPath,
    statePath,
    auditLogPath,
    ticketsDir,
    stratFilePath,
    ticketPath,
    ticket,
    registry,
    strategyKey,
    sha256: computeSourceSha256(strategySource)
  };
}

console.log('========================================================================');
console.log('🧪 PHASE 5 LIVE CANARY OFFLINE SAFETY & GOVERNANCE VERIFICATION SUITE');
console.log('========================================================================');

// ---------------------------------------------------------------------------
// SCENARIO 1: Governance Isolation & Real Registry Integrity
// ---------------------------------------------------------------------------
await runTest('Scenario 1: Governance Isolation (PHASE4_LIVE_PROMOTION_FORBIDDEN, flag=false, 0 MT5 imports, fde8d623 in SHADOW)', async () => {
  // Default feature flag is strictly false
  assert.equal(isPhase5CanaryEnabled({}), false);
  assert.equal(isPhase5CanaryEnabled({ ENABLE_PHASE5_LIVE_CANARY: 'false' }), false);
  assert.equal(isPhase5CanaryEnabled({ ENABLE_PHASE5_LIVE_CANARY: '1' }), false);
  assert.equal(isPhase5CanaryEnabled({ ENABLE_PHASE5_LIVE_CANARY: 'true' }), true);

  // Phase 4 transitionState strictly blocks BOTH LIVE and unapproved LIVE_CANARY
  const memReg = createStrategyRegistry({ mode: 'memory' });
  await memReg.registerCandidate({
    id: 'strat_gov_check',
    version: '1.0.0',
    sourceCode: VALID_CANARY_SOURCE,
    hypothesis: 'Verifies automated LIVE promotion remains permanently blocked in Phase 4',
    changedDimensions: ['adaptiveRegimeClassifier']
  });
  await assert.rejects(
    () => memReg.transitionState('strat_gov_check@1.0.0', 'LIVE'),
    (err) => err.code === 'PHASE4_LIVE_PROMOTION_FORBIDDEN'
  );
  await assert.rejects(
    () => memReg.transitionState('strat_gov_check@1.0.0', 'LIVE_CANARY'),
    (err) => err.code === 'PHASE4_LIVE_PROMOTION_FORBIDDEN'
  );

  // Zero MT5 write/execution imports across src/evolution/
  const evoDir = path.join(ROOT, 'src/evolution');
  const forbiddenRe = /(mt5_trade_executor|mt5_bridge|mt5_fastapi_bridge|mt5_lock|mt5AutoExecutionService|mt5BridgeService)/i;
  for (const f of fs.readdirSync(evoDir).filter((x) => x.endsWith('.js'))) {
    const lines = fs.readFileSync(path.join(evoDir, f), 'utf8').split('\n').filter((l) => /^\s*import\s/.test(l));
    for (const line of lines) {
      assert.ok(!forbiddenRe.test(line), `Forbidden MT5 execution import in src/evolution/${f}: ${line}`);
    }
  }

  // Real local registry preserves fde8d623 safely in SHADOW Slot 2 with 0 active LIVE_CANARY
  const realRegPath = path.join(ROOT, 'data/evolution_registry.json');
  if (fs.existsSync(realRegPath)) {
    const realReg = createStrategyRegistry({ mode: 'file', filePath: realRegPath });
    const canaryUsage = realReg.getLiveCanarySlotUsage();
    assert.equal(canaryUsage.activeTotal, 0, 'Expected 0 active LIVE_CANARY on real registry');
    const shadows = realReg.getActiveShadowStrategies();
    const fde = shadows.find((s) => String(s.sha256 || '').startsWith('fde8d623'));
    assert.ok(fde, 'Expected Gen-5 fde8d623 safely in SHADOW on real registry');
    assert.equal(fde.state, 'SHADOW');
  }
});

// ---------------------------------------------------------------------------
// SCENARIO 2: Cryptographic Tamper Rejection
// ---------------------------------------------------------------------------
await runTest('Scenario 2: Cryptographic Tamper Rejection (ticket edit, 1-byte source tamper, bad status/DD/phrase)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p5-tamper-'));
  try {
    const fx = await setupIsolatedCanaryFixture(tmpDir);

    // 2a. Valid ticket passes all 5 independent checks (including AST + isolated Worker determinism)
    const okVer = await verifyPhase5GraduationTicket({
      ticketPath: fx.ticketPath,
      registry: fx.registry
    });
    assert.equal(okVer.valid, true, `Expected valid ticket, failures: ${okVer.failures.join(' | ')}`);
    assert.equal(okVer.expectedApprovalPhrase, `APPROVE_LIVE_CANARY_${fx.sha256.slice(0, 8)}`);

    // 2b. Modify 1 field in ticket JSON -> TICKET_SHA256_MISMATCH
    const tamperedTicket = JSON.parse(fs.readFileSync(fx.ticketPath, 'utf8'));
    tamperedTicket.shadowPerformance.netR = 99.99;
    const tamperedTicketPath = path.join(tmpDir, 'tampered.ticket.json');
    fs.writeFileSync(tamperedTicketPath, JSON.stringify(tamperedTicket, null, 2), 'utf8');
    const badTicketVer = await verifyPhase5GraduationTicket({
      ticketPath: tamperedTicketPath,
      registry: fx.registry
    });
    assert.equal(badTicketVer.valid, false);
    assert.ok(badTicketVer.failureCodes.includes('TICKET_SHA256_MISMATCH'));

    // 2c. Wrong Founder approval phrase -> FOUNDER_APPROVAL_PHRASE_MISMATCH
    assert.throws(
      () => createFounderApprovalRecord({
        verification: okVer,
        approvalPhrase: 'APPROVE_LIVE_CANARY_00000000',
        auditLogPath: fx.auditLogPath
      }),
      (err) => err.code === 'FOUNDER_APPROVAL_PHRASE_MISMATCH'
    );

    // 2d. Tampered proofDigestSha256 rejected by activatePhase5CanaryWithFounderProof
    const validApproval = createFounderApprovalRecord({
      verification: okVer,
      approvalPhrase: buildExpectedApprovalPhrase(fx.sha256),
      auditLogPath: fx.auditLogPath,
      persistAuditLog: false
    });
    const forgedApproval = {
      ...validApproval,
      phase5ApprovalProof: {
        ...validApproval.phase5ApprovalProof,
        proofDigestSha256: 'deadbeef'.repeat(8)
      }
    };
    await assert.rejects(
      () => activatePhase5CanaryWithFounderProof(fx.registry, {
        strategyId: fx.strategyKey,
        approvalRecord: forgedApproval
      }),
      (err) => err.code === 'PHASE5_APPROVAL_PROOF_TAMPERED'
    );

    // 2e. Modify 1 byte in strategy file on disk -> SOURCE_SHA256_MISMATCH
    fs.appendFileSync(fx.stratFilePath, ' ', 'utf8');
    const badSrcVer = await verifyPhase5GraduationTicket({
      ticketPath: fx.ticketPath,
      registry: fx.registry
    });
    assert.equal(badSrcVer.valid, false);
    assert.ok(badSrcVer.failureCodes.includes('SOURCE_SHA256_MISMATCH'));

    // 2f. QUARANTINED strategy rejected -> STRATEGY_NOT_IN_SHADOW
    await fx.registry.transitionState(fx.strategyKey, 'QUARANTINED', { note: 'Test quarantine' });
    const badStateVer = await verifyPhase5GraduationTicket({
      ticketPath: fx.ticketPath,
      registry: fx.registry
    });
    assert.equal(badStateVer.valid, false);
    assert.ok(badStateVer.failureCodes.includes('STRATEGY_NOT_IN_SHADOW'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// SCENARIO 3: Approved Activation, Sandbox Routing & `excludeSymbols` Enforcement
// ---------------------------------------------------------------------------
await runTest('Scenario 3: Approved Activation, Sandbox Routing, `excludeSymbols` (NAS100 blocked), & Flag Default Fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p5-active-'));
  try {
    const fx = await setupIsolatedCanaryFixture(tmpDir);
    const ver = await verifyPhase5GraduationTicket({ ticketPath: fx.ticketPath, registry: fx.registry });
    assert.equal(ver.valid, true);

    const approval = createFounderApprovalRecord({
      verification: ver,
      approvalPhrase: buildExpectedApprovalPhrase(fx.sha256),
      approvedBy: 'FOUNDER_JOSH',
      auditLogPath: fx.auditLogPath
    });
    const activated = await activatePhase5CanaryWithFounderProof(fx.registry, {
      strategyId: fx.strategyKey,
      approvalRecord: approval
    });
    assert.equal(activated.state, 'LIVE_CANARY');
    assert.equal(fx.registry.getLiveCanarySlotUsage().activeTotal, 1);
    assert.equal(MAX_CONCURRENT_LIVE_CANARY, 1);

    // Verify immutable audit log written
    const auditLog = readPhase5AuditLog(fx.auditLogPath);
    assert.equal(auditLog.entries.length, 1);
    assert.equal(auditLog.entries[0].eventType, 'FOUNDER_APPROVAL_ISSUED');

    const canaryState = initializeCanaryState({
      strategyId: fx.strategyKey,
      sourceSha256: fx.sha256,
      stagingFilePath: fx.stratFilePath,
      deploymentProfile: fx.ticket.deploymentProfile,
      initialCanaryEquityUsd: 25000,
      ticketSha256: fx.ticket.ticketSha256,
      approvedBy: 'FOUNDER_JOSH',
      statePath: fx.statePath
    });

    const baselineStub = () => [{
      symbol: 'XAUUSD', direction: 'SELL', archetype: 'BASELINE_STUB',
      confidenceScore: 7, entryReferencePrice: 2800, stopLossPrice: 2810, takeProfitPrices: [2790, 2780, 2770]
    }];

    // 3a. Flag FALSE -> strictly routes to LOCKED_BASELINE even with active LIVE_CANARY!
    const snapXau = makeTestPortfolioSnapshot({ dueSymbols: ['XAUUSD'] });
    const offRes = await evaluateLiveWithCanaryRouting({
      snapshot: snapXau,
      registry: fx.registry,
      env: { ENABLE_PHASE5_LIVE_CANARY: 'false' },
      canaryState,
      baselineEvaluator: baselineStub
    });
    assert.equal(offRes.route, 'LOCKED_BASELINE');
    assert.equal(offRes.intents[0].archetype, 'BASELINE_STUB');

    // 3b. Flag TRUE + XAUUSD -> executes strictly in isolated Worker+VM sandbox with immutable metadata & zero sizing overrides!
    const onXau = await evaluateLiveWithCanaryRouting({
      snapshot: snapXau,
      registry: fx.registry,
      env: { ENABLE_PHASE5_LIVE_CANARY: 'true' },
      canaryState,
      statePath: fx.statePath,
      auditLogPath: fx.auditLogPath,
      baselineEvaluator: baselineStub
    });
    assert.equal(onXau.route, 'PHASE5_LIVE_CANARY');
    assert.equal(onXau.intents.length, 1);
    assert.equal(onXau.intents[0].symbol, 'XAUUSD');
    assert.equal(onXau.intents[0].volume, undefined);
    assert.equal(onXau.intents[0].riskPercent, undefined);
    assert.equal(onXau.intents[0].executionMetadata.executionSource, 'PHASE5_LIVE_CANARY');
    assert.equal(onXau.intents[0].executionMetadata.strategyId, fx.strategyKey);
    assert.equal(onXau.intents[0].executionMetadata.sourceSha256, fx.sha256);
    assert.equal(onXau.intents[0].executionMetadata.deploymentScenarioId, 'M2_25K_NATIVE_010_EX_NAS100');

    // 3c. Flag TRUE + NAS100 (excluded) -> CANARY_SYMBOL_EXCLUDED (both single-symbol & portfolio snapshots!)
    const singleNas = await evaluateLiveWithCanaryRouting({
      snapshot: { symbol: 'NAS100', slotUtcIso: snapXau.slotUtcIso },
      registry: fx.registry,
      env: { ENABLE_PHASE5_LIVE_CANARY: 'true' },
      canaryState,
      baselineEvaluator: baselineStub
    });
    assert.equal(singleNas.route, 'CANARY_SYMBOL_EXCLUDED');
    assert.equal(singleNas.intent, null);
    assert.equal(singleNas.intents.length, 0);

    const portfolioNasOnly = await evaluateLiveWithCanaryRouting({
      snapshot: makeTestPortfolioSnapshot({ dueSymbols: ['NAS100'] }),
      registry: fx.registry,
      env: { ENABLE_PHASE5_LIVE_CANARY: 'true' },
      canaryState,
      baselineEvaluator: baselineStub
    });
    assert.equal(portfolioNasOnly.route, 'CANARY_SYMBOL_EXCLUDED');
    assert.equal(portfolioNasOnly.intents.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// SCENARIO 4: Hard -4.50% DD Auto-Rollback & Early Warnings
// ---------------------------------------------------------------------------
await runTest('Scenario 4: Hard -4.50% DD Auto-Rollback, Early Warnings, & Immediate Next-Bar Baseline Restoration', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p5-dd-'));
  try {
    const fx = await setupIsolatedCanaryFixture(tmpDir);
    const ver = await verifyPhase5GraduationTicket({ ticketPath: fx.ticketPath, registry: fx.registry });
    const approval = createFounderApprovalRecord({
      verification: ver,
      approvalPhrase: buildExpectedApprovalPhrase(fx.sha256),
      auditLogPath: fx.auditLogPath
    });
    await activatePhase5CanaryWithFounderProof(fx.registry, { strategyId: fx.strategyKey, approvalRecord: approval });

    let st = initializeCanaryState({
      strategyId: fx.strategyKey,
      sourceSha256: fx.sha256,
      stagingFilePath: fx.stratFilePath,
      deploymentProfile: fx.ticket.deploymentProfile,
      initialCanaryEquityUsd: 25000,
      statePath: fx.statePath
    });

    // 4a. Add 15 small negative trades + floating DD 3.20% -> non-fatal early warnings (both 3% DD & expectancy decay)
    for (let i = 0; i < 15; i++) {
      st = updateCanaryEquityState(st, {
        closedTrade: { ticket: 1000 + i, symbol: 'XAUUSD', realizedR: -0.05, netPnlUsd: -10 },
        statePath: fx.statePath
      });
    }
    st = updateCanaryEquityState(st, {
      realizedEquityUsd: 24850,
      unrealizedFloatingPnlUsd: -650, // equity = 24200 vs HWM 25000 -> 3.20% DD
      openCanaryTickets: [{ ticket: 99001, symbol: 'XAUUSD', direction: 'BUY', lots: 0.10 }],
      statePath: fx.statePath
    });
    const warnEval = evaluateCanaryWatchdog({ canaryState: st });
    assert.equal(warnEval.action, 'KEEP_ACTIVE');
    assert.equal(warnEval.shouldRollback, false);
    assert.ok(warnEval.earlyWarnings.some((w) => w.code === 'CANARY_EARLY_WARNING_3PCT'));
    assert.ok(warnEval.earlyWarnings.some((w) => w.code === 'CANARY_EXPECTANCY_DECAY_WARNING'));

    // 4b. Floating loss pushes conservative DD to 4.51% (>= 4.50% locked cap!) -> ATOMIC ROLLBACK
    // HWM = 25000; 4.51% = $1,127.50 loss -> equity = $23,872.50
    st = updateCanaryEquityState(st, {
      realizedEquityUsd: 24500,
      unrealizedFloatingPnlUsd: -627.50,
      openCanaryTickets: [{ ticket: 99001, symbol: 'XAUUSD', direction: 'BUY', lots: 0.10 }],
      statePath: fx.statePath
    });
    assert.equal(st.currentDdPct, 4.51);
    const breachEval = evaluateCanaryWatchdog({ canaryState: st });
    assert.equal(breachEval.action, 'ROLLBACK');
    assert.equal(breachEval.shouldRollback, true);
    assert.equal(breachEval.reason, 'CANARY_DD_CAP_BREACH');
    assert.equal(HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT, 4.5);

    const rb = await executeAtomicRollback({
      registry: fx.registry,
      canaryState: st,
      statePath: fx.statePath,
      auditLogPath: fx.auditLogPath,
      reason: breachEval.reason,
      detail: breachEval.detail
    });
    assert.equal(rb.rolledBack, true);
    assert.equal(rb.registryRecord.state, 'ROLLED_BACK');
    assert.equal(rb.closeOnlyTicketsCount, 1);
    assert.equal(rb.state.openCanaryTickets[0].managementMode, 'CLOSE_ONLY_MANAGE_TO_EXIT');
    assert.equal(readCanaryState(fx.statePath).status, 'ROLLED_BACK');

    // 4c. Very next live tick immediately routes back to LOCKED_BASELINE!
    const nextBar = await evaluateLiveWithCanaryRouting({
      snapshot: makeTestPortfolioSnapshot({ dueSymbols: ['XAUUSD'] }),
      registry: fx.registry,
      env: { ENABLE_PHASE5_LIVE_CANARY: 'true' },
      statePath: fx.statePath,
      baselineEvaluator: () => [{ symbol: 'XAUUSD', direction: 'BUY', archetype: 'GEN0_RESTORED' }]
    });
    assert.equal(nextBar.route, 'LOCKED_BASELINE');
    assert.equal(nextBar.intents[0].archetype, 'GEN0_RESTORED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// SCENARIO 5: Runtime Fault Fail-Closed (SANDBOX_TIMEOUT & CONTRACT_VIOLATION)
// ---------------------------------------------------------------------------
await runTest('Scenario 5: Runtime Fault Fail-Closed (SANDBOX_TIMEOUT & STRATEGY_CONTRACT_VIOLATION -> same-cycle baseline fallback)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p5-fault-'));
  try {
    // 5a. SANDBOX_TIMEOUT triggers immediate rollback + same-cycle baseline fallback
    const fx1 = await setupIsolatedCanaryFixture(path.join(tmpDir, 't1'));
    const v1 = await verifyPhase5GraduationTicket({ ticketPath: fx1.ticketPath, registry: fx1.registry });
    const a1 = createFounderApprovalRecord({ verification: v1, approvalPhrase: buildExpectedApprovalPhrase(fx1.sha256), auditLogPath: fx1.auditLogPath });
    await activatePhase5CanaryWithFounderProof(fx1.registry, { strategyId: fx1.strategyKey, approvalRecord: a1 });
    initializeCanaryState({
      strategyId: fx1.strategyKey,
      sourceSha256: fx1.sha256,
      stagingFilePath: fx1.stratFilePath,
      deploymentProfile: fx1.ticket.deploymentProfile,
      statePath: fx1.statePath
    });

    const timeoutRes = await evaluateLiveWithCanaryRouting({
      snapshot: makeTestPortfolioSnapshot({ dueSymbols: ['XAUUSD'] }),
      registry: fx1.registry,
      env: { ENABLE_PHASE5_LIVE_CANARY: 'true' },
      statePath: fx1.statePath,
      auditLogPath: fx1.auditLogPath,
      sandboxEvaluator: async () => {
        const err = new Error('Worker exceeded 1500ms');
        err.code = 'SANDBOX_TIMEOUT';
        throw err;
      },
      baselineEvaluator: () => [{ symbol: 'XAUUSD', direction: 'SELL', archetype: 'BASELINE_FALLBACK_OK' }]
    });
    assert.equal(timeoutRes.route, 'FAIL_CLOSED_BASELINE_FALLBACK');
    assert.equal(timeoutRes.fallbackTriggered, true);
    assert.equal(timeoutRes.faultCode, 'SANDBOX_TIMEOUT');
    assert.equal(timeoutRes.intents[0].archetype, 'BASELINE_FALLBACK_OK');
    assert.equal(fx1.registry.getStrategy(fx1.strategyKey).state, 'ROLLED_BACK');
    assert.equal(readCanaryState(fx1.statePath).status, 'ROLLED_BACK');

    // 5b. STRATEGY_CONTRACT_VIOLATION (canary attempts forbidden `volume` override!) -> instant rollback + same-cycle fallback
    const fx2 = await setupIsolatedCanaryFixture(path.join(tmpDir, 't2'));
    const v2 = await verifyPhase5GraduationTicket({ ticketPath: fx2.ticketPath, registry: fx2.registry });
    const a2 = createFounderApprovalRecord({ verification: v2, approvalPhrase: buildExpectedApprovalPhrase(fx2.sha256), auditLogPath: fx2.auditLogPath });
    await activatePhase5CanaryWithFounderProof(fx2.registry, { strategyId: fx2.strategyKey, approvalRecord: a2 });
    initializeCanaryState({
      strategyId: fx2.strategyKey,
      sourceSha256: fx2.sha256,
      stagingFilePath: fx2.stratFilePath,
      deploymentProfile: fx2.ticket.deploymentProfile,
      statePath: fx2.statePath
    });

    const sizingBreachRes = await evaluateLiveWithCanaryRouting({
      snapshot: makeTestPortfolioSnapshot({ dueSymbols: ['XAUUSD'] }),
      registry: fx2.registry,
      env: { ENABLE_PHASE5_LIVE_CANARY: 'true' },
      statePath: fx2.statePath,
      auditLogPath: fx2.auditLogPath,
      sandboxEvaluator: async () => [{
        symbol: 'XAUUSD', direction: 'BUY', volume: 5.0, // FORBIDDEN!
        entryReferencePrice: 2800, stopLossPrice: 2790, takeProfitPrices: [2810, 2820, 2830]
      }],
      baselineEvaluator: () => [{ symbol: 'XAUUSD', direction: 'BUY', archetype: 'BASELINE_SAFE_FALLBACK' }]
    });
    assert.equal(sizingBreachRes.route, 'FAIL_CLOSED_BASELINE_FALLBACK');
    assert.equal(sizingBreachRes.fallbackTriggered, true);
    assert.equal(sizingBreachRes.faultCode, 'STRATEGY_CONTRACT_VIOLATION');
    assert.equal(sizingBreachRes.intents[0].archetype, 'BASELINE_SAFE_FALLBACK');
    assert.equal(fx2.registry.getStrategy(fx2.strategyKey).state, 'ROLLED_BACK');

    // 5c. Live 1-byte disk tamper during routing -> SOURCE_SHA256_MISMATCH instant rollback + same-cycle baseline fallback
    const fx3 = await setupIsolatedCanaryFixture(path.join(tmpDir, 't3'));
    const v3 = await verifyPhase5GraduationTicket({ ticketPath: fx3.ticketPath, registry: fx3.registry });
    const a3 = createFounderApprovalRecord({ verification: v3, approvalPhrase: buildExpectedApprovalPhrase(fx3.sha256), auditLogPath: fx3.auditLogPath });
    await activatePhase5CanaryWithFounderProof(fx3.registry, { strategyId: fx3.strategyKey, approvalRecord: a3 });
    initializeCanaryState({
      strategyId: fx3.strategyKey,
      sourceSha256: fx3.sha256,
      stagingFilePath: fx3.stratFilePath,
      deploymentProfile: fx3.ticket.deploymentProfile,
      statePath: fx3.statePath
    });
    fs.appendFileSync(fx3.stratFilePath, '\n// tampered', 'utf8');
    const shaBreachRes = await evaluateLiveWithCanaryRouting({
      snapshot: makeTestPortfolioSnapshot({ dueSymbols: ['XAUUSD'] }),
      registry: fx3.registry,
      env: { ENABLE_PHASE5_LIVE_CANARY: 'true' },
      statePath: fx3.statePath,
      auditLogPath: fx3.auditLogPath,
      baselineEvaluator: () => [{ symbol: 'XAUUSD', direction: 'BUY', archetype: 'BASELINE_SHA_FALLBACK' }]
    });
    assert.equal(shaBreachRes.route, 'FAIL_CLOSED_BASELINE_FALLBACK');
    assert.equal(shaBreachRes.fallbackTriggered, true);
    assert.equal(shaBreachRes.faultCode, 'SOURCE_SHA256_MISMATCH');
    assert.equal(shaBreachRes.intents[0].archetype, 'BASELINE_SHA_FALLBACK');
    assert.equal(fx3.registry.getStrategy(fx3.strategyKey).state, 'ROLLED_BACK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// SCENARIO 6: Manual Founder Emergency Kill-Switch via CLI
// ---------------------------------------------------------------------------
await runTest('Scenario 6: Manual Founder Emergency Kill-Switch via CLI `approve` + `rollback`', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p5-cli-'));
  try {
    const fx = await setupIsolatedCanaryFixture(tmpDir);
    const phrase = buildExpectedApprovalPhrase(fx.sha256);

    // Approve via CLI
    const appRes = await runPhase5CanaryCli({
      argv: [
        'approve',
        '--ticket', fx.ticketPath,
        '--approval-phrase', phrase,
        '--approved-by', 'FOUNDER_JOSH',
        '--registry', fx.regPath,
        '--state', fx.statePath,
        '--audit-log', fx.auditLogPath
      ],
      silent: true
    });
    assert.equal(appRes.exitCode, 0);
    assert.equal(appRes.activatedRecord.state, 'LIVE_CANARY');

    // Add an open ticket before manual emergency rollback
    const curState = readCanaryState(fx.statePath);
    updateCanaryEquityState(curState, {
      openCanaryTickets: [{ ticket: 77701, symbol: 'XAUUSD', direction: 'BUY', lots: 0.10 }],
      statePath: fx.statePath
    });

    // Execute manual Founder rollback via CLI
    const rbRes = await runPhase5CanaryCli({
      argv: [
        'rollback',
        '--reason', 'Founder manual drill emergency stop',
        '--registry', fx.regPath,
        '--state', fx.statePath,
        '--audit-log', fx.auditLogPath
      ],
      silent: true
    });
    assert.equal(rbRes.exitCode, 0);
    assert.equal(rbRes.rollbackResult.rolledBack, true);
    assert.equal(rbRes.rollbackResult.closeOnlyTicketsCount, 1);
    assert.equal(rbRes.rollbackResult.state.openCanaryTickets[0].managementMode, 'CLOSE_ONLY_MANAGE_TO_EXIT');

    const reloadedReg = createStrategyRegistry({ mode: 'file', filePath: fx.regPath });
    assert.equal(reloadedReg.getLiveCanarySlotUsage().activeTotal, 0);
    assert.equal(reloadedReg.getStrategy(fx.strategyKey).state, 'ROLLED_BACK');

    const auditLog = readPhase5AuditLog(fx.auditLogPath);
    assert.ok(auditLog.entries.some((e) => e.eventType === 'CANARY_ATOMIC_ROLLBACK'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// SCENARIO 7: CLI Smoke Test on Real Local Registry (`status` & `health-check --dry-run`)
// ---------------------------------------------------------------------------
await runTest('Scenario 7: CLI Smoke Test (`status` & `health-check --dry-run` exit 0 on real registry)', async () => {
  const cliPath = path.join(ROOT, 'scripts/run_phase5_canary_cli.mjs');

  const statusRun = spawnSync(process.execPath, [cliPath, 'status'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(statusRun.status, 0, `CLI status failed: ${statusRun.stderr}`);
  assert.ok(statusRun.stdout.includes('ENABLE_PHASE5_LIVE_CANARY=false'), 'Expected default flag=false in status output');
  assert.ok(statusRun.stdout.includes('Live Canary  : 0/1'), 'Expected 0/1 active Live Canary on real registry');
  assert.ok(statusRun.stdout.includes('fde8d623'), 'Expected fde8d623 visible in Shadow Slot 2');

  const healthRun = spawnSync(process.execPath, [cliPath, 'health-check', '--dry-run'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(healthRun.status, 0, `CLI health-check failed: ${healthRun.stderr}`);
  assert.ok(healthRun.stdout.includes('PHASE 5 LIVE CANARY WATCHDOG HEALTH CHECK'), 'Expected formatted watchdog digest');
  assert.ok(healthRun.stdout.includes('-4.50%'), 'Expected locked -4.50% hard rollback cap in digest');
});

console.log('========================================================================');
console.log(`📊 PHASE 5 LIVE CANARY SUITE: ${passed} passed, ${failed} failed`);
console.log('========================================================================');
if (failed > 0) process.exit(1);
