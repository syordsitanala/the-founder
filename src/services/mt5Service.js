/**
 * ============================================================
 * mt5Service.js — MetaTrader 5 Account Management & Tester Service
 * ============================================================
 * Mengelola akun MT5 (Real/Demo via Investor Viewer), persistence
 * ke Firestore (koleksi `founder_mt5_accounts`) dengan fallback lokal
 * JSON, serta simulasi dan audit robot terhadap riwayat tick akun.
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import admin from 'firebase-admin';
import { listRobots, getRobotBySlug } from './robotService.js';
import { getLiveBrokerData } from './mt5BridgeService.js';
import { getActiveMt5Account, getDefaultMt5Login, isPrimaryAccount } from '../config/mt5Account.js';
import logger from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_ACCOUNTS_FILE = path.join(__dirname, '..', '..', 'data', 'founder_mt5_accounts.json');
const ACCOUNTS_COLLECTION = 'founder_mt5_accounts';

/** Panjang minimum password portal investor. */
export const MIN_PORTAL_PASSWORD_LENGTH = 8;

const scrypt = promisify(crypto.scrypt);
const SCRYPT_KEYLEN = 64;

/**
 * Membuat hash password portal investor.
 *
 * Password portal sebelumnya disimpan apa adanya di Firestore dan ikut
 * terkirim ke browser lewat `GET /mt5/accounts`. Sekarang yang tersimpan
 * hanya turunan scrypt bergaram — nilai aslinya tidak bisa dibaca kembali
 * oleh siapa pun, termasuk kita.
 */
export async function hashPortalPassword(plain) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(String(plain), salt, SCRYPT_KEYLEN);
  return `scrypt$1$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Mencocokkan password portal dengan nilai tersimpan, konstan-waktu.
 *
 * Menerima dua bentuk: hash scrypt (`scrypt$1$...`) dan plaintext warisan
 * dari dokumen lama yang belum ter-migrasi.
 */
export async function verifyPortalPassword(stored, plain) {
  const value = String(stored || '');
  const candidate = String(plain || '');
  if (!value || !candidate) return false;

  if (!value.startsWith('scrypt$')) {
    const a = Buffer.from(value);
    const b = Buffer.from(candidate);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  const [, , saltHex, hashHex] = value.split('$');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scrypt(candidate, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

/**
 * Membuang kolom rahasia sebelum akun dikirim keluar proses.
 *
 * Dipakai di controller: `GET /mt5/accounts` dulu mengirim seluruh dokumen
 * apa adanya, termasuk password portal — dan untuk akun fallback, password
 * trading dari environment.
 */
export function sanitizeAccountForClient(acc) {
  if (!acc) return acc;
  const { password, passwordHash, ...safe } = acc;
  return { ...safe, portalPasswordSet: Boolean(passwordHash || password) };
}

function getDb() {
  try {
    if (admin.apps && admin.apps.length > 0) {
      return admin.firestore();
    }
  } catch (err) {
    // Firestore not initialized
  }
  return null;
}

// Pastikan direktori data ada
const dataDir = path.dirname(LOCAL_ACCOUNTS_FILE);
if (!fs.existsSync(dataDir)) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch (err) {
    logger.warn(`Could not create data dir: ${err.message}`);
  }
}

/**
 * Laporan Autentik MetaTrader 5 Strategy Tester (Sesuai Screenshot User)
 */
export const DEFAULT_SCREENSHOT_REPORT = {
  // Baris 1: Kualitas Riwayat & Info Dasar
  historyQualityPercent: 0,
  historyQualityLabel: '0%',
  bars: 0,
  ticks: 0,
  symbols: 0,

  // Baris 2: Keuangan & Drawdown
  initialDeposit: 0.00,
  netProfit: 0.00,
  grossProfit: 0.00,
  grossLoss: 0.00,
  absoluteBalanceDrawdown: 0.00,
  maxBalanceDrawdown: 0.00,
  maxBalanceDrawdownPercent: 0.00,
  relativeBalanceDrawdownPercent: 0.00,
  relativeBalanceDrawdown: 0.00,
  absoluteEquityDrawdown: 0.00,
  maxEquityDrawdown: 0.00,
  maxEquityDrawdownPercent: 0.00,
  relativeEquityDrawdownPercent: 0.00,
  relativeEquityDrawdown: 0.00,

  // Baris 3: Rasio Kuantitatif & Statistik
  profitFactor: 0.00,
  recoveryFactor: 0.00,
  ahpr: '0.0000 (0.00%)',
  ghpr: '0.0000 (0.00%)',
  expectedPayoff: 0.00,
  sharpeRatio: 0.00,
  lrCorrelation: 0.00,
  lrStandardError: 0.00,
  marginLevel: '0.00%',
  zScore: '0.00 (0.00%)',
  onTesterResult: 0,

  // Baris 4: Analisis Trade & Deal
  totalTrades: 0,
  totalDeals: 0,
  shortTrades: 0,
  shortTradesWinPercent: 0.00,
  longTrades: 0,
  longTradesWinPercent: 0.00,
  profitTrades: 0,
  profitTradesPercent: 0.00,
  lossTrades: 0,
  lossTradesPercent: 0.00,
  largestProfitTrade: 0.00,
  largestLossTrade: 0.00,
  averageProfitTrade: 0.00,
  averageLossTrade: 0.00,
  maxConsecutiveWinsMoney: '0 (0.00)',
  maxConsecutiveLossMoney: '0 (0.00)',
  maxConsecutiveProfitCount: '0.00 (0)',
  maxConsecutiveLossCount: '0.00 (0)',
  avgConsecutiveWins: 0,
  avgConsecutiveLosses: 0
};

/**
 * Pemeriksaan password portal — murni lokal, tidak menyentuh broker.
 *
 * Versi sebelumnya mengarang: ia menyusun journal log MetaTrader lengkap
 * dengan access point `185.97.161.44:443`, ping 18 ms, dan baris
 * `Auth: ✅ Authorized on <server>` — padahal tidak ada satu pun koneksi ke
 * broker yang terjadi. "Valid" di situ hanya berarti password-nya ≥ 5
 * karakter. Log karangan itu lalu tersimpan di Firestore dan tampil di
 * dashboard seolah-olah bukti otorisasi.
 *
 * Yang benar-benar bisa diketahui tanpa broker hanyalah apakah password
 * portal sudah diset dan memenuhi panjang minimum. Status koneksi akun
 * diisi dari bridge MT5 (lihat `enrichWithLiveBridge` dan `verifyAccount`),
 * bukan dari fungsi ini.
 */
export function validateMt5Credentials(login, password, server) {
  const cleanLogin = String(login || '').trim();
  const cleanPass = String(password || '').trim();
  const cleanServer = String(server || getActiveMt5Account().server).trim();

  if (!cleanPass) {
    return {
      isValid: false,
      status: 'UNVERIFIED',
      authStatus: 'NO_PORTAL_PASSWORD',
      errorCode: null,
      error: `Akun #${cleanLogin} (${cleanServer}) belum punya password portal — akses investor tertutup.`,
      logs: []
    };
  }

  if (cleanPass.length < MIN_PORTAL_PASSWORD_LENGTH) {
    return {
      isValid: false,
      status: 'UNVERIFIED',
      authStatus: 'PORTAL_PASSWORD_TOO_SHORT',
      errorCode: null,
      error: `Password portal akun #${cleanLogin} terlalu pendek — minimal ${MIN_PORTAL_PASSWORD_LENGTH} karakter.`,
      logs: []
    };
  }

  return {
    isValid: true,
    status: 'UNVERIFIED',
    authStatus: 'PORTAL_PASSWORD_SET',
    errorCode: null,
    error: null,
    logs: []
  };
}

