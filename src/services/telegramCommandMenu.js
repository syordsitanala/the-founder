/**
 * ============================================================
 * telegramCommandMenu.js — Menu "/" bot per tempat & per peran
 * ============================================================
 * Menu yang muncul saat user mengetik "/" diatur lewat setMyCommands dan
 * bisa berbeda per cakupan (scope). Telegram memilih cakupan PALING
 * SPESIFIK yang berlaku untuk user di chat itu:
 *
 *   grup   : chat_administrators(chat) > chat(chat) > all_chat_administrators
 *            > all_group_chats > default
 *   pribadi: chat(user) > all_private_chats > default
 *
 * Karena chat(grup akun kedua) mengalahkan all_chat_administrators, admin
 * grup akun kedua perlu cakupan chat_administrators sendiri — kalau tidak,
 * /analisa hilang dari menu mereka.
 *
 * Menu hanya petunjuk. Izin tetap diperiksa handler (dispatcher &
 * manualOrderService); perintah yang tidak tampil tetap bisa diketik.
 * Perintah berbahaya (/emergency_close, /add_admin, ...) sengaja tidak
 * dimasukkan menu.
 *
 * Semua ID dibaca dari environment.
 * ============================================================
 */

import axios from 'axios';
import { parseIdList, getSecondaryAccountConfig } from '../config/mt5Accounts.js';

const C = (command, description) => Object.freeze({ command, description });

export const COMMANDS = Object.freeze({
  start: C('start', 'Menu utama & Mini App'),
  help: C('help', 'Daftar perintah di chat ini'),
  stats: C('stats', 'Saldo, equity & P/L akun'),
  kalender: C('kalender', 'Rilis high-impact minggu ini (WIB)'),
  briefing: C('briefing', 'Voice note briefing: harga & agenda rilis'),
  chart: C('chart', 'Snapshot candlestick, contoh: /chart XAUUSD H1'),
  chatid: C('chatid', 'Tampilkan ID chat ini'),
  portal: C('portal', 'Client Private Portal & faktur'),
  analisa: C('analisa', 'Analisa pasar / Event Brief (khusus admin)'),
  technical: C('technical', 'Teknikal lengkap, contoh: /technical EURUSD'),
  dxy: C('dxy', 'Korelasi Dollar Index vs emas'),
  status: C('status', 'Status sistem & pengawas risiko'),
  pnl: C('pnl', 'Laporan P/L harian akun utama'),
  o: C('o', 'Order manual akun ini, contoh: /o xau sell limit 3805 sl 3810 tp 3775'),
  orders: C('orders', 'Posisi & pending akun ini')
});

const list = (...keys) => keys.map((k) => COMMANDS[k]);

const PRIVATE = ['start', 'help', 'stats', 'kalender', 'briefing', 'chart', 'portal', 'chatid'];
const GROUP = ['help', 'stats', 'kalender', 'briefing', 'chart', 'chatid'];
const ADMIN_EXTRA = ['analisa', 'technical', 'dxy', 'status', 'pnl'];

/**
 * Daftar setMyCommands yang harus dipasang, dari env.
 *
 * @returns {Array<{label: string, scope: Object, commands: Array<{command: string, description: string}>}>}
 */
