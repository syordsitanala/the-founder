/**
 * ============================================================
 * mt5AutoExecutionService.js — Non-Martingale MT5 Auto-Executor (Phase 1 Hardened)
 * ============================================================
 * Enforces Locked Tier B (`HARD_RISK_CONSTITUTION` in `src/core/riskKernel.js`):
 *   • Base Forex Risk: 0.60% (read-only engine constant; env cannot loosen)
 *   • Min-Lot (0.10) Hard Risk Ceiling: 2.50% ($250 on $10,000)
 *   • Max Open Portfolio Heat (Unprotected SL Sum): 3.20% (0.00% once SL >= BE)
 *   • Hard Daily Loss Cap (05:00 WIB & UTC): -3.50%
 *   • HWM Total Drawdown Kill-Switch: -10.00% (persistent Firestore lock)
 *   • Step-Aware Scale-Out (0.20/0.30 lot rounding fix) + 0.10-Lot +1.3R Mid-Ratchet
 *   • 05:00 WIB Rollover Shield (04:50–05:10 WIB) + +2 Ticks BE Pad @ MFE >= 1.0R
 *   • CME Maintenance Guard & Saturday < 03:30 WIB Weekend Gap Protection
 * ============================================================
 */

import axios from 'axios';
import { getSymbolSpec, toBrokerSymbol, formatPrice } from '../config/symbolSpecs.js';
import { bridgeAuthHeaders } from '../config/bridgeAuth.js';
import { enqueueBridgeCall, getLiveBrokerData } from './mt5BridgeService.js';
import {
  HARD_RISK_CONSTITUTION,
  computeOneLotLossUsd,
  calculateStepAwareScaleOut,
  isRolloverBlackoutWindow,
  planWeekendUnprotectedActions,
  validatePreTradeGate,
  loadPersistentRiskState,
  syncHighWaterMarkAndCheckKillSwitch
} from '../core/riskKernel.js';
import logger from '../utils/logger.js';

export const FOUNDER_SIGNAL_MAGIC = 20261130;

/**
 * Returns execution switches (`enabled`, `dryRun`) combined with immutable
 * Tier B risk constants from `HARD_RISK_CONSTITUTION`.
 * Environment variables CANNOT raise any risk ceiling above `HARD_RISK_CONSTITUTION`.
 */
export function getAutoExecutionConfig() {
  const enabled = String(process.env.MT5_AUTO_EXECUTION_ENABLED || 'false').toLowerCase() === 'true';
  const dryRun = String(process.env.MT5_AUTO_EXECUTION_DRY_RUN || 'true').toLowerCase() !== 'false';

  return Object.freeze({
    enabled,
    dryRun,
    riskPercent: HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT,
    minLotMaxRiskPct: HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT,
    maxOpenPortfolioHeatPct: HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT,
    maxDailyLossPct: HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT,
    hwmKillSwitchPct: HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT,
    maxSpreadMultiplier: HARD_RISK_CONSTITUTION.MAX_SPREAD_MULTIPLIER,
    maxLotCap: HARD_RISK_CONSTITUTION.MAX_LOT_CAP
  });
}

/**
 * Deterministic Fixed-Fractional position sizer across asset classes.
 * Uses `computeOneLotLossUsd` (`NAS100 = 20`, `XAUUSD = 100`, `Forex = 100000`)
 * so Node calculations match Python `mt5.order_calc_profit()` 1:1.
 */
