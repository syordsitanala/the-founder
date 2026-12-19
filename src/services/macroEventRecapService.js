/**
 * ============================================================
 * macroEventRecapService.js — Rekap otomatis pasca-rilis makro
 * ============================================================
 * 30 menit setelah klaster rilis high-impact USD terakhir (default FOMC &
 * CPI), satu kartu rekap dikirim ke grup admin + grup investor:
 *
 *   • konsensus tiap rilis (forecast/previous dari Forex Factory),
 *   • reaksi XAUUSD dari candle M5 broker (harga sebelum rilis, tertinggi &
 *     terendah 30 menit pertama, harga sekarang, rentang sejak rilis
 *     dibanding rata-rata rentang 1 jam sebelum rilis),
 *   • gerak pair USD (EURUSD, GBPUSD, USDJPY),
 *   • jendela Volatility Shield yang berlaku,
 *   • blok akun MT5 milik grup tujuan (equity, floating, posisi aktif).
 *
 * Aturan kejujuran data:
 *   • Feed Forex Factory TIDAK memuat angka aktual. Kartu mengatakannya
 *     terang-terangan, tidak menebak "hawkish/dovish".
 *   • Candle bridge berlabel UTC padahal jam server broker (EET, +2/+3 jam).
 *     Offset dihitung dari bar terakhir dan diverifikasi; bila meragukan,
 *     rekap ditunda ke tick berikutnya — tidak ada angka yang dipaksakan.
 *   • Data akun yang gagal dibaca ditulis "tidak terbaca", bukan 0.
 *   • Kartu bebas istilah indikator (aman untuk grup investor).
 *
 * Idempotensi: dokumen `founder_macro_event_recaps/{clusterKey}` diklaim
 * dengan create() sebelum kirim. Klaster yang sudah diklaim tidak pernah
 * dikirim ulang, termasuk oleh instance lain.
 * ============================================================
 */

import admin from 'firebase-admin';
import * as telegramService from './telegramService.js';
import { getCandles, getBatchCandles, getLiveBrokerData } from './mt5BridgeService.js';
import { getSecondaryAccountConfig, parseIdList } from '../config/mt5Accounts.js';
import { getSharedSecondaryClient } from './mt5SecondaryBridgeClient.js';
import { resolveChatAccount, getInvestorGroups } from '../config/chatAccounts.js';
import { getSymbolSpec } from '../config/symbolSpecs.js';
import {
  getCalendarSnapshot,
  clusterHighImpactEvents,
  currenciesForSymbol,
  computeFreezeWindows,
  formatWindowWib,
  wibTime,
  wibWeekday,
  EVENT_LABEL,
  formatConsensus
} from './macroCalendarService.js';
import logger from '../utils/logger.js';

export const MACRO_RECAPS_COLLECTION = 'founder_macro_event_recaps';
export const RECAP_DELAY_MINUTES = 30;
export const RECAP_STALE_HOURS = 3;
/** FOMC & CPI (keputusan 9 Des 2026) + NFP (rekomendasi yang disetujui hari yang sama). */
export const DEFAULT_EVENT_TYPES = Object.freeze(['FOMC', 'CPI', 'NFP']);
export const USD_PAIRS = Object.freeze(['EURUSD', 'GBPUSD', 'USDJPY']);

/** Rekap yang terkirim antara 22:00 dan 06:00 WIB masuk tanpa bunyi supaya investor tidak terbangun. */
export const QUIET_HOURS_WIB = Object.freeze({ startHour: 22, endHour: 6 });

const fmtWibHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false });

/** true bila `ms` jatuh di jam tenang WIB (22:00–05:59). */
export function isQuietHourWib(ms) {
  const hour = Number(fmtWibHour.format(new Date(ms))) % 24;
  return hour >= QUIET_HOURS_WIB.startHour || hour < QUIET_HOURS_WIB.endHour;
}

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const M5_MS = 5 * MINUTE_MS;
/** 160 bar M5 ≈ 13 jam: 8 jam sebelum rilis + jendela rekap s/d 3,5 jam sesudahnya. */
const M5_BAR_COUNT = 160;
const PRE_RELEASE_AVG_HOURS = 8;
const MIN_BARS_PER_HOUR_BUCKET = 6;
const MIN_HOUR_BUCKETS = 4;
const MAX_OFFSET_MS = 4 * HOUR_MS;
const LIVE_FRESH_MS = 5 * MINUTE_MS;

