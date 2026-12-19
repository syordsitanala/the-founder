/**
 * ============================================================
 * channelBillboardService.js — Auto-Updating Telegram Billboard
 * ============================================================
 * Mengelola 1 pesan Live Pinned Dashboard di Channel Telegram / Komunitas.
 * Diperbarui secara senyap (silent editMessageText) setiap interval waktu
 * tanpa mengirimkan spam notifikasi ke handphone member.
 * Terintegrasi ke Google Cloud Firestore (Collection: founder_channel_billboard).
 * Attribution: Engineered by Syord Sitanala.
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import admin from 'firebase-admin';
import { getAccountByLogin } from './mt5Service.js';
import riskSentinelService from './riskSentinelService.js';
import * as telegramService from './telegramService.js';
import { getPublicWebUrl } from '../config/appConfig.js';
import { getActiveMt5Account } from '../config/mt5Account.js';
import logger from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.join(__dirname, '..', '..', 'data', 'founder_channel_billboard.json');
const BILLBOARD_COLLECTION = 'founder_channel_billboard';

let inMemoryBillboardState = null;

function getDb() {
  try {
    if (!admin.apps || admin.apps.length === 0) {
      if (process.env.GOOGLE_CLOUD_PROJECT) {
        admin.initializeApp({
          projectId: process.env.GOOGLE_CLOUD_PROJECT
        });
      }
    }
    if (admin.apps && admin.apps.length > 0) {
      return admin.firestore();
    }
  } catch (err) {
    // ignore
  }
  return null;
}

function loadLocalBillboardState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
    }
  } catch (err) {
    logger.debug({ err: err.message }, '[ChannelBillboard] Failed to read local state');
  }
  return {};
}

function saveLocalBillboardState(state) {
  try {
    const dir = path.dirname(STATE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    logger.error({ err: err.message }, '[ChannelBillboard] Failed to save local state');
  }
}

/**
 * Sinkronisasi state pinned billboard dari Firestore
 */
export async function syncBillboardStateFromFirestore() {
  const db = getDb();
  const localState = loadLocalBillboardState();
  if (!db) {
    inMemoryBillboardState = localState;
    return inMemoryBillboardState;
  }

  try {
    const snap = await db.collection(BILLBOARD_COLLECTION).get();
    const firestoreState = {};

    if (snap.empty) {
      // Seed data lokal ke Firestore jika di cloud belum ada
      const keys = Object.keys(localState);
      if (keys.length > 0) {
        logger.info(`🌱 Seeding ${keys.length} billboard channels to Firestore (${BILLBOARD_COLLECTION})...`);
        const batch = db.batch();
        for (const k of keys) {
          batch.set(db.collection(BILLBOARD_COLLECTION).doc(String(k)), localState[k], { merge: true });
        }
        await batch.commit();
        logger.info('✅ Billboard state seeded successfully to Firestore.');
      }
      inMemoryBillboardState = localState;
    } else {
      snap.forEach((doc) => {
        firestoreState[doc.id] = doc.data();
      });
      inMemoryBillboardState = { ...localState, ...firestoreState };
    }

    saveLocalBillboardState(inMemoryBillboardState);
    return inMemoryBillboardState;
  } catch (err) {
    logger.warn(`⚠️ Firestore billboard sync fallback to local: ${err.message}`);
    inMemoryBillboardState = localState;
    return inMemoryBillboardState;
  }
}

// Inisialisasi sinkronisasi billboard
syncBillboardStateFromFirestore().catch(() => {});

function getActiveBillboardState() {
  if (!inMemoryBillboardState) {
    inMemoryBillboardState = loadLocalBillboardState();
  }
  return inMemoryBillboardState;
}

/**
 * Menyimpan pembaruan state billboard ke Firestore dan lokal
 */
async function persistBillboardItem(chatId, item) {
  const state = getActiveBillboardState();
  state[String(chatId)] = item;
  saveLocalBillboardState(state);

  const db = getDb();
  if (db) {
    try {
      await db.collection(BILLBOARD_COLLECTION).doc(String(chatId)).set(item, { merge: true });
      logger.info(`🔥 [ChannelBillboard] State for chat ${chatId} persisted to Firestore.`);
    } catch (err) {
      logger.warn(`Failed persisting billboard state to Firestore: ${err.message}`);
    }
  }
}

/**
 * Menyusun konten HTML Live Billboard
 */