export function calculateTheoreticalPositionSize({
  equity,
  riskPercent = HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT,
  entry,
  stopLoss,
  symbol = 'XAUUSD',
  usdJpyRate = 155.0,
  volumeMin = 0.01,
  volumeStep = 0.01,
  maxLotCap = HARD_RISK_CONSTITUTION.MAX_LOT_CAP,
  contractMultiplierOverride = null
}) {
  const spec = getSymbolSpec(symbol);
  const eq = Number(equity);
  const ent = Number(entry);
  const sl = Number(stopLoss);
  const dist = Math.abs(ent - sl);

  if (!(eq > 0) || !(dist > 0)) {
    return { valid: false, reason: 'INVALID_INPUT', volume: 0, riskBudgetUsd: 0, actualRiskUsd: 0 };
  }

  // Clamp strictly within immutable engine ceiling
  const safeRiskPct = Math.max(
    0.05,
    Math.min(Number(riskPercent) || HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT, HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT)
  );
  const riskBudgetUsd = Math.round(eq * (safeRiskPct / 100) * 100) / 100;

  const lossPerOneLotUsd = computeOneLotLossUsd({
    symbol: spec.symbol,
    entryPrice: ent,
    stopLossPrice: sl,
    usdJpyRate,
    contractSizeOverride: contractMultiplierOverride
  });

  if (!(lossPerOneLotUsd > 0)) {
    return { valid: false, reason: 'ZERO_UNIT_LOSS', volume: 0, riskBudgetUsd, actualRiskUsd: 0 };
  }

  const rawLot = riskBudgetUsd / lossPerOneLotUsd;
  if (rawLot < volumeMin) {
    return {
      valid: false,
      reason: 'VOLUME_BELOW_MIN',
      rawLot: Math.round(rawLot * 10000) / 10000,
      volume: 0,
      riskBudgetUsd,
      lossPerOneLotUsd: Math.round(lossPerOneLotUsd * 100) / 100,
      actualRiskUsd: 0
    };
  }

  const capped = Math.min(rawLot, Math.min(Number(maxLotCap) || HARD_RISK_CONSTITUTION.MAX_LOT_CAP, HARD_RISK_CONSTITUTION.MAX_LOT_CAP));
  const steps = Math.floor((capped + 1e-9) / volumeStep);
  const decimals = volumeStep < 1 ? Math.max(0, Math.round(-Math.log10(volumeStep))) : 0;
  const volume = Number((Math.max(volumeMin, steps * volumeStep)).toFixed(decimals));
  const actualRiskUsd = Math.round(volume * lossPerOneLotUsd * 100) / 100;

  return {
    valid: true,
    symbol: spec.symbol,
    volume,
    rawLot: Math.round(rawLot * 10000) / 10000,
    riskPercent: safeRiskPct,
    riskBudgetUsd,
    actualRiskUsd,
    lossPerOneLotUsd: Math.round(lossPerOneLotUsd * 100) / 100
  };
}

/**
 * Validates candidate through `RiskKernel` first, then executes (or dry-runs)
 * via the MT5 FastAPI Bridge with locked Tier B parameters & idempotency key.
 */