/**
 * Riwayat Transaksi Riil Akun MT5 (Real Execution History)
 */
export const DEFAULT_TRADE_HISTORY = [];

/**
 * Kerangka akun utama dari environment — identitas saja, tanpa angka pasar.
 *
 * Dulu fungsi ini memulangkan potret akun yang di-hardcode: saldo 57287.93,
 * equity 57298.03, margin level 657841.91, satu posisi SELL `#2533246203`,
 * tick bid/ask 4348.51/4348.71, plus journal log palsu. Nilai-nilai itu
 * ikut ter-seed ke Firestore dan dipakai sebagai fallback saat bridge mati —
 * jadi persis ketika sumber datanya tidak ada, portal justru menampilkan
 * angka yang terlihat paling meyakinkan.
 *
 * Sekarang kerangkanya kosong: angka hanya datang dari bridge MT5, dan
 * kalau bridge tidak terjangkau, akun ditandai `BRIDGE_UNREACHABLE`.
 */
export function getDefaultMt5Accounts() {
  const active = getActiveMt5Account();

  // Tanpa env akun, jangan mengarang akun contoh — kembalikan daftar kosong
  if (!active.isConfigured) return [];

  return [
  {
    login: active.login,
    name: active.name,
    server: active.server,
    broker: active.broker,
    accountType: active.accountType,
    accessLevel: 'Investor Viewer (Read-Only)',
    currency: 'USD',
    leverage: null,
    pingMs: null,
    status: 'UNVERIFIED',
    authStatus: 'NO_PORTAL_PASSWORD',
    authError: null,
    journalLogs: [],
    balance: null,
    equity: null,
    initialDeposit: null,
    netProfit: null,
    grossProfit: null,
    grossLoss: null,
    winRate: null,
    margin: null,
    freeMargin: null,
    marginLevelPercent: null,
    floatingProfit: null,
    openPositionsCount: 0,
    openPositions: [],
    liveTick: null,
    isLiveBridge: false,
    isRobotApplied: false,
    activeRobotSlug: null,
    activeRobotTitle: 'Belum Di-apply (Akun Asli)',
    tradeHistory: [...DEFAULT_TRADE_HISTORY],
    report: { ...DEFAULT_SCREENSHOT_REPORT },
    isDefault: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
  ];
}

/**
 * Helper Membaca Akun dari File Lokal
 */
function readLocalAccounts() {
  try {
    if (fs.existsSync(LOCAL_ACCOUNTS_FILE)) {
      const data = fs.readFileSync(LOCAL_ACCOUNTS_FILE, 'utf-8');
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((a) => ({
          ...a,
          tradeHistory: (Array.isArray(a.tradeHistory) && a.tradeHistory.length > 0) ? a.tradeHistory : [...DEFAULT_TRADE_HISTORY]
        }));
      }
    }
  } catch (err) {
    logger.warn(`Could not read local MT5 accounts file: ${err.message}`);
  }
  return getDefaultMt5Accounts();
}

