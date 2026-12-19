/**
 * ============================================================
 * mt5Account.js — Sumber Kebenaran Tunggal Akun MT5 Aktif
 * ============================================================
 * TIDAK ADA satu pun nomor akun, server, atau password yang
 * tersimpan di berkas ini. Seluruh identitas akun HANYA berasal
 * dari environment variable.
 *
 * Saklar: IS_ROBOFOREX
 *   true  → memakai set env ROBOFOREX_*
 *   lain  → memakai set env MT5_* (default)
 *
 * Environment variable:
 *   IS_ROBOFOREX           'true' untuk memakai akun RoboForex
 *   MT5_LOGIN              Login akun default
 *   MT5_PASSWORD           Password akun default (investor cukup)
 *   MT5_SERVER             Server akun default
 *   MT5_BROKER             Nama broker (opsional, untuk tampilan)
 *   MT5_ACCOUNT_NAME       Nama pemilik akun (opsional)
 *   ROBOFOREX_LOGIN        Login akun RoboForex
 *   ROBOFOREX_PASSWORD     Password akun RoboForex
 *   ROBOFOREX_SERVER       Server akun RoboForex
 *   ROBOFOREX_BROKER       Nama broker RoboForex (opsional)
 *   ROBOFOREX_ACCOUNT_NAME Nama pemilik akun RoboForex (opsional)
 *
 * Bila env belum diisi, `isConfigured` bernilai false dan seluruh
 * field identitas kosong. Pemanggil WAJIB memeriksa flag itu dan
 * tidak boleh mengarang nomor akun pengganti.
 * ============================================================
 */

import logger from '../utils/logger.js';

/** Supaya peringatan konfigurasi tidak membanjiri log. */
let missingConfigWarned = false;

/**
 * Apakah sistem diarahkan ke set kredensial RoboForex?
 *
 * @returns {boolean}
 */
export function isRoboforexMode() {
  return String(process.env.IS_ROBOFOREX || '').trim().toLowerCase() === 'true';
}

/**
 * Mengambil identitas akun MT5 yang sedang aktif dari environment.
 *
 * @returns {{ login: string, password: string, server: string, broker: string,
 *             name: string, accountType: string, isRoboforex: boolean,
 *             isConfigured: boolean, label: string }}
 */
export function getActiveMt5Account() {
  const roboforex = isRoboforexMode();
  const prefix = roboforex ? 'ROBOFOREX' : 'MT5';
  const read = (suffix) => String(process.env[`${prefix}_${suffix}`] || '').trim();

  const login = read('LOGIN');
  const server = read('SERVER');

  if (!login && !missingConfigWarned) {
    missingConfigWarned = true;
    logger.warn(
      `[MT5Account] ${prefix}_LOGIN belum diset. Identitas akun MT5 kosong — ` +
      'isi environment variable terlebih dahulu (lihat docs/DEPLOY.md).'
    );
  }

  // Jenis akun berasal dari server, bukan dari saklar IS_ROBOFOREX —
  // akun non-RoboForex pun bisa akun riil (mis. TriveInvest-MT5-Live).
  let accountType = read('ACCOUNT_TYPE').toUpperCase();
  if (!accountType) {
    if (!server) accountType = 'UNKNOWN';
    else accountType = /demo|trial|practice/i.test(server) ? 'DEMO' : 'REAL';
  }

  return {
    login,
    password: read('PASSWORD'),
    server,
    broker: read('BROKER') || server,
    name: read('ACCOUNT_NAME'),
    accountType,
    isRoboforex: roboforex,
    isConfigured: Boolean(login),
    label: login ? `#${login}${server ? ` • ${server}` : ''}` : '(akun belum dikonfigurasi)'
  };
}

/**
 * Nama simbol emas di broker aktif.
 *
 * Tiap broker menamai emas berbeda: 'XAUUSD' (umum), 'XAUUSD.GK'
 * (Trive Invest), 'GOLD', dan seterusnya. Salah nama membuat
 * symbol_select() di sisi MT5 gagal diam-diam dan tick jadi kosong.
 *
 * @returns {string}
 */
export function getGoldSymbol() {
  return String(process.env.GOLD_SYMBOL || '').trim() || 'XAUUSD';
}

/**
 * Nama simbol indeks Nasdaq 100 di broker aktif (contoh Trive Invest: 'NQ20R.GK').
 *
 * @returns {string}
 */
export function getNasdaqSymbol() {
  return String(process.env.NASDAQ_SYMBOL || '').trim() || 'NQ20R.GK';
}

/**
 * Nomor login akun aktif. Mengembalikan string kosong bila env belum diisi —
 * pemanggil harus memperlakukannya sebagai "belum dikonfigurasi".
 *
 * @returns {string}
 */
export function getDefaultMt5Login() {
  return getActiveMt5Account().login;
}

/**
 * Apakah sebuah login adalah akun utama yang sedang aktif?
 * Selalu false bila env belum diisi, supaya nilai kosong tidak pernah
 * tak sengaja dianggap cocok.
 *
 * @param {string|number} login
 * @returns {boolean}
 */
export function isPrimaryAccount(login) {
  const active = getDefaultMt5Login();
  if (!active) return false;
  return String(login) === active;
}

export default {
  isRoboforexMode,
  getActiveMt5Account,
  getGoldSymbol,
  getDefaultMt5Login,
  isPrimaryAccount
};
