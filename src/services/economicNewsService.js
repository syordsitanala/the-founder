/**
 * ============================================================
 * economicNewsService.js — Real-Time Macroeconomic Radar
 * ============================================================
 * Mengambil kalender data ekonomi resmi live dari Forex Factory
 * (Fair Economy Media JSON) dengan in-memory cache 30 menit,
 * mendeteksi agenda Red Folder (High Impact USD/EUR/GBP),
 * dan menghitung status Volatility Shield (Freeze Window).
 * ============================================================
 */

import axios from 'axios';
import admin from 'firebase-admin';
import logger from '../utils/logger.js';

const FOREX_FACTORY_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';

// In-Memory Cache (30 Menit)
let cachedEvents = null;
let lastFetchTime = 0;
const CACHE_TTL_MS = 30 * 60 * 1000;

/**
 * Cadangan kalender di Firestore.
 *
 * Cache memori hilang setiap Cloud Run cold start (scale-to-zero), dan feed
 * Forex Factory membalas 429 bila terlalu sering ditarik dari satu IP. Tanpa
 * cadangan, cold start yang kena 429 tepat sebelum FOMC membuat Volatility
 * Shield berstatus TIDAK DIKETAHUI dan rekap pasca-rilis terlewat. Salinan
 * terakhir yang berhasil disimpan di sini dan dipakai HANYA bila feed gagal,
 * selalu dengan status 'CACHE' + pesan error-nya — tidak pernah sebagai
 * bacaan baru. Salinan minggu lalu ditolak (lihat isPersistedWeekCurrent).
 */
const PERSIST_COLLECTION = 'founder_macro_calendar';
const PERSIST_DOC = 'forexfactory_thisweek';
const PERSIST_MIN_INTERVAL_MS = 30 * 60 * 1000;
const RETRY_BACKOFF_MS = 5 * 60 * 1000;
let lastPersistAt = 0;
let lastFailureAt = 0;
let lastFailureError = null;

function getDb() {
  try {
    return admin.apps.length ? admin.firestore() : null;
  } catch {
    return null;
  }
}

/** Salinan masih minggu berjalan: event terakhirnya belum lewat lebih dari sehari. */
export function isPersistedWeekCurrent(events, nowMs = Date.now()) {
  if (!Array.isArray(events) || !events.length) return false;
  const latest = Math.max(...events.map((e) => Date.parse(e?.date)).filter(Number.isFinite));
  return Number.isFinite(latest) && latest >= nowMs - 24 * 60 * 60 * 1000;
}

async function persistCalendar(events, fetchedAtMs) {
  const db = getDb();
  if (!db || Date.now() - lastPersistAt < PERSIST_MIN_INTERVAL_MS) return;
  lastPersistAt = Date.now();
  try {
    await db.collection(PERSIST_COLLECTION).doc(PERSIST_DOC).set({
      events,
      count: events.length,
      fetchedAt: new Date(fetchedAtMs).toISOString(),
      source: FOREX_FACTORY_URL
    });
  } catch (err) {
    logger.warn({ errMsg: err.message }, '[EconomicNews] Gagal menyimpan cadangan kalender');
  }
}

async function loadPersistedCalendar() {
  const db = getDb();
  if (!db) return null;
  try {
    const snap = await db.collection(PERSIST_COLLECTION).doc(PERSIST_DOC).get();
    if (!snap.exists) return null;
    const data = snap.data() || {};
    if (!isPersistedWeekCurrent(data.events)) return null;
    const at = Date.parse(data.fetchedAt);
    return { events: data.events, fetchedAtMs: Number.isFinite(at) ? at : null };
  } catch (err) {
    logger.warn({ errMsg: err.message }, '[EconomicNews] Gagal membaca cadangan kalender');
    return null;
  }
}

/**
 * Mengambil seluruh kalender mingguan dari Forex Factory.
 *
 * Memulangkan sumbernya ikut, bukan hanya daftarnya: pemanggil harus bisa
 * membedakan "hari ini memang tidak ada agenda" dari "kalendernya tidak
 * berhasil dibaca". Dua keadaan itu dulu menghasilkan nilai balik yang sama
 * persis — array kosong — dan di situlah data karangan dulu disisipkan.
 *
 * @param {boolean} [forceRefresh]
 * @returns {Promise<{events: Array, source: 'LIVE'|'CACHE'|'UNAVAILABLE', error: string|null, fetchedAt: string|null}>}
 */
