/**
 * ============================================================
 * goldReportScheduler.js — Penjadwal Sinyal Multi-Pair (XAUUSD + 9 Forex)
 * ============================================================
 * Mengevaluasi konfluensi 10 instrumen (XAUUSD + 9 Pair Forex) setiap 15 menit
 * pada hari kerja (Senin–Jumat), zona waktu Asia/Jakarta:
 *
 *   • 06:00–22:00 WIB : Aktif untuk pair Asia/JPY (AUDUSD, NZDUSD, USDJPY,
 *                       EURJPY, GBPJPY, AUDJPY) di skor normal (5).
 *   • 07:00–22:00 WIB : Aktif untuk XAUUSD & pair Eropa (EURUSD, GBPUSD,
 *                       USDCHF), dengan pengetatan +1 skor selama Sesi Asia (<14:00 WIB).
 *   • Cluster Sniper  : 3 klaster (GOLD, USD_MAJORS, JPY_CROSSES) — maks 1 setup
 *                       skor tertinggi per klaster per slot, dan tahan bila klaster
 *                       sudah mencapai batas posisi OPEN (1 Gold, 2 Forex).
 *   • All-in-One      : Masuk ke GOLD_REPORT_CHAT_ID (atau FOREX_REPORT_CHAT_ID
 *                       bila di-override terpisah di masa depan).
 * ============================================================
 */

import admin from 'firebase-admin';
import * as telegramService from './telegramService.js';
import * as economicNewsService from './economicNewsService.js';
import { getBatchCandles, getLiveBrokerData, getCachedBrokerTickInfo } from './mt5BridgeService.js';
import goldAnalysisService from './goldAnalysisService.js';
import * as goldSignalService from './goldSignalService.js';
import { formatSignalCard, formatTpHitNotification } from './signalPresentationService.js';
import signalJournalService from './signalJournalService.js';
import mt5AutoExecutionService from './mt5AutoExecutionService.js';
import mt5OrderMonitorService from './mt5OrderMonitorService.js';
import secondaryAccountService from './secondaryAccountService.js';
import {
  acquireSlotLease,
  completeSlotLease,
  releaseSlotLease
} from '../core/slotLeaseManager.js';
import {
  isRolloverBlackoutWindow,
  isCmeMaintenanceGuardWindow
} from '../core/riskKernel.js';
import {
  calibrateBrokerUtcOffsetSeconds,
  normalizeCandlesToUtcClosedBars,
  buildPortfolioMarketSnapshot,
  assertSnapshotPurity
} from '../core/marketSnapshotBuilder.js';
import { evaluatePortfolioTick } from '../core/tradingEngineService.js';
import baselineStrategy from '../strategies/baseline/regimeAdaptive2026.strategy.js';
import {
  getMonitoredSymbolSpecs,
  getSymbolSpec,
  getInstrumentSpec,
  normalizeBaseSymbol,
  roundPrice,
  priceDiffToPips
} from '../config/symbolSpecs.js';
import {
  createStrategyRegistry,
  ensureBaselineShadowMirror
} from '../evolution/strategyRegistry.js';
import {
  createShadowLedger,
  evaluateShadowCandidatesOnSnapshot,
  DEFAULT_SHADOW_TIMEOUT_MS
} from '../evolution/shadowModeRunner.js';
import {
  isPhase5CanaryEnabled,
  evaluateLiveWithCanaryRouting
} from '../canary/liveCanaryRouter.js';
import { DEFAULT_PHASE5_STATE_PATH } from '../canary/liveCanaryWatchdog.js';
import { DEFAULT_PHASE5_AUDIT_LOG_PATH } from '../canary/phase5ApprovalGate.js';
import logger from '../utils/logger.js';

const TIMEZONE = 'Asia/Jakarta';
const STATE_COLLECTION = 'founder_gold_report_scheduler';
const STATE_DOC = 'last_sent';
const LEGACY_SIGNAL_DOC = 'last_signal';
const TICK_MS = 60 * 1000;

const EVAL_INTERVAL_MINUTES = 15;
const TRIGGER_WINDOW_MINUTES = 4;
const BAR_COUNT = 500;

let timer = null;
let isRunning = false;
let isSending = false;
let lastSentSlot = null;
let lastResult = null;
const lastSignalBySymbolCache = new Map();
let phase4ShadowRuntime = null;
let pendingPhase4ShadowPromise = null;

/**
 * Waits briefly (bounded by `timeoutMs`) for any in-flight post-live Shadow
 * evaluation to flush to Firestore BEFORE Cloud Run closes `/cron/tick` and
 * throttles CPU. Strictly called AFTER live execution finishes; never throws.
 */
export async function flushPendingPhase4Shadow({ timeoutMs = 3500 } = {}) {
  const pending = pendingPhase4ShadowPromise;
  if (!pending) return { flushed: true, hadPending: false };
  try {
    await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(resolve, timeoutMs))
    ]);
    return { flushed: true, hadPending: true };
  } catch {
    return { flushed: false, hadPending: true };
  }
}

async function getOrInitPhase4ShadowRuntime() {
  if (phase4ShadowRuntime) return phase4ShadowRuntime;
  const hasFirestore = Boolean(admin.apps?.length);
  const registryMode = process.env.PHASE4_REGISTRY_MODE || (hasFirestore ? 'firestore' : 'file');
  const registryFile = process.env.PHASE4_REGISTRY_PATH || 'data/evolution_registry.json';
  const ledgerFile = process.env.PHASE4_SHADOW_LEDGER_PATH || 'data/shadow_trades_ledger.json';
  const registry = createStrategyRegistry({ mode: registryMode, filePath: registryFile });
  const ledger = createShadowLedger({ mode: registryMode, filePath: ledgerFile });
  if (registryMode === 'firestore') {
    await registry.hydrateFromFirestoreIfNeeded();
    await ledger.hydrateFromFirestoreIfNeeded();
  }
  await ensureBaselineShadowMirror(registry);
  phase4ShadowRuntime = { registry, ledger, mode: registryMode };
  return phase4ShadowRuntime;
}

/**
 * Extracts a sanitized `{ [baseSymbol]: { bid, ask } }` quote map from a live
 * MT5 tick object (`getCachedBrokerTickInfo()` or `getLiveBrokerData().tick`).
 * Strictly rejects closed-market fallback ticks (`LAST_M1_CLOSE`) and invalid prices.
 */
export function extractLiveQuotesFromTickInfo(tickInfo) {
  const quotes = {};
  if (!tickInfo || typeof tickInfo !== 'object') return quotes;
  if (tickInfo.source && tickInfo.source !== 'LIVE_TICK') return quotes;
  const bid = Number(tickInfo.bid);
  const ask = Number(tickInfo.ask);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || !(bid > 0) || ask < bid) {
    return quotes;
  }
  const symKey = normalizeBaseSymbol(tickInfo.symbol || 'XAUUSD');
  quotes[symKey] = { bid, ask };
  return quotes;
}

function snapshotHasAnyValidReferenceQuote(snapshot) {
  for (const inst of Object.values(snapshot?.instruments || {})) {
    const rq = inst?.referenceQuote;
    if (rq && Number.isFinite(Number(rq.bid)) && Number.isFinite(Number(rq.ask)) && Number(rq.bid) > 0 && Number(rq.ask) >= Number(rq.bid)) {
      return true;
    }
  }
  return false;
}

/**
 * Purely returns a frozen clone of `snapshot` with sanitized `referenceQuote`
 * attached to any instrument currently missing one. Never mutates `closedCandles`
 * or strategy inputs; returns the original snapshot if no quotes apply.
 */
