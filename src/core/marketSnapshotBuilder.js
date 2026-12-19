/**
 * ============================================================================
 * marketSnapshotBuilder.js — Causal UTC Market Snapshot Builder (Phase 2)
 * ============================================================================
 * Constructs deeply frozen, leak-free, strictly UTC-normalized
 * `PortfolioMarketSnapshot` objects for pure Strategy Modules.
 *
 * Hard Guarantees:
 *   1. Dynamic MT5 Broker TZ Offset Calibration (GMT+2 winter / GMT+3 summer):
 *      normalizes fake-UTC MT5 timestamps to true UTC (`timeUtcIso`), eliminating
 *      the 2–3h session shift in London Judaskiss & NY Cash ORB detectors.
 *   2. Strict Closed-Bar Causality:
 *      strips the trailing forming bar BEFORE building `closedCandles`, filters
 *      out any future bar > `slotUtcIso`, and NEVER exposes forming-bar `close`.
 *   3. Zero Account / Risk / Secret Contamination:
 *      explicitly asserts and guarantees ZERO equity, balance, lot size,
 *      open tickets, risk limits, or credentials exist inside the snapshot.
 *   4. Deep Immutability:
 *      every object and array inside the snapshot is recursively `Object.freeze`d.
 * ============================================================================
 */

import { getInstrumentSpec, normalizeBaseSymbol, roundPrice, priceDiffToPips } from '../config/instrumentSpecs.js';
import { getWibPartsFromIso, getNyPartsFromIso } from '../indicators/indicatorLibrary.js';

export const SNAPSHOT_CONTRACT_VERSION = '1.0';

const MIN_OFFSET_SECONDS = -12 * 3600;
const MAX_OFFSET_SECONDS = 14 * 3600;
const HALF_HOUR_SECONDS = 1800;

/**
 * Keys that MUST NEVER exist anywhere inside a Strategy Market Snapshot.
 * Prevents strategy modules from inspecting account state, risk parameters,
 * broker execution details, or secrets.
 */
export const FORBIDDEN_SNAPSHOT_KEYS = Object.freeze([
  'equity',
  'balance',
  'margin',
  'freeMargin',
  'marginLevel',
  'floatingProfit',
  'floatingPnl',
  'unrealizedPnl',
  'dailyPnl',
  'highWaterMark',
  'drawdown',
  'volumeMin',
  'volumeStep',
  'contractSize',
  'lot',
  'lotSize',
  'positionSize',
  'openPositions',
  'positions',
  'tickets',
  'ticket',
  'mt5Ticket',
  'riskPercent',
  'dailyLossCap',
  'hwmKillSwitch',
  'killSwitch',
  'maxOpenHeat',
  'hardRiskConstitution',
  'account',
  'accountLogin',
  'password',
  'apiKey',
  'secret',
  'token',
  'brokerSymbol',
  'magic'
]);