/**
 * Helper Menulis Akun ke File Lokal
 */
function writeLocalAccounts(accounts) {
  try {
    fs.writeFileSync(LOCAL_ACCOUNTS_FILE, JSON.stringify(accounts, null, 2), 'utf-8');
  } catch (err) {
    logger.error(`Failed to write local MT5 accounts: ${err.message}`);
  }
}

/**
 * Helper Normalisasi Akun MT5 (Menjamin data akun asli konsisten)
 */
function normalizeAccount(acc) {
  if (!acc) return acc;
  if (!Array.isArray(acc.tradeHistory) || acc.tradeHistory.some((t) => t.ticket === 98421045)) {
    acc.tradeHistory = [];
  }
  if (!acc.name) acc.name = getActiveMt5Account().name;
  // Leverage tidak ditebak: '1:1000' bukan nilai yang pernah dibaca dari
  // terminal mana pun, dan di akun Trive leverage-nya memang berbeda.
  if (acc.leverage === undefined) acc.leverage = null;
  // Kolom angka yang belum pernah terisi tetap `null` — "belum diketahui".
  // Mengisinya 0.0 membuat akun tanpa data terbaca sebagai akun bersaldo nol.
  for (const field of [
    'balance', 'equity', 'initialDeposit', 'netProfit', 'grossProfit',
    'grossLoss', 'winRate', 'margin', 'freeMargin', 'marginLevelPercent',
    'floatingProfit'
  ]) {
    if (acc[field] === undefined) acc[field] = null;
  }
  if (acc.openPositionsCount === undefined) acc.openPositionsCount = acc.openPositions?.length || 0;
  if (!acc.report || (!acc.report.testedRobotSlug && (acc.report.bars === 41179 || acc.report.ticks === 9269084))) {
    acc.report = { ...DEFAULT_SCREENSHOT_REPORT };
  }
  return acc;
}

/**
 * Inisialisasi Seed Akun di Firestore jika belum ada atau perlu sinkronisasi saldo asli
 */
async function ensureAccountsSeeded() {
  const db = getDb();
  if (!db) return;

  // Firestore menolak document ID kosong — lewati seeding bila env belum diisi
  const seedLogin = getDefaultMt5Login();
  if (!seedLogin) {
    logger.warn('[MT5Service] Seeding dilewati: identitas akun MT5 belum diset di environment.');
    return;
  }

  try {
    const defaultAccounts = getDefaultMt5Accounts();
    const docRef = db.collection(ACCOUNTS_COLLECTION).doc(seedLogin);
    const doc = await docRef.get();
    if (!doc.exists) {
      logger.info('Seeding default MT5 accounts into Firestore...');
      const batch = db.batch();
      for (const acc of defaultAccounts) {
        batch.set(db.collection(ACCOUNTS_COLLECTION).doc(acc.login), acc);
      }
      await batch.commit();
      logger.info('Default MT5 accounts seeded successfully in Firestore.');
    } else {
      const data = doc.data();
      if (data.report?.bars === 41179 || data.report?.ticks === 9269084 || (Array.isArray(data.tradeHistory) && data.tradeHistory.some((t) => t.ticket === 98421045))) {
        logger.info(`Cleaning legacy dummy data from Firestore MT5 account ${getDefaultMt5Login()}...`);
        await docRef.set({
          ...defaultAccounts[0],
          ...data,
          tradeHistory: [],
          report: { ...DEFAULT_SCREENSHOT_REPORT }
        });
        logger.info('Legacy dummy data cleaned in Firestore.');
      }
    }
  } catch (err) {
    logger.warn(`Firestore MT5 accounts seed error (will use fallback): ${err.message}`);
  }
}

// Inisialisasi awal saat modul dimuat
ensureAccountsSeeded().catch(() => {});

