/**
 * ============================================================
 * chartSnapshotService.js — Institutional HD Candlestick Service
 * ============================================================
 * Mengambil chart snapshot HD 16:9 dari MT5 FastAPI Bridge (VPS).
 * Cache in-memory 15 detik agar tidak membebani terminal MT5.
 *
 * Aturan utama: JANGAN PERNAH mengembalikan harga yang tidak
 * berasal dari MT5 tanpa menandainya. Bridge sudah tidak lagi
 * mengarang candle sintetis; di sisi ini, cache basi yang terpaksa
 * dipakai selalu ditandai `stale: true` beserta umurnya.
 * ============================================================
 */

import axios from 'axios';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import logger from '../utils/logger.js';
import { getGoldSymbol } from '../config/mt5Account.js';
import { toBrokerSymbol } from '../config/symbolSpecs.js';
import { bridgeAuthHeaders } from '../config/bridgeAuth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = path.join(__dirname, '..', '..', 'public', 'tenants', 'founder', 'charts');

const CACHE_TTL_MS = 15000; // chart dianggap segar selama 15 detik

/**
 * Batas umur cache yang masih boleh disajikan saat bridge sedang gagal.
 * Lewat batas ini lebih baik melempar error daripada menampilkan harga lama:
 * chart satu jam lalu terlihat sama meyakinkannya dengan chart sekarang.
 */
const STALE_MAX_MS = Number(process.env.CHART_STALE_MAX_MS) > 0
  ? Number(process.env.CHART_STALE_MAX_MS)
  : 10 * 60 * 1000;

/**
 * Cache dan single-flight DIKUNCI PER (symbol, timeframe).
 * Versi lama memakai satu variabel global untuk semua permintaan, sehingga
 * permintaan H1 yang datang dalam 15 detik setelah M15 menerima chart M15 —
 * data yang benar, label yang salah.
 */
const cache = new Map();
const inFlight = new Map();

const keyOf = (symbol, timeframe) => `${symbol}|${timeframe}`;

/**
 * Menyusun Error yang membawa detail terstruktur dari bridge.
 * Bridge mengirim { errorCode, error, suggestions } di dalam `detail`.
 */
function toBridgeError(err, symbol, timeframe) {
  const detail = err?.response?.data?.detail;
  if (detail && typeof detail === 'object') {
    const error = new Error(detail.error || 'Bridge menolak permintaan chart');
    error.errorCode = detail.errorCode || 'BRIDGE_ERROR';
    error.suggestions = detail.suggestions || [];
    error.status = err.response.status;
    return error;
  }
  const error = new Error(
    `Gagal mengambil chart ${symbol} ${timeframe} dari bridge: ${err?.message || 'unknown error'}`
  );
  error.errorCode = err?.code === 'ECONNABORTED' ? 'BRIDGE_TIMEOUT' : 'BRIDGE_UNREACHABLE';
  return error;
}

async function renderFromBridge(symbol, timeframe) {
  const bridgeUrl = process.env.VM_BRIDGE_URL;
  if (!bridgeUrl) {
    throw new Error('VM_BRIDGE_URL is not configured in environment variables');
  }

  let response;
  try {
    response = await axios.get(`${bridgeUrl}/api/mt5/chart`, {
      params: { symbol, timeframe },
      timeout: 20000,
      headers: bridgeAuthHeaders()
    });
  } catch (err) {
    throw toBridgeError(err, symbol, timeframe);
  }

  const parsed = response.data;
  if (!parsed?.success || !parsed.imageBase64) {
    const error = new Error(parsed?.error || 'Bridge mengembalikan chart tanpa gambar');
    error.errorCode = parsed?.errorCode || 'BRIDGE_EMPTY_RESPONSE';
    throw error;
  }

  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }
  const filename = `chart_${symbol.toLowerCase()}_${timeframe.toLowerCase()}_${Date.now()}.png`;
  const localPath = path.join(OUTPUT_DIR, filename);
  fs.writeFileSync(localPath, Buffer.from(parsed.imageBase64, 'base64'));

  parsed.filePath = localPath;
  delete parsed.imageBase64; // jangan simpan base64 di cache memory

  return parsed;
}

/**
 * Menghasilkan snapshot grafik candlestick HD.
 *
 * @param {string} symbol - Simbol broker, mis. 'XAUUSD.GK' (bukan 'XAUUSD')
 * @param {string} timeframe - 'M15', 'H1', dst.
 * @param {boolean} forceRefresh - Abaikan cache
 * @returns {Promise<Object>} Metadata chart + path file lokal
 * @throws {Error} bila bridge gagal dan tidak ada cache yang cukup baru
 */
export async function getChartSnapshot(symbol = getGoldSymbol(), timeframe = 'M15', forceRefresh = false) {
  symbol = toBrokerSymbol(symbol);
  const key = keyOf(symbol, timeframe);
  const now = Date.now();
  const cached = cache.get(key);

  if (!forceRefresh && cached && (now - cached.renderedAt < CACHE_TTL_MS)) {
    return cached.data;
  }

  // Satu render per (symbol, timeframe); permintaan serentak ikut menumpang.
  const pending = inFlight.get(key);
  if (pending) return pending;

  const task = (async () => {
    try {
      const fresh = await renderFromBridge(symbol, timeframe);
      const data = { ...fresh, stale: false, cachedAt: new Date().toISOString() };
      cache.set(key, { data, renderedAt: Date.now() });
      return data;
    } catch (error) {
      const fallback = cache.get(key);
      const age = fallback ? Date.now() - fallback.renderedAt : Infinity;

      if (fallback && age <= STALE_MAX_MS) {
        logger.warn(
          { symbol, timeframe, ageMs: age, errorCode: error.errorCode, err: error.message },
          '[ChartSnapshotService] Bridge gagal — menyajikan cache BASI yang ditandai'
        );
        return {
          ...fallback.data,
          stale: true,
          staleAgeMs: age,
          staleReason: error.errorCode || 'BRIDGE_ERROR'
        };
      }

      logger.error(
        { symbol, timeframe, errorCode: error.errorCode, err: error.message },
        '[ChartSnapshotService] Bridge gagal dan tidak ada cache yang layak'
      );
      throw error;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, task);
  return task;
}

export default {
  getChartSnapshot
};
