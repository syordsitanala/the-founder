/**
 * ============================================================
 * notificationService.js — Unified Omnichannel Notification Facade
 * ============================================================
 * Pusat orkestrasi pengiriman notifikasi The Founder. Satu-satunya kanal
 * adalah Telegram (via telegramService.js, bot sinyal TheFounderAI).
 *
 * Kanal WhatsApp (Fonnte / Meta) dihapus saat The Founder dipisah dari
 * TerunaConnect: permintaan channel whatsapp | fonnte | meta dijawab gagal
 * dengan keterangan, sedangkan all dan auto berarti Telegram. Semua alert
 * produksi (Risk Sentinel, rapor harian) memang selalu memakai Telegram.
 *
 * Menyediakan standardisasi template alert kuantitatif/finansial:
 * - Laporan Harian (Daily PnL Card)
 * - Sirene Margin Call & Drawdown Prop Firm
 * - Notifikasi Eksekusi Trade (Open / Close)
 * ============================================================
 */

import { getSecrets } from '../config/appConfig.js';
import * as telegramService from './telegramService.js';
import { getActiveMt5Account } from '../config/mt5Account.js';
import logger from '../utils/logger.js';

/**
 * Mendapatkan status dan channel notifikasi aktif.
 */
export async function getGlobalNotificationStatus() {
  const secrets = getSecrets();
  const defaultChannel = secrets.defaultNotificationChannel || 'telegram';
  const botUsername = String(process.env.TELEGRAM_SIGNAL_BOT_USERNAME || '').trim().replace(/^@/, '') || null;

  let telegramStatus = {
    configured: Boolean(secrets.telegramBotToken),
    botInfo: null
  };

  if (secrets.telegramBotToken) {
    const info = await telegramService.getBotInfo();
    telegramStatus.configured = info.success;
    telegramStatus.botInfo = info.bot || null;
  }

  return {
    defaultChannel,
    telegram: {
      active: defaultChannel === 'telegram' || defaultChannel === 'all',
      hasToken: Boolean(secrets.telegramBotToken),
      hasChatId: Boolean(secrets.telegramChatId),
      botUsername,
      botInfo: telegramStatus.botInfo
    }
  };
}

/**
 * Mengirim notifikasi lewat Telegram.
 *
 * @param {Object} params
 * @param {'telegram'|'all'|'auto'|'whatsapp'|'fonnte'|'meta'} [params.channel='auto'] - kanal WhatsApp tidak lagi tersedia
 * @param {string|number} [params.target]  - Chat ID Telegram tujuan
 * @param {string} params.text             - Isi teks standar / plain text
 * @param {string} [params.htmlText]       - Isi teks format HTML khusus Telegram
 * @param {string} [params.url='']         - URL gambar atau dokumen opsional
 * @param {Object} [params.options={}]     - Opsi tambahan
 * @returns {Promise<{success: boolean, results: Object, summary: string}>}
 */
export async function sendNotification({
  channel = 'auto',
  target,
  text,
  htmlText,
  url = '',
  options = {}
}) {
  const secrets = getSecrets();
  const targetChannel = channel === 'auto' ? (secrets.defaultNotificationChannel || 'telegram') : channel;

  const results = {};
  let anySuccess = false;

  // ─── 1. Jalur Telegram ───
  if (targetChannel === 'telegram' || targetChannel === 'all') {
    const telegramTarget = target || secrets.telegramChatId;
    const telegramContent = htmlText || text;
    const effectiveToken = options.telegramToken || secrets.telegramSignalBotToken || secrets.telegramBotToken;

    if (!effectiveToken) {
      results.telegram = { success: false, detail: 'Bot token Telegram belum dikonfigurasi.' };
    } else if (!telegramTarget) {
      results.telegram = { success: false, detail: 'Telegram Chat ID penerima belum ditentukan.' };
    } else {
      const res = await telegramService.sendTelegramMessage(telegramTarget, telegramContent, {
        parseMode: 'HTML',
        tokenOverride: effectiveToken
      });
      results.telegram = res;
      if (res.success) anySuccess = true;
    }
  }

  // ─── 2. WhatsApp tidak lagi tersedia di The Founder ───
  if (targetChannel === 'whatsapp' || targetChannel === 'fonnte' || targetChannel === 'meta') {
    results.whatsapp = {
      success: false,
      detail: 'Kanal WhatsApp tidak tersedia di The Founder. Notifikasi dikirim lewat Telegram.'
    };
  }

  return {
    success: anySuccess,
    channelUsed: targetChannel,
    results,
    summary: anySuccess
      ? `Notifikasi berhasil dikirim via ${targetChannel.toUpperCase()}`
      : `Gagal mengirim notifikasi via ${targetChannel.toUpperCase()}`
  };
}

// ─────────────────────────────────────────────────────────────
// TEMPLATE FINANSIAL & QUANT RISK SENTINEL
// ─────────────────────────────────────────────────────────────

/**
 * Angka untuk pesan Telegram. Nilai yang tidak diketahui ditulis "—".
 *
 * Sebelumnya tiap kolom memakai `Number(x || 0)`, jadi akun yang datanya
 * belum ada tersiar sebagai akun bersaldo $0.00 — dan `winRate || 97.58`
 * menyiarkan win rate 97,58% yang tidak pernah diukur dari mana pun.
 */
const UNKNOWN_FIGURE = '—';

