/**
 * ============================================================================
 * test_phase5_shadow_daily_digest.mjs — Daily Shadow Digest & Alerting Suite
 * ============================================================================
 * Offline unit test suite verifying:
 *   1. Endpoint auth protection (`verifyInternalAuth`: missing/bad token -> 401,
 *      valid `x-cron-token` -> passes).
 *   2. Firestore-backed Daily Shadow Digest formatting (Slots 2/3, Mirror
 *      Parity, `fde8d623` Days/Trades/NetR/PF/ExpR/DD vs 4.50%, adaptiveRegime
 *      breakdown) + Founder Telegram HTML delivery.
 *   3. Immediate High-Priority Founder Alert when a challenger breaches Shadow
 *      DD (`SHADOW_DD_CAP_BREACH`) or sits in `QUARANTINED`.
 *   4. 5/5 Graduation PASS -> persists tamper-evident `ticketSha256` ticket to
 *      Firestore `founder_phase5_tickets` + sends `READY_FOR_PHASE5_FOUNDER_APPROVAL`
 *      alert while enforcing `PHASE4_LIVE_PROMOTION_FORBIDDEN` (`LIVE_CANARY=0`).
 *   5. Scale-to-zero `flushPendingPhase4Shadow()` waits cleanly & never throws.
 * ============================================================================
 */

import assert from 'node:assert/strict';

import { verifyInternalAuth } from '../src/middlewares/authMiddleware.js';
import {
  createStrategyRegistry,
  ensureBaselineShadowMirror
} from '../src/evolution/strategyRegistry.js';
import { createShadowLedger } from '../src/evolution/shadowModeRunner.js';
import {
  PHASE5_TICKETS_COLLECTION,
  runDailyShadowDigestAndAlerts
} from '../src/services/shadowDailyDigestService.js';
import { recomputeTicketSha256 } from '../src/canary/phase5ApprovalGate.js';
import {
  dispatchPhase4ShadowHook,
  flushPendingPhase4Shadow
} from '../src/services/goldReportScheduler.js';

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

function createMockFirestoreDb() {
  const store = new Map();
  return {
    store,
    collection(colName) {
      if (!store.has(colName)) store.set(colName, new Map());
      const col = store.get(colName);
      return {
        doc(docId) {
          return {
            async set(data, opts) {
              const prev = opts?.merge && col.has(docId) ? col.get(docId) : {};
              col.set(docId, { ...prev, ...JSON.parse(JSON.stringify(data)) });
            },
            async get() {
              const exists = col.has(docId);
              return { exists, id: docId, data: () => (exists ? col.get(docId) : undefined) };
            }
          };
        }
      };
    }
  };
}

const DUMMY_SOURCE = `
export const manifest = Object.freeze({
  id: 'strat_shadow_digest_probe', version: '1.5.0',
  supportedSymbols: ['XAUUSD'], warmupBars: 30, createdBy: 'TEST', hypothesis: 'Digest test'
});
export function evaluateSnapshot() { return []; }
`;

console.log('========================================================================');
console.log('🧪 PHASE 5 SHADOW OPS — DAILY DIGEST & FIRESTORE TICKET OFFLINE SUITE');
console.log('========================================================================');

await runTest('1. verifyInternalAuth blocks unauthorized requests (401) and allows valid x-cron-token', async () => {
  const prev = process.env.CRON_AUTH_TOKEN;
  process.env.CRON_AUTH_TOKEN = 'test_secret_cron_token_999';
  try {
    const invoke = (headers) => new Promise((resolve) => {
      const req = { path: '/shadow-daily-digest', headers, query: {} };
      const res = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(obj) { this.body = obj; resolve({ nextCalled: false, statusCode: this.statusCode, body: obj }); }
      };
      verifyInternalAuth(req, res, () => resolve({ nextCalled: true, statusCode: 200, body: null }));
    });

    const unauth = await invoke({});
    assert.equal(unauth.nextCalled, false);
    assert.equal(unauth.statusCode, 401);

    const badTok = await invoke({ 'x-cron-token': 'wrong_token' });
    assert.equal(badTok.nextCalled, false);
    assert.equal(badTok.statusCode, 401);

    const okTok = await invoke({ 'x-cron-token': 'test_secret_cron_token_999' });
    assert.equal(okTok.nextCalled, true);
  } finally {
    if (prev === undefined) delete process.env.CRON_AUTH_TOKEN;
    else process.env.CRON_AUTH_TOKEN = prev;
  }
});

