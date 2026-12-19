/**
 * ============================================================
 * rateLimit.js — Pembatas laju untuk endpoint data pasar publik
 * ============================================================
 * `/api/gold/*` dan `/chart/snapshot` sengaja dibiarkan terbuka: isinya data
 * pasar, bukan data akun. Konsekuensinya tercatat sejak migrasi VPS —
 * keduanya memanggil terminal MT5 di VPS, jadi pihak luar bisa memakainya
 * untuk membebani terminal yang sama yang dipakai akun live.
 *
 * Pembatas ini menutup konsekuensi itu tanpa menutup endpointnya.
 *
 * Catatan jujur soal batasnya: hitungannya per-instance Cloud Run, bukan
 * global. Saat layanan diskalakan ke N instance, batas efektifnya N kali
 * lipat. Untuk menahan pemindai dan skrip berulang itu memadai; untuk
 * serangan terdistribusi tidak — itu urusan lapis di depan (Cloud Armor).
 * Tanpa dependensi baru supaya permukaan build tidak bertambah.
 * ============================================================
 */

import logger from '../utils/logger.js';

/** Pengunjung yang sudah terautentikasi tidak dibatasi. */
function isTrustedCaller(req) {
  if (req.user) return true;
  const adminToken = process.env.FOUNDER_ADMIN_TOKEN;
  if (!adminToken) return false;
  const supplied = req.get('x-founder-admin-token')
    || req.get('authorization')?.replace(/^Bearer\s+/i, '')
    || '';
  return Boolean(supplied) && supplied === adminToken;
}

/**
 * Alamat pemanggil. Di belakang Cloud Run, `X-Forwarded-For` berisi daftar;
 * entri pertama adalah klien asli.
 */
function callerKey(req) {
  const forwarded = req.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * Membuat middleware jendela-geser sederhana.
 *
 * @param {object} opts
 * @param {number} opts.windowMs  Panjang jendela, milidetik.
 * @param {number} opts.max       Jumlah permintaan maksimum per jendela.
 * @param {string} opts.name      Nama untuk log.
 */
export function createRateLimit({ windowMs = 60_000, max = 30, name = 'public' } = {}) {
  /** @type {Map<string, number[]>} */
  const hits = new Map();
  let lastSweep = Date.now();

  // Pembersihan berkala: tanpa ini, Map tumbuh sebanyak alamat yang pernah
  // datang dan tidak pernah menyusut.
  const sweep = (now) => {
    if (now - lastSweep < windowMs) return;
    lastSweep = now;
    for (const [key, stamps] of hits) {
      const live = stamps.filter((t) => now - t < windowMs);
      if (live.length === 0) hits.delete(key);
      else hits.set(key, live);
    }
  };

  return function rateLimit(req, res, next) {
    if (isTrustedCaller(req)) return next();

    const now = Date.now();
    sweep(now);

    const key = callerKey(req);
    const stamps = (hits.get(key) || []).filter((t) => now - t < windowMs);

    if (stamps.length >= max) {
      const retryAfter = Math.ceil((windowMs - (now - stamps[0])) / 1000);
      res.set('Retry-After', String(Math.max(retryAfter, 1)));
      logger.warn({ key, name, count: stamps.length }, '[RateLimit] Permintaan ditolak — batas terlampaui');
      return res.status(429).json({
        success: false,
        errorCode: 'RATE_LIMITED',
        error: `Terlalu banyak permintaan ke endpoint ${name}. Coba lagi dalam ${retryAfter} detik.`
      });
    }

    stamps.push(now);
    hits.set(key, stamps);

    res.set('X-RateLimit-Limit', String(max));
    res.set('X-RateLimit-Remaining', String(Math.max(max - stamps.length, 0)));
    return next();
  };
}

/**
 * Batas untuk endpoint yang setiap panggilannya menyentuh terminal MT5.
 * Chart di-render ulang di VPS, jadi batasnya lebih ketat daripada analisa
 * yang sebagian besar terlayani dari cache.
 */
export const marketDataRateLimit = createRateLimit({
  windowMs: 60_000,
  max: Number(process.env.MARKET_DATA_RATE_LIMIT) > 0 ? Number(process.env.MARKET_DATA_RATE_LIMIT) : 30,
  name: 'data pasar'
});

export const chartRateLimit = createRateLimit({
  windowMs: 60_000,
  max: Number(process.env.CHART_RATE_LIMIT) > 0 ? Number(process.env.CHART_RATE_LIMIT) : 10,
  name: 'chart snapshot'
});

export default { createRateLimit, marketDataRateLimit, chartRateLimit };
