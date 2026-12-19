/**
 * ============================================================
 * telegramService.js — Official Telegram Bot API Driver
 * ============================================================
 * Driver resmi untuk berinteraksi dengan Telegram Bot API.
 * Mendukung pengiriman pesan teks HTML (formatting finansial),
 * inspeksi updates (auto-detect Chat ID), dan verifikasi bot info.
 * ============================================================
 */

import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { getSecrets, getPublicWebUrl, DEFAULT_PUBLIC_URL } from '../config/appConfig.js';
import logger from '../utils/logger.js';

const TELEGRAM_API_BASE = 'https://api.telegram.org';

/**
 * Field ringkas untuk mencatat kegagalan panggilan Telegram.
 *
 * Objek error axios TIDAK BOLEH dicatat utuh: `config.url` memuat token bot
 * (`/bot<token>/sendMessage`). Insiden 9 Des 2026 — token TimmySignalsBot
 * tercetak di Cloud Logging lewat `logger.error({ err, ... })`. Logger kini
 * juga menyensor, tapi file ini tidak bergantung pada itu.
 *
 * @param {*} err
 * @returns {{ errMsg: string, status: number|null, code: string|null }}
 */
function errorLogFields(err) {
  return {
    errMsg: String(err?.response?.data?.description || err?.message || err || 'unknown error'),
    status: err?.response?.status ?? null,
    code: err?.code ?? null
  };
}

/**
 * `reply_parameters` untuk membalas pesan tertentu. `allow_sending_without_reply`
 * membuat pesan tetap terkirim bila pesan yang dibalas sudah dihapus (atau
 * id-nya tidak berlaku lagi setelah grup di-upgrade menjadi supergroup).
 *
 * @param {number|string|null|undefined} messageId
 * @returns {{ message_id: number, allow_sending_without_reply: true }|null}
 */
function buildReplyParameters(messageId) {
  const id = Number(messageId);
  if (!Number.isInteger(id) || id <= 0) return null;
  return { message_id: id, allow_sending_without_reply: true };
}

/** Batas panjang caption media Telegram (karakter terlihat setelah parsing entity). */
export const TELEGRAM_CAPTION_LIMIT = 1024;
/** Batas panjang pesan teks Telegram. */
const TELEGRAM_TEXT_LIMIT = 4096;