const FORBIDDEN_KEY_SET = new Set(FORBIDDEN_SNAPSHOT_KEYS.map((k) => k.toLowerCase()));

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.getOwnPropertyNames(obj)) {
    const val = obj[key];
    if (val !== null && typeof val === 'object' && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/**
 * Parses epoch seconds, epoch milliseconds, Date, or ISO string into UTC ms.
 */
export function parseTimestampToMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Values below 1e12 are Unix epoch seconds; >= 1e12 are milliseconds
    return Math.abs(value) < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    // Support pure numeric string epochs
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) return Math.abs(num) < 1e12 ? num * 1000 : num;
    }
    // Support MT5 formatted string "YYYY.MM.DD HH:MM:SS" interpreted in broker wall clock
    const dotMatch = trimmed.match(/^(\d{4})\.(\d{2})\.(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
    if (dotMatch) {
      const iso = `${dotMatch[1]}-${dotMatch[2]}-${dotMatch[3]}T${dotMatch[4]}:${dotMatch[5]}:${dotMatch[6]}.000Z`;
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? ms : null;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Dynamically calibrates MT5 broker server timezone offset relative to true UTC.
 *
 * Example:
 *   TriveInvest MT5 winter (EET = GMT+2): broker tick epoch is +7200s ahead of real UTC.
 *   TriveInvest MT5 summer (EEST = GMT+3): broker tick epoch is +10800s ahead of real UTC.
 *   Rounding `(brokerEpochSec - realUtcEpochSec)` to the nearest 30 minutes (1800s)
 *   absorbs minor network/polling latency while auto-adapting across EU DST transitions.
 *
 * Weekend/Stale-Tick Protection:
 *   If the reference tick is outside [-12.25h, +14.25h] of `realUtcNowMs` (e.g., market
 *   closed over the weekend), dynamic calibration is skipped in favor of `fallbackOffsetHours`.
 */
export function calibrateBrokerUtcOffsetSeconds(options = {}) {
  const {
    alreadyUtc = false,
    explicitOffsetSeconds = null,
    brokerTickEpochSec = null,
    brokerTickIso = null,
    brokerTickReferenceIso = null,
    latestLiveM15BarTime = null,
    realUtcNowMs = Date.now(),
    fallbackOffsetHours = null
  } = options;

  if (alreadyUtc) {
    return Object.freeze({
      offsetSeconds: 0,
      offsetHours: 0,
      source: 'ALREADY_UTC',
      rawDiffSeconds: 0
    });
  }

  if (explicitOffsetSeconds !== null && explicitOffsetSeconds !== undefined && Number.isFinite(Number(explicitOffsetSeconds))) {
    const clamped = clamp(Math.round(Number(explicitOffsetSeconds)), MIN_OFFSET_SECONDS, MAX_OFFSET_SECONDS);
    return Object.freeze({
      offsetSeconds: clamped,
      offsetHours: clamped / 3600,
      source: 'EXPLICIT',
      rawDiffSeconds: clamped
    });
  }

  const realMs = parseTimestampToMs(realUtcNowMs);

  // 1. Primary: broker tick epoch/ISO vs real UTC (or co-located VPS clock when tick string is VPS-local)
  const tickMs = parseTimestampToMs(brokerTickEpochSec ?? brokerTickIso);
  const tickRefMs = brokerTickReferenceIso ? parseTimestampToMs(brokerTickReferenceIso) : realMs;
  if (tickMs !== null && tickRefMs !== null) {
    const rawDiffSec = (tickMs - tickRefMs) / 1000;
    if (rawDiffSec >= MIN_OFFSET_SECONDS - 900 && rawDiffSec <= MAX_OFFSET_SECONDS + 900) {
      const snapped = clamp(
        Math.round(rawDiffSec / HALF_HOUR_SECONDS) * HALF_HOUR_SECONDS,
        MIN_OFFSET_SECONDS,
        MAX_OFFSET_SECONDS
      );
      return Object.freeze({
        offsetSeconds: snapped,
        offsetHours: snapped / 3600,
        source: 'DYNAMIC_TICK_CALIBRATION',
        rawDiffSeconds: Math.round(rawDiffSec)
      });
    }
  }

  // 2. Secondary: live forming M15 bar open time (+7.5m midpoint) vs real UTC
  const m15Ms = parseTimestampToMs(latestLiveM15BarTime);
  if (m15Ms !== null && realMs !== null) {
    const rawDiffSec = (m15Ms - realMs) / 1000 + 450; // +7.5 min midpoint of a 15-min bar
    if (rawDiffSec >= MIN_OFFSET_SECONDS - 900 && rawDiffSec <= MAX_OFFSET_SECONDS + 900) {
      const snapped = clamp(
        Math.round(rawDiffSec / HALF_HOUR_SECONDS) * HALF_HOUR_SECONDS,
        MIN_OFFSET_SECONDS,
        MAX_OFFSET_SECONDS
      );
      return Object.freeze({
        offsetSeconds: snapped,
        offsetHours: snapped / 3600,
        source: 'DYNAMIC_M15_BAR_CALIBRATION',
        rawDiffSeconds: Math.round(rawDiffSec)
      });
    }
  }

  // 3. Fallback: environment variable MT5_BROKER_TZ_OFFSET_HOURS (default +2h EET)
  const envRaw = fallbackOffsetHours !== null && fallbackOffsetHours !== undefined
    ? Number(fallbackOffsetHours)
    : Number(process.env.MT5_BROKER_TZ_OFFSET_HOURS ?? 2);
  const safeHours = Number.isFinite(envRaw) ? envRaw : 2;
  const fallbackSec = clamp(Math.round(safeHours * 3600), MIN_OFFSET_SECONDS, MAX_OFFSET_SECONDS);

  return Object.freeze({
    offsetSeconds: fallbackSec,
    offsetHours: fallbackSec / 3600,
    source: 'FALLBACK_ENV_OFFSET',
    rawDiffSeconds: fallbackSec
  });
}

/**
 * Strips the trailing forming bar FIRST (when `stripFormingBar = true`),
 * normalizes every bar timestamp from broker server time to true UTC ISO
 * (`timeUtcIso`), and applies a hard causality guard (`utcMs <= slotUtcMs`).
 */
export function normalizeCandlesToUtcClosedBars(rawCandles = [], options = {}) {
  const {
    offsetSeconds = 0,
    stripFormingBar = true,
    slotUtcIso = null,
    slotUtcMs = null
  } = options;

  if (!Array.isArray(rawCandles) || rawCandles.length === 0) return [];

  // CRITICAL CAUSALITY RULE: strip forming bar BEFORE touching OHLC or timestamps
  const sourceBars = stripFormingBar
    ? (rawCandles.length > 1 ? rawCandles.slice(0, -1) : [])
    : rawCandles.slice();

  if (!sourceBars.length) return [];

  const shiftMs = Number.isFinite(Number(offsetSeconds)) ? Number(offsetSeconds) * 1000 : 0;
  const maxAllowedMs = slotUtcMs !== null && Number.isFinite(Number(slotUtcMs))
    ? Number(slotUtcMs)
    : parseTimestampToMs(slotUtcIso);

  const normalized = [];
  for (const bar of sourceBars) {
    if (!bar || typeof bar !== 'object') continue;
    const rawMs = parseTimestampToMs(bar.timeUtcIso ?? bar.time);
    if (rawMs === null) continue;

    const open = Number(bar.open);
    const high = Number(bar.high);
    const low = Number(bar.low);
    const close = Number(bar.close);
    if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
      continue;
    }

    const utcMs = rawMs - shiftMs;
    if (maxAllowedMs !== null && utcMs > maxAllowedMs) {
      // Hard causality firewall: future bars are silently dropped
      continue;
    }

    const timeUtcIso = new Date(utcMs).toISOString();
    normalized.push({
      _utcMs: utcMs,
      timeUtcIso,
      time: timeUtcIso,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(Number(bar.volume)) ? Number(bar.volume) : 0
    });
  }

  // Guarantee strict ascending chronological order without duplicates
  normalized.sort((a, b) => a._utcMs - b._utcMs);
  const deduped = [];
  for (const c of normalized) {
    if (deduped.length > 0 && deduped[deduped.length - 1].timeUtcIso === c.timeUtcIso) {
      deduped[deduped.length - 1] = {
        timeUtcIso: c.timeUtcIso,
        time: c.time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume
      };
    } else {
      deduped.push({
        timeUtcIso: c.timeUtcIso,
        time: c.time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume
      });
    }
  }

  return deduped;
}

/**
 * Recursively verifies that no forbidden account/risk/secret key exists inside a snapshot.
 * Throws an Error immediately if a leak is detected.
 */
export function assertSnapshotPurity(snapshot) {
  const violations = [];
  const visit = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        // Closed candles arrays can be large; only inspect first & last item deeply if homogenous candle array
        if (path.endsWith('.closedCandles') && i > 0 && i < node.length - 1) continue;
        visit(node[i], `${path}[${i}]`);
      }
      return;
    }
    for (const key of Object.keys(node)) {
      if (FORBIDDEN_KEY_SET.has(key.toLowerCase())) {
        violations.push(`${path ? `${path}.` : ''}${key}`);
      }
      visit(node[key], path ? `${path}.${key}` : key);
    }
  };
  visit(snapshot, '');
  if (violations.length) {
    throw new Error(`SNAPSHOT_PURITY_VIOLATION: forbidden fields present (${violations.join(', ')})`);
  }
  return true;
}