export async function executeWinnerSignalOnMt5(plan, options = {}) {
  const cfg = getAutoExecutionConfig();
  const forceRun = Boolean(options.forceRun);
  if (!cfg.enabled && !forceRun) {
    return { executed: false, skipped: 'AUTO_EXECUTION_DISABLED' };
  }

  const dryRun = options.dryRun !== undefined ? Boolean(options.dryRun) : cfg.dryRun;
  // Callers may tighten in tests, NEVER loosen above HARD_RISK_CONSTITUTION
  const riskPercent = Math.min(
    Number.isFinite(Number(options.riskPercent)) ? Number(options.riskPercent) : HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT,
    HARD_RISK_CONSTITUTION.BASE_FOREX_RISK_PCT
  );
  const minLotMaxRiskPct = Math.min(
    Number.isFinite(Number(options.minLotMaxRiskPct)) ? Number(options.minLotMaxRiskPct) : HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT,
    HARD_RISK_CONSTITUTION.MIN_LOT_HARD_RISK_CEILING_PCT
  );

  const spec = getSymbolSpec(plan?.symbol || 'XAUUSD');
  const brokerSymbol = toBrokerSymbol(spec.symbol);
  const symbolCandidates = brokerSymbol !== spec.symbol ? [brokerSymbol, spec.symbol] : [spec.symbol];
  const now = options.now || new Date();

  // 1. Pre-flight RiskKernel Gate against live broker snapshot + persistent Kill-Switch
  let liveSnapshot = options.mockLive || null;
  if (!liveSnapshot && process.env.VM_BRIDGE_URL && !options.skipLivePreflightFetch) {
    liveSnapshot = await getLiveBrokerData(false).catch(() => null);
  }

  const killSwitchState = options.killSwitchState || await loadPersistentRiskState(options.dbOverride);
  if (liveSnapshot?.account) {
    await syncHighWaterMarkAndCheckKillSwitch(liveSnapshot.account, options.dbOverride).catch(() => {});
  }

  if (liveSnapshot?.account || options.enforceOfflineKernelGate) {
    const preGate = validatePreTradeGate({
      candidate: {
        symbol: spec.symbol,
        direction: plan.direction,
        entry: plan.entry,
        stopLoss: plan.stopLoss,
        timeframe: plan.timeframe || spec.signalTimeframe
      },
      account: liveSnapshot?.account || { equity: HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD },
      openPositions: liveSnapshot?.positions || [],
      closedDeals: liveSnapshot?.deals || [],
      killSwitchState,
      usdJpyRate: options.usdJpyRate || 155.0,
      now
    });

    if (!preGate.allowed) {
      logger.warn({ symbol: spec.symbol, reason: preGate.reason, detail: preGate.detail }, '[RiskKernel] Pre-trade gate blocked order');
      return {
        executed: false,
        success: false,
        dryRun,
        mode: 'RISK_KERNEL_BLOCKED',
        symbol: brokerSymbol,
        direction: plan.direction,
        reason: preGate.reason,
        detail: preGate.detail
      };
    }
  } else if (killSwitchState?.locked) {
    return {
      executed: false,
      success: false,
      dryRun,
      mode: 'RISK_KERNEL_BLOCKED',
      symbol: brokerSymbol,
      direction: plan.direction,
      reason: 'KILLSWITCH_LOCKED',
      detail: `Master Risk Kill-Switch is LOCKED (${killSwitchState.lockedReason || 'manual CLI unlock required'}).`
    };
  }

  const maxSpreadPips = (spec.typicalSpreadPips || 1.5) * HARD_RISK_CONSTITUTION.MAX_SPREAD_MULTIPLIER;
  const maxSpreadPrice = spec.isGold ? maxSpreadPips * 0.10 : maxSpreadPips * spec.pipSize;
  const idempotencyKey = options.idempotencyKey || `${options.slot || 'manual'}:${spec.symbol}:${plan.direction}:${plan.entry}`;

  const payload = {
    idempotencyKey,
    symbol: spec.symbol,
    brokerSymbol,
    symbolCandidates,
    cluster: spec.cluster,
    direction: plan.direction,
    entry: plan.entry,
    stopLoss: plan.stopLoss,
    takeProfits: plan.takeProfits || [],
    riskPercent,
    minLotMaxRiskPct,
    maxOpenHeatPct: HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT,
    maxDailyLossPct: HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT,
    maxSpreadPrice,
    maxLotCap: HARD_RISK_CONSTITUTION.MAX_LOT_CAP,
    dryRun,
    comment: `TF-${plan.strategyArchetype || 'SIG'}-${plan.direction}`.slice(0, 31)
  };

  const bridgeUrl = process.env.VM_BRIDGE_URL;
  if (bridgeUrl) {
    try {
      const res = await enqueueBridgeCall(() => axios.post(
        `${bridgeUrl}/api/mt5/execute-signal`,
        payload,
        { timeout: 25000, headers: bridgeAuthHeaders() }
      ));
      if (res.data) {
        return { executed: Boolean(res.data.success), mode: dryRun ? 'BRIDGE_DRY_RUN' : 'BRIDGE_LIVE', ...res.data };
      }
    } catch (err) {
      const status = err?.response?.status;
      if (dryRun && (status === 404 || status === 501)) {
        const live = liveSnapshot || await getLiveBrokerData(false);
        const eq = Number(live?.account?.equity || HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD);
        const gateSim = validatePreTradeGate({
          candidate: {
            symbol: spec.symbol,
            direction: plan.direction,
            entry: plan.entry,
            stopLoss: plan.stopLoss,
            timeframe: spec.signalTimeframe
          },
          account: live?.account || { equity: eq },
          openPositions: live?.positions || [],
          closedDeals: live?.deals || [],
          killSwitchState,
          now
        });
        if (!gateSim.allowed) {
          return {
            executed: false,
            success: false,
            dryRun: true,
            mode: 'LOCAL_LIVE_EQUITY_SIMULATION',
            reason: gateSim.reason,
            detail: gateSim.detail
          };
        }
        return {
          executed: true,
          success: true,
          dryRun: true,
          mode: 'LOCAL_LIVE_EQUITY_SIMULATION',
          accountLogin: live?.account?.login || null,
          equity: eq,
          symbol: brokerSymbol,
          direction: plan.direction,
          volume: gateSim.sizing.volume,
          execPrice: plan.entry,
          stopLoss: plan.stopLoss,
          tp3: plan.takeProfits?.[2]?.price ?? null,
          riskPercent: gateSim.sizing.targetRiskPct,
          riskBudgetUsd: gateSim.sizing.riskBudgetUsd,
          actualRiskUsd: gateSim.sizing.actualRiskUsd,
          projectedHeatPct: gateSim.projectedHeatPct,
          reason: 'DRY_RUN_OK'
        };
      }
      logger.error({ err: err.message, symbol: spec.symbol }, '[MT5AutoExec] Gagal memanggil execute-signal');
      return { executed: false, success: false, reason: 'BRIDGE_ERROR', error: err.message };
    }
  }

  return { executed: false, success: false, reason: 'NO_BRIDGE_URL' };
}

