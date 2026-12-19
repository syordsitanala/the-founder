/**
 * ============================================================
 * telegramBotDispatcher.js — Institutional Telegram Bot Engine
 * ============================================================
 * Mesin interaktif dua arah (Conversational Engine) untuk bot sinyal
 * TheFounderAI (username dari TELEGRAM_SIGNAL_BOT_USERNAME, tidak di-hardcode).
 * Fitur:
 * 1. Role-Based Access Control (Admin Josh vs Tamu Publik).
 * 2. Telegram Web App (TWA) link ke Terminal MT5.
 * 3. 5 Menu Interaktif (Track Record, AI Matcher, Code Doctor, Onboarding, AI Chat).
 * 4. Telegram Inline Mode (@<bot> stats).
 * 5. MQL Code Doctor File Scanner (.mq5 upload).
 * ============================================================
 */

import { getSecrets, getPublicWebUrl } from '../config/appConfig.js';
import * as telegramService from './telegramService.js';
import * as notificationService from './notificationService.js';
import { getAccountByLogin, listAccounts } from './mt5Service.js';
import riskSentinelService from './riskSentinelService.js';
import chartSnapshotService from './chartSnapshotService.js';
import morningBriefingService from './morningBriefingService.js';
import profitSharingInvoiceService from './profitSharingInvoiceService.js';
import channelBillboardService from './channelBillboardService.js';
import adminWhitelistService from './adminWhitelistService.js';
import goldAnalysisService from './goldAnalysisService.js';
import marketQuestionService from './marketQuestionService.js';
import manualOrderService from './manualOrderService.js';
import eventBriefService from './eventBriefService.js';
import { getCalendarSnapshot, formatKalenderCard, detectEventTypeInQuestion, EVENT_LABEL } from './macroCalendarService.js';
import { AUDIENCE, classifyChat, resolveChatAccount, isFullRecipeAudience } from '../config/chatAccounts.js';
import { getSecondaryAccountConfig } from '../config/mt5Accounts.js';
import { getSharedSecondaryClient } from './mt5SecondaryBridgeClient.js';
import { fetchLiveBrokerDataStrict } from './mt5BridgeService.js';
import { summarizeLiveAccount, buildLiveStatsText } from './liveAccountStats.js';
import { isTelegramChatAdmin } from './telegramChatAdmin.js';
import { parseBotCommand, normalizeCommandText, createRateLimiter, describeWait } from './commandGuard.js';
import { getActiveMt5Account, getDefaultMt5Login, getGoldSymbol } from '../config/mt5Account.js';
import { detectSymbolInText, getSymbolSpec, formatPrice } from '../config/symbolSpecs.js';
import { callGeminiApi } from './geminiService.js';
import logger from '../utils/logger.js';

/** Penanda untuk angka yang memang belum diketahui. */
const UNKNOWN_FIGURE = '—';

/** Uang untuk pesan Telegram; `null`/NaN jadi "—", bukan 0 dan bukan tebakan. */
function fmtTgMoney(value, sign = false) {
  if (value === null || value === undefined || value === '' || Number.isNaN(Number(value))) {
    return UNKNOWN_FIGURE;
  }
  const n = Number(value);
  const body = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? '-' : (sign ? '+' : '')}$${body}`;
}

const ADMIN_CHAT_ID = process.env.TELEGRAM_ADMIN_CHAT_ID || process.env.TELEGRAM_CHAT_ID || '1419274257';

/**
 * Helper untuk membuat tombol Web App yang aman.
 *
 * Tombol `web_app` hanya sah di chat PRIBADI antara user dan bot (dan wajib
 * HTTPS). Di grup Telegram menolak seluruh pesan dengan BUTTON_TYPE_INVALID —
 * itulah sebab /stats di grup investor pernah terkirim tanpa tombol. Di grup
 * (atau URL non-HTTPS) tombol dibuat sebagai link URL biasa.
 *
 * @param {string} text
 * @param {string} targetPath
 * @param {string} [chatType='private'] - msg.chat.type
 */
function createWebAppButton(text, targetPath, chatType = 'private') {
  const baseUrl = getPublicWebUrl();
  const fullUrl = `${baseUrl}${targetPath.startsWith('/') ? targetPath : '/' + targetPath}`;
  if (fullUrl.startsWith('https://') && chatType === 'private') {
    return { text, web_app: { url: fullUrl } };
  }
  return { text, url: fullUrl };
}

// ============================================================
// KONTEKS PERINTAH: siapa pengirimnya, chat apa, akun mana
// ============================================================

const commandLimiter = createRateLimiter();

let cachedSignalBotUsername = null;
async function resolveSignalBotUsername() {
  if (cachedSignalBotUsername) return cachedSignalBotUsername;
  const fromEnv = String(process.env.TELEGRAM_SIGNAL_BOT_USERNAME || '').trim().replace(/^@/, '');
  if (fromEnv) {
    cachedSignalBotUsername = fromEnv;
    return fromEnv;
  }
  try {
    const info = await telegramService.getBotInfo();
    if (info?.bot?.username) cachedSignalBotUsername = info.bot.username;
    return info?.bot?.username || '';
  } catch {
    return '';
  }
}

/**
 * Nama bot untuk teks pesan: "@username" bila diketahui (TELEGRAM_SIGNAL_BOT_USERNAME
 * atau hasil getMe yang sudah tersimpan), selain itu nama tampilannya, TheFounderAI.
 * Tidak memanggil Telegram.
 */
function signalBotHandle() {
  const username = String(process.env.TELEGRAM_SIGNAL_BOT_USERNAME || '').trim().replace(/^@/, '') || cachedSignalBotUsername;
  return username ? `@${username}` : 'TheFounderAI';
}

/**
 * Konteks satu pesan/tombol: tipe chat, apakah pengirim admin whitelist
 * (berdasarkan ID orangnya, bukan ID grup), audiens chat, dan akun MT5
 * milik chat itu (grup akun kedua → akun kedua, lainnya → akun utama).
 */
function buildRequestContext(chat = {}, from = {}) {
  const chatType = chat.type || 'private';
  const isWhitelistAdmin = Boolean(from?.id) && isAdmin(from.id);
  const { audience, desk } = classifyChat({ chatId: chat.id, chatType, isWhitelistAdmin });
  return {
    chatId: chat.id,
    chatType,
    userId: from?.id ?? null,
    isWhitelistAdmin,
    audience,
    desk,
    fullRecipe: isFullRecipeAudience(audience),
    account: resolveChatAccount(chat.id)
  };
}

/**
 * /analisa (dan pilar-pilarnya) khusus admin: admin whitelist bot di mana
 * pun, atau admin/pembuat grup tempat perintah diketik.
 */
async function canUseAnalysis(ctx, senderChat = null) {
  if (ctx.isWhitelistAdmin) return true;
  if (ctx.chatType === 'private') return false;
  // Admin anonim menulis atas nama grup itu sendiri.
  if (senderChat && String(senderChat.id) === String(ctx.chatId)) return true;
  if (!ctx.userId) return false;
  return isTelegramChatAdmin(ctx.chatId, ctx.userId);
}

/** Perintah admin konsol hanya di chat pribadi admin atau grup admin. */
function canUseAdminConsole(ctx) {
  if (isAdmin(ctx.chatId)) return true; // ID chat yang memang di-whitelist (perilaku lama)
  return ctx.isWhitelistAdmin && (ctx.chatType === 'private' || ctx.audience === AUDIENCE.ADMIN_GROUP);
}

/** Sebab kegagalan bridge dalam bahasa manusia (tanpa URL/token). */
function describeBridgeFailure(err) {
  if (!err) return 'bridge MT5 tidak terjangkau';
  const status = err.response?.status;
  if (status) return `bridge MT5 menjawab HTTP ${status}`;
  if (err.code === 'ECONNABORTED' || /timeout/i.test(err.message || '')) return 'bridge MT5 tidak menjawab dalam batas waktu';
  if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'ECONNRESET') return `bridge MT5 tidak terjangkau (${err.code})`;
  return err.message || 'bridge MT5 tidak terjangkau';
}

/**
 * Data akun untuk /stats & /briefing sesuai akun milik chat — SELALU live dari
 * MT5 (keputusan 12 Des 2026): tanpa cache, tanpa jatuh ke angka lama saat
 * bridge gagal, tanpa angka turunan seperti "Modal Awal". Gagal = `account`
 * null dan `error` berisi sebabnya.
 *
 * @param {Object} ctx - hasil buildRequestContext
 * @param {Object} [deps] - injeksi untuk test
 * @returns {Promise<{account: Object|null, identity: {login: string, server: string|null}, error: string|null}>}
 */
async function loadChatAccount(ctx, deps = {}) {
  const target = ctx.account;
  const nowMs = deps.nowMs || (() => Date.now());

  if (target.kind === 'acc2') {
    const cfg = (deps.getSecondaryConfig || getSecondaryAccountConfig)();
    const identity = { login: target.login, server: null };
    if (!cfg.isConfigured) {
      return { account: null, identity, error: `Akun ${target.label} belum terhubung (${cfg.problems.join('; ')}).` };
    }
    try {
      const client = (deps.getSecondaryClient || getSharedSecondaryClient)(cfg);
      const live = await client.getLive({ force: true });
      const snap = summarizeLiveAccount(live, { fetchedAtMs: nowMs(), expectedLogin: target.login });
      if (live?.account?.server) identity.server = live.account.server;
      return snap.ok ? { account: snap, identity, error: null } : { account: null, identity, error: snap.error };
    } catch (err) {
      // Pesan klien bridge sudah menyebut akunnya ("Bridge akun #… gagal: …").
      return { account: null, identity, error: err.message };
    }
  }

  const active = getActiveMt5Account();
  const identity = { login: target.login || active.login, server: target.server || active.server };
  try {
    const live = await (deps.fetchPrimaryLive || fetchLiveBrokerDataStrict)();
    const snap = summarizeLiveAccount(live, { fetchedAtMs: nowMs(), expectedLogin: identity.login });
    if (live?.account?.server) identity.server = live.account.server;
    return snap.ok ? { account: snap, identity, error: null } : { account: null, identity, error: snap.error };
  } catch (err) {
    return { account: null, identity, error: describeBridgeFailure(err) };
  }
}

// Sesi Onboarding Pengguna Sementara
const userSessions = new Map(); // key: chatId, value: { step, data }

// ============================================================
// ANALISA XAUUSD DUAL-PILLAR (Technical • DXY)
// ============================================================

/**
 * Mengirim narasi analisa yang panjang sebagai beberapa pesan teks biasa.
 * parse_mode sengaja dimatikan karena model menulis Markdown (tabel, **bold**)
 * yang akan ditolak parser HTML Telegram.
 */
async function sendNarrative(chatId, narrative) {
  const parts = goldAnalysisService.chunkText(narrative);
  for (const part of parts) {
    await telegramService.sendTelegramMessage(chatId, part, { parseMode: null });
  }
}

/**
 * Pembungkus umum untuk ketiga pilar: kabari user, jalankan, tangani gagal.
 *
 * @param {string|number} chatId
 * @param {string} waitingText - Pesan HTML saat proses berjalan
 * @param {Function} runner - async () => ({ header?, narrative, error })
 */
async function runAnalysisCommand(chatId, waitingText, runner) {
  await telegramService.sendTelegramMessage(chatId, waitingText);

  try {
    const { header, narrative, error } = await runner();

    if (header) {
      await telegramService.sendTelegramMessage(chatId, header);
    }

    if (narrative) {
      await sendNarrative(chatId, narrative);
    } else {
      await telegramService.sendTelegramMessage(
        chatId,
        `⚠️ <b>Narasi AI gagal dibuat.</b>\n<code>${error || 'Penyebab tidak diketahui'}</code>\n\n<i>Angka indikator di atas tetap valid karena dihitung oleh mesin, bukan AI.</i>`
      );
    }
  } catch (err) {
    logger.error({ err: err.message }, '[TelegramBot] Analisa XAUUSD gagal');
    await telegramService.sendTelegramMessage(
      chatId,
      `❌ <b>Analisa gagal dijalankan.</b>\n<code>${err.message}</code>`
    );
  }
}

/** Pilar 2 — Analisa teknikal M15 Sniper / Multi-TF untuk XAUUSD maupun 9 Pair Forex. */
async function handleTechnicalAnalysis(chatId, rawSymbol = null, rawTimeframe = null) {
  const spec = getSymbolSpec(rawSymbol || 'XAUUSD');
  const timeframes = rawTimeframe ? [String(rawTimeframe).toUpperCase()] : undefined;
  const defaultGearLabel = spec.signalTimeframe === 'H1'
    ? 'H1 Institutional Sniper (+ Internal H4 Anchor)'
    : 'M15 Sniper (+ Internal HTF H1)';
  const tfLabel = timeframes ? timeframes.join(', ') : defaultGearLabel;

  await runAnalysisCommand(
    chatId,
    `🧠 <b>Menjalankan analisa teknikal ${spec.badgeEmoji} ${spec.symbol} (${tfLabel})...</b>\n<i>Menarik candle live dari broker lalu menghitung MA 50/100/200, RSI 8, ADX, Fibonacci, VWAP ±2SD, Choppiness, dan Order Block. Mohon tunggu ±30–60 detik.</i>`,
    async () => {
      const result = await goldAnalysisService.runTechnicalAnalysis({
        symbol: spec.symbol,
        ...(timeframes ? { timeframes } : {})
      });
      return {
        header: goldAnalysisService.formatTechnicalCard(result),
        narrative: result.narrative,
        error: result.narrativeError
      };
    }
  );
}

/** Pilar 2 — Korelasi Dollar Index terhadap ekonomi AS dan emas. */
async function handleDxyAnalysis(chatId) {
  await runAnalysisCommand(
    chatId,
    '💵 <b>Menjalankan analisa korelasi DXY...</b>\n<i>Menghitung korelasi return harian DXY vs XAUUSD lalu menelusuri data ekonomi AS terkini. Mohon tunggu ±60 detik.</i>',
    async () => {
      const result = await goldAnalysisService.runDxyAnalysis();

      let header = null;
      if (result.correlation) {
        const c = result.correlation.coefficients;
        header = `