function classifyWibSession(wibHour) {
  if (wibHour >= 14 && wibHour < 19) return 'LONDON_KILLZONE';
  if (wibHour >= 19 && wibHour <= 23) return 'LONDON_NY_OVERLAP';
  if (wibHour >= 0 && wibHour < 5) return 'NEWYORK_LATE';
  return 'ASIA_RANGE';
}

function deriveClockFromUtcIso(slotUtcIso) {
  const ms = parseTimestampToMs(slotUtcIso);
  const safeIso = ms !== null ? new Date(ms).toISOString() : new Date().toISOString();
  const utcDate = new Date(safeIso);
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const wib = getWibPartsFromIso(safeIso);
  const ny = getNyPartsFromIso(safeIso);

  return {
    slotUtcIso: safeIso,
    utcDate: safeIso.slice(0, 10),
    utcHour: utcDate.getUTCHours(),
    utcMinute: utcDate.getUTCMinutes(),
    utcWeekday: weekdays[utcDate.getUTCDay()],
    wibDate: wib?.dateKey || safeIso.slice(0, 10),
    wibHour: wib?.hour ?? ((utcDate.getUTCHours() + 7) % 24),
    wibMinute: wib?.minute ?? utcDate.getUTCMinutes(),
    wibDecimalHour: wib?.decimalHour ?? ((utcDate.getUTCHours() + 7) % 24),
    wibWeekday: wib?.weekday || weekdays[utcDate.getUTCDay()],
    nyDate: ny?.dateKey || safeIso.slice(0, 10),
    nyHour: ny?.hour ?? 0,
    nyMinute: ny?.minute ?? 0,
    nyDecimalHour: ny?.decimalHour ?? 0,
    nyWeekday: ny?.weekday || weekdays[utcDate.getUTCDay()],
    session: classifyWibSession(wib?.hour ?? ((utcDate.getUTCHours() + 7) % 24))
  };
}