/**
 * Executes step-aware partial closes & SL ratchets on MT5:
 *   • Suppresses non-emergency SL/TP modifications during 04:50–05:10 WIB rollover!
 *   • Supports TP1 (step-aware 40%), +1.0R BE+2 ticks pad, +1.3R 0.10-lot Mid-Ratchet (+0.50R),
 *     and TP2 (step-aware 50% of remaining + SL -> TP1).
 */
export async function manageMilestoneOnMt5(signal, tpLevel, options = {}) {
  const cfg = getAutoExecutionConfig();
  if (!cfg.enabled && !options.forceRun) {
    return { executed: false, skipped: 'AUTO_EXECUTION_DISABLED' };
  }

  const validLevels = new Set([1, 1.5, 2, 'MID_RATCHET', 'BE_PAD_1R']);
  if (!validLevels.has(tpLevel)) {
    return { executed: false, skipped: 'NO_ACTION_NEEDED_FOR_TP3' };
  }

  // Edge-Case #2: Suppress non-emergency SL/TP modifications during 04:50–05:10 WIB rollover spike
  const now = options.now || new Date();
  if (!options.emergency) {
    const rollover = isRolloverBlackoutWindow(now);
    if (rollover.blocked) {
      logger.info(`[MT5AutoExec] Milestone ${tpLevel} on ${signal?.symbol} deferred during rollover shield (${rollover.wibTime}).`);
      return {
        executed: false,
        skipped: 'ROLLOVER_SPREAD_SHIELD',
        wibTime: rollover.wibTime
      };
    }
  }

  const dryRun = options.dryRun !== undefined ? Boolean(options.dryRun) : cfg.dryRun;
  const spec = getSymbolSpec(signal?.symbol || 'XAUUSD');
  const brokerSymbol = toBrokerSymbol(spec.symbol);
  const symbolCandidates = brokerSymbol !== spec.symbol ? [brokerSymbol, spec.symbol] : [spec.symbol];

  const entry = Number(signal?.entry || 0);
  const stopLoss = Number(signal?.stopLoss || 0);
  const tp1Price = Number(signal?.takeProfits?.[0]?.price || entry);
  const mfeR = options.mfeR ?? signal?.mfeR ?? null;

  const scalePlan = calculateStepAwareScaleOut({
    symbol: spec.symbol,
    direction: signal?.direction || 'BUY',
    currentVolume: Number(options.currentVolume ?? signal?.currentVolume ?? spec.volumeMin ?? 0.10),
    tpLevel,
    entry,
    stopLoss,
    tp1Price,
    mfeR
  });

  const bridgeUrl = process.env.VM_BRIDGE_URL;
  if (!bridgeUrl) return { executed: false, reason: 'NO_BRIDGE_URL', scalePlan };

  try {
    const res = await enqueueBridgeCall(() => axios.post(
      `${bridgeUrl}/api/mt5/manage-milestone`,
      {
        ticket: options.ticket ?? signal?.mt5Ticket ?? null,
        symbol: spec.symbol,
        brokerSymbol,
        symbolCandidates,
        direction: signal?.direction || 'BUY',
        tpLevel,
        entry,
        stopLoss,
        tp1Price,
        mfeR,
        newStopLoss: scalePlan.newStopLoss,
        dryRun
      },
      { timeout: 20000, headers: bridgeAuthHeaders() }
    ));
    return { executed: Boolean(res.data?.success), ...res.data };
  } catch (err) {
    logger.warn({ err: err.message, symbol: spec.symbol, tpLevel }, '[MT5AutoExec] manage-milestone gagal');
    return { executed: false, reason: 'BRIDGE_ERROR', error: err.message };
  }
}

/**
 * Edge-Case #4b: Enforces Friday late-NY / Saturday < 03:30 WIB protection on
 * any open position that is still unprotected (not yet at Breakeven).
 */
