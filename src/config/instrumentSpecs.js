/**
 * ============================================================================
 * instrumentSpecs.js — Immutable Physical Broker Instrument Specs (Phase 2)
 * ============================================================================
 * Strictly pure, zero-I/O, zero-process.env registry of physical contract &
 * microstructure metadata for all 11 supported TriveInvest-MT5-Live instruments.
 *
 * Strategy hyperparameters (`slAtrMultiplier`, `tpMultipliers`, `asiaScorePenalty`,
 * `baseScorePenalty`, `adrExhaustionRatio`, `roundNumberStep`) are intentionally
 * EXCLUDED from this module—they belong exclusively to Strategy Modules.
 * ============================================================================
 */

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

export const DEFAULT_FOREX_SYMBOLS = Object.freeze([
  'GBPUSD',
  'EURUSD',
  'AUDUSD',
  'NZDUSD',
  'USDJPY',
  'USDCHF',
  'EURJPY',
  'GBPJPY',
  'AUDJPY'
]);

export const PHYSICAL_INSTRUMENT_SPECS = deepFreeze({
  XAUUSD: {
    base: 'XAUUSD',
    symbol: 'XAUUSD',
    cluster: 'GOLD',
    defaultTimeframe: 'M15',
    digits: 2,
    pipSize: 0.1,
    tickSize: 0.01,
    contractSize: 100,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'USD',
    isGold: true,
    isIndex: false,
    isForex: false,
    isJpyPair: false,
    baseCurrency: 'XAU',
    quoteCurrency: 'USD',
    typicalSpreadPips: 2.0,
    badgeEmoji: '🟡',
    categoryLabel: 'GOLD'
  },
  NAS100: {
    base: 'NAS100',
    symbol: 'NAS100',
    cluster: 'INDICES',
    defaultTimeframe: 'M15',
    digits: 2,
    pipSize: 1.0,
    tickSize: 0.01,
    contractSize: 20, // Trive NQ20R.GK = $20/point per 1.00 lot ($2/point per 0.10 lot)
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'POINTS',
    isGold: false,
    isIndex: true,
    isForex: false,
    isJpyPair: false,
    baseCurrency: 'NAS',
    quoteCurrency: 'USD',
    typicalSpreadPips: 2.0,
    badgeEmoji: '🔵',
    categoryLabel: 'NASDAQ'
  },
  GBPUSD: {
    base: 'GBPUSD',
    symbol: 'GBPUSD',
    cluster: 'USD_MAJORS',
    defaultTimeframe: 'H1',
    digits: 5,
    pipSize: 0.0001,
    tickSize: 0.00001,
    contractSize: 100000,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'PIPS',
    isGold: false,
    isIndex: false,
    isForex: true,
    isJpyPair: false,
    baseCurrency: 'GBP',
    quoteCurrency: 'USD',
    typicalSpreadPips: 1.2,
    badgeEmoji: '💱',
    categoryLabel: 'FOREX'
  },
  EURUSD: {
    base: 'EURUSD',
    symbol: 'EURUSD',
    cluster: 'USD_MAJORS',
    defaultTimeframe: 'H1',
    digits: 5,
    pipSize: 0.0001,
    tickSize: 0.00001,
    contractSize: 100000,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'PIPS',
    isGold: false,
    isIndex: false,
    isForex: true,
    isJpyPair: false,
    baseCurrency: 'EUR',
    quoteCurrency: 'USD',
    typicalSpreadPips: 1.0,
    badgeEmoji: '💱',
    categoryLabel: 'FOREX'
  },
  AUDUSD: {
    base: 'AUDUSD',
    symbol: 'AUDUSD',
    cluster: 'USD_MAJORS',
    defaultTimeframe: 'H1',
    digits: 5,
    pipSize: 0.0001,
    tickSize: 0.00001,
    contractSize: 100000,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'PIPS',
    isGold: false,
    isIndex: false,
    isForex: true,
    isJpyPair: false,
    baseCurrency: 'AUD',
    quoteCurrency: 'USD',
    typicalSpreadPips: 1.2,
    badgeEmoji: '💱',
    categoryLabel: 'FOREX'
  },
  NZDUSD: {
    base: 'NZDUSD',
    symbol: 'NZDUSD',
    cluster: 'USD_MAJORS',
    defaultTimeframe: 'H1',
    digits: 5,
    pipSize: 0.0001,
    tickSize: 0.00001,
    contractSize: 100000,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'PIPS',
    isGold: false,
    isIndex: false,
    isForex: true,
    isJpyPair: false,
    baseCurrency: 'NZD',
    quoteCurrency: 'USD',
    typicalSpreadPips: 1.4,
    badgeEmoji: '💱',
    categoryLabel: 'FOREX'
  },
  USDCHF: {
    base: 'USDCHF',
    symbol: 'USDCHF',
    cluster: 'USD_MAJORS',
    defaultTimeframe: 'H1',
    digits: 5,
    pipSize: 0.0001,
    tickSize: 0.00001,
    contractSize: 100000,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'PIPS',
    isGold: false,
    isIndex: false,
    isForex: true,
    isJpyPair: false,
    baseCurrency: 'USD',
    quoteCurrency: 'CHF',
    typicalSpreadPips: 1.3,
    badgeEmoji: '💱',
    categoryLabel: 'FOREX'
  },
  USDJPY: {
    base: 'USDJPY',
    symbol: 'USDJPY',
    cluster: 'JPY_CROSSES',
    defaultTimeframe: 'H1',
    digits: 3,
    pipSize: 0.01,
    tickSize: 0.001,
    contractSize: 100000,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'PIPS',
    isGold: false,
    isIndex: false,
    isForex: true,
    isJpyPair: true,
    baseCurrency: 'USD',
    quoteCurrency: 'JPY',
    typicalSpreadPips: 1.2,
    badgeEmoji: '💱',
    categoryLabel: 'FOREX'
  },
  EURJPY: {
    base: 'EURJPY',
    symbol: 'EURJPY',
    cluster: 'JPY_CROSSES',
    defaultTimeframe: 'H1',
    digits: 3,
    pipSize: 0.01,
    tickSize: 0.001,
    contractSize: 100000,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'PIPS',
    isGold: false,
    isIndex: false,
    isForex: true,
    isJpyPair: true,
    baseCurrency: 'EUR',
    quoteCurrency: 'JPY',
    typicalSpreadPips: 1.6,
    badgeEmoji: '💱',
    categoryLabel: 'FOREX'
  },
  GBPJPY: {
    base: 'GBPJPY',
    symbol: 'GBPJPY',
    cluster: 'JPY_CROSSES',
    defaultTimeframe: 'H1',
    digits: 3,
    pipSize: 0.01,
    tickSize: 0.001,
    contractSize: 100000,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'PIPS',
    isGold: false,
    isIndex: false,
    isForex: true,
    isJpyPair: true,
    baseCurrency: 'GBP',
    quoteCurrency: 'JPY',
    typicalSpreadPips: 2.0,
    badgeEmoji: '💱',
    categoryLabel: 'FOREX'
  },
  AUDJPY: {
    base: 'AUDJPY',
    symbol: 'AUDJPY',
    cluster: 'JPY_CROSSES',
    defaultTimeframe: 'H1',
    digits: 3,
    pipSize: 0.01,
    tickSize: 0.001,
    contractSize: 100000,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'PIPS',
    isGold: false,
    isIndex: false,
    isForex: true,
    isJpyPair: true,
    baseCurrency: 'AUD',
    quoteCurrency: 'JPY',
    typicalSpreadPips: 1.6,
    badgeEmoji: '💱',
    categoryLabel: 'FOREX'
  }
});

