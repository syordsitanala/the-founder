/**
 * ============================================================
 * secondaryAccountService.js — Akun Kedua: Eksekusi AI, Tick, Notifikasi
 * ============================================================
 * Sinyal AI dihitung SEKALI (dari candle akun utama, broker sama), lalu
 * setiap akun mengeksekusi secara independen. Fungsi-fungsi di sini
 * dipanggil SETELAH jalur akun utama selesai dan dibungkus try/catch oleh
 * pemanggil, jadi kegagalan akun kedua tidak pernah menahan akun utama.
 *
 * Isolasi akun kedua:
 *   - bridge, antrean, cache sendiri   (mt5SecondaryBridgeClient)
 *   - kill-switch & HWM sendiri         (secondaryAccountRisk)
 *   - notifikasi ke grup sendiri        (MT5_ACC2_NOTIFY_CHAT_ID)
 *   - tiket per sinyal sendiri          (journal.secondaryTickets[login])
 *
 * Posisi MANUAL (magic 20261209) tidak pernah disentuh logika AI:
 * TP1/TP2/BE memakai tiket AI, proteksi akhir pekan hanya magic AI, dan
 * emergency close memakai founderOnly. Pending manual "memesan" simbolnya:
 * AI tidak membuka posisi di simbol yang sedang punya pending.
 * ============================================================
 */

import { getSecondaryAccountConfig } from '../config/mt5Accounts.js';
import { getSymbolSpec, toBrokerSymbol } from '../config/symbolSpecs.js';
import { normalizeBaseSymbol } from '../config/instrumentSpecs.js';
import { getSharedSecondaryClient } from './mt5SecondaryBridgeClient.js';
import { getSecondaryRiskContext } from './secondaryAccountRisk.js';
import * as telegramService from './telegramService.js';
import mt5OrderMonitorService from './mt5OrderMonitorService.js';
import mt5AutoExecutionService from './mt5AutoExecutionService.js';
import signalJournalService from './signalJournalService.js';
import { reconcilePlacedOrders } from './manualOrderService.js';
import { runOncePerDay } from './riskSentinelService.js';
import { MANUAL_MAGIC, AI_MAGIC, esc } from './manualOrderCard.js';
import logger from '../utils/logger.js';

const PENDING_BUY_TYPES = new Set([2, 4, 6]);

function defaultDeps() {
  const cfg = getSecondaryAccountConfig();
  return {
    cfg,
    client: cfg.isConfigured ? getSharedSecondaryClient(cfg) : null,
    riskContext: () => getSecondaryRiskContext(cfg.login),
    notify: (html) => notifyChats(cfg.notifyChatIds, html),
    orderMonitor: mt5OrderMonitorService,
    journal: signalJournalService,
    reconcile: (live) => reconcilePlacedOrders(live),
    // true hanya sekali per kunci (penanda di Firestore, tahan restart Cloud Run)
    onceGuard: (key) => runOncePerDay(key, async () => {}),
    now: () => new Date()
  };
}

async function notifyChats(chatIds, html) {
  const tokenOverride = process.env.GOLD_REPORT_BOT_TOKEN || process.env.TELEGRAM_SIGNAL_BOT_TOKEN || undefined;
  let delivered = 0;
  for (const chatId of chatIds || []) {
    const res = await telegramService.sendTelegramMessage(chatId, html, { parseMode: 'HTML', tokenOverride });
    if (res?.success) delivered++;
    else logger.warn({ chatId, detail: res?.detail }, '[Acc2] Notifikasi gagal');
  }
  return delivered;
}

/** Pending order sebagai "posisi" untuk gerbang RiskKernel (heat & slot dihitung penuh). */
export function pendingAsPositions(pendingOrders = []) {
  return (pendingOrders || []).map((o) => ({
    ticket: o.ticket,
    symbol: o.symbol,
    type: PENDING_BUY_TYPES.has(Number(o.type)) ? 'BUY' : 'SELL',
    volume: Number(o.volume || 0),
    openPrice: Number(o.openPrice || 0),
    sl: Number(o.sl || 0),
    tp: Number(o.tp || 0),
    magic: Number(o.magic || 0),
    isPending: true
  }));
}

