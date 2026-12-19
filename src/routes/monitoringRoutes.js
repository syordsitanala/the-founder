/**
 * ============================================================
 * monitoringRoutes.js — Monitoring & Observability Routes
 * ============================================================
 * Endpoint API untuk memantau performa, ketersediaan,
 * success rate, dan fail rate seluruh endpoint The Founder.
 * ============================================================
 */

import { Router } from 'express';
import {
  handleGetApisMetrics,
  handleGetApiDetail,
  handleGetMonitoringSummary,
  handleGetRecentErrors,
  handlePingProviders,
  handleGetPrometheusMetrics,
  handleResetMetrics,
} from '../controllers/monitoringController.js';

const router = Router();

/**
 * GET /api/monitoring/apis
 * Mengembalikan daftar nama API, total request, success rate, dan fail rate
 * Query: ?category=inbound|external &sort=failRate|requests|latency &search=...
 */
router.get('/apis', handleGetApisMetrics);

/**
 * GET /api/monitoring/apis/:id
 * Mengembalikan statistik spesifik untuk 1 API
 */
router.get('/apis/:id', handleGetApiDetail);

/**
 * GET /api/monitoring/summary
 * Ringkasan global kesehatan sistem, total request, dan status Cloud Run
 */
router.get('/summary', handleGetMonitoringSummary);

/**
 * GET /api/monitoring/errors
 * Jurnal error terbaru lengkap dengan Cloud Trace ID
 * Query: ?limit=50
 */
router.get('/errors', handleGetRecentErrors);

/**
 * GET /api/monitoring/ping-providers
 * Synthetic probe latensi langsung ke Gemini API
 */
router.get('/ping-providers', handlePingProviders);

/**
 * GET /api/monitoring/metrics
 * Format teks Prometheus untuk integrasi Google Cloud Monitoring / Grafana
 */
router.get('/metrics', handleGetPrometheusMetrics);

/**
 * POST /api/monitoring/reset
 * Reset metrik perhitungan
 */
router.post('/reset', handleResetMetrics);

// Default route /api/monitoring -> redirect ke /apis
router.get('/', (req, res) => {
  res.redirect('/api/monitoring/apis');
});

export default router;