await runTest('2. Daily Shadow Digest formats Slots 2/3, Mirror Parity, Regime Attribution & sends Telegram HTML', async () => {
  const reg = createStrategyRegistry({ mode: 'memory' });
  await ensureBaselineShadowMirror(reg);
  await reg.registerCandidate({
    id: 'strat_shadow_digest_probe',
    version: '1.5.0',
    sourceCode: DUMMY_SOURCE,
    hypothesis: 'Incubation digest test challenger',
    changedDimensions: ['adaptiveRegimeClassifier'],
    deploymentProfile: { scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', initialEquityUsd: 25000, minLot: 0.10, lotStep: 0.10, excludeSymbols: ['NAS100'] }
  });
  await reg.transitionState('strat_shadow_digest_probe@1.5.0', 'SHADOW', {
    sealedAudit: { trades: 67, netR: 17.36, expectancyR: 0.259, profitFactor: 1.69, maxDrawdownPct: 3.78 }
  });

  const ledger = createShadowLedger({ mode: 'memory' });
  const mAcc = ledger.ensureAccount('strat_regime_adaptive_2026@1.0.0');
  mAcc.isBaselineMirror = true;
  mAcc.evaluationCount = 48;
  mAcc.divergenceStats = { slotsCompared: 48, matchingDirectionSlots: 48, shadowOnlySignals: 0, liveOnlySignals: 0 };

  const cAcc = ledger.ensureAccount('strat_shadow_digest_probe@1.5.0', { initialEquityUsd: 25000, minLot: 0.10, lotStep: 0.10, excludeSymbols: ['NAS100'] });
  cAcc.evaluationCount = 48;
  cAcc.equityUsd = 25620;
  cAcc.highWaterMarkUsd = 25750;
  cAcc.maxDrawdownPct = 1.25;
  cAcc.closedTrades = [
    { openedAtUtc: '2026-12-01T08:00:00Z', closedAtUtc: '2026-12-01T12:00:00Z', realizedR: 1.4, netPnlUsd: 350, adaptiveRegimeSnapshot: { regime: 'CLEAN_TREND' } },
    { openedAtUtc: '2026-12-02T09:00:00Z', closedAtUtc: '2026-12-02T14:00:00Z', realizedR: 1.1, netPnlUsd: 270, adaptiveRegimeSnapshot: { regime: 'VOLATILITY_SHOCK' } }
  ];

  const sentMessages = [];
  const res = await runDailyShadowDigestAndAlerts({
    mode: 'firestore',
    registryOverride: reg,
    ledgerOverride: ledger,
    dbOverride: createMockFirestoreDb(),
    chatIdsOverride: ['123456789'],
    telegramSender: async (chatId, text, opts) => {
      sentMessages.push({ chatId, text, opts });
      return { success: true, messageId: 42 };
    },
    env: { ENABLE_PHASE4_SHADOW_MODE: 'true', ENABLE_PHASE5_LIVE_CANARY: 'false', PHASE4_REGISTRY_MODE: 'firestore' },
    dryRun: false
  });

  assert.equal(res.success, true);
  assert.equal(res.slotUsage.activeTotal, 2);
  assert.equal(res.canaryUsage.activeTotal, 0);
  assert.equal(res.telegramDelivery.digestSentCount, 1);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].opts.parseMode, 'HTML');
  assert.ok(sentMessages[0].text.includes('DAILY SHADOW GRADUATION DIGEST'));
  assert.ok(sentMessages[0].text.includes('Signal Match: <code>100%</code>'));
  assert.ok(sentMessages[0].text.includes('Days: <code>2/15</code>'));
  assert.ok(sentMessages[0].text.includes('Trades: <code>2/25</code>'));
  assert.ok(sentMessages[0].text.includes('CLEAN_TREND:1tr(+1.4R)'));
  assert.ok(sentMessages[0].text.includes('VOLATILITY_SHOCK:1tr(+1.1R)'));
});

