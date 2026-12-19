/**
 * ============================================================
 * goldAnalysisRoutes.js — Routes Analisa XAUUSD Dual-Pillar
 * ============================================================
 */

import { Router } from 'express';
import {
  getTechnical,
  getDxy,
  getCorrelation,
  getConfluence,
  getSchedulerStatus,
  postSchedulerRun
} from '../controllers/goldAnalysisController.js';
import { marketDataRateLimit } from '../middlewares/rateLimit.js';
import { requireDashboardAuth } from '../middlewares/apiAuth.js';

const router = Router();

// Endpoint di bawah tetap publik — isinya data pasar, bukan data akun — tapi
// tiap panggilan menyentuh terminal MT5 yang sama dengan akun live, jadi
// lajunya dibatasi. Pemanggil bertoken admin dilewatkan.
router.use(marketDataRateLimit);

// GET /api/gold/technical — Analisa teknikal M15/H1/H4 (8 indikator)
router.get('/technical', getTechnical);

// GET /api/gold/dxy — Analisa korelasi Dollar Index vs ekonomi AS vs emas
router.get('/dxy', getDxy);

// GET /api/gold/correlation — Koefisien korelasi mentah (tanpa AI)
router.get('/correlation', getCorrelation);

// GET /api/gold/confluence — Keputusan gabungan tiga pilar
router.get('/confluence', getConfluence);

// GET /api/gold/scheduler — Status penjadwal sinyal per jam
router.get('/scheduler', getSchedulerStatus);

// POST /api/gold/scheduler/run — Evaluasi konfluensi sekarang juga (uji manual)
//
// Memaksa evaluasi, BUKAN memaksa kiriman: bila ketiga timeframe belum konfirm
// atau setup yang sama masih berjalan, tidak ada pesan yang keluar.
//
// Tetap dikunci sebagai aksi operator: saat konfirmasi memang terpenuhi, rute
// ini menyiarkan sinyal ke grup Telegram — siapa pun yang tahu URL-nya bisa
// memancing pesan keluar.
router.post('/scheduler/run', requireDashboardAuth, postSchedulerRun);

export default router;