export function buildCommandMenus(env = process.env) {
  const menus = [
    { label: 'default', scope: { type: 'default' }, commands: list(...PRIVATE) },
    { label: 'semua chat pribadi', scope: { type: 'all_private_chats' }, commands: list(...PRIVATE) },
    { label: 'semua grup', scope: { type: 'all_group_chats' }, commands: list(...GROUP) },
    { label: 'admin semua grup', scope: { type: 'all_chat_administrators' }, commands: list(...GROUP, 'analisa') }
  ];

  // Grup admin: semua anggotanya orang dalam — menu admin lengkap.
  for (const chatId of parseIdList(env.FOUNDER_ADMIN_CHAT_ID)) {
    menus.push({ label: `grup admin ${chatId}`, scope: { type: 'chat', chat_id: chatId }, commands: list(...GROUP, ...ADMIN_EXTRA) });
  }

  // Grup akun kedua: anggota melihat menu grup biasa; admin grup (pemilik
  // akun) juga melihat order manual dan /analisa.
  const acc2 = getSecondaryAccountConfig(env);
  const acc2Chats = [...new Set([...acc2.notifyChatIds, ...acc2.manualChatIds].map(String))];
  for (const chatId of acc2Chats) {
    menus.push({ label: `grup akun kedua ${chatId}`, scope: { type: 'chat', chat_id: chatId }, commands: list(...GROUP) });
    menus.push({
      label: `admin grup akun kedua ${chatId}`,
      scope: { type: 'chat_administrators', chat_id: chatId },
      commands: list(...GROUP, 'analisa', 'o', 'orders')
    });
  }

  // Chat pribadi admin whitelist & trader order manual anywhere (dari env).
  const anywhereSet = new Set((acc2.anywhereUserIds || []).map(String));
  const coreAdmins = new Set(parseIdList(env.TELEGRAM_ADMIN_CHAT_ID).map(String));
  const adminUsers = new Set([
    ...coreAdmins,
    ...parseIdList(env.MT5_ACC2_MANUAL_ALLOWED_USER_IDS).map(String).filter((id) => !anywhereSet.has(id))
  ]);
  for (const userId of adminUsers) {
    const extra = anywhereSet.has(userId) ? [...ADMIN_EXTRA, 'o', 'orders'] : ADMIN_EXTRA;
    menus.push({ label: `chat pribadi admin ${userId}`, scope: { type: 'chat', chat_id: userId }, commands: list(...PRIVATE, ...extra) });
  }
  for (const userId of anywhereSet) {
    if (adminUsers.has(userId)) continue;
    menus.push({ label: `chat pribadi trader ${userId}`, scope: { type: 'chat', chat_id: userId }, commands: list(...PRIVATE, 'o', 'orders') });
  }

  return menus;
}

/** Aturan Telegram: nama 1–32 huruf kecil/angka/_ , deskripsi 1–256 karakter, maks 100 perintah. */
export function validateMenu(commands) {
  const problems = [];
  if (!Array.isArray(commands) || commands.length === 0 || commands.length > 100) problems.push('jumlah perintah harus 1-100');
  const seen = new Set();
  for (const c of commands || []) {
    if (!/^[a-z0-9_]{1,32}$/.test(c.command)) problems.push(`nama tidak sah: ${c.command}`);
    if (!c.description || c.description.length > 256) problems.push(`deskripsi tidak sah: ${c.command}`);
    if (seen.has(c.command)) problems.push(`duplikat: ${c.command}`);
    seen.add(c.command);
  }
  return problems;
}

/**
 * Memasang semua menu. Satu cakupan gagal (mis. bot bukan anggota grup itu)
 * tidak menghentikan yang lain.
 *
 * @param {Object} opts
 * @param {string} opts.token - token bot (tidak pernah dicetak)
 * @param {Object} [opts.env]
 * @param {Object} [opts.http] - pengganti axios (test)
 * @param {boolean} [opts.dryRun] - hanya menyusun, tidak memanggil Telegram
 */
export async function syncTelegramCommandMenus({ token, env = process.env, http = axios, dryRun = false } = {}) {
  const menus = buildCommandMenus(env);
  const results = [];
  for (const menu of menus) {
    const problems = validateMenu(menu.commands);
    if (problems.length) {
      results.push({ label: menu.label, ok: false, detail: problems.join('; ') });
      continue;
    }
    if (dryRun) {
      results.push({ label: menu.label, ok: true, detail: 'dry-run', commands: menu.commands.map((c) => `/${c.command}`) });
      continue;
    }
    try {
      const res = await http.post(`https://api.telegram.org/bot${token}/setMyCommands`, {
        commands: menu.commands,
        scope: menu.scope
      }, { timeout: 15000 });
      results.push({ label: menu.label, ok: Boolean(res?.data?.ok), detail: res?.data?.description || null, commands: menu.commands.map((c) => `/${c.command}`) });
    } catch (err) {
      results.push({ label: menu.label, ok: false, detail: err?.response?.data?.description || err?.message || 'gagal' });
    }
  }
  return results;
}

export default { COMMANDS, buildCommandMenus, validateMenu, syncTelegramCommandMenus };