await runTest('3. Immediate High-Priority Quarantine Alert fires when challenger breaches -4.50% DD', async () => {
  const reg = createStrategyRegistry({ mode: 'memory' });
  await ensureBaselineShadowMirror(reg);
  await reg.registerCandidate({
    id: 'strat_shadow_dd_breach',
    version: '1.5.0',
    sourceCode: DUMMY_SOURCE,
    hypothesis: 'Tests immediate quarantine alerting on DD breach',
    changedDimensions: ['adaptiveRegimeClassifier']
  });
  await reg.transitionState('strat_shadow_dd_breach@1.5.0', 'SHADOW');

  const ledger = createShadowLedger({ mode: 'memory' });
  const cAcc = ledger.ensureAccount('strat_shadow_dd_breach@1.5.0', { initialEquityUsd: 25000 });
  cAcc.highWaterMarkUsd = 25000;
  cAcc.equityUsd = 23800; // 4.80% DD >= 4.50% cap
  cAcc.maxDrawdownPct = 4.80;

  const sent = [];
  const res = await runDailyShadowDigestAndAlerts({
    mode: 'firestore',
    registryOverride: reg,
    ledgerOverride: ledger,
    dbOverride: createMockFirestoreDb(),
    chatIdsOverride: ['999'],
    telegramSender: async (chatId, text) => { sent.push({ chatId, text }); return { success: true }; },
    env: { ENABLE_PHASE4_SHADOW_MODE: 'true', ENABLE_PHASE5_LIVE_CANARY: 'false' }
  });

  assert.equal(res.highPriorityAlertsCount, 1);
  assert.equal(res.highPriorityAlerts[0].alertType, 'SHADOW_DD_CAP_BREACH');
  assert.equal(sent.length, 2); // 1 daily digest + 1 high-priority quarantine alert
  assert.ok(sent[1].text.includes('AUTO-QUARANTINED'));
  assert.ok(sent[1].text.includes('SHADOW_DD_CAP_BREACH'));
});

