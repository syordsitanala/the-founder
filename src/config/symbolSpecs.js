/**
 * ============================================================
 * symbolSpecs.js — Backward-Compatible Symbol Spec Facade (Phase 2)
 * ============================================================
 * Physical broker metadata now lives strictly frozen in
 * `src/config/instrumentSpecs.js` (zero process.env, zero I/O).
 *
 * This module re-exports all physical helpers and combines them with
 * broker symbol suffixes (`mt5Account.js`), schedule windows, and
 * baseline strategy defaults so all existing callers and Phase 1
 * services remain 100% backward compatible.
 * ============================================================
 */

import { getGoldSymbol, getNasdaqSymbol } from './mt5Account.js';
import {
  DEFAULT_FOREX_SYMBOLS,
  PHYSICAL_INSTRUMENT_SPECS,
  normalizeBaseSymbol,
  getInstrumentSpec,
  roundPrice,
  formatPrice,
  priceDiffToPips,
  formatDistance,
  detectSymbolInText
} from './instrumentSpecs.js';

export {
  DEFAULT_FOREX_SYMBOLS,
  PHYSICAL_INSTRUMENT_SPECS,
  normalizeBaseSymbol,
  getInstrumentSpec,
  roundPrice,
  formatPrice,
  priceDiffToPips,
  formatDistance,
  detectSymbolInText
};

/**
 * Legacy baseline strategy defaults + schedule start hours (kept for
 * backward compatibility with scheduler & existing test suites).
 * New decoupled strategies define their own internal parameters.
 */
const LEGACY_STRATEGY_DEFAULTS = Object.freeze({
  XAUUSD: {
    signalTimeframe: 'M15',
    asiaStartHour: 7,
    asiaScorePenalty: 1,
    maxClusterOpen: 1,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 3.0,
    tpMultipliers: [0.8, 1.8, 3.0],
    minSlPips: 0,
    roundNumberStep: 0,
    adrExhaustionRatio: 1.25
  },
  NAS100: {
    signalTimeframe: 'M15',
    asiaStartHour: 7,
    asiaScorePenalty: 2,
    maxClusterOpen: 1,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.8,
    tpMultipliers: [0.85, 1.8, 3.0],
    minSlPips: 35,
    roundNumberStep: 250,
    adrExhaustionRatio: 1.25
  },
  GBPUSD: {
    signalTimeframe: 'H1',
    asiaStartHour: 7,
    asiaScorePenalty: 2,
    baseScorePenalty: 0,
    maxClusterOpen: 2,
    slAtrMultiplier: 2.1,
    maxSlAtrMultiplier: 2.9,
    tpMultipliers: [0.9, 2.1, 3.2],
    minSlPips: 14,
    roundNumberStep: 0.0050,
    adrExhaustionRatio: 0.92
  },
  EURUSD: {
    signalTimeframe: 'H1',
    asiaStartHour: 7,
    asiaScorePenalty: 2,
    baseScorePenalty: 0,
    maxClusterOpen: 2,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.7,
    tpMultipliers: [0.85, 1.85, 2.8],
    minSlPips: 10,
    roundNumberStep: 0.0050,
    adrExhaustionRatio: 0.88
  },
  AUDUSD: {
    signalTimeframe: 'H1',
    asiaStartHour: 6,
    asiaScorePenalty: 0,
    baseScorePenalty: 0,
    maxClusterOpen: 2,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.7,
    tpMultipliers: [0.85, 1.85, 2.8],
    minSlPips: 10,
    roundNumberStep: 0.0050,
    adrExhaustionRatio: 0.88
  },
  NZDUSD: {
    signalTimeframe: 'H1',
    asiaStartHour: 6,
    asiaScorePenalty: 1,
    baseScorePenalty: 0,
    maxClusterOpen: 2,
    slAtrMultiplier: 2.1,
    maxSlAtrMultiplier: 2.8,
    tpMultipliers: [0.85, 1.85, 2.8],
    minSlPips: 10,
    roundNumberStep: 0.0050,
    adrExhaustionRatio: 0.88
  },
  USDCHF: {
    signalTimeframe: 'H1',
    asiaStartHour: 7,
    asiaScorePenalty: 2,
    baseScorePenalty: 1,
    maxClusterOpen: 2,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.7,
    tpMultipliers: [0.85, 1.85, 2.8],
    minSlPips: 10,
    roundNumberStep: 0.0050,
    adrExhaustionRatio: 0.88
  },
  USDJPY: {
    signalTimeframe: 'H1',
    asiaStartHour: 6,
    asiaScorePenalty: 0,
    baseScorePenalty: 2,
    maxClusterOpen: 1,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.9,
    tpMultipliers: [0.9, 2.1, 3.2],
    minSlPips: 14,
    roundNumberStep: 0.50,
    adrExhaustionRatio: 1.05
  },
  EURJPY: {
    signalTimeframe: 'H1',
    asiaStartHour: 6,
    asiaScorePenalty: 0,
    baseScorePenalty: 0,
    maxClusterOpen: 1,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.9,
    tpMultipliers: [0.9, 2.1, 3.2],
    minSlPips: 15,
    roundNumberStep: 0.50,
    adrExhaustionRatio: 1.05
  },
  GBPJPY: {
    signalTimeframe: 'H1',
    asiaStartHour: 6,
    asiaScorePenalty: 0,
    baseScorePenalty: 0,
    maxClusterOpen: 1,
    slAtrMultiplier: 2.1,
    maxSlAtrMultiplier: 3.0,
    tpMultipliers: [0.9, 2.2, 3.4],
    minSlPips: 18,
    roundNumberStep: 0.50,
    adrExhaustionRatio: 1.10
  },
  AUDJPY: {
    signalTimeframe: 'H1',
    asiaStartHour: 6,
    asiaScorePenalty: 0,
    baseScorePenalty: 2,
    maxClusterOpen: 1,
    slAtrMultiplier: 1.8,
    maxSlAtrMultiplier: 2.9,
    tpMultipliers: [0.9, 2.1, 3.2],
    minSlPips: 14,
    roundNumberStep: 0.50,
    adrExhaustionRatio: 1.05
  }
});