export function attachLiveQuotesToSnapshot(snapshot, quotesBySymbol = null) {
  if (!snapshot || !quotesBySymbol || typeof quotesBySymbol !== 'object') return snapshot;
  const keys = Object.keys(quotesBySymbol);
  if (!keys.length) return snapshot;

  let changed = false;
  const nextInstruments = {};
  for (const [sym, inst] of Object.entries(snapshot.instruments || {})) {
    const existing = inst?.referenceQuote;
    const hasExisting = Boolean(
      existing && Number.isFinite(Number(existing.bid)) && Number.isFinite(Number(existing.ask)) &&
      Number(existing.bid) > 0 && Number(existing.ask) >= Number(existing.bid)
    );
    const rawQuote = quotesBySymbol[sym] || quotesBySymbol[normalizeBaseSymbol(sym)] || null;
    if (!hasExisting && rawQuote && Number.isFinite(Number(rawQuote.bid)) && Number(rawQuote.bid) > 0) {
      const phys = getInstrumentSpec(sym);
      const bid = roundPrice(Number(rawQuote.bid), phys.digits);
      const ask = Number.isFinite(Number(rawQuote.ask)) && Number(rawQuote.ask) >= Number(rawQuote.bid)
        ? roundPrice(Number(rawQuote.ask), phys.digits)
        : bid;
      const spreadPips = Number.isFinite(Number(rawQuote.spreadPips))
        ? Number(rawQuote.spreadPips)
        : priceDiffToPips(Math.max(0, ask - bid), sym);
      nextInstruments[sym] = Object.freeze({
        ...inst,
        referenceQuote: Object.freeze({ bid, ask, spreadPips })
      });
      changed = true;
    } else {
      nextInstruments[sym] = inst;
    }
  }
  if (!changed) return snapshot;

  const hydrated = Object.freeze({
    ...snapshot,
    instruments: Object.freeze(nextInstruments)
  });
  assertSnapshotPurity(hydrated);
  return hydrated;
}

/**
 * Detached, non-blocking Phase 4B Shadow Mode dispatch hook.
 * Strictly guarded by `ENABLE_PHASE4_SHADOW_MODE === 'true'` (default false).
 * Invoked ONLY AFTER live signal evaluation & live MT5 order dispatch finish;
 * NEVER awaited on the live critical path (~0 ms live latency overhead).
 *
 * Parity contract: compares strategy-level live output (`liveRawIntents` from
 * `engineTick.rawIntents`, falling back to `liveWinners` for legacy callers)
 * 1:1 against Slot-1 Baseline Shadow Mirror's strategy-level output on the
 * exact same frozen causal snapshot.
 */
export function dispatchPhase4ShadowHook({
  snapshot,
  liveRawIntents = null,
  liveWinners = [],
  slot = '',
  envOverride = null,
  shadowRunnerFn = null,
  liveQuoteResolver = null,
  registryOverride = null,
  ledgerOverride = null
} = {}) {
  const flagRaw = envOverride !== null
    ? envOverride
    : process.env.ENABLE_PHASE4_SHADOW_MODE;
  const enabled = String(flagRaw || 'false').trim().toLowerCase() === 'true';
  if (!enabled) {
    return { dispatched: false, reason: 'SHADOW_MODE_DISABLED', slot };
  }
  if (!snapshot) {
    return { dispatched: false, reason: 'NO_SNAPSHOT', slot };
  }

  const paritySource = Array.isArray(liveRawIntents) ? liveRawIntents : (liveWinners || []);
  const liveIntents = paritySource.map((w) => ({
    symbol: w?.symbol || w?.plan?.symbol,
    direction: w?.direction || w?.plan?.direction
  })).filter((x) => x.symbol && x.direction);

  // Detached fire-and-forget microtask so live path NEVER awaits or catches shadow failures
  const shadowTask = Promise.resolve()
    .then(async () => {
      // Post-live quote hydration (0ms impact on live execution):
      // On Cloud Run scale-to-zero cold starts, /cron/tick runs riskSentinelService's
      // getLiveBrokerData() in parallel with getBatchCandles(), so cachedBridgeData
      // may finish ~200ms after snapshot creation. Coalesce onto the in-flight
      // getLiveBrokerData(false) cache here strictly AFTER live execution finishes.
      let shadowSnapshot = snapshot;
      if (!snapshotHasAnyValidReferenceQuote(shadowSnapshot)) {
        try {
          let hydratedQuotes = {};
          if (typeof liveQuoteResolver === 'function') {
            hydratedQuotes = (await liveQuoteResolver(shadowSnapshot)) || {};
          } else if (typeof shadowRunnerFn !== 'function') {
            hydratedQuotes = extractLiveQuotesFromTickInfo(getCachedBrokerTickInfo?.());
            if (!Object.keys(hydratedQuotes).length && process.env.VM_BRIDGE_URL) {
              const liveData = await Promise.race([
                getLiveBrokerData(false).catch(() => null),
                new Promise((resolve) => setTimeout(() => resolve(null), 2500))
              ]);
              hydratedQuotes = extractLiveQuotesFromTickInfo(liveData?.tick || getCachedBrokerTickInfo?.());
            }
          }
          if (hydratedQuotes && Object.keys(hydratedQuotes).length) {
            shadowSnapshot = attachLiveQuotesToSnapshot(shadowSnapshot, hydratedQuotes);
          }
        } catch { /* degraded quote handled gracefully by shadowModeRunner */ }
      }

      if (typeof shadowRunnerFn === 'function') {
        await shadowRunnerFn({ snapshot: shadowSnapshot, liveIntents, slot });
        return;
      }
      const rt = (registryOverride && ledgerOverride)
        ? { registry: registryOverride, ledger: ledgerOverride }
        : await getOrInitPhase4ShadowRuntime();
      const activeShadows = rt.registry.getActiveShadowStrategies();
      if (!activeShadows.length) return;

      const report = await evaluateShadowCandidatesOnSnapshot({
        snapshot: shadowSnapshot,
        activeShadows,
        ledger: rt.ledger,
        registry: rt.registry,
        liveIntents,
        timeoutMs: DEFAULT_SHADOW_TIMEOUT_MS
      });
      const degraded = report.results.some((r) => r.degradedQuoteBar);
      if (degraded) {
        logger.warn({ slot, evaluatedCount: report.evaluatedCount }, '[Phase4Shadow] Degraded live referenceQuote detected — shadow used typical fallback spread');
      }
      const quarantinedNow = report.results.filter((r) => r.health?.quarantined && !r.isBaselineMirror);
      if (quarantinedNow.length) {
        logger.error({ slot, quarantinedNow: quarantinedNow.map((q) => ({ key: q.strategyKey, reason: q.health?.reason })) }, '🚨 [Phase4Shadow] Challenger AUTO-QUARANTINED by Shadow Guardrails');
        try {
          const { formatHighPriorityShadowAlertHtml, resolveFounderTelegramChatIds } = await import('./shadowDailyDigestService.js');
          const chatIds = resolveFounderTelegramChatIds(process.env);
          const tokenOverride = process.env.GOLD_REPORT_BOT_TOKEN || undefined;
          for (const q of quarantinedNow) {
            const html = formatHighPriorityShadowAlertHtml({
              alertType: q.health?.reason || 'SHADOW_DD_CAP_BREACH',
              strategyKey: q.strategyKey,
              detail: q.health?.detail || 'Real-time Shadow Auto-Quarantine triggered'
            });
            for (const cid of chatIds) {
              await telegramService.sendTelegramMessage(cid, html, { parseMode: 'HTML', ...(tokenOverride ? { tokenOverride } : {}) });
            }
          }
        } catch (alertErr) {
          logger.warn({ err: alertErr?.message }, '[Phase4Shadow] Quarantine alert dispatch error swallowed');
        }
      }
      const failed = report.results.filter((r) => !r.ok);
      if (failed.length) {
        logger.warn({ slot, failed }, '[Phase4Shadow] One or more shadow candidates failed (isolated from live)');
      } else {
        logger.info({
          slot,
          mode: rt.mode || rt.registry?.mode || 'unknown',
          evaluatedCount: report.evaluatedCount,
          openedTotal: report.results.reduce((s, r) => s + Number(r.openedCount || 0), 0),
          closedTotal: report.results.reduce((s, r) => s + Number(r.closedCount || 0), 0)
        }, '🧪 [Phase4Shadow] Non-blocking shadow evaluation persisted cleanly');
      }
    })
    .catch((err) => {
      logger.warn(
        { slot, err: err?.message || String(err) },
        '[Phase4Shadow] Non-blocking shadow hook error swallowed (live unaffected)'
      );
    })
    .finally(() => {
      if (pendingPhase4ShadowPromise === shadowTask) {
        pendingPhase4ShadowPromise = null;
      }
    });

  pendingPhase4ShadowPromise = shadowTask;

  return { dispatched: true, nonBlocking: true, slot };
}

