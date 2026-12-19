/**
 * ============================================================
 * monitoringService.js — In-Memory Observability & Metrics Engine
 * ============================================================
 * Melacak metrik performa seluruh API:
 *   1. Inbound HTTP Routes (Cloud Run entry points)
 *   2. External Services (Gemini AI, Firestore)
 *
 * Menghitung secara real-time:
 *   - Success Rate (%) & Fail Rate (%)
 *   - Total Requests, Latency (Min, Max, Avg)
 *   - Status Codes & Error History dengan Google Cloud Trace ID
 * ============================================================
 */

/**
 * Tautan Cloud Logging layanan ini. Nama service dari K_SERVICE (diisi Cloud
 * Run), project dari GOOGLE_CLOUD_PROJECT.
 */
export function getCloudLogsUrl(env = process.env) {
  const service = env.K_SERVICE || 'the-founder';
  const project = env.GOOGLE_CLOUD_PROJECT ? `?project=${env.GOOGLE_CLOUD_PROJECT}` : '';
  return `https://console.cloud.google.com/run/detail/asia-southeast1/${service}/observability/logs${project}`;
}

class MonitoringService {
  constructor() {
    this.startTime = Date.now();
    this.maxErrorHistory = 100;
    this.recentErrors = [];

    // Map untuk menyimpan metrik per API ID
    this.metricsMap = new Map();

    // Inisialisasi katalog API standar (Inbound & External)
    this._initializeCatalog();
  }

  /**
   * Daftarkan API default agar muncul di katalog sejak awal (status IDLE jika belum dipanggil)
   */
  _initializeCatalog() {
    const defaultApis = [
      // Inbound HTTP Routes
      { id: 'POST_/webhook/telegram/signal', name: 'POST /webhook/telegram/signal', category: 'Inbound HTTP', method: 'POST', path: '/webhook/telegram/signal' },
      { id: 'POST_/cron/tick', name: 'POST /cron/tick', category: 'Inbound HTTP', method: 'POST', path: '/cron/tick' },
      { id: 'POST_/cron/founder-daily-report', name: 'POST /cron/founder-daily-report', category: 'Inbound HTTP', method: 'POST', path: '/cron/founder-daily-report' },
      { id: 'POST_/cron/founder-morning-briefing', name: 'POST /cron/founder-morning-briefing', category: 'Inbound HTTP', method: 'POST', path: '/cron/founder-morning-briefing' },
      { id: 'POST_/cron/shadow-daily-digest', name: 'POST /cron/shadow-daily-digest', category: 'Inbound HTTP', method: 'POST', path: '/cron/shadow-daily-digest' },
      { id: 'POST_/api/tenants/founder/stream', name: 'POST /api/tenants/founder/stream', category: 'Inbound HTTP', method: 'POST', path: '/api/tenants/founder/stream' },
      { id: 'GET_/api/tenants/founder/models', name: 'GET /api/tenants/founder/models', category: 'Inbound HTTP', method: 'GET', path: '/api/tenants/founder/models' },
      { id: 'GET_/api/gold/confluence', name: 'GET /api/gold/confluence', category: 'Inbound HTTP', method: 'GET', path: '/api/gold/confluence' },
      { id: 'GET_/api/gold/technical', name: 'GET /api/gold/technical', category: 'Inbound HTTP', method: 'GET', path: '/api/gold/technical' },
      { id: 'GET_/api/monitoring/apis', name: 'GET /api/monitoring/apis', category: 'Inbound HTTP', method: 'GET', path: '/api/monitoring/apis' },

      // External Outbound Services
      { id: 'EXT_gemini_ai', name: 'Google Gemini AI API', category: 'External Service', method: 'OUTBOUND', path: 'generativelanguage.googleapis.com' },
      { id: 'EXT_cloud_firestore', name: 'Google Cloud Firestore', category: 'External Service', method: 'OUTBOUND', path: 'firestore.googleapis.com' },
    ];

    for (const api of defaultApis) {
      this._createMetricEntry(api.id, api.name, api.category, api.method, api.path);
    }
  }

