/**
 * ============================================================
 * mt5Accounts.js — Konfigurasi Akun MT5 Kedua (Order Manual + AI)
 * ============================================================
 * Akun utama TIDAK diatur di sini: ia tetap dibaca mt5Account.js
 * (MT5_LOGIN, VM_BRIDGE_URL) dan jalurnya tidak berubah sama sekali.
 * Akun utama juga tidak punya jalur order manual — tidak ada flag yang
 * bisa menyalakannya.
 *
 * Akun kedua punya bridge, terminal, kill-switch, dan grup Telegram
 * sendiri. Semua nilainya HANYA dari environment:
 *
 *   MT5_ACC2_LOGIN                    nomor akun kedua
 *   MT5_ACC2_BRIDGE_URL               URL bridge akun kedua (mis. .../acc2)
 *   MT5_ACC2_BRIDGE_TOKEN             token bridge akun kedua
 *   MT5_ACC2_MANUAL_HMAC_SECRET       rahasia tanda tangan rute order manual
 *   MT5_ACC2_NOTIFY_CHAT_ID           grup notifikasi (pisah dengan ';')
 *   MT5_ACC2_MANUAL_CHAT_ID           grup tempat /o diterima (default = notify)
 *   MT5_ACC2_MANUAL_ALLOWED_USER_IDS  user ID Telegram yang boleh order (';')
 *   MT5_ACC2_MANUAL_ANYWHERE_USER_IDS user ID yang boleh /o di chat mana pun (DM & grup)
 *   MT5_ACC2_AUTO_EXECUTION_ENABLED   'true' = AI ikut eksekusi di akun kedua
 *   MT5_ACC2_AUTO_EXECUTION_DRY_RUN   selain 'false' = simulasi
 *   MT5_ACC2_AUTO_EXECUTION_SYMBOLS   simbol yang boleh dibuka AI di akun kedua (';', mis. NAS100);
 *                                     kosong = semua simbol. Order manual TIDAK dibatasi daftar ini.
 *   MT5_ACC2_MANUAL_TRADING_ENABLED   'true' = perintah /o aktif
 *   MT5_ACC2_MANUAL_DRY_RUN           selain 'false' = tombol Kirim tidak mengirim order
 *   MT5_ACC2_MANUAL_RISK_PCT          target risiko per order (default 0.60)
 *   MT5_ACC2_MANUAL_MAX_RISK_PCT      plafon risiko per order (maks 1.00)
 *
 * Daftar memakai ';' karena --set-env-vars memisahkan variabel dengan koma.
 * ============================================================
 */

import { normalizeBaseSymbol } from './instrumentSpecs.js';

export const MANUAL_RISK_CEILING_PCT = 1.0;
export const MANUAL_TARGET_RISK_DEFAULT_PCT = 0.6;
export const MANUAL_RISK_FLOOR_PCT = 0.05;

function read(env, name) {
  return String(env?.[name] ?? '').trim();
}

