/**
 * ============================================================
 * mt5BridgeService.js — Bridge Real-Time Physical MetaTrader 5
 * ============================================================
 * Menghubungkan backend Node.js ke terminal MT5 fisik lokal / VPS
 * menggunakan script mt5_fastapi_bridge.py dengan:
 *   • Serial Request Queue (Mutex) agar tidak terjadi tabrakan
 *     mt5.initialize()/mt5.shutdown() saat multi-pair & sentinel jalan bareng
 *   • In-memory caching & resolusi otomatis simbol bersufiks (.GK)
 *   • Dukungan Batch Fetch multi-simbol dengan fallback sekuensial otomatis
 * ============================================================
 */

import axios from 'axios';
import logger from '../utils/logger.js';
import { getGoldSymbol } from '../config/mt5Account.js';
import { normalizeBaseSymbol, toBrokerSymbol } from '../config/symbolSpecs.js';
import { bridgeAuthHeaders } from '../config/bridgeAuth.js';

let cachedBridgeData = null;
let lastFetchTime = 0;
const CACHE_TTL_MS = 2000; // 2 detik cache
let isFetching = false;
let pendingPromises = [];

/**
 * Antrean eksekusi serial ke FastAPI Bridge.
 *
 * Terminal MT5 di sisi Python hanya memiliki SATU koneksi global per proses.
 * Setiap endpoint memanggil mt5.initialize() -> ... -> mt5.shutdown().
 * Bila /cron/tick memicu evaluasi 10 pair sekaligus bersamaan dengan
 * riskSentinelService (/api/mt5/live), panggilan paralel akan saling mematikan
 * sesi MT5. Antrean ini menjamin seluruh request HTTP ke bridge berbaris rapi
 * satu per satu tanpa pernah bertabrakan.
 */
let bridgeQueue = Promise.resolve();

export function enqueueBridgeCall(taskFn) {
  const next = bridgeQueue.then(() => taskFn(), () => taskFn());
  // Jangan biarkan error satu panggilan memutus rantai antrean berikutnya
  bridgeQueue = next.catch(() => {});
  return next;
}

/**
 * Batas waktu panggilan ke bridge.
 */
const LIVE_TIMEOUT_MS = Number(process.env.MT5_BRIDGE_TIMEOUT_MS || 45000);
const CANDLES_TIMEOUT_MS = Number(process.env.MT5_CANDLES_TIMEOUT_MS || 60000);

/**
 * Eksekusi mt5_bridge.py via API VM untuk menarik data live broker
 */
async function fetchFromBridge() {
  const startTime = Date.now();
  const bridgeUrl = process.env.VM_BRIDGE_URL;

  if (!bridgeUrl) {
    throw new Error('VM_BRIDGE_URL is not configured in environment variables');
  }

  try {
    const response = await enqueueBridgeCall(() => axios.get(`${bridgeUrl}/api/mt5/live`, {
      timeout: LIVE_TIMEOUT_MS,
      headers: bridgeAuthHeaders()
    }));
    const duration = Date.now() - startTime;
    const parsed = response.data;

    if (parsed.success) {
      cachedBridgeData = {
        ...parsed,
        fetchedAt: new Date().toISOString(),
        latencyMs: duration
      };
      lastFetchTime = Date.now();
      logger.info(`MT5 FastAPI Bridge synced in ${duration}ms (Equity: $${parsed.account?.equity}, Positions: ${parsed.positions?.length})`);
      return cachedBridgeData;
    } else {
      throw new Error(parsed.error || 'Bridge returned error');
    }
  } catch (error) {
    const duration = Date.now() - startTime;
    logger.warn(`MT5 Bridge execution warning (${duration}ms): ${error.message}`);
    throw error;
  }
}

/**
 * Mengambil data live broker dengan caching cerdas
 */
export function getCachedBrokerTickInfo() {
  if (!cachedBridgeData?.tick?.time || !lastFetchTime) return null;
  const ageMs = Date.now() - lastFetchTime;
  if (ageMs > 10 * 60 * 1000) return null;
  const rawTick = cachedBridgeData.tick;
  const bid = Number(rawTick.bid);
  const ask = Number(rawTick.ask);
  const isLiveQuote = rawTick.source === 'LIVE_TICK' && Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid;
  return {
    symbol: rawTick.symbol || null,
    bid: isLiveQuote ? bid : null,
    ask: isLiveQuote ? ask : null,
    spread: Number.isFinite(Number(rawTick.spread)) ? Number(rawTick.spread) : null,
    tickTime: rawTick.time,
    accountTimestamp: cachedBridgeData.account?.timestamp || null,
    source: rawTick.source || null,
    fetchedAtMs: lastFetchTime,
    fetchedAtIso: cachedBridgeData.fetchedAt || new Date(lastFetchTime).toISOString()
  };
}