  _createMetricEntry(id, name, category, method, path) {
    if (!this.metricsMap.has(id)) {
      this.metricsMap.set(id, {
        id,
        name,
        category,
        method,
        path,
        totalRequests: 0,
        successCount: 0,
        failCount: 0,
        totalLatencyMs: 0,
        minLatencyMs: null,
        maxLatencyMs: 0,
        statusCodes: {},
        lastCalledAt: null,
        lastStatus: null,
        lastError: null,
      });
    }
    return this.metricsMap.get(id);
  }

  /**
   * Normalisasi path HTTP dinamis agar tidak menjadi ribuan entri berbeda
   */
  normalizePath(method, rawPath) {
    let clean = rawPath.split('?')[0]; // buang query string
    if (clean.length > 1 && clean.endsWith('/')) {
      clean = clean.slice(0, -1);
    }

    // Pola umum normalisasi
    if (clean.startsWith('/media/preview/')) return '/media/preview/:type/:filename';
    if (clean.startsWith('/media/')) return '/media/:type/:filename';
    if (clean.startsWith('/maps/')) return '/maps/:token';
    if (clean.startsWith('/webhook/telegram/')) return clean;
    if (clean.startsWith('/webhook/')) return '/webhook/:token';
    if (clean.startsWith('/api/monitoring/apis/')) return '/api/monitoring/apis/:id';

    return clean;
  }

  /**
   * Catat request Inbound HTTP yang selesai diproses oleh Express
   */
  recordHttpRequest({ method, rawPath, statusCode, latencyMs, error = null, traceId = null }) {
    // Jangan catat static asset statis (css, js, gambar publik) agar metrik API tetap fokus
    if (
      rawPath.startsWith('/public') ||
      rawPath.startsWith('/dashboard/style.css') ||
      rawPath.startsWith('/dashboard/app.js') ||
      rawPath.endsWith('.ico') ||
      rawPath.endsWith('.css') ||
      rawPath.endsWith('.js')
    ) {
      return;
    }

    const normPath = this.normalizePath(method, rawPath);
    const id = `${method}_${normPath}`;
    const name = `${method} ${normPath}`;

    let entry = this.metricsMap.get(id);
    if (!entry) {
      entry = this._createMetricEntry(id, name, 'Inbound HTTP', method, normPath);
    }

    this._updateEntry(entry, {
      statusCode,
      latencyMs,
      error,
      traceId,
      path: normPath,
    });
  }

  /**
   * Catat panggilan ke layanan eksternal (Gemini, Firestore, dll.)
   */
  recordExternalCall(serviceKey, { success, latencyMs, statusCode = 200, error = null, traceId = null }) {
    const id = `EXT_${serviceKey}`;
    let entry = this.metricsMap.get(id);
    if (!entry) {
      entry = this._createMetricEntry(id, serviceKey, 'External Service', 'OUTBOUND', serviceKey);
    }

    this._updateEntry(entry, {
      statusCode: success ? (statusCode || 200) : (statusCode >= 400 ? statusCode : 500),
      latencyMs,
      error,
      traceId,
      path: entry.path,
    });
  }

