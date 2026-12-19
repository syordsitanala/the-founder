/**
 * ============================================================
 * monitoringMiddleware.js — Express Request Metrics Tracker
 * ============================================================
 * Mencegat seluruh request HTTP yang masuk ke Express.
 * Mengukur latency, mencatat HTTP status code, serta mengaitkannya
 * dengan Cloud Trace ID untuk observabilitas Cloud Run.
 * ============================================================
 */

import { monitoringService } from '../services/monitoringService.js';
import { getTraceContext } from './traceMiddleware.js';

export function monitoringMiddleware(req, res, next) {
  const startNs = process.hrtime.bigint();

  // Dengarkan saat respon selesai dikirim ke client
  res.on('finish', () => {
    try {
      const endNs = process.hrtime.bigint();
      const latencyMs = Number(endNs - startNs) / 1e6; // Konversi nanodetik ke milidetik
      const traceContext = getTraceContext();

      const rawPath = req.originalUrl || req.path || req.url;
      const method = req.method;
      const statusCode = res.statusCode;

      // Ambil pesan error jika ada yang disimpan controller di res.locals
      const errorMessage = res.locals?.errorMessage || (statusCode >= 400 ? `HTTP ${statusCode}` : null);

      monitoringService.recordHttpRequest({
        method,
        rawPath,
        statusCode,
        latencyMs,
        error: errorMessage,
        traceId: traceContext?.traceId || null,
      });
    } catch (err) {
      // Jangan pernah biarkan kegagalan monitoring mengganggu lifecycle request
      console.error('[MonitoringMiddleware] Error recording request metric:', err.message);
    }
  });

  next();
}

export default monitoringMiddleware;
