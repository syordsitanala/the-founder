/**
 * ============================================================
 * goldAnalysisController.js — REST Handler Analisa XAUUSD
 * ============================================================
 * Mengekspos tiga pilar analisa emas (News, Technical, DXY) serta
 * keputusan konfluensi gabungan sebagai endpoint JSON.
 * ============================================================
 */

import goldAnalysisService from '../services/goldAnalysisService.js';
import goldReportScheduler from '../services/goldReportScheduler.js';
import { getGoldSymbol } from '../config/mt5Account.js';
import logger from '../utils/logger.js';

/** Membaca flag ?refresh=true dari query string. */
function wantsRefresh(req) {
  return String(req.query.refresh || '').toLowerCase() === 'true';
}

/** Membungkus handler async agar error selalu jadi respons JSON yang rapi. */
function handle(name, fn) {
  return async (req, res) => {
    const startedAt = Date.now();
    try {
      const data = await fn(req);
      res.status(200).json({
        success: true,
        durationMs: Date.now() - startedAt,
        ...data
      });
    } catch (err) {
      logger.error({ err: err.message }, `[GoldAnalysis] ${name} gagal`);
      res.status(500).json({
        success: false,
        error: err.message,
        durationMs: Date.now() - startedAt
      });
    }
  };
}

/**
 * GET /api/gold/technical
 * Query: symbol, timeframes (comma separated), maType, narrative=false, refresh=true
 */
export const getTechnical = handle('technical', async (req) => {
  const timeframes = req.query.timeframes
    ? String(req.query.timeframes).split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)
    : undefined;

  return goldAnalysisService.runTechnicalAnalysis({
    symbol: String(req.query.symbol || getGoldSymbol()).trim(),
    timeframes,
    maType: (req.query.maType || process.env.GOLD_MA_TYPE || 'EMA').toUpperCase(),
    withNarrative: String(req.query.narrative || 'true').toLowerCase() !== 'false',
    forceRefresh: wantsRefresh(req)
  });
});

/**
 * GET /api/gold/dxy
 * Analisa korelasi Dollar Index terhadap ekonomi AS & emas.
 */
export const getDxy = handle('dxy', async (req) => {
  return goldAnalysisService.runDxyAnalysis({ forceRefresh: wantsRefresh(req) });
});

/**
 * GET /api/gold/correlation
 * Hanya koefisien korelasi terhitung (tanpa memanggil AI) — cepat & murah.
 */
export const getCorrelation = handle('correlation', async () => {
  const correlation = await goldAnalysisService.computeDxyGoldCorrelation();
  return {
    correlation,
    note: correlation
      ? null
      : 'Simbol Dollar Index tidak tersedia di broker. Set env DXY_SYMBOL (pisahkan dengan ";") bila broker memakai nama lain.'
  };
});

/**
 * GET /api/gold/confluence
 * Menjalankan ketiga pilar lalu menggabungkannya jadi satu keputusan.
 */
export const getConfluence = handle('confluence', async (req) => {
  return goldAnalysisService.runFullConfluence({ forceRefresh: wantsRefresh(req) });
});

/**
 * GET /api/gold/scheduler
 * Status penjadwal laporan per jam (jadwal, jendela aktif, kiriman terakhir).
 */
export const getSchedulerStatus = handle('scheduler-status', async () => {
  return { scheduler: await goldReportScheduler.getSchedulerStatus() };
});

/**
 * POST /api/gold/scheduler/run
 * Memaksa evaluasi konfluensi sekarang, mengabaikan jadwal. Untuk uji manual.
 *
 * Memaksa evaluasi BUKAN memaksa kiriman: bila ketiga timeframe belum
 * konfirm, atau setup yang sama masih berjalan, hasilnya tetap tidak ada
 * pesan. Alasannya ikut dipulangkan di `result.reason`.
 */
export const postSchedulerRun = handle('scheduler-run', async () => {
  const result = await goldReportScheduler.runSchedulerTick({ force: true });
  return { result };
});

export default {
  getTechnical,
  getDxy,
  getCorrelation,
  getConfluence,
  getSchedulerStatus,
  postSchedulerRun
};