function parseChatIds(rawValue, varName) {
  const raw = String(rawValue || '').trim();
  if (raw.includes(',')) {
    logger.warn(
      `[GoldReport] ${varName} memuat koma. Pakai ";" sebagai pemisah — ` +
      'koma akan merusak penggabungan env vars.'
    );
  }
  return raw.split(';').map((id) => id.trim()).filter(Boolean);
}

/**
 * Konfigurasi jadwal dari environment (mendukung Gold + 9 Pair Forex).
 */
export function getScheduleConfig() {
  const fullHours = String(process.env.GOLD_REPORT_FULL_HOURS || '7;19')
    .split(';')
    .map((h) => Number(h.trim()))
    .filter((h) => Number.isInteger(h));

  const goldChatIds = parseChatIds(process.env.GOLD_REPORT_CHAT_ID, 'GOLD_REPORT_CHAT_ID');
  const explicitForexChatIds = parseChatIds(process.env.FOREX_REPORT_CHAT_ID, 'FOREX_REPORT_CHAT_ID');
  // Default All-in-One: bila FOREX_REPORT_CHAT_ID kosong, kirim ke GOLD_REPORT_CHAT_ID
  const forexChatIds = explicitForexChatIds.length ? explicitForexChatIds : goldChatIds;

  const monitoredSpecs = getMonitoredSymbolSpecs();
  const hasForex = monitoredSpecs.some((s) => s.isForex);
  const goldEnabled = String(process.env.GOLD_REPORT_ENABLED || 'true').toLowerCase() !== 'false';
  const nasdaqEnabled = String(process.env.NASDAQ_REPORT_ENABLED || 'true').toLowerCase() !== 'false';
  const forexEnabled = String(process.env.FOREX_REPORT_ENABLED || 'true').toLowerCase() !== 'false';

  const baseStartHour = Number(process.env.GOLD_REPORT_START_HOUR || 7);
  const rawGoldEnd = process.env.GOLD_REPORT_END_HOUR !== undefined && process.env.GOLD_REPORT_END_HOUR !== ''
    ? Number(process.env.GOLD_REPORT_END_HOUR)
    : 2;
  const goldEndHour = Number.isFinite(rawGoldEnd) ? rawGoldEnd : 2;

  const rawForexEnd = process.env.FOREX_REPORT_END_HOUR !== undefined && process.env.FOREX_REPORT_END_HOUR !== ''
    ? Number(process.env.FOREX_REPORT_END_HOUR)
    : (goldEndHour >= baseStartHour ? goldEndHour : 1);
  const forexEndHour = Number.isFinite(rawForexEnd) ? rawForexEnd : 1;

  const monitor24h = String(process.env.MT5_TP_MONITOR_24H || 'true').toLowerCase() !== 'false';

  // Bila ada pair Asia/JPY yang mulai jam 06:00 WIB, majukan jendela penjadwal ke 06:00 WIB
  const earliestSymbolHour = monitoredSpecs.length
    ? Math.min(...monitoredSpecs.map((s) => Number(s.asiaStartHour ?? baseStartHour)))
    : baseStartHour;
  const effectiveStartHour = hasForex ? Math.min(baseStartHour, earliestSymbolHour) : baseStartHour;

  return {
    chatIds: goldChatIds,
    forexChatIds,
    chatId: goldChatIds[0] || '',
    enabled: (goldEnabled || nasdaqEnabled || forexEnabled) && monitoredSpecs.length > 0,
    goldEnabled,
    nasdaqEnabled,
    forexEnabled,
    monitoredSymbols: monitoredSpecs.map((s) => s.symbol),
    minScore: goldSignalService.getSignalConfig().minScore,
    startHour: effectiveStartHour,
    goldStartHour: baseStartHour,
    endHour: goldEndHour,
    forexEndHour,
    monitor24h,
    fullHours
  };
}

/**
 * Memeriksa apakah jam `hour` berada dalam rentang `[startHour, endHour]`,
 * mendukung penuh jendela lintas tengah malam (mis. `07:00 s/d 02:00 WIB` atau `06:00 s/d 01:00 WIB`).
 */
export function isHourInWindow(hour, startHour, endHour) {
  const h = Number(hour);
  if (!Number.isFinite(h) || h < 0 || h > 23) return false;
  if (startHour <= endHour) {
    return h >= startHour && h <= endHour;
  }
  return h >= startHour || h <= endHour;
}

/**
 * Menyaring instrumen mana saja yang jatuh tempo dievaluasi untuk ENTRY BARU pada slot 15-menit ini
 * menurut arsitektur Dual-Gear Hybrid & Jadwal Institusional Lintas Tengah Malam:
 *   • Gold & Nasdaq (`M15`) : 07:00 WIB – 02:00 WIB dini hari (tiap 15m; berhenti tepat di 02:00)
 *   • 9 Pair Forex  (`H1`)  : 06:00/07:00 WIB – 01:00 WIB dini hari (tiap pergantian jam bulat `:00`)
 *   • Senin < 06:00 WIB & Sabtu/Minggu : 0 entry baru (hanya pantauan TP posisi aktif).
 */
export function getSpecsDueForSlot(t, config = getScheduleConfig(), options = {}) {
  const { forceAllGears = false } = options;
  if (!forceAllGears && t?.weekday) {
    if (t.weekday === 'Sat' || t.weekday === 'Sun') return [];
    if (t.weekday === 'Mon' && Number(t.hour) < config.startHour) return [];
  }

  const eligibleForHour = getEligibleSpecsForHour(t?.hour, config, t?.weekday);
  if (!eligibleForHour.length) return [];

  const quarter = Math.floor(Number(t?.minute || 0) / EVAL_INTERVAL_MINUTES) * EVAL_INTERVAL_MINUTES;
  const isTopOfHour = quarter === 0;

  return eligibleForHour.filter((spec) => {
    const pairEnd = spec.isForex ? (config.forexEndHour ?? config.endHour) : config.endHour;
    const pairStart = spec.isForex
      ? (spec.asiaStartHour >= 7 ? Math.max(config.goldStartHour, spec.asiaStartHour) : Math.min(config.goldStartHour, Number(spec.asiaStartHour ?? config.goldStartHour)))
      : config.goldStartHour;

    // Pada jam penutupan lintas tengah malam (mis. jam 02:00 WIB), evaluasi terakhir adalah slot :00
    // (02:15, 02:30, 02:45 beralih ke mode pantauan TP saja)
    if (!forceAllGears && pairEnd < pairStart && Number(t?.hour) === pairEnd && !isTopOfHour) {
      return false;
    }

    const tf = String(spec.signalTimeframe || 'M15').toUpperCase();
    if (tf === 'H1' && !isTopOfHour && !forceAllGears) {
      return false;
    }
    return true;
  });
}

