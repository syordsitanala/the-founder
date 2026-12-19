/**
 * ============================================================
 * index.js — Application Entry Point (The Founder)
 * ============================================================
 * Bootstrap Express server, Firebase Admin SDK, dan mount routes.
 * Cloud Run akan menjalankan file ini sebagai entry point.
 *
 * Layanan ini hanya The Founder: situs di root (dan /founder/* untuk
 * tautan lama), API /api/founder, /api/tenants/founder, /api/chat/founder,
 * /api/gold, webhook bot sinyal Telegram, dan cron /cron/*.
 * ============================================================
 */

import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import admin from 'firebase-admin';
import axios from 'axios';
import axiosRetry from 'axios-retry';

// Menerapkan retry mechanism secara global (Exponential Backoff)
axiosRetry(axios, {
  retries: 3,
  retryDelay: axiosRetry.exponentialDelay,
  retryCondition: (error) => {
    // Retry pada network error atau 5xx server error, ATAU 429 Too Many Requests
    return axiosRetry.isNetworkOrIdempotentRequestError(error) || error.response?.status === 429;
  }
});

import { traceMiddleware } from './middlewares/traceMiddleware.js';
import { monitoringMiddleware } from './middlewares/monitoringMiddleware.js';
import webhookRoutes from './routes/webhookRoutes.js';
import cronRoutes from './routes/cronRoutes.js';
import monitoringRoutes from './routes/monitoringRoutes.js';
import founderRoutes from './routes/founderRoutes.js'; // [ISOLATED MODULE - THE FOUNDER]
import tenantPageRoutes from './routes/tenantPageRoutes.js';
import goldAnalysisRoutes from './routes/goldAnalysisRoutes.js';
import authRoutes from './routes/authRoutes.js';
import { resolveTenant } from './middlewares/tenantMiddleware.js';
import { loginGate } from './middlewares/loginGate.js';
import logger from './utils/logger.js';



// ============================================================
// 1. INITIALIZE FIREBASE ADMIN SDK
// ============================================================

if (!admin.apps.length) {
  admin.initializeApp({
    projectId: process.env.GOOGLE_CLOUD_PROJECT,
  });
  logger.info(`🔥 Firebase Admin initialized (project: ${process.env.GOOGLE_CLOUD_PROJECT || 'auto-detect'})`);
}


// ============================================================
// 2. CREATE EXPRESS APP
// ============================================================

const app = express();

// Pasang Trace ID Middleware (Paling Atas)
app.use(traceMiddleware);

// Pasang Monitoring & Metrics Middleware (Mencatat Latency & Success/Fail Rate seluruh API)
app.use(monitoringMiddleware);

// Keamanan HTTP Header (Nonaktifkan CSP strict untuk Web UI Chat & Static Assets)
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));

import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const tenantsDir = path.join(__dirname, '..', 'public', 'tenants');

// Body parsers dengan batasan ukuran (unggahan brain/EA dikirim sebagai JSON base64)
app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ extended: true, limit: '30mb' }));

// Health check JSON — untuk Cloud Run probes & uptime check. "/" kini halaman
// depan situs. Cloud Run mencadangkan sebagian path berakhiran "z" di URL
// publiknya, jadi /health disediakan sebagai alias untuk cek dari luar.
function handleHealthCheck(req, res) {
  res.status(200).json({
    status: 'ok',
    service: 'the-founder',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  });
}
app.get(['/healthz', '/health'], handleHealthCheck);

// Resolve tenant identity from either a shared namespace or a custom domain.
app.use(resolveTenant);

// ============================================================
// LOGIN GATE — hanya host di LOGIN_GATE_HOSTS (default kosong, jadi situs
// publik tidak dikunci). API operator dijaga apiAuth.js di host mana pun.
// Halaman login & endpoint /auth/* dipasang SEBELUM gate & static.
// ============================================================
const loginDir = path.join(__dirname, '..', 'public', 'login');
app.get(['/login', '/login/'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(loginDir, 'index.html'));
});
app.use('/login', express.static(loginDir, { index: false }));
app.use('/auth', authRoutes);
app.use(loginGate);