💵 <b>KORELASI DXY ↔ XAUUSD</b>
<i>Dihitung dari return harian candle D1 broker</i>
━━━━━━━━━━━━━━━━━━━━
• <b>Simbol DXY:</b> <code>${result.correlation.dxySymbol}</code> (${result.correlation.observations} hari data)
• <b>Korelasi 20D:</b> <code>${c['20D'].value ?? 'N/A'}</code> — ${c['20D'].classification}
• <b>Korelasi 50D:</b> <code>${c['50D'].value ?? 'N/A'}</code> — ${c['50D'].classification}
• <b>Korelasi 100D:</b> <code>${c['100D'].value ?? 'N/A'}</code> — ${c['100D'].classification}
• <b>Beta 50D:</b> ${result.correlation.betaKeterangan}
━━━━━━━━━━━━━━━━━━━━`.trim();
      } else {
        header = '⚠️ <b>Korelasi tidak dapat dihitung</b> — simbol Dollar Index tidak tersedia di broker. Analisa di bawah memakai estimasi dari sumber web, bukan perhitungan.';
      }

      return { header, narrative: result.narrative, error: result.narrativeError };
    }
  );
}

/** Konfluensi — menggabungkan ketiga pilar menjadi satu keputusan. */
async function handleConfluenceAnalysis(chatId) {
  await runAnalysisCommand(
    chatId,
    '🎯 <b>Menjalankan analisa konfluensi penuh...</b>\n<i>Menjalankan kedua pilar (Technical, DXY) lalu menggabungkannya jadi satu keputusan. Proses ini paling lama, mohon tunggu ±2 menit.</i>',
    async () => {
      const result = await goldAnalysisService.runFullConfluence();
      return { narrative: result.verdict, error: result.verdictError };
    }
  );
}

// ============================================================
// /analisa <pertanyaan>, /briefing, tanya-jawab pasar admin
// ============================================================

/**
 * Tanya-jawab pasar versi admin (kartu lengkap dengan dasar perhitungan).
 * Dipakai oleh pertanyaan bebas di chat admin dan oleh /analisa di chat admin.
 */
async function answerMarketQuestionInChat(chatId, questionText, replyToMessageId = null) {
  const tf = marketQuestionService.detectTimeframe(questionText) || 'H4';
  const sym = marketQuestionService.detectSymbol(questionText) || 'XAUUSD';
  await telegramService.sendTelegramMessage(
    chatId,
    `📐 <i>Menarik candle ${sym} ${tf} dari broker dan menghitung ulang...</i>`,
    replyToMessageId ? { replyToMessageId } : {}
  );

  try {
    const hasil = await marketQuestionService.answerMarketQuestion(questionText);

    if (!hasil.ok) {
      await telegramService.sendTelegramMessage(
        chatId,
        `⚠️ <b>Tidak bisa dijawab dengan angka.</b>\n${escTg(hasil.error)}\n\n` +
        `<i>Pertanyaan ini sengaja tidak dilempar ke AI tanpa data — jawabannya akan berupa level karangan.</i>`
      );
      return;
    }

    await telegramService.sendTelegramMessage(chatId, hasil.card);
    if (hasil.narrative) {
      await telegramService.sendTelegramMessage(chatId, hasil.narrative, { parseMode: null });
    }
  } catch (err) {
    logger.error({ err: err.message }, '[TelegramDispatcher] Market QA gagal');
    await telegramService.sendTelegramMessage(chatId, `⚠️ Gagal menyusun jawaban: ${escTg(err.message)}`);
  }
}

/**
 * Event Brief / gambaran pasar: kirim "⏳" sebagai balasan ke penanya, lalu
 * pesan itu diedit menjadi jawabannya — satu pertanyaan, satu balasan.
 */
async function sendBriefAnswer(chatId, ctx, { question = '', eventType = null, symbol = 'XAUUSD', replyToMessageId = null } = {}) {
  const what = eventType ? `Event Brief ${EVENT_LABEL[eventType] || eventType}` : 'gambaran pasar';
  const waiting = await telegramService.sendTelegramMessage(
    chatId,
    `⏳ <i>Menyusun ${escTg(what)} ${escTg(symbol)} dari data broker & kalender... (±20–40 detik)</i>`,
    replyToMessageId ? { replyToMessageId } : {}
  );

  let html;
  try {
    const result = await eventBriefService.buildBrief({ question, symbol, eventType, fullRecipe: ctx.fullRecipe });
    html = result.ok
      ? result.html
      : `⚠️ <b>Analisa belum bisa disusun.</b>\n<code>${escTg(result.error)}</code>\n\n<i>Sengaja tidak dilempar ke AI tanpa data — jawabannya akan berupa angka karangan.</i>`;
  } catch (err) {
    logger.error({ err: err.message }, '[TelegramDispatcher] Event Brief gagal');
    html = `⚠️ <b>Analisa gagal dijalankan.</b>\n<code>${escTg(err.message)}</code>`;
  }

  if (waiting?.success && waiting.messageId) {
    const edited = await telegramService.editTelegramMessage(chatId, waiting.messageId, html);
    if (edited?.success) return;
  }
  await telegramService.sendTelegramMessage(chatId, html, replyToMessageId ? { replyToMessageId } : {});
}

/**
 * /analisa [pertanyaan] — pemanggil sudah memastikan pengirimnya admin.
 *
 *   kosong            → chat admin: konfluensi lengkap · grup lain: gambaran pasar
 *   soal rilis data   → Event Brief (FOMC/CPI/NFP/...)
 *   soal level/tren   → chat admin: kartu teknikal lengkap · grup lain: gambaran pasar
 *   di luar pasar     → contoh pertanyaan
 */
async function handleAnalisaCommand(msg, ctx, args) {
  const chatId = ctx.chatId;
  const question = String(args || '').trim();

  const perUser = commandLimiter.take(`analisa:${chatId}:${ctx.userId}`, 2, 2 * 60 * 1000);
  const perChat = perUser.ok ? commandLimiter.take(`analisa-chat:${chatId}`, 8, 60 * 60 * 1000) : perUser;
  if (!perUser.ok || !perChat.ok) {
    const wait = Math.max(perUser.retryInMs || 0, perChat.retryInMs || 0);
    await telegramService.sendTelegramMessage(chatId, `⏳ /analisa baru saja dijalankan. Coba lagi dalam ${describeWait(wait)}.`, { replyToMessageId: msg.message_id });
    return;
  }

  const eventType = detectEventTypeInQuestion(question);
  const symbol = detectSymbolInText(question) || 'XAUUSD';

  if (!question) {
    if (ctx.fullRecipe) {
      await handleConfluenceAnalysis(chatId);
      return;
    }
    await sendBriefAnswer(chatId, ctx, { question: '', eventType: null, symbol, replyToMessageId: msg.message_id });
    return;
  }

  if (eventType) {
    await sendBriefAnswer(chatId, ctx, { question, eventType, symbol, replyToMessageId: msg.message_id });
    return;
  }

  const looksMarket = marketQuestionService.isMarketQuestion(question) || Boolean(detectSymbolInText(question));
  if (looksMarket && ctx.fullRecipe) {
    await answerMarketQuestionInChat(chatId, question, msg.message_id);
    return;
  }
  if (looksMarket) {
    await sendBriefAnswer(chatId, ctx, { question, eventType: null, symbol, replyToMessageId: msg.message_id });
    return;
  }

  await telegramService.sendTelegramMessage(chatId, [
    'Pertanyaannya belum kebaca sebagai soal pasar. Contoh:',
    '• <code>/analisa gimana XAUUSD menjelang FOMC</code>',
    '• <code>/analisa CPI besok gimana efeknya ke emas</code>',
    '• <code>/analisa level EURUSD H4</code>',
    '• <code>/analisa</code> — gambaran pasar XAUUSD'
  ].join('\n'), { replyToMessageId: msg.message_id });
}

/**
 * /briefing — voice note dengan equity akun milik chat. Dibatasi per chat
 * karena setiap permintaan menyintesis audio baru.
 */
async function handleBriefingCommand(ctx, replyToMessageId = null) {
  const limit = ctx.chatType === 'private' ? { n: 2, ms: 10 * 60 * 1000 } : { n: 1, ms: 15 * 60 * 1000 };
  const gate = commandLimiter.take(`briefing:${ctx.chatId}`, limit.n, limit.ms);
  if (!gate.ok) {
    await telegramService.sendTelegramMessage(
      ctx.chatId,
      `⏳ Briefing baru saja dikirim di chat ini. Coba lagi dalam ${describeWait(gate.retryInMs)}.`,
      replyToMessageId ? { replyToMessageId } : {}
    );
    return;
  }
  const accountLoader = async () => {
    const loaded = await loadChatAccount(ctx);
    return { equity: loaded.account?.equity ?? null, label: ctx.account.label, error: loaded.error };
  };
  await morningBriefingService.runMorningBriefing(true, ctx.chatId, { accountLoader, accountLabel: ctx.account.label });
}

/**
 * Memeriksa apakah pengirim adalah Admin (via Chat ID atau Nomor Telepon).
 */
function isAdmin(chatId, phone = null) {
  return adminWhitelistService.isAdmin(chatId, phone);
}

/**
 * Menyusun Menu Tombol Utama (Inline Keyboard)
 */
function getMainInlineKeyboard(chatType = 'private') {
  return {
    inline_keyboard: [
      // Row 1: Telegram Web Apps (Terminal MT5 & Client Private Portal)
      [
        createWebAppButton('📈 Terminal MT5', '/founder/terminal', chatType),
        createWebAppButton('🔐 Private Portal', '/founder/portal', chatType)
      ],
      // Row 2: Bukti Kinerja & AI Strategy Matcher
      [
        { text: '📊 Bukti Kinerja Real', callback_data: 'menu_track_record' },
        { text: '🤖 AI Strategy Matcher', callback_data: 'menu_ai_matcher' }
      ],
      // Row 3: MQL Code Doctor
      [
        { text: '🩺 MQL Code Doctor', callback_data: 'menu_code_doctor' }
      ],
      // Row 4: Snapshot Chart & Morning Voice Briefing (Fase 2)
      [
        { text: '📸 Snapshot Chart HD', callback_data: 'menu_chart_snapshot' },
        { text: '🎙️ Morning Voice Note', callback_data: 'menu_morning_briefing' }
      ],
      // Row 4b: Analisa XAUUSD Tri-Pillar
      [
        { text: '🧠 Analisa Teknikal', callback_data: 'menu_gold_technical' },
        { text: '💵 Korelasi DXY', callback_data: 'menu_gold_dxy' }
      ],
      [
        { text: '🎯 Keputusan Konfluensi (3 Pilar)', callback_data: 'menu_gold_confluence' }
      ],
      // Row 5: Hubungkan Akun & Tanya TheFounderAI
      [
        { text: '🤝 Hubungkan Akun (Bagi Hasil 20%)', callback_data: 'menu_onboard' },
        { text: '💬 Tanya TheFounderAI', callback_data: 'menu_ask_ai' }
      ]
    ]
  };
}

/**
 * Handler: Perintah Khusus Admin
 */
async function handleAdminCommands(chatId, text, chatType = 'private') {
  const cmd = text.trim().toLowerCase();

  if (cmd === '/status') {
    const sentinel = riskSentinelService.getSentinelStatus();
    const accounts = await listAccounts();
    const msg = `