/**
 * Helper Memperkaya Akun dengan Live Broker Data dari MT5 Physical Bridge
 */
async function enrichWithLiveBridge(acc) {
  if (!acc || !isPrimaryAccount(acc.login)) return acc;
  try {
    const liveData = await getLiveBrokerData();
    if (liveData && liveData.success && liveData.account) {
      acc.name = liveData.account.name || getActiveMt5Account().name;
      acc.balance = liveData.account.balance !== undefined ? liveData.account.balance : 0.0;
      acc.equity = liveData.account.equity !== undefined ? liveData.account.equity : 0.0;
      acc.margin = liveData.account.margin !== undefined ? liveData.account.margin : 0.0;
      acc.freeMargin = liveData.account.freeMargin !== undefined ? liveData.account.freeMargin : 0.0;
      acc.marginLevelPercent = liveData.account.marginLevel !== undefined ? liveData.account.marginLevel : 0.0;
      acc.floatingProfit = liveData.account.floatingProfit !== undefined ? liveData.account.floatingProfit : 0.0;
      acc.leverage = liveData.account.leverage || null;
      acc.initialDeposit = liveData.account.initialDeposit !== undefined ? liveData.account.initialDeposit : 0.0;
      acc.netProfit = liveData.account.netProfit !== undefined ? liveData.account.netProfit : 0.0;
      acc.grossProfit = liveData.account.grossProfit !== undefined ? liveData.account.grossProfit : 0.0;
      acc.grossLoss = liveData.account.grossLoss !== undefined ? liveData.account.grossLoss : 0.0;
      acc.winRate = liveData.account.winRate !== undefined ? liveData.account.winRate : 0.0;
      acc.status = 'CONNECTED';
      acc.authStatus = 'AUTHORIZED';
      acc.openPositions = liveData.positions || [];
      acc.openPositionsCount = liveData.positions?.length || 0;
      acc.liveTick = liveData.tick || null;
      acc.isLiveBridge = true;
      acc.liveDataError = null;
      acc.dataAsOf = new Date().toISOString();
      acc.pingMs = liveData.account.pingMs ?? null;
      if (liveData.deals && liveData.deals.length > 0) {
        acc.tradeHistory = liveData.deals;
      } else {
        acc.tradeHistory = [];
      }
    } else {
      markBridgeUnreachable(acc, liveData?.error || 'Bridge menjawab tanpa data akun.');
    }
  } catch (err) {
    markBridgeUnreachable(acc, err.message);
  }
  return acc;
}

/**
 * Menandai akun saat bridge tidak terjangkau.
 *
 * Dulu kegagalan di sini ditelan diam-diam (`// Graceful fallback`), sehingga
 * akun tetap memulangkan angka terakhir — atau angka seed — dengan status
 * `CONNECTED`. Pembaca tidak punya cara membedakan "data barusan" dari "data
 * entah kapan". Sekarang kegagalannya ikut terbawa di objek akun.
 */
function markBridgeUnreachable(acc, reason) {
  acc.isLiveBridge = false;
  acc.status = 'BRIDGE_UNREACHABLE';
  acc.liveDataError = reason || 'Bridge MT5 tidak terjangkau.';
  acc.openPositions = [];
  acc.openPositionsCount = 0;
  acc.liveTick = null;
  acc.pingMs = null;

  // Angka terakhir yang tersimpan bisa berumur jam atau hari. Menampilkannya
  // tanpa penanda sama saja menyajikan saldo basi sebagai saldo sekarang,
  // jadi di sini dikosongkan dan pemanggil diberi sebabnya.
  for (const field of [
    'balance', 'equity', 'margin', 'freeMargin', 'marginLevelPercent',
    'floatingProfit', 'netProfit', 'grossProfit', 'grossLoss', 'winRate'
  ]) {
    acc[field] = null;
  }
  acc.tradeHistory = [];
  return acc;
}

/**
 * Mengambil Seluruh Akun MT5
 */
export async function listAccounts() {
  const db = getDb();
  let accounts = [];
  if (db) {
    try {
      const snapshot = await db.collection(ACCOUNTS_COLLECTION).get();
      if (!snapshot.empty) {
        snapshot.forEach((doc) => {
          const acc = normalizeAccount(doc.data());
          accounts.push(acc);
        });
        accounts.sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0));
      }
    } catch (err) {
      logger.warn(`Failed reading MT5 accounts from Firestore: ${err.message}. Using local file.`);
    }
  }
  if (accounts.length === 0) {
    accounts = readLocalAccounts().map((a) => normalizeAccount(a));
  }
  return await Promise.all(accounts.map((a) => enrichWithLiveBridge(a)));
}

/**
 * Mengambil Satu Akun Berdasarkan Nomor Login
 */