await runTest('4. 5/5 Graduation PASS persists signed ticket to Firestore `founder_phase5_tickets` & keeps LIVE_CANARY=0', async () => {
  const reg = createStrategyRegistry({ mode: 'memory' });
  await ensureBaselineShadowMirror(reg);
  await reg.registerCandidate({
    id: 'strat_shadow_grad_winner',
    version: '1.5.0',
    sourceCode: DUMMY_SOURCE,
    hypothesis: 'Tests 5/5 graduation Firestore persistence without auto-LIVE promotion',
    changedDimensions: ['adaptiveRegimeClassifier'],
    deploymentProfile: { scenarioId: 'M2_25K_NATIVE_010_EX_NAS100', initialEquityUsd: 25000, minLot: 0.10, lotStep: 0.10, excludeSymbols: ['NAS100'] }
  });
  await reg.transitionState('strat_shadow_grad_winner@1.5.0', 'SHADOW', {
    sealedAudit: { trades: 67, netR: 17.36, expectancyR: 0.259, profitFactor: 1.69, maxDrawdownPct: 3.78 }
  });

  const ledger = createShadowLedger({ mode: 'memory' });
  const mAcc = ledger.ensureAccount('strat_regime_adaptive_2026@1.0.0');
  mAcc.isBaselineMirror = true;
  mAcc.evaluationCount = 200;
  mAcc.divergenceStats = { slotsCompared: 200, matchingDirectionSlots: 199, shadowOnlySignals: 1, liveOnlySignals: 0 };

  const cAcc = ledger.ensureAccount('strat_shadow_grad_winner@1.5.0', { initialEquityUsd: 25000 });
  cAcc.evaluationCount = 200;
  cAcc.equityUsd = 26800;
  cAcc.highWaterMarkUsd = 27000;
  cAcc.maxDrawdownPct = 1.95;
  // 26 trades across 18 distinct trading days -> Net +9.6R, Exp +0.369R (> 0.65 * 0.259), PF > 2.0
  cAcc.closedTrades = Array.from({ length: 26 }, (_, i) => {
    const day = String(1 + (i % 18)).padStart(2, '0');
    const isWin = i % 3 !== 0;
    return {
      openedAtUtc: `2026-12-${day}T08:00:00Z`,
      closedAtUtc: `2026-12-${day}T12:00:00Z`,
      realizedR: isWin ? 1.15 : -1.0,
      netPnlUsd: isWin ? 190 : -160,
      adaptiveRegimeSnapshot: { regime: 'CLEAN_TREND' }
    };
  });

  const mockDb = createMockFirestoreDb();
  const sent = [];
  const res = await runDailyShadowDigestAndAlerts({
    mode: 'firestore',
    registryOverride: reg,
    ledgerOverride: ledger,
    dbOverride: mockDb,
    chatIdsOverride: ['777'],
    telegramSender: async (chatId, text) => { sent.push({ chatId, text }); return { success: true }; },
    env: { ENABLE_PHASE4_SHADOW_MODE: 'true', ENABLE_PHASE5_LIVE_CANARY: 'false' }
  });

  assert.equal(res.challengers[0].verdict, 'READY_FOR_PHASE5_FOUNDER_APPROVAL');
  assert.equal(res.challengers[0].passedGates, 5);
  assert.equal(res.persistedTickets.length, 1);
  assert.equal(res.canaryUsage.activeTotal, 0, 'ZERO auto-LIVE promotion allowed!');
  assert.equal(reg.getStrategy('strat_shadow_grad_winner@1.5.0').state, 'SHADOW', 'Strategy MUST stay in SHADOW until manual Founder approval');

  // Verify stored Firestore ticket integrity
  const colMap = mockDb.store.get(PHASE5_TICKETS_COLLECTION);
  assert.ok(colMap && colMap.size === 1, 'Expected 1 ticket doc persisted in founder_phase5_tickets');
  const stored = [...colMap.values()][0];
  assert.equal(stored.verdict, 'READY_FOR_PHASE5_FOUNDER_APPROVAL');
  assert.equal(stored.requiredManualApproval, true);
  assert.equal(stored.autoLivePromotionForbidden, true);
  const { persistedAtUtc, storageCollection, docId, ...ticketOnly } = stored;
  assert.equal(recomputeTicketSha256(ticketOnly), stored.ticketSha256, 'Persisted Firestore ticketSha256 must verify cleanly');

  // High-priority Founder alert sent with ticket SHA & manual approval command
  assert.equal(sent.length, 2);
  assert.ok(sent[1].text.includes('PHASE 5 GRADUATION TICKET ISSUED'));
  assert.ok(sent[1].text.includes(stored.ticketSha256));
  assert.ok(sent[1].text.includes('APPROVE_LIVE_CANARY_'));
});

await runTest('5. flushPendingPhase4Shadow waits cleanly for post-live shadow persistence without throwing', async () => {
  let completed = false;
  const hook = dispatchPhase4ShadowHook({
    snapshot: { slotUtcIso: '2026-12-03T06:00:00Z', instruments: {} },
    liveWinners: [],
    slot: 'test-slot',
    envOverride: 'true',
    shadowRunnerFn: async () => {
      await new Promise((r) => setTimeout(r, 30));
      completed = true;
    }
  });
  assert.equal(hook.dispatched, true);
  assert.equal(hook.nonBlocking, true);
  assert.equal(completed, false, 'Hook must remain non-blocking synchronously');

  const flushed = await flushPendingPhase4Shadow({ timeoutMs: 1000 });
  assert.equal(flushed.flushed, true);
  assert.equal(completed, true, 'Post-live flush should complete before HTTP response closes');
});

console.log('========================================================================');
console.log(`📊 PHASE 5 SHADOW OPS SUITE: ${passed} passed, ${failed} failed`);
console.log('========================================================================');
if (failed > 0) process.exit(1);
