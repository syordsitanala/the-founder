/**
 * ============================================================
 * riskSentinelService.js — Autonomous Quant Risk Watchdog & Daily Cron
 * ============================================================
 * Pengawas risiko otonom yang berjalan 24/7 di latar belakang.
 * Fitur:
 * 1. Adaptive Polling (20s jika ada trade aktif, 45s jika tenang).
 * 2. Sirene Real-time: Margin Level Kritis (< 200%) & Prop Firm Drawdown (> 3.5%).
 * 3. Anti-Spam Cooldown (15 menit antar alert serupa).
 * 4. Rapor Harian Otomatis setiap pukul 23:59 WIB.
 * ============================================================
 */

import admin from 'firebase-admin';
import { getSecrets } from '../config/appConfig.js';
import { getDefaultMt5Login, isPrimaryAccount } from '../config/mt5Account.js';
import { getAccountByLogin, listAccounts } from './mt5Service.js';
import * as notificationService from './notificationService.js';
import mt5OrderMonitorService from './mt5OrderMonitorService.js';
import mt5AutoExecutionService from './mt5AutoExecutionService.js';
import {
  HARD_RISK_CONSTITUTION,
  evaluateDailyLossStatus,
  syncHighWaterMarkAndCheckKillSwitch
} from '../core/riskKernel.js';
import logger from '../utils/logger.js';

// State Pengawas Sentinel
let isSentinelRunning = false;
let sentinelTimer = null;
let lastCheckTimestamp = null;
let lastKnownOpenPositions = 0;

// Konfigurasi Threshold Terkunci ke HARD_RISK_CONSTITUTION (Tier B)
const sentinelConfig = {
  enabled: true,
  criticalMarginLevel: HARD_RISK_CONSTITUTION.CRITICAL_MARGIN_LEVEL_PCT,       // 250% batas bahaya margin
  emergencyMarginLevel: HARD_RISK_CONSTITUTION.EMERGENCY_MARGIN_KILLSWITCH_PCT,// 150% kill-switch margin
  warningMarginLevel: 350,                                                     // % batas waspada margin
  maxDailyDrawdownPercent: HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT,          // -3.50% batas rugi harian (Realized + Floating)
  drawdownAlertThreshold: 3.0,                                                 // -3.00% sirene peringatan awal sebelum -3.50%
  hwmKillSwitchPercent: HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT, // -10.00% HWM Total Drawdown Kill-Switch
  alertCooldownMinutes: 15,                                                    // jeda minimum antar alert bahaya
  dailyReportHour: 23,                                                         // jam pengiriman rapor
  dailyReportMinute: 59                                                        // menit pengiriman rapor
};

// Histori Waktu Alert per Akun untuk Anti-Spam
const alertCooldownHistory = new Map(); // key: `${login}_${alertType}`, value: timestamp

/**
 * Penanda tugas harian yang sudah dikerjakan.
 *
 * Memori saja tidak cukup, dan ini bukan kehati-hatian teoretis: penanda
 * lama hidup di `Map` yang ikut hilang tiap container diganti. Deploy atau
 * restart yang jatuh tepat pukul 23:59 membuat investor menerima rapor dua
 * kali; restart yang melewati jendela 23:59–00:00 membuat rapor hilang tanpa
 * jejak. Firestore membuat penandanya bertahan melewati pergantian container
 * — pola yang sama sudah dipakai goldReportScheduler untuk kunci slot.
 *
 * Memori tetap dipakai sebagai lapis pertama supaya loop 20 detik tidak
 * membaca Firestore ribuan kali sehari; Firestore hanya disentuh saat waktu
 * berada di dalam jendela tugas.
 */
const dailyTaskCache = new Set();
const SENTINEL_COLLECTION = 'founder_risk_sentinel';
const DAILY_MARKS_DOC = 'daily_marks';

function getDb() {
  try {
    if (admin.apps && admin.apps.length > 0) return admin.firestore();
  } catch (err) {
    logger.warn(`[RiskSentinel] Firestore tidak tersedia: ${err.message}`);
  }
  return null;
}