function accountForOrderMonitor(live) {
  return {
    ...live.account,
    status: 'CONNECTED',
    openPositions: live.positions || [],
    tradeHistory: live.deals || []
  };
}

const floorWarned = new Set();

async function warnBelowFloorOnce(d, equity, floor) {
  const key = new Date().toISOString().slice(0, 10);
  if (floorWarned.has(key)) return;
  floorWarned.add(key);
  await d.notify(
    `⚠️ <b>AI di akun ${esc(d.cfg.label)} tidak dijalankan</b>\n` +
    `Ekuitas $${Number(equity).toFixed(2)} di bawah lantai RiskKernel $${floor.toFixed(2)} ` +
    '(kernel terkunci dikalibrasi untuk modal ≥ $10.000; di bawah itu kill-switch HWM langsung terpicu). ' +
    'Order manual tetap bisa dipakai.'
  ).catch(() => {});
}

async function handleKillSwitchTrip(d, state) {
  const reason = state?.lockedReason || 'KILL_SWITCH';
  logger.error({ login: d.cfg.login, reason }, '🛑 [Acc2] Kill-switch akun kedua terpicu');
  let flatten = null;
  if (d.cfg.autoExecution.enabled && !d.cfg.autoExecution.dryRun) {
    // founderOnly: hanya posisi & pending milik AI. Posisi manual tidak ditutup otomatis.
    flatten = await d.client.emergencyClose({ reason, founderOnly: true, dryRun: false }).catch((err) => ({ success: false, error: err.message }));
  }
  await d.notify(
    `🛑 <b>KILL-SWITCH AKUN ${esc(d.cfg.label)} TERPICU</b>\n` +
    `Sebab: <code>${esc(reason)}</code>\n` +
    `${flatten ? `Posisi AI ditutup: ${flatten.success ? 'ya' : `gagal (${esc(flatten.error || flatten.reason || '-')})`}\n` : ''}` +
    'Order manual & eksekusi AI di akun ini diblokir sampai dibuka manual. Posisi manual TIDAK ditutup otomatis — putuskan sendiri.'
  ).catch(() => {});
  return flatten;
}

/**
 * Eksekusi sinyal AI di akun kedua (dipanggil setelah akun utama).
 */