function fmtMoney(value, { sign = false } = {}) {
  if (value === null || value === undefined || value === '' || Number.isNaN(Number(value))) {
    return UNKNOWN_FIGURE;
  }
  const n = Number(value);
  const body = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? '-' : (sign ? '+' : '')}$${body}`;
}

function fmtPercent(value, digits = 2) {
  if (value === null || value === undefined || value === '' || Number.isNaN(Number(value))) {
    return UNKNOWN_FIGURE;
  }
  return `${Number(value).toFixed(digits)}%`;
}

/**
 * Format Template Laporan Harian (Daily PnL Card)
 */
export function formatDailyPnlReport(account) {
  const now = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
  const hasPnl = account.netProfit !== null && account.netProfit !== undefined && !Number.isNaN(Number(account.netProfit));
  const isProfit = hasPnl && Number(account.netProfit) >= 0;
  const pnlIcon = hasPnl ? (isProfit ? '🟢' : '🔴') : '⚪';

  const bridgeDown = account.isLiveBridge === false || account.status === 'BRIDGE_UNREACHABLE';
  const noteHtml = bridgeDown
    ? `\n<b>⚠️ Catatan:</b> <i>terminal MT5 tidak terjangkau saat laporan dibuat${account.liveDataError ? ` (${account.liveDataError})` : ''}, jadi angka di atas tidak tersedia — bukan nol.</i>`
    : '';
  const notePlain = bridgeDown
    ? `\n⚠️ Catatan: terminal MT5 tidak terjangkau saat laporan dibuat, jadi angka di atas tidak tersedia — bukan nol.`
    : '';

  const html = `
<b>📊 RAPOR HARIAN TRADING • THE FOUNDER</b>
━━━━━━━━━━━━━━━━━━━━
<b>Akun Login:</b> <code>#${account.login || getActiveMt5Account().login}</code>
<b>Server Broker:</b> ${account.server || getActiveMt5Account().server} (${account.broker || getActiveMt5Account().broker})
<b>Waktu:</b> ${now} WIB
━━━━━━━━━━━━━━━━━━━━
<b>Balance:</b> ${fmtMoney(account.balance)}
<b>Equity:</b> ${fmtMoney(account.equity)}
<b>Net PnL:</b> ${pnlIcon} <b>${fmtMoney(account.netProfit, { sign: true })}</b>
<b>Win Rate:</b> 🎯 <b>${fmtPercent(account.winRate)}</b>
<b>Margin Level:</b> ⚡ ${fmtPercent(account.marginLevelPercent, 1)}
━━━━━━━━━━━━━━━━━━━━${noteHtml}
<i>Sistem Sentinel Risk aktif 24/7 mengawal akun Anda.</i>
`.trim();

  const plain = `
*📊 RAPOR HARIAN TRADING • THE FOUNDER*
━━━━━━━━━━━━━━━━━━━━
Akun Login: #${account.login || getActiveMt5Account().login}
Server Broker: ${account.server || getActiveMt5Account().server}
Waktu: ${now} WIB
━━━━━━━━━━━━━━━━━━━━
Balance: ${fmtMoney(account.balance)}
Equity: ${fmtMoney(account.equity)}
Net PnL: ${fmtMoney(account.netProfit, { sign: true })}
Win Rate: ${fmtPercent(account.winRate)}
Margin Level: ${fmtPercent(account.marginLevelPercent, 1)}
━━━━━━━━━━━━━━━━━━━━${notePlain}
Sistem Sentinel Risk aktif 24/7 mengawal akun Anda.
`.trim();

  return { html, plain };
}

/**
 * Format Template Sirene Peringatan Margin / Drawdown
 */
export function formatRiskAlert({ account, alertType = 'MARGIN_WARNING', currentValue, thresholdValue }) {
  const isMargin = alertType === 'MARGIN_WARNING';
  const title = isMargin ? '🚨 SIRENE DARURAT: MARGIN LEVEL KRITIS!' : '⚠️ SIRENE DARURAT: DRAWDOWN LIMIT TERSENTUH!';
  
  const html = `
<b>${title}</b>
━━━━━━━━━━━━━━━━━━━━
<b>Akun:</b> <code>#${account.login || getActiveMt5Account().login}</code> (${account.server || getActiveMt5Account().server})
<b>Status Nilai:</b> <b>${currentValue}</b> (Batas Aman: ${thresholdValue})
<b>Equity Saat Ini:</b> ${fmtMoney(account.equity)}
<b>Sisa Free Margin:</b> ${fmtMoney(account.freeMargin)}
━━━━━━━━━━━━━━━━━━━━
<b>Tindakan Sentinel:</b>
${isMargin ? '• Memblokir eksekusi order baru dari robot EA.' : '• Mengaktifkan trailing profit lock & mode hard-cut.'}
<i>Harap pantau terminal atau kurangi exposure lot Anda segera!</i>
`.trim();

  const plain = `
*${title}*
━━━━━━━━━━━━━━━━━━━━
Akun: #${account.login || getActiveMt5Account().login} (${account.server || getActiveMt5Account().server})
Status Nilai: ${currentValue} (Batas Aman: ${thresholdValue})
Equity Saat Ini: ${fmtMoney(account.equity)}
Sisa Free Margin: ${fmtMoney(account.freeMargin)}
━━━━━━━━━━━━━━━━━━━━
Tindakan Sentinel:
${isMargin ? '- Memblokir eksekusi order baru dari robot EA.' : '- Mengaktifkan trailing profit lock & mode hard-cut.'}
Harap pantau terminal atau kurangi exposure lot Anda segera!
`.trim();

  return { html, plain };
}

export default {
  getGlobalNotificationStatus,
  sendNotification,
  formatDailyPnlReport,
  formatRiskAlert
};
