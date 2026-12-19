/**
 * ============================================================
 * cronRoutes.js — Cron Job Route Definitions
 * ============================================================
 * Route-route ini DIRANCANG untuk dipanggil Google Cloud Scheduler.
 *
 * KEADAAN SEBENARNYA (diperiksa 16 Okt 2026): Cloud Scheduler API belum
 * pernah diaktifkan di proyek `terunaconnectbot-503815` —
 * `gcloud scheduler jobs list` menolak dengan PERMISSION_DENIED. Artinya
 * tidak ada satu pun job yang memanggil rute di berkas ini.
 *
 * Yang benar-benar menjalankan rapor 23:59 dan briefing 07:00 adalah loop
 * in-process di `riskSentinelService`. Rute di bawah dipertahankan sebagai
 * pemicu manual dan jalur cadangan — bukan dihapus, supaya operator tetap
 * bisa memaksa kirim tanpa menunggu jamnya.
 *
 * Karena itu keduanya memanggil `runDailyReportOnce` / `runMorningBriefingOnce`,
 * bukan fungsi kirim langsung: penanda harian di Firestore dibagi dengan loop
 * internal, jadi mengaktifkan Cloud Scheduler nanti tidak akan membuat
 * investor menerima rapor dua kali.
 *
 * KEAMANAN (Opsional):
 * Cloud Scheduler bisa mengirim OIDC token di header Authorization.
 * Untuk keamanan tambahan, aktifkan middleware verifyCronAuth().
 * ============================================================
 */

import { Router } from 'express';
import { verifyInternalAuth } from '../middlewares/authMiddleware.js';

const router = Router();


/**
 * POST & GET /cron/tick
 * Endpoint Cron Terpadu (1 Job untuk Semua) — dirancang untuk Google Cloud Scheduler
 * setiap 15 menit (tiap :00, :15, :30, :45) agar Cloud Run bisa berjalan dengan
 * `--min-instances 0` dan `--cpu-throttling` (Rp 0 / masuk 100% Free Tier GCP).
 *
 * Dalam satu siklus HTTP request, endpoint ini menjalankan:
 *   1. Evaluasi Sinyal XAUUSD 15-Menitan (goldReportScheduler.runSchedulerTick)
 *   2. Evaluasi Recap Harian/Mingguan Admin (signalRecapService.runRecapTick)
 *   3. Audit Risiko MT5, Rapor Harian 23:45+, & Morning Briefing 07:00 (riskSentinelService.runSentinelTickOnce)
 *   4. Tick akun kedua (secondaryAccountService.runSecondaryAccountTick)
 *   5. Rekap pasca-rilis makro FOMC/CPI (macroEventRecapService.runMacroRecapTick)
 *   6. Self-heal webhook Telegram bot sinyal (telegramService.ensureTelegramWebhooks):
 *      revoke token menghapus webhook dan auto-register saat boot bisa timeout.
 *      Mati bila AUTO_REGISTER_TELEGRAM_WEBHOOK=false, dan hanya jalan di Cloud Run.
 */