// Serve static files (aset situs The Founder)
app.use('/public', express.static(path.join(__dirname, '..', 'public')));
app.use('/tenants', express.static(tenantsDir));

// Situs The Founder: "/" (host mana pun) dan "/founder/*" (tautan lama)
app.use(tenantPageRoutes);


// ============================================================
// 3. MOUNT ROUTES
// ============================================================

// AI Chat Streaming API (Server-Sent Events) & seluruh API The Founder
app.use('/api/chat/founder', founderRoutes); // [ISOLATED MODULE - THE FOUNDER]
app.use('/api/tenants/founder', founderRoutes);
app.use('/api/founder', founderRoutes);

// Webhook bot sinyal Telegram (TheFounderAI): POST /webhook/telegram/signal
app.use('/webhook', webhookRoutes);

// Cron jobs → di-trigger oleh Cloud Scheduler
app.use('/cron', cronRoutes);

// Observability & API Monitoring (Success/Fail Rate, Latency, Errors)
app.use('/api/monitoring', monitoringRoutes);
app.use('/monitoring', monitoringRoutes);

// Analisa XAUUSD Tri-Pillar (News Fundamental, Technical M15/H1/H4, Korelasi DXY)
app.use('/api/gold', goldAnalysisRoutes);

// ============================================================
// 4. GLOBAL ERROR HANDLER
// ============================================================

app.use((err, req, res, next) => {
  const statusCode = err.status || err.statusCode || 500;
  logger.error(`💥 Unhandled error [${statusCode}]:`, err.message);
  res.status(statusCode).json({
    error: statusCode === 413 ? 'Payload Too Large' : (statusCode >= 500 ? 'Internal Server Error' : 'Bad Request'),
    message: process.env.NODE_ENV === 'production' && statusCode >= 500 ? 'Something went wrong' : err.message,
  });
});


// ============================================================
// 5. START SERVER
// ============================================================

const PORT = process.env.PORT || 8080;