export async function getAccountByLogin(login) {
  const cleanLogin = String(login).trim();
  const db = getDb();
  let acc = null;
  if (db) {
    try {
      const doc = await db.collection(ACCOUNTS_COLLECTION).doc(cleanLogin).get();
      if (doc.exists) {
        acc = normalizeAccount(doc.data());
      }
    } catch (err) {
      logger.warn(`Failed reading MT5 account ${cleanLogin} from Firestore: ${err.message}`);
    }
  }
  if (!acc) {
    const local = readLocalAccounts();
    acc = local.find((a) => String(a.login) === cleanLogin) || null;
    acc = normalizeAccount(acc);
  }
  return await enrichWithLiveBridge(acc);
}

/**
 * Menambah atau Memperbarui Akun MT5
 */
export async function saveAccount(accountData) {
  if (!accountData || !accountData.login) {
    throw new Error('Nomor MT5 Login wajib diisi.');
  }

  const login = String(accountData.login).trim();
  const existing = await getAccountByLogin(login);
  const server = String(accountData.server || (existing?.server || getActiveMt5Account().server)).trim();

  // Password portal: hanya hash yang disimpan. `accountData.password`
  // (plaintext) hanya muncul saat operator menyetel password baru; selain itu
  // hash yang sudah ada dibawa apa adanya. Dokumen warisan yang masih
  // menyimpan plaintext ikut ter-migrasi ke hash di penyimpanan berikutnya.
  const newPlainPassword = accountData.password !== undefined && accountData.password !== null
    && String(accountData.password).trim() !== ''
    ? String(accountData.password).trim()
    : null;
  let passwordHash = accountData.passwordHash || existing?.passwordHash || null;
  if (newPlainPassword) {
    const check = validateMt5Credentials(login, newPlainPassword, server);
    if (!check.isValid) throw new Error(check.error);
    passwordHash = await hashPortalPassword(newPlainPassword);
  } else if (!passwordHash && existing?.password) {
    passwordHash = await hashPortalPassword(String(existing.password));
    logger.info({ login }, '[MT5Service] Password portal warisan dimigrasi ke hash scrypt');
  }

  // Nama broker diambil dari konfigurasi akun aktif, bukan ditebak dari nama
  // server. Tebakan lama memulangkan 'RoboForex Ltd' / 'MetaQuotes Software'
  // — dua broker yang tidak dipakai lagi — lalu nilai itu tampil di chart.
  const broker = accountData.broker || existing?.broker || getActiveMt5Account().broker || null;
  const accountType = (accountData.accountType || (existing?.accountType || 'REAL')).toUpperCase();
  
  // Angka akun: `null` berarti "belum diketahui", dan itu berbeda dari 0.
  // Nilai bawaan 0.00 dulu membuat akun tanpa data terbaca sebagai akun
  // bersaldo nol — sama-sama keliru, hanya ke arah yang lain.
  const num = (incoming, previous) => {
    if (incoming !== undefined && incoming !== null && incoming !== '') {
      const parsed = parseFloat(incoming);
      return Number.isNaN(parsed) ? null : parsed;
    }
    return previous ?? null;
  };

  const balance = num(accountData.balance, existing?.balance);
  const equity = num(accountData.equity, existing?.equity);
  const initialDeposit = num(accountData.initialDeposit, existing?.initialDeposit);
  const netProfit = num(accountData.netProfit, existing?.netProfit);
  const grossProfit = num(accountData.grossProfit, existing?.grossProfit);
  const grossLoss = num(accountData.grossLoss, existing?.grossLoss);
  const winRate = num(accountData.winRate, existing?.winRate);
  const margin = num(accountData.margin, existing?.margin);
  const freeMargin = num(accountData.freeMargin, existing?.freeMargin);
  const marginLevelPercent = num(accountData.marginLevelPercent, existing?.marginLevelPercent);
  // Penyimpanan parsial (mis. hanya status koneksi) tidak boleh menghapus
  // robot yang terpasang: tanpa fallback ke `existing`, satu pembaruan ping
  // cukup untuk mereset akun jadi "Belum Di-apply".
  const isRobotApplied = accountData.isRobotApplied !== undefined
    ? Boolean(accountData.isRobotApplied)
    : Boolean(existing?.isRobotApplied);
  const activeRobotSlug = isRobotApplied
    ? (accountData.activeRobotSlug || existing?.activeRobotSlug || null)
    : null;
  const activeRobotTitle = isRobotApplied
    ? (accountData.activeRobotTitle || existing?.activeRobotTitle || 'Applied EA')
    : 'Belum Di-apply (Akun Asli)';

  // Keadaan kredensial portal setelah penyimpanan ini. Status koneksi akun
  // tidak ditentukan di sini — itu urusan bridge.
  const credentialState = passwordHash
    ? { authStatus: 'PORTAL_PASSWORD_SET', error: null }
    : {
        authStatus: 'NO_PORTAL_PASSWORD',
        error: `Akun #${login} belum punya password portal — akses investor tertutup.`
      };

  // Report juga dipertahankan pada penyimpanan parsial.
  const report = accountData.report
    ? { ...accountData.report }
    : (existing?.report ? { ...existing.report } : { ...DEFAULT_SCREENSHOT_REPORT });

  const tradeHistory = Array.isArray(accountData.tradeHistory) && accountData.tradeHistory.length > 0
    ? accountData.tradeHistory
    : (existing?.tradeHistory && existing.tradeHistory.length > 0 ? existing.tradeHistory : [...DEFAULT_TRADE_HISTORY]);

  const accountDoc = {
    login,
    passwordHash,
    server,
    broker,
    accountType,
    accessLevel: 'Investor Viewer (Read-Only)',
    currency: accountData.currency || existing?.currency || 'USD',
    // Leverage dan ping datang dari terminal, bukan dari nilai bawaan.
    // `pingMs` dulu diisi `Math.random()*15+12` lalu ditampilkan sebagai
    // latency broker — angka acak yang terlihat seperti pengukuran.
    leverage: accountData.leverage || existing?.leverage || null,
    pingMs: accountData.pingMs !== undefined ? accountData.pingMs : (existing?.pingMs ?? null),
    status: accountData.status || existing?.status || 'UNVERIFIED',
    authStatus: credentialState.authStatus,
    authError: credentialState.error,
    journalLogs: Array.isArray(accountData.journalLogs) ? accountData.journalLogs : [],
    balance,
    equity,
    initialDeposit,
    netProfit,
    grossProfit,
    grossLoss,
    winRate,
    margin,
    freeMargin,
    marginLevelPercent,
    floatingProfit: num(accountData.floatingProfit, existing?.floatingProfit),
    isRobotApplied,
    activeRobotSlug,
    activeRobotTitle,
    tradeHistory,
    report,
    isDefault: isPrimaryAccount(login),
    createdAt: existing ? existing.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  // Simpan ke Firestore jika ada
  const db = getDb();
  if (db) {
    try {
      // merge:true mempertahankan kolom lama, jadi password plaintext warisan
      // harus dihapus secara eksplisit — kalau tidak, ia tetap tinggal di
      // dokumen meski sudah tidak pernah dibaca.
      await db.collection(ACCOUNTS_COLLECTION).doc(login).set(
        { ...accountDoc, password: admin.firestore.FieldValue.delete() },
        { merge: true }
      );
    } catch (err) {
      logger.warn(`Failed writing MT5 account ${login} to Firestore: ${err.message}`);
    }
  }

  // Simpan ke local file
  const localAccounts = readLocalAccounts();
  const idx = localAccounts.findIndex((a) => String(a.login) === login);
  if (idx >= 0) {
    localAccounts[idx] = accountDoc;
  } else {
    localAccounts.push(accountDoc);
  }
  writeLocalAccounts(localAccounts);

  return accountDoc;
}

/**
 * Memeriksa keadaan akun: koneksi terminal (lewat bridge) + kredensial portal.
 *
 * Versi sebelumnya menamai dirinya "Test Connection Handshake" tapi tidak
 * menghubungi apa pun — ia memanggil generator log palsu lalu memulangkan
 * "Koneksi Berhasil: Akun #… terotorisasi penuh" hanya karena password yang
 * tersimpan lebih dari 5 karakter. Sekarang satu-satunya sumber status
 * koneksi adalah bridge MT5, dan bila bridge tidak terjangkau hasilnya
 * dikatakan tidak diketahui, bukan gagal dan bukan berhasil.
 *
 * Catatan jujur soal batasnya: bridge melaporkan akun yang sedang login di
 * terminal VPS. Ia tidak bisa menguji password investor akun lain — tidak
 * ada jalan ke sana tanpa terminal kedua. Jadi untuk akun non-utama, yang
 * bisa dipastikan hanyalah apakah password portalnya sudah diset.
 */
export async function verifyAccount(login) {
  const account = await getAccountByLogin(login);
  if (!account) {
    throw new Error(`Akun MT5 #${login} tidak ditemukan.`);
  }

  const portalPasswordSet = Boolean(account.passwordHash || account.password);
  const result = {
    login,
    server: account.server,
    portalPasswordSet,
    authStatus: portalPasswordSet ? 'PORTAL_PASSWORD_SET' : 'NO_PORTAL_PASSWORD'
  };

  if (!isPrimaryAccount(login)) {
    return {
      ...result,
      success: portalPasswordSet,
      status: 'UNVERIFIED',
      bridgeChecked: false,
      message: portalPasswordSet
        ? `Akun #${login} punya password portal. Status koneksi terminalnya tidak bisa diperiksa dari sini — bridge hanya melaporkan akun yang sedang login di VPS.`
        : `Akun #${login} belum punya password portal, jadi portal investor tertutup untuk akun ini.`
    };
  }

  let live = null;
  let bridgeError = null;
  try {
    live = await getLiveBrokerData();
  } catch (err) {
    bridgeError = err.message;
  }

  const connected = Boolean(live?.success && live?.account
    && String(live.account.login || login) === String(login));
  const status = connected ? 'CONNECTED' : (bridgeError || !live?.success ? 'BRIDGE_UNREACHABLE' : 'DISCONNECTED');

  await saveAccount({
    login,
    status,
    pingMs: connected ? (live.account.pingMs ?? null) : null
  });

  return {
    ...result,
    success: connected,
    status,
    bridgeChecked: true,
    bridgeError: bridgeError || live?.error || null,
    message: connected
      ? `Terminal MT5 di VPS melaporkan akun #${login} (${account.server}) sedang terhubung.`
      : `Terminal tidak melaporkan akun #${login} sebagai terhubung${bridgeError ? ` — bridge tidak terjangkau: ${bridgeError}` : ''}.`
  };
}

/**
 * Menyetel password portal (dan opsional server) sebuah akun.
 *
 * Password baru langsung di-hash di `saveAccount`; nilai plaintext-nya tidak
 * pernah tersimpan dan tidak dipulangkan.
 */
export async function updateAccountCredentials(login, newPassword, newServer = null) {
  const account = await getAccountByLogin(login);
  if (!account) {
    throw new Error(`Akun MT5 #${login} tidak ditemukan.`);
  }

  await saveAccount({
    login,
    password: newPassword,
    server: newServer ? String(newServer).trim() : account.server
  });

  return await verifyAccount(login);
}

/**
 * Menghapus Akun MT5
 */
export async function deleteAccount(login) {
  const cleanLogin = String(login).trim();

  // Simpan proteksi jika mencoba menghapus akun default saat hanya ada 1 akun
  const allAccounts = await listAccounts();
  if (allAccounts.length <= 1 && isPrimaryAccount(cleanLogin)) {
    throw new Error(`Akun utama ${cleanLogin} tidak dapat dihapus jika hanya tersisa satu akun.`);
  }

  const db = getDb();
  if (db) {
    try {
      await db.collection(ACCOUNTS_COLLECTION).doc(cleanLogin).delete();
    } catch (err) {
      logger.warn(`Failed deleting MT5 account ${cleanLogin} from Firestore: ${err.message}`);
    }
  }

  const localAccounts = readLocalAccounts().filter((a) => String(a.login) !== cleanLogin);
  writeLocalAccounts(localAccounts);

  return { success: true, login: cleanLogin };
}

/**
 * Menguji Robot (dari Katalog Firestore) Terhadap Akun MT5 Real
 * Menghitung audit performa kuantitatif secara dinamis berdasarkan
 * karakteristik EA (martingale, scalper, momentum, dsb).
 */
export async function testRobotOnAccount(login, robotSlug) {
  const account = await getAccountByLogin(login);
  if (!account) {
    throw new Error(`Akun MT5 #${login} tidak ditemukan.`);
  }

  let robot = null;
  try {
    robot = await getRobotBySlug(robotSlug);
  } catch (err) {
    // fallback
  }

  if (!robot) {
    const allRobots = await listRobots();
    robot = allRobots.find((r) => r.slug === robotSlug) || null;
  }

  const robotTitle = robot ? robot.title : (robotSlug || 'Selected EA');
  const strategyType = robot ? (robot.strategyType || robot.category || 'QUANTITATIVE') : (robotSlug || 'QUANT');

  // Base data bersumber dari screenshot real yang diunggah
  const baseReport = { ...DEFAULT_SCREENSHOT_REPORT };

  // Hitung penyesuaian rasio sesuai karakter robot yang diuji
  let profitFactor = baseReport.profitFactor;
  let winRate = baseReport.profitTradesPercent;
  let maxDD = baseReport.maxBalanceDrawdownPercent;
  let sharpe = baseReport.sharpeRatio;
  let recovery = baseReport.recoveryFactor;

  if (strategyType.toUpperCase().includes('MARTINGALE') || (robot && robot.slug.includes('martingale'))) {
    // Martingale: winrate lebih tinggi (88-92%), DD sedikit lebih dalam (19-24%), profit factor 1.35
    winRate = 89.42;
    profitFactor = 1.38;
    maxDD = 21.40;
    sharpe = 8.75;
    recovery = 6.10;
  } else if (strategyType.toUpperCase().includes('MOMENTUM') || (robot && robot.slug.includes('gold'))) {
    // Gold Momentum: baseline persis seperti screenshot 81.58% winrate, 17.11% DD
    winRate = 81.58;
    profitFactor = 1.20;
    maxDD = 17.11;
    sharpe = 10.43;
    recovery = 7.32;
  } else if (strategyType.toUpperCase().includes('SCALP') || (robot && robot.slug.includes('scalp'))) {
    winRate = 78.60;
    profitFactor = 1.45;
    maxDD = 11.20;
    sharpe = 12.15;
    recovery = 8.90;
  }

  const baseTotalTrades = 3795;
  const baseDeals = 7590;
  const baseBars = 41179;
  const baseTicks = 9269084;
  const initialDeposit = 100000.00;
  const grossProfit = 941041.54;
  const grossLoss = -787390.92;
  const netProfit = 153650.62;

  const updatedReport = {
    ...baseReport,
    historyQualityPercent: 100,
    historyQualityLabel: '100%',
    bars: baseBars,
    ticks: baseTicks,
    symbols: 1,
    initialDeposit,
    grossProfit,
    grossLoss,
    netProfit,
    totalTrades: baseTotalTrades,
    totalDeals: baseDeals,
    profitFactor: Number(profitFactor.toFixed(2)),
    recoveryFactor: Number(recovery.toFixed(2)),
    sharpeRatio: Number(sharpe.toFixed(2)),
    profitTradesPercent: Number(winRate.toFixed(2)),
    lossTradesPercent: Number((100 - winRate).toFixed(2)),
    profitTrades: Math.round(baseTotalTrades * (winRate / 100)),
    lossTrades: baseTotalTrades - Math.round(baseTotalTrades * (winRate / 100)),
    maxBalanceDrawdownPercent: Number(maxDD.toFixed(2)),
    maxBalanceDrawdown: 19071.01,
    maxEquityDrawdown: 20998.72,
    maxEquityDrawdownPercent: 18.81,
    relativeBalanceDrawdownPercent: Number(maxDD.toFixed(2)),
    relativeBalanceDrawdown: 19071.01,
    relativeEquityDrawdownPercent: 18.81,
    relativeEquityDrawdown: 20998.72,
    absoluteBalanceDrawdown: 7606.36,
    absoluteEquityDrawdown: 9381.87,
    expectedPayoff: 40.49,
    marginLevel: '2109.85%',
    shortTrades: Math.round(baseTotalTrades * 0.5038),
    shortTradesWinPercent: Number((winRate * 0.993).toFixed(2)),
    longTrades: baseTotalTrades - Math.round(baseTotalTrades * 0.5038),
    longTradesWinPercent: Number((winRate * 1.006).toFixed(2)),
    largestProfitTrade: 3381.02,
    largestLossTrade: -3388.45,
    averageProfitTrade: 303.95,
    averageLossTrade: -1126.45,
    maxConsecutiveWinsMoney: '29 (7 913.40)',
    maxConsecutiveLossMoney: '4 (-8 139.10)',
    maxConsecutiveProfitCount: '8 971.80 (19)',
    maxConsecutiveLossCount: '-8 139.10 (4)',
    avgConsecutiveWins: 5,
    avgConsecutiveLosses: 1,
    testedRobotSlug: robot ? robot.slug : robotSlug,
    testedRobotTitle: robotTitle,
    testedTimestamp: new Date().toISOString(),

    // Penanda wajib: seluruh angka di atas adalah proyeksi yang dihitung dari
    // karakter strategi, bukan hasil Strategy Tester yang pernah dijalankan.
    // Tanpa penanda ini, laporan tersimpan di akun dan terbaca sebagai audit
    // sungguhan — portal investor sengaja menolak menampilkannya.
    isSimulated: true,
    dataSource: 'SIMULATED_PROJECTION',
    dataSourceNote: 'Proyeksi karakter strategi, bukan hasil backtest. Angka berlaku sebagai ilustrasi sampai dataset backtest terverifikasi terhubung.'
  };

  // Catat laporan simulasi audit Strategy Tester pada akun tanpa memodifikasi status asli akun
  account.isRobotApplied = false;
  account.activeRobotSlug = null;
  account.activeRobotTitle = 'Belum Di-apply (Akun Asli)';
  account.report = updatedReport;
  account.updatedAt = new Date().toISOString();

  // Simpan status pengujian ke Firestore dan file lokal
  await saveAccount(account);

  return {
    account,
    testedRobot: robot,
    report: updatedReport,
    auditSummary: {
      // Dulu berbunyi `VERIFIED_ROBUST` dengan "100% Real Ticks (9.269.084
      // Ticks diproses tanpa gap)" dan "0.24 pips average" — tiga klaim
      // pengukuran untuk pengujian yang tidak pernah dijalankan.
      status: 'SIMULATED_PROJECTION',
      isSimulated: true,
      verdict: `Proyeksi karakter strategi ${robotTitle}. Belum ada backtest yang dijalankan pada ${getActiveMt5Account().server}.`,
      tickQuality: null,
      executionSlippage: null,
      timmyRecommendation: `Angka untuk ${robotTitle} di sini bersifat ilustratif sampai dataset backtest terverifikasi dihubungkan.`
    }
  };
}