export function getEligibleSpecsForHour(hourWib, config = getScheduleConfig(), weekday = null) {
  const h = Number(hourWib);
  if (!Number.isFinite(h) || h < 0 || h > 23) return [];
  if (weekday === 'Sat' || weekday === 'Sun') return [];
  if (weekday === 'Mon' && h < config.startHour) return [];

  return getMonitoredSymbolSpecs().filter((spec) => {
    const startH = (spec.isGold || spec.isIndex)
      ? config.goldStartHour
      : Math.min(config.goldStartHour, Number(spec.asiaStartHour ?? config.goldStartHour));
    // Khusus pair Eropa/Gold/Nasdaq yang asiaStartHour=7, hormati startHour >= 7
    const pairStart = spec.asiaStartHour >= 7 ? Math.max(config.goldStartHour, spec.asiaStartHour) : startH;
    const pairEnd = spec.isForex ? (config.forexEndHour ?? config.endHour) : config.endHour;
    return isHourInWindow(h, pairStart, pairEnd);
  });
}

export function nowInJakarta() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false
  }).formatToParts(new Date());

  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    weekday: get('weekday')
  };
}

function isWeekday(weekday) {
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
}

function slotKey(t) {
  const quarter = Math.floor(t.minute / EVAL_INTERVAL_MINUTES) * EVAL_INTERVAL_MINUTES;
  return `${t.year}-${t.month}-${t.day}T${String(t.hour).padStart(2, '0')}:${String(quarter).padStart(2, '0')}`;
}

export function decideTick(t, config) {
  const baseMode = config.fullHours.includes(t.hour) ? 'FULL' : 'TECHNICAL';
  const slot = slotKey(t);

  if (!config.enabled) return { send: false, reason: 'DISABLED', mode: baseMode, slot };
  if (!config.chatIds?.length && !config.forexChatIds?.length) {
    return { send: false, reason: 'NO_CHAT_ID', mode: baseMode, slot };
  }

  // Minggu penuh & Sabtu >= 05:00 WIB (setelah Wall Street tutup subuh) = pasar akhir pekan tutup
  const isSatOvernightMonitor = t.weekday === 'Sat' && t.hour < 5 && config.monitor24h !== false;
  if (!isWeekday(t.weekday) && !isSatOvernightMonitor) {
    return { send: false, reason: 'WEEKEND', mode: baseMode, slot };
  }

  // Senin dini hari sebelum sesi Tokyo buka (00:00 - 05:59 WIB) belum ada sesi pasar berjalan
  if (t.weekday === 'Mon' && t.hour < config.startHour) {
    return { send: false, reason: 'OUTSIDE_WINDOW', mode: baseMode, slot };
  }

  const inEntryWindow = !isSatOvernightMonitor && isHourInWindow(t.hour, config.startHour, config.endHour);
  if (!inEntryWindow && config.monitor24h === false) {
    return { send: false, reason: 'OUTSIDE_WINDOW', mode: baseMode, slot };
  }

  if (t.minute % EVAL_INTERVAL_MINUTES > TRIGGER_WINDOW_MINUTES) {
    return { send: false, reason: 'NOT_TOP_OF_SLOT', mode: baseMode, slot };
  }

  const effectiveMode = inEntryWindow ? baseMode : 'MONITOR_ONLY';
  return { send: true, reason: 'DUE', mode: effectiveMode, slot };
}

function getDb() {
  try {
    if (admin.apps && admin.apps.length > 0) return admin.firestore();
  } catch (err) {
    logger.warn(`[GoldReport] Firestore tidak tersedia: ${err.message}`);
  }
  return null;
}

async function readLastSentSlot() {
  if (lastSentSlot) return lastSentSlot;
  const db = getDb();
  if (!db) return null;

  try {
    const doc = await db.collection(STATE_COLLECTION).doc(STATE_DOC).get();
    if (doc.exists) {
      lastSentSlot = doc.data()?.slot || null;
    }
  } catch (err) {
    logger.warn(`[GoldReport] Gagal membaca state scheduler: ${err.message}`);
  }
  return lastSentSlot;
}

async function markSlotSent(slot, mode) {
  lastSentSlot = slot;
  const db = getDb();
  if (!db) return;

  try {
    await db.collection(STATE_COLLECTION).doc(STATE_DOC).set({
      slot,
      mode,
      sentAt: new Date().toISOString()
    });
  } catch (err) {
    logger.warn(`[GoldReport] Gagal menyimpan state scheduler: ${err.message}`);
  }
}

function signalDocIdFor(symbol) {
  return `last_signal_${normalizeBaseSymbol(symbol || 'XAUUSD')}`;
}

/**
 * Membaca sinyal terakhir per simbol dari Firestore.
 * Untuk XAUUSD, bila dokumen baru `last_signal_XAUUSD` belum ada, otomatis
 * membaca dokumen warisan `last_signal` agar posisi emas yang sedang aktif tidak terputus.
 */
async function readLastSignal(symbol = 'XAUUSD') {
  const base = normalizeBaseSymbol(symbol);
  if (lastSignalBySymbolCache.has(base)) {
    return lastSignalBySymbolCache.get(base);
  }

  const db = getDb();
  if (!db) return null;

  try {
    const doc = await db.collection(STATE_COLLECTION).doc(signalDocIdFor(base)).get();
    if (doc.exists) {
      const val = doc.data() || null;
      lastSignalBySymbolCache.set(base, val);
      return val;
    }
    if (base === 'XAUUSD') {
      const legacy = await db.collection(STATE_COLLECTION).doc(LEGACY_SIGNAL_DOC).get();
      const val = legacy.exists ? (legacy.data() || null) : null;
      lastSignalBySymbolCache.set(base, val);
      return val;
    }
    lastSignalBySymbolCache.set(base, null);
    return null;
  } catch (err) {
    logger.warn(`[GoldReport] Gagal membaca sinyal terakhir ${base}: ${err.message}`);
    return null;
  }
}

async function markSignalReleased(plan, slot, context = {}) {
  const base = normalizeBaseSymbol(plan.symbol || 'XAUUSD');
  const record = {
    symbol: base,
    direction: plan.direction,
    entry: plan.entry,
    stopLoss: plan.stopLoss,
    takeProfits: plan.takeProfits,
    releasedAt: new Date().toISOString(),
    slot
  };

  const journalId = await signalJournalService.recordSignal({
    plan,
    analyses: context.analyses || [],
    slot,
    hourWib: context.hourWib ?? null,
    newsGuard: context.newsGuard || null,
    dataSource: context.dataSource || null
  });

  lastSignalBySymbolCache.set(base, record);

  const db = getDb();
  if (!db) return journalId;

  try {
    await db.collection(STATE_COLLECTION).doc(signalDocIdFor(base)).set(record);
    if (base === 'XAUUSD') {
      await db.collection(STATE_COLLECTION).doc(LEGACY_SIGNAL_DOC).set(record);
    }
  } catch (err) {
    logger.error(`[GoldReport] Sinyal ${base} terkirim tapi state GAGAL disimpan: ${err.message}`);
  }
  return journalId;
}

function buildTimeLabel(t) {
  const jam = `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')} WIB`;
  return `${jam} • ${t.day}/${t.month}/${t.year}`;
}

async function deliverTo(chatId, messages) {
  const tokenOverride = process.env.GOLD_REPORT_BOT_TOKEN || undefined;
  const sendOpts = tokenOverride ? { tokenOverride } : {};
  const rawId = telegramService.resolveActiveChatId(chatId);
  // Resolusi otomatis ID Telegram Web K (#-4442843454 -> -1004442843454), sementara
  // migrasi Basic Group -> Supergroup (ID baru) ditangani langsung oleh telegramService via migrate_to_chat_id.
  const candidateIds = /^-\d{6,12}$/.test(rawId) && !rawId.startsWith('-100')
    ? [rawId, `-100${rawId.slice(1)}`]
    : [rawId];

  let resolvedTarget = candidateIds[0];
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    let sentOk = false;
    const errorNotes = [];

    const tryList = idx === 0 ? candidateIds : [telegramService.resolveActiveChatId(resolvedTarget)];
    for (const cid of tryList) {
      const res = await telegramService.sendTelegramMessage(cid, msg.text, { ...sendOpts, ...msg.extra });
      if (res?.success) {
        resolvedTarget = res.resolvedChatId || telegramService.resolveActiveChatId(cid);
        sentOk = true;
        break;
      }
      errorNotes.push(`${cid}: ${res?.detail || 'alasan tidak diketahui'}`);
    }

    if (!sentOk) {
      throw new Error(`Telegram menolak kiriman (${errorNotes.join(' | ')})`);
    }
  }
}