const HTML_ENTITY_RE = /&(?:#\d+|#x[0-9a-f]+|[a-z]+);/gi;

function stripHtmlTags(text) {
  return String(text || '').replace(/<[^>]*>/g, '');
}

/**
 * Panjang caption yang dihitung Telegram: tag HTML dibuang dan setiap entity
 * (&amp;, &lt;, &#39;) dihitung satu karakter. Dihitung dalam unit UTF-16
 * (emoji = 2), sengaja konservatif.
 *
 * @param {string} caption
 * @param {string|null} parseMode
 * @returns {number}
 */
export function visibleCaptionLength(caption, parseMode = 'HTML') {
  const raw = String(caption || '');
  if (String(parseMode || '').toUpperCase() !== 'HTML') return raw.length;
  return stripHtmlTags(raw).replace(HTML_ENTITY_RE, '_').length;
}

/** Memotong teks ber-escape HTML tanpa membelah entity seperti &amp;. */
function truncateEscapedText(text, maxVisible) {
  let visible = 0;
  let i = 0;
  while (i < text.length && visible < maxVisible) {
    if (text[i] === '&') {
      const m = /^&(?:#\d+|#x[0-9a-f]+|[a-z]+);/i.exec(text.slice(i));
      if (m) {
        i += m[0].length;
        visible += 1;
        continue;
      }
    }
    i += 1;
    visible += 1;
  }
  return i < text.length ? `${text.slice(0, i).trimEnd()}…` : text;
}

/** Memecah teks panjang per baris agar tiap bagian ≤ batas pesan Telegram. */
function chunkByLines(text, limit = TELEGRAM_TEXT_LIMIT - 96) {
  const lines = String(text || '').split('\n');
  const chunks = [];
  let current = '';
  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    if (current) chunks.push(current);
    if (line.length <= limit) {
      current = line;
    } else {
      // Satu baris lebih panjang dari batas: potong keras.
      for (let i = 0; i < line.length; i += limit) chunks.push(line.slice(i, i + limit));
      current = '';
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Menyiapkan caption media agar tidak ditolak Telegram ("message caption is too long").
 *
 * Bila caption muat (≤ 1024 karakter terlihat), dikembalikan apa adanya. Bila
 * tidak, media dikirim dengan caption pendek (baris judul, tanpa tag HTML) dan
 * teks lengkapnya dikirim sebagai pesan lanjutan — dipecah per baris bila
 * melebihi batas pesan teks.
 *
 * Insiden 9 Des 2026: jawaban AI 595 token dipasang sebagai caption foto, Telegram
 * menolak, dan jawabannya hilang tanpa jejak.
 *
 * @param {string} caption
 * @param {{ parseMode?: string|null, limit?: number }} [options]
 * @returns {{ caption: string, overflow: boolean, visibleLength: number, followUpTexts: string[] }}
 */
export function splitCaptionForTelegram(caption, options = {}) {
  const parseMode = options.parseMode === undefined ? 'HTML' : options.parseMode;
  const limit = Number(options.limit) > 0 ? Number(options.limit) : TELEGRAM_CAPTION_LIMIT;
  const raw = caption === null || caption === undefined ? '' : String(caption);
  const visibleLength = visibleCaptionLength(raw, parseMode);

  if (visibleLength <= limit) {
    return { caption: raw, overflow: false, visibleLength, followUpTexts: [] };
  }

  const isHtml = String(parseMode || '').toUpperCase() === 'HTML';
  const lines = raw.split('\n');
  const firstLine = lines.find((l) => (isHtml ? stripHtmlTags(l) : l).trim()) || '';
  const title = (isHtml ? stripHtmlTags(firstLine) : firstLine).trim();
  const note = isHtml ? '<i>(rincian lengkap di pesan berikutnya)</i>' : '(rincian lengkap di pesan berikutnya)';
  const titleBudget = Math.max(16, Math.min(limit - 60, 300));
  const shortTitle = isHtml ? truncateEscapedText(title, titleBudget) : (title.length > titleBudget ? `${title.slice(0, titleBudget).trimEnd()}…` : title);
  const shortCaption = shortTitle ? `${shortTitle}\n${note}` : note;

  return {
    caption: shortCaption,
    overflow: true,
    visibleLength,
    followUpTexts: chunkByLines(raw)
  };
}

/** Mengirim teks lanjutan dari caption yang terlalu panjang; tidak pernah melempar. */
async function sendCaptionFollowUps(chatId, texts, parseMode, tokenOverride) {
  const messageIds = [];
  let allOk = true;
  for (const part of texts) {
    try {
      const res = await sendTelegramMessage(chatId, part, { parseMode, tokenOverride });
      if (res?.success) messageIds.push(res.messageId);
      else allOk = false;
    } catch (err) {
      allOk = false;
      logger.error({ ...errorLogFields(err), finalChatId: chatId }, '[TelegramService] Gagal mengirim teks lanjutan caption:');
    }
  }
  return { followUpSuccess: allOk && messageIds.length === texts.length, followUpMessageIds: messageIds };
}

/**
 * Cache resolusi otomatis ketika Basic Group di-upgrade Telegram menjadi Supergroup
 * (`parameters.migrate_to_chat_id`), agar kiriman tidak pernah terputus di tengah jalan.
 */
const migratedChatIdMap = new Map();

export function resolveActiveChatId(rawChatId) {
  if (rawChatId === null || rawChatId === undefined || rawChatId === '') return '';
  const key = String(rawChatId).trim();
  return migratedChatIdMap.get(key) || key;
}

export function extractMigratedChatId(errOrData) {
  const migrated =
    errOrData?.response?.data?.parameters?.migrate_to_chat_id ??
    errOrData?.parameters?.migrate_to_chat_id ??
    null;
  return migrated ? String(migrated) : null;
}

export function rememberChatMigration(oldChatId, newChatId) {
  if (!oldChatId || !newChatId) return;
  const oldKey = String(oldChatId).trim();
  const newKey = String(newChatId).trim();
  if (oldKey && newKey && oldKey !== newKey) {
    migratedChatIdMap.set(oldKey, newKey);
    logger.warn(
      `🔄 [TelegramService] Grup ${oldKey} terdeteksi telah di-upgrade ke Supergroup ${newKey}. ` +
      `Otomatis mengalihkan kiriman (sebaiknya perbarui juga nilai CHAT_ID di .env ke ${newKey}).`
    );
  }
}

/**
 * Mendapatkan konfigurasi token & chat ID Telegram aktif.
 * @param {Object} [override] - Token atau chat ID opsional
 * @returns {{ botToken: string, chatId: string }}
 */
export function getTelegramConfig(override = {}) {
  const secrets = getSecrets();
  return {
    botToken: override.botToken || secrets.telegramSignalBotToken || '',
    chatId: override.chatId || secrets.telegramChatId || ''
  };
}

/**
 * Memverifikasi integritas bot dan mengambil info profil bot.
 * @param {string} [tokenOverride]
 * @returns {Promise<{success: boolean, bot?: Object, error?: string}>}
 */
export async function getBotInfo(tokenOverride = '') {
  const { botToken } = getTelegramConfig({ botToken: tokenOverride });
  if (!botToken) {
    return { success: false, error: 'TELEGRAM_BOT_TOKEN belum disetel.' };
  }

  try {
    const url = `${TELEGRAM_API_BASE}/bot${botToken}/getMe`;
    const response = await axios.get(url, { timeout: 10000 });
    if (response.data && response.data.ok) {
      return { success: true, bot: response.data.result };
    }
    return { success: false, error: response.data?.description || 'Respon Telegram tidak valid' };
  } catch (err) {
    const errMsg = err.response?.data?.description || err.message;
    logger.error(errorLogFields(err), '[TelegramService] Gagal memverifikasi getMe:');
    return { success: false, error: errMsg };
  }
}

/**
 * Mengambil updates terbaru untuk mendeteksi Chat ID pengguna secara otomatis.
 * @param {string} [tokenOverride]
 * @returns {Promise<{success: boolean, updates?: Array, latestChatId?: string|number, latestSender?: string, error?: string}>}
 */
export async function getLatestUpdates(tokenOverride = '') {
  const { botToken } = getTelegramConfig({ botToken: tokenOverride });
  if (!botToken) {
    return { success: false, error: 'TELEGRAM_BOT_TOKEN belum disetel.' };
  }

  try {
    const url = `${TELEGRAM_API_BASE}/bot${botToken}/getUpdates`;
    const response = await axios.get(url, { timeout: 10000 });
    if (response.data && response.data.ok) {
      const updates = response.data.result || [];
      let latestChatId = null;
      let latestSender = '';

      if (updates.length > 0) {
        const last = updates[updates.length - 1];
        const msg = last.message || last.channel_post || last.edited_message;
        if (msg && msg.chat) {
          latestChatId = msg.chat.id;
          latestSender = msg.from ? `${msg.from.first_name || ''} (@${msg.from.username || 'unknown'})`.trim() : msg.chat.title || 'Unknown';
        }
      }

      return {
        success: true,
        updates,
        latestChatId,
        latestSender
      };
    }
    return { success: false, error: response.data?.description || 'Gagal membaca getUpdates' };
  } catch (err) {
    const errMsg = err.response?.data?.description || err.message;
    logger.error(errorLogFields(err), '[TelegramService] Error getUpdates:');
    return { success: false, error: errMsg };
  }
}

/**
 * Mengirim pesan teks ke chat / grup / channel Telegram.
 *
 * @param {string|number} targetChatId - ID Chat Telegram penerima
 * @param {string} text                - Isi pesan (default format HTML)
 * @param {Object} [options={}]        - Opsi tambahan: parseMode, replyMarkup, disablePreview, tokenOverride,
 *                                       replyToMessageId (balas pesan tertentu; tetap terkirim bila pesan itu sudah tidak ada)
 * @returns {Promise<{success: boolean, messageId?: number, detail: string}>}
 */
export async function sendTelegramMessage(targetChatId, text, options = {}) {
  const { botToken, chatId: defaultChatId } = getTelegramConfig({ botToken: options.tokenOverride });
  const rawChatId = targetChatId || defaultChatId;
  const finalChatId = resolveActiveChatId(rawChatId);

  if (!botToken) {
    return { success: false, detail: 'TELEGRAM_BOT_TOKEN belum disetel di konfigurasi.' };
  }
  if (!finalChatId) {
    return { success: false, detail: 'Target Chat ID belum ditentukan.' };
  }

  const payload = {
    chat_id: finalChatId,
    text: text,
    parse_mode: options.parseMode !== undefined ? options.parseMode : 'HTML',
    disable_web_page_preview: options.disablePreview !== false
  };

  // parseMode null/'' = kirim sebagai teks polos. Field-nya dihapus, bukan dikirim
  // bernilai null, supaya Telegram tidak perlu menebak maksudnya.
  if (!payload.parse_mode) delete payload.parse_mode;

  if (options.replyMarkup) {
    payload.reply_markup = options.replyMarkup;
  }

  const replyParameters = buildReplyParameters(options.replyToMessageId);
  if (replyParameters) payload.reply_parameters = replyParameters;

  // options.silent: pesan masuk tanpa bunyi/getar (mis. rekap jam 03:00 WIB).
  if (options.silent === true) payload.disable_notification = true;

  try {
    const url = `${TELEGRAM_API_BASE}/bot${botToken}/sendMessage`;
    const response = await axios.post(url, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 15000
    });

    if (response.data && response.data.ok) {
      const messageId = response.data.result?.message_id;
      logger.info(`[TelegramService] Pesan berhasil dikirim ke Chat ID ${finalChatId} (msg_id: ${messageId})`);
      return { success: true, messageId, resolvedChatId: String(finalChatId), detail: 'Pesan Telegram terkirim' };
    }

    const migratedFromOkFalse = extractMigratedChatId(response.data);
    if (migratedFromOkFalse && !options._migrationRetried) {
      rememberChatMigration(rawChatId, migratedFromOkFalse);
      return sendTelegramMessage(migratedFromOkFalse, text, { ...options, _migrationRetried: true });
    }

    return {
      success: false,
      detail: response.data?.description || 'Telegram mengembalikan status not OK'
    };
  } catch (err) {
    // AUTO-HEAL SUPERGROUP MIGRATION: Bila Basic Group di-upgrade Telegram menjadi Supergroup,
    // Telegram mengembalikan HTTP 400 dengan `parameters.migrate_to_chat_id`. Langsung alihkan!
    const migratedChatId = extractMigratedChatId(err);
    if (migratedChatId && !options._migrationRetried) {
      rememberChatMigration(rawChatId, migratedChatId);
      rememberChatMigration(finalChatId, migratedChatId);
      return sendTelegramMessage(migratedChatId, text, { ...options, _migrationRetried: true });
    }

    const errMsg = err.response?.data?.description || err.message;
    logger.error({ ...errorLogFields(err), finalChatId }, '[TelegramService] Gagal mengirim pesan:');

    // FALLBACK: Jika Telegram menolak markup (misal Web App URL invalid atau formatting markup error), coba kirim teks murni tanpa markup
    if (options.replyMarkup) {
      try {
        logger.warn(`[TelegramService] Mencoba fallback kirim pesan tanpa replyMarkup ke Chat ID ${finalChatId}...`);
        const fallbackPayload = {
          chat_id: finalChatId,
          text: text,
          parse_mode: options.parseMode !== undefined ? options.parseMode : 'HTML',
          disable_web_page_preview: options.disablePreview !== false
        };
        if (!fallbackPayload.parse_mode) delete fallbackPayload.parse_mode;
        if (replyParameters) fallbackPayload.reply_parameters = replyParameters;
        if (options.silent === true) fallbackPayload.disable_notification = true;
        const fallbackRes = await axios.post(`${TELEGRAM_API_BASE}/bot${botToken}/sendMessage`, fallbackPayload, {
          headers: { 'Content-Type': 'application/json' },
          timeout: 15000
        });
        if (fallbackRes.data && fallbackRes.data.ok) {
          const fallbackMsgId = fallbackRes.data.result?.message_id;
          logger.info(`[TelegramService] ✅ Pesan fallback (tanpa keyboard) berhasil dikirim ke Chat ID ${finalChatId} (msg_id: ${fallbackMsgId})`);
          return { success: true, messageId: fallbackMsgId, detail: 'Pesan Telegram terkirim (fallback tanpa markup)' };
        }
      } catch (fbErr) {
        logger.error({ ...errorLogFields(fbErr), finalChatId }, '[TelegramService] Fallback tanpa markup juga gagal');
      }
    }

    return { success: false, detail: `Gagal kirim Telegram: ${errMsg}` };
  }
}

/**
 * Mengirim foto/gambar dengan caption ke Telegram (Mendukung Buffer in-memory, File Path lokal, atau URL publik).
 *
 * Caption lebih dari 1024 karakter terlihat tidak lagi membuat kiriman gagal: foto
 * dikirim dengan caption pendek lalu teks lengkapnya menyusul sebagai pesan
 * (lihat splitCaptionForTelegram). Teks lanjutan hanya dikirim bila fotonya
 * terkirim — bila foto gagal, `success` false dan pemanggil bisa jatuh ke teks.
 *
 * @param {string|number} targetChatId
 * @param {Buffer|Uint8Array|string} photoSource - Buffer gambar, absolute path file gambar lokal, atau URL publik
 * @param {string} [caption='']
 * @param {Object} [options={}] - { parseMode, replyMarkup, tokenOverride, filename, contentType }
 * @returns {Promise<{success: boolean, detail: string, messageId?: number, resolvedChatId?: string,
 *   captionTruncated?: boolean, followUpSuccess?: boolean, followUpMessageIds?: number[]}>}
 */
export async function sendTelegramPhoto(targetChatId, photoSource, caption = '', options = {}) {
  const { botToken, chatId: defaultChatId } = getTelegramConfig({ botToken: options.tokenOverride });
  const rawChatId = targetChatId || defaultChatId;
  const finalChatId = resolveActiveChatId(rawChatId);

  if (!botToken || !finalChatId) {
    return { success: false, detail: 'Bot Token atau Chat ID belum lengkap.' };
  }

  const effectiveParseMode = options.parseMode !== undefined ? options.parseMode : 'HTML';
  const captionPlan = splitCaptionForTelegram(caption, { parseMode: effectiveParseMode });
  const mediaCaption = captionPlan.caption;

  try {
    const url = `${TELEGRAM_API_BASE}/bot${botToken}/sendPhoto`;
    const isBinaryBuffer = Buffer.isBuffer(photoSource) || photoSource instanceof Uint8Array;
    const isLocalFile = typeof photoSource === 'string' && fs.existsSync(photoSource);

    let data;
    if (isBinaryBuffer || isLocalFile) {
      const fileBuffer = isBinaryBuffer ? Buffer.from(photoSource) : fs.readFileSync(photoSource);
      const filename = options.filename || (isLocalFile ? path.basename(photoSource) : 'desk_report.jpg');
      const ext = path.extname(filename).toLowerCase();
      const contentType = options.contentType || (ext === '.png' ? 'image/png' : 'image/jpeg');

      const formData = new FormData();
      formData.append('chat_id', String(finalChatId));
      formData.append('photo', new Blob([fileBuffer], { type: contentType }), filename);
      if (mediaCaption) formData.append('caption', mediaCaption);
      if (effectiveParseMode) formData.append('parse_mode', effectiveParseMode);
      if (options.replyMarkup) {
        formData.append(
          'reply_markup',
          typeof options.replyMarkup === 'string' ? options.replyMarkup : JSON.stringify(options.replyMarkup)
        );
      }

      const fetchRes = await fetch(url, {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(options.timeoutMs || 60000)
      });
      data = await fetchRes.json().catch(() => ({}));

      if (!fetchRes.ok || !data?.ok) {
        const migrated = extractMigratedChatId(data);
        if (migrated && !options._migrationRetried) {
          rememberChatMigration(rawChatId, migrated);
          rememberChatMigration(finalChatId, migrated);
          return sendTelegramPhoto(migrated, photoSource, caption, { ...options, _migrationRetried: true });
        }
        const desc = data?.description || `HTTP ${fetchRes.status}`;
        logger.error({ status: fetchRes.status, desc, finalChatId }, '[TelegramService] Error sendPhoto (binary):');
        return { success: false, detail: `Gagal kirim foto: ${desc}`, captionTruncated: captionPlan.overflow };
      }
    } else {
      const payload = {
        chat_id: finalChatId,
        photo: photoSource,
        caption: mediaCaption
      };
      if (effectiveParseMode) payload.parse_mode = effectiveParseMode;
      if (options.replyMarkup) payload.reply_markup = options.replyMarkup;
      const response = await axios.post(url, payload, { timeout: options.timeoutMs || 25000 });
      data = response.data;
    }

    if (data && data.ok) {
      const messageId = data.result?.message_id;
      logger.info(`[TelegramService] Foto berhasil dikirim ke Chat ID ${finalChatId} (msg_id: ${messageId})`);
      const result = {
        success: true,
        detail: 'Foto Telegram berhasil dikirim.',
        messageId,
        resolvedChatId: String(finalChatId),
        captionTruncated: captionPlan.overflow
      };
      if (captionPlan.overflow) {
        logger.warn(
          `[TelegramService] Caption foto ${captionPlan.visibleLength} karakter (> ${TELEGRAM_CAPTION_LIMIT}); ` +
          `teks lengkap dikirim sebagai ${captionPlan.followUpTexts.length} pesan lanjutan ke Chat ID ${finalChatId}.`
        );
        Object.assign(result, await sendCaptionFollowUps(finalChatId, captionPlan.followUpTexts, effectiveParseMode, options.tokenOverride));
      }
      return result;
    }

    const migratedFromData = extractMigratedChatId(data);
    if (migratedFromData && !options._migrationRetried) {
      rememberChatMigration(rawChatId, migratedFromData);
      rememberChatMigration(finalChatId, migratedFromData);
      return sendTelegramPhoto(migratedFromData, photoSource, caption, { ...options, _migrationRetried: true });
    }

    return { success: false, detail: data?.description || 'Gagal kirim foto', captionTruncated: captionPlan.overflow };
  } catch (err) {
    const migratedChatId = extractMigratedChatId(err);
    if (migratedChatId && !options._migrationRetried) {
      rememberChatMigration(rawChatId, migratedChatId);
      rememberChatMigration(finalChatId, migratedChatId);
      return sendTelegramPhoto(migratedChatId, photoSource, caption, { ...options, _migrationRetried: true });
    }
    const errMsg = err.response?.data?.description || err.message;
    logger.error({ ...errorLogFields(err), finalChatId }, '[TelegramService] Error sendPhoto:');
    return { success: false, detail: `Gagal kirim foto: ${errMsg}`, captionTruncated: captionPlan.overflow };
  }
}

/**
 * Mengirim pesan suara / Voice Note native ke Telegram (.ogg / .mp3 / .wav).
 *
 * @param {string|number} targetChatId
 * @param {string} voiceSource - URL publik atau path file audio lokal (.ogg Opus direkomendasikan)
 * @param {string} [caption='']
 * @param {Object} [options={}]
 * @returns {Promise<{success: boolean, detail: string, messageId?: number,
 *   captionTruncated?: boolean, followUpSuccess?: boolean, followUpMessageIds?: number[]}>}
 */
export async function sendTelegramVoice(targetChatId, voiceSource, caption = '', options = {}) {
  const { botToken, chatId: defaultChatId } = getTelegramConfig({ botToken: options.tokenOverride });
  const finalChatId = targetChatId || defaultChatId;

  if (!botToken || !finalChatId) {
    return { success: false, detail: 'Bot Token atau Chat ID belum lengkap.' };
  }

  // parseMode null/'' = caption teks polos; field-nya tidak dikirim sama sekali
  // (sebelumnya ikut terkirim sebagai string "null").
  const effectiveParseMode = options.parseMode !== undefined ? options.parseMode : 'HTML';
  const captionPlan = splitCaptionForTelegram(caption, { parseMode: effectiveParseMode });
  const mediaCaption = captionPlan.caption;

  try {
    const url = `${TELEGRAM_API_BASE}/bot${botToken}/sendVoice`;
    let response;

    if (typeof voiceSource === 'string' && fs.existsSync(voiceSource)) {
      const formData = new FormData();
      formData.append('chat_id', String(finalChatId));
      const fileBuffer = fs.readFileSync(voiceSource);
      formData.append('voice', new Blob([fileBuffer]), path.basename(voiceSource));
      if (mediaCaption) formData.append('caption', mediaCaption);
      if (effectiveParseMode) formData.append('parse_mode', effectiveParseMode);
      if (options.replyMarkup) {
        formData.append('reply_markup', typeof options.replyMarkup === 'string' ? options.replyMarkup : JSON.stringify(options.replyMarkup));
      }
      response = await axios.post(url, formData, { timeout: 35000 });
    } else {
      const payload = {
        chat_id: finalChatId,
        voice: voiceSource,
        caption: mediaCaption
      };
      if (effectiveParseMode) payload.parse_mode = effectiveParseMode;
      if (options.replyMarkup) payload.reply_markup = options.replyMarkup;
      response = await axios.post(url, payload, { timeout: 25000 });
    }

    if (response.data && response.data.ok) {
      const result = {
        success: true,
        detail: 'Voice Note berhasil dikirim.',
        messageId: response.data.result?.message_id,
        captionTruncated: captionPlan.overflow
      };
      if (captionPlan.overflow) {
        logger.warn(
          `[TelegramService] Caption voice ${captionPlan.visibleLength} karakter (> ${TELEGRAM_CAPTION_LIMIT}); ` +
          `teks lengkap dikirim sebagai ${captionPlan.followUpTexts.length} pesan lanjutan ke Chat ID ${finalChatId}.`
        );
        Object.assign(result, await sendCaptionFollowUps(finalChatId, captionPlan.followUpTexts, effectiveParseMode, options.tokenOverride));
      }
      return result;
    }
    return { success: false, detail: response.data?.description || 'Gagal kirim voice', captionTruncated: captionPlan.overflow };
  } catch (err) {
    const errMsg = err.response?.data?.description || err.message;
    logger.error({ ...errorLogFields(err), finalChatId }, '[TelegramService] Error sendVoice:');
    return { success: false, detail: `Gagal kirim voice: ${errMsg}`, captionTruncated: captionPlan.overflow };
  }
}

/**
 * Mengedit pesan teks yang sudah terkirim (untuk Live Updating Dashboard/Billboard,
 * atau mengganti pesan "⏳ ..." menjadi jawaban akhir).
 *
 * @param {string|number} targetChatId
 * @param {number} messageId
 * @param {string} newHtmlText
 * @param {Object} [options={}] - replyMarkup, tokenOverride,
 *   parseMode (default 'HTML'; null/'' = teks polos, field tidak dikirim),
 *   disablePreview (hanya diterapkan bila diisi eksplisit true/false)
 * @returns {Promise<{success: boolean, detail: string}>}
 */
export async function editTelegramMessage(targetChatId, messageId, newHtmlText, options = {}) {
  const { botToken, chatId: defaultChatId } = getTelegramConfig({ botToken: options.tokenOverride });
  const finalChatId = resolveActiveChatId(targetChatId || defaultChatId);
  if (!botToken || !finalChatId || !messageId) return { success: false, detail: 'Parameter tidak lengkap' };

  try {
    const url = `${TELEGRAM_API_BASE}/bot${botToken}/editMessageText`;
    const parseMode = options.parseMode !== undefined ? options.parseMode : 'HTML';
    const payload = {
      chat_id: finalChatId,
      message_id: messageId,
      text: newHtmlText
    };
    if (parseMode) payload.parse_mode = parseMode;
    if (typeof options.disablePreview === 'boolean') payload.disable_web_page_preview = options.disablePreview;
    if (options.replyMarkup) payload.reply_markup = options.replyMarkup;
    const response = await axios.post(url, payload, { timeout: 15000 });
    if (response.data?.ok) return { success: true, detail: 'Pesan berhasil diedit' };
    return { success: false, detail: response.data?.description || 'Telegram menolak editMessageText' };
  } catch (err) {
    const errMsg = String(err.response?.data?.description || err.message || 'editMessageText gagal');
    if (errMsg.includes('message is not modified')) {
      return { success: true, detail: 'Pesan sudah up-to-date' };
    }
    logger.debug({ err: errMsg, status: err.response?.status ?? null }, '[TelegramService] editMessageText error');
    return { success: false, detail: errMsg };
  }
}

/**
 * Menyematkan (Pin) pesan di grup atau channel Telegram.
 */
export async function pinTelegramMessage(targetChatId, messageId, options = {}) {
  const { botToken, chatId: defaultChatId } = getTelegramConfig({ botToken: options.tokenOverride });
  const finalChatId = targetChatId || defaultChatId;
  if (!botToken || !finalChatId || !messageId) return false;

  try {
    const url = `${TELEGRAM_API_BASE}/bot${botToken}/pinChatMessage`;
    const payload = {
      chat_id: finalChatId,
      message_id: messageId,
      disable_notification: options.disableNotification !== undefined ? options.disableNotification : true
    };
    const response = await axios.post(url, payload, { timeout: 10000 });
    return response.data?.ok || false;
  } catch (err) {
    logger.debug({ err: err.message }, '[TelegramService] pinChatMessage error');
    return false;
  }
}

/**
 * Memberikan feedback respons haptic/toast saat tombol inline Telegram diklik.
 */
export async function answerCallbackQuery(callbackQueryId, text = '', showAlert = false, tokenOverride = '') {
  const { botToken } = getTelegramConfig({ botToken: tokenOverride });
  if (!botToken || !callbackQueryId) return;

  try {
    const url = `${TELEGRAM_API_BASE}/bot${botToken}/answerCallbackQuery`;
    await axios.post(url, {
      callback_query_id: callbackQueryId,
      text: text,
      show_alert: showAlert
    }, { timeout: 5000 });
  } catch (err) {
    logger.debug({ err: err.message }, '[TelegramService] Failed to answerCallbackQuery');
  }
}

/**
 * Menjawab panggilan Inline Query (@Bot <query>) dengan artikel interaktif.
 */
export async function answerInlineQuery(inlineQueryId, results = [], options = {}, tokenOverride = '') {
  const { botToken } = getTelegramConfig({ botToken: tokenOverride });
  if (!botToken || !inlineQueryId) return false;

  try {
    const url = `${TELEGRAM_API_BASE}/bot${botToken}/answerInlineQuery`;
    const payload = {
      inline_query_id: inlineQueryId,
      results: results,
      cache_time: options.cacheTime !== undefined ? options.cacheTime : 10,
      is_personal: options.isPersonal !== undefined ? options.isPersonal : true
    };
    const res = await axios.post(url, payload, { timeout: 10000 });
    return res.data?.ok || false;
  } catch (err) {
    logger.error({ err: err.message }, '[TelegramService] Failed to answerInlineQuery:');
    return false;
  }
}

// Registry polling multi-bot terisolasi (memungkinkan @TimmySignalsBot & @TimmyNewsBot berjalan bersamaan)
const activePollers = new Map(); // key: botToken, value: { active: boolean, timeoutId: any, offset: number, tokenPrefix: string }

/**
 * Memulai long-polling listener untuk mendengarkan pesan masuk dan klik tombol secara real-time.
 * Mendukung multiple instance bot berjalan berbarengan secara independen.
 */
export function startTelegramPolling(onUpdateHandler, tokenOverride = '') {
  if (process.env.DISABLE_TELEGRAM_POLLING === 'true') {
    logger.info('ℹ️ [TelegramService] Polling Telegram dinonaktifkan via DISABLE_TELEGRAM_POLLING=true.');
    return;
  }

  const { botToken } = getTelegramConfig({ botToken: tokenOverride });
  if (!botToken) {
    logger.warn('[TelegramService] Tidak dapat memulai polling: BOT_TOKEN kosong.');
    return;
  }

  const tokenPrefix = botToken.substring(0, 10);

  if (activePollers.has(botToken) && activePollers.get(botToken).active) {
    logger.info(`🎧 [TelegramService] Polling sudah aktif untuk bot [${tokenPrefix}...].`);
    return;
  }

  const pollerState = {
    active: true,
    timeoutId: null,
    offset: 0,
    tokenPrefix,
    abortController: null
  };
  activePollers.set(botToken, pollerState);

  logger.info(`🎧 [TelegramService] Long-polling listener AKTIF mendengarkan chat untuk bot [${tokenPrefix}...].`);

  async function pollLoop() {
    if (!pollerState.active) return;

    try {
      pollerState.abortController = new AbortController();
      const url = `${TELEGRAM_API_BASE}/bot${botToken}/getUpdates?offset=${pollerState.offset}&timeout=20&allowed_updates=["message","callback_query","inline_query"]`;
      const response = await axios.get(url, {
        timeout: 25000,
        signal: pollerState.abortController.signal
      });

      if (response.data && response.data.ok) {
        const updates = response.data.result || [];
        for (const update of updates) {
          pollerState.offset = update.update_id + 1;
          try {
            if (onUpdateHandler) await onUpdateHandler(update);
          } catch (handlerErr) {
            logger.error({ ...errorLogFields(handlerErr), updateId: update?.update_id }, `[TelegramService:${tokenPrefix}] Error handling update:`);
          }
        }
      }
    } catch (err) {
      if (!pollerState.active) return;
      const status = err.response?.status;
      const desc = err.response?.data?.description || err.message;

      if (err.code !== 'ECONNABORTED' && err.name !== 'CanceledError' && err.code !== 'ERR_CANCELED') {
        if (status === 409) {
          logger.warn(`[TelegramService:${tokenPrefix}] ⚠️ Telegram 409 Conflict: Bot instance lain (misal Cloud Run) sedang aktif polling token ini. Menunggu 15 detik...`);
        } else {
          logger.warn({ status, desc }, `[TelegramService:${tokenPrefix}] Polling warning, retrying in 2s...`);
        }
      }

      if (!pollerState.active) return;
      const delayMs = status === 409 ? 15000 : 2000;
      await new Promise((r) => setTimeout(r, delayMs));
    }

    if (pollerState.active) {
      pollerState.timeoutId = setTimeout(pollLoop, 300);
    }
  }

  pollLoop();
}

/**
 * Menghentikan listener polling.
 * @param {string} [tokenOverride] - Jika disertakan, hanya matikan bot tersebut. Jika kosong, matikan semua.
 */
export function stopTelegramPolling(tokenOverride = '') {
  const { botToken } = getTelegramConfig({ botToken: tokenOverride });
  if (botToken && activePollers.has(botToken)) {
    const poller = activePollers.get(botToken);
    poller.active = false;
    if (poller.timeoutId) {
      clearTimeout(poller.timeoutId);
      poller.timeoutId = null;
    }
    if (poller.abortController) {
      try { poller.abortController.abort(); } catch (e) {}
    }
    activePollers.delete(botToken);
    logger.info(`⏹️ [TelegramService] Long-polling listener dihentikan untuk bot [${botToken.substring(0, 10)}...].`);
    return;
  }

  for (const [t, p] of activePollers.entries()) {
    p.active = false;
    if (p.timeoutId) clearTimeout(p.timeoutId);
    if (p.abortController) {
      try { p.abortController.abort(); } catch (e) {}
    }
  }
  activePollers.clear();
  logger.info('⏹️ [TelegramService] Semua listener polling Telegram dihentikan.');
}

/**
 * Mengunduh file dari Telegram dan mengembalikannya sebagai Base64 string.
 * @param {string} fileId
 * @param {Object} options
 * @returns {Promise<{base64: string, mimeType: string}>}
 */
export async function downloadTelegramFileAsBase64(fileId, options = {}) {
  const { botToken } = getTelegramConfig({ botToken: options.tokenOverride });
  if (!botToken) throw new Error('Bot token tidak tersedia');

  // 1. Get file path
  const fileRes = await axios.get(`${TELEGRAM_API_BASE}/bot${botToken}/getFile?file_id=${fileId}`);
  if (!fileRes.data || !fileRes.data.ok) {
    throw new Error('Gagal mendapatkan file_path dari Telegram');
  }

  const filePath = fileRes.data.result.file_path;
  const lowerPath = (filePath || '').toLowerCase();
  let mimeType = 'application/octet-stream';
  if (lowerPath.endsWith('.ogg')) mimeType = 'audio/ogg';
  else if (lowerPath.endsWith('.mp3')) mimeType = 'audio/mp3';
  else if (lowerPath.endsWith('.mp4')) mimeType = 'video/mp4';
  else if (lowerPath.endsWith('.jpg') || lowerPath.endsWith('.jpeg')) mimeType = 'image/jpeg';
  else if (lowerPath.endsWith('.png')) mimeType = 'image/png';
  else if (lowerPath.endsWith('.webp')) mimeType = 'image/webp';
  else if (lowerPath.endsWith('.gif')) mimeType = 'image/gif';
  else if (lowerPath.endsWith('.bmp')) mimeType = 'image/bmp';
  else if (lowerPath.endsWith('.pdf')) mimeType = 'application/pdf';

  // 2. Download file
  const downloadUrl = `https://api.telegram.org/file/bot${botToken}/${filePath}`;
  const response = await axios.get(downloadUrl, { responseType: 'arraybuffer' });
  if (mimeType === 'application/octet-stream' && response.headers && response.headers['content-type']) {
    mimeType = response.headers['content-type'];
  }
  const buffer = Buffer.from(response.data);
  const base64 = buffer.toString('base64');
  
  return { base64, mimeType, buffer, filePath };
}

/**
 * Mendaftarkan URL Webhook resmi ke server Telegram (menggantikan long-polling agar Cloud Run bisa scale-to-zero).
 *
 * @param {string} webhookUrl - URL HTTPS lengkap (contoh: https://founder.syordsitanala.com/webhook/telegram/signal)
 * @param {string} [tokenOverride=''] - Token bot opsional
 * @param {string} [secretToken=''] - Secret token opsional untuk header X-Telegram-Bot-Api-Secret-Token
 * @returns {Promise<{success: boolean, detail: string}>}
 */
export async function setTelegramWebhook(webhookUrl, tokenOverride = '', secretToken = '') {
  const { botToken } = getTelegramConfig({ botToken: tokenOverride });
  if (!botToken) {
    return { success: false, detail: 'BOT_TOKEN kosong.' };
  }
  if (!webhookUrl || !webhookUrl.startsWith('https://')) {
    return { success: false, detail: `Webhook URL harus HTTPS (diterima: ${webhookUrl}).` };
  }

  try {
    const payload = {
      url: webhookUrl,
      allowed_updates: ['message', 'callback_query', 'inline_query'],
      drop_pending_updates: false
    };
    if (secretToken) {
      payload.secret_token = secretToken;
    }

    const res = await axios.post(`${TELEGRAM_API_BASE}/bot${botToken}/setWebhook`, payload, {
      timeout: 15000
    });

    if (res.data?.ok) {
      logger.info(`🔗 [TelegramService] Webhook terdaftar untuk bot [${botToken.substring(0, 10)}...] -> ${webhookUrl}`);
      return { success: true, detail: res.data.description || 'Webhook was set' };
    }
    return { success: false, detail: res.data?.description || 'Gagal setWebhook' };
  } catch (err) {
    const errMsg = err.response?.data?.description || err.message;
    logger.error({ err: errMsg }, '[TelegramService] Error setWebhook:');
    return { success: false, detail: errMsg };
  }
}

/**
 * Mengambil status Webhook Telegram saat ini.
 *
 * @param {string} [tokenOverride='']
 * @returns {Promise<Object>}
 */
export async function getTelegramWebhookInfo(tokenOverride = '') {
  const { botToken } = getTelegramConfig({ botToken: tokenOverride });
  if (!botToken) return { ok: false, error: 'BOT_TOKEN kosong' };

  try {
    const res = await axios.get(`${TELEGRAM_API_BASE}/bot${botToken}/getWebhookInfo`, { timeout: 10000 });
    return res.data?.result || res.data;
  } catch (err) {
    return { ok: false, error: err.response?.data?.description || err.message };
  }
}

/**
 * Mendaftarkan webhook bot sinyal (TheFounderAI) — satu-satunya bot The Founder.
 * Bot utama TerunaConnect (Timmy AI) tidak pernah disentuh dari layanan ini.
 *
 * @param {string} [baseUrlOverride='']
 * @returns {Promise<Object>}
 */
export async function registerAllTelegramWebhooks(baseUrlOverride = '') {
  const secrets = getSecrets();
  const baseUrl = (baseUrlOverride || getPublicWebUrl()).trim().replace(/\/+$/, '');
  const secretToken = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  const results = {};

  if (secrets.telegramSignalBotToken) {
    results.signalBot = await setTelegramWebhook(
      `${baseUrl}/webhook/telegram/signal`,
      secrets.telegramSignalBotToken,
      secretToken
    );
  }

  return { baseUrl, results };
}

/**
 * Target webhook resmi bot sinyal — sama persis dengan registerAllTelegramWebhooks().
 *
 * @param {Object} [env=process.env]
 * @returns {Array<{key: string, token: string, url: string}>}
 */
export function getTelegramWebhookTargets(env = process.env) {
  const secrets = getSecrets();
  const baseUrl = (env.PUBLIC_URL || DEFAULT_PUBLIC_URL).trim().replace(/\/+$/, '');
  return [
    { key: 'signal', token: secrets.telegramSignalBotToken, url: `${baseUrl}/webhook/telegram/signal` }
  ].filter((t) => t.token);
}

const WEBHOOK_AUTH_ERROR_WINDOW_MS = 30 * 60 * 1000;

/**
 * Self-heal webhook, dipanggil tiap /cron/tick.
 *
 * Kenapa perlu: revoke token di BotFather MENGHAPUS webhook bot, dan
 * auto-register saat boot bisa timeout karena CPU Cloud Run di-throttle
 * setelah startup (12 Des 2026: bot sinyal gagal, bot utama berhasil). Di sini
 * pengecekan berjalan di dalam request cron, jadi CPU tersedia.
 *
 * Daftar ulang bila: url kosong, url bukan target resmi, atau Telegram baru
 * saja (≤30 menit) menerima 401 dari kita (secret_token tidak cocok).
 * Hanya jalan di Cloud Run (K_SERVICE) agar dev lokal tidak membajak webhook
 * produksi; AUTO_REGISTER_TELEGRAM_WEBHOOK=false mematikannya.
 *
 * @param {Object} [options] - env, force, nowMs, targets, getInfo, setWebhook (injeksi test)
 * @returns {Promise<Object>} status per bot
 */
export async function ensureTelegramWebhooks(options = {}) {
  const env = options.env || process.env;
  if (String(env.AUTO_REGISTER_TELEGRAM_WEBHOOK || '').toLowerCase() === 'false') return { skipped: 'DISABLED' };
  if (!env.K_SERVICE && !options.force) return { skipped: 'NOT_CLOUD_RUN' };

  const getInfo = options.getInfo || getTelegramWebhookInfo;
  const setHook = options.setWebhook || setTelegramWebhook;
  const targets = options.targets || getTelegramWebhookTargets(env);
  const secretToken = String(env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  const nowMs = options.nowMs ?? Date.now();
  const out = {};

  for (const t of targets) {
    let info;
    try {
      info = await getInfo(t.token);
    } catch (err) {
      info = { ok: false, error: err.message };
    }
    if (!info || info.ok === false) {
      out[t.key] = { status: 'INFO_FAILED', detail: info?.error || 'getWebhookInfo gagal' };
      continue;
    }

    const url = info.url || '';
    const lastErrMs = Number(info.last_error_date || 0) * 1000;
    const recentAuthError = /\b401\b|unauthori[sz]ed/i.test(info.last_error_message || '')
      && lastErrMs > 0 && (nowMs - lastErrMs) <= WEBHOOK_AUTH_ERROR_WINDOW_MS;

    let reason = null;
    if (url !== t.url) reason = url ? 'URL_MISMATCH' : 'URL_EMPTY';
    else if (recentAuthError) reason = 'RECENT_401';

    if (!reason) {
      out[t.key] = { status: 'OK', pending: info.pending_update_count ?? null };
      continue;
    }

    const res = await setHook(t.url, t.token, secretToken);
    out[t.key] = { status: res?.success ? 'REREGISTERED' : 'REREGISTER_FAILED', reason, detail: res?.detail || null };
    if (res?.success) logger.warn({ bot: t.key, reason }, '🔗 [TelegramService] Webhook didaftarkan ulang oleh cron');
    else logger.error({ bot: t.key, reason, detail: res?.detail }, '[TelegramService] Gagal mendaftarkan ulang webhook');
  }
  return out;
}

export default {
  getTelegramConfig,
  getBotInfo,
  getLatestUpdates,
  sendTelegramMessage,
  sendTelegramPhoto,
  sendTelegramVoice,
  splitCaptionForTelegram,
  visibleCaptionLength,
  editTelegramMessage,
  pinTelegramMessage,
  answerCallbackQuery,
  answerInlineQuery,
  startTelegramPolling,
  stopTelegramPolling,
  downloadTelegramFileAsBase64,
  setTelegramWebhook,
  getTelegramWebhookInfo,
  registerAllTelegramWebhooks,
  getTelegramWebhookTargets,
  ensureTelegramWebhooks
};