export async function getLiveBrokerData(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedBridgeData && (now - lastFetchTime < CACHE_TTL_MS)) {
    return cachedBridgeData;
  }

  if (isFetching) {
    return new Promise((resolve, reject) => {
      pendingPromises.push({ resolve, reject });
    });
  }

  isFetching = true;
  try {
    const data = await fetchFromBridge();
    pendingPromises.forEach((p) => p.resolve(data));
    pendingPromises = [];
    return data;
  } catch (err) {
    pendingPromises.forEach((p) => p.reject(err));
    pendingPromises = [];
    if (cachedBridgeData) {
      logger.warn('Returning stale MT5 bridge cache due to fetch error');
      return cachedBridgeData;
    }
    throw err;
  } finally {
    isFetching = false;
  }
}

let strictLiveInFlight = null;

/**
 * Data live MT5 tanpa cache dan TANPA jatuh ke cache lama bila bridge gagal.
 *
 * getLiveBrokerData() di atas mengembalikan cache terakhir saat bridge error —
 * wajar untuk proses internal, tapi untuk angka yang dibaca manusia (/stats,
 * rekap akun) itu berarti saldo basi tampil sebagai saldo sekarang. Fungsi ini
 * selalu menembak MT5; panggilan yang datang bersamaan berbagi satu request yang
 * sedang berjalan. Gagal = lempar error, pemanggil wajib menyebut sebabnya.
 *
 * @returns {Promise<Object>} payload /api/mt5/live (success:true) + fetchedAt
 */
export function fetchLiveBrokerDataStrict() {
  if (!strictLiveInFlight) {
    strictLiveInFlight = fetchFromBridge().finally(() => {
      strictLiveInFlight = null;
    });
  }
  return strictLiveInFlight;
}

// ============================================================
// OHLC CANDLES — bahan baku analisa teknikal deterministik
// ============================================================

const candleCache = new Map(); // key: BROKER_SYMBOL|TF|COUNT -> { data, fetchedAt }
const CANDLE_CACHE_TTL_MS = 30 * 1000; // 30 detik

/** Penanda apakah VPS sudah mendukung endpoint batch /api/mt5/candles/batch. */
let batchEndpointSupported = null;

function mapRawCandles(rawCandles = []) {
  return rawCandles.map((c) => ({
    time: typeof c.time === 'number' ? new Date(c.time * 1000).toISOString() : String(c.time),
    open: Number(c.open),
    high: Number(c.high),
    low: Number(c.low),
    close: Number(c.close),
    volume: Number(c.volume || 0)
  }));
}

/**
 * Mencari harga live terbaru dari bar berjalan (index terakhir) yang ada di cache candle.
 * Pada MT5, copy_rates_from_pos(..., 0, count) menempatkan bar berjalan di ujung akhir
 * dengan nilai `close` sama persis dengan harga Bid live saat itu.
 */
function findLiveTickFromCandleCache(targetBase) {
  let newest = null;
  for (const entry of candleCache.values()) {
    const d = entry?.data;
    if (!d || d.source !== 'MT5_LIVE' || !d.candles?.length) continue;
    if (normalizeBaseSymbol(d.symbol) !== targetBase) continue;
    if (!newest || entry.fetchedAt > newest.fetchedAt) {
      newest = entry;
    }
  }
  if (!newest || Date.now() - newest.fetchedAt > 60 * 1000) return null;
  const lastBar = newest.data.candles[newest.data.candles.length - 1];
  if (!lastBar || !Number.isFinite(lastBar.close)) return null;
  return {
    symbol: newest.data.symbol,
    bid: lastBar.close,
    ask: lastBar.close,
    spread: 0,
    time: lastBar.time,
    volume: lastBar.volume || 0,
    source: 'LIVE_FORMING_BAR'
  };
}

/**
 * Mengambil Live Quote & Tick Simbol secara aman untuk Gold maupun 9 Pair Forex.
 *
 * Perbaikan krusial: versi sebelumnya mengembalikan `data.tick` (harga XAUUSD)
 * saat diminta simbol lain karena fallback `return data?.tick || null`.
 * Sekarang simbol wajib cocok; untuk pair non-Gold, harga live diambil dari
 * bar berjalan MT5_LIVE di cache atau penarikan cepat M15.
 */