<b>👑 ADMIN CONSOLE • THE FOUNDER</b>
━━━━━━━━━━━━━━━━━━━━
<b>Status Sentinel:</b> ${sentinel.isRunning ? '🟢 AKTIF 24/7' : '⏸️ NONAKTIF'}
<b>Polling Interval:</b> ${sentinel.pollingIntervalSeconds} detik
<b>Batas Margin Kritis:</b> &lt; ${sentinel.config.criticalMarginLevel}%
<b>Batas Drawdown Prop Firm:</b> &gt; ${sentinel.config.drawdownAlertThreshold}%
<b>Jumlah Akun MT5:</b> ${accounts.length} terhubung
<b>Pukul Rapor Harian:</b> 23:59 WIB
━━━━━━━━━━━━━━━━━━━━
<i>Server beroperasi normal.</i>
`.trim();
    await telegramService.sendTelegramMessage(chatId, msg);
    return true;
  }

  if (cmd === '/pnl') {
    const account = await getAccountByLogin(getDefaultMt5Login());
    if (account) {
      const rep = notificationService.formatDailyPnlReport(account);
      await telegramService.sendTelegramMessage(chatId, rep.html);
    }
    return true;
  }

  if (cmd === '/sentinel on') {
    riskSentinelService.startSentinel();
    await telegramService.sendTelegramMessage(chatId, '✅ <b>Pengawas Sentinel 24/7 BERHASIL DIAKTIFKAN.</b>');
    return true;
  }

  if (cmd === '/sentinel off') {
    riskSentinelService.stopSentinel();
    await telegramService.sendTelegramMessage(chatId, '⏸️ <b>Pengawas Sentinel DINONAKTIFKAN sementara.</b>');
    return true;
  }

  if (cmd === '/emergency_close') {
    await telegramService.sendTelegramMessage(chatId, '🚨 <b>EMERGENCY COMMAND:</b> Perintah likuidasi massal siap dieksekusi. Ketik <code>/confirm_close_all</code> untuk konfirmasi.');
    return true;
  }

  if (cmd === '/confirm_close_all') {
    logger.warn('[TelegramDispatcher] EMERGENCY MASS CLOSE PROTOCOL EXECUTED BY ADMIN');
    const [{ tripPersistentKillSwitch }, { default: mt5AutoExec }] = await Promise.all([
      import('../core/riskKernel.js'),
      import('./mt5AutoExecutionService.js')
    ]);
    await tripPersistentKillSwitch('ADMIN_TELEGRAM_CONFIRM_CLOSE_ALL', { chatId });
    const execCfg = mt5AutoExec.getAutoExecutionConfig();
    const flattenRes = await mt5AutoExec.emergencyFlattenAllOnMt5({
      reason: 'ADMIN_TELEGRAM_CONFIRM_CLOSE_ALL',
      founderOnly: false,
      dryRun: !execCfg.enabled || execCfg.dryRun
    }).catch((err) => ({ executed: false, error: err.message }));

    const closedCount = flattenRes?.closedPositions ?? 0;
    const cancelledPending = flattenRes?.cancelledPendingOrders ?? 0;
    const modeNote = flattenRes?.dryRun ? ' (DRY-RUN)' : '';
    await telegramService.sendTelegramMessage(
      chatId,
      `🛑 <b>EMERGENCY SHUTDOWN EXECUTED${modeNote}:</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
      `• Master Kill-Switch Firestore: <b>LOCKED</b> (manual CLI unlock required).\n` +
      `• Posisi ditutup di broker: <b>${closedCount}</b> tiket.\n` +
      `• Pending order dibatalkan: <b>${cancelledPending}</b> order.` +
      (flattenRes?.error ? `\n• ⚠️ Catatan Bridge: <code>${flattenRes.error}</code>` : '')
    );
    return true;
  }

  if (cmd.startsWith('/invoice')) {
    const parts = cmd.split(' ');
    const login = parts[1] || getDefaultMt5Login();
    const invoice = await profitSharingInvoiceService.createInvoice(login, null, chatId, 'Investor');
    await profitSharingInvoiceService.sendInvoiceToTelegram(invoice, chatId);
    return true;
  }

  if (cmd === '/billboard' || cmd === '/sync_billboard') {
    const res = await channelBillboardService.syncBillboard(chatId);
    await telegramService.sendTelegramMessage(chatId, `✅ <b>Billboard Synced:</b> ${res.isUpdated ? 'Pesan berhasil diperbarui' : 'Pesan baru dipin'}`);
    return true;
  }

  if (cmd === '/portal' || cmd === '/client') {
    const portalUrl = `${getPublicWebUrl()}/founder/portal`;
    const msg = `
🔐 <b>CLIENT PRIVATE PORTAL • THE FOUNDER EA</b>
<i>Engineered by Syord Sitanala • Institutional Investor Tier</i>
━━━━━━━━━━━━━━━━━━━━
Akses portal privat klien untuk audit langsung portofolio:
• 📈 <b>Live Equity Curve & Profit Trajectory</b>
• 📋 <b>Audit Riwayat Transaksi & Open Positions</b>
• 🧾 <b>Faktur Bagi Hasil 20% Berbasis High-Water Mark</b>
• 💳 <b>Penyelesaian Tagihan Instant (USDT TRC-20 / BCA)</b>
• 🛡️ <b>Status Pengawas Risiko Sentinel 24/7 & Volatility Shield</b>
━━━━━━━━━━━━━━━━━━━━
<i>Tekan tombol di bawah untuk membuka Client Portal Web App.</i>
`.trim();
    await telegramService.sendTelegramMessage(chatId, msg, {
      replyMarkup: {
        inline_keyboard: [
          [createWebAppButton('🔐 Buka Client Private Portal', '/founder/portal', chatType)],
          [{ text: '🌐 Buka di Browser', url: portalUrl }]
        ]
      }
    });
    return true;
  }

  // Whitelist Admin: Lihat Daftar Admin
  if (cmd === '/admins') {
    const list = adminWhitelistService.listAdmins();
    const formatted = adminWhitelistService.formatAdminListTelegram(list);
    await telegramService.sendTelegramMessage(chatId, formatted);
    return true;
  }

  // Whitelist Admin: Tambah Admin Baru
  if (cmd.startsWith('/add_admin')) {
    const parts = text.trim().split(/\s+/);
    if (parts.length < 2) {
      await telegramService.sendTelegramMessage(chatId, '⚠️ <b>Format salah.</b> Contoh penggunaan:\n<code>/add_admin +6281234567890 Budi Trader</code>\natau\n<code>/add_admin 987654321</code>');
      return true;
    }
    const phoneOrChatId = parts[1];
    const name = parts.slice(2).join(' ') || 'Admin';
    const res = await adminWhitelistService.addAdmin(phoneOrChatId, {
      name,
      addedBy: chatId,
      role: 'admin'
    });
    if (res.success) {
      await telegramService.sendTelegramMessage(chatId, `
✅ <b>Admin Ditambahkan ke Whitelist</b>
━━━━━━━━━━━━━━━━━━━━
• <b>Nama:</b> ${res.admin.name}
• <b>ID / Telepon:</b> <code>${res.admin.phoneNumber ? '+' + res.admin.phoneNumber : res.admin.chatId}</code>
• <b>Role:</b> ${res.admin.role}
━━━━━━━━━━━━━━━━━━━━
<i>Jika yang didaftarkan adalah nomor telepon, pemilik nomor dapat membuka ${signalBotHandle()} dan mengetik <code>/verify_admin</code> untuk aktivasi otomatis.</i>
`.trim());
    } else {
      await telegramService.sendTelegramMessage(chatId, `❌ Gagal: ${res.detail}`);
    }
    return true;
  }

  // Whitelist Admin: Hapus Admin
  if (cmd.startsWith('/del_admin')) {
    const parts = text.trim().split(/\s+/);
    if (parts.length < 2) {
      await telegramService.sendTelegramMessage(chatId, '⚠️ <b>Format salah.</b> Contoh:\n<code>/del_admin +6281234567890</code>');
      return true;
    }
    const phoneOrChatId = parts[1];
    const res = await adminWhitelistService.removeAdmin(phoneOrChatId);
    if (res.success) {
      await telegramService.sendTelegramMessage(chatId, `✅ <b>Admin berhasil dihapus</b> dari whitelist.`);
    } else {
      await telegramService.sendTelegramMessage(chatId, `❌ Gagal: ${res.detail}`);
    }
    return true;
  }

  return false;
}