export async function buildBillboardContent() {
  const activeAccount = getActiveMt5Account();
  const account = await getAccountByLogin(activeAccount.login);
  // Papan ini tersiar ke channel publik, jadi nilai cadangannya paling
  // berbahaya: sebelumnya saldo 52362.41, equity 52465.15, profit 23885.63,
  // win rate 97.58% — semuanya tersiar sebagai "Real Feed" setiap kali akun
  // atau bridge tidak tersedia.
  const UNKNOWN = '—';
  const money = (v, sign = false) => {
    if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return UNKNOWN;
    const n = Number(v);
    const body = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${n < 0 ? '-' : (sign ? '+' : '')}$${body}`;
  };

  const bal = account?.balance ?? null;
  const eq = account?.equity ?? null;
  const profit = account?.netProfit ?? null;
  const wr = account?.winRate ?? null;
  const dataLive = account?.isLiveBridge === true;

  const sentinel = riskSentinelService.getSentinelStatus();

  const nowStr = new Date().toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }) + ' WIB';

  const html = `
📊 <b>THE FOUNDER • LIVE COMMUNITY BILLBOARD</b>
<i>Engineered by Syord Sitanala • ${activeAccount.server}${dataLive ? ' Real Feed' : ''}</i>
━━━━━━━━━━━━━━━━━━━━
💼 <b>Akun Investor:</b> <code>#${activeAccount.login}</code>
💰 <b>Saldo (Balance):</b> ${money(bal)}
📈 <b>Ekuitas (Equity):</b> ${money(eq)}
${profit === null ? '⚪' : (profit >= 0 ? '🟢' : '🔴')} <b>Total Keuntungan:</b> ${money(profit, true)}
🎯 <b>Win Rate:</b> <b>${wr === null ? UNKNOWN : `${Number(wr).toFixed(2)}%`}</b>
${dataLive ? '' : '⚠️ <i>Angka tidak tersedia: terminal MT5 tidak terjangkau saat pembaruan ini.</i>'}
━━━━━━━━━━━━━━━━━━━━
🛡️ <b>Risk Sentinel 24/7:</b> ${sentinel.isRunning ? '🟢 AKTIF (Zero Drawdown Threat)' : '⏸️ STANDBY'}
⏱️ <b>Pembaruan Terakhir:</b> <code>${nowStr}</code>
━━━━━━━━━━━━━━━━━━━━
<i>Papan ini diperbarui secara otomatis dan senyap tanpa spam notifikasi.</i>
`.trim();

  const baseUrl = getPublicWebUrl();
  const terminalUrl = `${baseUrl}/founder/terminal`;
  const terminalBtn = terminalUrl.startsWith('https://')
    ? { text: '📈 Buka Web Terminal (Mini App)', web_app: { url: terminalUrl } }
    : { text: '📈 Buka Web Terminal (Browser)', url: terminalUrl };

  const replyMarkup = {
    inline_keyboard: [
      [terminalBtn],
      [
        { text: '📸 Snapshot Chart HD', callback_data: 'menu_chart_snapshot' }
      ],
      [
        { text: '🤝 Gabung Program Bagi Hasil 20%', callback_data: 'menu_onboard' }
      ]
    ]
  };

  return { html, replyMarkup };
}

/**
 * Memperbarui billboard yang sudah ada atau membuat yang baru jika belum ada
 * 
 * @param {string|number} targetChatId - ID channel atau grup Telegram
 * @param {boolean} [forceNew=false] - Buat pesan baru dan pin ulang
 */
export async function syncBillboard(targetChatId = null, forceNew = false) {
  const { chatId: defaultChatId } = telegramService.getTelegramConfig();
  const finalChatId = targetChatId || defaultChatId;
  if (!finalChatId) return { success: false, detail: 'Chat ID belum diatur' };

  await syncBillboardStateFromFirestore();
  const state = getActiveBillboardState();
  const existingMessageId = state[String(finalChatId)]?.messageId;

  const { html, replyMarkup } = await buildBillboardContent();

  // 1. Coba update pesan lama jika ada dan bukan forceNew
  if (existingMessageId && !forceNew) {
    const editRes = await telegramService.editTelegramMessage(finalChatId, existingMessageId, html, {
      replyMarkup
    });

    if (editRes.success) {
      const updatedItem = {
        ...state[String(finalChatId)],
        lastUpdated: new Date().toISOString()
      };
      await persistBillboardItem(finalChatId, updatedItem);
      return { success: true, isUpdated: true, messageId: existingMessageId };
    }
    logger.info('[ChannelBillboard] Gagal edit pesan lama, membuat pesan billboard baru...');
  }

  // 2. Kirim pesan baru
  const sendRes = await telegramService.sendTelegramMessage(finalChatId, html, {
    replyMarkup
  });

  if (sendRes.success && sendRes.messageId) {
    const newMsgId = sendRes.messageId;

    // Coba sematkan (Pin) pesan
    await telegramService.pinTelegramMessage(finalChatId, newMsgId, {
      disableNotification: true
    });

    const newItem = {
      messageId: newMsgId,
      pinnedAt: new Date().toISOString(),
      lastUpdated: new Date().toISOString()
    };
    await persistBillboardItem(finalChatId, newItem);

    return { success: true, isNewPost: true, messageId: newMsgId };
  }

  return { success: false, detail: sendRes.detail || 'Gagal mengirim billboard' };
}

export default {
  buildBillboardContent,
  syncBillboard,
  syncBillboardStateFromFirestore
};