export function parseIdList(raw) {
  return String(raw || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

function clamp(value, lo, hi) {
  return Math.min(Math.max(value, lo), hi);
}

function pct(env, name, fallback) {
  const raw = Number(read(env, name));
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/**
 * Konfigurasi akun kedua. `isConfigured` false bila identitas/bridge belum
 * lengkap ATAU menunjuk ke akun/bridge utama — dua bridge yang menunjuk satu
 * akun yang sama berarti satu terminal di-login-kan bergantian.
 */
export function getSecondaryAccountConfig(env = process.env) {
  const login = read(env, 'MT5_ACC2_LOGIN');
  const bridgeUrl = read(env, 'MT5_ACC2_BRIDGE_URL').replace(/\/+$/, '');
  const bridgeToken = read(env, 'MT5_ACC2_BRIDGE_TOKEN');
  const manualHmacSecret = read(env, 'MT5_ACC2_MANUAL_HMAC_SECRET');
  const notifyChatIds = parseIdList(read(env, 'MT5_ACC2_NOTIFY_CHAT_ID'));
  const manualChatIdsRaw = parseIdList(read(env, 'MT5_ACC2_MANUAL_CHAT_ID'));
  const manualChatIds = manualChatIdsRaw.length ? manualChatIdsRaw : notifyChatIds;
  const anywhereUserIds = parseIdList(read(env, 'MT5_ACC2_MANUAL_ANYWHERE_USER_IDS'));
  const allowedUserIds = [...new Set([
    ...parseIdList(read(env, 'MT5_ACC2_MANUAL_ALLOWED_USER_IDS')),
    ...anywhereUserIds
  ])];

  const primaryLogin = read(env, 'IS_ROBOFOREX').toLowerCase() === 'true'
    ? read(env, 'ROBOFOREX_LOGIN')
    : read(env, 'MT5_LOGIN');
  const primaryBridge = read(env, 'VM_BRIDGE_URL').replace(/\/+$/, '');

  const problems = [];
  if (!login) problems.push('MT5_ACC2_LOGIN kosong');
  if (!bridgeUrl) problems.push('MT5_ACC2_BRIDGE_URL kosong');
  if (!bridgeToken) problems.push('MT5_ACC2_BRIDGE_TOKEN kosong');
  if (login && primaryLogin && login === primaryLogin) {
    problems.push(`MT5_ACC2_LOGIN sama dengan akun utama #${primaryLogin}`);
  }
  if (bridgeUrl && primaryBridge && bridgeUrl === primaryBridge) {
    problems.push('MT5_ACC2_BRIDGE_URL sama dengan bridge akun utama');
  }

  const maxRiskPct = clamp(pct(env, 'MT5_ACC2_MANUAL_MAX_RISK_PCT', MANUAL_RISK_CEILING_PCT), MANUAL_RISK_FLOOR_PCT, MANUAL_RISK_CEILING_PCT);
  const targetRiskPct = clamp(pct(env, 'MT5_ACC2_MANUAL_RISK_PCT', MANUAL_TARGET_RISK_DEFAULT_PCT), MANUAL_RISK_FLOOR_PCT, maxRiskPct);

  const isConfigured = problems.length === 0;
  const manualProblems = [];
  if (!manualHmacSecret) manualProblems.push('MT5_ACC2_MANUAL_HMAC_SECRET kosong');
  if (!manualChatIds.length && !anywhereUserIds.length) manualProblems.push('MT5_ACC2_MANUAL_CHAT_ID / MT5_ACC2_NOTIFY_CHAT_ID kosong');
  if (!allowedUserIds.length) manualProblems.push('MT5_ACC2_MANUAL_ALLOWED_USER_IDS kosong');

  return Object.freeze({
    key: 'acc2',
    login,
    label: login ? `#${login}` : '(akun kedua belum dikonfigurasi)',
    bridgeUrl,
    bridgeToken,
    manualHmacSecret,
    notifyChatIds: Object.freeze(notifyChatIds),
    manualChatIds: Object.freeze(manualChatIds),
    allowedUserIds: Object.freeze(allowedUserIds),
    anywhereUserIds: Object.freeze(anywhereUserIds),
    autoExecution: Object.freeze({
      enabled: read(env, 'MT5_ACC2_AUTO_EXECUTION_ENABLED').toLowerCase() === 'true',
      dryRun: read(env, 'MT5_ACC2_AUTO_EXECUTION_DRY_RUN').toLowerCase() !== 'false',
      // null = semua simbol; daftar = hanya simbol ini yang boleh dibuka AI (alias seperti NQ20R/US100 dinormalkan)
      symbols: (() => {
        const list = [...new Set(parseIdList(read(env, 'MT5_ACC2_AUTO_EXECUTION_SYMBOLS')).map((s) => normalizeBaseSymbol(s)).filter(Boolean))];
        return list.length ? Object.freeze(list) : null;
      })()
    }),
    manual: Object.freeze({
      enabled: read(env, 'MT5_ACC2_MANUAL_TRADING_ENABLED').toLowerCase() === 'true',
      dryRun: read(env, 'MT5_ACC2_MANUAL_DRY_RUN').toLowerCase() !== 'false',
      targetRiskPct,
      maxRiskPct
    }),
    isConfigured,
    problems: Object.freeze(problems),
    manualReady: isConfigured && manualProblems.length === 0,
    manualProblems: Object.freeze(manualProblems)
  });
}

export function isSecondaryAccountLogin(login, env = process.env) {
  const cfg = getSecondaryAccountConfig(env);
  return Boolean(cfg.login) && String(login) === cfg.login;
}

export default {
  MANUAL_RISK_CEILING_PCT,
  MANUAL_TARGET_RISK_DEFAULT_PCT,
  getSecondaryAccountConfig,
  isSecondaryAccountLogin,
  parseIdList
};