const server = app.listen(PORT, () => {
  logger.info(`
  =============================================================
  |   The Founder is running!                                 |
  |   Port: ${String(PORT).padEnd(27)}                       |
  |   Site:   http://localhost:${String(PORT).padEnd(14)}/                |
  |   Health: http://localhost:${String(PORT).padEnd(14)}/healthz         |
  |   Chat:   http://localhost:${String(PORT).padEnd(14)}/chat            |
  |   Monitoring: http://localhost:${String(PORT).padEnd(10)}/api/monitoring/apis |
  |   Telegram: POST /webhook/telegram/signal                 |
  |   Cron: POST /cron/tick                                   |
  =============================================================
  `);

  logger.info({
    ENABLE_PHASE4_SHADOW_MODE: String(process.env.ENABLE_PHASE4_SHADOW_MODE || 'false').trim().toLowerCase() === 'true',
    ENABLE_PHASE5_LIVE_CANARY: String(process.env.ENABLE_PHASE5_LIVE_CANARY || 'false').trim().toLowerCase() === 'true',
    PHASE4_REGISTRY_MODE: process.env.PHASE4_REGISTRY_MODE || (admin.apps?.length ? 'firestore' : 'file')
  }, '🛡️ [Governance] Phase 4 Shadow & Phase 5 Live Canary runtime flags loaded');

  const enableBackgroundLoops = String(process.env.ENABLE_BACKGROUND_LOOPS || 'false').toLowerCase() === 'true';

  if (enableBackgroundLoops) {
    // Legacy Mode (in-process polling & setInterval timers — butuh min-instances=1)
    import('./services/riskSentinelService.js')
      .then(({ default: riskSentinelService }) => riskSentinelService.startSentinel())
      .catch((err) => logger.warn({ err }, 'Gagal memulai riskSentinelService pada boot:'));

    import('./services/telegramBotDispatcher.js')
      .then(({ default: telegramBotDispatcher }) => telegramBotDispatcher.start())
      .catch((err) => logger.warn({ err }, 'Gagal memulai telegramBotDispatcher pada boot:'));

    import('./services/goldReportScheduler.js')
      .then(({ default: goldReportScheduler }) => goldReportScheduler.startGoldReportScheduler())
      .catch((err) => logger.warn({ err }, 'Gagal memulai goldReportScheduler pada boot:'));

    import('./services/signalRecapService.js')
      .then(({ default: signalRecapService }) => signalRecapService.startRecapScheduler())
      .catch((err) => logger.warn({ err }, 'Gagal memulai signalRecapService pada boot:'));
  } else {
    // Serverless Scale-to-Zero Mode (min-instances=0 & cpu-throttling):
    // - Bot sinyal Telegram berjalan via Webhook (/webhook/telegram/signal)
    // - Evaluasi Sinyal 15m, Recap, & Risk Sentinel dipicu via Cloud Scheduler (POST /cron/tick)
    logger.info('⚡ [Serverless Mode] Background polling/timers dinonaktifkan (Hemat Biaya Cloud Run: min-instances=0 & cpu-throttling).');
    logger.info('🔗 [Serverless Mode] Endpoint aktif: POST /webhook/telegram/signal & POST /cron/tick');

    // AUTO_REGISTER_TELEGRAM_WEBHOOK=false (huruf besar/kecil bebas) mematikan
    // pendaftaran webhook saat boot; self-heal di /cron/tick membaca saklar yang sama.
    const autoRegisterDisabled = String(process.env.AUTO_REGISTER_TELEGRAM_WEBHOOK || '').trim().toLowerCase() === 'false';
    if (!autoRegisterDisabled && (process.env.K_SERVICE || String(PORT) === '8080')) {
      import('./services/telegramService.js')
        .then(({ registerAllTelegramWebhooks }) => registerAllTelegramWebhooks())
        .catch((err) => logger.warn({ err: err.message }, 'Gagal auto-register Telegram Webhook pada boot:'));
    }
  }
});

// ============================================================
// 6. PROCESS GUARD & GRACEFUL SHUTDOWN
// ============================================================

// Tangkap Unhandled Promise Rejections (Mencegah aplikasi mati mendadak)
process.on('unhandledRejection', (reason, promise) => {
  logger.error('💥 [CRITICAL] Unhandled Rejection at:', promise, 'reason:', reason);
});

// Tangkap Uncaught Exceptions (Harus dimatikan karena state aplikasi sudah tidak konsisten)
process.on('uncaughtException', (err) => {
  console.error('💥 [CRITICAL] Uncaught Exception thrown:', err);
  logger.error(err, '💥 [CRITICAL] Uncaught Exception thrown');
  gracefulShutdown('uncaughtException');
});

// Graceful Shutdown (Dicuplik oleh Cloud Run saat container di-scale down)
function gracefulShutdown(signal) {
  logger.info(`\n🛑 Menerima sinyal ${signal}. Menutup server dengan aman...`);

  // server.close() menghentikan penerimaan koneksi HTTP baru
  server.close(() => {
    logger.info('💤 HTTP server ditutup. Tidak menerima request baru.');
    logger.info('👋 Proses dimatikan.');
    process.exit(0);
  });

  // Force shutdown jika proses gantung lebih dari 10 detik (misal ada koneksi panjang)
  setTimeout(() => {
    logger.error('🚨 Graceful shutdown timeout (10s). Mematikan paksa...');
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM')); // Dikirim oleh Cloud Run
process.on('SIGINT', () => gracefulShutdown('SIGINT'));   // Dikirim oleh CTRL+C di lokal

export default app;
export { server };
