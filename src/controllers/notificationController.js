/**
 * ============================================================
 * notificationController.js — Unified Notification Controller
 * ============================================================
 * Mengelola status, pendeteksian otomatis Chat ID, dan pengujian
 * notifikasi Telegram (bot sinyal TheFounderAI) untuk The Founder.
 * ============================================================
 */

import { getSecrets } from '../config/appConfig.js';
import * as notificationService from '../services/notificationService.js';
import * as telegramService from '../services/telegramService.js';
import { getAccountByLogin, listAccounts } from '../services/mt5Service.js';
import { getActiveMt5Account, getDefaultMt5Login } from '../config/mt5Account.js';
import logger from '../utils/logger.js';

/**
 * GET /api/tenants/founder/notifications/status
 * Mengambil status konektivitas channel Telegram.
 */
export async function handleGetNotificationStatus(req, res) {
  try {
    const status = await notificationService.getGlobalNotificationStatus();
    res.json({
      success: true,
      data: status
    });
  } catch (err) {
    logger.error({ err }, '[NotificationController] Gagal mengambil status notifikasi:');
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * GET /api/tenants/founder/notifications/auto-detect-telegram
 * Memeriksa getUpdates Telegram untuk mendeteksi Chat ID pengguna secara otomatis
 * ketika pengguna telah menekan /start atau mengirim pesan ke bot sinyal (TheFounderAI).
 */
export async function handleAutoDetectTelegram(req, res) {
  try {
    const botUsername = String(process.env.TELEGRAM_SIGNAL_BOT_USERNAME || '').trim().replace(/^@/, '');
    const botHandle = botUsername ? `@${botUsername}` : 'TheFounderAI';
    const result = await telegramService.getLatestUpdates();
    if (!result.success) {
      return res.status(400).json({
        success: false,
        error: result.error || 'Gagal membaca update dari Telegram Bot'
      });
    }

    if (!result.latestChatId) {
      return res.json({
        success: false,
        found: false,
        message: `Belum ada pesan masuk. Buka ${botHandle} di Telegram dan klik /start atau ketik pesan apa saja terlebih dahulu!`
      });
    }

    res.json({
      success: true,
      found: true,
      chatId: result.latestChatId,
      sender: result.latestSender,
      totalUpdates: result.updates?.length || 0
    });
  } catch (err) {
    logger.error({ err }, '[NotificationController] Error auto-detect Telegram:');
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * POST /api/tenants/founder/notifications/test
 * Mengirim pesan simulasi atau laporan riil ke Telegram.
 * Body: { channel: 'telegram'|'all', target, alertType: 'DAILY_REPORT'|'MARGIN_WARNING'|'CUSTOM', customText }
 */
export async function handleTestNotification(req, res) {
  try {
    const {
      channel = 'telegram',
      target,
      alertType = 'DAILY_REPORT',
      customText = '',
      login = getDefaultMt5Login()
    } = req.body;

    // Ambil akun real/investor dari MT5 service
    let account = await getAccountByLogin(login);
    if (!account) {
      const activeAccount = getActiveMt5Account();
      const all = await listAccounts();
      // Tanpa akun tersimpan, yang dikirim hanyalah identitas dari
      // environment. Nilai bawaan lama (balance 57287.93, netProfit 23885.63,
      // winRate 97.58, margin level 657841.91) membuat uji notifikasi
      // mengirim potret akun karangan ke Telegram.
      account = all.length > 0 ? all[0] : {
        login: activeAccount.login,
        server: activeAccount.server,
        broker: activeAccount.broker,
        balance: null,
        equity: null,
        netProfit: null,
        winRate: null,
        marginLevelPercent: null,
        freeMargin: null
      };
    }

    let payloadText = '';
    let payloadHtml = '';

    if (alertType === 'DAILY_REPORT') {
      const rep = notificationService.formatDailyPnlReport(account);
      payloadHtml = rep.html;
      payloadText = rep.plain;
    } else if (alertType === 'MARGIN_WARNING') {
      const alert = notificationService.formatRiskAlert({
        account,
        alertType: 'MARGIN_WARNING',
        currentValue: '185.4%',
        thresholdValue: '300.0%'
      });
      payloadHtml = alert.html;
      payloadText = alert.plain;
    } else if (alertType === 'PROP_FIRM_ALERT') {
      const alert = notificationService.formatRiskAlert({
        account,
        alertType: 'PROP_FIRM_ALERT',
        currentValue: '-3.8% ($1,900)',
        thresholdValue: '-4.0% ($2,000)'
      });
      payloadHtml = alert.html;
      payloadText = alert.plain;
    } else {
      payloadText = customText || '⚡ [Test Notifikasi] Sistem The Founder Sentinel terhubung aktif!';
      payloadHtml = `<b>⚡ [Test Notifikasi The Founder]</b>\n${payloadText}\n<i>Waktu: ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB</i>`;
    }

    const sendRes = await notificationService.sendNotification({
      channel,
      target,
      text: payloadText,
      htmlText: payloadHtml
    });

    res.json({
      success: sendRes.success,
      channelUsed: sendRes.channelUsed,
      summary: sendRes.summary,
      results: sendRes.results
    });
  } catch (err) {
    logger.error({ err }, '[NotificationController] Gagal mengirim test notifikasi:');
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * GET /api/tenants/founder/sentinel/status
 */
export async function handleGetSentinelStatus(req, res) {
  try {
    const { default: riskSentinelService } = await import('../services/riskSentinelService.js');
    const status = riskSentinelService.getSentinelStatus();
    res.json({ success: true, data: status });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * POST /api/tenants/founder/sentinel/toggle
 * Body: { enabled: boolean }
 */
export async function handleToggleSentinel(req, res) {
  try {
    const { default: riskSentinelService } = await import('../services/riskSentinelService.js');
    const { enabled } = req.body;
    const newStatus = riskSentinelService.updateSentinelConfig({ enabled: Boolean(enabled) });
    res.json({
      success: true,
      data: newStatus,
      message: enabled ? 'Pengawas Sentinel AKTIF 24/7' : 'Pengawas Sentinel DINONAKTIFKAN'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * POST /api/tenants/founder/sentinel/trigger-daily-report
 */
export async function handleTriggerDailyReport(req, res) {
  try {
    const { default: riskSentinelService } = await import('../services/riskSentinelService.js');
    const { login = getDefaultMt5Login() } = req.body;
    const result = await riskSentinelService.triggerDailyReport(login);
    res.json({
      success: result.success,
      message: 'Rapor Harian Jam 23:59 berhasil ditembakkan ke Telegram!',
      data: result
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

export default {
  handleGetNotificationStatus,
  handleAutoDetectTelegram,
  handleTestNotification,
  handleGetSentinelStatus,
  handleToggleSentinel,
  handleTriggerDailyReport
};

