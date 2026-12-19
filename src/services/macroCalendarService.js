/**
 * ============================================================
 * macroCalendarService.js — Kalender makro terstruktur
 * ============================================================
 * Lapisan baca di atas economicNewsService (feed Forex Factory) untuk:
 *   • /kalender                — agenda high-impact minggu ini dalam WIB
 *   • Event Brief (/analisa)   — event yang ditanya + jendela jeda entri
 *   • Rekap pasca-rilis        — klaster rilis yang baru lewat
 *
 * Tidak ada angka yang dikarang di sini. Feed Forex Factory hanya memuat
 * judul, jam, konsensus (forecast), dan angka sebelumnya — TIDAK memuat
 * angka aktual. Pemanggil yang butuh angka aktual harus mengatakan angka
 * itu tidak tersedia, bukan menebaknya.
 *
 * Jendela jeda entri (±15 menit) sama persis dengan aturan
 * economicNewsService.getVolatilityShieldStatus yang dipakai gerbang sinyal
 * (goldSignalService: FREEZE_BERITA). Berkas ini hanya menampilkannya;
 * keputusan blokir tetap di tempat asalnya.
 * ============================================================
 */

import { fetchForexFactoryCalendar } from './economicNewsService.js';
import { getSymbolSpec } from '../config/symbolSpecs.js';

