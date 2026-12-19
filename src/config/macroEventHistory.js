/**
 * ============================================================
 * macroEventHistory.js — Jadwal rilis makro yang sudah lewat
 * ============================================================
 * Feed Forex Factory hanya memuat minggu berjalan, jadi riwayat reaksi
 * pasar terhadap FOMC butuh jadwal rapat yang lalu. Jadwal ini data
 * publik, bukan kredensial, dan disalin apa adanya dari sumber resmi:
 *
 *   https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm
 *   (dibaca 9 Des 2026)
 *
 * Yang disimpan adalah HARI KEDUA rapat — hari pernyataan dirilis pukul
 * 14:00 waktu New York. `sep: true` = rapat dengan Summary of Economic
 * Projections (dot plot), bertanda bintang di halaman The Fed.
 * Notation vote 22 Agustus 2025 bukan rapat reguler dan tidak dimasukkan.
 *
 * Tambahkan rapat baru di sini setelah The Fed merilis jadwalnya; jangan
 * pernah menebak tanggal.
 * ============================================================
 */

export const FOMC_SOURCE_URL = 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm';

export const FOMC_DECISION_DAYS = Object.freeze([
  { date: '2025-01-29', sep: false },
  { date: '2025-03-19', sep: true },
  { date: '2025-05-07', sep: false },
  { date: '2025-06-18', sep: true },
  { date: '2025-07-30', sep: false },
  { date: '2025-09-17', sep: true },
  { date: '2025-10-29', sep: false },
  { date: '2025-12-10', sep: true },
  { date: '2026-01-28', sep: false },
  { date: '2026-03-18', sep: true },
  { date: '2026-04-29', sep: false },
  { date: '2026-06-17', sep: true },
  { date: '2026-07-29', sep: false },
  { date: '2026-09-16', sep: true },
  { date: '2026-10-28', sep: false },
  { date: '2026-12-09', sep: true }
].map((x) => Object.freeze(x)));

/** Selisih menit zona waktu terhadap UTC pada instan tertentu (+120 = UTC+2). */
export function timeZoneOffsetMinutes(utcMs, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second)
  );
  return Math.round((asUtc - utcMs) / 60000);
}

/** Jam dinding di zona waktu tertentu → instan UTC (aman lintas DST). */
export function zonedWallTimeToUtcMs(ymd, hour, minute, timeZone) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, hour, minute);
  const off1 = timeZoneOffsetMinutes(guess, timeZone);
  let utc = guess - off1 * 60000;
  const off2 = timeZoneOffsetMinutes(utc, timeZone);
  if (off2 !== off1) utc = guess - off2 * 60000;
  return utc;
}

/** Instan rilis pernyataan FOMC (14:00 New York) untuk seluruh jadwal di atas. */
export function getFomcStatementReleases() {
  return FOMC_DECISION_DAYS.map((day) => Object.freeze({
    date: day.date,
    sep: day.sep,
    utcMs: zonedWallTimeToUtcMs(day.date, 14, 0, 'America/New_York')
  }));
}

export default {
  FOMC_SOURCE_URL,
  FOMC_DECISION_DAYS,
  timeZoneOffsetMinutes,
  zonedWallTimeToUtcMs,
  getFomcStatementReleases
};