export async function fetchForexFactoryCalendar(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedEvents && (now - lastFetchTime < CACHE_TTL_MS)) {
    return { events: cachedEvents, source: 'CACHE', error: null, fetchedAt: new Date(lastFetchTime).toISOString() };
  }

  // Feed baru saja gagal (mis. 429): jangan ditarik ulang tiap panggilan.
  if (!forceRefresh && cachedEvents && lastFailureAt && now - lastFailureAt < RETRY_BACKOFF_MS) {
    return {
      events: cachedEvents,
      source: 'CACHE',
      error: lastFailureError || 'Feed kalender baru saja gagal',
      fetchedAt: new Date(lastFetchTime).toISOString()
    };
  }

  try {
    const response = await axios.get(FOREX_FACTORY_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
      },
      timeout: 10000
    });

    if (Array.isArray(response.data)) {
      cachedEvents = response.data;
      lastFetchTime = Date.now();
      lastFailureAt = 0;
      lastFailureError = null;
      logger.info(`🌐 [EconomicNews] Forex Factory calendar synced: ${cachedEvents.length} events this week.`);
      await persistCalendar(cachedEvents, lastFetchTime);
      return { events: cachedEvents, source: 'LIVE', error: null, fetchedAt: new Date(lastFetchTime).toISOString() };
    }

    throw new Error(`Bentuk balasan tidak dikenali (${typeof response.data})`);
  } catch (err) {
    /**
     * Cache lama masih lebih baik daripada tidak ada — kalender ekonomi
     * berubah mingguan, bukan per menit — tapi statusnya harus terbaca
     * sebagai cache, bukan sebagai bacaan baru.
     */
    lastFailureAt = Date.now();
    lastFailureError = err.message;

    if (cachedEvents) {
      logger.warn({ err: err.message }, '[EconomicNews] Fetch gagal, memakai cache terakhir');
      return {
        events: cachedEvents,
        source: 'CACHE',
        error: err.message,
        fetchedAt: new Date(lastFetchTime).toISOString()
      };
    }

    // Cold start + feed gagal: pakai salinan Firestore minggu berjalan bila ada.
    const persisted = await loadPersistedCalendar();
    if (persisted) {
      cachedEvents = persisted.events;
      lastFetchTime = persisted.fetchedAtMs || Date.now() - CACHE_TTL_MS;
      logger.warn({ err: err.message, count: persisted.events.length }, '[EconomicNews] Fetch gagal, memakai cadangan kalender Firestore');
      return {
        events: cachedEvents,
        source: 'CACHE',
        error: err.message,
        fetchedAt: persisted.fetchedAtMs ? new Date(persisted.fetchedAtMs).toISOString() : null
      };
    }

    logger.warn({ err: err.message }, '[EconomicNews] Fetch gagal dan tidak ada cache');
    return { events: [], source: 'UNAVAILABLE', error: err.message, fetchedAt: null };
  }
}

/**
 * Mendapatkan kalender berita hari ini berdasarkan zona waktu Asia/Jakarta
 */
