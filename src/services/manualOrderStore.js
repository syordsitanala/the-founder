/**
 * ============================================================
 * manualOrderStore.js — Status Kartu Order Manual (Firestore)
 * ============================================================
 * Koleksi `founder_manual_orders`, satu dokumen per kartu (ID 10
 * karakter = clientOrderId yang dikirim ke bridge).
 *
 * Perpindahan status memakai transaksi compare-and-set: tombol Kirim
 * yang ditekan dua kali, atau webhook Telegram yang dikirim ulang, hanya
 * memenangkan SATU perpindahan PREVIEWED -> SUBMITTING. Yang kedua
 * mendapat { ok: false } dan tidak memanggil bridge.
 *
 * Cloud Run scale-to-zero menghapus memori, jadi Firestore adalah sumber
 * kebenaran; versi memori hanya untuk uji dan mode lokal tanpa Firestore.
 * ============================================================
 */

import admin from 'firebase-admin';

export const MANUAL_ORDERS_COLLECTION = 'founder_manual_orders';

function nowIso(now) {
  return new Date(now()).toISOString();
}

export function createMemoryManualOrderStore({ now = () => Date.now() } = {}) {
  const docs = new Map();
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  return {
    kind: 'memory',
    async create(id, data) {
      if (docs.has(id)) throw new Error(`Dokumen ${id} sudah ada`);
      const doc = { ...clone(data), id, createdAt: nowIso(now), updatedAt: nowIso(now), statusHistory: [] };
      docs.set(id, doc);
      return clone(doc);
    },
    async get(id) {
      return clone(docs.get(id)) ?? null;
    },
    async update(id, patch) {
      const cur = docs.get(id);
      if (!cur) return null;
      const next = { ...cur, ...clone(patch), updatedAt: nowIso(now) };
      docs.set(id, next);
      return clone(next);
    },
    async transition(id, fromStatuses, toStatus, patch = {}) {
      const cur = docs.get(id);
      if (!cur) return { ok: false, reason: 'NOT_FOUND' };
      if (!fromStatuses.includes(cur.status)) return { ok: false, reason: 'BAD_STATE', current: cur.status, doc: clone(cur) };
      const at = nowIso(now);
      const next = {
        ...cur,
        ...clone(patch),
        status: toStatus,
        updatedAt: at,
        statusHistory: [...(cur.statusHistory || []), { at, from: cur.status, to: toStatus }]
      };
      docs.set(id, next);
      return { ok: true, doc: clone(next) };
    },
    async listByStatus(login, statuses) {
      return [...docs.values()].filter((d) => d.login === String(login) && statuses.includes(d.status)).map(clone);
    },
    _dump: () => [...docs.values()].map(clone)
  };
}

export function createFirestoreManualOrderStore(db, { now = () => Date.now() } = {}) {
  const col = db.collection(MANUAL_ORDERS_COLLECTION);
  const FieldValue = admin.firestore.FieldValue;
  return {
    kind: 'firestore',
    async create(id, data) {
      const at = nowIso(now);
      const doc = { ...data, id, createdAt: at, updatedAt: at, statusHistory: [] };
      await col.doc(id).create(doc);
      return doc;
    },
    async get(id) {
      const snap = await col.doc(id).get();
      return snap.exists ? snap.data() : null;
    },
    async update(id, patch) {
      await col.doc(id).set({ ...patch, updatedAt: nowIso(now) }, { merge: true });
      return this.get(id);
    },
    async transition(id, fromStatuses, toStatus, patch = {}) {
      const ref = col.doc(id);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return { ok: false, reason: 'NOT_FOUND' };
        const cur = snap.data();
        if (!fromStatuses.includes(cur.status)) return { ok: false, reason: 'BAD_STATE', current: cur.status, doc: cur };
        const at = nowIso(now);
        const update = {
          ...patch,
          status: toStatus,
          updatedAt: at,
          statusHistory: FieldValue.arrayUnion({ at, from: cur.status, to: toStatus })
        };
        tx.update(ref, update);
        return {
          ok: true,
          doc: { ...cur, ...patch, status: toStatus, updatedAt: at, statusHistory: [...(cur.statusHistory || []), { at, from: cur.status, to: toStatus }] }
        };
      });
    },
    async listByStatus(login, statuses) {
      // Satu filter saja (tanpa indeks komposit); saring login di sini.
      const snap = await col.where('status', 'in', statuses).get();
      return snap.docs.map((d) => d.data()).filter((d) => d.login === String(login));
    }
  };
}

let defaultStore = null;

/** Firestore bila tersedia, memori bila tidak (mis. jalan lokal tanpa kredensial). */
export function getDefaultManualOrderStore() {
  if (defaultStore) return defaultStore;
  try {
    if (admin.apps && admin.apps.length > 0) {
      defaultStore = createFirestoreManualOrderStore(admin.firestore());
      return defaultStore;
    }
  } catch {
    // jatuh ke memori
  }
  defaultStore = createMemoryManualOrderStore();
  return defaultStore;
}

export default { createMemoryManualOrderStore, createFirestoreManualOrderStore, getDefaultManualOrderStore, MANUAL_ORDERS_COLLECTION };
