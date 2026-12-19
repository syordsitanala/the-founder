/**
 * ============================================================
 * secondaryAccountRisk.js — Kill-Switch & HWM Terisolasi per Akun
 * ============================================================
 * riskKernel.js (berkas terkunci) menyimpan state kill-switch di DUA
 * tempat yang sama-sama global:
 *   1. variabel modul `memoryRiskState` (latch satu arah + HWM)
 *   2. dokumen Firestore `founder_risk_killswitch/master`
 *
 * Kalau akun kedua memakai instance yang sama, HWM-nya bercampur dengan
 * akun utama: puncak $25.000 di akun kedua membuat ekuitas $9.950 akun
 * utama terbaca -60% dan kill-switch utama terkunci permanen.
 *
 * Isolasi tanpa menyentuh berkas terkunci:
 *   1. Instance modul terpisah — Node memuat modul ESM yang sama dua kali
 *      bila URL-nya beda query (`riskKernel.js?account=<login>`), jadi
 *      `memoryRiskState` akun kedua tidak berbagi memori dengan akun utama.
 *   2. dbOverride bernamespace — kernel menerima parameter dbOverride;
 *      dokumen `master` dipetakan ke `master__acct_<login>`.
 *
 * Akun utama tetap memakai impor biasa + dokumen `master`, tanpa perubahan.
 * ============================================================
 */

import admin from 'firebase-admin';

const kernelCache = new Map();

/**
 * Instance riskKernel khusus satu akun (memori terpisah dari akun utama).
 *
 * @param {string|number} login
 */
export function getIsolatedRiskKernel(login) {
  const key = String(login || '').trim();
  if (!key) throw new Error('getIsolatedRiskKernel butuh nomor login.');
  if (!kernelCache.has(key)) {
    const url = new URL(`../core/riskKernel.js?account=${encodeURIComponent(key)}`, import.meta.url);
    kernelCache.set(key, import(url.href));
  }
  return kernelCache.get(key);
}

export function namespacedDocId(docId, login) {
  return `${docId}__acct_${String(login).trim()}`;
}

/**
 * Pembungkus Firestore yang hanya mengganti ID dokumen. Kernel memakai
 * `db.collection(name).doc(id).get()/.set()`, jadi permukaan ini cukup.
 *
 * @param {*} realDb  instance Firestore, atau null (mode memori/uji)
 * @param {string|number} login
 * @returns {null | { collection: (name: string) => { doc: (id: string) => any } }}
 */
export function createNamespacedRiskDb(realDb, login) {
  if (!realDb) return null;
  return {
    collection(name) {
      const col = realDb.collection(name);
      return {
        doc(id) {
          return col.doc(namespacedDocId(id, login));
        }
      };
    }
  };
}

function defaultDb() {
  try {
    return admin.apps && admin.apps.length > 0 ? admin.firestore() : null;
  } catch {
    return null;
  }
}

/**
 * Paket risiko akun kedua: kernel terisolasi + dbOverride siap pakai.
 *
 * @param {string|number} login
 * @param {{ db?: * }} [options]  db: null = paksa mode memori
 */
export async function getSecondaryRiskContext(login, options = {}) {
  const kernel = await getIsolatedRiskKernel(login);
  const realDb = options.db !== undefined ? options.db : defaultDb();
  const dbOverride = createNamespacedRiskDb(realDb, login);
  // Kernel membedakan `undefined` (pakai Firestore default) dari `null`
  // (tanpa Firestore). Akun kedua tidak boleh jatuh ke dokumen default.
  const dbArg = dbOverride === null ? null : dbOverride;
  const floorEquityUsd = kernel.HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD *
    (1 - kernel.HARD_RISK_CONSTITUTION.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT / 100);
  return {
    kernel,
    dbArg,
    floorEquityUsd,
    loadState: () => kernel.loadPersistentRiskState(dbArg),
    syncHwm: (account) => kernel.syncHighWaterMarkAndCheckKillSwitch(account, dbArg)
  };
}

export default {
  getIsolatedRiskKernel,
  createNamespacedRiskDb,
  getSecondaryRiskContext,
  namespacedDocId
};