/**
 * Mengirimkan notifikasi otomatis ke channel Investor & Admin saat setup aktif
 * menyentuh TP1 (Breakeven 0.8R), TP2 (1.8R), atau TP3 (3.0R).
 */
export async function broadcastTpMilestones(milestones = [], investorChatIds = [], forexInvestorChatIds = null) {
  if (!Array.isArray(milestones) || !milestones.length) return 0;

  const adminChatIds = parseChatIds(process.env.FOUNDER_ADMIN_CHAT_ID, 'FOUNDER_ADMIN_CHAT_ID');

  let sentCount = 0;
  for (const m of milestones) {
    const spec = getSymbolSpec(m.signal?.symbol || 'XAUUSD');
    const channelTargets = spec.isForex && Array.isArray(forexInvestorChatIds) && forexInvestorChatIds.length
      ? forexInvestorChatIds
      : (investorChatIds || []);
    const allTargets = Array.from(new Set([...channelTargets, ...adminChatIds].filter(Boolean)));
    if (!allTargets.length) continue;

    const text = formatTpHitNotification(m.signal, m.tpLevel);
    for (const chatId of allTargets) {
      try {
        await deliverTo(chatId, [{ text, extra: {} }]);
        sentCount++;
      } catch (err) {
        logger.warn(`[GoldReport] Notifikasi TP${m.tpLevel} ${spec.symbol} ke ${chatId} gagal: ${err.message}`);
      }
    }
    // Pilar B3: kelola Partial Close 40%/30% & Ratchet Stop otomatis di akun Master MT5 bila saklar diaktifkan
    if (m.tpLevel === 1 || m.tpLevel === 2) {
      try {
        await mt5AutoExecutionService.manageMilestoneOnMt5(m.signal, m.tpLevel);
      } catch (execErr) {
        logger.warn(`[MT5AutoExec] Milestone TP${m.tpLevel} ${spec.symbol} gagal diproses: ${execErr.message}`);
      }
      // Akun kedua: hanya posisi AI yang tiketnya tercatat untuk sinyal ini.
      try {
        await secondaryAccountService.manageMilestoneOnSecondary(m.signal, m.tpLevel);
      } catch (acc2Err) {
        logger.warn(`[Acc2] Milestone TP${m.tpLevel} ${spec.symbol} gagal diproses: ${acc2Err.message}`);
      }
    }
    logger.info(`🎯 [GoldReport] Live Auto-Update TP${m.tpLevel} (${spec.symbol} ${m.signal?.direction} @ ${m.signal?.entry}) disiarkan ke ${allTargets.length} channel.`);
  }
  return sentCount;
}

/**
 * Mengevaluasi seluruh simbol yang aktif pada jam ini (XAUUSD + 9 Forex),
 * menyaring pemenang per klaster lewat Cluster Sniper, memperbarui MFE/MAE & TP
 * sinyal berjalan, dan menyiarkan pemenang yang layak ke channel tujuan.
 */