export async function getLiveQuote(symbol = getGoldSymbol()) {
  const requestedBase = normalizeBaseSymbol(symbol);
  const goldBase = normalizeBaseSymbol(getGoldSymbol());

  if (requestedBase === goldBase) {
    const data = await getLiveBrokerData();
    if (data?.tick && normalizeBaseSymbol(data.tick.symbol) === requestedBase) {
      return data.tick;
    }
    return findLiveTickFromCandleCache(requestedBase);
  }

  // Untuk simbol Forex: cek cache candle segar lebih dulu (nol panggilan HTTP ekstra)
  const fromCache = findLiveTickFromCandleCache(requestedBase);
  if (fromCache) return fromCache;

  // Bila belum ada di cache, tarik 30 bar M15 (minimum yang diterima bridge)
  try {
    const candleRes = await getCandles(toBrokerSymbol(symbol), 'M15', 30, false);
    if (candleRes?.source === 'MT5_LIVE' && candleRes.candles?.length) {
      const last = candleRes.candles[candleRes.candles.length - 1];
      return {
        symbol: candleRes.symbol,
        bid: last.close,
        ask: last.close,
        spread: 0,
        time: last.time,
        volume: last.volume || 0,
        source: 'LIVE_FORMING_BAR'
      };
    }
  } catch (err) {
    logger.warn(`[MT5Bridge] Gagal mengambil live quote ${symbol}: ${err.message}`);
  }
  return null;
}

/**
 * Mengambil Posisi Terbuka Aktif
 */
export async function getLivePositions() {
  const data = await getLiveBrokerData();
  return data?.positions || [];
}

/**
 * Mengambil deret OHLC mentah untuk satu simbol dari bridge MT5.
 * Bila simbol bersufiks (mis. EURUSD.GK) ditolak 404 oleh broker baru yang tidak
 * memakai sufiks pada Forex, otomatis mencoba simbol kanonik polosnya (EURUSD).
 *
 * @param {string} symbol
 * @param {string} timeframe - M15 | H1 | H4 | D1 | W1
 * @param {number} count - Jumlah bar
 * @param {boolean} forceRefresh
 * @returns {Promise<{ symbol: string, timeframe: string, source: string, candles: Array<Object> }>}
 */
export async function getCandles(symbol = getGoldSymbol(), timeframe = 'M15', count = 300, forceRefresh = false) {
  const resolvedSym = toBrokerSymbol(symbol);
  const baseSym = normalizeBaseSymbol(symbol);
  const tf = String(timeframe).toUpperCase();
  const cacheKey = `${resolvedSym.toUpperCase()}|${tf}|${count}`;
  const cached = candleCache.get(cacheKey);

  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < CANDLE_CACHE_TTL_MS) {
    return cached.data;
  }

  const bridgeUrl = process.env.VM_BRIDGE_URL;
  if (!bridgeUrl) {
    throw new Error('VM_BRIDGE_URL is not configured in environment variables');
  }

  const candidates = resolvedSym.toUpperCase() !== baseSym.toUpperCase()
    ? [resolvedSym, baseSym]
    : [resolvedSym];

  let lastErr = null;
  for (const candidate of candidates) {
    try {
      const response = await enqueueBridgeCall(() => axios.get(`${bridgeUrl}/api/mt5/candles`, {
        params: { symbol: candidate, timeframe: tf, count },
        timeout: CANDLES_TIMEOUT_MS,
        headers: bridgeAuthHeaders()
      }));

      const payload = response.data;
      if (!payload?.success || !Array.isArray(payload.candles)) {
        throw new Error(payload?.error || 'Bridge tidak mengembalikan data candle');
      }

      const data = {
        symbol: payload.symbol || candidate,
        timeframe: payload.timeframe || tf,
        source: payload.source || 'UNKNOWN',
        candles: mapRawCandles(payload.candles)
      };

      const now = Date.now();
      candleCache.set(cacheKey, { data, fetchedAt: now });
      candleCache.set(`${data.symbol.toUpperCase()}|${tf}|${count}`, { data, fetchedAt: now });
      logger.info(`[MT5Bridge] Candles ${data.symbol} ${data.timeframe} synced: ${data.candles.length} bars (${data.source})`);
      return data;
    } catch (error) {
      lastErr = error;
      const isUnknownSymbol = error?.response?.status === 404;
      if (!isUnknownSymbol) break;
    }
  }

  if (cached) {
    logger.warn(`[MT5Bridge] Memakai cache candle basi untuk ${cacheKey}: ${lastErr?.message}`);
    return cached.data;
  }
  logger.error(`[MT5Bridge] Gagal mengambil candle ${cacheKey}: ${lastErr?.message}`);
  throw lastErr;
}