export async function executeSignalOnSecondary(plan, options = {}, injected = null) {
  const d = injected || defaultDeps();
  const { cfg } = d;
  if (!cfg.isConfigured || !d.client) return { executed: false, skipped: 'ACC2_NOT_CONFIGURED' };
  if (!cfg.autoExecution.enabled) return { executed: false, skipped: 'ACC2_AUTO_EXECUTION_DISABLED' };

  // Simbol di luar MT5_ACC2_AUTO_EXECUTION_SYMBOLS tidak dibuka AI di akun kedua
  // dan tidak dikabarkan ke grupnya (order manual tidak lewat jalur ini).
  const planBase = normalizeBaseSymbol(plan?.symbol || 'XAUUSD');
  if (cfg.autoExecution.symbols && !cfg.autoExecution.symbols.includes(planBase)) {
    return { executed: false, skipped: 'ACC2_SYMBOL_NOT_ENABLED', symbol: planBase, allowed: [...cfg.autoExecution.symbols] };
  }

  const spec = getSymbolSpec(plan?.symbol || 'XAUUSD');
  const brokerSymbol = toBrokerSymbol(spec.symbol);
  const dryRun = cfg.autoExecution.dryRun;
  const now = options.now || d.now();

  let live;
  try {
    live = await d.client.getLive({ force: true });
  } catch (err) {
    logger.warn({ err: err.message, code: err.code }, '[Acc2] Bridge akun kedua gagal saat eksekusi AI');
    return { executed: false, success: false, reason: err.code || 'BRIDGE_ERROR', detail: err.message };
  }

  const risk = await d.riskContext();
  const equity = Number(live.account.equity);
  if (!(equity >= risk.floorEquityUsd)) {
    await warnBelowFloorOnce(d, equity, risk.floorEquityUsd);
    return { executed: false, success: false, reason: 'EQUITY_BELOW_KERNEL_FLOOR', equity, floor: risk.floorEquityUsd };
  }

  const sync = await risk.syncHwm(live.account).catch(() => null);
  if (sync?.trippedNow) {
    await handleKillSwitchTrip(d, sync.state);
    return { executed: false, success: false, reason: 'KILLSWITCH_TRIPPED_NOW' };
  }
  const killSwitchState = await risk.loadState();

  const base = normalizeBaseSymbol(spec.symbol);
  const pendingSameSymbol = (live.pendingOrders || []).filter((o) => normalizeBaseSymbol(o.symbol) === base);
  let result;
  if (pendingSameSymbol.length) {
    result = {
      executed: false,
      success: false,
      dryRun,
      mode: 'RISK_KERNEL_BLOCKED',
      symbol: brokerSymbol,
      direction: plan.direction,
      reason: 'PENDING_RESERVES_SYMBOL',
      detail: `${base} sudah punya pending #${pendingSameSymbol.map((o) => o.ticket).join(', #')}; AI tidak masuk di simbol yang sama.`
    };
  } else {
    const gate = risk.kernel.validatePreTradeGate({
      candidate: {
        symbol: spec.symbol,
        direction: plan.direction,
        entry: plan.entry,
        stopLoss: plan.stopLoss,
        timeframe: plan.timeframe || spec.signalTimeframe
      },
      account: live.account,
      openPositions: [...(live.positions || []), ...pendingAsPositions(live.pendingOrders)],
      closedDeals: live.deals || [],
      killSwitchState,
      now
    });
    if (!gate.allowed) {
      result = {
        executed: false,
        success: false,
        dryRun,
        mode: 'RISK_KERNEL_BLOCKED',
        symbol: brokerSymbol,
        direction: plan.direction,
        reason: gate.reason,
        detail: gate.detail
      };
    } else {
      const K = risk.kernel.HARD_RISK_CONSTITUTION;
      const maxSpreadPips = (spec.typicalSpreadPips || 1.5) * K.MAX_SPREAD_MULTIPLIER;
      const res = await d.client.executeSignal({
        idempotencyKey: `acc2:${options.slot || 'manual'}:${spec.symbol}:${plan.direction}:${plan.entry}`,
        symbol: spec.symbol,
        brokerSymbol,
        symbolCandidates: brokerSymbol !== spec.symbol ? [brokerSymbol, spec.symbol] : [spec.symbol],
        cluster: spec.cluster,
        direction: plan.direction,
        entry: plan.entry,
        stopLoss: plan.stopLoss,
        takeProfits: plan.takeProfits || [],
        riskPercent: K.BASE_FOREX_RISK_PCT,
        minLotMaxRiskPct: K.MIN_LOT_HARD_RISK_CEILING_PCT,
        maxOpenHeatPct: K.MAX_OPEN_PORTFOLIO_HEAT_PCT,
        maxDailyLossPct: K.DAILY_LOSS_CAP_PCT,
        maxSpreadPrice: spec.isGold ? maxSpreadPips * 0.10 : maxSpreadPips * spec.pipSize,
        maxLotCap: K.MAX_LOT_CAP,
        dryRun,
        comment: `TF-${plan.strategyArchetype || 'SIG'}-${plan.direction}`.slice(0, 31)
      });
      result = { executed: Boolean(res?.success), mode: dryRun ? 'BRIDGE_DRY_RUN' : 'BRIDGE_LIVE', ...res };
    }
  }

  if (result.success && !result.dryRun && result.ticket) {
    if (options.journalId) {
      await d.journal.attachSecondaryMt5Ticket(options.journalId, cfg.login, result.ticket, result.volume).catch(() => {});
    }
    try {
      const fresh = await d.client.getLive({ force: true });
      await d.orderMonitor.checkAndNotifyAccountOrders(accountForOrderMonitor(fresh), {
        chatIds: cfg.notifyChatIds,
        targetLogin: cfg.login,
        force: true
      });
    } catch (err) {
      logger.warn({ err: err.message }, '[Acc2] Notifikasi order setelah eksekusi AI gagal');
    }
  }

  const summary = mt5AutoExecutionService.formatAutoExecAdminSummary(result);
  if (summary) {
    await d.notify(`🤖 <b>AI · akun ${esc(cfg.label)}</b>\n${summary}`).catch(() => {});
  }
  return result;
}