async function evaluateAndDeliverMultiPair(config, t, slot, options = {}) {
  const { forceAllGears = false } = options;
  const dateKey = `${t.year}-${t.month}-${t.day}`;
  const eligibleSpecs = getSpecsDueForSlot(t, config, { forceAllGears });
  const openSignalsBefore = await signalJournalService.listOpenSignals();

  // Dual-Gear Fetch:
  //   • M15 ditarik untuk instrumen Gear-1 (XAUUSD) + seluruh simbol yang sedang punya posisi OPEN
  //     (sehingga pantauan TP1/TP2/TP3 Forex H1 pun tetap real-time setiap 15 menit!)
  //   • H1 ditarik khusus untuk instrumen Gear-2 (9 Pair Forex) pada pergantian jam bulat (:00)
  const m15SymbolsToFetch = Array.from(new Set([
    ...eligibleSpecs.filter((s) => (s.signalTimeframe || 'M15') === 'M15').map((s) => s.symbol),
    ...openSignalsBefore.map((s) => normalizeBaseSymbol(s.symbol || 'XAUUSD'))
  ]));
  const h1SymbolsToFetch = Array.from(new Set(
    eligibleSpecs.filter((s) => s.signalTimeframe === 'H1').map((s) => s.symbol)
  ));

  const m15CandlesMap = m15SymbolsToFetch.length
    ? await getBatchCandles(m15SymbolsToFetch, 'M15', BAR_COUNT, true)
    : new Map();
  const h1CandlesMap = h1SymbolsToFetch.length
    ? await getBatchCandles(h1SymbolsToFetch, 'H1', BAR_COUNT, true)
    : new Map();

  // 0. Calibrate MT5 broker timezone offset (GMT+2 winter / GMT+3 summer -> true UTC)
  const nowRef = new Date();
  const cachedTick = getCachedBrokerTickInfo();
  let sampleLiveM15BarTime = null;
  for (const data of m15CandlesMap.values()) {
    if (data?.source === 'MT5_LIVE' && Array.isArray(data.candles) && data.candles.length) {
      sampleLiveM15BarTime = data.candles[data.candles.length - 1].time;
      break;
    }
  }
  // If `tick.time` came from Python `datetime.fromtimestamp()` ("YYYY.MM.DD HH:MM:SS"),
  // compare it against Python `account.timestamp` (`datetime.now().isoformat()`) so any
  // Windows VPS OS timezone cancels out algebraically, isolating pure MT5 broker offset!
  const isVpsLocalTickStr = typeof cachedTick?.tickTime === 'string' && /^\d{4}\.\d{2}\.\d{2}/.test(cachedTick.tickTime);
  const canUseTickCal = cachedTick?.source === 'LIVE_TICK' && (!isVpsLocalTickStr || Boolean(cachedTick.accountTimestamp));
  const tzCalibration = calibrateBrokerUtcOffsetSeconds({
    brokerTickIso: canUseTickCal ? cachedTick.tickTime : null,
    brokerTickReferenceIso: canUseTickCal && isVpsLocalTickStr
      ? `${cachedTick.accountTimestamp.slice(0, 19)}Z`
      : (canUseTickCal ? cachedTick.fetchedAtIso : null),
    latestLiveM15BarTime: sampleLiveM15BarTime,
    realUtcNowMs: nowRef.getTime()
  });

  // Normalize M15 candles to true UTC (retaining forming bar ONLY for live TP/SL excursion tracking)
  const utcM15MonitoringMap = new Map();
  for (const [sym, data] of m15CandlesMap.entries()) {
    const utcBars = normalizeCandlesToUtcClosedBars(data?.candles || [], {
      offsetSeconds: tzCalibration.offsetSeconds,
      stripFormingBar: false
    });
    utcM15MonitoringMap.set(sym, { ...data, candles: utcBars });
  }

  // 1. Perbarui seluruh sinyal yang sedang OPEN lebih dulu memakai presisi M15 UTC (agar TP1/2/3 & engineMilestones akurat!)
  let openSignals = openSignalsBefore;
  try {
    if (utcM15MonitoringMap.size > 0) {
      const updateRes = await signalJournalService.updateOpenSignals(utcM15MonitoringMap);
      if (updateRes?.milestones?.length) {
        await broadcastTpMilestones(updateRes.milestones, config.chatIds, config.forexChatIds);
      }
      if (updateRes?.engineMilestones?.length) {
        for (const em of updateRes.engineMilestones) {
          await mt5AutoExecutionService.manageMilestoneOnMt5(em.signal, em.tpLevel, { mfeR: em.mfeR }).catch((eErr) => {
            logger.warn(`[MT5AutoExec] Engine ratchet ${em.tpLevel} (${em.signal?.symbol}) gagal: ${eErr.message}`);
          });
          await secondaryAccountService.manageMilestoneOnSecondary(em.signal, em.tpLevel, { mfeR: em.mfeR }).catch((eErr) => {
            logger.warn(`[Acc2] Engine ratchet ${em.tpLevel} (${em.signal?.symbol}) gagal: ${eErr.message}`);
          });
        }
      }
      if (updateRes?.ditutup > 0) {
        openSignals = await signalJournalService.listOpenSignals();
      }
    }
  } catch (err) {
    logger.warn(`[GoldReport] Pembaruan jurnal setup berjalan gagal: ${err.message}`);
  }

  // 1b. Edge-Case #4b: Proteksi Posisi Belum Breakeven menjelang Penutupan Akhir Pekan (Sabtu < 03:30 WIB)
  if (t.weekday === 'Sat') {
    await mt5AutoExecutionService.enforceWeekendGapProtectionOnMt5().catch((wkErr) => {
      logger.warn(`[GoldReport] Proteksi akhir pekan Sabtu dini hari gagal: ${wkErr.message}`);
    });
    await secondaryAccountService.enforceWeekendOnSecondary().catch((wkErr) => {
      logger.warn(`[Acc2] Proteksi akhir pekan akun kedua gagal: ${wkErr.message}`);
    });
  }

  // 1c. Edge-Case #2 & #4a: Saring instrumen yang berada di jendela Rollover 04:50–05:10 WIB atau CME Maintenance Halt
  const rolloverCheck = isRolloverBlackoutWindow(nowRef);
  const preFilteredSpecs = [];
  for (const sp of eligibleSpecs) {
    if (!forceAllGears && rolloverCheck.blocked) {
      await signalJournalService.recordGateOutcome(dateKey, rolloverCheck.reason, false, sp.symbol);
      continue;
    }
    const cmeCheck = isCmeMaintenanceGuardWindow(nowRef, sp.symbol, sp.signalTimeframe);
    if (!forceAllGears && cmeCheck.blocked) {
      await signalJournalService.recordGateOutcome(dateKey, cmeCheck.reason, false, sp.symbol);
      continue;
    }
    preFilteredSpecs.push(sp);
  }

  if (!preFilteredSpecs.length) {
    return {
      success: true,
      released: false,
      releasedCount: 0,
      evaluatedCount: 0,
      reason: rolloverCheck.blocked ? rolloverCheck.reason : (eligibleSpecs.length ? 'CME_MAINTENANCE_GUARD' : 'WAITING_NEXT_GEAR_SLOT'),
      detail: `Slot ${slot}: pantauan TP selesai (${openSignalsBefore.length} OPEN); rilis baru ditahan jendela sesi/pemeliharaan.`,
      evaluations: {}
    };
  }

  // 2. Baca status kalender Forex Factory SEKALI untuk seluruh instrumen yang jatuh tempo
  let sharedShield = null;
  try {
    sharedShield = await economicNewsService.getVolatilityShieldStatus();
  } catch (err) {
    logger.warn(`[GoldReport] Pembacaan kalender bersama gagal: ${err.message}`);
  }

  // 3. Build deeply frozen causal UTC MarketSnapshot -> Delegate to TradingEngineService (StrategyContract v1)
  const candlesBySymbol = {};
  const timeframesBySymbol = {};
  const lastSignalsBySymbol = {};
  const resolutionCandlesBySymbol = {};

  for (const spec of preFilteredSpecs) {
    const signalTf = spec.signalTimeframe || 'M15';
    const prefetched = signalTf === 'H1'
      ? (h1CandlesMap.get(spec.symbol) || null)
      : (m15CandlesMap.get(spec.symbol) || null);
    candlesBySymbol[spec.symbol] = prefetched || {
      symbol: spec.brokerSymbol,
      timeframe: signalTf,
      source: 'UNAVAILABLE',
      candles: []
    };
    timeframesBySymbol[spec.symbol] = signalTf;
    lastSignalsBySymbol[spec.symbol] = await readLastSignal(spec.symbol);
    const utcResM15 = utcM15MonitoringMap.get(spec.symbol)?.candles;
    if (Array.isArray(utcResM15) && utcResM15.length) {
      resolutionCandlesBySymbol[spec.symbol] = utcResM15;
    }
  }

  // Optional live reference quotes for Shadow Mode live spread capture (strictly read-only, non-throwing)
  let quotesBySymbol = {};
  try {
    quotesBySymbol = extractLiveQuotesFromTickInfo(getCachedBrokerTickInfo?.());
  } catch { /* degraded quote handled gracefully in Shadow Mode */ }

  const snapshot = buildPortfolioMarketSnapshot({
    slotUtcIso: nowRef.toISOString(),
    candlesBySymbol,
    timeframesBySymbol,
    dueSymbols: preFilteredSpecs.map((s) => s.symbol),
    quotesBySymbol: Object.keys(quotesBySymbol).length ? quotesBySymbol : null,
    brokerOffsetSeconds: tzCalibration.offsetSeconds,
    realUtcNowMs: nowRef.getTime(),
    stripFormingBar: true,
    enforceSlotCausality: true,
    maType: process.env.GOLD_MA_TYPE || 'EMA',
    baseMinScore: config.minScore
  });

  let engineTick;
  if (isPhase5CanaryEnabled(process.env)) {
    const registryMode = process.env.PHASE4_REGISTRY_MODE || (admin.apps?.length ? 'firestore' : 'file');
    const registryFile = process.env.PHASE4_REGISTRY_PATH || 'data/evolution_registry.json';
    const canaryRegistry = createStrategyRegistry({ mode: registryMode, filePath: registryFile });
    if (registryMode === 'firestore') {
      await canaryRegistry.hydrateFromFirestoreIfNeeded().catch(() => {});
    }
    const canaryStatePath = process.env.PHASE5_CANARY_STATE_PATH || DEFAULT_PHASE5_STATE_PATH;
    const canaryAuditPath = process.env.PHASE5_CANARY_AUDIT_LOG_PATH || DEFAULT_PHASE5_AUDIT_LOG_PATH;

    const routed = await evaluateLiveWithCanaryRouting({
      snapshot,
      registry: canaryRegistry,
      env: process.env,
      statePath: canaryStatePath,
      auditLogPath: canaryAuditPath,
      nowUtc: nowRef.toISOString()
    });

    if (routed.fallbackTriggered) {
      logger.error(
        { route: routed.route, reason: routed.reason, failedCanary: routed.failedCanaryStrategyId },
        '🚨 [Phase5Canary] Fail-closed atomic rollback executed; falling back to locked Gen-0 Baseline on same tick'
      );
    }

    if (routed.route === 'PHASE5_LIVE_CANARY' || routed.route === 'CANARY_SYMBOL_EXCLUDED') {
      const [cid, cver] = String(routed.strategyId || 'canary@1.0.0').split('@');
      engineTick = evaluatePortfolioTick({
        strategyModule: baselineStrategy,
        snapshot,
        lastSignalsBySymbol,
        resolutionCandlesBySymbol,
        openSignals,
        newsShield: sharedShield,
        requireLiveDataSource: true,
        precomputedIntents: [...routed.intents],
        strategyMetaOverride: { id: cid, version: cver || '1.0.0' },
        executionRouteMeta: {
          route: routed.route,
          strategyId: routed.strategyId,
          sourceSha256: routed.sourceSha256,
          deploymentScenarioId: routed.deploymentScenarioId,
          excludedSymbols: [...(routed.excludedSymbols || [])]
        }
      });
    } else {
      engineTick = evaluatePortfolioTick({
        strategyModule: baselineStrategy,
        snapshot,
        lastSignalsBySymbol,
        resolutionCandlesBySymbol,
        openSignals,
        newsShield: sharedShield,
        requireLiveDataSource: true,
        executionRouteMeta: {
          route: routed.route,
          reason: routed.reason,
          fallbackTriggered: Boolean(routed.fallbackTriggered)
        }
      });
    }
  } else {
    engineTick = evaluatePortfolioTick({
      strategyModule: baselineStrategy,
      snapshot,
      lastSignalsBySymbol,
      resolutionCandlesBySymbol,
      openSignals,
      newsShield: sharedShield,
      requireLiveDataSource: true
    });
  }

  const { rawIntents = [], winners, suppressed, rejectedBySymbol } = engineTick;
  const evaluationsSummary = { ...rejectedBySymbol };

  // Record every rejected / suppressed gate outcome to journal telemetry
  for (const [sym, info] of Object.entries(rejectedBySymbol)) {
    await signalJournalService.recordGateOutcome(dateKey, info.reason || 'TIDAK_DIEVALUASI', false, sym);
  }
  for (const sup of suppressed) {
    logger.info(`🛡️ [ClusterSniper] ${sup.candidate.symbol} ditahan (${sup.reason}): ${sup.detail}`);
  }

  if (!winners.length) {
    const summaryText = Object.entries(evaluationsSummary)
      .map(([sym, v]) => `${sym}:${v.reason}`)
      .join(', ');
    logger.info(`🔇 [GoldReport] Slot ${slot} [${engineTick.strategyId}@${engineTick.strategyVersion}, UTC offset ${tzCalibration.offsetHours >= 0 ? '+' : ''}${tzCalibration.offsetHours}h]: 0 rilis dari ${eligibleSpecs.length} instrumen (${summaryText})`);
    dispatchPhase4ShadowHook({ snapshot, liveRawIntents: rawIntents, liveWinners: [], slot });
    return {
      success: true,
      released: false,
      releasedCount: 0,
      evaluatedCount: eligibleSpecs.length,
      reason: suppressed.length ? suppressed[0].reason : (Object.values(evaluationsSummary)[0]?.reason || 'BELUM_KONFIRM'),
      detail: summaryText,
      evaluations: evaluationsSummary
    };
  }

  // 5. Hanya untuk PEMENANG klaster: panggil TheFounderAI untuk 5 kalimat narasi & kirim ke channel!
  const releasedSignals = [];
  const deliveryErrors = [];

  for (const win of winners) {
    const spec = getSymbolSpec(win.symbol);
    const targetChats = spec.isForex ? config.forexChatIds : config.chatIds;

    const nar = await goldAnalysisService.generateSignalNarrative({
      symbol: spec.symbol,
      direction: win.plan.direction,
      analyses: win.analyses,
      plan: win.plan,
      livePrice: win.livePrice,
      dataSource: win.dataSource
    });

    const messages = [{
      text: formatSignalCard(win.plan, {
        livePrice: win.livePrice,
        waktu: buildTimeLabel(t),
        dataLive: win.dataSource === 'MT5_LIVE'
      }),
      extra: {}
    }];

    if (nar.narrative) {
      for (const part of goldAnalysisService.chunkText(nar.narrative)) {
        messages.push({ text: part, extra: { parseMode: null } });
      }
    }

    const targets = [];
    for (const chatId of targetChats) {
      try {
        await deliverTo(chatId, messages);
        targets.push({ chatId, success: true });
      } catch (err) {
        logger.error({ chatId, symbol: spec.symbol, err: err.message }, `[GoldReport] Pengiriman ${spec.symbol} ke ${chatId} gagal`);
        targets.push({ chatId, success: false, error: err.message });
      }
    }

    const delivered = targets.filter((x) => x.success).length;
    if (delivered === 0) {
      deliveryErrors.push(
        `Sinyal ${spec.symbol} ${win.plan.direction} gagal terkirim ke seluruh tujuan: ` +
        targets.map((x) => `${x.chatId} (${x.error})`).join('; ')
      );
      continue;
    }

    await signalJournalService.recordGateOutcome(dateKey, win.decision.reason, true, spec.symbol);
    const journalId = await markSignalReleased(win.plan, slot, {
      analyses: win.analyses || [],
      hourWib: t.hour,
      newsGuard: win.newsGuard || null,
      dataSource: win.dataSource || null
    });

    // Pilar B3: Eksekusi otomatis Non-Martingale Fixed-Risk pada akun Master MT5 (#39353843)
    try {
      const autoExecRes = await mt5AutoExecutionService.executeWinnerSignalOnMt5(win.plan, { slot });
      if (autoExecRes?.success && !autoExecRes.dryRun && autoExecRes.ticket) {
        if (journalId) {
          await signalJournalService.attachMt5Ticket(journalId, autoExecRes.ticket, autoExecRes.volume).catch(() => {});
        }
        // Segarkan data live MT5 & biarkan mt5OrderMonitorService mengirim 1 kartu ORDER OPENED bersih
        // ke grup TriveInvest-MT5-Live (-5447847188) sekaligus mencatat tiketnya agar tidak duplikat!
        const freshLive = await getLiveBrokerData(true).catch(() => null);
        if (freshLive?.account) {
          await mt5OrderMonitorService.checkAndNotifyAccountOrders({
            ...freshLive.account,
            status: 'CONNECTED',
            openPositions: freshLive.positions || [],
            tradeHistory: freshLive.deals || []
          }).catch(() => {});
        }
      }
      // Kirim log eksekusi teknis / alasan Safety Rail ke grup The Founder Admin (-5568396155)
      const adminSummary = mt5AutoExecutionService.formatAutoExecAdminSummary(autoExecRes);
      if (adminSummary) {
        const adminChats = parseChatIds(process.env.FOUNDER_ADMIN_CHAT_ID, 'FOUNDER_ADMIN_CHAT_ID');
        for (const admId of adminChats) {
          await deliverTo(admId, [{ text: adminSummary, extra: {} }]).catch(() => {});
        }
      }
    } catch (execErr) {
      logger.warn({ symbol: spec.symbol, err: execErr.message }, '[MT5AutoExec] Eksekusi otomatis dilewati karena error');
    }

    // Akun kedua: eksekusi AI independen, SETELAH akun utama selesai.
    try {
      await secondaryAccountService.executeSignalOnSecondary(win.plan, { slot, journalId });
    } catch (acc2Err) {
      logger.warn({ symbol: spec.symbol, err: acc2Err.message }, '[Acc2] Eksekusi AI akun kedua dilewati karena error');
    }

    const rInfo = {
      symbol: spec.symbol,
      cluster: spec.cluster,
      direction: win.plan.direction,
      entry: win.plan.entry,
      stopLoss: win.plan.stopLoss,
      riskLabel: win.plan.riskLabel,
      reason: win.decision.reason,
      delivered: `${delivered}/${targets.length}`,
      ...(nar.narrativeError ? { narrativeError: nar.narrativeError } : {})
    };
    releasedSignals.push(rInfo);
    evaluationsSummary[spec.symbol] = {
      released: true,
      reason: win.decision.reason,
      direction: win.plan.direction,
      entry: win.plan.entry
    };
  }

  if (!releasedSignals.length && deliveryErrors.length) {
    throw new Error(deliveryErrors.join(' | '));
  }

  // Phase 4B Non-Blocking Shadow Mode Hook (strictly AFTER live evaluation & live MT5 order dispatch)
  dispatchPhase4ShadowHook({ snapshot, liveRawIntents: rawIntents, liveWinners: winners, slot });

  const primary = releasedSignals[0];
  return {
    success: true,
    released: releasedSignals.length > 0,
    releasedCount: releasedSignals.length,
    evaluatedCount: eligibleSpecs.length,
    reason: primary?.reason || 'BELUM_KONFIRM',
    symbol: primary?.symbol,
    direction: primary?.direction,
    entry: primary?.entry,
    stopLoss: primary?.stopLoss,
    delivered: primary?.delivered,
    releasedSignals,
    evaluations: evaluationsSummary
  };
}