/**
 * Menarik OHLC untuk banyak simbol sekaligus (mis. 10 instrumen pada evaluasi 15-menit).
 *
 * Strategi dua lapis:
 *   1. Bila VPS sudah memiliki endpoint `POST /api/mt5/candles/batch`, tarik seluruh
 *      simbol hanya dalam 1 sesi login MT5 (~1 detik total).
 *   2. Bila VPS masih versi lama (HTTP 404/405), otomatis jatuh ke penarikan berurutan
 *      via `getCandles()` yang dijaga antrean `enqueueBridgeCall` (~4.5 detik untuk 10 pair).
 *
 * @param {string[]} symbols - Daftar simbol kanonik atau simbol broker
 * @param {string} [timeframe='M15']
 * @param {number} [count=500]
 * @param {boolean} [forceRefresh=true]
 * @returns {Promise<Map<string, Object>>} Map keyed by canonical base symbol ('XAUUSD', 'GBPUSD', ...)
 */
export async function getBatchCandles(symbols = [], timeframe = 'M15', count = 500, forceRefresh = true) {
  const tf = String(timeframe).toUpperCase();
  const out = new Map();
  const bridgeUrl = process.env.VM_BRIDGE_URL;

  if (!symbols.length) return out;

  const missing = [];
  for (const sym of symbols) {
    const base = normalizeBaseSymbol(sym);
    const brokerSym = toBrokerSymbol(sym);
    const cacheKey = `${brokerSym.toUpperCase()}|${tf}|${count}`;
    const cached = candleCache.get(cacheKey);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < CANDLE_CACHE_TTL_MS) {
      out.set(base, cached.data);
    } else {
      missing.push({ base, brokerSym });
    }
  }

  if (!missing.length) return out;

  // Coba endpoint batch bila belum pernah dinyatakan 404 oleh VPS aktif
  if (bridgeUrl && batchEndpointSupported !== false && missing.length > 1) {
    try {
      const response = await enqueueBridgeCall(() => axios.post(
        `${bridgeUrl}/api/mt5/candles/batch`,
        {
          symbols: missing.map((m) => m.brokerSym),
          timeframe: tf,
          count
        },
        {
          timeout: CANDLES_TIMEOUT_MS,
          headers: bridgeAuthHeaders()
        }
      ));

      if (response.data?.success && response.data?.results && typeof response.data.results === 'object') {
        batchEndpointSupported = true;
        const now = Date.now();
        for (const m of missing) {
          const item = response.data.results[m.brokerSym] || response.data.results[m.brokerSym.toUpperCase()];
          if (item?.success && Array.isArray(item.candles) && item.candles.length) {
            const data = {
              symbol: item.symbol || m.brokerSym,
              timeframe: item.timeframe || tf,
              source: item.source || 'MT5_LIVE',
              candles: mapRawCandles(item.candles)
            };
            candleCache.set(`${m.brokerSym.toUpperCase()}|${tf}|${count}`, { data, fetchedAt: now });
            out.set(m.base, data);
          } else {
            out.set(m.base, {
              symbol: m.brokerSym,
              timeframe: tf,
              source: 'UNAVAILABLE',
              candles: [],
              error: item?.error || 'Data candle kosong pada batch'
            });
          }
        }
        logger.info(`[MT5Bridge] Batch candles synced: ${out.size}/${symbols.length} symbols (${tf})`);
        return out;
      }
    } catch (err) {
      const status = err?.response?.status;
      if (status === 404 || status === 405) {
        batchEndpointSupported = false;
        logger.info('[MT5Bridge] Endpoint /api/mt5/candles/batch belum terpasang di VPS — memakai antrean sekuensial.');
      } else {
        logger.warn(`[MT5Bridge] Batch fetch gagal (${err.message}) — beralih ke antrean sekuensial.`);
      }
    }
  }

  // Fallback sekuensial yang aman lewat enqueueBridgeCall
  for (const m of missing) {
    try {
      const data = await getCandles(m.brokerSym, tf, count, forceRefresh);
      out.set(m.base, data);
    } catch (err) {
      out.set(m.base, {
        symbol: m.brokerSym,
        timeframe: tf,
        source: 'UNAVAILABLE',
        candles: [],
        error: err.message
      });
    }
  }

  return out;
}