function getEntryFromMapOrObj(container, key) {
  if (!container) return undefined;
  if (container instanceof Map) return container.get(key);
  return container[key];
}

function listKeysFromMapOrObj(container) {
  if (!container) return [];
  if (container instanceof Map) return Array.from(container.keys());
  return Object.keys(container);
}

/**
 * Builds a deeply frozen, strictly causal, UTC-normalized `PortfolioMarketSnapshot`.
 *
 * @param {Object} params
 * @param {string|Date|number} [params.slotUtcIso] - Evaluation slot timestamp in true UTC
 * @param {Map<string, Object|Array>|Object} params.candlesBySymbol - Raw candle feed keyed by symbol
 * @param {Map<string, string>|Object} [params.timeframesBySymbol] - Timeframe per symbol ('M15' | 'H1')
 * @param {string[]} [params.dueSymbols] - Symbols eligible for new entries on this slot
 * @param {Map<string, Object>|Object} [params.quotesBySymbol] - Optional sanitized external bid/ask quotes (NEVER from forming bar)
 * @param {boolean} [params.alreadyUtc=false] - Set true for already-UTC historical/synthetic fixtures
 * @param {number|null} [params.brokerOffsetSeconds=null] - Explicit broker offset override
 * @param {number|string|null} [params.brokerTickEpochSec=null] - Broker server tick timestamp for dynamic GMT+2/+3 calibration
 * @param {number|string|null} [params.realUtcNowMs] - Real UTC wall-clock reference for calibration
 * @param {number|null} [params.fallbackOffsetHours=null] - Fallback offset hours when dynamic calibration unavailable
 * @param {boolean} [params.stripFormingBar=true] - Drop trailing forming bar before building closedCandles
 * @param {boolean} [params.enforceSlotCausality=true] - Drop any normalized bar whose timestamp > slotUtcIso
 * @param {string} [params.maType='EMA'] - Moving average mode ('EMA' | 'SMA')
 * @param {number} [params.baseMinScore=5] - Engine base score threshold passed as immutable metadata
 */
