/**
 * ============================================================
 * eventBriefService.js — Event Brief & gambaran pasar untuk /analisa
 * ============================================================
 * Jawaban /analisa <pertanyaan> yang berdiri di atas data, bukan ingatan
 * model:
 *
 *   • Kalender  : event yang ditanya (FOMC/CPI/NFP/...), jam WIB,
 *                 konsensus vs sebelumnya, event berikutnya, jendela jeda
 *                 entri baru (aturan Volatility Shield ±15 menit).
 *   • Pasar     : harga & spread live, range hari ini vs normal 20 hari,
 *                 zona atas/bawah dan arah H4/D1 dari mesin teknikal.
 *   • Riwayat   : besarnya gerak saat rilis yang sama di masa lalu
 *                 (FOMC: jadwal resmi The Fed + candle broker).
 *   • Narasi AI : 3–4 kalimat dari model, HANYA boleh memakai angka di
 *                 paket data; dicek numberGuard, dibuang bila ada angka
 *                 asing atau (untuk grup non-admin) istilah resep.
 *
 * Kartu untuk grup non-admin tidak memuat nama indikator: zona disebut
 * "zona atas/bawah", arah disebut "naik/turun/campur".
 * ============================================================
 */

import { getCandles, getLiveQuote } from './mt5BridgeService.js';
import { analyzeTimeframe } from '../utils/technicalIndicators.js';
import goldAnalysisService from './goldAnalysisService.js';
import {
  EVENT_TYPE,
  EVENT_LABEL,
  getCalendarSnapshot,
  currenciesForSymbol,
  findFocusCluster,
  findNextCluster,
  computeFreezeWindows,
  formatWindowWib,
  formatConsensus,
  wibTime,
  wibWeekday,
  describeCountdown,
  clusterHighImpactEvents
} from './macroCalendarService.js';
import { getFomcStatementReleases } from '../config/macroEventHistory.js';
import {
  H4_MS,
  D1_MS,
  makeBrokerOffsetResolver,
  calibrateOffsetFromLatestBar,
  computeReleaseReactions,
  summarizeReactions
} from './eventReactionStats.js';
import { collectAllowed, validateNarrativeNumbers, containsRecipeTerms } from './numberGuard.js';
import { getSymbolSpec, normalizeBaseSymbol } from '../config/symbolSpecs.js';
import logger from '../utils/logger.js';

const CACHE_TTL_MS = 4 * 60 * 1000;
const NARRATIVE_MAX_CHARS = 900;
const MONTHS_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

const cache = new Map(); // key -> { at, value }
const inflight = new Map(); // key -> Promise

// ============================================================
// 1. PEMBANTU MURNI
// ============================================================

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function round(v, digits) {
  return Number.isFinite(v) ? Number(v.toFixed(digits)) : null;
}

function fmt(v, digits) {
  return Number.isFinite(v) ? v.toFixed(digits) : '—';
}

/** "2026-10-28" → "28 Okt" */
export function shortDateId(ymd) {
  const [, m, d] = String(ymd).split('-').map(Number);
  return Number.isFinite(m) && Number.isFinite(d) ? `${d} ${MONTHS_ID[m - 1]}` : String(ymd);
}

/** Susunan MA → label tanpa nama indikator. */
export function trendLabel(analysis) {
  const stack = analysis?.movingAverages?.stack;
  if (stack === 'BULLISH_STACK') return 'naik';
  if (stack === 'BEARISH_STACK') return 'turun';
  return stack ? 'campur' : null;
}

/** Zona terdekat di atas & di bawah harga dari level mesin (support/resistance digabung). */
export function nearestZones(analysis, price, count = 2) {
  const lv = analysis?.levels || {};
  const all = [...(lv.resistances || []), ...(lv.supports || [])].map(Number).filter(Number.isFinite);
  const unique = [...new Set(all)];
  if (!Number.isFinite(price)) return { above: [], below: [] };
  return {
    above: unique.filter((x) => x > price).sort((a, b) => a - b).slice(0, count),
    below: unique.filter((x) => x < price).sort((a, b) => b - a).slice(0, count)
  };
}

