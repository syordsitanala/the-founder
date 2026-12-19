/**
 * ============================================================
 * mt5Controller.js — Controller untuk Endpoint MT5 Investor Viewer
 * ============================================================
 */

import {
  listAccounts,
  getAccountByLogin,
  saveAccount,
  deleteAccount,
  testRobotOnAccount,
  verifyAccount,
  updateAccountCredentials,
  sanitizeAccountForClient,
  DEFAULT_SCREENSHOT_REPORT
} from '../services/mt5Service.js';
import { getLiveBrokerData } from '../services/mt5BridgeService.js';
import { getActiveMt5Account } from '../config/mt5Account.js';
import logger from '../utils/logger.js';

export async function handleListAccounts(req, res) {
  try {
    const accounts = await listAccounts();
    return res.json({
      success: true,
      count: accounts.length,
      // Dokumen akun membawa kredensial portal, dan akun fallback dari
      // environment dulu ikut membawa password trading MT5 — keduanya
      // sebelumnya terkirim utuh ke browser dashboard.
      accounts: accounts.map((acc) => sanitizeAccountForClient(acc))
    });
  } catch (err) {
    logger.error(`handleListAccounts error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetAccount(req, res) {
  try {
    const { login } = req.params;
    const account = await getAccountByLogin(login);
    if (!account) {
      return res.status(404).json({ success: false, error: `Akun #${login} tidak ditemukan.` });
    }
    return res.json({ success: true, account: sanitizeAccountForClient(account) });
  } catch (err) {
    logger.error(`handleGetAccount error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleCreateAccount(req, res) {
  try {
    const { login, password, server, broker, accountType, initialDeposit } = req.body || {};
    if (!login) {
      return res.status(400).json({ success: false, error: 'Nomor login MT5 wajib diisi.' });
    }

    const saved = await saveAccount({
      login,
      password, // password portal investor — disimpan sebagai hash, bukan plaintext
      server: server || getActiveMt5Account().server,
      // Broker dan setoran awal tidak ditebak. Nilai bawaan lama
      // ('RoboForex Ltd' dan 100000.00) adalah broker yang tidak dipakai lagi
      // dan modal yang tidak pernah ada — keduanya langsung tampil di portal
      // investor seolah angka sebenarnya.
      broker: broker || getActiveMt5Account().broker || null,
      accountType: accountType || 'REAL',
      initialDeposit
    });

    return res.status(201).json({
      success: true,
      message: `Akun MT5 #${login} (${saved.server}) berhasil disimpan.`,
      account: sanitizeAccountForClient(saved)
    });
  } catch (err) {
    logger.error(`handleCreateAccount error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleDeleteAccount(req, res) {
  try {
    const { login } = req.params;
    const result = await deleteAccount(login);
    return res.json({
      success: true,
      message: `Akun MT5 #${login} berhasil dihapus.`,
      login: result.login
    });
  } catch (err) {
    logger.error(`handleDeleteAccount error: ${err.message}`);
    return res.status(400).json({ success: false, error: err.message });
  }
}

export async function handleTestRobot(req, res) {
  try {
    const { login } = req.params;
    const { robotSlug } = req.body || {};

    if (!robotSlug) {
      return res.status(400).json({ success: false, error: 'Slug robot yang akan diuji wajib dipilih.' });
    }

    const testResult = await testRobotOnAccount(login, robotSlug);

    return res.json({
      success: true,
      message: `Pengujian robot ${testResult.testedRobot?.title || robotSlug} pada akun #${login} selesai.`,
      ...testResult
    });
  } catch (err) {
    logger.error(`handleTestRobot error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleVerifyAccount(req, res) {
  try {
    const { login } = req.params;
    // `password` di body sengaja diabaikan: endpoint ini memeriksa keadaan
    // koneksi terminal, dan tidak ada jalan menguji password investor ke
    // broker dari sini. Untuk menyetel password, pakai PUT .../credentials.
    const result = await verifyAccount(login);
    return res.json(result);
  } catch (err) {
    logger.error(`handleVerifyAccount error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleUpdateCredentials(req, res) {
  try {
    const { login } = req.params;
    const { password, server } = req.body || {};
    if (!password) {
      return res.status(400).json({ success: false, error: 'Password investor baru wajib diisi.' });
    }
    const result = await updateAccountCredentials(login, password, server);
    return res.json(result);
  } catch (err) {
    logger.error(`handleUpdateCredentials error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleGetLiveBrokerData(req, res) {
  try {
    const data = await getLiveBrokerData();
    return res.json(data);
  } catch (err) {
    logger.warn(`handleGetLiveBrokerData warning: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleStreamLiveBrokerData(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendUpdate = async () => {
    try {
      const data = await getLiveBrokerData();
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch (e) {
      res.write(`data: ${JSON.stringify({ error: e.message })}\n\n`);
    }
  };

  await sendUpdate();
  const intervalId = setInterval(sendUpdate, 2500);

  req.on('close', () => {
    clearInterval(intervalId);
    res.end();
  });
}