export const SHIELD_WINDOW_MINUTES = 15;
const TZ_WIB = 'Asia/Jakarta';
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/** Mata uang instrumen yang diperdagangkan sistem (XAUUSD + 9 pair Forex). */
export const TRADED_CURRENCIES = Object.freeze(['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'NZD', 'CHF']);

const CURRENCY_FLAG = Object.freeze({
  USD: '🇺🇸', EUR: '🇪🇺', GBP: '🇬🇧', JPY: '🇯🇵', AUD: '🇦🇺', NZD: '🇳🇿', CHF: '🇨🇭', ALL: '🌐'
});

export const EVENT_TYPE = Object.freeze({
  FOMC: 'FOMC',
  FOMC_MINUTES: 'FOMC_MINUTES',
  CPI: 'CPI',
  NFP: 'NFP',
  PCE: 'PCE',
  GDP: 'GDP',
  PPI: 'PPI',
  RETAIL: 'RETAIL',
  OTHER: 'OTHER',
  /** Hanya untuk pertanyaan: "data/berita/rilis" tanpa menyebut event tertentu. */
  ANY: 'ANY'
});

/** Nama tampilan per jenis event. */
export const EVENT_LABEL = Object.freeze({
  FOMC: 'FOMC',
  FOMC_MINUTES: 'Notulen FOMC',
  CPI: 'CPI',
  NFP: 'NFP',
  PCE: 'PCE',
  GDP: 'GDP',
  PPI: 'PPI',
  RETAIL: 'Retail Sales',
  OTHER: 'Rilis high-impact',
  ANY: 'Rilis high-impact'
});

/** Urutan prioritas saat satu klaster memuat beberapa jenis event. */
const TYPE_PRIORITY = ['FOMC', 'NFP', 'CPI', 'PCE', 'GDP', 'PPI', 'RETAIL', 'FOMC_MINUTES', 'OTHER'];

const TITLE_RULES = [
  { type: EVENT_TYPE.FOMC_MINUTES, re: /\bfomc meeting minutes\b/i, usdOnly: true },
  { type: EVENT_TYPE.FOMC, re: /\b(federal funds rate|fomc statement|fomc press conference|fomc economic projections)\b/i, usdOnly: true },
  { type: EVENT_TYPE.CPI, re: /\bcpi\b/i },
  { type: EVENT_TYPE.NFP, re: /\b(non-farm employment change|unemployment rate|average hourly earnings)\b/i, usdOnly: true },
  { type: EVENT_TYPE.PCE, re: /\bpce\b/i },
  { type: EVENT_TYPE.GDP, re: /\bgdp\b/i },
  { type: EVENT_TYPE.PPI, re: /\bppi\b/i },
  { type: EVENT_TYPE.RETAIL, re: /\bretail sales\b/i }
];

const QUESTION_RULES = [
  { type: EVENT_TYPE.FOMC, re: /\b(fomc|the fed|fed|federal reserve|suku bunga|bunga acuan|rate decision|rate cut|rate hike|powell|dot ?plot|kebijakan moneter)\b/i },
  { type: EVENT_TYPE.CPI, re: /\b(cpi|inflasi|inflation)\b/i },
  { type: EVENT_TYPE.NFP, re: /\b(nfp|non.?farm|payrolls?|tenaga kerja|pengangguran|unemployment)\b/i },
  { type: EVENT_TYPE.PCE, re: /\bpce\b/i },
  { type: EVENT_TYPE.GDP, re: /\b(gdp|pdb)\b/i },
  { type: EVENT_TYPE.PPI, re: /\bppi\b/i },
  { type: EVENT_TYPE.RETAIL, re: /\b(retail sales|penjualan ritel)\b/i },
  { type: EVENT_TYPE.ANY, re: /\b(berita|news|rilis|data ekonomi|data makro|kalender ekonomi|high.?impact|red folder)\b/i }
];

// ============================================================
// 1. KLASIFIKASI (MURNI)
// ============================================================

export function classifyEventTitle(title, currency = 'USD') {
  const t = String(title || '');
  const ccy = String(currency || '').toUpperCase();
  for (const rule of TITLE_RULES) {
    if (rule.usdOnly && ccy !== 'USD') continue;
    if (rule.re.test(t)) return rule.type;
  }
  return EVENT_TYPE.OTHER;
}

/** Jenis event yang ditanyakan, atau null bila pertanyaannya bukan soal rilis data. */
export function detectEventTypeInQuestion(text) {
  const s = String(text || '');
  for (const rule of QUESTION_RULES) {
    if (rule.re.test(s)) return rule.type;
  }
  return null;
}

export function currencyFlag(ccy) {
  return CURRENCY_FLAG[String(ccy || '').toUpperCase()] || '🏳️';
}

/**
 * Mata uang yang menggerakkan sebuah simbol, dengan aturan yang sama dengan
 * gerbang sinyal: USD/ALL/basis/kuotasi. XAU dan NAS bukan mata uang kalender.
 */
export function currenciesForSymbol(symbol = 'XAUUSD') {
  const spec = getSymbolSpec(symbol);
  const out = new Set(['ALL', 'USD']);
  for (const c of [spec.baseCurrency, spec.quoteCurrency]) {
    const ccy = String(c || '').toUpperCase();
    if (ccy && ccy !== 'XAU' && ccy !== 'NAS') out.add(ccy);
  }
  return out;
}

// ============================================================
// 2. NORMALISASI & WAKTU (MURNI)
// ============================================================

function cleanFigure(v) {
  const s = String(v ?? '').trim();
  return s ? s : null;
}

/** Item mentah Forex Factory → event terstruktur, urut waktu. Item tanpa jam valid dibuang. */
export function normalizeCalendarEvents(rawEvents = []) {
  const out = [];
  for (const item of Array.isArray(rawEvents) ? rawEvents : []) {
    const utcMs = Date.parse(item?.date);
    if (!Number.isFinite(utcMs)) continue;
    const currency = String(item.country || '').trim().toUpperCase() || 'ALL';
    const title = String(item.title || '').trim();
    if (!title) continue;
    const impact = String(item.impact || 'Low').trim();
    out.push(Object.freeze({
      key: `${currency}|${title}|${new Date(utcMs).toISOString()}`,
      title,
      currency,
      impact,
      isHighImpact: impact === 'High',
      forecast: cleanFigure(item.forecast),
      previous: cleanFigure(item.previous),
      utcMs,
      type: classifyEventTitle(title, currency)
    }));
  }
  return out.sort((a, b) => a.utcMs - b.utcMs || a.title.localeCompare(b.title));
}

const fmtWibHm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ_WIB, hour: '2-digit', minute: '2-digit', hour12: false });
const fmtWibYmd = new Intl.DateTimeFormat('en-CA', { timeZone: TZ_WIB, year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtWibDay = new Intl.DateTimeFormat('id-ID', { timeZone: TZ_WIB, weekday: 'long', day: 'numeric', month: 'short' });
const fmtWibWeekday = new Intl.DateTimeFormat('id-ID', { timeZone: TZ_WIB, weekday: 'long' });

export function wibTime(ms) {
  return fmtWibHm.format(new Date(ms));
}

export function wibDateKey(ms) {
  return fmtWibYmd.format(new Date(ms));
}

/** "Kamis, 10 Des" */
export function wibDayLabel(ms) {
  return fmtWibDay.format(new Date(ms));
}

/** "Kamis" — dipakai untuk "Kamis 02:00 WIB". */
export function wibWeekday(ms) {
  const s = fmtWibWeekday.format(new Date(ms));
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "dalam 7 j 19 m" / "12 m lalu" */
export function describeCountdown(targetMs, nowMs = Date.now()) {
  const diff = targetMs - nowMs;
  const abs = Math.abs(diff);
  const h = Math.floor(abs / HOUR_MS);
  const m = Math.round((abs % HOUR_MS) / MINUTE_MS);
  const body = h > 0 ? `${h} j ${m} m` : `${m} m`;
  return diff >= 0 ? `dalam ${body}` : `${body} lalu`;
}

// ============================================================
// 3. JENDELA JEDA & KLASTER (MURNI)
// ============================================================

function inCurrencies(ev, currencies) {
  return !currencies || currencies.has(ev.currency);
}

/**
 * Jendela jeda entri baru: ±15 menit tiap rilis high-impact, digabung bila
 * bertumpuk. FOMC 02:00 + konpers 02:30 menjadi satu jendela 01:45–02:45.
 */
export function computeFreezeWindows(events = [], { currencies = null, minutes = SHIELD_WINDOW_MINUTES } = {}) {
  const windows = [];
  for (const ev of events) {
    if (!ev.isHighImpact || !inCurrencies(ev, currencies)) continue;
    const startMs = ev.utcMs - minutes * MINUTE_MS;
    const endMs = ev.utcMs + minutes * MINUTE_MS;
    const last = windows[windows.length - 1];
    if (last && startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, endMs);
      last.events.push(ev);
      last.currencies.add(ev.currency);
    } else {
      windows.push({ startMs, endMs, events: [ev], currencies: new Set([ev.currency]) });
    }
  }
  return windows;
}

export function formatWindowWib(win) {
  return `${wibTime(win.startMs)}–${wibTime(win.endMs)}`;
}

/**
 * Klaster rilis high-impact: event yang berjarak ≤ gapMinutes dari event
 * sebelumnya masuk klaster yang sama (FOMC 02:00 + konpers 02:30).
 */
export function clusterHighImpactEvents(events = [], { currencies = null, gapMinutes = 60 } = {}) {
  const clusters = [];
  for (const ev of events) {
    if (!ev.isHighImpact || !inCurrencies(ev, currencies)) continue;
    const last = clusters[clusters.length - 1];
    if (last && ev.utcMs - last.endMs <= gapMinutes * MINUTE_MS) {
      last.events.push(ev);
      last.endMs = Math.max(last.endMs, ev.utcMs);
      last.types.add(ev.type);
      last.currencies.add(ev.currency);
    } else {
      clusters.push({
        startMs: ev.utcMs,
        endMs: ev.utcMs,
        events: [ev],
        types: new Set([ev.type]),
        currencies: new Set([ev.currency])
      });
    }
  }
  return clusters.map((c) => {
    const primaryType = TYPE_PRIORITY.find((t) => c.types.has(t)) || EVENT_TYPE.OTHER;
    return Object.freeze({
      ...c,
      primaryType,
      key: `${new Date(c.startMs).toISOString()}|${[...c.currencies].sort().join('+')}|${primaryType}`
    });
  });
}

/**
 * Klaster yang paling relevan untuk sebuah pertanyaan: yang memuat jenis
 * event itu dan belum lewat lebih dari `lookBackHours`. Untuk ANY, klaster
 * high-impact terdekat.
 */
export function findFocusCluster(events, { type = EVENT_TYPE.ANY, nowMs = Date.now(), currencies = null, lookBackHours = 3 } = {}) {
  const clusters = clusterHighImpactEvents(events, { currencies });
  const minEnd = nowMs - lookBackHours * HOUR_MS;
  return clusters.find((c) => c.endMs >= minEnd && (type === EVENT_TYPE.ANY || c.types.has(type))) || null;
}

/** Klaster high-impact berikutnya setelah `afterMs`, dalam `withinHours`. */
export function findNextCluster(events, { afterMs, currencies = null, withinHours = 48 } = {}) {
  const clusters = clusterHighImpactEvents(events, { currencies });
  const limit = afterMs + withinHours * HOUR_MS;
  return clusters.find((c) => c.startMs > afterMs && c.startMs <= limit) || null;
}

/** Ringkasan satu baris konsensus sebuah event: "f 4.25% · p 4.00%". */
export function formatConsensus(ev) {
  const parts = [];
  if (ev.forecast) parts.push(`f ${ev.forecast}`);
  if (ev.previous) parts.push(`p ${ev.previous}`);
  return parts.join(' · ');
}

// ============================================================
// 4. SNAPSHOT (I/O)
// ============================================================

/**
 * Kalender minggu ini, terstruktur. `available:false` berarti feed tidak
 * terbaca — BUKAN berarti tidak ada agenda.
 *
 * @param {Object} [opts]
 * @param {Function} [opts.fetcher] - pengganti fetchForexFactoryCalendar (test)
 */
export async function getCalendarSnapshot({ fetcher } = {}) {
  const fetchFn = fetcher || fetchForexFactoryCalendar;
  let res;
  try {
    res = await fetchFn();
  } catch (err) {
    res = { events: [], source: 'UNAVAILABLE', error: err.message, fetchedAt: null };
  }
  const available = Boolean(res) && res.source !== 'UNAVAILABLE';
  return {
    available,
    source: res?.source || 'UNAVAILABLE',
    fetchedAt: res?.fetchedAt || null,
    error: res?.error || null,
    events: available ? normalizeCalendarEvents(res.events) : []
  };
}

// ============================================================
// 5. KARTU /kalender (MURNI)
// ============================================================

function escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const MAX_KALENDER_LINES = 45;

/**
 * Kartu /kalender: agenda high-impact mata uang yang diperdagangkan, dari
 * awal hari ini (WIB) sampai akhir minggu feed, plus jendela jeda entri.
 */
export function formatKalenderCard(snapshot, { nowMs = Date.now(), currencies = new Set(TRADED_CURRENCIES) } = {}) {
  const head = '🗓️ <b>KALENDER HIGH-IMPACT · MINGGU INI</b>';
  if (!snapshot?.available) {
    return [
      head,
      '━━━━━━━━━━━━━━━━━━━━',
      `⚠️ Kalender ekonomi tidak terbaca${snapshot?.error ? ` (<code>${escHtml(snapshot.error)}</code>)` : ''}.`,
      'Ini <b>bukan</b> berarti tidak ada agenda — cek jadwal rilis secara manual.'
    ].join('\n');
  }

  const todayKey = wibDateKey(nowMs);
  const relevant = snapshot.events.filter((ev) => ev.isHighImpact
    && currencies.has(ev.currency)
    && wibDateKey(ev.utcMs) >= todayKey);

  const fetched = snapshot.fetchedAt ? `${wibTime(Date.parse(snapshot.fetchedAt))} WIB` : '—';
  const sourceNote = snapshot.source === 'CACHE' && snapshot.error
    ? `cache (feed gagal: ${escHtml(snapshot.error)})`
    : 'Forex Factory';
  const lines = [head, `<i>Sumber ${sourceNote} · dibaca ${fetched} · jam dalam WIB</i>`, '━━━━━━━━━━━━━━━━━━━━'];

  if (!relevant.length) {
    lines.push('Tidak ada agenda high-impact tersisa minggu ini untuk USD, EUR, GBP, JPY, AUD, NZD, CHF.');
    return lines.join('\n');
  }

  const windows = computeFreezeWindows(relevant, { currencies });
  const windowAfterEvent = new Map();
  for (const win of windows) {
    windowAfterEvent.set(win.events[win.events.length - 1].key, win);
  }

  let currentDay = null;
  let shown = 0;
  for (const ev of relevant) {
    if (shown >= MAX_KALENDER_LINES) break;
    const dayKey = wibDateKey(ev.utcMs);
    if (dayKey !== currentDay) {
      currentDay = dayKey;
      lines.push('', `<b>${escHtml(wibDayLabel(ev.utcMs))}</b>`);
    }
    const past = ev.utcMs < nowMs;
    const consensus = formatConsensus(ev);
    lines.push(
      `${past ? '✓' : '•'} <code>${wibTime(ev.utcMs)}</code> ${currencyFlag(ev.currency)} ${escHtml(ev.title)}` +
      (consensus ? ` <i>(${escHtml(consensus)})</i>` : '')
    );
    shown++;
    const win = windowAfterEvent.get(ev.key);
    if (win && win.endMs >= nowMs) {
      lines.push(`   🛡️ <i>jeda entri baru ${formatWindowWib(win)} (${[...win.currencies].join(', ')})</i>`);
    }
  }

  if (relevant.length > shown) lines.push('', `<i>… dan ${relevant.length - shown} agenda lagi.</i>`);

  lines.push(
    '━━━━━━━━━━━━━━━━━━━━',
    '<i>f = konsensus · p = sebelumnya · ✓ = sudah lewat. Feed tidak memuat angka aktual.</i>',
    '<i>🛡️ Sistem tidak membuka posisi baru di instrumen terkait selama jendela jeda; posisi terbuka tetap dengan SL-nya.</i>'
  );
  return lines.join('\n');
}

export default {
  SHIELD_WINDOW_MINUTES,
  TRADED_CURRENCIES,
  EVENT_TYPE,
  EVENT_LABEL,
  classifyEventTitle,
  detectEventTypeInQuestion,
  currencyFlag,
  currenciesForSymbol,
  normalizeCalendarEvents,
  wibTime,
  wibDateKey,
  wibDayLabel,
  wibWeekday,
  describeCountdown,
  computeFreezeWindows,
  formatWindowWib,
  clusterHighImpactEvents,
  findFocusCluster,
  findNextCluster,
  formatConsensus,
  getCalendarSnapshot,
  formatKalenderCard
};