export async function getTodayNews() {
  const now = new Date();
  const todayYMD = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(now);
  const todayFormatted = now.toLocaleDateString('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });

  const calendar = await fetchForexFactoryCalendar();
  const todayEvents = [];

  for (const item of calendar.events) {
    if (!item.date) continue;
    const itemDate = new Date(item.date);
    const itemYMD = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(itemDate);

    if (itemYMD === todayYMD) {
      const timeParts = new Intl.DateTimeFormat('id-ID', {
        timeZone: 'Asia/Jakarta',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).format(itemDate);

      todayEvents.push({
        id: `ff_${todayEvents.length + 1}`,
        currency: item.country || 'USD',
        event: item.title,
        impact: item.impact || 'Low',
        forecast: item.forecast || '-',
        previous: item.previous || '-',
        // `actual` hanya terisi setelah data dirilis — dipakai analisa surprise
        actual: item.actual || '-',
        timeWib: `${timeParts} WIB`,
        dateObj: itemDate,
        isHighImpact: item.impact === 'High'
      });
    }
  }

  // Urutkan High Impact terlebih dahulu
  todayEvents.sort((a, b) => {
    if (a.isHighImpact && !b.isHighImpact) return -1;
    if (!a.isHighImpact && b.isHighImpact) return 1;
    return 0;
  });

  /**
   * Kalender kosong dipulangkan apa adanya.
   *
   * Dulu di titik ini disisipkan lima agenda ter-hardcode (NFP 165K, FOMC
   * 5.25%, CPI 0.2%) berlabel "Institutional Macro Reference" — muncul baik
   * saat hari ini memang kosong MAUPUN saat kalendernya gagal ditarik.
   * Angka-angka itu tidak pernah berasal dari mana pun, dan karena berlabel
   * rapi ia terbaca sebagai data. Sekarang kosong dikatakan kosong, dan
   * gagal dikatakan gagal.
   */
  const available = calendar.source !== 'UNAVAILABLE';

  return {
    date: todayFormatted,
    source: available ? 'Forex Factory Live Feed' : 'UNAVAILABLE',
    feedStatus: calendar.source,
    feedError: calendar.error,
    fetchedAt: calendar.fetchedAt,
    available,
    totalEvents: todayEvents.length,
    highImpactCount: todayEvents.filter((e) => e.isHighImpact).length,
    events: todayEvents
  };
}

/**
 * Label Volatility Shield untuk ditampilkan ke manusia.
 *
 * Satu tempat untuk tiga keadaan — aman, freeze, dan TIDAK DIKETAHUI.
 * Sebelum ada ini, tiap pemanggil menulis ternarinya sendiri atas
 * `isSafeForTrading`, sehingga keadaan ketiga (kalender tidak terbaca,
 * nilainya `null`) akan tampil sebagai "FREEZE TRADING ACTIVE" —
 * peringatan yang terdengar pasti padahal dasarnya tidak ada.
 *
 * @param {Object} shield - Hasil getVolatilityShieldStatus()
 * @returns {string}
 */
export function formatShieldLabel(shield) {
  if (!shield || shield.isSafeForTrading === null || shield.calendarAvailable === false) {
    return '❔ TIDAK DIKETAHUI (kalender tidak terbaca)';
  }
  return shield.isSafeForTrading ? '✅ AMAN (Standby Monitoring)' : '⚠️ FREEZE TRADING ACTIVE';
}

/**
 * Menghitung status Volatility Shield real-time
 */
export async function getVolatilityShieldStatus() {
  const news = await getTodayNews();
  const now = new Date();

  let isInFreezeWindow = false;
  let activeDangerEvent = null;
  const activeDangerEvents = [];
  let nextMajorEvent = null;
  let minMinutesUntilNext = Infinity;

  for (const ev of news.events) {
    if (!ev.isHighImpact || !ev.dateObj) continue;

    const diffMs = ev.dateObj.getTime() - now.getTime();
    const diffMinutes = Math.round(diffMs / (60 * 1000));

    // Jendela Freeze: 15 menit sebelum hingga 15 menit sesudah rilis
    if (diffMinutes >= -15 && diffMinutes <= 15) {
      isInFreezeWindow = true;
      const ccy = String(ev.currency || 'USD').trim().toUpperCase();
      const label = `[${ccy}] ${ev.event}`;
      if (!activeDangerEvent) activeDangerEvent = label;
      activeDangerEvents.push({
        currency: ccy,
        event: ev.event,
        label,
        timeWib: ev.timeWib
      });
    }

    if (diffMinutes > 0 && diffMinutes < minMinutesUntilNext) {
      minMinutesUntilNext = diffMinutes;
      nextMajorEvent = `[${ev.currency}] ${ev.event} (${ev.timeWib})`;
    }
  }

  /**
   * Kalender tidak terbaca ≠ tidak ada agenda.
   *
   * Sebelum ini, feed yang mati menghasilkan `isSafeForTrading: true` dan
   * kalimat "KONDISI PASAR AMAN" — klaim aman yang dibuat justru ketika
   * kita paling tidak tahu apa-apa. Sekarang keadaan itu punya nilainya
   * sendiri: `null`, bukan `true`.
   */
  if (!news.available) {
    return {
      calendarAvailable: false,
      isSafeForTrading: null,
      shieldMode: 'UNKNOWN',
      activeDangerEvent: null,
      activeDangerEvents: [],
      nextMajorEvent: 'Kalender ekonomi tidak terbaca',
      minutesUntilNextMajor: null,
      feedError: news.feedError,
      recommendation: `⚠️ KALENDER TIDAK TERBACA (${news.feedError || 'sebab tidak diketahui'}). ` +
        'Status berita tidak bisa dipastikan — periksa jadwal rilis secara manual.'
    };
  }

  return {
    calendarAvailable: true,
    isSafeForTrading: !isInFreezeWindow,
    shieldMode: isInFreezeWindow ? 'PROTECTION_ACTIVE' : 'STANDBY_MONITORING',
    activeDangerEvent,
    activeDangerEvents,
    nextMajorEvent: nextMajorEvent || 'Tidak ada berita Red Folder dalam 4 jam ke depan',
    minutesUntilNextMajor: minMinutesUntilNext !== Infinity ? minMinutesUntilNext : null,
    feedError: null,
    recommendation: isInFreezeWindow
      ? '🚨 VOLATILITY SHIELD AKTIF: Spread berpotensi melebar ekstrem. Eksekusi robot EA dibekukan.'
      : '✅ KONDISI PASAR AMAN: Likuiditas normal. Robot EA dapat beroperasi tanpa jeda.'
  };
}

export default {
  fetchForexFactoryCalendar,
  getTodayNews,
  getVolatilityShieldStatus,
  formatShieldLabel
};