// ============================================================
// 1. KONFIGURASI
// ============================================================

/**
 * @returns {{enabled: boolean, eventTypes: string[], chatIds: string[]}}
 */
export function getMacroRecapConfig(env = process.env) {
  const enabled = String(env.MACRO_RECAP_ENABLED ?? '').trim().toLowerCase() !== 'false';
  const typesRaw = parseIdList(env.MACRO_RECAP_EVENT_TYPES).map((s) => s.toUpperCase());
  const eventTypes = typesRaw.length ? typesRaw : [...DEFAULT_EVENT_TYPES];

  const explicit = parseIdList(env.MACRO_RECAP_CHAT_IDS);
  let chatIds;
  if (explicit.length) {
    chatIds = explicit;
  } else {
    const investors = getInvestorGroups(env);
    chatIds = [...parseIdList(env.FOUNDER_ADMIN_CHAT_ID), ...investors.gold, ...investors.forex];
  }
  return { enabled, eventTypes, chatIds: [...new Set(chatIds.map(String))] };
}

// ============================================================
// 2. JADWAL (MURNI)
// ============================================================

/** ID dokumen Firestore dari kunci klaster (tanpa '/', aman untuk path). */
export function recapDocId(cluster) {
  return String(cluster.key).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 200);
}

/**
 * Status jadwal tiap klaster yang jenisnya diaktifkan.
 * Jatuh tempo: endMs + 30 mnt ≤ now ≤ endMs + 3 jam.
 */
export function evaluateClusterSchedule(events, {
  nowMs,
  eventTypes = DEFAULT_EVENT_TYPES,
  delayMinutes = RECAP_DELAY_MINUTES,
  staleHours = RECAP_STALE_HOURS
} = {}) {
  const clusters = clusterHighImpactEvents(events, { currencies: currenciesForSymbol('XAUUSD') });
  return clusters
    .filter((c) => eventTypes.includes(c.primaryType))
    .map((cluster) => {
      const dueAtMs = cluster.endMs + delayMinutes * MINUTE_MS;
      const staleAtMs = cluster.endMs + staleHours * HOUR_MS;
      let status = 'DUE';
      if (nowMs < dueAtMs) status = 'NOT_DUE';
      else if (nowMs > staleAtMs) status = 'STALE';
      return { cluster, status, dueAtMs, staleAtMs };
    });
}

export function findDueClusters(events, opts = {}) {
  return evaluateClusterSchedule(events, opts).filter((x) => x.status === 'DUE').map((x) => x.cluster);
}

// ============================================================
// 3. REAKSI HARGA (MURNI)
// ============================================================

function lastSundayUtcMs(year, monthIndex) {
  const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0, 1, 0, 0, 0));
  return lastDay.getTime() - lastDay.getUTCDay() * 24 * HOUR_MS;
}

/**
 * Offset jam server yang DIHARAPKAN saat `nowMs`.
 *
 * Default: aturan EET/EEST server Trive (+2 jam musim dingin, +3 jam saat
 * DST Eropa: Minggu terakhir Maret 01:00Z s/d Minggu terakhir Oktober
 * 01:00Z) — aturan yang sama dengan quantValidationSuite.getEuDstBrokerOffsetSeconds.
 * Broker lain: set MACRO_RECAP_BROKER_UTC_OFFSET_HOURS (offset tetap, jam).
 */
export function expectedBrokerOffsetMs(nowMs, env = process.env) {
  const override = String(env.MACRO_RECAP_BROKER_UTC_OFFSET_HOURS ?? '').trim();
  if (override !== '' && Number.isFinite(Number(override))) return Number(override) * HOUR_MS;
  const year = new Date(nowMs).getUTCFullYear();
  const summer = nowMs >= lastSundayUtcMs(year, 2) && nowMs < lastSundayUtcMs(year, 9);
  return (summer ? 3 : 2) * HOUR_MS;
}

