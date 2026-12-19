/**
 * ============================================================
 * monitoringController.js — Monitoring HTTP Handlers
 * ============================================================
 * Menyediakan endpoint untuk:
 *   - GET /api/monitoring/apis : List API, Success Rate & Fail Rate
 *   - GET /api/monitoring/apis/:id : Detail API spesifik
 *   - GET /api/monitoring/summary : Ringkasan sistem & uptime
 *   - GET /api/monitoring/errors : Log error dengan Cloud Trace link
 *   - GET /api/monitoring/ping-providers : Probe latensi provider eksternal
 *   - GET /api/monitoring/metrics : Format eksposisi Prometheus
 *   - POST /api/monitoring/reset : Reset metrik
 * ============================================================
 */

import { monitoringService, getCloudLogsUrl } from '../services/monitoringService.js';
import axios from 'axios';
import { getSecrets } from '../config/appConfig.js';
import logger from '../utils/logger.js';

/**
 * GET /api/monitoring/apis
 * Mengambil seluruh daftar API beserta Success Rate dan Fail Rate
 */
export async function handleGetApisMetrics(req, res) {
  try {
    const { category, sort, search } = req.query;

    const apis = monitoringService.getApisMetrics({
      category: category ? String(category) : null,
      sort: sort ? String(sort) : 'default',
      search: search ? String(search) : null,
    });

    const summary = monitoringService.getSummary();

    return res.status(200).json({
      status: 'ok',
      service: 'The Founder',
      timestamp: new Date().toISOString(),
      filters: {
        category: category || 'all',
        sort: sort || 'default',
        search: search || null,
      },
      overview: {
        totalApis: apis.length,
        totalRequests: summary.stats.totalRequests,
        totalSuccess: summary.stats.totalSuccess,
        totalFailures: summary.stats.totalFailures,
        overallSuccessRate: summary.stats.overallSuccessRateFormatted,
        overallFailRate: summary.stats.overallFailRateFormatted,
        avgLatencyMs: summary.stats.avgLatencyMs,
      },
      apis,
    });
  } catch (error) {
    logger.error('Error di handleGetApisMetrics:', error);
    return res.status(500).json({ error: error.message });
  }
}

/**
 * GET /api/monitoring/apis/:id
 * Mengambil detail metrik untuk satu API spesifik
 */
export async function handleGetApiDetail(req, res) {
  try {
    const { id } = req.params;
    const apiDetail = monitoringService.getApiDetail(id);

    if (!apiDetail) {
      return res.status(404).json({
        error: 'API not found',
        message: `API dengan ID '${id}' belum terdaftar atau belum pernah dipanggil.`,
      });
    }

    return res.status(200).json({
      status: 'ok',
      api: apiDetail,
    });
  } catch (error) {
    logger.error('Error di handleGetApiDetail:', error);
    return res.status(500).json({ error: error.message });
  }
}

/**
 * GET /api/monitoring/summary
 * Mengambil ringkasan global kesehatan dan runtime server
 */
export async function handleGetMonitoringSummary(req, res) {
  try {
    const summary = monitoringService.getSummary();
    return res.status(200).json({
      status: 'ok',
      summary,
    });
  } catch (error) {
    logger.error('Error di handleGetMonitoringSummary:', error);
    return res.status(500).json({ error: error.message });
  }
}

/**
 * GET /api/monitoring/errors
 * Mengambil riwayat error terbaru lengkap dengan link Google Cloud Trace
 */
export async function handleGetRecentErrors(req, res) {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    const errors = monitoringService.getRecentErrors(limit);

    return res.status(200).json({
      status: 'ok',
      count: errors.length,
      limit,
      errors,
      cloudLoggingConsole: getCloudLogsUrl(),
    });
  } catch (error) {
    logger.error('Error di handleGetRecentErrors:', error);
    return res.status(500).json({ error: error.message });
  }
}

/**
 * GET /api/monitoring/ping-providers
 * Uji latensi aktif (Synthetic Probe) ke provider dependensi eksternal
 */
export async function handlePingProviders(req, res) {
  const results = {};

  // Probe Google Gemini API
  const geminiStart = process.hrtime.bigint();
  try {
    const { geminiApiKey } = getSecrets();
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${geminiApiKey || 'dummy'}`;
    const geminiRes = await axios.get(geminiUrl, {
      timeout: 5000,
      validateStatus: () => true,
    });
    const geminiLatency = Number(process.hrtime.bigint() - geminiStart) / 1e6;
    results.geminiAi = {
      status: geminiRes.status === 200 ? 'HEALTHY' : (geminiRes.status === 400 ? 'INVALID_KEY' : 'DEGRADED'),
      httpStatus: geminiRes.status,
      latencyMs: Math.round(geminiLatency),
    };
    monitoringService.recordExternalCall('gemini_ai', {
      success: geminiRes.status === 200,
      latencyMs: geminiLatency,
      statusCode: geminiRes.status,
    });
  } catch (err) {
    const geminiLatency = Number(process.hrtime.bigint() - geminiStart) / 1e6;
    results.geminiAi = { status: 'TIMEOUT_OR_ERROR', error: err.message, latencyMs: Math.round(geminiLatency) };
    monitoringService.recordExternalCall('gemini_ai', {
      success: false,
      latencyMs: geminiLatency,
      error: err.message,
    });
  }

  return res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    providers: results,
  });
}

/**
 * GET /api/monitoring/metrics
 * Eksposisi format Prometheus untuk Google Cloud Monitoring / Grafana
 */
export async function handleGetPrometheusMetrics(req, res) {
  try {
    const apis = monitoringService.getApisMetrics();
    const summary = monitoringService.getSummary();

    let output = '';
    output += '# HELP founder_requests_total Total requests processed by The Founder\n';
    output += '# TYPE founder_requests_total counter\n';
    for (const api of apis) {
      const safeName = api.name.replace(/"/g, '\\"');
      output += `founder_requests_total{api="${safeName}",category="${api.category}",status="success"} ${api.successCount}\n`;
      output += `founder_requests_total{api="${safeName}",category="${api.category}",status="fail"} ${api.failCount}\n`;
    }

    output += '\n# HELP founder_api_success_rate Success rate percentage (0-100)\n';
    output += '# TYPE founder_api_success_rate gauge\n';
    for (const api of apis) {
      const safeName = api.name.replace(/"/g, '\\"');
      output += `founder_api_success_rate{api="${safeName}"} ${api.successRate}\n`;
    }

    output += '\n# HELP founder_api_latency_ms Average latency in milliseconds\n';
    output += '# TYPE founder_api_latency_ms gauge\n';
    for (const api of apis) {
      const safeName = api.name.replace(/"/g, '\\"');
      output += `founder_api_latency_ms{api="${safeName}"} ${api.avgLatencyMs}\n`;
    }

    output += `\n# HELP founder_uptime_seconds Process uptime in seconds\n`;
    output += `# TYPE founder_uptime_seconds gauge\n`;
    output += `founder_uptime_seconds ${summary.uptimeSeconds}\n`;

    res.setHeader('Content-Type', 'text/plain; version=0.0.4');
    return res.status(200).send(output);
  } catch (error) {
    logger.error('Error di handleGetPrometheusMetrics:', error);
    return res.status(500).send('# ERROR: ' + error.message);
  }
}

/**
 * POST /api/monitoring/reset
 * Reset metrik counter
 */
export async function handleResetMetrics(req, res) {
  try {
    const result = monitoringService.resetMetrics();
    return res.status(200).json(result);
  } catch (error) {
    logger.error('Error di handleResetMetrics:', error);
    return res.status(500).json({ error: error.message });
  }
}
