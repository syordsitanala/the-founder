/**
 * ============================================================
 * chatAccounts.js — Grup Telegram → akun MT5 & audiens jawaban
 * ============================================================
 * Satu tempat untuk dua pertanyaan yang dulu dijawab berserakan di
 * dispatcher:
 *
 *   1. Akun MT5 mana yang "dimiliki" sebuah chat?
 *      Grup akun kedua (MT5_ACC2_NOTIFY_CHAT_ID / MT5_ACC2_MANUAL_CHAT_ID)
 *      melihat akun kedua. Semua chat lain — grup admin, grup investor,
 *      grup order akun utama, chat pribadi — melihat akun utama.
 *
 *   2. Siapa yang MEMBACA jawaban di chat itu?
 *      Resep strategi (nama indikator, skor komponen) hanya boleh tampil di
 *      chat admin. Admin yang bertanya di grup investor tetap menulis untuk
 *      seisi grup, jadi audiens ditentukan oleh chat, bukan oleh penanya.
 *
 * Semua ID dibaca dari environment. Tidak ada nomor akun di berkas ini.
 * ============================================================
 */

import { getSecondaryAccountConfig, parseIdList } from './mt5Accounts.js';
import { getActiveMt5Account, getDefaultMt5Login } from './mt5Account.js';

export const AUDIENCE = Object.freeze({
  /** Chat pribadi dengan admin whitelist. */
  ADMIN_PRIVATE: 'ADMIN_PRIVATE',
  /** Chat pribadi dengan siapa pun selain admin whitelist. */
  PRIVATE: 'PRIVATE',
  /** Grup admin (FOUNDER_ADMIN_CHAT_ID). */
  ADMIN_GROUP: 'ADMIN_GROUP',
  /** Grup investor (GOLD/FOREX report & desk report, di luar grup admin). */
  INVESTOR_GROUP: 'INVESTOR_GROUP',
  /** Grup notifikasi akun (grup order akun utama, grup akun kedua). */
  ACCOUNT_GROUP: 'ACCOUNT_GROUP',
  /** Grup lain tempat bot ditambahkan. */
  OTHER_GROUP: 'OTHER_GROUP'
});

function idSet(...raws) {
  const out = new Set();
  for (const raw of raws) {
    for (const id of parseIdList(raw)) out.add(String(id));
  }
  return out;
}

/**
 * Direktori chat yang dikenal sistem, dibaca ulang dari env setiap dipanggil
 * (murah, dan membuat test bisa mengganti env tanpa reload modul).
 */
export function getChatDirectory(env = process.env) {
  const admin = idSet(env.FOUNDER_ADMIN_CHAT_ID);
  const notAdmin = (set) => new Set([...set].filter((id) => !admin.has(id)));

  const goldInvestor = notAdmin(idSet(env.GOLD_REPORT_CHAT_ID, env.DESK_PERF_GOLD_CHAT_ID));
  const forexInvestor = notAdmin(idSet(env.FOREX_REPORT_CHAT_ID, env.DESK_PERF_FOREX_CHAT_ID));

  const acc2 = getSecondaryAccountConfig(env);
  const acc2Chats = new Set([...acc2.notifyChatIds, ...acc2.manualChatIds].map(String));
  const primaryOrderChats = idSet(env.MT5_ORDER_NOTIFY_CHAT_ID);

  return { admin, goldInvestor, forexInvestor, acc2Chats, primaryOrderChats, acc2 };
}

/**
 * Akun MT5 milik sebuah chat.
 *
 * Grup akun kedua tetap dipetakan ke akun kedua walau bridge-nya belum
 * terkonfigurasi penuh: lebih baik /stats menjawab "akun kedua belum
 * terhubung" daripada diam-diam menampilkan saldo akun utama di grup itu.
 *
 * @returns {{kind: 'primary'|'acc2', login: string, label: string, server: string|null, configured: boolean, problems: string[]}}
 */
export function resolveChatAccount(chatId, env = process.env) {
  const id = String(chatId ?? '').trim();
  const dir = getChatDirectory(env);

  if (id && dir.acc2.login && dir.acc2Chats.has(id)) {
    return Object.freeze({
      kind: 'acc2',
      login: dir.acc2.login,
      label: `#${dir.acc2.login}`,
      server: null,
      configured: dir.acc2.isConfigured,
      problems: [...dir.acc2.problems]
    });
  }

  const primary = getActiveMt5Account();
  const login = String(getDefaultMt5Login() || primary.login || '').trim();
  return Object.freeze({
    kind: 'primary',
    login,
    label: login ? `#${login}` : '(akun utama belum diset)',
    server: primary.server || null,
    configured: Boolean(login),
    problems: login ? [] : ['MT5_LOGIN kosong']
  });
}

/**
 * Audiens sebuah chat.
 *
 * @param {Object} p
 * @param {string|number} p.chatId
 * @param {string} [p.chatType] - 'private' | 'group' | 'supergroup' | 'channel'
 * @param {boolean} [p.isWhitelistAdmin] - pengirim ada di whitelist admin bot
 * @returns {{audience: string, desk: 'GOLD'|'FOREX'|null}}
 */
export function classifyChat({ chatId, chatType, isWhitelistAdmin = false }, env = process.env) {
  const id = String(chatId ?? '').trim();
  if (chatType === 'private') {
    return { audience: isWhitelistAdmin ? AUDIENCE.ADMIN_PRIVATE : AUDIENCE.PRIVATE, desk: null };
  }

  const dir = getChatDirectory(env);
  if (dir.admin.has(id)) return { audience: AUDIENCE.ADMIN_GROUP, desk: null };
  if (dir.goldInvestor.has(id)) return { audience: AUDIENCE.INVESTOR_GROUP, desk: 'GOLD' };
  if (dir.forexInvestor.has(id)) return { audience: AUDIENCE.INVESTOR_GROUP, desk: 'FOREX' };
  if (dir.acc2Chats.has(id) || dir.primaryOrderChats.has(id)) return { audience: AUDIENCE.ACCOUNT_GROUP, desk: null };
  return { audience: AUDIENCE.OTHER_GROUP, desk: null };
}

/** Resep (nama indikator, skor) hanya untuk chat admin. */
export function isFullRecipeAudience(audience) {
  return audience === AUDIENCE.ADMIN_PRIVATE || audience === AUDIENCE.ADMIN_GROUP;
}

/** Grup investor per desk, tanpa grup admin. */
export function getInvestorGroups(env = process.env) {
  const dir = getChatDirectory(env);
  return { gold: [...dir.goldInvestor], forex: [...dir.forexInvestor] };
}

export default {
  AUDIENCE,
  getChatDirectory,
  resolveChatAccount,
  classifyChat,
  isFullRecipeAudience,
  getInvestorGroups
};