/**
 * Offset jam server broker terhadap UTC dari bar M5 terakhir (bar berjalan),
 * dibulatkan ke 30 menit.
 *
 * Pembulatan saja tidak bisa membedakan bar basi dari bar segar: bar yang
 * terlambat 25 menit dibulatkan ke offset yang salah dan "terlihat" segar.
 * Karena itu hasilnya wajib sama dengan offset yang diharapkan
 * (`expectedOffsetMs`); bila berbeda, jam server dianggap meragukan dan
 * rekap ditunda — bukan dihitung dengan bar yang mungkin salah.
 *
 * @returns {{ok: true, offsetMs: number} | {ok: false, reason: string}}
 */
export function computeBrokerOffset(candles, nowMs, { expectedOffsetMs = null } = {}) {
  const last = Array.isArray(candles) && candles.length ? candles[candles.length - 1] : null;
  const lastMs = last ? Date.parse(last.time) : NaN;
  if (!Number.isFinite(lastMs)) return { ok: false, reason: 'NO_BARS' };

  const raw = lastMs + M5_MS / 2 - nowMs;
  const snapped = Math.round(raw / (30 * MINUTE_MS)) * 30 * MINUTE_MS;
  if (snapped < 0 || snapped > MAX_OFFSET_MS) {
    return { ok: false, reason: `BROKER_OFFSET_OUT_OF_RANGE (${Math.round(raw / MINUTE_MS)} mnt)` };
  }
  if (Number.isFinite(expectedOffsetMs) && snapped !== expectedOffsetMs) {
    const impliedAgeMin = Math.round((expectedOffsetMs - raw + M5_MS / 2) / MINUTE_MS);
    return {
      ok: false,
      reason: `BROKER_CLOCK_UNCERTAIN (terukur ${snapped / MINUTE_MS} mnt, diharapkan ${expectedOffsetMs / MINUTE_MS} mnt; bar terakhir ±${impliedAgeMin} mnt)`
    };
  }
  const ageMs = nowMs - (lastMs - snapped);
  if (ageMs < -5 * MINUTE_MS || ageMs > 20 * MINUTE_MS) {
    return { ok: false, reason: `BROKER_CLOCK_UNCERTAIN (bar terakhir ${Math.round(ageMs / MINUTE_MS)} mnt)` };
  }
  return { ok: true, offsetMs: snapped };
}

function toRealBars(candles, offsetMs) {
  return (candles || [])
    .map((c) => ({
      openMs: Date.parse(c.time) - offsetMs,
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close)
    }))
    .filter((b) => Number.isFinite(b.openMs) && [b.open, b.high, b.low, b.close].every(Number.isFinite))
    .sort((a, b) => a.openMs - b.openMs);
}

function round(v, digits) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/**
 * Reaksi harga di sekitar rilis, dari bar M5 (jam server) + offset broker.
 *
 * @returns {{ok: true, ...}|{ok: false, reason: string}}
 */