/**
 * Menjalankan `fn` paling banyak sekali untuk kunci harian tertentu.
 *
 * Kunci DIKLAIM sebelum `fn` jalan, bukan sesudah. Tick berikutnya datang 20
 * detik kemudian sementara pengiriman rapor bisa makan lebih lama dari itu —
 * tanpa klaim di muka, dua tick bisa mengirim rapor yang sama berbarengan.
 * Bila `fn` gagal, klaimnya dilepas supaya tick berikutnya mencoba lagi.
 *
 * @param {string} key - mis. `rapor_2026-10-16`
 * @param {Function} fn
 * @returns {Promise<boolean>} true bila `fn` benar-benar dijalankan
 */
export async function runOncePerDay(key, fn) {
  if (dailyTaskCache.has(key)) return false;

  const db = getDb();
  const ref = db ? db.collection(SENTINEL_COLLECTION).doc(DAILY_MARKS_DOC) : null;

  if (ref) {
    try {
      const doc = await ref.get();
      if (doc.exists && doc.data()?.[key]) {
        dailyTaskCache.add(key);
        return false;
      }
    } catch (err) {
      /**
       * Firestore tidak terbaca. Lanjut dengan penanda memori saja: lebih
       * baik berisiko kirim ganda setelah restart daripada diam-diam
       * melewatkan rapor hanya karena satu pembacaan gagal.
       */
      logger.warn(`[RiskSentinel] Penanda harian '${key}' tidak terbaca: ${err.message}`);
    }
  }

  dailyTaskCache.add(key);
  if (ref) {
    try {
      await ref.set({ [key]: new Date().toISOString() }, { merge: true });
    } catch (err) {
      logger.warn(`[RiskSentinel] Penanda harian '${key}' gagal disimpan: ${err.message}`);
    }
  }

  try {
    await fn();
    return true;
  } catch (err) {
    // Klaim dilepas supaya percobaan berikutnya tidak ikut terkunci.
    dailyTaskCache.delete(key);
    if (ref) {
      try {
        await ref.set({ [key]: admin.firestore.FieldValue.delete() }, { merge: true });
      } catch (delErr) {
        logger.warn(`[RiskSentinel] Penanda harian '${key}' gagal dilepas: ${delErr.message}`);
      }
    }
    throw err;
  }
}

/**
 * Mendapatkan tanggal hari ini dalam format YYYY-MM-DD waktu Jakarta.
 */
function getTodayDateWIB() {
  const parts = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());

  const year = parts.find((p) => p.type === 'year')?.value || '2026';
  const month = parts.find((p) => p.type === 'month')?.value || '01';
  const day = parts.find((p) => p.type === 'day')?.value || '01';
  return `${year}-${month}-${day}`;
}

/**
 * Mendapatkan jam dan menit saat ini waktu Jakarta.
 */
function getCurrentTimeWIB() {
  const formatter = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  });
  const parts = formatter.formatToParts(new Date());
  return {
    hour: parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10),
    minute: parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10)
  };
}

/**
 * Cek apakah alert tipe tertentu sedang dalam masa cooldown.
 */
function isInCooldown(login, alertType) {
  const key = `${login}_${alertType}`;
  const lastAlert = alertCooldownHistory.get(key);
  if (!lastAlert) return false;

  const diffMinutes = (Date.now() - lastAlert) / (1000 * 60);
  return diffMinutes < sentinelConfig.alertCooldownMinutes;
}

/**
 * Catat waktu pengiriman alert untuk cooldown.
 */
function recordAlertSent(login, alertType) {
  const key = `${login}_${alertType}`;
  alertCooldownHistory.set(key, Date.now());
}

/**
 * Memeriksa parameter risiko sebuah akun MT5.
 */
function safeGetSecrets() {
  try {
    return getSecrets() || {};
  } catch {
    return { telegramChatId: process.env.TELEGRAM_CHAT_ID || null };
  }
}

