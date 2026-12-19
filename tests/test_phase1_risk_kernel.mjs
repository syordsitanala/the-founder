/**
 * ============================================================================
 * test_phase1_risk_kernel.mjs — Phase 1 Verification Suite (100% Offline/Mock)
 * ============================================================================
 * Verifies Locked Tier B (`HARD_RISK_CONSTITUTION`) & all 4 Phase 1 Edge-Case
 * Fixes with ZERO live broker connections or account mutations:
 *   1. Deep `Object.freeze` immutability + immunity to `process.env` & runtime loosening
 *   2. Hardcoded `NQ20R.GK` `contractSize: 20` + `2.50%` min-lot (`0.10`) ceiling
 *   3. `3.20%` Open Portfolio Heat gate (blocks Gold + Nasdaq unprotected together;
 *      releases heat to `0.00%` once SL >= Breakeven!) + `JPY_CROSSES: 1` + `USD: 2`
 *   4. Step-Aware Partial-Close (`0.10` / `0.20` / `0.30` / `0.40` lots) +
 *      `+1.30R` Mid-Ratchet (`SL -> +0.50R`) + `+1.00R` `+2 ticks` BE Pad
 *   5. `04:50–05:10 WIB` Rollover Shield, DST-Aware `16:30–18:05 ET` CME Break Guard,
 *      & Saturday `< 03:30 WIB` Unprotected Position Tightening / Flattening
 *   6. Dual-Window Daily Loss Cap (`-3.50%`) + One-Way `-10.00%` HWM Kill-Switch
 *   7. Transactional Firestore Slot Lease (`10` concurrent callers -> `1` winner)
 *   8. Python `MT5_TERMINAL_LOCK` (`RLock` 20-thread stress) + Idempotency +
 *      Python `MappingProxyType` Tier B ceiling enforcement (mock MT5 subprocess)
 * ============================================================================
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import riskKernel, {
  HARD_RISK_CONSTITUTION,
  computeOneLotLossUsd,
  computePortfolioHeat,
  calculateLockedPositionSize,
  calculateStepAwareScaleOut,
  isRolloverBlackoutWindow,
  isCmeMaintenanceGuardWindow,
  planWeekendUnprotectedActions,
  validatePreTradeGate,
  syncHighWaterMarkAndCheckKillSwitch,
  loadPersistentRiskState,
  __resetMemoryRiskStateForUnitTestsOnly
} from '../src/core/riskKernel.js';
import {
  acquireSlotLease,
  completeSlotLease,
  releaseSlotLease,
  __clearMemoryLeasesForTests
} from '../src/core/slotLeaseManager.js';
import { getSymbolSpec } from '../src/config/symbolSpecs.js';
import autoExec from '../src/services/mt5AutoExecutionService.js';
import riskSentinel from '../src/services/riskSentinelService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let passed = 0;
function ok(label) {
  console.log(`  ✅ [PASS] ${label}`);
  passed++;
}

console.log('======================================================================');
console.log('🛡️  PHASE 1 VERIFICATION: IMMUTABLE RISK KERNEL & BRIDGE HARDENING');
console.log('======================================================================\n');

// ============================================================================
// 1. DEEP OBJECT.FREEZE IMMUTABILITY & ENV/RUNTIME LOOSENING IMMUNITY
// ============================================================================
console.log('1️⃣  Deep Immutability & Anti-Override Enforcement');
{
  assert.strictEqual(Object.isFrozen(HARD_RISK_CONSTITUTION), true);
  assert.strictEqual(Object.isFrozen(HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS), true);
  assert.strictEqual(Object.isFrozen(HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS), true);
  assert.strictEqual(Object.isFrozen(HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY), true);
  assert.strictEqual(Object.isFrozen(riskKernel), true);

  // Verify exact Locked Tier B values
  assert.strictEqual(HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT, 0.60);
  assert.strictEqual(HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT, 2.50);
  assert.strictEqual(HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT, 3.20);
  assert.strictEqual(HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT, 3.50);
  assert.strictEqual(HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT, 10.00);
  assert.strictEqual(HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT, 4.50);
  assert.strictEqual(HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_SL_STREAK, 6);
  assert.deepStrictEqual(HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS, {
    GOLD: 1,
    INDICES: 1,
    USD_MAJORS: 2,
    JPY_CROSSES: 1
  });
  assert.strictEqual(HARD_RISK_CONSTITUTION.MAX_SAME_DIRECTION_USD_EXPOSURE, 2);
  assert.strictEqual(HARD_RISK_CONSTITUTION.MAX_SYMBOL_OPEN, 1);

  assert.throws(() => { HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT = 5.0; }, TypeError);
  assert.throws(() => { HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS.JPY_CROSSES = 5; }, TypeError);
  assert.throws(() => { HARD_RISK_CONSTITUTION.NEW_PROP = 123; }, TypeError);
  ok('HARD_RISK_CONSTITUTION and all nested sub-configs are deeply frozen (mutation throws TypeError)');

  // Verify process.env loosening cannot override Tier B
  const prevRisk = process.env.MT5_AUTO_RISK_PERCENT;
  const prevMinCap = process.env.MT5_AUTO_MIN_LOT_MAX_RISK_PCT;
  const prevDaily = process.env.MT5_AUTO_MAX_DAILY_LOSS_PCT;
  process.env.MT5_AUTO_RISK_PERCENT = '9.5';
  process.env.MT5_AUTO_MIN_LOT_MAX_RISK_PCT = '12.0';
  process.env.MT5_AUTO_MAX_DAILY_LOSS_PCT = '25.0';
  try {
    const cfg = autoExec.getAutoExecutionConfig();
    assert.strictEqual(cfg.riskPercent, 0.60);
    assert.strictEqual(cfg.minLotMaxRiskPct, 2.50);
    assert.strictEqual(cfg.maxDailyLossPct, 3.50);
  } finally {
    if (prevRisk === undefined) delete process.env.MT5_AUTO_RISK_PERCENT; else process.env.MT5_AUTO_RISK_PERCENT = prevRisk;
    if (prevMinCap === undefined) delete process.env.MT5_AUTO_MIN_LOT_MAX_RISK_PCT; else process.env.MT5_AUTO_MIN_LOT_MAX_RISK_PCT = prevMinCap;
    if (prevDaily === undefined) delete process.env.MT5_AUTO_MAX_DAILY_LOSS_PCT; else process.env.MT5_AUTO_MAX_DAILY_LOSS_PCT = prevDaily;
  }

  // Verify RiskSentinel refuses loosening calls
  const sStatus = riskSentinel.updateSentinelConfig({
    criticalMarginLevel: 80,      // tries to loosen below 250%
    drawdownAlertThreshold: 9.0   // tries to loosen above 3.50%
  });
  assert.ok(sStatus.config.criticalMarginLevel >= 250, 'Sentinel margin floor cannot drop below 250%');
  assert.ok(sStatus.config.drawdownAlertThreshold <= 3.50, 'Sentinel daily alert cannot exceed 3.50%');
  ok('Environment variables and runtime updateSentinelConfig() cannot loosen Tier B limits');
}

// ============================================================================
// 2. CONTRACT MULTIPLIER FIX (NQ20R.GK = 20) & 2.50% MIN-LOT CEILING
// ============================================================================
console.log('\n2️⃣  NQ20R.GK Contract Multiplier ($20/pt) & 2.50% Min-Lot Ceiling');
{
  const nasSpec = getSymbolSpec('NQ20R.GK');
  assert.strictEqual(nasSpec.contractSize, 20, 'NAS100/NQ20R.GK contractSize locked to 20 ($20/pt)');
  assert.strictEqual(getSymbolSpec('GBPJPY').maxClusterOpen, 1, 'JPY_CROSSES maxClusterOpen locked to 1');

  // 121.42 pts on NQ20R.GK = $2,428.40 per 1.00 lot -> 0.10 min lot = $242.84 (2.43% <= 2.50% -> ALLOWED)
  const nasLoss1Lot = computeOneLotLossUsd({ symbol: 'NAS100', entryPrice: 27165, stopLossPrice: 27043.58 });
  assert.strictEqual(Math.round(nasLoss1Lot * 100) / 100, 2428.40);

  const nasOk = calculateLockedPositionSize({
    equity: 10000,
    symbol: 'NAS100',
    entry: 27165,
    stopLoss: 27043.58
  });
  assert.strictEqual(nasOk.valid, true);
  assert.strictEqual(nasOk.volume, 0.10);
  assert.strictEqual(nasOk.actualRiskUsd, 242.84);
  assert.strictEqual(nasOk.actualRiskPct, 2.43);

  // 135 pts on NQ20R.GK -> 0.10 min lot = $270.00 (2.70% > 2.50% -> REJECTED!)
  const nasWide = calculateLockedPositionSize({
    equity: 10000,
    symbol: 'NAS100',
    entry: 27165,
    stopLoss: 27030
  });
  assert.strictEqual(nasWide.valid, false);
  assert.strictEqual(nasWide.reason, 'MIN_LOT_EXCEEDS_HARD_CEILING');

  // Forex 0.60% ($60) on EURUSD with 15.0 pips SL ($150/lot) -> 0.40 lot ($60.00)
  const eurSize = calculateLockedPositionSize({
    equity: 10000,
    symbol: 'EURUSD',
    entry: 1.09000,
    stopLoss: 1.08850
  });
  assert.strictEqual(eurSize.valid, true);
  assert.strictEqual(eurSize.volume, 0.40);
  assert.strictEqual(eurSize.actualRiskUsd, 60.00);
  ok('NQ20R.GK matches MT5 $242.84/0.10-lot math 1:1, blocks >2.50% stops, and sizes Forex at 0.60%');
}

// ============================================================================
// 3. PORTFOLIO HEAT GATE (3.20%), BREAKEVEN HEAT RELEASE, & USD BETA CAP
// ============================================================================
console.log('\n3️⃣  Open Portfolio Heat (3.20%), Breakeven Release, & USD Directional Cap');
{
  __resetMemoryRiskStateForUnitTestsOnly('UNIT_TEST_ISOLATION_ONLY');
  const safeTradingNow = new Date('2026-12-01T08:00:00.000Z'); // Tue 15:00 WIB (03:00 ET)

  // Open XAUUSD unprotected: 0.10 lot, entry 3640, SL 3621.40 -> $186.00 (1.86% heat)
  const goldOpenUnprotected = {
    ticket: 1001,
    symbol: 'XAUUSD.GK',
    type: 'BUY',
    volume: 0.10,
    openPrice: 3640.00,
    sl: 3621.40,
    tp: 3695.00
  };

  // Candidate NAS100: 121.42 pts SL -> $242.84 (2.43% heat). Combined = 4.29% > 3.20% -> BLOCKED!
  const gateBlocked = validatePreTradeGate({
    candidate: { symbol: 'NAS100', direction: 'BUY', entry: 27165, stopLoss: 27043.58, timeframe: 'M15' },
    account: { equity: 10000, balance: 10000, marginLevelPercent: 1800 },
    openPositions: [goldOpenUnprotected],
    now: safeTradingNow
  });
  assert.strictEqual(gateBlocked.allowed, false);
  assert.strictEqual(gateBlocked.reason, 'PORTFOLIO_HEAT_CAP_EXCEEDED');
  assert.strictEqual(gateBlocked.projectedHeatPct, 4.29);

  // Now XAUUSD hits TP1 and moves SL to Entry (3640.00) -> unprotected heat drops to 0.00%!
  const goldAtBreakeven = { ...goldOpenUnprotected, sl: 3640.00 };
  const heatAfterBe = computePortfolioHeat({ openPositions: [goldAtBreakeven], equity: 10000 });
  assert.strictEqual(heatAfterBe.unprotectedHeatPct, 0);
  assert.strictEqual(heatAfterBe.protectedCount, 1);
  assert.strictEqual(heatAfterBe.unprotectedCount, 0);

  const gateAllowedAfterBe = validatePreTradeGate({
    candidate: { symbol: 'NAS100', direction: 'BUY', entry: 27165, stopLoss: 27043.58, timeframe: 'M15' },
    account: { equity: 10000, balance: 10000, marginLevelPercent: 1800 },
    openPositions: [goldAtBreakeven],
    now: safeTradingNow
  });
  assert.strictEqual(gateAllowedAfterBe.allowed, true);
  assert.strictEqual(gateAllowedAfterBe.projectedHeatPct, 2.43);
  ok('Heat gate blocks XAUUSD + NAS100 (4.29% > 3.20%) when unprotected, and unlocks NAS100 once XAUUSD locks Breakeven');

  // USD Directional Beta Cap (Max 2 SHORT_USD positions):
  // Holding BUY XAUUSD (SHORT_USD, at BE) + BUY EURUSD (SHORT_USD, 0.30 lot) = 2 SHORT_USD positions
  const eurBuyOpen = {
    ticket: 1002,
    symbol: 'EURUSD.GK',
    type: 'BUY',
    volume: 0.30,
    openPrice: 1.09000,
    sl: 1.08800
  };
  const thirdShortUsd = validatePreTradeGate({
    candidate: { symbol: 'GBPUSD', direction: 'BUY', entry: 1.30500, stopLoss: 1.30300, timeframe: 'H1' },
    account: { equity: 10000, balance: 10000 },
    openPositions: [goldAtBreakeven, eurBuyOpen],
    now: safeTradingNow
  });
  assert.strictEqual(thirdShortUsd.allowed, false);
  assert.strictEqual(thirdShortUsd.reason, 'USD_DIRECTIONAL_CAP_REACHED');

  // Opposite USD direction (BUY USDJPY = LONG_USD) is ALLOWED!
  const oppositeUsd = validatePreTradeGate({
    candidate: { symbol: 'USDJPY', direction: 'BUY', entry: 155.000, stopLoss: 154.750, timeframe: 'H1' },
    account: { equity: 10000, balance: 10000 },
    openPositions: [goldAtBreakeven, eurBuyOpen],
    now: safeTradingNow
  });
  assert.strictEqual(oppositeUsd.allowed, true);

  // 2nd JPY_CROSSES position is BLOCKED by JPY_CROSSES cap = 1
  const jpyOpen = { ticket: 1003, symbol: 'USDJPY.GK', type: 'BUY', volume: 0.30, openPrice: 155.0, sl: 154.75 };
  const secondJpy = validatePreTradeGate({
    candidate: { symbol: 'EURJPY', direction: 'BUY', entry: 174.000, stopLoss: 173.700, timeframe: 'H1' },
    account: { equity: 10000, balance: 10000 },
    openPositions: [jpyOpen],
    now: safeTradingNow
  });
  assert.strictEqual(secondJpy.allowed, false);
  assert.strictEqual(secondJpy.reason, 'CLUSTER_MAX_OPEN');
  ok('Max Same-Direction USD Exposure (2) and tightened JPY_CROSSES Cluster Cap (1) enforced accurately');
}

// ============================================================================
// 4. EDGE-CASE #1: STEP-AWARE PARTIAL-CLOSE & 0.10-LOT +1.3R MID-RATCHET
// ============================================================================
console.log('\n4️⃣  Edge-Case #1 — Step-Aware 0.10/0.20/0.30 Scale-Out & +1.3R Mid-Ratchet');
{
  // A. Indivisible 0.10 lot XAUUSD BUY @ 3600, SL 3580 (Risk = $20)
  const goldTp1 = calculateStepAwareScaleOut({
    symbol: 'XAUUSD', direction: 'BUY', currentVolume: 0.10, tpLevel: 1,
    entry: 3600, stopLoss: 3580, mfeR: 0.85
  });
  assert.strictEqual(goldTp1.partialCloseVolume, 0);
  assert.strictEqual(goldTp1.newStopLoss, 3600.00);

  const goldBePad = calculateStepAwareScaleOut({
    symbol: 'XAUUSD', direction: 'BUY', currentVolume: 0.10, tpLevel: 'BE_PAD_1R',
    entry: 3600, stopLoss: 3580, mfeR: 1.05
  });
  assert.strictEqual(goldBePad.partialCloseVolume, 0);
  assert.strictEqual(goldBePad.newStopLoss, 3600.02, '+2 ticks BE pad once MFE >= 1.0R');

  const goldMidRatchet = calculateStepAwareScaleOut({
    symbol: 'XAUUSD', direction: 'BUY', currentVolume: 0.10, tpLevel: 1.5,
    entry: 3600, stopLoss: 3580, mfeR: 1.35
  });
  assert.strictEqual(goldMidRatchet.applicable, true);
  assert.strictEqual(goldMidRatchet.partialCloseVolume, 0);
  assert.strictEqual(goldMidRatchet.newStopLoss, 3610.00, '+1.3R Mid-Ratchet locks +0.50R ($3610) on 0.10 lot');

  // B. 0.20 lot GBPJPY SELL: fixes old floor(0.08)=0 bug -> closes 0.10 at TP1, leaves 0.10
  const gjTp1 = calculateStepAwareScaleOut({
    symbol: 'GBPJPY', direction: 'SELL', currentVolume: 0.20, tpLevel: 1,
    entry: 208.400, stopLoss: 208.900, mfeR: 0.90
  });
  assert.strictEqual(gjTp1.partialCloseVolume, 0.10);
  assert.strictEqual(gjTp1.remainingVolume, 0.10);
  assert.strictEqual(gjTp1.newStopLoss, 208.400);

  const gjTp2 = calculateStepAwareScaleOut({
    symbol: 'GBPJPY', direction: 'SELL', currentVolume: gjTp1.remainingVolume, tpLevel: 2,
    entry: 208.400, stopLoss: 208.900, tp1Price: 207.950
  });
  assert.strictEqual(gjTp2.partialCloseVolume, 0);
  assert.strictEqual(gjTp2.remainingVolume, 0.10);
  assert.strictEqual(gjTp2.newStopLoss, 207.950);

  // C. 0.30 lot GBPUSD BUY: closes 0.10 at TP1 -> 0.20 left -> closes 0.10 at TP2 -> 0.10 runner!
  const guTp1 = calculateStepAwareScaleOut({
    symbol: 'GBPUSD', direction: 'BUY', currentVolume: 0.30, tpLevel: 1,
    entry: 1.30000, stopLoss: 1.29800, mfeR: 1.02
  });
  assert.strictEqual(guTp1.partialCloseVolume, 0.10);
  assert.strictEqual(guTp1.remainingVolume, 0.20);
  assert.strictEqual(guTp1.newStopLoss, 1.30002, 'Includes +2 ticks BE pad because mfeR=1.02 >= 1.0');

  const guTp2 = calculateStepAwareScaleOut({
    symbol: 'GBPUSD', direction: 'BUY', currentVolume: guTp1.remainingVolume, tpLevel: 2,
    entry: 1.30000, stopLoss: 1.29800, tp1Price: 1.30180
  });
  assert.strictEqual(guTp2.partialCloseVolume, 0.10);
  assert.strictEqual(guTp2.remainingVolume, 0.10);
  assert.strictEqual(guTp2.newStopLoss, 1.30180);
  ok('0.10 Mid-Ratchet (+0.50R), 0.20 (50/0/50%), and 0.30 (33/33/33%) step-aware partial closes verified');
}

// ============================================================================
// 5. EDGE-CASES #2 & #4: ROLLOVER SHIELD, CME BREAK, & SATURDAY <03:30 WIB GUARD
// ============================================================================
console.log('\n5️⃣  Edge-Cases #2 & #4 — 05:00 WIB Rollover, CME Break, & Weekend Protection');
{
  // 04:55 WIB = 21:55 UTC (previous evening)
  const at0455Wib = new Date('2026-12-01T21:55:00.000Z');
  assert.strictEqual(isRolloverBlackoutWindow(at0455Wib).blocked, true);

  // manageMilestoneOnMt5 suppresses non-emergency modifications during 04:50–05:10 WIB
  const deferredMs = await autoExec.manageMilestoneOnMt5(
    { symbol: 'XAUUSD', direction: 'BUY', entry: 3600, stopLoss: 3580 },
    1,
    { forceRun: true, dryRun: true, now: at0455Wib }
  );
  assert.strictEqual(deferredMs.skipped, 'ROLLOVER_SPREAD_SHIELD');

  // CME Maintenance Break Guard: 16:40 ET in Winter EST (UTC-5 -> 21:40 UTC) & Summer EDT (UTC-4 -> 20:40 UTC)
  const winterCme = new Date('2026-12-01T21:40:00.000Z'); // 16:40 EST
  const summerCme = new Date('2026-07-15T20:40:00.000Z'); // 16:40 EDT
  assert.strictEqual(isCmeMaintenanceGuardWindow(winterCme, 'XAUUSD', 'M15').blocked, true);
  assert.strictEqual(isCmeMaintenanceGuardWindow(summerCme, 'NAS100', 'M15').blocked, true);
  assert.strictEqual(isCmeMaintenanceGuardWindow(winterCme, 'EURUSD', 'H1').blocked, false, 'H1 Forex unaffected by CME M15 break');

  // Saturday 03:20 WIB = Friday 20:20 UTC!
  const sat0320Wib = new Date('2026-12-04T20:20:00.000Z');
  const wkPlan = planWeekendUnprotectedActions({
    now: sat0320Wib,
    openPositions: [
      // 1) Unprotected BUY in healthy profit -> TIGHTEN_TO_BE (+2 ticks)
      { ticket: 201, symbol: 'XAUUSD.GK', type: 'BUY', volume: 0.10, openPrice: 3600.00, currentPrice: 3606.00, sl: 3582.00 },
      // 2) Unprotected SELL in floating loss -> FLATTEN_MARKET
      { ticket: 202, symbol: 'NAS100', type: 'SELL', volume: 0.10, openPrice: 27100.00, currentPrice: 27145.00, sl: 27220.00 },
      // 3) Already protected at Breakeven -> UNTOUCHED
      { ticket: 203, symbol: 'GBPUSD.GK', type: 'BUY', volume: 0.30, openPrice: 1.30000, currentPrice: 1.30250, sl: 1.30002 }
    ]
  });
  assert.strictEqual(wkPlan.inWindow, true);
  assert.strictEqual(wkPlan.actions.length, 2, 'Only the 2 unprotected positions are acted upon');
  assert.strictEqual(wkPlan.actions[0].action, 'TIGHTEN_TO_BE');
  assert.strictEqual(wkPlan.actions[0].newStopLoss, 3600.02);
  assert.strictEqual(wkPlan.actions[1].action, 'FLATTEN_MARKET');
  assert.strictEqual(wkPlan.actions[1].ticket, 202);
  ok('04:50–05:10 WIB Rollover Shield, DST-aware CME Guard, and Saturday <03:30 WIB Weekend Guard verified');
}

// ============================================================================
// 6. DAILY LOSS CAP (-3.50%) & ONE-WAY PERSISTENT -10.00% HWM KILL-SWITCH
// ============================================================================
console.log('\n6️⃣  Daily Loss Cap (-3.50%) & Persistent -10.00% HWM Kill-Switch');
{
  __resetMemoryRiskStateForUnitTestsOnly('UNIT_TEST_ISOLATION_ONLY');

  // In-memory mock Firestore DB for Kill-Switch persistence
  const mockDocs = new Map();
  const mockDb = {
    collection: (col) => ({
      doc: (id) => {
        const key = `${col}/${id}`;
        return {
          get: async () => ({ exists: mockDocs.has(key), data: () => mockDocs.get(key) }),
          set: async (payload, opts) => {
            const prev = opts?.merge ? (mockDocs.get(key) || {}) : {};
            mockDocs.set(key, { ...prev, ...payload });
          }
        };
      }
    })
  };

  // 1) Account grows to $11,000 -> updates Peak Equity HWM to $11,000
  const syncPeak = await syncHighWaterMarkAndCheckKillSwitch({ login: '39353843', equity: 11000 }, mockDb);
  assert.strictEqual(syncPeak.trippedNow, false);
  assert.strictEqual(syncPeak.state.highWaterMarkUsd, 11000);

  // 2) Equity drops to $9,880 (-10.18% from $11,000 HWM, though only -1.2% below $10k base!) -> TRIPS KILL-SWITCH!
  const syncTrip = await syncHighWaterMarkAndCheckKillSwitch({ login: '39353843', equity: 9880 }, mockDb);
  assert.strictEqual(syncTrip.trippedNow, true);
  assert.strictEqual(syncTrip.state.locked, true);
  assert.strictEqual(mockDocs.get('founder_risk_killswitch/master').locked, true);

  // 3) Even if equity recovers to $10,500, Kill-Switch stays LOCKED (one-way latch; no runtime unlock exists!)
  const syncAfterRecovery = await syncHighWaterMarkAndCheckKillSwitch({ login: '39353843', equity: 10500 }, mockDb);
  assert.strictEqual(syncAfterRecovery.state.locked, true);
  assert.strictEqual(typeof riskKernel.unlockKillSwitch, 'undefined', 'No programmatic unlock exported on riskKernel');

  const ksState = await loadPersistentRiskState(mockDb);
  const blockedByKs = validatePreTradeGate({
    candidate: { symbol: 'EURUSD', direction: 'BUY', entry: 1.09000, stopLoss: 1.08850 },
    account: { equity: 10500, balance: 10500 },
    killSwitchState: ksState,
    now: new Date('2026-12-01T08:00:00.000Z')
  });
  assert.strictEqual(blockedByKs.allowed, false);
  assert.strictEqual(blockedByKs.reason, 'KILLSWITCH_LOCKED');

  __resetMemoryRiskStateForUnitTestsOnly('UNIT_TEST_ISOLATION_ONLY');

  // 4) Daily Loss Cap (-3.50%): -$220 closed deal today + -$145 floating = -$365 (-3.65%) -> BLOCKED!
  const nowDay = new Date('2026-12-01T10:00:00.000Z');
  const blockedDaily = validatePreTradeGate({
    candidate: { symbol: 'EURUSD', direction: 'BUY', entry: 1.09000, stopLoss: 1.08850 },
    account: { equity: 9635, balance: 9780 },
    closedDeals: [{ profit: -215, commission: -5, swap: 0, time: '2026-12-01T08:30:00.000Z' }],
    now: nowDay
  });
  assert.strictEqual(blockedDaily.allowed, false);
  assert.strictEqual(blockedDaily.reason, 'DAILY_LOSS_CAP_HIT');
  ok('HWM peak tracking ($11k -> $9,880 = -10.18% one-way lock) and -3.50% Daily Loss Cap verified');
}

// ============================================================================
// 7. TRANSACTIONAL FIRESTORE SLOT LEASE (CONCURRENCY RACE PROTECTION)
// ============================================================================
console.log('\n7️⃣  Transactional Firestore Slot Lease (10 Concurrent Callers -> 1 Winner)');
{
  __clearMemoryLeasesForTests();
  const txStore = new Map();
  let txLock = Promise.resolve();

  // Serialized Firestore transaction simulator
  const mockTxDb = {
    collection: (col) => ({
      doc: (id) => ({ key: `${col}/${id}`, set: async (val) => txStore.set(`${col}/${id}`, val) })
    }),
    runTransaction: (updateFn) => {
      const run = txLock.then(async () => {
        const staged = new Map();
        const tx = {
          get: async (ref) => ({ exists: txStore.has(ref.key), data: () => txStore.get(ref.key) }),
          set: (ref, val, opts) => {
            const prev = opts?.merge ? (txStore.get(ref.key) || {}) : {};
            staged.set(ref.key, { ...prev, ...val });
          }
        };
        const res = await updateFn(tx);
        for (const [k, v] of staged.entries()) txStore.set(k, v);
        return res;
      });
      txLock = run.catch(() => {});
      return run;
    }
  };

  const slot = '2026-12-01T15:00';
  const contenders = await Promise.all(
    Array.from({ length: 10 }, () => acquireSlotLease({ slot, dbOverride: mockTxDb }))
  );
  const winners = contenders.filter((c) => c.acquired);
  const losers = contenders.filter((c) => !c.acquired);
  assert.strictEqual(winners.length, 1, 'Exactly 1 instance acquires the transactional slot lease');
  assert.strictEqual(losers.length, 9);
  assert.ok(losers.every((l) => l.reason === 'LEASE_HELD_BY_PEER'));

  // Release on failure -> allows clean retry!
  await releaseSlotLease({ slot, ownerId: winners[0].ownerId, dbOverride: mockTxDb });
  const retryLease = await acquireSlotLease({ slot, dbOverride: mockTxDb });
  assert.strictEqual(retryLease.acquired, true, 'Released lease allows clean retry within same slot');

  // Complete -> permanently blocks subsequent attempts
  await completeSlotLease({ slot, ownerId: retryLease.ownerId, mode: 'SIGNAL', dbOverride: mockTxDb });
  const afterComplete = await acquireSlotLease({ slot, dbOverride: mockTxDb });
  assert.strictEqual(afterComplete.acquired, false);
  assert.strictEqual(afterComplete.reason, 'ALREADY_COMPLETED');
  ok('Firestore transactional slot lease eliminates duplicate execution across 10 concurrent instances');
}

// ============================================================================
// 8. PYTHON RLOCK CONCURRENCY, IDEMPOTENCY, & HARD CEILINGS (MOCK MT5 SUBPROCESS)
// ============================================================================
console.log('\n8️⃣  Python RLock Concurrency (20 Threads), Idempotency, & Hard Mirror');
{
  const pyScript = `
import json, os, sys, threading, time, types

sys.path.insert(0, ${JSON.stringify(path.join(repoRoot, 'scripts'))})
os.environ["MT5_LOGIN"] = "39353843"
os.environ["MT5_PASSWORD"] = "mock_only_never_connects"
os.environ["MT5_SERVER"] = "MockServer"

# Inject pure in-memory fake MetaTrader5 module BEFORE importing mt5_trade_executor
fake_mt5 = types.ModuleType("MetaTrader5")
fake_mt5.TRADE_ACTION_DEAL = 1
fake_mt5.TRADE_ACTION_SLTP = 6
fake_mt5.TRADE_ACTION_REMOVE = 8
fake_mt5.ORDER_TYPE_BUY = 0
fake_mt5.ORDER_TYPE_SELL = 1
fake_mt5.ORDER_TIME_GTC = 0
fake_mt5.ORDER_FILLING_FOK = 0
fake_mt5.ORDER_FILLING_IOC = 1
fake_mt5.ORDER_FILLING_RETURN = 2
fake_mt5.TRADE_RETCODE_DONE = 10009

state_lock = threading.Lock()
active_inside_mt5 = 0
max_concurrent_inside_mt5 = 0
order_send_calls = 0

def _init(**kwargs):
    global active_inside_mt5, max_concurrent_inside_mt5
    with state_lock:
        active_inside_mt5 += 1
        if active_inside_mt5 > max_concurrent_inside_mt5:
            max_concurrent_inside_mt5 = active_inside_mt5
    time.sleep(0.008)
    return True

def _shutdown():
    global active_inside_mt5
    time.sleep(0.004)
    with state_lock:
        active_inside_mt5 -= 1

fake_mt5.initialize = _init
fake_mt5.shutdown = _shutdown
fake_mt5.login = lambda *a, **kw: True
fake_mt5.last_error = lambda: (0, "OK")
fake_mt5.account_info = lambda: types.SimpleNamespace(
    login=39353843, equity=10000.0, balance=10000.0, margin_level=2000.0, trade_allowed=True
)
fake_mt5.terminal_info = lambda: types.SimpleNamespace(trade_allowed=True)
fake_mt5.symbol_select = lambda s, flag: True
fake_mt5.symbol_info = lambda s: types.SimpleNamespace(
    digits=5, volume_min=0.10, volume_max=50.0, volume_step=0.10,
    trade_tick_size=0.00001, trade_tick_value=1.0, point=0.00001, filling_mode=1
)
fake_mt5.symbol_info_tick = lambda s: types.SimpleNamespace(bid=1.09000, ask=1.09012)
fake_mt5.positions_get = lambda **kw: []
fake_mt5.orders_get = lambda **kw: [types.SimpleNamespace(ticket=9001, magic=20261130)]
fake_mt5.history_deals_get = lambda *a: []
fake_mt5.order_calc_profit = lambda t, s, v, op, sl: -abs(op - sl) * 100000.0 * v
fake_mt5.order_check = lambda req: types.SimpleNamespace(margin=225.0, retcode=0)

def _order_send(req):
    global order_send_calls
    with state_lock:
        order_send_calls += 1
        ticket_id = 7000 + order_send_calls
    return types.SimpleNamespace(retcode=10009, order=ticket_id, deal=ticket_id, price=req.get("price", 1.09012))

fake_mt5.order_send = _order_send
sys.modules["MetaTrader5"] = fake_mt5

import mt5_trade_executor as ex

# 1. Verify Python MappingProxyType immutability
mut_blocked = False
try:
    ex.HARD_RISK_CONSTITUTION["BASE_FOREX_RISK_PCT"] = 9.9
except TypeError:
    mut_blocked = True

# 2. Verify compromised HTTP payload is clamped to Tier B (0.60% -> $60 -> 0.40 lot on 15 pips)
clamped_res = ex.execute_signal_order({
    "symbol": "EURUSD",
    "brokerSymbol": "EURUSD.GK",
    "direction": "BUY",
    "entry": 1.09012,
    "stopLoss": 1.08862,
    "riskPercent": 8.5,
    "minLotMaxRiskPct": 15.0,
    "maxDailyLossPct": 50.0,
    "dryRun": True,
    "ignoreTimeWindowForTest": True
})

# 3. Verify 20-thread RLock serialization + live idempotency deduplication
results = []
def worker(idx):
    r = ex.execute_signal_order({
        "idempotencyKey": "slot_2026_12_01_1500:EURUSD:BUY",
        "symbol": "EURUSD",
        "brokerSymbol": "EURUSD.GK",
        "direction": "BUY",
        "entry": 1.09012,
        "stopLoss": 1.08862,
        "dryRun": (idx % 2 == 0), # 10 dry-runs + 10 live with SAME idempotencyKey!
        "ignoreTimeWindowForTest": True
    })
    results.append(r)

threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
for th in threads: th.start()
for th in threads: th.join()

# 4. Verify Python step-aware scale-out parity (0.10 Mid-Ratchet, 0.20, 0.30)
sc_010_mid = ex.calculate_step_aware_scale_out(0.10, 1.5, "BUY", 3600.0, 3580.0, mfe_r=1.35, vol_min=0.10, vol_step=0.10, tick_size=0.01, digits=2)
sc_020_tp1 = ex.calculate_step_aware_scale_out(0.20, 1, "SELL", 208.4, 208.9, mfe_r=0.9, vol_min=0.10, vol_step=0.10, tick_size=0.001, digits=3)
sc_030_tp1 = ex.calculate_step_aware_scale_out(0.30, 1, "BUY", 1.30000, 1.29800, mfe_r=1.05, vol_min=0.10, vol_step=0.10, tick_size=0.00001, digits=5)
sc_030_tp2 = ex.calculate_step_aware_scale_out(0.20, 2, "BUY", 1.30000, 1.29800, tp1_price=1.30180, vol_min=0.10, vol_step=0.10, tick_size=0.00001, digits=5)

# 5. Verify pending order cancellation
pend_res = ex.cancel_pending_orders({"dryRun": False, "founderOnly": True})

print(json.dumps({
    "mutBlocked": mut_blocked,
    "clampedRiskPct": clamped_res.get("riskPercent"),
    "clampedVolume": clamped_res.get("volume"),
    "maxConcurrentInsideMt5": max_concurrent_inside_mt5,
    "orderSendCalls": order_send_calls, # 1 from live idempotency + 1 from cancel_pending_orders = 2
    "duplicateBlockedCount": sum(1 for r in results if r.get("duplicateBlocked")),
    "sc010MidSl": sc_010_mid.get("newStopLoss"),
    "sc020Tp1Vol": sc_020_tp1.get("partialCloseVolume"),
    "sc030Tp1Vol": sc_030_tp1.get("partialCloseVolume"),
    "sc030Tp2Vol": sc_030_tp2.get("partialCloseVolume"),
    "cancelledPending": pend_res.get("cancelledPendingOrders")
}))
`;

  const rawOut = execFileSync('python', ['-c', pyScript], { encoding: 'utf8', cwd: repoRoot });
  const pyRes = JSON.parse(rawOut.trim());

  assert.strictEqual(pyRes.mutBlocked, true, 'Python MappingProxyType blocks mutation');
  assert.strictEqual(pyRes.clampedRiskPct, 0.60, 'Python clamps 8.5% HTTP risk payload down to 0.60%');
  assert.strictEqual(pyRes.clampedVolume, 0.40);
  assert.strictEqual(pyRes.maxConcurrentInsideMt5, 1, 'MT5_TERMINAL_LOCK guarantees max 1 thread inside MT5 IPC');
  assert.strictEqual(pyRes.duplicateBlockedCount, 9, '9 of 10 duplicate live threads deduplicated by idempotencyKey');
  assert.strictEqual(pyRes.orderSendCalls, 2, 'Exactly 1 live entry order_send + 1 pending order cancel');
  assert.strictEqual(pyRes.sc010MidSl, 3610.0);
  assert.strictEqual(pyRes.sc020Tp1Vol, 0.10);
  assert.strictEqual(pyRes.sc030Tp1Vol, 0.10);
  assert.strictEqual(pyRes.sc030Tp2Vol, 0.10);
  assert.strictEqual(pyRes.cancelledPending, 1);
  ok(`Python RLock (max concurrent=${pyRes.maxConcurrentInsideMt5}), idempotency (9/10 deduped), Tier B clamp, & pending cancel verified`);
}

console.log('\n======================================================================');
console.log(`🎉 ALL ${passed} PHASE 1 RISK KERNEL & BRIDGE HARDENING TESTS PASSED!`);
console.log('======================================================================');