/**
 * TP1/TP2/BE/Mid-Ratchet untuk posisi AI akun kedua. Hanya posisi yang
 * tiketnya tercatat untuk sinyal ini — tanpa tiket, tidak ada yang disentuh.
 */
export async function manageMilestoneOnSecondary(signal, tpLevel, options = {}, injected = null) {
  const d = injected || defaultDeps();
  const { cfg } = d;
  if (!cfg.isConfigured || !d.client) return { executed: false, skipped: 'ACC2_NOT_CONFIGURED' };
  if (!cfg.autoExecution.enabled) return { executed: false, skipped: 'ACC2_AUTO_EXECUTION_DISABLED' };
  const validLevels = new Set([1, 1.5, 2, 'MID_RATCHET', 'BE_PAD_1R']);
  if (!validLevels.has(tpLevel)) return { executed: false, skipped: 'NO_ACTION_NEEDED_FOR_TP3' };

  const ticketInfo = signal?.secondaryTickets?.[cfg.login];
  if (!ticketInfo?.ticket) return { executed: false, skipped: 'NO_SECONDARY_TICKET' };

  const risk = await d.riskContext();
  const now = options.now || d.now();
  if (!options.emergency) {
    const rollover = risk.kernel.isRolloverBlackoutWindow(now);
    if (rollover.blocked) return { executed: false, skipped: 'ROLLOVER_SPREAD_SHIELD', wibTime: rollover.wibTime };
  }

  const spec = getSymbolSpec(signal?.symbol || 'XAUUSD');
  const brokerSymbol = toBrokerSymbol(spec.symbol);
  const entry = Number(signal?.entry || 0);
  const stopLoss = Number(signal?.stopLoss || 0);
  const tp1Price = Number(signal?.takeProfits?.[0]?.price || entry);
  const mfeR = options.mfeR ?? signal?.mfeR ?? null;
  const scalePlan = risk.kernel.calculateStepAwareScaleOut({
    symbol: spec.symbol,
    direction: signal?.direction || 'BUY',
    currentVolume: Number(ticketInfo.volume ?? spec.volumeMin ?? 0.10),
    tpLevel,
    entry,
    stopLoss,
    tp1Price,
    mfeR
  });

  const res = await d.client.manageMilestone({
    ticket: ticketInfo.ticket,
    symbol: spec.symbol,
    brokerSymbol,
    symbolCandidates: brokerSymbol !== spec.symbol ? [brokerSymbol, spec.symbol] : [spec.symbol],
    direction: signal?.direction || 'BUY',
    tpLevel,
    entry,
    stopLoss,
    tp1Price,
    mfeR,
    newStopLoss: scalePlan.newStopLoss,
    dryRun: cfg.autoExecution.dryRun
  });
  return { executed: Boolean(res?.success), ...res };
}

/**
 * Proteksi akhir pekan untuk posisi AI akun kedua. Posisi manual hanya
 * diberi peringatan (sekali per hari), tidak diubah.
 */