export const BASE_SYMBOL_SPECS = Object.freeze(
  Object.fromEntries(
    Object.entries(PHYSICAL_INSTRUMENT_SPECS).map(([sym, phys]) => [
      sym,
      Object.freeze({
        ...phys,
        ...(LEGACY_STRATEGY_DEFAULTS[sym] || {})
      })
    ])
  )
);

export function getBrokerSymbolSuffix() {
  const gold = getGoldSymbol();
  const dot = gold.indexOf('.');
  if (dot !== -1) return gold.slice(dot);
  if (/^XAUUSD[a-z0-9_]+$/i.test(gold)) {
    return gold.slice(6);
  }
  return '';
}

export function toBrokerSymbol(rawSymbol) {
  const raw = String(rawSymbol || '').trim();
  if (!raw) return getGoldSymbol();

  const base = normalizeBaseSymbol(raw);
  if (base === 'XAUUSD') {
    return raw.includes('.') ? raw : getGoldSymbol();
  }
  if (base === 'NAS100') {
    return raw.includes('.') ? raw : getNasdaqSymbol();
  }

  if (raw.includes('.')) return raw;
  const suffix = getBrokerSymbolSuffix();
  return `${base}${suffix}`;
}

export function getSymbolSpec(rawSymbol = 'XAUUSD') {
  const base = normalizeBaseSymbol(rawSymbol);
  const phys = getInstrumentSpec(base);
  const strat = LEGACY_STRATEGY_DEFAULTS[base];
  const fxTfEnv = String(process.env.FOREX_SIGNAL_TIMEFRAME || '').trim().toUpperCase();
  const goldTfEnv = String(process.env.GOLD_SIGNAL_TIMEFRAME || '').trim().toUpperCase();
  const nasTfEnv = String(process.env.NASDAQ_SIGNAL_TIMEFRAME || '').trim().toUpperCase();

  if (strat) {
    const signalTimeframe = phys.isGold
      ? (goldTfEnv || strat.signalTimeframe || 'M15')
      : (phys.isIndex
        ? (nasTfEnv || strat.signalTimeframe || 'M15')
        : (fxTfEnv || strat.signalTimeframe || 'H1'));
    return {
      ...phys,
      ...strat,
      signalTimeframe,
      symbol: base,
      brokerSymbol: toBrokerSymbol(rawSymbol)
    };
  }

  const isJpy = phys.isJpyPair;
  return {
    ...phys,
    brokerSymbol: toBrokerSymbol(rawSymbol),
    signalTimeframe: fxTfEnv || 'H1',
    asiaStartHour: isJpy ? 6 : 7,
    asiaScorePenalty: isJpy ? 0 : 1,
    maxClusterOpen: isJpy ? 1 : 2,
    slAtrMultiplier: 1.8,
    tpMultipliers: isJpy ? [1.0, 2.0, 3.0] : [1.0, 1.9, 2.6],
    minSlPips: isJpy ? 14 : 10,
    roundNumberStep: isJpy ? 0.50 : 0.0050,
    adrExhaustionRatio: isJpy ? 1.05 : 0.88
  };
}

export function getConfiguredForexSymbols() {
  if (String(process.env.FOREX_REPORT_ENABLED || 'true').toLowerCase() === 'false') {
    return [];
  }
  const raw = String(process.env.FOREX_SIGNAL_SYMBOLS || '').trim();
  const list = raw
    ? raw.split(';').map((s) => normalizeBaseSymbol(s)).filter(Boolean)
    : [...DEFAULT_FOREX_SYMBOLS];

  return Array.from(new Set(list.filter((s) => s !== 'XAUUSD' && s !== 'NAS100')));
}

export function getMonitoredSymbolSpecs() {
  const goldEnabled = String(process.env.GOLD_REPORT_ENABLED || 'true').toLowerCase() !== 'false';
  const nasdaqEnabled = String(process.env.NASDAQ_REPORT_ENABLED || 'true').toLowerCase() !== 'false';
  const bases = [
    ...(goldEnabled ? ['XAUUSD'] : []),
    ...(nasdaqEnabled ? ['NAS100'] : []),
    ...getConfiguredForexSymbols()
  ];
  return bases.map((b) => getSymbolSpec(b));
}

export default {
  DEFAULT_FOREX_SYMBOLS,
  PHYSICAL_INSTRUMENT_SPECS,
  BASE_SYMBOL_SPECS,
  getBrokerSymbolSuffix,
  normalizeBaseSymbol,
  toBrokerSymbol,
  getInstrumentSpec,
  getSymbolSpec,
  roundPrice,
  formatPrice,
  priceDiffToPips,
  formatDistance,
  getConfiguredForexSymbols,
  getMonitoredSymbolSpecs,
  detectSymbolInText
};