export function computeReleaseReaction(candles, { releaseMs, nowMs, offsetMs, digits = 2 }) {
  const bars = toRealBars(candles, offsetMs).filter((b) => b.openMs <= nowMs);
  const pre = bars.filter((b) => b.openMs + M5_MS <= releaseMs);
  if (!pre.length) return { ok: false, reason: 'NO_PRE_RELEASE_BAR' };
  const preBar = pre[pre.length - 1];
  const preReleaseAtMs = preBar.openMs + M5_MS;
  if (releaseMs - preReleaseAtMs > 15 * MINUTE_MS) {
    return { ok: false, reason: 'PRE_RELEASE_GAP' };
  }

  const since = bars.filter((b) => b.openMs >= releaseMs);
  const first30 = since.filter((b) => b.openMs < releaseMs + 30 * MINUTE_MS);
  if (!first30.length) return { ok: false, reason: 'NO_POST_RELEASE_BARS' };

  const preRelease = preBar.close;
  const high30 = Math.max(...first30.map((b) => b.high));
  const low30 = Math.min(...first30.map((b) => b.low));
  const highSince = Math.max(...since.map((b) => b.high));
  const lowSince = Math.min(...since.map((b) => b.low));
  const lastBar = since[since.length - 1];
  const latest = lastBar.close;
  const latestAtMs = Math.min(nowMs, lastBar.openMs + M5_MS);

  // Rata-rata rentang 1 jam dalam 8 jam sebelum rilis (ember sejajar jam rilis)
  const hourRanges = [];
  for (let i = 0; i < PRE_RELEASE_AVG_HOURS; i++) {
    const end = releaseMs - i * HOUR_MS;
    const start = end - HOUR_MS;
    const bucket = pre.filter((b) => b.openMs >= start && b.openMs < end);
    if (bucket.length >= MIN_BARS_PER_HOUR_BUCKET) {
      hourRanges.push(Math.max(...bucket.map((b) => b.high)) - Math.min(...bucket.map((b) => b.low)));
    }
  }
  const avgHourRange = hourRanges.length >= MIN_HOUR_BUCKETS
    ? hourRanges.reduce((s, v) => s + v, 0) / hourRanges.length
    : null;
  const rangeSince = highSince - lowSince;
  const rangeRatio = avgHourRange && avgHourRange > 0 ? rangeSince / avgHourRange : null;

  return {
    ok: true,
    preRelease: round(preRelease, digits),
    preReleaseAtMs,
    high30: round(high30, digits),
    low30: round(low30, digits),
    high30Move: round(high30 - preRelease, digits),
    low30Move: round(low30 - preRelease, digits),
    highSince: round(highSince, digits),
    lowSince: round(lowSince, digits),
    rangeSince: round(rangeSince, digits),
    avgHourRange: round(avgHourRange, digits),
    rangeRatio: round(rangeRatio, 1),
    latest: round(latest, digits),
    latestChange: round(latest - preRelease, digits),
    latestAtMs,
    hourBuckets: hourRanges.length
  };
}

/** Perubahan % pair dari harga sebelum rilis ke harga terakhir; null bila data kurang. */
export function computePairChangePct(candles, { releaseMs, nowMs, offsetMs }) {
  const bars = toRealBars(candles, offsetMs).filter((b) => b.openMs <= nowMs);
  const pre = bars.filter((b) => b.openMs + M5_MS <= releaseMs);
  const since = bars.filter((b) => b.openMs >= releaseMs);
  if (!pre.length || !since.length) return null;
  const preBar = pre[pre.length - 1];
  if (releaseMs - (preBar.openMs + M5_MS) > 15 * MINUTE_MS) return null;
  const p0 = preBar.close;
  const p1 = since[since.length - 1].close;
  if (!(p0 > 0)) return null;
  return round(((p1 - p0) / p0) * 100, 2);
}

// ============================================================
// 4. FORMAT KARTU (MURNI)
// ============================================================

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtPrice(v, digits) {
  return Number.isFinite(v) ? Number(v).toFixed(digits) : '—';
}

function fmtMove(v, digits) {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(digits)}`;
}

function fmtUsd(v, signed = false) {
  if (!Number.isFinite(v)) return '—';
  const body = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${v < 0 ? '-' : (signed ? '+' : '')}$${body}`;
}