  _updateEntry(entry, { statusCode, latencyMs, error, traceId, path }) {
    const isSuccess = statusCode >= 200 && statusCode < 400;

    entry.totalRequests += 1;
    if (isSuccess) {
      entry.successCount += 1;
    } else {
      entry.failCount += 1;
      entry.lastError = error ? (typeof error === 'string' ? error : error.message) : `HTTP ${statusCode}`;

      // Simpan ke riwayat error
      this.recentErrors.unshift({
        timestamp: new Date().toISOString(),
        apiId: entry.id,
        apiName: entry.name,
        category: entry.category,
        path,
        statusCode,
        error: entry.lastError,
        latencyMs: Math.round(latencyMs),
        traceId: traceId || 'N/A',
        cloudLogUrl: getCloudLogsUrl(),
      });

      if (this.recentErrors.length > this.maxErrorHistory) {
        this.recentErrors.pop();
      }
    }

    // Status code frequency
    entry.statusCodes[statusCode] = (entry.statusCodes[statusCode] || 0) + 1;

    // Latency stats
    entry.totalLatencyMs += latencyMs;
    if (entry.minLatencyMs === null || latencyMs < entry.minLatencyMs) {
      entry.minLatencyMs = Math.round(latencyMs);
    }
    if (latencyMs > entry.maxLatencyMs) {
      entry.maxLatencyMs = Math.round(latencyMs);
    }

    entry.lastCalledAt = new Date().toISOString();
    entry.lastStatus = statusCode;
  }

  /**
   * Ambil daftar seluruh API beserta Success Rate dan Fail Rate
   */
  getApisMetrics({ category = null, sort = 'default', search = null } = {}) {
    const list = [];

    for (const [id, entry] of this.metricsMap.entries()) {
      // Filter kategori jika diberikan
      if (category) {
        const catLower = category.toLowerCase();
        if (catLower === 'inbound' && entry.category !== 'Inbound HTTP') continue;
        if (catLower === 'external' && entry.category !== 'External Service') continue;
      }

      // Filter search
      if (search) {
        const q = search.toLowerCase();
        if (!entry.name.toLowerCase().includes(q) && !entry.path.toLowerCase().includes(q)) {
          continue;
        }
      }

      const total = entry.totalRequests;
      let successRate = 0;
      let failRate = 0;
      let avgLatencyMs = 0;
      let health = 'IDLE';

      if (total > 0) {
        successRate = Number(((entry.successCount / total) * 100).toFixed(2));
        failRate = Number(((entry.failCount / total) * 100).toFixed(2));
        avgLatencyMs = Number((entry.totalLatencyMs / total).toFixed(1));

        if (failRate === 0) {
          health = 'HEALTHY';
        } else if (failRate <= 15) {
          health = 'DEGRADED';
        } else {
          health = 'DOWN';
        }
      }

      list.push({
        id: entry.id,
        name: entry.name,
        category: entry.category,
        method: entry.method,
        path: entry.path,
        totalRequests: entry.totalRequests,
        successCount: entry.successCount,
        failCount: entry.failCount,
        successRate,
        successRateFormatted: `${successRate.toFixed(2)}%`,
        failRate,
        failRateFormatted: `${failRate.toFixed(2)}%`,
        avgLatencyMs,
        minLatencyMs: entry.minLatencyMs ?? 0,
        maxLatencyMs: entry.maxLatencyMs,
        statusCodes: entry.statusCodes,
        lastCalledAt: entry.lastCalledAt,
        lastStatus: entry.lastStatus,
        lastError: entry.lastError,
        health,
      });
    }

    // Pengurutan (Sorting)
    if (sort === 'failRate') {
      list.sort((a, b) => b.failRate - a.failRate || b.totalRequests - a.totalRequests);
    } else if (sort === 'requests') {
      list.sort((a, b) => b.totalRequests - a.totalRequests);
    } else if (sort === 'latency') {
      list.sort((a, b) => b.avgLatencyMs - a.avgLatencyMs);
    } else {
      // Default: Yang paling aktif dan error rate tinggi di atas, lalu urut nama
      list.sort((a, b) => {
        if (b.totalRequests !== a.totalRequests) {
          return b.totalRequests - a.totalRequests;
        }
        return a.name.localeCompare(b.name);
      });
    }

    return list;
  }

