/**
 * ============================================================
 * founderRoutes.js — Isolated Routes for The Founder & Brain
 * ============================================================
 * Endpoint khusus untuk The Founder Studio (The Founder).
 * Terisolasi dan modular sehingga mudah dimodifikasi atau dihapus.
 * ============================================================
 */

import { Router } from 'express';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import {
  getAccountByLogin,
  verifyPortalPassword,
  sanitizeAccountForClient
} from '../services/mt5Service.js';
import logger from '../utils/logger.js';
import {
  handleChatStream,
  handleBrainUpload,
  handleListBrain,
  handleDeleteBrain,
  handleGetModels,
  handleClearAll
} from '../controllers/founderController.js';
import {
  handleParseMq5,
  handleUploadRobot,
  handleListRobots,
  handleGetRobot,
  handleDeleteRobot
} from '../controllers/robotController.js';
import {
  handleListAccounts,
  handleGetAccount,
  handleCreateAccount,
  handleDeleteAccount,
  handleTestRobot,
  handleVerifyAccount,
  handleUpdateCredentials,
  handleGetLiveBrokerData,
  handleStreamLiveBrokerData
} from '../controllers/mt5Controller.js';
import {
  handleGetNotificationStatus,
  handleAutoDetectTelegram,
  handleTestNotification,
  handleGetSentinelStatus,
  handleToggleSentinel,
  handleTriggerDailyReport
} from '../controllers/notificationController.js';
import { verifyFounderAdmin } from '../middlewares/founderAdminAuth.js';
import {
  requireDashboardAuth,
  requirePortalSession,
  setPortalSessionCookie
} from '../middlewares/apiAuth.js';
import { chartRateLimit, createRateLimit } from '../middlewares/rateLimit.js';

// The site chat is public and every message is a paid model call.
const chatRateLimit = createRateLimit({ windowMs: 60_000, max: 20, name: 'founder-chat' });

const router = Router();
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Hash tiruan berbentuk sah tapi tidak pernah cocok — dipakai agar percobaan
// login ke akun yang tidak ada memakan waktu yang sama dengan akun yang ada.
const DUMMY_PORTAL_HASH = `scrypt$1$${crypto.randomBytes(16).toString('hex')}$${crypto.randomBytes(64).toString('hex')}`;

// Chat Streaming (SSE)
router.post('/stream', chatRateLimit, handleChatStream);

// Brain Knowledge Ingestion & Storage (Firestore: founder_brain)
router.post('/brain/upload', verifyFounderAdmin, handleBrainUpload);
router.get('/brain', verifyFounderAdmin, handleListBrain);
router.delete('/brain/:id', verifyFounderAdmin, handleDeleteBrain);
router.post('/brain/clear-all', verifyFounderAdmin, handleClearAll);

// Model selection options
router.get('/models', handleGetModels);

// Robot Arsenal & EA (.mq5) Upload, Parsing & Catalog
// Baca tetap terbuka (dipakai halaman katalog publik); yang mengubah katalog
// wajib autentikasi operator.
router.post('/robots/parse', handleParseMq5);
router.post('/robots/upload', requireDashboardAuth, handleUploadRobot);
router.get('/robots', handleListRobots);
router.get('/robots/:slug', handleGetRobot);
router.delete('/robots/:slug', requireDashboardAuth, handleDeleteRobot);

// MetaTrader 5 Investor Terminal & Robot Testing Engine
//
// Semua rute di bawah menyiarkan atau mengubah data akun broker (saldo,
// equity, posisi terbuka, kredensial), jadi semuanya wajib autentikasi
// operator. Sebelumnya terbuka: `loginGate` hanya menjaga host
// ai.syordsitanala.com, sehingga URL *.run.app bisa dipanggil siapa pun.
router.get('/mt5/live', requireDashboardAuth, handleGetLiveBrokerData);
router.get('/mt5/stream', requireDashboardAuth, handleStreamLiveBrokerData);
router.get('/mt5/accounts', requireDashboardAuth, handleListAccounts);
router.post('/mt5/accounts', requireDashboardAuth, handleCreateAccount);
router.get('/mt5/accounts/:login', requireDashboardAuth, handleGetAccount);
router.delete('/mt5/accounts/:login', requireDashboardAuth, handleDeleteAccount);
router.post('/mt5/accounts/:login/test', requireDashboardAuth, handleTestRobot);
router.post('/mt5/accounts/:login/verify', requireDashboardAuth, handleVerifyAccount);
router.put('/mt5/accounts/:login/credentials', requireDashboardAuth, handleUpdateCredentials);