export async function enforceWeekendOnSecondary(options = {}, injected = null) {
  const d = injected || defaultDeps();
  const { cfg } = d;
  if (!cfg.isConfigured || !d.client) return { executed: false, skipped: 'ACC2_NOT_CONFIGURED' };

  const now = options.now || d.now();
  const risk = await d.riskContext();
  const probe = risk.kernel.planWeekendUnprotectedActions({ openPositions: [], now });
  if (!probe.inWindow) return { executed: false, inWindow: false };

  let live;
  try {
    live = await d.client.getLive({ force: true });
  } catch (err) {
    return { executed: false, reason: err.code || 'BRIDGE_ERROR', detail: err.message };
  }
  const aiPositions = (live.positions || []).filter((p) => Number(p.magic) === AI_MAGIC);
  const manualOpen = (live.positions || []).filter((p) => Number(p.magic) === MANUAL_MAGIC && !risk.kernel.isPositionProtectedAtBreakeven(p));

  let res = null;
  const plan = risk.kernel.planWeekendUnprotectedActions({ openPositions: aiPositions, quotesBySymbol: options.quotesBySymbol || {}, now });
  if (cfg.autoExecution.enabled && plan.actions.length) {
    res = await d.client.protectWeekend({ actions: plan.actions, dryRun: cfg.autoExecution.dryRun });
    await d.notify(
      `🛡 <b>Proteksi akhir pekan · akun ${esc(cfg.label)}</b>${cfg.autoExecution.dryRun ? ' (dry-run)' : ''}\n` +
      plan.actions.map((a) => `• ${esc(a.action)} ${esc(a.direction)} ${esc(a.brokerSymbol)} #${esc(a.ticket)}`).join('\n')
    ).catch(() => {});
  }

  if (manualOpen.length && options.warnManual !== false) {
    const key = `acc2_weekend_manual_${now.toISOString().slice(0, 10)}`;
    const guard = options.onceGuard || d.onceGuard;
    const shouldWarn = guard ? await guard(key) : true;
    if (shouldWarn) {
      await d.notify(
        `⚠️ <b>Posisi manual belum Breakeven menjelang tutup pasar</b> · akun ${esc(cfg.label)}\n` +
        manualOpen.map((p) => `• ${esc(p.type)} ${esc(p.symbol)} ${Number(p.volume).toFixed(2)} @ ${esc(p.openPrice)} · SL ${esc(p.sl || '—')}`).join('\n') +
        '\n<i>Bot tidak mengubah posisi manual. Risiko gap Senin pagi ada di tangan kamu.</i>'
      ).catch(() => {});
    }
  }
  return { executed: Boolean(res?.success), inWindow: true, actionsPlanned: plan.actions.length, manualWarned: manualOpen.length, ...(res || {}) };
}

/**
 * Tick cron 15 menit: sinkron HWM/kill-switch akun kedua, notifikasi
 * open/close order ke grupnya, dan rekonsiliasi kartu pending manual.
 */
export async function runSecondaryAccountTick(options = {}, injected = null) {
  const d = injected || defaultDeps();
  const { cfg } = d;
  if (!cfg.isConfigured || !d.client) return { skipped: 'ACC2_NOT_CONFIGURED', problems: cfg.problems };

  let live;
  try {
    live = await d.client.getLive({ force: true });
  } catch (err) {
    logger.warn({ err: err.message, code: err.code }, '[Acc2] Tick: bridge akun kedua gagal');
    return { success: false, reason: err.code || 'BRIDGE_ERROR', detail: err.message };
  }

  const out = { success: true, login: cfg.login, equity: live.account.equity, positions: live.positions.length, pending: live.pendingOrders.length };
  try {
    const risk = await d.riskContext();
    if (Number(live.account.equity) >= risk.floorEquityUsd) {
      const sync = await risk.syncHwm(live.account);
      out.killSwitchLocked = Boolean(sync?.state?.locked);
      if (sync?.trippedNow) out.killSwitchTrip = await handleKillSwitchTrip(d, sync.state);
    } else {
      out.killSwitch = 'SKIPPED_BELOW_KERNEL_FLOOR';
    }
  } catch (err) {
    out.killSwitchError = err.message;
  }

  try {
    out.orderMonitor = await d.orderMonitor.checkAndNotifyAccountOrders(accountForOrderMonitor(live), {
      chatIds: cfg.notifyChatIds,
      targetLogin: cfg.login,
      force: true
    });
  } catch (err) {
    out.orderMonitorError = err.message;
  }

  try {
    out.manualReconcile = await d.reconcile(live);
  } catch (err) {
    out.manualReconcileError = err.message;
  }
  return out;
}

/** Rekap harian/mingguan akun kedua ke grupnya sendiri. */
export async function sendSecondaryRecap(kind, t, injected = null) {
  const d = injected || defaultDeps();
  const { cfg } = d;
  if (!cfg.isConfigured || !d.client || !cfg.notifyChatIds.length) return { sent: false, reason: 'ACC2_NOT_CONFIGURED' };
  const live = await d.client.getLive({ force: true });
  return d.orderMonitor.sendAutoTradingAccountRecap(kind, t, { chatIds: cfg.notifyChatIds, mockLive: live, force: true });
}

export default {
  executeSignalOnSecondary,
  manageMilestoneOnSecondary,
  enforceWeekendOnSecondary,
  runSecondaryAccountTick,
  sendSecondaryRecap,
  pendingAsPositions
};