function fmtPct(v) {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(2)}%`;
}

/** "Rilis Kamis 02:00 WIB · konpers 02:30 WIB" */
export function formatReleaseLine(cluster) {
  const conference = cluster.events.find((e) => /press conference/i.test(e.title));
  const releaseTimes = [...new Set(
    cluster.events.filter((e) => e !== conference).map((e) => wibTime(e.utcMs))
  )];
  const first = cluster.events[0];
  let line = `Rilis ${wibWeekday(first.utcMs)} ${releaseTimes.length ? releaseTimes.join(' & ') : wibTime(first.utcMs)} WIB`;
  if (conference) line += ` · konpers ${wibTime(conference.utcMs)} WIB`;
  return line;
}

/**
 * Blok akun: "🤖 Akun #login: equity … · floating … · n posisi aktif".
 * @param {{label: string}} account
 * @param {{ok: boolean, equity?: number, balance?: number, positions?: number, reason?: string}} snap
 */
export function formatAccountLine(account, snap) {
  if (!snap?.ok) {
    return `🤖 Akun ${esc(account.label)}: data akun tidak terbaca saat rekap dibuat${snap?.reason ? ` (${esc(snap.reason)})` : ''}.`;
  }
  const floating = Number.isFinite(snap.equity) && Number.isFinite(snap.balance) ? snap.equity - snap.balance : null;
  return `🤖 Akun ${esc(account.label)}: equity <b>${fmtUsd(snap.equity)}</b> · floating ${fmtUsd(floating, true)} · ${snap.positions} posisi aktif`;
}

/**
 * Kartu rekap lengkap untuk satu chat.
 */
export function formatMacroRecap({ cluster, market, pairs = {}, accountLine, digits = 2 }) {
  const label = EVENT_LABEL[cluster.primaryType] || 'Rilis high-impact';
  const consensusLines = cluster.events
    .map((e) => ({ e, c: formatConsensus(e) }))
    .filter((x) => x.c)
    .map((x) => `• ${esc(x.e.title)}: ${esc(x.c)}`);

  const windows = computeFreezeWindows(cluster.events, { currencies: currenciesForSymbol('XAUUSD') });
  const shieldLine = windows.length
    ? `🛡️ Volatility Shield: entri baru dijeda ${windows.map(formatWindowWib).join(' & ')} WIB`
    : null;

  const preLabel = market.preReleaseAtMs < cluster.startMs
    ? `Sebelum rilis (${wibTime(market.preReleaseAtMs)})`
    : 'Sebelum rilis';
  const ratioText = Number.isFinite(market.rangeRatio)
    ? ` = ${market.rangeRatio.toFixed(1)}× rata-rata 1 jam`
    : ' <i>(pembanding rata-rata 1 jam tidak cukup data)</i>';

  const pairText = USD_PAIRS.map((p) => `${p} ${fmtPct(pairs[p])}`).join(' · ');

  const lines = [
    `🏦 <b>REKAP ${esc(label.toUpperCase())} · XAUUSD</b>`,
    `<i>${esc(formatReleaseLine(cluster))}</i>`,
    '━━━━━━━━━━━━━━━━━━━━'
  ];
  if (consensusLines.length) {
    lines.push('📋 <b>Konsensus</b> <i>(f = perkiraan · p = sebelumnya)</i>', ...consensusLines);
  }
  lines.push(
    '<i>Feed kalender tidak memuat angka aktual — cek rilis resmi untuk angkanya.</i>',
    '',
    '📈 <b>Reaksi XAUUSD</b> <i>(data broker)</i>',
    `• ${preLabel}: <b>${fmtPrice(market.preRelease, digits)}</b>`,
    `• 30 mnt pertama: tertinggi <b>${fmtPrice(market.high30, digits)}</b> (${fmtMove(market.high30Move, digits)}) · terendah <b>${fmtPrice(market.low30, digits)}</b> (${fmtMove(market.low30Move, digits)})`,
    `• Sekarang (${wibTime(market.latestAtMs)}): <b>${fmtPrice(market.latest, digits)}</b> (${fmtMove(market.latestChange, digits)})`,
    `• Rentang sejak rilis: <b>${fmtPrice(market.rangeSince, digits)}</b>${ratioText}`,
    `• Pair USD: ${pairText}`,
    ''
  );
  if (shieldLine) lines.push(shieldLine);
  if (accountLine) lines.push(accountLine);
  lines.push(
    '━━━━━━━━━━━━━━━━━━━━',
    `<i>Data broker s/d ${wibTime(market.latestAtMs)} WIB · edukasi, bukan ajakan transaksi</i>`
  );
  return lines.join('\n');
}

// ============================================================
// 5. PENYIMPANAN KLAIM (IDEMPOTENSI)
// ============================================================

export function createMemoryRecapStore() {
  const docs = new Map();
  const clone = (v) => (v === undefined || v === null ? null : JSON.parse(JSON.stringify(v)));
  return {
    kind: 'memory',
    async get(id) {
      return clone(docs.get(id));
    },
    async claim(id, data) {
      if (docs.has(id)) return { ok: false, reason: 'ALREADY_CLAIMED' };
      docs.set(id, { ...clone(data), status: 'SENDING', claimedAt: new Date().toISOString() });
      return { ok: true };
    },
    async finish(id, patch) {
      const cur = docs.get(id) || {};
      docs.set(id, { ...cur, ...clone(patch), finishedAt: new Date().toISOString() });
    },
    _dump: () => [...docs.entries()].map(([id, d]) => ({ id, ...clone(d) }))
  };
}

export function createFirestoreRecapStore(db) {
  const col = db.collection(MACRO_RECAPS_COLLECTION);
  return {
    kind: 'firestore',
    async get(id) {
      const snap = await col.doc(id).get();
      return snap.exists ? snap.data() : null;
    },
    async claim(id, data) {
      try {
        await col.doc(id).create({ ...data, status: 'SENDING', claimedAt: new Date().toISOString() });
        return { ok: true };
      } catch (err) {
        if (err?.code === 6 || /already exists/i.test(String(err?.message || ''))) {
          return { ok: false, reason: 'ALREADY_CLAIMED' };
        }
        return { ok: false, reason: 'CLAIM_FAILED', error: String(err?.message || err) };
      }
    },
    async finish(id, patch) {
      await col.doc(id).set({ ...patch, finishedAt: new Date().toISOString() }, { merge: true });
    }
  };
}

let defaultStore = null;

/** Firestore bila tersedia, memori bila tidak (mis. jalan lokal tanpa kredensial). */
export function getDefaultRecapStore() {
  if (defaultStore) return defaultStore;
  try {
    if (admin.apps && admin.apps.length > 0) {
      defaultStore = createFirestoreRecapStore(admin.firestore());
      return defaultStore;
    }
  } catch {
    // jatuh ke memori
  }
  defaultStore = createMemoryRecapStore();
  return defaultStore;
}

// ============================================================
// 6. DATA LIVE (I/O, bisa diganti untuk test)
// ============================================================

function snapFromLive(live, account, nowMs) {
  const acc = live?.account;
  if (!acc) return { ok: false, reason: 'bridge menjawab tanpa data akun' };
  if (acc.login !== undefined && acc.login !== null && String(acc.login) !== String(account.login)) {
    return { ok: false, reason: `bridge melayani akun #${acc.login}` };
  }
  const fetchedMs = live.fetchedAt ? Date.parse(live.fetchedAt) : NaN;
  if (Number.isFinite(fetchedMs) && nowMs - fetchedMs > LIVE_FRESH_MS) {
    return { ok: false, reason: `data terakhir ${wibTime(fetchedMs)} WIB` };
  }
  const equity = Number(acc.equity);
  const balance = Number(acc.balance);
  if (!Number.isFinite(equity) || !Number.isFinite(balance)) return { ok: false, reason: 'saldo/equity kosong' };
  return { ok: true, equity, balance, positions: Array.isArray(live.positions) ? live.positions.length : 0 };
}