export function buildPortfolioMarketSnapshot(params = {}) {
  const {
    slotUtcIso: rawSlotUtc = null,
    candlesBySymbol = {},
    timeframesBySymbol = {},
    dueSymbols = null,
    quotesBySymbol = null,
    alreadyUtc = false,
    brokerOffsetSeconds = null,
    brokerTickEpochSec = null,
    brokerTickIso = null,
    realUtcNowMs = Date.now(),
    fallbackOffsetHours = null,
    stripFormingBar = true,
    enforceSlotCausality = true,
    maType = 'EMA',
    baseMinScore = 5
  } = params;

  // Detect a live M15 trailing bar if available (for zero-extra-call dynamic TZ calibration)
  let liveM15ReferenceBarTime = null;
  const rawSymbols = listKeysFromMapOrObj(candlesBySymbol);
  for (const rawSym of rawSymbols) {
    const entry = getEntryFromMapOrObj(candlesBySymbol, rawSym);
    const candles = Array.isArray(entry) ? entry : entry?.candles;
    const tf = String(
      getEntryFromMapOrObj(timeframesBySymbol, rawSym) ||
      entry?.timeframe ||
      getInstrumentSpec(rawSym).defaultTimeframe ||
      'M15'
    ).toUpperCase();
    const source = Array.isArray(entry) ? 'MT5_LIVE' : (entry?.source || 'MT5_LIVE');
    if (tf === 'M15' && source === 'MT5_LIVE' && Array.isArray(candles) && candles.length > 0) {
      liveM15ReferenceBarTime = candles[candles.length - 1]?.timeUtcIso ?? candles[candles.length - 1]?.time ?? null;
      if (liveM15ReferenceBarTime) break;
    }
  }

  const calibration = calibrateBrokerUtcOffsetSeconds({
    alreadyUtc,
    explicitOffsetSeconds: brokerOffsetSeconds,
    brokerTickEpochSec,
    brokerTickIso,
    latestLiveM15BarTime: liveM15ReferenceBarTime,
    realUtcNowMs,
    fallbackOffsetHours
  });

  // Resolve slotUtcIso (if omitted, derive from realUtcNowMs or latest normalized bar)
  let slotMs = parseTimestampToMs(rawSlotUtc);
  if (slotMs === null) {
    slotMs = parseTimestampToMs(realUtcNowMs) ?? Date.now();
  }
  const slotUtcIso = new Date(slotMs).toISOString();

  const dueSet = Array.isArray(dueSymbols)
    ? new Set(dueSymbols.map((s) => normalizeBaseSymbol(s)))
    : null;

  const instruments = {};
  const normalizedDueList = [];

  for (const rawSym of rawSymbols) {
    const baseSym = normalizeBaseSymbol(rawSym);
    const phys = getInstrumentSpec(baseSym);
    const entry = getEntryFromMapOrObj(candlesBySymbol, rawSym);
    const rawCandles = Array.isArray(entry) ? entry : (entry?.candles || []);
    const signalTimeframe = String(
      getEntryFromMapOrObj(timeframesBySymbol, rawSym) ||
      getEntryFromMapOrObj(timeframesBySymbol, baseSym) ||
      entry?.timeframe ||
      phys.defaultTimeframe ||
      'M15'
    ).toUpperCase();
    const dataSource = Array.isArray(entry) ? 'MT5_LIVE' : (entry?.source || 'MT5_LIVE');

    const closedCandles = normalizeCandlesToUtcClosedBars(rawCandles, {
      offsetSeconds: calibration.offsetSeconds,
      stripFormingBar,
      slotUtcMs: enforceSlotCausality ? slotMs : null
    });

    const lastClosed = closedCandles.length ? closedCandles[closedCandles.length - 1] : null;
    const isDueForEntry = dueSet ? dueSet.has(baseSym) : true;
    if (isDueForEntry) normalizedDueList.push(baseSym);

    // Optional sanitized external bid/ask quote (strictly NO forming-bar close leakage)
    const rawQuote = getEntryFromMapOrObj(quotesBySymbol, baseSym) || getEntryFromMapOrObj(quotesBySymbol, rawSym) || null;
    let referenceQuote = null;
    if (rawQuote && Number.isFinite(Number(rawQuote.bid)) && Number(rawQuote.bid) > 0) {
      const bid = roundPrice(Number(rawQuote.bid), phys.digits);
      const ask = Number.isFinite(Number(rawQuote.ask)) && Number(rawQuote.ask) > 0
        ? roundPrice(Number(rawQuote.ask), phys.digits)
        : bid;
      const spreadPips = Number.isFinite(Number(rawQuote.spreadPips))
        ? Number(rawQuote.spreadPips)
        : priceDiffToPips(Math.max(0, ask - bid), baseSym);
      referenceQuote = { bid, ask, spreadPips };
    }

    instruments[baseSym] = {
      symbol: baseSym,
      cluster: phys.cluster,
      digits: phys.digits,
      pipSize: phys.pipSize,
      tickSize: phys.tickSize,
      unit: phys.unit,
      isGold: phys.isGold,
      isIndex: phys.isIndex,
      isForex: phys.isForex,
      isJpyPair: phys.isJpyPair,
      baseCurrency: phys.baseCurrency,
      quoteCurrency: phys.quoteCurrency,
      typicalSpreadPips: phys.typicalSpreadPips,
      signalTimeframe,
      isDueForEntry,
      dataSource,
      closedBarsCount: closedCandles.length,
      closedCandles,
      lastClosedTimeUtcIso: lastClosed ? lastClosed.timeUtcIso : null,
      lastClosedPrice: lastClosed ? roundPrice(lastClosed.close, phys.digits) : null,
      referenceQuote
    };
  }

  const clock = deriveClockFromUtcIso(slotUtcIso);

  const snapshot = {
    contractVersion: SNAPSHOT_CONTRACT_VERSION,
    snapshotId: `snap_${slotUtcIso}`,
    slotUtcIso,
    brokerUtcOffsetSeconds: calibration.offsetSeconds,
    brokerUtcCalibrationSource: calibration.source,
    maType: String(maType || 'EMA').toUpperCase() === 'SMA' ? 'SMA' : 'EMA',
    baseMinScore: Number.isFinite(Number(baseMinScore)) && Number(baseMinScore) > 0 ? Number(baseMinScore) : 5,
    clock,
    dueSymbols: Array.from(new Set(normalizedDueList)),
    instruments
  };

  assertSnapshotPurity(snapshot);
  return deepFreeze(snapshot);
}

export default Object.freeze({
  SNAPSHOT_CONTRACT_VERSION,
  FORBIDDEN_SNAPSHOT_KEYS,
  parseTimestampToMs,
  calibrateBrokerUtcOffsetSeconds,
  normalizeCandlesToUtcClosedBars,
  assertSnapshotPurity,
  buildPortfolioMarketSnapshot
});