/** Range bar berjalan (hari ini) dan rata-rata 20 bar D1 selesai sebelumnya. */
export function dailyRangeStats(d1Candles = []) {
  if (d1Candles.length < 22) return { todayHigh: null, todayLow: null, todayRange: null, normalRange: null };
  const today = d1Candles[d1Candles.length - 1];
  const prev = d1Candles.slice(-21, -1);
  const normal = prev.reduce((s, c) => s + (Number(c.high) - Number(c.low)), 0) / prev.length;
  return {
    todayHigh: Number(today.high),
    todayLow: Number(today.low),
    todayRange: Number(today.high) - Number(today.low),
    normalRange: normal
  };
}

/** Markdown model → teks polos yang aman di-escape ke HTML Telegram. */
export function cleanNarrative(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\*\*|__|`/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, NARRATIVE_MAX_CHARS);
}

// ============================================================
// 2. PAKET DATA
// ============================================================

function clusterSummary(cluster, nowMs, digits) {
  if (!cluster) return null;
  const firstEv = cluster.events[0];
  const lastEv = cluster.events[cluster.events.length - 1];
  return {
    type: cluster.primaryType,
    label: EVENT_LABEL[cluster.primaryType] || cluster.primaryType,
    day: wibWeekday(cluster.startMs),
    startWib: wibTime(cluster.startMs),
    endWib: wibTime(cluster.endMs),
    countdown: describeCountdown(cluster.startMs, nowMs),
    released: cluster.startMs <= nowMs,
    items: cluster.events.map((ev) => ({
      timeWib: wibTime(ev.utcMs),
      title: ev.title,
      currency: ev.currency,
      forecast: ev.forecast,
      previous: ev.previous
    })),
    lastTitle: lastEv?.title || firstEv?.title,
    digits
  };
}

/**
 * Menyusun paket data (I/O ke bridge & kalender). Semua angka di kartu dan
 * di prompt narasi berasal dari objek yang dikembalikan fungsi ini.
 */
export async function collectBriefData({ symbol = 'XAUUSD', eventType = null, nowMs = Date.now(), deps = {} }) {
  const base = normalizeBaseSymbol(symbol);
  const spec = getSymbolSpec(base);
  const digits = spec.digits ?? 2;
  const fetchCandles = deps.getCandles || getCandles;
  const fetchQuote = deps.getLiveQuote || getLiveQuote;
  const fetchCalendar = deps.getCalendarSnapshot || getCalendarSnapshot;
  const releasesFor = deps.getReleases || ((type) => (type === EVENT_TYPE.FOMC ? getFomcStatementReleases() : []));

  const [calendar, h4, d1, m15] = await Promise.all([
    fetchCalendar(),
    fetchCandles(spec.brokerSymbol || base, 'H4', 1000, false),
    fetchCandles(spec.brokerSymbol || base, 'D1', 1000, false),
    fetchCandles(spec.brokerSymbol || base, 'M15', 30, true)
  ]);

  let quote = null;
  try {
    quote = await fetchQuote(spec.brokerSymbol || base);
  } catch (err) {
    logger.warn(`[EventBrief] Quote ${base} tidak terbaca: ${err.message}`);
  }

  const sources = [h4?.source, d1?.source, m15?.source];
  const isLive = sources.every((s) => s === 'MT5_LIVE');
  const h4Candles = h4?.candles || [];
  const d1Candles = d1?.candles || [];
  const m15Candles = m15?.candles || [];

  if (h4Candles.length < 60 || d1Candles.length < 30) {
    throw new Error(`Candle ${base} tidak cukup dari broker (H4 ${h4Candles.length}, D1 ${d1Candles.length}).`);
  }

  const lastM15 = m15Candles[m15Candles.length - 1];
  const bid = Number(quote?.bid);
  const ask = Number(quote?.ask);
  const price = Number.isFinite(bid) && bid > 0 ? bid : Number(lastM15?.close);
  const spread = Number.isFinite(bid) && Number.isFinite(ask) && ask > bid ? ask - bid : null;

  const h4Analysis = analyzeTimeframe(h4Candles.slice(-400), { timeframe: 'H4', symbol: base });
  const d1Analysis = analyzeTimeframe(d1Candles.slice(-400), { timeframe: 'D1', symbol: base });
  const zones = nearestZones(h4Analysis, price);
  const daily = dailyRangeStats(d1Candles);

  // Kalender
  const currencies = currenciesForSymbol(base);
  const type = eventType || null;
  let focus = null;
  let next = null;
  let upcoming = [];
  if (calendar.available) {
    focus = type ? findFocusCluster(calendar.events, { type, nowMs, currencies }) : null;
    next = findNextCluster(calendar.events, { afterMs: focus ? focus.endMs : nowMs, currencies, withinHours: 48 });
    if (!type) {
      upcoming = clusterHighImpactEvents(calendar.events, { currencies })
        .filter((c) => c.endMs >= nowMs && c.startMs <= nowMs + 48 * 3600e3)
        .slice(0, 4);
    }
  }
  const windowEvents = [
    ...(focus ? focus.events : []),
    ...(next ? next.events : []),
    ...upcoming.flatMap((c) => c.events)
  ].sort((a, b) => a.utcMs - b.utcMs);
  const freeze = computeFreezeWindows(windowEvents, { currencies })
    .filter((w) => w.endMs >= nowMs)
    .map((w) => ({ window: formatWindowWib(w), day: wibWeekday(w.startMs), label: EVENT_LABEL[w.events[0].type] || w.events[0].title }));

  // Riwayat reaksi
  const historyType = focus?.primaryType || type;
  let history = null;
  const releases = historyType ? releasesFor(historyType) : [];
  if (releases.length) {
    const liveOffset = calibrateOffsetFromLatestBar(m15Candles, nowMs, 15);
    const offsetAt = makeBrokerOffsetResolver({ liveOffsetMinutes: liveOffset, nowMs });
    const h4Rows = computeReleaseReactions(h4Candles, releases, { barMs: H4_MS, baselineBars: 30, offsetAt, nowMs });
    const d1Rows = computeReleaseReactions(d1Candles, releases, { barMs: D1_MS, baselineBars: 20, offsetAt, nowMs });
    const h4Summary = summarizeReactions(h4Rows);
    const d1Summary = summarizeReactions(d1Rows);
    if (h4Summary || d1Summary) {
      history = {
        type: historyType,
        h4: h4Rows.slice(0, 6).map((r) => ({
          date: r.date,
          label: shortDateId(r.date),
          range: round(r.range, digits),
          ratio: round(r.ratio, 1),
          direction: r.change > 0 ? 'naik' : (r.change < 0 ? 'turun' : 'datar')
        })),
        h4MedianRatio: h4Summary ? round(h4Summary.medianRatio, 1) : null,
        h4Count: h4Summary?.count || 0,
        d1MedianRatio: d1Summary ? round(d1Summary.medianRatio, 1) : null,
        d1Count: d1Summary?.count || 0,
        offsetSource: liveOffset === null ? 'ATURAN_EET' : 'KALIBRASI_LIVE'
      };
    }
  }

  return {
    symbol: base,
    digits,
    generatedAtWib: wibTime(nowMs),
    isLive,
    dataSources: [...new Set(sources.filter(Boolean))],
    question: null,
    requestedType: type,
    calendar: {
      available: calendar.available,
      error: calendar.error || null,
      focus: clusterSummary(focus, nowMs, digits),
      next: clusterSummary(next, nowMs, digits),
      upcoming: upcoming.map((c) => clusterSummary(c, nowMs, digits)),
      freeze
    },
    market: {
      price: round(price, digits),
      spread: round(spread, digits),
      todayHigh: round(daily.todayHigh, digits),
      todayLow: round(daily.todayLow, digits),
      todayRange: round(daily.todayRange, digits),
      normalDailyRange: round(daily.normalRange, digits),
      zonesAbove: zones.above.map((z) => round(z, digits)),
      zonesBelow: zones.below.map((z) => round(z, digits)),
      trendH4: trendLabel(h4Analysis),
      trendD1: trendLabel(d1Analysis)
    },
    history
  };
}

// ============================================================
// 3. KARTU (MURNI)
// ============================================================

function agendaLines(summary) {
  return summary.items.map((it) => {
    const consensus = formatConsensus(it);
    return `• <code>${it.timeWib}</code> ${esc(it.title)}${consensus ? ` <i>(${esc(consensus.replace('f ', 'konsensus ').replace('p ', 'sebelumnya '))})</i>` : ''}`;
  });
}

function nextLine(next) {
  if (!next) return null;
  const withConsensus = next.items.find((it) => it.forecast);
  const extra = withConsensus ? ` <i>(${esc(withConsensus.title)} konsensus ${esc(withConsensus.forecast)})</i>` : '';
  return `➡️ Berikutnya: <b>${esc(next.label)}</b> ${esc(next.day)} ${next.startWib} WIB${extra}`;
}

/**
 * Kartu HTML dari paket data. `fullRecipe` hanya menambah keterangan asal
 * zona untuk chat admin; tidak ada nama indikator di kedua versi.
 */
export function formatBriefCard(pack, { fullRecipe = false } = {}) {
  const d = pack.digits;
  const m = pack.market;
  const cal = pack.calendar;
  const focus = cal.focus;
  const lines = [];

  if (pack.requestedType) {
    const label = EVENT_LABEL[pack.requestedType] || pack.requestedType;
    lines.push(`🏦 <b>${esc(label)} · ${esc(pack.symbol)}</b>`);
    if (focus) {
      const presser = focus.items.find((it) => /press conference/i.test(it.title));
      const when = focus.released
        ? `Rilis ${esc(focus.day)} ${focus.startWib} WIB (sudah lewat ${esc(focus.countdown.replace(' lalu', ''))})`
        : `Rilis ${esc(focus.day)} ${focus.startWib} WIB (${esc(focus.countdown)})`;
      lines.push(`<i>${when}${presser && presser.timeWib !== focus.startWib ? ` · konpers ${presser.timeWib}` : ''}</i>`);
    } else if (cal.available) {
      lines.push(`<i>Tidak ada rilis ${esc(label)} di kalender minggu ini.</i>`);
    }
  } else {
    lines.push(`📊 <b>${esc(pack.symbol)} · gambaran pasar</b>`);
  }
  lines.push('━━━━━━━━━━━━━━━━━━━━');

  if (!pack.isLive) {
    lines.push(`🚨 <b>Sumber bukan feed live</b> (<code>${esc(pack.dataSources.join(', '))}</code>) — angka di bawah jangan dipakai eksekusi.`, '');
  }

  if (!cal.available) {
    lines.push(`⚠️ Kalender ekonomi tidak terbaca${cal.error ? ` (<code>${esc(cal.error)}</code>)` : ''}. Jadwal rilis harus dicek manual.`, '');
  } else if (focus) {
    lines.push('📅 <b>Agenda</b>', ...agendaLines(focus));
    const nl = nextLine(cal.next);
    if (nl) lines.push(nl);
    lines.push('');
  } else if (cal.upcoming.length) {
    lines.push('📅 <b>Rilis high-impact 48 jam ke depan</b>');
    for (const up of cal.upcoming) {
      lines.push(`• ${esc(up.day)} <code>${up.startWib}</code> <b>${esc(up.label)}</b> — ${esc(up.items.map((it) => it.title).slice(0, 2).join(', '))}${up.items.length > 2 ? ', …' : ''}`);
    }
    lines.push('');
  } else if (!pack.requestedType) {
    lines.push('📅 Tidak ada rilis high-impact dalam 48 jam ke depan.', '');
  }

  lines.push('💰 <b>Pasar sekarang</b>');
  lines.push(`Harga <code>${fmt(m.price, d)}</code>${m.spread !== null ? ` · spread <code>${fmt(m.spread, d)}</code>` : ''}`);
  if (m.todayRange !== null) {
    lines.push(`Hari ini <code>${fmt(m.todayLow, d)}–${fmt(m.todayHigh, d)}</code> (<code>${fmt(m.todayRange, d)}</code>) · normal <code>${fmt(m.normalDailyRange, d)}</code>/hari`);
  }
  if (m.zonesAbove.length) lines.push(`Zona atas ${m.zonesAbove.map((z) => `<code>${fmt(z, d)}</code>`).join(' · ')}`);
  if (m.zonesBelow.length) lines.push(`Zona bawah ${m.zonesBelow.map((z) => `<code>${fmt(z, d)}</code>`).join(' · ')}`);
  if (m.trendH4 || m.trendD1) {
    lines.push(`Arah H4 <b>${esc(m.trendH4 || '—')}</b> · D1 <b>${esc(m.trendD1 || '—')}</b>${fullRecipe ? ' <i>(zona & arah dari mesin teknikal H4/D1)</i>' : ''}`);
  }

  const h = pack.history;
  if (h && h.h4.length) {
    const label = EVENT_LABEL[h.type] || h.type;
    lines.push('', `📏 <b>Reaksi ${h.h4Count} ${esc(label)} terakhir</b>`, '<i>candle 4 jam yang memuat rilis vs candle 4 jam biasa</i>');
    for (const r of h.h4) {
      const arrow = r.direction === 'naik' ? '▲' : (r.direction === 'turun' ? '▼' : '•');
      lines.push(`• ${esc(r.label)} <code>${fmt(r.range, d)}</code> (${fmt(r.ratio, 1)}×) ${arrow}`);
    }
    const tail = h.d1MedianRatio !== null && h.d1Count
      ? ` Seharian penuh median ${fmt(h.d1MedianRatio, 1)}× hari biasa (${h.d1Count} rapat), jadi geraknya numpuk di sekitar jam rilis.`
      : '';
    if (h.h4MedianRatio !== null) lines.push(`Median <b>${fmt(h.h4MedianRatio, 1)}×</b>.${tail}`);
  }

  if (cal.freeze.length) {
    const parts = cal.freeze.map((f) => `<b>${esc(f.window)}</b> WIB (${esc(f.label)})`);
    lines.push('', `🛡️ <b>Sistem</b>: entri baru dijeda ${parts.join(' dan ')}. Posisi terbuka tetap dengan SL masing-masing.`);
  }

  return lines.join('\n');
}

export function formatBriefFooter(pack) {
  return `<i>Data broker ${pack.generatedAtWib} WIB · edukasi, bukan ajakan transaksi</i>`;
}

// ============================================================
// 4. NARASI (model + pengecekan)
// ============================================================

const SYSTEM_INVESTOR = `
Kamu TheFounderAI, analis pasar The Founder. Kamu menulis untuk member grup investor, bukan trader profesional.

ATURAN DATA (WAJIB):
- Semua angka dan jam yang kamu sebut HARUS sudah ada di blok DATA. Dilarang mengarang level, target, persentase, atau jam baru. Boleh membulatkan, tidak boleh menambah.
- Dilarang menyebut nama indikator atau metode (RSI, ADX, MA, EMA, ATR, VWAP, Fibonacci, order block, skor). Pakai istilah "zona atas", "zona bawah", "rentang normal".
- Feed kalender tidak memuat angka aktual rilis. Jangan pernah menyebut angka aktual.

GAYA:
- Bahasa Indonesia santai tapi profesional, 3 sampai 4 kalimat, maksimal 90 kata, tanpa markdown, tanpa bullet.
- Kalau ada event: jelaskan skenario bersyarat terhadap konsensus (bukan ramalan) dan ingatkan risiko spread melebar serta harga bolak-balik di sekitar jam rilis.
- Jangan memberi ajakan beli atau jual.
`.trim();

const SYSTEM_ADMIN = `
Kamu TheFounderAI, analis kuantitatif The Founder yang menjawab admin internal.

ATURAN DATA (WAJIB):
- Semua angka dan jam yang kamu sebut HARUS sudah ada di blok DATA. Dilarang mengarang level, target, persentase, atau jam baru. Boleh membulatkan, tidak boleh menambah.
- Feed kalender tidak memuat angka aktual rilis. Jangan pernah menyebut angka aktual.

GAYA:
- Bahasa Indonesia padat, 3 sampai 5 kalimat, maksimal 110 kata, tanpa markdown, tanpa bullet.
- Kalau ada event: skenario bersyarat terhadap konsensus, risiko spread dan whipsaw, dan apa artinya untuk eksekusi sistem.
`.trim();

export function buildNarrativePrompt(pack, question) {
  const data = {
    simbol: pack.symbol,
    jam_data_wib: pack.generatedAtWib,
    sumber_live: pack.isLive,
    kalender: pack.calendar,
    pasar: pack.market,
    riwayat_reaksi: pack.history
  };
  return [
    `PERTANYAAN: "${String(question || '').slice(0, 300) || 'Gambaran pasar saat ini'}"`,
    '',
    'DATA (satu-satunya sumber angka):',
    JSON.stringify(data),
    '',
    'Jawab pertanyaan di atas dengan aturan yang berlaku.'
  ].join('\n');
}

/**
 * @returns {Promise<{status: 'OK'|'REJECTED_NUMBERS'|'REJECTED_RECIPE'|'FAILED'|'EMPTY', text: string|null, detail?: any}>}
 */
export async function generateCheckedNarrative(pack, question, { fullRecipe = false, ask = null } = {}) {
  const askFn = ask || ((prompt, system) => goldAnalysisService.askWithNumbers(prompt, system, { temperature: 0.2, timeout: 60000 }));
  let raw;
  try {
    raw = await askFn(buildNarrativePrompt(pack, question), fullRecipe ? SYSTEM_ADMIN : SYSTEM_INVESTOR);
  } catch (err) {
    logger.warn(`[EventBrief] Narasi gagal: ${err.message}`);
    return { status: 'FAILED', text: null, detail: err.message };
  }
  const text = cleanNarrative(raw);
  if (!text) return { status: 'EMPTY', text: null };
  if (!fullRecipe && containsRecipeTerms(text)) {
    logger.warn('[EventBrief] Narasi dibuang: memuat istilah resep untuk grup non-admin.');
    return { status: 'REJECTED_RECIPE', text: null };
  }
  const check = validateNarrativeNumbers(text, collectAllowed(pack));
  if (!check.ok) {
    logger.warn({ unknownNumbers: check.unknownNumbers, unknownTimes: check.unknownTimes }, '[EventBrief] Narasi dibuang: angka di luar paket data.');
    return { status: 'REJECTED_NUMBERS', text: null, detail: check };
  }
  return { status: 'OK', text };
}

// ============================================================
// 5. PINTU MASUK
// ============================================================

/**
 * Event Brief (bila eventType ada) atau gambaran pasar.
 *
 * @param {Object} p
 * @param {string} [p.question]
 * @param {string} [p.symbol='XAUUSD']
 * @param {string|null} [p.eventType] - EVENT_TYPE.*
 * @param {boolean} [p.fullRecipe=false] - true hanya untuk chat admin
 * @param {boolean} [p.withNarrative=true]
 * @param {number} [p.nowMs]
 * @param {Object} [p.deps] - pengganti I/O untuk test
 * @returns {Promise<{ok: boolean, html?: string, error?: string, pack?: Object, narrativeStatus?: string, cached?: boolean}>}
 */
export async function buildBrief({ question = '', symbol = 'XAUUSD', eventType = null, fullRecipe = false, withNarrative = true, nowMs = Date.now(), deps = {} } = {}) {
  const key = `${normalizeBaseSymbol(symbol)}|${eventType || 'GEN'}|${fullRecipe ? 'A' : 'I'}|${withNarrative ? 'N' : '-'}`;
  const useCache = !deps.noCache;
  const hit = useCache ? cache.get(key) : null;
  if (hit && nowMs - hit.at < CACHE_TTL_MS) return { ...hit.value, cached: true };
  if (useCache && inflight.has(key)) return inflight.get(key);

  const task = (async () => {
    let pack;
    try {
      pack = await collectBriefData({ symbol, eventType, nowMs, deps });
    } catch (err) {
      logger.warn(`[EventBrief] Data ${symbol} gagal: ${err.message}`);
      return { ok: false, error: err.message };
    }

    let narrative = { status: 'SKIPPED', text: null };
    if (withNarrative) {
      narrative = await generateCheckedNarrative(pack, question, { fullRecipe, ask: deps.ask || null });
    }

    const parts = [formatBriefCard(pack, { fullRecipe })];
    if (narrative.text) parts.push('', '🧠 <b>Pandangan TheFounderAI</b>', esc(narrative.text));
    parts.push('━━━━━━━━━━━━━━━━━━━━', formatBriefFooter(pack));
    const value = { ok: true, html: parts.join('\n'), pack, narrativeStatus: narrative.status };
    if (useCache) cache.set(key, { at: nowMs, value });
    return value;
  })();

  if (useCache) inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}

export function clearBriefCache() {
  cache.clear();
  inflight.clear();
}

export default {
  buildBrief,
  collectBriefData,
  formatBriefCard,
  generateCheckedNarrative,
  buildNarrativePrompt,
  clearBriefCache,
  trendLabel,
  nearestZones,
  dailyRangeStats,
  cleanNarrative,
  shortDateId
};