async function defaultPrimaryLive() {
  return getLiveBrokerData(true);
}

async function defaultAcc2Live(env) {
  const cfg = getSecondaryAccountConfig(env);
  if (!cfg.isConfigured) throw new Error('akun kedua belum terhubung');
  return getSharedSecondaryClient(cfg).getLive({ force: true });
}

async function readAccountSnap(account, deps, cache) {
  if (cache.has(account.kind)) return cache.get(account.kind);
  let snap;
  try {
    const live = account.kind === 'acc2'
      ? await (deps.acc2Live ? deps.acc2Live() : defaultAcc2Live(deps.env))
      : await (deps.primaryLive ? deps.primaryLive() : defaultPrimaryLive());
    snap = snapFromLive(live, account, deps.nowMs);
  } catch (err) {
    snap = { ok: false, reason: String(err?.message || err).slice(0, 120) };
  }
  cache.set(account.kind, snap);
  return snap;
}

/**
 * Reaksi XAUUSD + pair USD untuk satu klaster.
 * @returns {Promise<{ok: true, market, pairs, offsetMs} | {ok: false, reason: string}>}
 */
export async function buildMarketReaction(cluster, deps = {}) {
  const nowMs = deps.nowMs ?? Date.now();
  const digits = getSymbolSpec('XAUUSD').digits ?? 2;
  const candleFetcher = deps.candleFetcher || ((sym, tf, n) => getCandles(sym, tf, n, true));
  const batchFetcher = deps.batchFetcher || ((syms, tf, n) => getBatchCandles(syms, tf, n, true));

  let gold;
  try {
    gold = await candleFetcher('XAUUSD', 'M5', M5_BAR_COUNT);
  } catch (err) {
    return { ok: false, reason: `CANDLE_FETCH_FAILED: ${String(err?.message || err).slice(0, 120)}` };
  }
  if (!gold || gold.source !== 'MT5_LIVE' || !Array.isArray(gold.candles) || !gold.candles.length) {
    return { ok: false, reason: `CANDLE_SOURCE_${gold?.source || 'EMPTY'}` };
  }

  const offset = computeBrokerOffset(gold.candles, nowMs, {
    expectedOffsetMs: expectedBrokerOffsetMs(nowMs, deps.env || process.env)
  });
  if (!offset.ok) return { ok: false, reason: offset.reason };

  const market = computeReleaseReaction(gold.candles, {
    releaseMs: cluster.startMs,
    nowMs,
    offsetMs: offset.offsetMs,
    digits
  });
  if (!market.ok) return { ok: false, reason: market.reason };

  const pairs = {};
  try {
    const map = await batchFetcher([...USD_PAIRS], 'M5', M5_BAR_COUNT);
    for (const p of USD_PAIRS) {
      const d = map?.get ? map.get(p) : map?.[p];
      pairs[p] = d && d.source === 'MT5_LIVE'
        ? computePairChangePct(d.candles, { releaseMs: cluster.startMs, nowMs, offsetMs: offset.offsetMs })
        : null;
    }
  } catch (err) {
    logger.warn({ reason: String(err?.message || err).slice(0, 120) }, '[MacroRecap] Candle pair USD gagal; ditulis "—"');
    for (const p of USD_PAIRS) pairs[p] = null;
  }

  return { ok: true, market, pairs, offsetMs: offset.offsetMs };
}