// Notification Engine (Telegram, bot sinyal TheFounderAI)
router.get('/notifications/status', handleGetNotificationStatus);
router.get('/notifications/auto-detect-telegram', requireDashboardAuth, handleAutoDetectTelegram);
router.post('/notifications/test', requireDashboardAuth, handleTestNotification);

import chartSnapshotService from '../services/chartSnapshotService.js';
import morningBriefingService from '../services/morningBriefingService.js';

// Autonomous Quant Risk Sentinel Watchdog (24/7 Background Poller & 23:59 Cron)
// Toggle mengubah perilaku watchdog dan trigger menyiarkan laporan ke
// Telegram — keduanya aksi operator, bukan aksi publik.
router.get('/sentinel/status', handleGetSentinelStatus);
router.post('/sentinel/toggle', requireDashboardAuth, handleToggleSentinel);
router.post('/sentinel/trigger-daily-report', requireDashboardAuth, handleTriggerDailyReport);

// Dynamic Candlestick Snapshot & Morning Voice Briefing (Fase 2)
router.get('/chart/snapshot', chartRateLimit, async (req, res) => {
  try {
    const symbol = String(req.query.symbol || getGoldSymbol()).trim();
    const tf = (req.query.tf || 'M15').toUpperCase();
    const data = await chartSnapshotService.getChartSnapshot(symbol, tf, req.query.refresh === '1');
    if (req.query.raw === '1' && data.filePath) {
      return res.sendFile(data.filePath);
    }
    return res.json({ success: true, data });
  } catch (err) {
    // Teruskan kode dari bridge: simbol salah (404) harus bisa dibedakan dari
    // MT5 mati (503), kalau tidak pemanggil tidak tahu mana yang bisa ia
    // perbaiki sendiri.
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
    return res.status(status).json({
      success: false,
      errorCode: err.errorCode || 'CHART_FAILED',
      error: err.message,
      ...(err.suggestions?.length ? { suggestions: err.suggestions } : {})
    });
  }
});