export async function enforceWeekendGapProtectionOnMt5(options = {}) {
  const cfg = getAutoExecutionConfig();
  if (!cfg.enabled && !options.forceRun) {
    return { executed: false, skipped: 'AUTO_EXECUTION_DISABLED' };
  }

  const dryRun = options.dryRun !== undefined ? Boolean(options.dryRun) : cfg.dryRun;
  const now = options.now || new Date();
  const live = options.mockLive || await getLiveBrokerData(true).catch(() => null);
  const openPositions = live?.positions || [];

  const plan = planWeekendUnprotectedActions({
    openPositions,
    quotesBySymbol: options.quotesBySymbol || {},
    now
  });

  if (!plan.inWindow || !plan.actions.length) {
    return {
      executed: false,
      inWindow: plan.inWindow,
      actionsPlanned: 0,
      actions: []
    };
  }

  const bridgeUrl = process.env.VM_BRIDGE_URL;
  if (!bridgeUrl || options.mockBridgeOnly) {
    return {
      executed: dryRun,
      dryRun,
      inWindow: true,
      wibTime: plan.wibTime,
      actionsPlanned: plan.actions.length,
      actions: plan.actions
    };
  }

  try {
    const res = await enqueueBridgeCall(() => axios.post(
      `${bridgeUrl}/api/mt5/protect-weekend`,
      { actions: plan.actions, dryRun },
      { timeout: 25000, headers: bridgeAuthHeaders() }
    ));
    return {
      executed: Boolean(res.data?.success),
      dryRun,
      wibTime: plan.wibTime,
      actionsPlanned: plan.actions.length,
      ...res.data
    };
  } catch (err) {
    logger.error({ err: err.message }, '[MT5AutoExec] protect-weekend bridge call failed');
    return { executed: false, reason: 'BRIDGE_ERROR', error: err.message, actions: plan.actions };
  }
}

/**
 * Emergency Kill-Switch Liquefier: cancels 100% of FOUNDER_MAGIC pending orders
 * and flattens open positions across FOK/IOC/RETURN filling modes.
 */
export async function emergencyFlattenAllOnMt5(options = {}) {
  const cfg = getAutoExecutionConfig();
  const dryRun = options.dryRun !== undefined ? Boolean(options.dryRun) : cfg.dryRun;
  const bridgeUrl = process.env.VM_BRIDGE_URL;
  if (!bridgeUrl) return { executed: false, reason: 'NO_BRIDGE_URL' };

  try {
    const res = await enqueueBridgeCall(() => axios.post(
      `${bridgeUrl}/api/mt5/emergency-close`,
      {
        reason: options.reason || 'EMERGENCY_KILLSWITCH',
        founderOnly: options.founderOnly !== false,
        dryRun
      },
      { timeout: 30000, headers: bridgeAuthHeaders() }
    ));
    return { executed: Boolean(res.data?.success), dryRun, ...res.data };
  } catch (err) {
    logger.error({ err: err.message }, '[MT5AutoExec] emergency-close bridge call failed');
    return { executed: false, reason: 'BRIDGE_ERROR', error: err.message };
  }
}

export function formatAutoExecAdminSummary(execResult) {
  if (!execResult || execResult.skipped) return null;
  const tag = execResult.dryRun ? '🧪 <b>[DRY-RUN SIMULASI MT5]</b>' : '⚡ <b>[LIVE AUTO-EXECUTED MT5]</b>';
  if (!execResult.success) {
    return `${tag} Order ditahan oleh RiskKernel: <code>${execResult.reason || 'ERROR'}</code> (${execResult.detail || execResult.error || '-'})`;
  }
  const sym = execResult.symbol || 'UNKNOWN';
  const p = (v) => (v != null ? formatPrice(v, sym) : '—');
  return [
    `${tag} <b>${execResult.direction} ${sym} • ${execResult.volume} Lot</b>`,
    `• Akun: <code>#${execResult.accountLogin || '-'}</code> (Equity: $${Number(execResult.equity || 0).toLocaleString('en-US')})`,
    `• Harga: <code>${p(execResult.filledPrice ?? execResult.execPrice)}</code> | SL: <code>${p(execResult.stopLoss)}</code> | TP3: <code>${p(execResult.tp3)}</code>`,
    `• Risiko Terukur: <b>$${execResult.actualRiskUsd}</b> (Tier B Base ${execResult.riskPercent}% = $${execResult.riskBudgetUsd}) • <i>Non-Martingale</i>`
  ].join('\n');
}

export default {
  FOUNDER_SIGNAL_MAGIC,
  getAutoExecutionConfig,
  calculateTheoreticalPositionSize,
  executeWinnerSignalOnMt5,
  manageMilestoneOnMt5,
  enforceWeekendGapProtectionOnMt5,
  emergencyFlattenAllOnMt5,
  formatAutoExecAdminSummary
};