/**
 * Satu kali pemeriksaan jadwal. Diekspor agar bisa diuji langsung.
 */
export async function runSchedulerTick(options = {}) {
  const { force = false, ignoreMinuteWindow = false, dbOverride = undefined } = options;
  const config = getScheduleConfig();
  const t = nowInJakarta();
  const decision = decideTick(t, config);
  const slot = decision.slot;

  if (!config.chatIds.length && !config.forexChatIds.length) return { skipped: 'NO_CHAT_ID' };

  let leaseOwnerId = null;
  if (!force) {
    if (!decision.send && !(ignoreMinuteWindow && decision.reason === 'NOT_TOP_OF_SLOT')) {
      return { skipped: decision.reason, hour: t.hour, minute: t.minute };
    }
    const lease = await acquireSlotLease({
      collection: STATE_COLLECTION,
      docId: STATE_DOC,
      slot,
      dbOverride
    });
    if (!lease.acquired) {
      return { skipped: lease.reason === 'ALREADY_COMPLETED' ? 'ALREADY_SENT' : lease.reason, slot };
    }
    leaseOwnerId = lease.ownerId;
  }

  if (isSending) {
    if (!force && leaseOwnerId) {
      await releaseSlotLease({ collection: STATE_COLLECTION, docId: STATE_DOC, slot, ownerId: leaseOwnerId, dbOverride });
    }
    return { skipped: 'STILL_SENDING' };
  }

  isSending = true;

  try {
    logger.info(`🔎 [GoldReport] Mengevaluasi Dual-Gear Multi-Pair untuk slot ${slot}...`);
    const result = await evaluateAndDeliverMultiPair(config, t, slot, { forceAllGears: force });

    if (!force) {
      lastSentSlot = slot;
      await completeSlotLease({
        collection: STATE_COLLECTION,
        docId: STATE_DOC,
        slot,
        ownerId: leaseOwnerId,
        mode: result.released ? 'SIGNAL' : 'NO_SIGNAL',
        dbOverride
      });
    }

    lastResult = { ...result, slot, at: new Date().toISOString() };

    if (result.released) {
      for (const s of (result.releasedSignals || [])) {
        logger.info(
          `✅ [GoldReport] Sinyal ${s.symbol} ${s.direction} slot ${slot} terkirim ${s.delivered} ` +
          `(entry ${s.entry}, SL ${s.stopLoss}, risiko ${s.riskLabel}) — ${s.reason}.`
        );
      }
    }
    return lastResult;
  } catch (err) {
    if (!force && leaseOwnerId) {
      await releaseSlotLease({ collection: STATE_COLLECTION, docId: STATE_DOC, slot, ownerId: leaseOwnerId, dbOverride });
    }
    logger.error({ err: err.message }, `[GoldReport] Evaluasi sinyal slot ${slot} gagal`);
    lastResult = { success: false, slot, error: err.message, at: new Date().toISOString() };
    return lastResult;
  } finally {
    isSending = false;
  }
}

