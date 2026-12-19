/**
 * ============================================================
 * test_monitoring_api.js — Uji Verifikasi Lokal API Monitoring
 * ============================================================
 * Menjalankan pengetesan komprehensif tanpa perlu deploy ke Cloud Run:
 *   1. Verifikasi kalkulasi Success Rate & Fail Rate di MonitoringService
 *   2. Simulasi request sukses (200) & gagal (4xx/5xx)
 *   3. Panggilan endpoint HTTP lokal /api/monitoring/apis
 *   4. Verifikasi format eksposisi Prometheus & Error Journal
 * ============================================================
 */

process.env.PORT = process.env.PORT || '8098';

import { monitoringService } from '../src/services/monitoringService.js';
const { default: app } = await import('../src/index.js');
import http from 'http';
import axios from 'axios';

console.log('\n=============================================================');
console.log('🧪 UJI VERIFIKASI LOKAL: API MONITORING & SUCCESS/FAIL RATE');
console.log('=============================================================\n');

async function runMonitoringTests() {
  let passedCount = 0;
  let totalTests = 0;

  function assert(condition, message) {
    totalTests++;
    if (condition) {
      console.log(`  ✅ [PASS] ${message}`);
      passedCount++;
    } else {
      console.error(`  ❌ [FAIL] ${message}`);
    }
  }

  // -------------------------------------------------------------
  // TAHAP 1: Reset & Uji Inisialisasi Monitoring Service
  // -------------------------------------------------------------
  console.log('📋 TAHAP 1: Pengujian Katalog & Status Awal');
  monitoringService.resetMetrics();
  const initialApis = monitoringService.getApisMetrics();

  assert(initialApis.length >= 10, `Katalog memiliki minimal 10 API terdaftar (Ditemukan: ${initialApis.length})`);
  const initialWebhook = initialApis.find(a => a.name === 'POST /webhook/telegram/signal');
  assert(initialWebhook !== undefined, 'POST /webhook/telegram/signal terdaftar di katalog');
  assert(initialWebhook?.health === 'IDLE', 'API baru berstatus IDLE sebelum menerima request');
  assert(initialWebhook?.totalRequests === 0, 'Total request awal adalah 0');

  // -------------------------------------------------------------
  // TAHAP 2: Simulasi Request & Validasi Rumus Success/Fail Rate
  // -------------------------------------------------------------
  console.log('\n📊 TAHAP 2: Simulasi Request & Kalkulasi Success/Fail Rate');

  // Skenario A: 8 request sukses (200), 2 request gagal (500) pada POST /webhook/telegram/signal
  console.log('   Simulasi: 8 sukses & 2 gagal pada "POST /webhook/telegram/signal"');
  for (let i = 0; i < 8; i++) {
    monitoringService.recordHttpRequest({
      method: 'POST',
      rawPath: '/webhook/telegram/signal',
      statusCode: 200,
      latencyMs: 30 + i * 2,
    });
  }
  monitoringService.recordHttpRequest({
    method: 'POST',
    rawPath: '/webhook/telegram/signal',
    statusCode: 500,
    latencyMs: 120,
    error: 'Database timeout simulation',
    traceId: 'trace-test-500-1',
  });
  monitoringService.recordHttpRequest({
    method: 'POST',
    rawPath: '/webhook/telegram/signal',
    statusCode: 401,
    latencyMs: 15,
    error: 'Invalid webhook token simulation',
    traceId: 'trace-test-401-2',
  });

  const webhookMetric = monitoringService.getApiDetail('POST_/webhook/telegram/signal');
  assert(webhookMetric.totalRequests === 10, `Total request = 10 (Aktual: ${webhookMetric.totalRequests})`);
  assert(webhookMetric.successCount === 8, `Success count = 8 (Aktual: ${webhookMetric.successCount})`);
  assert(webhookMetric.failCount === 2, `Fail count = 2 (Aktual: ${webhookMetric.failCount})`);
  assert(webhookMetric.successRate === 80.00, `Success rate angka = 80.00% (Aktual: ${webhookMetric.successRate}%)`);
  assert(webhookMetric.successRateFormatted === '80.00%', `Success rate string = "80.00%" (Aktual: ${webhookMetric.successRateFormatted})`);
  assert(webhookMetric.failRate === 20.00, `Fail rate angka = 20.00% (Aktual: ${webhookMetric.failRate}%)`);
  assert(webhookMetric.failRateFormatted === '20.00%', `Fail rate string = "20.00%" (Aktual: ${webhookMetric.failRateFormatted})`);
  assert(webhookMetric.health === 'DOWN', `Health status = DOWN untuk fail rate 20% (Aktual: ${webhookMetric.health})`);

  // Skenario B: 10 request sukses 100% pada POST /api/tenants/founder/stream
  console.log('   Simulasi: 10 request sukses 100% pada "POST /api/tenants/founder/stream"');
  for (let i = 0; i < 10; i++) {
    monitoringService.recordHttpRequest({
      method: 'POST',
      rawPath: '/api/tenants/founder/stream',
      statusCode: 200,
      latencyMs: 400 + i * 10,
    });
  }
  const streamMetric = monitoringService.getApiDetail('POST_/api/tenants/founder/stream');
  assert(streamMetric.successRate === 100.00, `Stream Success rate = 100.00% (Aktual: ${streamMetric.successRate}%)`);
  assert(streamMetric.failRate === 0.00, `Stream Fail rate = 0.00% (Aktual: ${streamMetric.failRate}%)`);
  assert(streamMetric.health === 'HEALTHY', `Health status = HEALTHY (Aktual: ${streamMetric.health})`);

  // Skenario C: External Service Call (Gemini AI: 9 sukses, 1 fail = 90% success)
  console.log('   Simulasi: External Call ke Google Gemini AI (9 sukses, 1 fail)');
  for (let i = 0; i < 9; i++) {
    monitoringService.recordExternalCall('gemini_ai', { success: true, latencyMs: 650, statusCode: 200 });
  }
  monitoringService.recordExternalCall('gemini_ai', {
    success: false,
    latencyMs: 1200,
    statusCode: 429,
    error: 'Quota Exceeded',
    traceId: 'gemini-429-trace',
  });
  const geminiMetric = monitoringService.getApiDetail('EXT_gemini_ai');
  assert(geminiMetric.totalRequests === 10, `Gemini Total = 10 (Aktual: ${geminiMetric.totalRequests})`);
  assert(geminiMetric.successRate === 90.00, `Gemini Success rate = 90.00% (Aktual: ${geminiMetric.successRate}%)`);
  assert(geminiMetric.failRate === 10.00, `Gemini Fail rate = 10.00% (Aktual: ${geminiMetric.failRate}%)`);
  assert(geminiMetric.health === 'DEGRADED', `Gemini status = DEGRADED (Aktual: ${geminiMetric.health})`);

  // -------------------------------------------------------------
  // TAHAP 3: Uji Summary & Recent Error Journal
  // -------------------------------------------------------------
  console.log('\n📝 TAHAP 3: Pengujian Ringkasan Sistem & Jurnal Error');
  const summary = monitoringService.getSummary();
  assert(summary.stats.totalRequests === 30, `Summary total requests = 30 (Aktual: ${summary.stats.totalRequests})`);
  assert(summary.stats.totalSuccess === 27, `Summary total success = 27 (Aktual: ${summary.stats.totalSuccess})`);
  assert(summary.stats.totalFailures === 3, `Summary total failures = 3 (Aktual: ${summary.stats.totalFailures})`);
  assert(summary.stats.overallSuccessRate === 90.00, `Summary overall success rate = 90.00% (Aktual: ${summary.stats.overallSuccessRate}%)`);
  assert(summary.stats.overallFailRate === 10.00, `Summary overall fail rate = 10.00% (Aktual: ${summary.stats.overallFailRate}%)`);

  const recentErrors = monitoringService.getRecentErrors();
  assert(recentErrors.length === 3, `Jurnal error menyimpan 3 kegagalan (Aktual: ${recentErrors.length})`);
  assert(recentErrors[0].cloudLogUrl.includes('asia-southeast1'), 'Link Observability Cloud Run valid');

  // -------------------------------------------------------------
  // TAHAP 4: Uji HTTP Endpoints Live pada Server Lokal
  // -------------------------------------------------------------
  console.log('\n🌐 TAHAP 4: Pengujian Live HTTP Endpoint Express Lokal');
  const TEST_PORT = 8999;
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(TEST_PORT, resolve));
  const baseUrl = `http://localhost:${TEST_PORT}`;

  try {
    // 1. Tes GET /api/monitoring/apis
    const resApis = await axios.get(`${baseUrl}/api/monitoring/apis`);
    assert(resApis.status === 200, `GET /api/monitoring/apis return HTTP 200`);
    assert(resApis.data.status === 'ok', `Respon JSON status = ok`);
    assert(Array.isArray(resApis.data.apis), `apis adalah array`);
    assert(resApis.data.overview.totalRequests >= 30, `Overview total requests terbaca di API`);

    // 2. Tes GET /api/monitoring/apis dengan filter category=inbound
    const resInbound = await axios.get(`${baseUrl}/api/monitoring/apis?category=inbound`);
    assert(resInbound.data.apis.every(a => a.category === 'Inbound HTTP'), `Filter category=inbound hanya memuat Inbound HTTP`);

    // 3. Tes GET /api/monitoring/summary
    const resSummary = await axios.get(`${baseUrl}/api/monitoring/summary`);
    assert(resSummary.status === 200, `GET /api/monitoring/summary return HTTP 200`);
    assert(resSummary.data.summary.service === 'The Founder', `Service name terbaca benar`);

    // 4. Tes GET /api/monitoring/errors
    const resErrors = await axios.get(`${baseUrl}/api/monitoring/errors`);
    assert(resErrors.status === 200, `GET /api/monitoring/errors return HTTP 200`);
    assert(resErrors.data.count === 3, `Jumlah error terdata = 3`);

    // 5. Tes GET /api/monitoring/metrics (Prometheus)
    const resProm = await axios.get(`${baseUrl}/api/monitoring/metrics`);
    assert(resProm.status === 200, `GET /api/monitoring/metrics return HTTP 200`);
    assert(resProm.data.includes('founder_api_success_rate'), `Format Prometheus memuat metric success rate`);
    assert(resProm.data.includes('founder_api_latency_ms'), `Format Prometheus memuat metric latency`);

    // 6. Cetak Contoh Output Respon API ke Layar
    console.log('\n📄 Cuplikan Respon API "GET /api/monitoring/apis":');
    console.log(JSON.stringify({
      status: resApis.data.status,
      overview: resApis.data.overview,
      sampleApi: resApis.data.apis.find(a => a.name === 'POST /webhook/telegram/signal'),
    }, null, 2));

  } finally {
    server.close();
  }

  // -------------------------------------------------------------
  // KESIMPULAN
  // -------------------------------------------------------------
  console.log('\n=============================================================');
  console.log(`🏁 HASIL PENGUJIAN LOKAL: ${passedCount} / ${totalTests} BERHASIL (${Math.round((passedCount / totalTests) * 100)}%)`);
  console.log('=============================================================\n');

  if (passedCount === totalTests) {
    console.log('✨ Semua pengujian lokal API monitoring berhasil 100%!');
    process.exit(0);
  } else {
    console.error('⚠️ Terdapat pengujian yang gagal.');
    process.exit(1);
  }
}

runMonitoringTests().catch((err) => {
  console.error('💥 Fatal error dalam pengujian lokal:', err);
  process.exit(1);
});