router.post('/briefing/trigger', requireDashboardAuth, async (req, res) => {
  try {
    const result = await morningBriefingService.runMorningBriefing(true);
    return res.json({ success: true, result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Channel Billboard & Profit Sharing Invoicing (Fase 3)
import channelBillboardService from '../services/channelBillboardService.js';
import profitSharingInvoiceService from '../services/profitSharingInvoiceService.js';
import { getActiveMt5Account, getDefaultMt5Login, getGoldSymbol } from '../config/mt5Account.js';

router.post('/billboard/sync', requireDashboardAuth, async (req, res) => {
  try {
    const targetChatId = req.body.chatId || null;
    const result = await channelBillboardService.syncBillboard(targetChatId, req.body.forceNew === true);
    return res.json({ success: true, result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/invoice/create', requireDashboardAuth, async (req, res) => {
  try {
    const { login = getDefaultMt5Login(), profit = null, chatId = null, clientName = 'Trader' } = req.body;
    const invoice = await profitSharingInvoiceService.createInvoice(login, profit, chatId, clientName);
    if (req.body.sendTelegram && chatId) {
      await profitSharingInvoiceService.sendInvoiceToTelegram(invoice, chatId);
    }
    return res.json({ success: true, invoice });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Client Private Portal Endpoints (Fase 4)
/**
 * GET /config/account — identitas akun MT5 aktif untuk konsumsi frontend.
 * Dipakai Terminal & Client Portal supaya nomor akun tidak lagi di-hardcode
 * di HTML/JS. Password sengaja TIDAK pernah disertakan.
 */
router.get('/config/account', (req, res) => {
  const active = getActiveMt5Account();
  res.json({
    success: true,
    account: {
      login: active.login,
      server: active.server,
      broker: active.broker,
      name: active.name,
      accountType: active.accountType,
      isRoboforex: active.isRoboforex,
      label: active.label
    }
  });
});

/**
 * Login portal investor.
 *
 * Versi sebelumnya mengambil `password` dari body lalu tidak pernah
 * memeriksanya — nomor login saja (angka yang tidak rahasia) sudah cukup untuk
 * membaca saldo dan posisi. Sekarang password diadu dengan password investor
 * yang tersimpan di akun, dengan perbandingan konstan-waktu, dan balasannya
 * memasang cookie sesi yang dibutuhkan /portal/data/:login.
 */
router.post('/portal/auth', async (req, res) => {
  try {
    const login = String(req.body?.login || '').trim();
    const password = String(req.body?.password || '');

    if (!login) return res.status(400).json({ success: false, message: 'Nomor login diperlukan' });
    if (!password) return res.status(400).json({ success: false, message: 'Password diperlukan' });

    const account = await getAccountByLogin(login);

    // Pesan sengaja sama untuk "akun tidak ada" dan "password salah", supaya
    // endpoint ini tidak bisa dipakai memetakan nomor akun yang valid.
    const reject = () => res.status(401).json({
      success: false,
      message: 'Nomor login atau password salah'
    });

    if (!account) {
      // Samakan waktu respons: tanpa ini, "akun tidak ada" balas seketika
      // sementara akun yang ada menunggu scrypt — selisihnya sendiri sudah
      // cukup untuk memetakan nomor akun yang valid.
      await verifyPortalPassword(DUMMY_PORTAL_HASH, password);
      return reject();
    }

    // `passwordHash` adalah bentuk yang berlaku sekarang; `password` hanya
    // ada di dokumen warisan yang belum tersentuh penyimpanan ulang.
    const expected = String(account.passwordHash || account.password || '');
    if (!expected) {
      logger.warn({ login }, '[PortalAuth] Akun belum punya password tersimpan — akses ditolak');
      return res.status(503).json({
        success: false,
        message: 'Akun ini belum dikonfigurasi untuk akses portal. Hubungi administrator.'
      });
    }

    if (!(await verifyPortalPassword(expected, password))) return reject();

    setPortalSessionCookie(res, login);

    return res.json({
      success: true,
      account: {
        login: account.login,
        name: account.name,
        server: account.server || getActiveMt5Account().server,
        currency: account.currency || 'USD',
        balance: account.balance,
        equity: account.equity,
        netProfit: account.netProfit,
        winRate: account.winRate
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/portal/data/:login', requirePortalSession, async (req, res) => {
  try {
    const login = req.params.login || getDefaultMt5Login();
    const account = await getAccountByLogin(login);
    const invoices = await profitSharingInvoiceService.listInvoices(login);

    const sentinel = (await import('../services/riskSentinelService.js')).default.getSentinelStatus();
    const shield = await (await import('../services/economicNewsService.js')).default.getVolatilityShieldStatus();

    // Akun tidak ditemukan = 404. Versi lama mengarang akun lengkap dengan
    // saldo 52362.41 dan winRate 97.58 — angka yang tidak pernah ada, tapi
    // tampil di portal investor seolah-olah nyata.
    if (!account) {
      return res.status(404).json({
        success: false,
        error: `Akun ${login} tidak ditemukan.`
      });
    }

    // Dokumen akun ikut membawa kredensial portal; jangan dikirim ke browser.
    const normalizedAccount = {
      ...sanitizeAccountForClient(account),
      maxDrawdown: account.maxDrawdown ?? account.maxBalanceDrawdownPercent ?? null
    };

    return res.json({
      success: true,
      data: {
        account: normalizedAccount,
        invoices,
        sentinel,
        shield
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Dua rute di bawah mengubah data tagihan. Keduanya sebelumnya terbuka tanpa
// penjaga: siapa pun bisa menerbitkan invoice bagi hasil atas nama akun mana
// pun, atau menandai invoice orang lain sebagai lunas. Konfirmasi dipegang
// investor yang sudah login; penerbitan dipegang operator.
router.post('/portal/invoice/confirm', requirePortalSession, async (req, res) => {
  try {
    const { invoiceId, clientName = 'Trader' } = req.body;
    if (!invoiceId) return res.status(400).json({ success: false, message: 'ID Invoice diperlukan' });

    // Sesi portal terikat ke satu nomor login; invoice milik akun lain bukan
    // urusannya, walau ID-nya ditebak dengan benar.
    const invoice = await profitSharingInvoiceService.getInvoiceById(invoiceId);
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });
    if (String(invoice.login) !== String(req.portalLogin)) {
      logger.warn(
        { sessionLogin: req.portalLogin, invoiceLogin: invoice.login, invoiceId },
        '[PortalInvoice] Sesi mencoba mengonfirmasi invoice milik login lain'
      );
      return res.status(403).json({ success: false, message: 'Invoice ini bukan milik akun Anda.' });
    }

    const result = await profitSharingInvoiceService.confirmPayment(invoiceId, clientName);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/portal/invoice/create', requireDashboardAuth, async (req, res) => {
  try {
    const { login = getDefaultMt5Login(), profit = null, clientName = 'Trader' } = req.body;
    const invoice = await profitSharingInvoiceService.createInvoice(login, profit, null, clientName);
    return res.json({ success: true, invoice });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

export default router;