const SYMBOL_ALIASES = Object.freeze([
  { base: 'XAUUSD', regex: /\b(xau\s*\/?\s*usd|xauusd|gold|emas)\b/i },
  { base: 'NAS100', regex: /\b(nasdaq|nas100|us100|ustec|nq20r|nq100|\bnq\b)\b/i },
  { base: 'GBPUSD', regex: /\b(gbp\s*\/?\s*usd|gbpusd|cable|\bgu\b)\b/i },
  { base: 'EURUSD', regex: /\b(eur\s*\/?\s*usd|eurusd|fiber|\beu\b)\b/i },
  { base: 'AUDUSD', regex: /\b(aud\s*\/?\s*usd|audusd|aussie|\bau\b)\b/i },
  { base: 'NZDUSD', regex: /\b(nzd\s*\/?\s*usd|nzdusd|kiwi|\bnu\b)\b/i },
  { base: 'USDJPY', regex: /\b(usd\s*\/?\s*jpy|usdjpy|\buj\b)\b/i },
  { base: 'USDCHF', regex: /\b(usd\s*\/?\s*chf|usdchf|swissy|\buchf\b)\b/i },
  { base: 'EURJPY', regex: /\b(eur\s*\/?\s*jpy|eurjpy|\bej\b)\b/i },
  { base: 'GBPJPY', regex: /\b(gbp\s*\/?\s*jpy|gbpjpy|gopher|\bgj\b)\b/i },
  { base: 'AUDJPY', regex: /\b(aud\s*\/?\s*jpy|audjpy|\baj\b)\b/i }
]);