// ============================================================
// 7. TICK
// ============================================================

/**
 * Dipanggil tiap tick cron (15 menit). Mengirim rekap untuk klaster yang
 * jatuh tempo dan belum pernah diklaim.
 *
 * @param {Object} [options]
 * @param {number} [options.nowMs]
 * @param {Object} [options.env]
 * @param {Object} [options.snapshot] - hasil getCalendarSnapshot (test)
 * @param {Function} [options.calendarFetcher]
 * @param {Function} [options.candleFetcher] - (sym, tf, count) → {source, candles}
 * @param {Function} [options.batchFetcher] - (syms, tf, count) → Map
 * @param {Function} [options.primaryLive] - () → live akun utama
 * @param {Function} [options.acc2Live] - () → live akun kedua
 * @param {Function} [options.sender] - (chatId, html) → {success}
 * @param {Object} [options.store]
 */
export async function runMacroRecapTick(options = {}) {
  const env = options.env || process.env;
  const cfg = getMacroRecapConfig(env);
  if (!cfg.enabled) return { success: true, skipped: 'DISABLED' };
  if (!cfg.chatIds.length) return { success: true, skipped: 'NO_CHAT_ID' };

  const nowMs = options.nowMs ?? Date.now();
  const snapshot = options.snapshot || await getCalendarSnapshot({ fetcher: options.calendarFetcher });
  if (!snapshot?.available) {
    return { success: true, skipped: 'CALENDAR_UNAVAILABLE', error: snapshot?.error || null };
  }

  const schedule = evaluateClusterSchedule(snapshot.events, { nowMs, eventTypes: cfg.eventTypes });
  const due = schedule.filter((x) => x.status === 'DUE');
  if (!due.length) {
    const upcoming = schedule
      .filter((x) => x.status === 'NOT_DUE')
      .slice(0, 3)
      .map((x) => ({ type: x.cluster.primaryType, dueAt: new Date(x.dueAtMs).toISOString() }));
    return { success: true, skipped: 'NOTHING_DUE', upcoming };
  }

  const store = options.store || getDefaultRecapStore();
  const sender = options.sender || ((chatId, html, sendOpts = {}) => telegramService.sendTelegramMessage(chatId, html, sendOpts));
  const silent = isQuietHourWib(nowMs);
  const results = [];

  for (const { cluster } of due) {
    const docId = recapDocId(cluster);
    try {
      const existing = await store.get(docId);
      if (existing) {
        results.push({ key: cluster.key, status: 'ALREADY_HANDLED', previous: existing.status || null });
        continue;
      }

      // Data pasar dulu: bila gagal, klaster TIDAK diklaim dan dicoba lagi tick berikutnya.
      const reaction = await buildMarketReaction(cluster, {
        nowMs,
        env,
        candleFetcher: options.candleFetcher,
        batchFetcher: options.batchFetcher
      });
      if (!reaction.ok) {
        logger.warn({ cluster: cluster.key, reason: reaction.reason }, '[MacroRecap] Data pasar belum layak; dicoba lagi tick berikutnya');
        results.push({ key: cluster.key, status: 'RETRY_LATER', reason: reaction.reason });
        continue;
      }

      const m = reaction.market;
      const reactionSummary = {
        type: cluster.primaryType,
        startMs: cluster.startMs,
        endMs: cluster.endMs,
        preRelease: m.preRelease,
        high: m.high30,
        low: m.low30,
        latest: m.latest,
        rangeSince: m.rangeSince,
        avgHourRange: m.avgHourRange,
        rangeRatio: m.rangeRatio
      };

      const claim = await store.claim(docId, {
        clusterKey: cluster.key,
        type: cluster.primaryType,
        startIso: new Date(cluster.startMs).toISOString(),
        endIso: new Date(cluster.endMs).toISOString(),
        events: cluster.events.map((e) => ({
          title: e.title, currency: e.currency, utcMs: e.utcMs, forecast: e.forecast, previous: e.previous
        })),
        targets: cfg.chatIds,
        reaction: reactionSummary,
        brokerOffsetMinutes: Math.round(reaction.offsetMs / MINUTE_MS)
      });
      if (!claim.ok) {
        results.push({ key: cluster.key, status: claim.reason, error: claim.error || null });
        continue;
      }

      const accountCache = new Map();
      const delivered = [];
      const failed = [];
      for (const chatId of cfg.chatIds) {
        const account = resolveChatAccount(chatId, env);
        const snap = await readAccountSnap(account, { ...options, env, nowMs }, accountCache);
        const html = formatMacroRecap({
          cluster,
          market: m,
          pairs: reaction.pairs,
          accountLine: formatAccountLine(account, snap),
          digits: getSymbolSpec('XAUUSD').digits ?? 2
        });
        try {
          const res = await sender(chatId, html, { silent });
          if (res?.success) delivered.push(String(chatId));
          else failed.push({ chatId: String(chatId), detail: String(res?.detail || 'tidak terkirim').slice(0, 160) });
        } catch (err) {
          failed.push({ chatId: String(chatId), detail: String(err?.message || err).slice(0, 160) });
        }
      }

      const status = delivered.length === cfg.chatIds.length ? 'SENT' : (delivered.length ? 'PARTIAL' : 'FAILED');
      await store.finish(docId, { status, delivered, failed });
      logger.info(
        { cluster: cluster.key, status, delivered: delivered.length, targets: cfg.chatIds.length },
        `[MacroRecap] Rekap ${cluster.primaryType} ${status}`
      );
      results.push({ key: cluster.key, status, delivered, failed, reaction: reactionSummary });
    } catch (err) {
      logger.error({ cluster: cluster.key, reason: String(err?.message || err).slice(0, 200) }, '[MacroRecap] Rekap gagal');
      results.push({ key: cluster.key, status: 'ERROR', error: String(err?.message || err) });
    }
  }

  return {
    success: !results.some((r) => r.status === 'ERROR' || r.status === 'FAILED'),
    results
  };
}

export default {
  MACRO_RECAPS_COLLECTION,
  QUIET_HOURS_WIB,
  isQuietHourWib,
  getMacroRecapConfig,
  recapDocId,
  evaluateClusterSchedule,
  findDueClusters,
  expectedBrokerOffsetMs,
  computeBrokerOffset,
  computeReleaseReaction,
  computePairChangePct,
  formatReleaseLine,
  formatAccountLine,
  formatMacroRecap,
  createMemoryRecapStore,
  createFirestoreRecapStore,
  getDefaultRecapStore,
  buildMarketReaction,
  runMacroRecapTick
};