export function startGoldReportScheduler() {
  if (isRunning) return;

  const config = getScheduleConfig();
  if (!config.enabled) {
    logger.info('⏸️ [GoldReport] Penjadwal sinyal multi-pair dinonaktifkan.');
    return;
  }
  if (!config.chatIds.length && !config.forexChatIds.length) {
    logger.warn('⚠️ [GoldReport] GOLD_REPORT_CHAT_ID belum diset — penjadwal sinyal tidak dijalankan.');
    return;
  }

  isRunning = true;
  timer = setInterval(() => {
    runSchedulerTick().catch((err) => {
      logger.error({ err: err.message }, '[GoldReport] Tick penjadwal gagal');
    });
  }, TICK_MS);

  if (typeof timer.unref === 'function') timer.unref();

  logger.info(
    `🕐 [GoldReport] Penjadwal Multi-Pair AKTIF — Senin-Jumat ${config.startHour}:00-${config.endHour}:00 WIB, ` +
    `memantau ${config.monitoredSymbols.length} simbol [${config.monitoredSymbols.join(', ')}] ` +
    `tiap ${EVAL_INTERVAL_MINUTES} menit → [${config.chatIds.join(', ')}].`
  );
}

export function stopGoldReportScheduler() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  isRunning = false;
  logger.info('⏸️ [GoldReport] Penjadwal laporan sinyal DIHENTIKAN.');
}

export async function getSchedulerStatus() {
  const config = getScheduleConfig();
  const t = nowInJakarta();

  const persistedSlot = await readLastSentSlot();
  const activeGoldSignal = await readLastSignal('XAUUSD');
  const openSignals = await signalJournalService.listOpenSignals();

  const activeHoursPerDay = config.startHour <= config.endHour
    ? Math.max(0, config.endHour - config.startHour + 1)
    : (24 - config.startHour) + config.endHour + 1;

  return {
    isRunning,
    isSending,
    timezone: TIMEZONE,
    now: `${t.weekday} ${t.day}/${t.month}/${t.year} ${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')} WIB`,
    isWeekday: isWeekday(t.weekday),
    withinWindow: isHourInWindow(t.hour, config.startHour, config.endHour),
    config: {
      chatIds: config.chatIds.length ? config.chatIds : ['(belum diset)'],
      forexChatIds: config.forexChatIds.length ? config.forexChatIds : ['(mengikuti GOLD_REPORT_CHAT_ID)'],
      chatId: config.chatId || '(belum diset)',
      enabled: config.enabled,
      monitoredSymbols: config.monitoredSymbols,
      window: `Gold & Nasdaq: ${String(config.goldStartHour).padStart(2, '0')}:00–${String(config.endHour).padStart(2, '0')}:00 WIB • Forex: ${String(config.startHour).padStart(2, '0')}:00–${String(config.forexEndHour ?? config.endHour).padStart(2, '0')}:00 WIB • Pantau TP: 24 Jam`,
      days: 'Senin 06:00 WIB - Sabtu 04:45 WIB (Friday Night Shield >= 20:00 WIB)',
      evaluasiSlotPerHari: activeHoursPerDay * (60 / EVAL_INTERVAL_MINUTES),
      intervalMenit: EVAL_INTERVAL_MINUTES,
      dasarSkor: 'bar tertutup (bar berjalan dibuang)',
      triggerWindow: `menit 0-${TRIGGER_WINDOW_MINUTES} tiap slot ${EVAL_INTERVAL_MINUTES} menit`,
      architecture: 'Dual-Gear 24H Hybrid (Gold/Nasdaq M15 07:00-02:00 + 9 Forex H1 06:00-01:00 + Pantau TP/Partial-Close 24 Jam)',
      clusterSniper: 'GOLD (maks 1 OPEN) • INDICES (maks 1 OPEN) • USD_MAJORS (maks 1/slot, 2 OPEN) • JPY_CROSSES (maks 1/slot, 2 OPEN)',
      ambangKonfluensi: `|skor| >= ${config.minScore} (XAUUSD/NAS100 M15 & Forex H1; pengetatan Sesi Asia + Self-Learning per Simbol)`
    },
    lastSentSlot: persistedSlot,
    activeSignal: activeGoldSignal,
    openSignalsCount: openSignals.length,
    openSignalsBySymbol: openSignals.map((s) => ({
      symbol: normalizeBaseSymbol(s.symbol || 'XAUUSD'),
      direction: s.direction,
      entry: s.entry,
      maxTpHit: s.maxTpHit || 0
    })),
    lastResult
  };
}

export default {
  startGoldReportScheduler,
  stopGoldReportScheduler,
  runSchedulerTick,
  getSchedulerStatus,
  getScheduleConfig,
  isHourInWindow,
  getEligibleSpecsForHour,
  getSpecsDueForSlot,
  broadcastTpMilestones,
  dispatchPhase4ShadowHook,
  flushPendingPhase4Shadow
};
