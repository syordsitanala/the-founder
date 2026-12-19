/**
 * ============================================================
 * webhookRoutes.js — Webhook Route Definitions
 * ============================================================
 * Hanya bot sinyal Telegram (TheFounderAI). Webhook WhatsApp
 * (Fonnte / Meta) dan bot utama Timmy AI tinggal di TerunaConnect:
 * POST /webhook/telegram/main dan /webhook/:token menjawab 404.
 * ============================================================
 */

import { Router } from 'express';
import { getSecrets } from '../config/appConfig.js';
import logger from '../utils/logger.js';
import { verifyInternalAuth } from '../middlewares/authMiddleware.js';


const router = Router();

// ============================================================
// TELEGRAM WEBHOOK ENDPOINTS (Scale-to-Zero / CPU-Throttled Safe)
// ============================================================
const processedTelegramUpdates = new Set();

/**
 * GET /webhook/telegram/status
 * Memeriksa status registrasi webhook bot sinyal.
 */
router.get('/telegram/status', verifyInternalAuth, async (req, res) => {
  try {
    const { getTelegramWebhookInfo } = await import('../services/telegramService.js');
    const secrets = getSecrets();
    const signalWebhook = secrets.telegramSignalBotToken
      ? await getTelegramWebhookInfo(secrets.telegramSignalBotToken)
      : null;
    return res.json({
      success: true,
      mode: 'webhook',
      signalBot: signalWebhook
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /webhook/telegram/register
 * Mendaftarkan ulang URL webhook Telegram ke PUBLIC_URL.
 * Butuh token internal, dan alamat tujuan selalu PUBLIC_URL: alamat dari
 * pemanggil tidak dipakai, supaya bot tidak bisa diarahkan ke server lain.
 */
router.post('/telegram/register', verifyInternalAuth, async (req, res) => {
  try {
    const { registerAllTelegramWebhooks } = await import('../services/telegramService.js');
    const result = await registerAllTelegramWebhooks('');
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /webhook/telegram/signal
 * Menerima update langsung dari server Telegram untuk bot sinyal.
 * PENTING: Wajib `await` hingga selesai sebelum `res.status(200)` agar Cloud Run
 * dengan `--cpu-throttling` tidak membekukan CPU di tengah pemrosesan AI.
 */
router.post('/telegram/signal', async (req, res) => {
  try {
    const expectedSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
    if (expectedSecret) {
      const headerSecret = req.headers['x-telegram-bot-api-secret-token'];
      if (headerSecret !== expectedSecret) {
        return res.status(401).json({ ok: false, error: 'Invalid secret token' });
      }
    }

    const update = req.body;
    if (!update || typeof update !== 'object' || update.update_id === undefined) {
      return res.status(200).json({ ok: true, skipped: 'EMPTY_UPDATE' });
    }

    const dedupKey = `signal:${update.update_id}`;
    if (processedTelegramUpdates.has(dedupKey)) {
      return res.status(200).json({ ok: true, deduplicated: true });
    }
    processedTelegramUpdates.add(dedupKey);
    if (processedTelegramUpdates.size > 500) {
      const oldest = processedTelegramUpdates.values().next().value;
      processedTelegramUpdates.delete(oldest);
    }

    const { default: telegramBotDispatcher } = await import('../services/telegramBotDispatcher.js');
    await telegramBotDispatcher.dispatchUpdate(update);

    return res.status(200).json({ ok: true });
  } catch (err) {
    logger.error({ err: err.message }, '[TelegramWebhook] Error handling update:');
    // Tetap balas 200 OK agar Telegram tidak melakukan retry loop tanpa henti
    return res.status(200).json({ ok: false, error: err.message });
  }
});

export default router;