async function handleUnifiedCronTick(req, res) {
  const startMs = Date.now();
  const forceGold = req.query?.force === 'true' || req.body?.force === true;

  try {
    const [
      { default: goldReportScheduler },
      { default: signalRecapService },
      { default: riskSentinelService },
      { default: secondaryAccountService },
      { default: macroEventRecapService },
      { ensureTelegramWebhooks }
    ] = await Promise.all([
      import('../services/goldReportScheduler.js'),
      import('../services/signalRecapService.js'),
      import('../services/riskSentinelService.js'),
      import('../services/secondaryAccountService.js'),
      import('../services/macroEventRecapService.js'),
      import('../services/telegramService.js')
    ]);

    const [goldSignal, recap, sentinel, secondaryAccount, macroEventRecap, telegramWebhooks] = await Promise.all([
      goldReportScheduler.runSchedulerTick({ force: forceGold, ignoreMinuteWindow: true }),
      signalRecapService.runRecapTick({ ignoreMinuteWindow: true }),
      riskSentinelService.runSentinelTickOnce(),
      // Akun kedua: HWM/kill-switch sendiri, notifikasi order ke grupnya, rekonsiliasi pending manual.
      secondaryAccountService.runSecondaryAccountTick().catch((err) => ({ success: false, error: err.message })),
      // Rekap pasca-rilis makro (FOMC/CPI) 30 menit setelah klaster rilis, sekali per klaster.
      macroEventRecapService.runMacroRecapTick().catch((err) => ({ success: false, error: err.message })),
      // Webhook hilang/salah secret → daftar ulang di dalam request (CPU tersedia).
      ensureTelegramWebhooks().catch((err) => ({ success: false, error: err.message }))
    ]);

    // Strictly AFTER live execution finishes: allow in-flight Shadow Mode Firestore
    // write to flush cleanly before Cloud Run throttles CPU on response close.
    const shadowFlush = typeof goldReportScheduler.flushPendingPhase4Shadow === 'function'
      ? await goldReportScheduler.flushPendingPhase4Shadow({ timeoutMs: 12000 })
      : null;

    return res.status(200).json({
      success: true,
      mode: 'serverless-cron-tick',
      durationMs: Date.now() - startMs,
      timestamp: new Date().toISOString(),
      goldSignal,
      recap,
      sentinel,
      secondaryAccount,
      macroEventRecap,
      telegramWebhooks,
      shadowFlush
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      durationMs: Date.now() - startMs,
      error: err.message
    });
  }
}

router.post('/tick', verifyInternalAuth, handleUnifiedCronTick);
router.get('/tick', verifyInternalAuth, handleUnifiedCronTick);

/**
 * POST /cron/founder-daily-report
 * Trigger Rapor Harian Trading Akun The Founder.
 * Di-trigger oleh Cloud Scheduler setiap malam pukul 23:59 WIB.
 */
router.post('/founder-daily-report', verifyInternalAuth, async (req, res) => {
  try {
    const { default: riskSentinelService } = await import('../services/riskSentinelService.js');
    const result = await riskSentinelService.runDailyReportOnce();
    res.json({
      success: true,
      message: result.ran
        ? 'Rapor Harian The Founder berhasil dikirim'
        : 'Rapor hari ini sudah pernah dikirim — tidak diulang',
      result
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /cron/founder-morning-briefing
 * Trigger Morning Voice Note Podcast Akun The Founder.
 * Di-trigger oleh Cloud Scheduler setiap pagi pukul 07:00 WIB.
 */
router.post('/founder-morning-briefing', verifyInternalAuth, async (req, res) => {
  try {
    const { default: riskSentinelService } = await import('../services/riskSentinelService.js');
    const result = await riskSentinelService.runMorningBriefingOnce();
    res.json({
      success: true,
      message: result.ran
        ? 'Morning Briefing The Founder berhasil dikirim'
        : 'Briefing hari ini sudah pernah dikirim — tidak diulang',
      result
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST & GET /cron/shadow-daily-digest
 * Scale-to-Zero Friendly Daily Shadow Health, Mirror Parity, & Phase 5
 * Graduation Digest + High-Priority Alerts (Quarantine / 5/5 Ticket Issued).
 * Triggered by Cloud Scheduler Mon–Fri 22:00 WIB (15:00 UTC).
 */
async function handleShadowDailyDigest(req, res) {
  const startMs = Date.now();
  const dryRun = req.query?.dryRun === 'true' || req.body?.dryRun === true;
  try {
    const { runDailyShadowDigestAndAlerts } = await import('../services/shadowDailyDigestService.js');
    const result = await runDailyShadowDigestAndAlerts({
      dryRun
    });
    return res.status(200).json({
      ...result,
      durationMs: Date.now() - startMs
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      durationMs: Date.now() - startMs,
      error: err.message
    });
  }
}

router.post('/shadow-daily-digest', verifyInternalAuth, handleShadowDailyDigest);
router.get('/shadow-daily-digest', verifyInternalAuth, handleShadowDailyDigest);

export default router;