  /**
   * Ambil ringkasan agregat monitoring sistem
   */
  getSummary() {
    let totalApis = 0;
    let totalRequests = 0;
    let totalSuccess = 0;
    let totalFailures = 0;
    let sumLatencyMs = 0;

    for (const entry of this.metricsMap.values()) {
      totalApis += 1;
      totalRequests += entry.totalRequests;
      totalSuccess += entry.successCount;
      totalFailures += entry.failCount;
      sumLatencyMs += entry.totalLatencyMs;
    }

    const overallSuccessRate = totalRequests > 0
      ? Number(((totalSuccess / totalRequests) * 100).toFixed(2))
      : 100.0;

    const overallFailRate = totalRequests > 0
      ? Number(((totalFailures / totalRequests) * 100).toFixed(2))
      : 0.0;

    const avgLatencyMs = totalRequests > 0
      ? Number((sumLatencyMs / totalRequests).toFixed(1))
      : 0;

    const memory = process.memoryUsage();
    const uptimeSec = Math.floor((Date.now() - this.startTime) / 1000);

    return {
      service: 'The Founder',
      environment: process.env.NODE_ENV || 'production',
      cloudRunRegion: 'asia-southeast1',
      uptimeSeconds: uptimeSec,
      uptimeFormatted: this._formatUptime(uptimeSec),
      timestamp: new Date().toISOString(),
      stats: {
        totalMonitoredApis: totalApis,
        totalRequests,
        totalSuccess,
        totalFailures,
        overallSuccessRate,
        overallSuccessRateFormatted: `${overallSuccessRate.toFixed(2)}%`,
        overallFailRate,
        overallFailRateFormatted: `${overallFailRate.toFixed(2)}%`,
        avgLatencyMs,
      },
      system: {
        nodeVersion: process.version,
        platform: process.platform,
        heapUsedMb: Math.round((memory.heapUsed / 1024 / 1024) * 10) / 10,
        heapTotalMb: Math.round((memory.heapTotal / 1024 / 1024) * 10) / 10,
        rssMb: Math.round((memory.rss / 1024 / 1024) * 10) / 10,
      },
      observabilityLink: getCloudLogsUrl(),
    };
  }

  /**
   * Ambil riwayat error terbaru
   */
  getRecentErrors(limit = 50) {
    return this.recentErrors.slice(0, limit);
  }

  /**
   * Ambil detail API spesifik berdasarkan ID
   */
  getApiDetail(id) {
    const entry = this.metricsMap.get(id);
    if (!entry) return null;

    const total = entry.totalRequests;
    const successRate = total > 0 ? Number(((entry.successCount / total) * 100).toFixed(2)) : 0;
    const failRate = total > 0 ? Number(((entry.failCount / total) * 100).toFixed(2)) : 0;
    const avgLatencyMs = total > 0 ? Number((entry.totalLatencyMs / total).toFixed(1)) : 0;

    let health = 'IDLE';
    if (total > 0) {
      if (failRate === 0) {
        health = 'HEALTHY';
      } else if (failRate <= 15) {
        health = 'DEGRADED';
      } else {
        health = 'DOWN';
      }
    }

    return {
      ...entry,
      successRate,
      successRateFormatted: `${successRate.toFixed(2)}%`,
      failRate,
      failRateFormatted: `${failRate.toFixed(2)}%`,
      avgLatencyMs,
      health,
    };
  }

  /**
   * Reset seluruh metrik counter ke nol
   */
  resetMetrics() {
    this.startTime = Date.now();
    this.recentErrors = [];
    this.metricsMap.clear();
    this._initializeCatalog();
    return { success: true, message: 'All monitoring metrics reset successfully.' };
  }

  _formatUptime(seconds) {
    const days = Math.floor(seconds / (3600 * 24));
    const hours = Math.floor((seconds % (3600 * 24)) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    const parts = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);
    parts.push(`${secs}s`);
    return parts.join(' ');
  }
}

// Singleton instance
export const monitoringService = new MonitoringService();
export default monitoringService;