export function normalizeBaseSymbol(rawSymbol) {
  const clean = String(rawSymbol || '').trim();
  if (!clean) return 'XAUUSD';

  const noSlash = clean.replace('/', '');
  const beforeDot = noSlash.split('.')[0].toUpperCase();

  if (beforeDot === 'GOLD' || beforeDot.startsWith('XAUUSD')) return 'XAUUSD';
  if (
    beforeDot === 'NASDAQ' ||
    beforeDot === 'US100' ||
    beforeDot === 'USTEC' ||
    beforeDot === 'NQ100' ||
    beforeDot === 'NQ' ||
    beforeDot.startsWith('NQ20R') ||
    beforeDot.startsWith('NAS100')
  ) {
    return 'NAS100';
  }

  const first6 = beforeDot.slice(0, 6);
  if (PHYSICAL_INSTRUMENT_SPECS[first6]) return first6;

  return beforeDot || 'XAUUSD';
}

export function getInstrumentSpec(rawSymbol = 'XAUUSD') {
  const base = normalizeBaseSymbol(rawSymbol);
  const known = PHYSICAL_INSTRUMENT_SPECS[base];
  if (known) return known;

  const isJpy = base.endsWith('JPY');
  return Object.freeze({
    base,
    symbol: base,
    cluster: isJpy ? 'JPY_CROSSES' : 'USD_MAJORS',
    defaultTimeframe: 'H1',
    digits: isJpy ? 3 : 5,
    pipSize: isJpy ? 0.01 : 0.0001,
    tickSize: isJpy ? 0.001 : 0.00001,
    contractSize: 100000,
    volumeMin: 0.10,
    volumeStep: 0.10,
    unit: 'PIPS',
    isGold: false,
    isIndex: false,
    isForex: true,
    isJpyPair: isJpy,
    baseCurrency: base.slice(0, 3),
    quoteCurrency: base.slice(3, 6),
    typicalSpreadPips: isJpy ? 1.5 : 1.2,
    badgeEmoji: '💱',
    categoryLabel: 'FOREX'
  });
}

export function roundPrice(value, symbolOrDigits = 'XAUUSD') {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const digits = typeof symbolOrDigits === 'number'
    ? symbolOrDigits
    : getInstrumentSpec(symbolOrDigits).digits;
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

export function formatPrice(value, rawSymbol = 'XAUUSD', options = {}) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const spec = getInstrumentSpec(rawSymbol);
  const formatted = Number(value).toFixed(spec.digits);
  return options.withCurrency && spec.isGold ? `$${formatted}` : formatted;
}

export function priceDiffToPips(priceDistance, rawSymbol = 'XAUUSD') {
  const dist = Math.abs(Number(priceDistance) || 0);
  const spec = getInstrumentSpec(rawSymbol);
  if (!(spec.pipSize > 0)) return 0;
  return Math.round((dist / spec.pipSize) * 10) / 10;
}

export function formatDistance(priceDistance, rawSymbol = 'XAUUSD') {
  const dist = Math.abs(Number(priceDistance) || 0);
  const spec = getInstrumentSpec(rawSymbol);
  if (spec.isGold) {
    return `$${dist.toFixed(2)}`;
  }
  const pips = priceDiffToPips(dist, rawSymbol);
  const cleanPips = Number.isInteger(pips) ? String(pips) : pips.toFixed(1);
  if (spec.isIndex) {
    return `${cleanPips} poin`;
  }
  return `${cleanPips} pips`;
}

export function detectSymbolInText(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  for (const { base, regex } of SYMBOL_ALIASES) {
    if (regex.test(s)) return base;
  }
  return null;
}

export default Object.freeze({
  DEFAULT_FOREX_SYMBOLS,
  PHYSICAL_INSTRUMENT_SPECS,
  normalizeBaseSymbol,
  getInstrumentSpec,
  roundPrice,
  formatPrice,
  priceDiffToPips,
  formatDistance,
  detectSymbolInText
});