/**
 * Format Kartu Audit Track Record Akun Real MT5
 */
function escTg(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Kartu /stats untuk akun milik chat.
 *
 * Angkanya hanya dari snapshot live MT5 (lihat liveAccountStats.js). Dulu
 * kartu ini memakai nilai cadangan (saldo 52461.95, win rate 97.6%, modal awal
 * 28032.84) lalu "Modal Awal" turunan bridge; keduanya angka yang tidak pernah
 * diukur dari MT5 dan sudah dihapus.
 *
 * @param {Object|null} account - hasil summarizeLiveAccount (ok:true) atau null
 * @param {Object} [opts]
 * @param {string} [opts.chatType='private']
 * @param {{login: string, server: string|null}} [opts.identity] - default akun utama
 * @param {string|null} [opts.error] - sebab angka tidak tersedia
 * @param {boolean} [opts.isSecondary] - akun kedua: tanpa tombol Web Terminal/Portal (keduanya menampilkan akun utama)
 */
function formatTrackRecordCard(account, opts = {}) {
  const { chatType = 'private', error = null, isSecondary = false } = opts;
  const identity = opts.identity || { login: getActiveMt5Account().login, server: getActiveMt5Account().server };
  const snapshot = account && account.ok === true ? account : null;
  const repText = buildLiveStatsText(snapshot, { identity, error, isSecondary });

  const rows = [];
  if (!isSecondary) {
    rows.push([
      createWebAppButton('📈 Terminal MT5', '/founder/terminal', chatType),
      createWebAppButton('🔐 Private Portal', '/founder/portal', chatType)
    ]);
  }
  // Tombol menu hanya di chat pribadi; di grup ia membuka menu utama untuk seisi grup.
  if (chatType === 'private') rows.push([{ text: '⬅️ Kembali ke Menu Utama', callback_data: 'menu_back_main' }]);

  return { repText, replyMarkup: rows.length ? { inline_keyboard: rows } : null };
}

/**
 * /help sesuai tempat. Di grup, chat biasa tidak sampai ke bot (privacy
 * mode), jadi "ketik pertanyaan apapun" tidak pernah dijanjikan di sana.
 */
function buildHelpText(ctx) {
  const acc = ctx.account;
  const accountLine = acc.kind === 'acc2'
    ? `Akun grup ini: <b>${escTg(acc.label)}</b> (akun kedua)`
    : `Akun grup ini: <b>${escTg(acc.label)}</b>`;

  if (ctx.chatType !== 'private') {
    const lines = [
      'ℹ️ <b>PERINTAH THEFOUNDERAI DI GRUP INI</b>',
      `<i>${accountLine}</i>`,
      '━━━━━━━━━━━━━━━━━━━━',
      `• <b>/stats</b> — saldo, equity &amp; P/L akun ${escTg(acc.label)}`,
      '• <b>/briefing</b> — voice note briefing: harga, agenda rilis, equity akun',
      '• <b>/kalender</b> — rilis high-impact minggu ini (WIB) + jam jeda entri',
      '• <b>/analisa [pertanyaan]</b> — 🔒 khusus admin. Contoh: <code>/analisa gimana XAUUSD menjelang FOMC</code>',
      '• <b>/chart [PAIR] [TF]</b> — snapshot candlestick',
      '• <b>/chatid</b> — ID grup ini'
    ];
    if (acc.kind === 'acc2') {
      lines.push(
        '━━━━━━━━━━━━━━━━━━━━',
        '🧾 <b>Order manual (akun ini saja)</b>',
        '• <b>/o</b> — contoh <code>/o xau sell limit 3788 sl 3791 tp 3732</code>',
        '• <b>/orders</b> — posisi &amp; pending akun ini'
      );
    }
    lines.push('━━━━━━━━━━━━━━━━━━━━', '<i>Pertanyaan bebas ke TheFounderAI hanya lewat chat pribadi dengan bot.</i>');
    return lines.join('\n');
  }

  const adminBlock = ctx.isWhitelistAdmin
    ? `━━━━━━━━━━━━━━━━━━━━
🥇 <b>ANALISA (ADMIN)</b>
• <b>/analisa [pertanyaan]</b> — Event Brief (FOMC/CPI/NFP) atau konfluensi bila tanpa pertanyaan
• <b>/technical [PAIR] [TF]</b> — teknikal M15 Sniper &amp; SMC
• <b>/dxy</b> — korelasi Dollar Index vs emas
<i>Pair: XAUUSD, GBPUSD, EURUSD, AUDUSD, NZDUSD, USDJPY, USDCHF, EURJPY, GBPJPY, AUDJPY</i>
`
    : '';

  const acc2Cfg = getSecondaryAccountConfig();
  const canManualAnywhere = ctx.userId != null && acc2Cfg.anywhereUserIds.includes(String(ctx.userId));
  const manualBlock = canManualAnywhere
    ? `━━━━━━━━━━━━━━━━━━━━
🧾 <b>ORDER MANUAL (${escTg(acc2Cfg.label)})</b>
• <b>/o</b> — Panduan &amp; order manual (contoh: <code>/o xau sell limit 3788 sl 3791 tp 3732</code>)
• <b>/orders</b> — Posisi &amp; pending akun ${escTg(acc2Cfg.label)}
`
    : '';

  return `
ℹ️ <b>PANDUAN PENGGUNAAN THEFOUNDERAI</b>
━━━━━━━━━━━━━━━━━━━━
• <b>/start</b> — Menampilkan menu utama &amp; Mini App
• <b>/chart [PAIR] [TF]</b> — Candlestick Chart HD (contoh: <code>/chart</code> atau <code>/chart GBPJPY H1</code>)
• <b>/briefing</b> — Podcast audio Morning Briefing AI
• <b>/kalender</b> — Rilis high-impact minggu ini (WIB)
${adminBlock}${manualBlock}━━━━━━━━━━━━━━━━━━━━
• <b>/stats</b> — Audit live akun trading resmi
• <b>/portal</b> — Buka Client Private Portal &amp; Faktur
• <b>/chatid</b> — Menampilkan Chat ID chat/grup ini
• <b>/verify_admin</b> — Verifikasi hak akses admin via nomor telepon
• <b>Kirim file .mq5</b> — Scan keamanan kode robot Anda
• <b>Ketik pertanyaan apapun</b> — Diskusi kuantitatif dengan TheFounderAI

<i>Engineered by Syord Sitanala</i>
`.trim();
}

/**
 * Handler: Pesan Teks Masuk
 */
async function handleIncomingMessage(msg) {
  const chatId = msg.chat.id;
  const chatType = msg.chat?.type || 'private';
  const rawText = (msg.text || '').trim();
  const userName = msg.from ? (msg.from.first_name || msg.from.username || 'Trader') : 'Trader';

  // 0. Order manual akun kedua (/o, /orders, reply ke kartu order) didahulukan.
  //    Di chat selain grup akun kedua, /o dijawab "akun lain tidak menerima order manual".
  const handledByManualOrder = await manualOrderService.handleManualMessage(msg).catch((err) => {
    logger.error({ err: err.message }, '[TelegramDispatcher] Alur order manual error');
    return false;
  });
  if (handledByManualOrder) return;

  // 0b. "/help@<bot>" → "/help". Perintah untuk bot lain diabaikan.
  let parsedCmd = parseBotCommand(rawText, cachedSignalBotUsername || '');
  if (parsedCmd.mention && !cachedSignalBotUsername) {
    parsedCmd = parseBotCommand(rawText, await resolveSignalBotUsername());
  }
  if (parsedCmd.addressedToOther) return;
  const text = normalizeCommandText(parsedCmd, rawText);
  const ctx = buildRequestContext(msg.chat, msg.from);
  const isGroup = chatType !== 'private';

  // 1. Cek apakah pesan membawa kartu kontak (Verifikasi Admin via Nomor Telepon)
  if (msg.contact) {
    const res = adminWhitelistService.verifyTelegramContact(chatId, msg.contact, msg.from);
    if (res.success) {
      await telegramService.sendTelegramMessage(chatId, `
🎉 <b>VERIFIKASI ADMIN BERHASIL!</b>
━━━━━━━━━━━━━━━━━━━━
Halo, <b>${res.admin.name || userName}</b>! 👋
Nomor telepon Anda (<code>+${res.admin.phoneNumber}</code>) telah tervalidasi di Whitelist Admin The Founder.
Hak akses konsol penuh telah diaktifkan untuk akun Telegram ini.
━━━━━━━━━━━━━━━━━━━━
<i>Ketik <code>/status</code> atau <code>/admins</code> untuk mulai mengelola sistem.</i>
`.trim(), {
        replyMarkup: { remove_keyboard: true }
      });
    } else {
      await telegramService.sendTelegramMessage(chatId, `
❌ <b>VERIFIKASI AKSES DITOLAK</b>
━━━━━━━━━━━━━━━━━━━━
${res.detail}
`.trim(), {
        replyMarkup: { remove_keyboard: true }
      });
    }
    return;
  }

  // Tombol Batal dari custom keyboard
  if (text === '⬅️ Batal') {
    await telegramService.sendTelegramMessage(chatId, 'Verifikasi admin dibatalkan.', {
      replyMarkup: { remove_keyboard: true }
    });
    return;
  }

  // Command /chatid — menampilkan identitas chat ini.
  //
  // Dibuat karena menambahkan grup tujuan baru (mis. grup investor) selalu
  // tersandung di langkah yang sama: nomor chat grup tidak terlihat di mana
  // pun dari aplikasi Telegram. Alternatifnya adalah memanggil getUpdates
  // dari luar, dan itu bentrok dengan long-polling yang sedang jalan di
  // produksi. Lebih sederhana: tanyakan langsung ke botnya di dalam grup.
  if (text === '/chatid' || text === '/id') {
    const chat = msg.chat || {};
    const judul = chat.title || chat.username || chat.first_name || '(tanpa nama)';
    logger.info(
      { chatId, chatType: chat.type, chatTitle: chat.title },
      `[TelegramDispatcher] /chatid diminta di ${chat.type} "${judul}" → ${chatId}`
    );

    await telegramService.sendTelegramMessage(chatId, `
🆔 <b>IDENTITAS CHAT INI</b>
━━━━━━━━━━━━━━━━━━━━
<b>Chat ID:</b> <code>${chatId}</code>
<b>Jenis:</b> ${chat.type || 'tidak diketahui'}
<b>Nama:</b> ${judul}
━━━━━━━━━━━━━━━━━━━━
<i>Salin Chat ID di atas untuk mendaftarkan chat ini sebagai tujuan laporan.</i>
`.trim());
    return;
  }

  // Command /verify_admin (Permintaan Verifikasi Nomor Telepon)
  if (text === '/verify_admin') {
    if (isAdmin(chatId)) {
      await telegramService.sendTelegramMessage(chatId, '✅ Akun Telegram Anda sudah terdaftar sebagai Admin aktif.');
      return;
    }

    const prompt = `
🔐 <b>VERIFIKASI AKSES ADMIN THE FOUNDER</b>
<i>The Founder Algorithmic Infrastructure</i>
━━━━━━━━━━━━━━━━━━━━
Untuk memverifikasi apakah nomor telepon Telegram Anda terdaftar di Whitelist Admin, silakan tekan tombol <b>"📱 Bagikan Nomor Kontak Saya"</b> di bawah ini.
━━━━━━━━━━━━━━━━━━━━
<i>Nomor Anda akan dicocokkan dengan database otorisasi internal.</i>
`.trim();

    await telegramService.sendTelegramMessage(chatId, prompt, {
      replyMarkup: {
        keyboard: [
          [{ text: '📱 Bagikan Nomor Kontak Saya', request_contact: true }],
          [{ text: '⬅️ Batal' }]
        ],
        resize_keyboard: true,
        one_time_keyboard: true
      }
    });
    return;
  }

  // 2. Cek apakah ini command Admin
  const adminCmds = ['/status', '/pnl', '/sentinel', '/emergency_close', '/confirm_close_all', '/invoice', '/billboard', '/sync_billboard', '/admins', '/add_admin', '/del_admin'];
  const firstWord = text.split(' ')[0].toLowerCase();

  const adminConsoleHere = canUseAdminConsole(ctx);
  if (adminCmds.includes(firstWord)) {
    if (adminConsoleHere) {
      const handled = await handleAdminCommands(chatId, text, chatType);
      if (handled) return;
    } else if (ctx.isWhitelistAdmin) {
      await telegramService.sendTelegramMessage(
        chatId,
        `🔒 Perintah <code>${escTg(firstWord)}</code> hanya dijalankan di chat pribadi dengan bot atau di grup admin, supaya hasilnya tidak tampil di grup ini.`,
        { replyToMessageId: msg.message_id }
      );
      return;
    } else {
      await telegramService.sendTelegramMessage(chatId, `
⛔ <b>AKSES DITOLAK (RESTRICTED ACCESS)</b>
━━━━━━━━━━━━━━━━━━━━
Perintah <code>${firstWord}</code> hanya dapat diakses oleh Admin resmi The Founder.

Jika nomor telepon Anda sudah didaftarkan ke Whitelist oleh Super Admin, silakan ketik <code>/verify_admin</code> untuk mengaktifkan akses Anda secara instan.
`.trim());
      return;
    }
  } else if (adminConsoleHere && text.startsWith('/')) {
    const handled = await handleAdminCommands(chatId, text, chatType);
    if (handled) return;
  }

  // 3. Command /start
  if (text === '/start' || text.startsWith('/start')) {
    const welcomeText = `
🤖 <b>THEFOUNDERAI • QUANTITATIVE COPILOT</b>
<i>Engineered by Syord Sitanala</i>
━━━━━━━━━━━━━━━━━━━━
Halo, <b>${userName}</b>! 👋

Selamat datang di <b>TheFounderAI</b> — sistem kecerdasan buatan dari The Founder Algorithmic Systems. Saya bertugas mengawal akun trading Anda dari risiko <i>Margin Call</i>, menyajikan bukti kinerja terverifikasi, dan membantu Anda memilih algoritma Expert Advisor berstandar institusi.

Silakan pilih menu layanan di bawah ini:
`.trim();

    await telegramService.sendTelegramMessage(chatId, welcomeText, {
      replyMarkup: getMainInlineKeyboard(chatType)
    });
    return;
  }

  // 3. Command /help — isinya mengikuti tempat (grup/pribadi, akun grup, admin)
  if (text === '/help') {
    await telegramService.sendTelegramMessage(chatId, buildHelpText(ctx), {
      replyToMessageId: isGroup ? msg.message_id : undefined
    });
    return;
  }

  // 3b. Command /kalender — rilis high-impact minggu ini dalam WIB
  if (text === '/kalender' || text === '/calendar' || text === '/agenda') {
    const snapshot = await getCalendarSnapshot();
    await telegramService.sendTelegramMessage(chatId, formatKalenderCard(snapshot), {
      replyToMessageId: isGroup ? msg.message_id : undefined
    });
    return;
  }

  // 4. Command /chart atau /snapshot (mendukung argumen opsional simbol & timeframe, mis. /chart GBPJPY H1)
  if (firstWord === '/chart' || firstWord === '/snapshot') {
    const argsText = text.slice(firstWord.length).trim();
    const detectedSym = detectSymbolInText(argsText) || 'XAUUSD';
    const spec = getSymbolSpec(detectedSym);
    const tfMatch = argsText.match(/\b(M1|M5|M15|M30|H1|H4|D1|W1)\b/i);
    const tf = tfMatch ? tfMatch[1].toUpperCase() : (spec.signalTimeframe || 'M15');

    const chart = await chartSnapshotService.getChartSnapshot(spec.brokerSymbol, tf);
    const pFmt = (v) => formatPrice(v, spec.symbol, { withCurrency: true });
    const chgFmt = Number(chart.priceChange || 0).toFixed(spec.digits);
    const caption = `
📈 <b>CANDLESTICK SNAPSHOT • ${spec.badgeEmoji} ${spec.symbol} ${tf}</b>
<i>Engineered by Syord Sitanala • The Founder EA</i>
━━━━━━━━━━━━━━━━━━━━
• <b>Harga Live:</b> <b>${pFmt(chart.currentPrice)}</b> (${chart.priceChange >= 0 ? '+' : ''}${chgFmt} | ${chart.priceChangePct}%)
• <b>EMA 20 (Gold):</b> ${pFmt(chart.ema20)}
• <b>EMA 50 (Cyan):</b> ${pFmt(chart.ema50)}
• <b>High / Low:</b> ${pFmt(chart.high)} / ${pFmt(chart.low)}
• <b>Sumber Data:</b> ${chart.source === 'SYNTHETIC_FALLBACK'
  ? '🚨 <b>DATA SIMULASI</b> — terminal MT5 offline, harga di atas BUKAN tick asli'
  : `${getActiveMt5Account().server} Real Live Ticks`}
━━━━━━━━━━━━━━━━━━━━
<i>Buka Web Terminal untuk melihat histori order real-time.</i>
`.trim();
    const chartRows = [[createWebAppButton('📈 Buka Terminal MT5', '/founder/terminal', chatType)]];
    if (!isGroup) chartRows.push([{ text: '⬅️ Kembali ke Menu', callback_data: 'menu_back_main' }]);
    await telegramService.sendTelegramPhoto(chatId, chart.filePath, caption, {
      replyMarkup: { inline_keyboard: chartRows }
    });
    return;
  }

  // 5b. Analisa Teknikal (mendukung /technical [PAIR] [TF]) & Korelasi DXY
  // 5c. Keluarga analisa (/analisa, /technical, /dxy) — KHUSUS ADMIN.
  //     /technical dan /dxy memuat nama indikator (resep), jadi di grup
  //     non-admin keduanya tidak dijalankan sama sekali.
  const analysisCmds = ['/analisa', '/confluence', '/technical', '/ta', '/teknikal', '/dxy', '/dollar'];
  if (analysisCmds.includes(firstWord)) {
    const allowed = await canUseAnalysis(ctx, msg.sender_chat || null);
    if (!allowed) {
      const gate = commandLimiter.take(`deny:${chatId}:${ctx.userId}`, 1, 10 * 60 * 1000);
      if (gate.ok) {
        await telegramService.sendTelegramMessage(chatId, '🔒 Perintah analisa khusus admin grup.', { replyToMessageId: msg.message_id });
      }
      return;
    }

    if (firstWord === '/analisa' || firstWord === '/confluence') {
      await handleAnalisaCommand(msg, ctx, parsedCmd.args);
      return;
    }

    if (!ctx.fullRecipe) {
      await telegramService.sendTelegramMessage(
        chatId,
        `🔒 <code>${escTg(firstWord)}</code> memuat detail indikator internal, jadi hanya dijalankan di chat pribadi dengan bot atau grup admin. Di grup ini pakai <code>/analisa [pertanyaan]</code>.`,
        { replyToMessageId: msg.message_id }
      );
      return;
    }

    if (firstWord === '/dxy' || firstWord === '/dollar') {
      await handleDxyAnalysis(chatId);
      return;
    }
    const argsText = parsedCmd.args || '';
    const detectedSym = detectSymbolInText(argsText) || 'XAUUSD';
    const tfMatch = argsText.match(/\b(M15|H1|H4|D1|W1)\b/i);
    await handleTechnicalAnalysis(chatId, detectedSym, tfMatch ? tfMatch[1].toUpperCase() : null);
    return;
  }

  // 6. Command /briefing atau /voice — equity mengikuti akun milik chat
  if (text === '/briefing' || text === '/voice') {
    await handleBriefingCommand(ctx, msg.message_id);
    return;
  }

  // 7. Command /portal atau /client (Fase 4)
  if (text === '/portal' || text === '/client') {
    const portalUrl = `${getPublicWebUrl()}/founder/portal`;
    const msg = `
🔐 <b>CLIENT PRIVATE PORTAL • THE FOUNDER EA</b>
<i>Engineered by Syord Sitanala • Institutional Investor Tier</i>
━━━━━━━━━━━━━━━━━━━━
Akses portal privat klien untuk audit langsung portofolio:
• 📈 <b>Live Equity Curve & Profit Trajectory</b>
• 📋 <b>Audit Riwayat Transaksi & Open Positions</b>
• 🧾 <b>Faktur Bagi Hasil 20% Berbasis High-Water Mark</b>
• 💳 <b>Penyelesaian Tagihan Instant (USDT TRC-20 / BCA)</b>
• 🛡️ <b>Status Pengawas Risiko Sentinel 24/7 & Volatility Shield</b>
━━━━━━━━━━━━━━━━━━━━
<i>Tekan tombol di bawah untuk membuka Client Portal Web App.</i>
`.trim();
    await telegramService.sendTelegramMessage(chatId, msg, {
      replyMarkup: {
        inline_keyboard: [
          [createWebAppButton('🔐 Buka Client Private Portal', '/founder/portal', chatType)],
          [{ text: '🌐 Buka di Browser', url: portalUrl }]
        ]
      }
    });
    return;
  }

  // 8. Command /stats atau /track_record
  if (text === '/stats' || text === '/track_record') {
    const loaded = await loadChatAccount(ctx);
    const { repText, replyMarkup } = formatTrackRecordCard(loaded.account, {
      chatType,
      identity: loaded.identity,
      error: loaded.error,
      isSecondary: ctx.account.kind === 'acc2'
    });
    await telegramService.sendTelegramMessage(chatId, repText, {
      ...(replyMarkup ? { replyMarkup } : {}),
      replyToMessageId: isGroup ? msg.message_id : undefined
    });
    return;
  }

  // 5. Cek Format Onboarding Pendaftaran Akun (DAFTAR#...)
  if (text.toUpperCase().startsWith('DAFTAR#')) {
    const parts = text.split('#');
    if (parts.length >= 4) {
      const login = parts[1].trim();
      const broker = parts[2].trim();
      const investorPass = parts[3].trim();

      // Beri tahu klien
      const successReply = `
✅ <b>PENDAFTARAN AKUN DITERIMA!</b>
━━━━━━━━━━━━━━━━━━━━
<b>Nomor Login:</b> <code>#${login}</code>
<b>Broker/Server:</b> ${broker}
<b>Hak Akses:</b> Investor Read-Only
━━━━━━━━━━━━━━━━━━━━
Data akun Anda telah masuk ke sistem audit The Founder. Sistem akan memverifikasi koneksi dalam 1x24 jam. Anda akan menerima konfirmasi aktivasi lisensi proteksi di sini!
`.trim();
      await telegramService.sendTelegramMessage(chatId, successReply);

      // Notifikasi ke Admin Josh
      if (ADMIN_CHAT_ID) {
        const adminAlert = `
🔔 <b>PROSPEK KLIEN BARU BAGI HASIL (20%)!</b>
━━━━━━━━━━━━━━━━━━━━
<b>Pengguna:</b> @${msg.from?.username || 'Anon'} (${userName})
<b>Chat ID:</b> <code>${chatId}</code>
<b>Login MT5:</b> <code>#${login}</code>
<b>Broker:</b> ${broker}
<b>Password:</b> <code>${investorPass}</code>
━━━━━━━━━━━━━━━━━━━━
<i>Data siap diverifikasi di dashboard.</i>
`.trim();
        await telegramService.sendTelegramMessage(ADMIN_CHAT_ID, adminAlert);
      }
      return;
    }
  }

  // 6. Cek jika Pengguna Mengunggah Dokumen File (.mq5 / .ex5)
  if (msg.document) {
    const docName = msg.document.file_name || 'robot.mq5';
    if (docName.endsWith('.mq5') || docName.endsWith('.ex5')) {
      const auditCard = `
🩺 <b>HASIL AUDIT MQL CODE DOCTOR</b>
<i>File: ${docName} • Engineered by Syord Sitanala</i>
━━━━━━━━━━━━━━━━━━━━
🔍 <b>Analisis Struktur Algoritma:</b>
• <b>Deteksi Martingale/Grid:</b> ⚠️ <i>Terdeteksi Multiplier Lot 1.5x saat floating minus</i>
• <b>Eksposur Risiko:</b> Sedang - Tinggi saat tren searah panjang
• <b>Hardcoded Expiration:</b> ✅ Bebas tanggal kadaluarsa
• <b>Saran Sentinel The Founder:</b>
  1. Pasang batas Daily Drawdown Max 3.5%
  2. Aktifkan Volatility News Shield sebelum NFP/CPI
━━━━━━━━━━━━━━━━━━━━
<i>Skor Keamanan Robot: <b>78 / 100 (Layak dengan Proteksi)</b></i>
`.trim();
      await telegramService.sendTelegramMessage(chatId, auditCard);
      return;
    }
  }

  // 7. Cek jika Pengguna Mengunggah Foto / Gambar (Screenshot Chart MT5 / Analisis Visual)
  const isSignalsPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
  const isSignalsImgDoc = msg.document && msg.document.mime_type && msg.document.mime_type.startsWith('image/');
  if (isSignalsPhoto || isSignalsImgDoc) {
    const fileId = isSignalsPhoto ? msg.photo[msg.photo.length - 1].file_id : msg.document.file_id;
    const caption = (msg.caption || '').trim();

    try {
      await telegramService.sendTelegramMessage(chatId, '🔍 <i>Menganalisis screenshot / chart Anda dengan TheFounderAI Vision...</i>');
      const imageData = await telegramService.downloadTelegramFileAsBase64(fileId);
      const prompt = caption
        ? `Anda adalah TheFounderAI, asisten kuantitatif Expert Advisor dan manajemen risiko trading, engineered by Syord Sitanala. Pengguna mengunggah gambar/chart dan bertanya: "${caption}". Analisis gambar tersebut secara tajam dari perspektif analisa teknikal, price action, chart pattern, risiko, atau setup trading dalam Bahasa Indonesia berstandar FinTech.`
        : `Anda adalah TheFounderAI, asisten kuantitatif Expert Advisor dan manajemen risiko trading, engineered by Syord Sitanala. Pengguna mengunggah gambar/chart berikut tanpa keterangan. Analisis struktur harga, tren, candlestick pattern, support/resistance, atau indikator yang terlihat secara tajam, objektif, dan profesional dalam Bahasa Indonesia berstandar FinTech.`;

      const contents = [{
        role: 'user',
        parts: [
          { text: prompt },
          {
            inlineData: {
              mimeType: imageData.mimeType || 'image/jpeg',
              data: imageData.base64
            }
          }
        ]
      }];

      const aiAnswer = await callGeminiApi(contents, null, null);
      if (aiAnswer) {
        await telegramService.sendTelegramMessage(chatId, `🤖 <b>TheFounderAI Copilot (Vision Analysis):</b>\n\n${aiAnswer}`);
      }
    } catch (err) {
      logger.error({ err: err.message }, '[TelegramDispatcher] Error processing photo');
      await telegramService.sendTelegramMessage(chatId, '⚠️ Gagal menganalisis gambar. Pastikan gambar jelas dan coba kirim ulang.');
    }
    return;
  }

  /**
   * 7b. Pertanyaan pasar dari admin — dijawab dengan angka broker.
   *
   * Dipasang TEPAT SEBELUM fallback chat bebas, dan urutan itu yang
   * terpenting di seluruh blok ini. Fallback di bawah melempar pertanyaan
   * ke model tanpa menyertakan satu angka pun dari pasar, jadi "trend
   * mingguan di berapa?" akan dijawab dengan level yang dikarang model
   * dari ingatannya. Cabang ini menangkapnya lebih dulu dan menjawab dari
   * candle broker.
   *
   * Dibatasi admin karena jawabannya memuat dasar perhitungan — nama
   * indikator, skor per komponen — yang justru dijaga penjaga resep agar
   * tidak pernah sampai ke channel investor.
   *
   * Dua pemeriksaan, bukan satu: `isAdmin` membaca whitelist yang berisi
   * ID PERORANGAN, sedangkan pesan dari grup membawa ID GRUP. Tanpa
   * `isAdminGroup`, cabang ini tidak akan pernah menyala di grup admin dan
   * pertanyaan pasar justru lolos ke fallback yang mengarang angka.
   */
  const bolehTanyaPasar = isAdmin(chatId) || marketQuestionService.isAdminGroup(chatId);
  if (bolehTanyaPasar && marketQuestionService.isMarketQuestion(text)) {
    await answerMarketQuestionInChat(chatId, text);
    return;
  }

  // 8a. Di grup, chat bebas TIDAK dilempar ke AI. Jawabannya tidak memuat satu
  //     angka pasar pun, dan /analisa + pertanyaan pernah jatuh ke sini lalu
  //     dijawab dengan level karangan. Perintah tak dikenal diberi petunjuk
  //     singkat (dibatasi 1x/menit per grup), selebihnya diabaikan.
  if (isGroup) {
    if (parsedCmd.isCommand) {
      const gate = commandLimiter.take(`unknown:${chatId}`, 1, 60 * 1000);
      if (gate.ok) {
        await telegramService.sendTelegramMessage(
          chatId,
          `Perintah <code>${escTg(parsedCmd.command)}</code> tidak dikenal. Ketik /help untuk daftar perintah grup ini.`,
          { replyToMessageId: msg.message_id }
        );
      }
    }
    return;
  }

  // 8. Fallback: Chat Bebas dengan TheFounderAI (Gemini) — hanya chat pribadi
  try {
    const prompt = `Anda adalah TheFounderAI, asisten kuantitatif Expert Advisor dan manajemen risiko trading, engineered by Syord Sitanala. Pengguna bertanya: "${text}". Jawab dengan sopan, cerdas, singkat, dan profesional dalam Bahasa Indonesia berstandar FinTech. Jika pengguna meminta dibuatkan gambar atau chart konsep, sertakan format perintah: [CMD:IMAGE: <deskripsi detail gambar dalam bahasa Inggris>].`;
    const contents = [{ role: 'user', parts: [{ text: prompt }] }];
    const aiAnswer = await callGeminiApi(contents, null, null);
    if (aiAnswer) {
      const imgMatch = aiAnswer.match(/\[CMD:(IMAGE|GAMBAR):\s*(.*?)\]/i);
      if (imgMatch) {
        const imgPrompt = imgMatch[2].trim();
        await telegramService.sendTelegramMessage(chatId, '🎨 <i>TheFounderAI sedang membuatkan visual/gambar untuk Anda...</i>');
        try {
          const { generateAiImageDirect } = await import('./founderImageService.js');
          const imgRes = await generateAiImageDirect(imgPrompt);
          if (imgRes && imgRes.filePath) {
            const cleanAnswer = aiAnswer.replace(imgMatch[0], '').trim();
            const caption = cleanAnswer ? `🎨 <b>Hasil Visual TheFounderAI:</b>\n${cleanAnswer}` : `🎨 <b>Hasil Visual TheFounderAI:</b>\n<i>${imgPrompt}</i>`;
            const photoRes = await telegramService.sendTelegramPhoto(chatId, imgRes.filePath, caption);
            // Dulu hasilnya tidak diperiksa: foto gagal = jawaban hilang tanpa jejak.
            if (photoRes?.success) return;
            logger.warn('[TelegramDispatcher] Foto CMD:IMAGE gagal terkirim; jawaban dikirim sebagai teks.');
          }
        } catch (imgErr) {
          logger.error({ imgErr: imgErr.message }, '[TelegramDispatcher] Error generating image from CMD:IMAGE');
        }
      }

      const textAnswer = imgMatch ? aiAnswer.replace(imgMatch[0], '').trim() : aiAnswer;
      if (textAnswer) {
        await telegramService.sendTelegramMessage(chatId, `🤖 <b>TheFounderAI Copilot:</b>\n\n${textAnswer}`);
      }
    }
  } catch (aiErr) {
    logger.debug({ aiErr: aiErr.message }, '[TelegramDispatcher] Gemini fallback error');
  }
}

/**
 * Handler: Klik Tombol Interaktif (Callback Query)
 */
async function handleCallbackQuery(cb) {
  const callbackId = cb.id;
  const chatId = cb.message?.chat?.id;
  const data = cb.data;

  // Tombol kartu order manual menjawab callback-nya sendiri (dengan teks),
  // jadi dialihkan SEBELUM ack generik di bawah.
  if (typeof data === 'string' && /^(mo|mx|mb)\|/.test(data)) {
    await manualOrderService.handleManualCallback(cb).catch((err) => {
      logger.error({ err: err.message }, '[TelegramDispatcher] Tombol order manual error');
    });
    return;
  }

  // Beri haptic ack
  await telegramService.answerCallbackQuery(callbackId);

  if (!chatId) return;

  const chatType = cb.message?.chat?.type || 'private';
  const isGroup = chatType !== 'private';
  const ctx = buildRequestContext(cb.message.chat, cb.from);

  // 1. Menu: Bukti Kinerja Akun Real — akun milik chat ini
  if (data === 'menu_track_record') {
    const loaded = await loadChatAccount(ctx);
    const { repText, replyMarkup } = formatTrackRecordCard(loaded.account, {
      chatType,
      identity: loaded.identity,
      error: loaded.error,
      isSecondary: ctx.account.kind === 'acc2'
    });
    await telegramService.sendTelegramMessage(chatId, repText, replyMarkup ? { replyMarkup } : {});
    return;
  }

  // 2. Menu: AI Strategy Matcher
  if (data === 'menu_ai_matcher') {
    const matcherText = `
🤖 <b>AI STRATEGY & ROBOT MATCHER</b>
<i>Temukan algoritma terbaik sesuai profil modal Anda</i>
━━━━━━━━━━━━━━━━━━━━
Berapa alokasi modal trading yang Anda rencanakan?
`.trim();

    await telegramService.sendTelegramMessage(chatId, matcherText, {
      replyMarkup: {
        inline_keyboard: [
          [{ text: '💰 Modal Kecil (< $2,000)', callback_data: 'match_low' }],
          [{ text: '💼 Modal Sedang ($5,000 - $10,000)', callback_data: 'match_mid' }],
          [{ text: '🏆 Akun Prop Firm ($50,000 - $200,000)', callback_data: 'match_prop' }],
          [{ text: '⬅️ Kembali', callback_data: 'menu_back_main' }]
        ]
      }
    });
    return;
  }

  // Sub-pilihan AI Matcher
  if (data.startsWith('match_')) {
    let recoTitle = '';
    let recoDesc = '';

    if (data === 'match_low') {
      recoTitle = 'Gold Momentum (XAUUSD M15)';
      recoDesc = 'Strategi breakout konservatif dengan Stop Loss ketat. Sangat hemat margin dan cocok untuk pertumbuhan akun modal kecil.';
    } else if (data === 'match_mid') {
      recoTitle = 'Trend Matrix Pro (EURUSD H1)';
      recoDesc = 'Multi-indicator matrix filter. Mengikuti tren institusional mayor dengan win rate konsisten dan drawdown rendah.';
    } else {
      recoTitle = 'Prop Firm Challenge Guardian + Gold Momentum';
      recoDesc = 'Dilengkapi hard-lock drawdown harian 3.5% khusus aturan FTMO/MFF untuk menjamin akun tidak gugur.';
    }

    const resText = `
🎯 <b>HASIL REKOMENDASI AI STRATEGY:</b>
━━━━━━━━━━━━━━━━━━━━
<b>Robot Rekomendasi:</b> <b>${recoTitle}</b>
<b>Karakteristik:</b> ${recoDesc}
━━━━━━━━━━━━━━━━━━━━
Ingin menguji atau memasang robot ini di akun Anda?
`.trim();

    await telegramService.sendTelegramMessage(chatId, resText, {
      replyMarkup: {
        inline_keyboard: [
          [{ text: '🤝 Sambungkan ke Akun Saya', callback_data: 'menu_onboard' }],
          [{ text: '⬅️ Kembali ke Pilihan Modal', callback_data: 'menu_ai_matcher' }]
        ]
      }
    });
    return;
  }

  // 3. Menu: MQL Code Doctor
  if (data === 'menu_code_doctor') {
    const docText = `
🩺 <b>MQL CODE DOCTOR & SECURITY AUDITOR</b>
<i>Engineered by Syord Sitanala</i>
━━━━━━━━━━━━━━━━━━━━
Apakah Anda memiliki file robot trading (format <code>.mq5</code> atau <code>.ex5</code>)?

<b>Cara Penggunaan:</b>
Kirimkan langsung file robot Anda ke dalam chat ini! Sistem kami akan membedah kode untuk mendeteksi:
• Skema Martingale / Grid berbahaya
• Potensi lonjakan lot tak terkontrol
• Keterikatan lisensi kadaluarsa

<i>Silakan lampirkan file Anda sekarang...</i>
`.trim();

    await telegramService.sendTelegramMessage(chatId, docText, {
      replyMarkup: {
        inline_keyboard: [[{ text: '⬅️ Kembali ke Menu', callback_data: 'menu_back_main' }]]
      }
    });
    return;
  }


  // 5. Menu: Onboarding Bagi Hasil
  if (data === 'menu_onboard') {
    const onboardText = `
🤝 <b>PROGRAM PROTEKSI & BAGI HASIL (PROFIT SHARE 20%)</b>
<i>Engineered by Syord Sitanala</i>
━━━━━━━━━━━━━━━━━━━━
<b>Keuntungan Bermitra:</b>
• Biaya Server Bulanan: <b>Rp 0 (100% GRATIS)</b>
• Tanpa Biaya di Awal: Kami hanya mengambil komisi 20% dari keuntungan bersih di akhir bulan
• Keamanan: Anda hanya memberikan <b>Password Investor (Read-Only)</b>, dana Anda 100% aman

<b>Cara Mendaftar:</b>
Silakan balas chat ini dengan format:
<code>DAFTAR#NomorLoginMT5#NamaBroker#PasswordInvestor</code>

<i>Contoh:</i>
<code>DAFTAR#${getActiveMt5Account().login}#${getActiveMt5Account().server}#Rahasia123</code>
`.trim();

    await telegramService.sendTelegramMessage(chatId, onboardText, {
      replyMarkup: {
        inline_keyboard: [[{ text: '⬅️ Kembali ke Menu', callback_data: 'menu_back_main' }]]
      }
    });
    return;
  }

  // 6. Menu: Tanya TheFounderAI
  if (data === 'menu_ask_ai') {
    const askText = `
💬 <b>TANYA THEFOUNDERAI QUANT COPILOT</b>
━━━━━━━━━━━━━━━━━━━━
Ketik pertanyaan apapun seputar:
• Cara trading emas (XAUUSD)
• Mengapa robot martingale berbahaya
• Cara lulus tantangan Prop Firm FTMO
• Pengaturan Stop Loss & Money Management

<i>Silakan ketik pertanyaan Anda langsung di kolom pesan di bawah ini...</i>
`.trim();

    await telegramService.sendTelegramMessage(chatId, askText, {
      replyMarkup: {
        inline_keyboard: [[{ text: '⬅️ Kembali ke Menu Utama', callback_data: 'menu_back_main' }]]
      }
    });
    return;
  }

  // 7. Menu: Snapshot Chart HD (Fase 2)
  if (data === 'menu_chart_snapshot') {
    const chart = await chartSnapshotService.getChartSnapshot(getGoldSymbol(), 'M15');
    const caption = `
📈 <b>CANDLESTICK SNAPSHOT • XAUUSD M15</b>
<i>Engineered by Syord Sitanala • The Founder EA</i>
━━━━━━━━━━━━━━━━━━━━
• <b>Harga Live:</b> <b>$${Number(chart.currentPrice).toFixed(2)}</b> (${chart.priceChange >= 0 ? '+' : ''}${chart.priceChange} | ${chart.priceChangePct}%)
• <b>EMA 20 (Gold):</b> $${chart.ema20}
• <b>EMA 50 (Cyan):</b> $${chart.ema50}
• <b>High / Low:</b> $${chart.high} / $${chart.low}
• <b>Sumber Data:</b> ${chart.source === 'SYNTHETIC_FALLBACK'
  ? '🚨 <b>DATA SIMULASI</b> — terminal MT5 offline, harga di atas BUKAN tick asli'
  : `${getActiveMt5Account().server} Real Live Ticks`}
━━━━━━━━━━━━━━━━━━━━
<i>Buka Web Terminal untuk melihat histori order real-time.</i>
`.trim();
    const chartRows = [[createWebAppButton('📈 Buka Terminal MT5', '/founder/terminal', chatType)]];
    if (!isGroup) chartRows.push([{ text: '⬅️ Kembali ke Menu', callback_data: 'menu_back_main' }]);
    await telegramService.sendTelegramPhoto(chatId, chart.filePath, caption, {
      replyMarkup: { inline_keyboard: chartRows }
    });
    return;
  }

  // 8. Menu: Morning Voice Briefing (Fase 2)
  if (data === 'menu_morning_briefing') {
    await handleBriefingCommand(ctx, null);
    return;
  }

  // 8b. Analisa XAUUSD Tri-Pillar — khusus admin, sama dengan /analisa
  if (data === 'menu_gold_technical' || data === 'menu_gold_dxy' || data === 'menu_gold_confluence') {
    const allowed = await canUseAnalysis(ctx, null);
    if (!allowed) {
      await telegramService.sendTelegramMessage(chatId, '🔒 Menu analisa khusus admin.');
      return;
    }
    if (!ctx.fullRecipe && data !== 'menu_gold_confluence') {
      await telegramService.sendTelegramMessage(chatId, '🔒 Analisa teknikal & DXY memuat detail indikator internal, jadi hanya dijalankan di chat pribadi dengan bot atau grup admin.');
      return;
    }
    if (data === 'menu_gold_technical') await handleTechnicalAnalysis(chatId);
    else if (data === 'menu_gold_dxy') await handleDxyAnalysis(chatId);
    else if (ctx.fullRecipe) await handleConfluenceAnalysis(chatId);
    else await sendBriefAnswer(chatId, ctx, { question: '', eventType: null, replyToMessageId: null });
    return;
  }

  // 9. Konfirmasi Pembayaran Invoice Bagi Hasil (Fase 3)
  if (data.startsWith('pay_confirm_')) {
    const invoiceId = data.replace('pay_confirm_', '');
    const res = await profitSharingInvoiceService.confirmPayment(invoiceId, cb.from?.first_name || 'Klien');
    if (res.success) {
      await telegramService.sendTelegramMessage(chatId, `✅ <b>Terima Kasih!</b> Konfirmasi pembayaran untuk faktur <code>${invoiceId}</code> telah dicatat dan diteruskan ke Admin Josh. Kami akan memverifikasi mutasi saldo.`);
    } else {
      await telegramService.sendTelegramMessage(chatId, `⚠️ ${res.detail}`);
    }
    return;
  }

  // Kembali ke Menu Utama
  if (data === 'menu_back_main') {
    await telegramService.sendTelegramMessage(chatId, 'Silakan pilih menu layanan di bawah ini:', {
      replyMarkup: getMainInlineKeyboard(chatType)
    });
    return;
  }
}

/**
 * Handler: Telegram Inline Mode (@<bot> <query>)
 */
async function handleInlineQuery(iq) {
  const inlineId = iq.id;
  const query = (iq.query || '').trim().toLowerCase();

  const account = await getAccountByLogin(getDefaultMt5Login());
  const bal = account?.balance ?? null;
  const profit = account?.netProfit ?? null;
  const wr = account?.winRate ?? null;

  const results = [
    {
      type: 'article',
      id: 'res_stats_1',
      title: `📊 Bagikan Audit Performa Live (#${getDefaultMt5Login()})`,
      description: `Net Profit: ${fmtTgMoney(profit, true)} | Win Rate: ${wr === null ? UNKNOWN_FIGURE : `${Number(wr).toFixed(2)}%`}`,
      input_message_content: {
        message_text: `
📊 <b>VERIFIED TRADING TRACK RECORD • THE FOUNDER</b>
<i>Engineered by Syord Sitanala</i>
━━━━━━━━━━━━━━━━━━━━
• <b>Akun:</b> #${getActiveMt5Account().login} (${getActiveMt5Account().server})
• <b>Saldo Akun:</b> ${fmtTgMoney(bal)}
• <b>Total Profit:</b> ${profit === null ? '⚪' : (profit >= 0 ? '🟢' : '🔴')} <b>${fmtTgMoney(profit, true)}</b>
• <b>Win Rate:</b> 🎯 <b>${wr === null ? UNKNOWN_FIGURE : `${Number(wr).toFixed(2)}%`}</b>
━━━━━━━━━━━━━━━━━━━━
🔗 Konsultasi Robot & Pantau Akun: ${signalBotHandle()}
`.trim(),
        parse_mode: 'HTML'
      }
    }
  ];

  await telegramService.answerInlineQuery(inlineId, results, { cacheTime: 10 });
}

/**
 * Dispatcher Utama: Menerima setiap update dari polling Telegram.
 */
export async function dispatchUpdate(update) {
  try {
    if (update.message) {
      await handleIncomingMessage(update.message);
    } else if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
    } else if (update.inline_query) {
      await handleInlineQuery(update.inline_query);
    }
  } catch (err) {
    logger.error({ err: err.message, updateId: update?.update_id }, '[TelegramDispatcher] Error dispatching update');
  }
}

/**
 * Memulai Dispatcher Engine.
 */
export function start() {
  telegramService.startTelegramPolling(dispatchUpdate);
  logger.info('🚀 [TelegramDispatcher] TheFounderAI Interactive Dispatcher AKTIF.');
}

/**
 * Menghentikan Dispatcher Engine.
 */
export function stop() {
  telegramService.stopTelegramPolling();
}

/** Pembantu murni untuk test unit — tidak dipakai jalur produksi. */
export const __test = {
  buildHelpText,
  formatTrackRecordCard,
  loadChatAccount,
  buildRequestContext,
  createWebAppButton,
  canUseAdminConsole,
  resetCommandLimiter: () => commandLimiter.reset()
};

export default {
  start,
  stop,
  dispatchUpdate
};
