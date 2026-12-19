/**
 * ============================================================
 * telegramChatAdmin.js — Siapa admin di sebuah grup Telegram
 * ============================================================
 * /analisa hanya untuk admin. "Admin" di sini dua macam:
 *   1. Admin whitelist bot (adminWhitelistService) — berlaku di mana pun.
 *   2. Admin/pembuat grup tempat perintah diketik (getChatMember) —
 *      mis. admin grup investor yang bukan admin whitelist bot.
 *
 * Hasil getChatMember disimpan 10 menit per (grup, user) supaya satu
 * perintah tidak selalu memanggil API Telegram. Gagal membaca dianggap
 * BUKAN admin (gagal tertutup).
 * ============================================================
 */

import axios from 'axios';
import { getTelegramConfig } from './telegramService.js';
import logger from '../utils/logger.js';

const CACHE_TTL_MS = 10 * 60 * 1000;
const ADMIN_STATUSES = new Set(['creator', 'administrator']);
const cache = new Map(); // `${chatId}:${userId}` -> { ok, at }

/**
 * @param {string|number} chatId
 * @param {string|number} userId
 * @param {Object} [deps]
 * @param {Object} [deps.http] - pengganti axios (test)
 * @param {Function} [deps.getToken] - pengganti pembaca token bot (test)
 * @param {Function} [deps.now]
 * @returns {Promise<boolean>}
 */
export async function isTelegramChatAdmin(chatId, userId, deps = {}) {
  if (chatId === undefined || chatId === null || userId === undefined || userId === null) return false;
  const now = deps.now || Date.now;
  const key = `${chatId}:${userId}`;
  const hit = cache.get(key);
  if (hit && now() - hit.at < CACHE_TTL_MS) return hit.ok;

  let token = '';
  try {
    token = deps.getToken ? deps.getToken() : getTelegramConfig().botToken;
  } catch (err) {
    logger.warn({ errMsg: err.message }, '[ChatAdmin] Token bot tidak terbaca');
    return false;
  }
  if (!token) return false;

  const http = deps.http || axios;
  try {
    const res = await http.get(`https://api.telegram.org/bot${token}/getChatMember`, {
      params: { chat_id: chatId, user_id: userId },
      timeout: 8000
    });
    const ok = ADMIN_STATUSES.has(res?.data?.result?.status);
    cache.set(key, { ok, at: now() });
    return ok;
  } catch (err) {
    logger.warn(
      { errMsg: err?.response?.data?.description || err?.message, status: err?.response?.status || null, chatId: String(chatId) },
      '[ChatAdmin] getChatMember gagal'
    );
    return false;
  }
}

export function clearChatAdminCache() {
  cache.clear();
}

export default { isTelegramChatAdmin, clearChatAdminCache };