export async function auditAccountRisk(account, options = {}) {
  if (!account || account.status !== 'CONNECTED') return;

  const secrets = safeGetSecrets();
  const founderAdminIds = String(process.env.FOUNDER_ADMIN_CHAT_ID || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const targetChatId = founderAdminIds[0] || secrets.telegramChatId || null;
  const login = account.login;

  // 1. Sync Peak Equity High-Water-Mark & Check -10.00% HWM / 150% Margin Kill-Switch
  //    STRICT GUARD: Only the configured primary live execution account (`isPrimaryAccount`)
  //    may update the shared Master Risk Kill-Switch HWM (`founder_risk_killswitch/master`).
  //    Legacy/viewer accounts (e.g. read-only RoboForex accounts with different balances)
  //    MUST NEVER poison the primary account's High-Water-Mark and falsely trip HWM drawdown!
  const defaultLogin = getDefaultMt5Login();
  const shouldSyncMasterKillSwitch = !defaultLogin || isPrimaryAccount(login);
  const ksCheck = shouldSyncMasterKillSwitch
    ? await syncHighWaterMarkAndCheckKillSwitch(account, options.dbOverride)
    : { skipped: true, reason: 'NON_PRIMARY_ACCOUNT' };
  if (!shouldSyncMasterKillSwitch) {
    logger.debug({ login, defaultLogin }, '[RiskSentinel] Skipping Master Kill-Switch HWM sync for non-primary viewer account');
  }
  if (ksCheck?.trippedNow) {
    logger.error({ login, state: ksCheck.state }, '🛑 [RiskSentinel] Kill-Switch tripped! Triggering emergency protection...');
    const execCfg = mt5AutoExecutionService.getAutoExecutionConfig();
    if (execCfg.enabled && !execCfg.dryRun) {
      await mt5AutoExecutionService.emergencyFlattenAllOnMt5({
        reason: ksCheck.state.lockedReason,
        dryRun: false
      }).catch((err) => {
        logger.error({ err: err.message }, '[RiskSentinel] Emergency flatten failed after kill-switch trip');
      });
    }
    if (targetChatId) {
      const alert = notificationService.formatRiskAlert({
        account,
        alertType: 'PROP_FIRM_ALERT',
        currentValue: ksCheck.state.lockedReason,
        thresholdValue: `-${HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT}% HWM Kill-Switch`
      });
      await notificationService.sendNotification({
        channel: 'telegram',
        target: targetChatId,
        text: alert.plain,
        htmlText: alert.html
      }).catch(() => {});
    }
  }

  if (!targetChatId) return;

  // 2. Audit Margin Level Warning (<= 250%)
  const marginLevel = account.marginLevelPercent ?? account.marginLevel;
  if (marginLevel && marginLevel > 0 && marginLevel <= sentinelConfig.criticalMarginLevel) {
    if (!isInCooldown(login, 'MARGIN_WARNING')) {
      logger.warn(`🚨 [RiskSentinel] Akun #${login} Margin Level KRITIS: ${marginLevel.toFixed(1)}%!`);
      const alert = notificationService.formatRiskAlert({
        account,
        alertType: 'MARGIN_WARNING',
        currentValue: `${marginLevel.toFixed(1)}%`,
        thresholdValue: `${sentinelConfig.criticalMarginLevel}%`
      });

      await notificationService.sendNotification({
        channel: 'telegram',
        target: targetChatId,
        text: alert.plain,
        htmlText: alert.html
      });
      recordAlertSent(login, 'MARGIN_WARNING');
    }
  }

  // 3. Audit True Daily Loss (Realized + Floating across 05:00 WIB & UTC sessions)
  const equity = Number(account.equity);
  const balance = Number(account.balance);
  if (!Number.isFinite(equity) || !Number.isFinite(balance)) {
    logger.warn(
      `[RiskSentinel] Audit drawdown akun #${login} dilewati: equity/balance belum diketahui` +
      `${account.liveDataError ? ` (${account.liveDataError})` : ''}.`
    );
    return;
  }

  const closedDeals = Array.isArray(account.tradeHistory)
    ? account.tradeHistory
    : (Array.isArray(account.deals) ? account.deals : []);
  const dailyLoss = evaluateDailyLossStatus({
    equity,
    balance,
    closedDeals
  });
  const effectiveDailyLossAbs = Math.abs(Math.min(0, dailyLoss.worstLossPct));

  if (effectiveDailyLossAbs >= sentinelConfig.drawdownAlertThreshold) {
    if (!isInCooldown(login, 'PROP_FIRM_ALERT')) {
      logger.warn(`🚨 [RiskSentinel] Akun #${login} DAILY LOSS ALERT: -${effectiveDailyLossAbs.toFixed(2)}% (cap -${sentinelConfig.maxDailyDrawdownPercent}%)!`);
      const alert = notificationService.formatRiskAlert({
        account,
        alertType: 'PROP_FIRM_ALERT',
        currentValue: `-${effectiveDailyLossAbs.toFixed(2)}% (Float $${dailyLoss.floatingPnlUsd.toFixed(2)} + Closed $${dailyLoss.sessionClosedPnlUsd.toFixed(2)})`,
        thresholdValue: `-${sentinelConfig.maxDailyDrawdownPercent}%`
      });

      await notificationService.sendNotification({
        channel: 'telegram',
        target: targetChatId,
        text: alert.plain,
        htmlText: alert.html
      });
      recordAlertSent(login, 'PROP_FIRM_ALERT');
    }
  }
}

/**
 * Pemicu pengiriman Rapor Harian Jam 23:59 WIB.
 */
export async function triggerDailyReport(login = null) {
  const secrets = getSecrets();
  const founderAdminIds = String(process.env.FOUNDER_ADMIN_CHAT_ID || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const targetChatIds = founderAdminIds.length
    ? founderAdminIds
    : (secrets.telegramChatId ? [secrets.telegramChatId] : []);

  if (!targetChatIds.length) {
    logger.warn('[RiskSentinel] Tidak dapat mengirim laporan harian: FOUNDER_ADMIN_CHAT_ID / TELEGRAM_CHAT_ID kosong.');
    return { success: false, detail: 'FOUNDER_ADMIN_CHAT_ID belum diatur' };
  }

  const effectiveLogin = login || getDefaultMt5Login();
  const accounts = effectiveLogin ? [await getAccountByLogin(effectiveLogin)] : await listAccounts();
  const validAccounts = (accounts || []).filter(Boolean);

  if (validAccounts.length === 0) {
    return { success: false, detail: 'Tidak ada akun MT5 yang terdaftar.' };
  }

  const results = [];
  for (const acc of validAccounts) {
    const rep = notificationService.formatDailyPnlReport(acc);
    for (const chatId of targetChatIds) {
      const res = await notificationService.sendNotification({
        channel: 'telegram',
        target: chatId,
        text: rep.plain,
        htmlText: rep.html
      });

      results.push({
        login: acc.login,
        chatId,
        success: res.success,
        detail: res.summary
      });
    }
  }

  return { success: results.some((r) => r.success), results };
}

/**
 * Rapor harian, dijamin sekali sehari — siapa pun pemicunya.
 *
 * Dipakai loop internal MAUPUN rute `/cron/founder-daily-report`. Keduanya
 * berbagi penanda yang sama supaya tidak mungkin mengirim dua kali bila
 * suatu hari Cloud Scheduler diaktifkan sementara loop internal tetap jalan.
 *
 * @param {string} [dateKey] - YYYY-MM-DD WIB
 * @returns {Promise<{ran: boolean, reason?: string}>}
 */
export async function runDailyReportOnce(dateKey = getTodayDateWIB()) {
  const ran = await runOncePerDay(`rapor_${dateKey}`, async () => {
    logger.info('⏰ [RiskSentinel] Mengirim Rapor Harian...');
    const res = await triggerDailyReport();
    if (!res?.success) throw new Error(res?.detail || 'Rapor harian tidak terkirim');
  });
  return ran ? { ran: true } : { ran: false, reason: 'SUDAH_TERKIRIM_HARI_INI' };
}

/**
 * Briefing pagi, dijamin sekali sehari — siapa pun pemicunya.
 *
 * @param {string} [dateKey] - YYYY-MM-DD WIB
 * @returns {Promise<{ran: boolean, reason?: string}>}
 */
export async function runMorningBriefingOnce(dateKey = getTodayDateWIB()) {
  const ran = await runOncePerDay(`briefing_${dateKey}`, async () => {
    logger.info('🌅 [RiskSentinel] Mengirim Morning Voice Briefing...');
    const { default: morningBriefingService } = await import('./morningBriefingService.js');
    await morningBriefingService.runMorningBriefing(true);
  });
  return ran ? { ran: true } : { ran: false, reason: 'SUDAH_TERKIRIM_HARI_INI' };
}

/**
 * Siklus Iterasi Pengawas Sentinel (Adaptive Loop).
 */
async function runSentinelIteration() {
  if (!sentinelConfig.enabled) return;

  lastCheckTimestamp = new Date().toISOString();
  let hasOpenTrades = false;

  try {
    const accounts = await listAccounts();
    const today = getTodayDateWIB();
    const { hour, minute } = getCurrentTimeWIB();

    /**
     * Audit risiko hanya masuk akal untuk akun yang benar-benar terhubung:
     * margin level dan drawdown tidak bisa dinilai dari angka yang tidak ada.
     */
    for (const acc of accounts) {
      if (acc.status !== 'CONNECTED') continue;

      const posList = acc.openPositions || acc.positions || [];
      if (posList.length > 0) hasOpenTrades = true;

      await mt5OrderMonitorService.checkAndNotifyAccountOrders(acc).catch((err) => {
        logger.warn({ err: err.message, login: acc.login }, '[RiskSentinel] Pemantauan open/close order gagal');
      });
      await auditAccountRisk(acc);
    }

    /**
     * Rapor harian dan briefing pagi SENGAJA di luar pemeriksaan
     * `status === 'CONNECTED'` di atas.
     *
     * Dulu keduanya bersarang di dalamnya, jadi saat bridge putus investor
     * tidak menerima apa pun — bukan rapor berisi "—", melainkan sunyi tanpa
     * sebab. Padahal formatDailyPnlReport() justru sudah dibuat untuk
     * melaporkan nilai yang tidak diketahui apa adanya. Kesunyian itu bentuk
     * kegagalan yang paling sulit dilihat: tidak ada yang tahu ada yang hilang.
     */
    if (hour === sentinelConfig.dailyReportHour && minute >= sentinelConfig.dailyReportMinute) {
      await runDailyReportOnce(today).catch((err) => {
        logger.error({ err: err.message }, '[RiskSentinel] Rapor harian gagal — akan dicoba lagi tick berikutnya');
      });
    }

    if (hour === 7 && minute < 5) {
      await runMorningBriefingOnce(today).catch((err) => {
        logger.error({ err: err.message }, '[RiskSentinel] Morning briefing gagal — akan dicoba lagi tick berikutnya');
      });
    }

    lastKnownOpenPositions = hasOpenTrades ? 1 : 0;
  } catch (err) {
    logger.error({ err }, '[RiskSentinel] Error dalam siklus watchdog:');
  } finally {
    // Penjadwalan Adaptive: 20 detik jika ada trade terbuka, 45 detik jika tenang
    const nextIntervalMs = hasOpenTrades ? 20000 : 45000;
    if (isSentinelRunning && sentinelConfig.enabled) {
      sentinelTimer = setTimeout(runSentinelIteration, nextIntervalMs);
    }
  }
}

/**
 * Menjalankan background watchdog service.
 */
export function startSentinel() {
  if (isSentinelRunning) return;
  isSentinelRunning = true;
  sentinelConfig.enabled = true;
  logger.info('🛡️ [RiskSentinel] Autonomous Quant Risk Watchdog AKTIF 24/7.');
  runSentinelIteration();
}

/**
 * Menghentikan sementara pengawas sentinel.
 */
export function stopSentinel() {
  isSentinelRunning = false;
  sentinelConfig.enabled = false;
  if (sentinelTimer) {
    clearTimeout(sentinelTimer);
    sentinelTimer = null;
  }
  logger.info('⏸️ [RiskSentinel] Autonomous Quant Risk Watchdog DINONAKTIFKAN.');
}

/**
 * Mengambil telemetry status watchdog saat ini.
 */
export function getSentinelStatus() {
  const secrets = safeGetSecrets();
  return {
    isRunning: isSentinelRunning && sentinelConfig.enabled,
    lastCheck: lastCheckTimestamp,
    hasActiveTrades: lastKnownOpenPositions > 0,
    pollingIntervalSeconds: lastKnownOpenPositions > 0 ? 20 : 45,
    telegramChatId: secrets.telegramChatId || null,
    config: { ...sentinelConfig }
  };
}

/**
 * Memperbarui status loop background, namun MENOLAK pelonggaran parameter
 * risiko melewati batas HARD_RISK_CONSTITUTION (Hard Invariant #2).
 */
export function updateSentinelConfig(newParams = {}) {
  if (typeof newParams.enabled === 'boolean') {
    newParams.enabled ? startSentinel() : stopSentinel();
  }
  if (Number.isFinite(Number(newParams.criticalMarginLevel))) {
    // Hanya boleh memperketat (>= batas konstitusi 250%), dilarang melonggarkan!
    sentinelConfig.criticalMarginLevel = Math.max(
      HARD_RISK_CONSTITUTION.CRITICAL_MARGIN_LEVEL_PCT,
      Number(newParams.criticalMarginLevel)
    );
  }
  if (Number.isFinite(Number(newParams.drawdownAlertThreshold)) && Number(newParams.drawdownAlertThreshold) > 0) {
    // Hanya boleh memperketat (<= batas konstitusi 3.50%), dilarang melonggarkan!
    sentinelConfig.drawdownAlertThreshold = Math.min(
      HARD_RISK_CONSTITUTION.DAILY_LOSS_CAP_PCT,
      Number(newParams.drawdownAlertThreshold)
    );
  }
  return getSentinelStatus();
}

/**
 * Satu kali pemeriksaan Sentinel tanpa menjadwalkan loop setTimeout.
 * Dipakai oleh endpoint `/cron/tick` agar Cloud Run bisa scale-to-zero (min-instances=0).
 *
 * @returns {Promise<Object>}
 */
export async function runSentinelTickOnce() {
  lastCheckTimestamp = new Date().toISOString();
  let hasOpenTrades = false;
  let auditedAccounts = 0;
  let dailyReportResult = null;
  let morningBriefingResult = null;

  try {
    const accounts = await listAccounts();
    const today = getTodayDateWIB();
    const { hour, minute } = getCurrentTimeWIB();

    for (const acc of accounts) {
      if (acc.status !== 'CONNECTED') continue;
      auditedAccounts++;
      const posList = acc.openPositions || acc.positions || [];
      if (posList.length > 0) hasOpenTrades = true;
      await mt5OrderMonitorService.checkAndNotifyAccountOrders(acc).catch((err) => {
        logger.warn({ err: err.message, login: acc.login }, '[RiskSentinel] Pemantauan open/close order gagal pada cron tick');
      });
      await auditAccountRisk(acc);
    }

    // Pada mode cron 15-menitan, jendela rapor harian dibuka pada jam 23 (menit >= 45)
    if (hour === sentinelConfig.dailyReportHour && minute >= 45) {
      dailyReportResult = await runDailyReportOnce(today).catch((err) => {
        logger.error({ err: err.message }, '[RiskSentinel] Rapor harian gagal pada cron tick');
        return { ran: false, error: err.message };
      });
    }

    // Pada mode cron 15-menitan, jendela morning briefing dibuka pada jam 07 (menit <= 20)
    if (hour === 7 && minute <= 20) {
      morningBriefingResult = await runMorningBriefingOnce(today).catch((err) => {
        logger.error({ err: err.message }, '[RiskSentinel] Morning briefing gagal pada cron tick');
        return { ran: false, error: err.message };
      });
    }

    lastKnownOpenPositions = hasOpenTrades ? 1 : 0;
    return {
      success: true,
      auditedAccounts,
      hasOpenTrades,
      dailyReportResult,
      morningBriefingResult,
      at: lastCheckTimestamp
    };
  } catch (err) {
    logger.error({ err: err.message }, '[RiskSentinel] Error pada runSentinelTickOnce:');
    return { success: false, error: err.message, at: lastCheckTimestamp };
  }
}

export default {
  startSentinel,
  stopSentinel,
  getSentinelStatus,
  updateSentinelConfig,
  auditAccountRisk,
  triggerDailyReport,
  runDailyReportOnce,
  runMorningBriefingOnce,
  runSentinelTickOnce
};
