/**
 * ============================================================
 * eventReactionStats.js — Seberapa besar harga bergerak saat rilis lalu
 * ============================================================
 * Jawaban paling jujur untuk "gimana market menjelang FOMC?" bukan arah,
 * melainkan BESARNYA gerak yang biasa terjadi. Modul ini mengukurnya dari
 * candle broker untuk tiap rilis di masa lalu:
 *
 *   • H4: candle 4 jam yang memuat jam rilis, dibanding rata-rata range 30
 *         candle H4 sebelumnya.
 *   • D1: candle harian (hari server broker) yang memuat jam rilis,
 *         dibanding rata-rata range 20 hari sebelumnya.
 *
 * Waktu candle dari bridge adalah JAM SERVER BROKER yang ditulis seolah UTC
 * (Trive: EET, UTC+2 musim dingin / UTC+3 musim panas Eropa). Jam rilis
 * (UTC) digeser ke jam server memakai aturan zona Europe/Athens, lalu
 * dikoreksi dengan kalibrasi live bila broker ternyata berbeda.
 *
 * Murni: tidak ada I/O. Rilis yang candle-nya tidak tersedia dilewati,
 * bukan diperkirakan.
 * ============================================================
 */

import { timeZoneOffsetMinutes } from '../config/macroEventHistory.js';

export const H4_MS = 4 * 60 * 60 * 1000;
export const D1_MS = 24 * 60 * 60 * 1000;

/**
 * Offset server broker (menit dari UTC) di sebuah instan.
 *
 * @param {Object} opts
 * @param {number|null} opts.liveOffsetMinutes - hasil kalibrasi live saat ini (null = pakai aturan saja)
 * @param {number} opts.nowMs
 * @param {string} [opts.timeZone='Europe/Athens'] - zona acuan broker EET
 * @returns {(utcMs: number) => number}
 */
export function makeBrokerOffsetResolver({ liveOffsetMinutes = null, nowMs = Date.now(), timeZone = 'Europe/Athens' } = {}) {
  const ruleNow = timeZoneOffsetMinutes(nowMs, timeZone);
  const delta = Number.isFinite(liveOffsetMinutes) ? liveOffsetMinutes - ruleNow : 0;
  return (utcMs) => timeZoneOffsetMinutes(utcMs, timeZone) + delta;
}

/**
 * Kalibrasi offset dari bar yang sedang berjalan (M5/M15): titik tengah bar
 * terakhir (jam server) dikurangi jam sekarang, dibulatkan ke 30 menit.
 * Null bila hasilnya tidak masuk akal (mis. pasar tutup akhir pekan).
 */
export function calibrateOffsetFromLatestBar(candles, nowMs, barMinutes) {
  const last = Array.isArray(candles) ? candles[candles.length - 1] : null;
  if (!last) return null;
  const barMs = Date.parse(last.time);
  if (!Number.isFinite(barMs)) return null;
  const midpoint = barMs + (barMinutes * 60000) / 2;
  const snapped = Math.round(((midpoint - nowMs) / 60000) / 30) * 30;
  if (snapped < -60 || snapped > 240) return null;
  return snapped;
}

function toBars(candles = []) {
  return candles
    .map((c) => ({
      t: Date.parse(c.time),
      o: Number(c.open),
      h: Number(c.high),
      l: Number(c.low),
      c: Number(c.close)
    }))
    .filter((b) => Number.isFinite(b.t) && Number.isFinite(b.h) && Number.isFinite(b.l))
    .sort((a, b) => a.t - b.t);
}

function mean(values) {
  const v = values.filter(Number.isFinite);
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
}

/**
 * Reaksi tiap rilis lalu pada satu timeframe.
 *
 * @param {Array} candles - candle broker (jam server), urut bebas
 * @param {Array<{date: string, utcMs: number, sep?: boolean}>} releases
 * @param {Object} opts
 * @param {number} opts.barMs - panjang bar (H4_MS / D1_MS)
 * @param {number} opts.baselineBars - jumlah bar pembanding sebelum bar rilis
 * @param {(utcMs: number) => number} opts.offsetAt - offset server (menit)
 * @param {number} opts.nowMs
 * @returns {Array<{date, sep, utcMs, range, baseRange, ratio, change}>} terbaru dulu
 */
export function computeReleaseReactions(candles, releases, { barMs, baselineBars, offsetAt, nowMs }) {
  const bars = toBars(candles);
  if (!bars.length) return [];
  const nowServerMs = nowMs + offsetAt(nowMs) * 60000;
  const out = [];

  for (const rel of releases || []) {
    if (!Number.isFinite(rel?.utcMs) || rel.utcMs > nowMs) continue;
    const serverMs = rel.utcMs + offsetAt(rel.utcMs) * 60000;
    const idx = bars.findIndex((b) => b.t <= serverMs && serverMs < b.t + barMs);
    if (idx < baselineBars) continue;
    const bar = bars[idx];
    if (bar.t + barMs > nowServerMs) continue; // bar rilis belum selesai
    const baseRange = mean(bars.slice(idx - baselineBars, idx).map((b) => b.h - b.l));
    if (!(baseRange > 0)) continue;
    const range = bar.h - bar.l;
    out.push({
      date: rel.date,
      sep: Boolean(rel.sep),
      utcMs: rel.utcMs,
      range,
      baseRange,
      ratio: range / baseRange,
      change: bar.c - bar.o
    });
  }

  return out.sort((a, b) => b.utcMs - a.utcMs);
}

/** Ringkasan: median rasio, rasio & range terbesar, jumlah naik/turun. */
export function summarizeReactions(rows = []) {
  if (!rows.length) return null;
  const ratios = rows.map((r) => r.ratio).sort((a, b) => a - b);
  const mid = Math.floor(ratios.length / 2);
  const median = ratios.length % 2 ? ratios[mid] : (ratios[mid - 1] + ratios[mid]) / 2;
  const biggest = rows.reduce((best, r) => (r.range > best.range ? r : best), rows[0]);
  return {
    count: rows.length,
    medianRatio: median,
    maxRatio: ratios[ratios.length - 1],
    maxRange: biggest.range,
    maxRangeDate: biggest.date,
    upCount: rows.filter((r) => r.change > 0).length,
    downCount: rows.filter((r) => r.change < 0).length
  };
}

export default {
  H4_MS,
  D1_MS,
  makeBrokerOffsetResolver,
  calibrateOffsetFromLatestBar,
  computeReleaseReactions,
  summarizeReactions
};
