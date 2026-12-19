/**
 * ============================================================
 * adminWhitelistService.js — Multi-Channel Admin Whitelist Manager
 * ============================================================
 * Mengelola otorisasi hak akses Admin untuk ekosistem The Founder & TheFounderAI bot.
 * Mendukung otorisasi melalui:
 * 1. Telegram Chat ID (e.g. 1419274257)
 * 2. Nomor Telepon Telegram / WhatsApp (e.g. 6283890824280 / +628xxx)
 * 3. Firestore Persistent Storage (Collection: telegram_admin_whitelist)
 * 4. Local File & In-Memory Fast Cache (data/telegram_admin_whitelist.json)
 * 5. Kartu Kontak Telegram (request_contact: true)
 * Attribution: Engineered by Syord Sitanala.
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import admin from 'firebase-admin';
import logger from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WHITELIST_FILE = path.join(__dirname, '..', '..', 'data', 'telegram_admin_whitelist.json');
const WHITELIST_COLLECTION = 'telegram_admin_whitelist';

// Super Admin Abadi (Kak Josh)
const MASTER_CHAT_ID = process.env.TELEGRAM_ADMIN_CHAT_ID || process.env.TELEGRAM_CHAT_ID || '1419274257';
const MASTER_PHONE = '6283890824280';

// In-memory cache untuk verifikasi super cepat (<1ms) per incoming update
let inMemoryWhitelist = null;
let isFirestoreSynced = false;

function getDb() {
  try {
    if (!admin.apps || admin.apps.length === 0) {
      if (process.env.GOOGLE_CLOUD_PROJECT) {
        admin.initializeApp({
          projectId: process.env.GOOGLE_CLOUD_PROJECT
        });
      }
    }
    if (admin.apps && admin.apps.length > 0) {
      return admin.firestore();
    }
  } catch (err) {
    // Firestore not initialized
  }
  return null;
}

/**
 * Membersihkan nomor telepon hanya menjadi angka standar Indonesia (628xxx)
 */
export function cleanPhoneDigits(phone) {
  if (!phone) return '';
  let digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('0')) {
    digits = '62' + digits.slice(1);
  } else if (!digits.startsWith('62') && digits.length >= 9) {
    digits = '62' + digits;
  }
  return digits;
}

/**
 * Membaca data whitelist lokal dari disk
 */
function loadLocalWhitelist() {
  try {
    if (fs.existsSync(WHITELIST_FILE)) {
      const content = fs.readFileSync(WHITELIST_FILE, 'utf-8');
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    logger.debug({ err: err.message }, '[AdminWhitelist] Error loading local whitelist file');
  }
  return [];
}

/**
 * Menyimpan data whitelist lokal ke disk
 */
function saveLocalWhitelist(data) {
  try {
    const dir = path.dirname(WHITELIST_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(WHITELIST_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err) {
    logger.error({ err: err.message }, '[AdminWhitelist] Error saving local whitelist file');
  }
}

/**
 * Memastikan in-memory cache terisi
 */
function getActiveList() {
  if (!inMemoryWhitelist) {
    inMemoryWhitelist = loadLocalWhitelist();
  }
  return inMemoryWhitelist;
}

/**
 * Sinkronisasi Firestore Collection telegram_admin_whitelist ke in-memory & file lokal
 */
export async function syncWhitelistFromFirestore() {
  const db = getDb();
  if (!db) return getActiveList();

  try {
    const snap = await db.collection(WHITELIST_COLLECTION).get();
    const firestoreAdmins = [];

    if (snap.empty) {
      // Seed Master Admin ke Firestore jika koleksi masih kosong
      const masterRecord = {
        adminId: 'ADM-MASTER-JOSH',
        chatId: String(MASTER_CHAT_ID),
        phoneNumber: MASTER_PHONE,
        name: 'Josh (Master Admin)',
        role: 'SUPER_ADMIN',
        source: 'CORE_SYSTEM',
        addedAt: '2026-09-01T00:00:00.000Z',
        verifiedAt: '2026-09-01T00:00:00.000Z'
      };
      await db.collection(WHITELIST_COLLECTION).doc(masterRecord.adminId).set(masterRecord);
      firestoreAdmins.push(masterRecord);
      logger.info(`🔥 [AdminWhitelist] Master Admin seeded to Firestore (${WHITELIST_COLLECTION})`);
    } else {
      snap.forEach((doc) => {
        const d = doc.data();
        if (d && (d.chatId || d.phoneNumber || d.adminId)) {
          firestoreAdmins.push(d);
        }
      });
    }

    // Gabungkan dengan data lokal jika ada item yang belum tersimpan di Firestore
    const localList = loadLocalWhitelist();
    for (const localItem of localList) {
      if (!firestoreAdmins.some((f) => f.adminId === localItem.adminId || (localItem.phoneNumber && f.phoneNumber === localItem.phoneNumber))) {
        firestoreAdmins.push(localItem);
        // Async upload ke Firestore
        const docId = localItem.adminId || `ADM-${Date.now().toString(36).toUpperCase()}`;
        db.collection(WHITELIST_COLLECTION).doc(docId).set(localItem, { merge: true }).catch(() => {});
      }
    }

    inMemoryWhitelist = firestoreAdmins;
    saveLocalWhitelist(inMemoryWhitelist);
    isFirestoreSynced = true;
    logger.info(`🔥 [AdminWhitelist] Synced ${firestoreAdmins.length} admins from Firestore.`);
    return inMemoryWhitelist;
  } catch (err) {
    logger.warn(`⚠️ [AdminWhitelist] Firestore sync fallback to local: ${err.message}`);
    return getActiveList();
  }
}

// Inisialisasi sinkronisasi Firestore di latar belakang
syncWhitelistFromFirestore().catch(() => {});

/**
 * Mengambil daftar seluruh admin aktif (Master + Firestore/Cache).
 * Tidak ada lagi cadangan dari ADMIN_NUMBERS (daftar admin bot gereja).
 */
export function listAdmins() {
  const cached = getActiveList();

  const combined = [
    {
      chatId: String(MASTER_CHAT_ID),
      phoneNumber: MASTER_PHONE,
      name: 'Josh (Master Admin)',
      role: 'SUPER_ADMIN',
      source: 'CORE_SYSTEM',
      addedAt: '2026-09-01T00:00:00.000Z'
    }
  ];

  // Gabungkan dari database Firestore / file lokal
  cached.forEach((item) => {
    const existingIndex = combined.findIndex(
      (a) => (item.chatId && a.chatId === String(item.chatId)) ||
             (item.phoneNumber && cleanPhoneDigits(a.phoneNumber) === cleanPhoneDigits(item.phoneNumber))
    );

    if (existingIndex >= 0) {
      combined[existingIndex] = { ...combined[existingIndex], ...item };
    } else {
      combined.push(item);
    }
  });

  return combined;
}

/**
 * Mengecek apakah chatId atau phoneNumber adalah Admin
 * @param {string|number} chatId 
 * @param {string} [phoneNumber=null]
 * @returns {boolean}
 */
export function isAdmin(chatId, phoneNumber = null) {
  const cId = chatId ? String(chatId).trim() : null;
  const pNum = phoneNumber ? cleanPhoneDigits(phoneNumber) : null;

  // 1. Cek Master Super Admin
  if (cId && cId === String(MASTER_CHAT_ID)) return true;
  if (pNum && pNum === MASTER_PHONE) return true;

  // 2. Cek Whitelist Aktif (In-Memory / Firestore)
  const admins = listAdmins();
  return admins.some((a) => {
    const matchChat = cId && a.chatId && String(a.chatId) === cId;
    const matchPhone = pNum && a.phoneNumber && cleanPhoneDigits(a.phoneNumber) === pNum;
    return matchChat || matchPhone;
  });
}

/**
 * Menambahkan Admin Baru ke Whitelist (Firestore + In-Memory + Disk)
 * @param {Object} param0
 * @param {string} param0.identifier - Nomor telepon, Chat ID, atau Username Telegram
 * @param {string} [param0.name='Admin'] - Nama admin
 * @param {string} [param0.addedBy='Super Admin'] - Pengubah
 */
export function addAdmin({ identifier, name = 'Admin', addedBy = 'Super Admin' }) {
  if (!identifier) return { success: false, detail: 'Identifier admin wajib diisi' };

  const raw = String(identifier).trim();
  let isPhone = false;
  let normalizedPhone = null;
  let targetChatId = null;
  let username = null;

  // Deteksi nomor telepon vs chat ID vs username
  if (raw.startsWith('+') || raw.startsWith('08') || raw.startsWith('628') || /[-\s]/.test(raw)) {
    normalizedPhone = cleanPhoneDigits(raw);
    isPhone = true;
  } else if (raw.startsWith('@')) {
    username = raw.replace(/^@/, '');
  } else if (/^-?\d+$/.test(raw)) {
    // Numeric / Telegram Chat ID
    targetChatId = raw;
  } else {
    username = raw;
  }

  const list = getActiveList();

  // Cek apakah sudah terdaftar
  const existing = list.find((a) =>
    (normalizedPhone && a.phoneNumber && cleanPhoneDigits(a.phoneNumber) === normalizedPhone) ||
    (targetChatId && a.chatId && String(a.chatId) === targetChatId) ||
    (username && a.username && a.username.toLowerCase() === username.toLowerCase())
  );

  if (existing) {
    existing.name = name || existing.name;
    existing.role = 'ADMIN';
    existing.updatedAt = new Date().toISOString();
    existing.updatedBy = addedBy;
    saveLocalWhitelist(list);

    // Persist ke Firestore
    const db = getDb();
    if (db && existing.adminId) {
      db.collection(WHITELIST_COLLECTION).doc(existing.adminId).set(existing, { merge: true }).catch((e) => {
        logger.warn(`Failed persisting updated admin to Firestore: ${e.message}`);
      });
    }

    return { success: true, isUpdated: true, admin: existing };
  }

  const adminId = `ADM-${Date.now().toString(36).toUpperCase()}`;
  const newAdmin = {
    adminId,
    chatId: targetChatId,
    phoneNumber: normalizedPhone,
    username,
    name,
    role: 'ADMIN',
    source: isPhone ? 'PHONE_WHITELIST' : 'MANUAL_ENTRY',
    addedAt: new Date().toISOString(),
    addedBy
  };

  list.push(newAdmin);
  saveLocalWhitelist(list);

  // Persist ke Firestore
  const db = getDb();
  if (db) {
    db.collection(WHITELIST_COLLECTION).doc(adminId).set(newAdmin, { merge: true }).catch((e) => {
      logger.warn(`Failed persisting new admin to Firestore: ${e.message}`);
    });
  }

  logger.info({ newAdmin }, '🛡️ [AdminWhitelist] Admin baru berhasil didaftarkan ke Firestore & Cache');
  return { success: true, isNew: true, admin: newAdmin };
}

/**
 * Menghapus Admin dari Whitelist (Firestore + In-Memory + Disk)
 * @param {string} identifier - Nomor telepon atau Chat ID
 */
export function removeAdmin(identifier) {
  const raw = String(identifier).trim();
  const phone = cleanPhoneDigits(raw);

  // Proteksi Master Admin
  if (raw === String(MASTER_CHAT_ID) || phone === MASTER_PHONE) {
    return { success: false, detail: 'Master Super Admin Josh tidak dapat dihapus!' };
  }

  const list = getActiveList();
  const index = list.findIndex((a) =>
    (a.chatId && String(a.chatId) === raw) ||
    (a.phoneNumber && cleanPhoneDigits(a.phoneNumber) === phone) ||
    (a.adminId && a.adminId.toUpperCase() === raw.toUpperCase()) ||
    (a.username && a.username.toLowerCase() === raw.replace(/^@/, '').toLowerCase())
  );

  if (index === -1) {
    return { success: false, detail: 'Admin tidak ditemukan di daftar whitelist' };
  }

  const removed = list.splice(index, 1)[0];
  saveLocalWhitelist(list);

  // Hapus dari Firestore
  const db = getDb();
  if (db && removed.adminId) {
    db.collection(WHITELIST_COLLECTION).doc(removed.adminId).delete().catch((e) => {
      logger.warn(`Failed deleting admin from Firestore: ${e.message}`);
    });
  }

  logger.info({ removed }, '🗑️ [AdminWhitelist] Admin berhasil dihapus dari Firestore & Cache');
  return { success: true, removed };
}

/**
 * Verifikasi Kontak Telepon yang Dikirim Pengguna di Telegram
 * @param {string|number} chatId 
 * @param {Object} contact - msg.contact Telegram
 * @param {Object} userDetails - Informasi pengguna pengirim
 */
export function verifyTelegramContact(chatId, contact, userDetails = {}) {
  if (!contact || !contact.phone_number) {
    return { success: false, detail: 'Data kontak tidak valid' };
  }

  const normalized = cleanPhoneDigits(contact.phone_number);
  const admins = listAdmins();

  // Cari apakah nomor telepon ini ada di whitelist
  const matchedAdmin = admins.find((a) => a.phoneNumber && cleanPhoneDigits(a.phoneNumber) === normalized);

  if (!matchedAdmin) {
    return {
      success: false,
      detail: `Nomor telepon Anda (+${normalized}) belum terdaftar dalam Whitelist Admin The Founder. Hubungi Super Admin untuk menambahkan nomor Anda.`
    };
  }

  // Tautkan Telegram chatId pengguna ini ke whitelist secara permanen
  const list = getActiveList();
  let target = list.find((a) => a.phoneNumber && cleanPhoneDigits(a.phoneNumber) === normalized);

  if (!target) {
    target = {
      adminId: `ADM-${Date.now().toString(36).toUpperCase()}`,
      phoneNumber: normalized,
      role: 'ADMIN',
      addedAt: new Date().toISOString(),
      source: 'CONTACT_VERIFIED'
    };
    list.push(target);
  }

  target.chatId = String(chatId);
  target.name = userDetails.first_name || target.name || 'Verified Admin';
  target.username = userDetails.username || target.username || null;
  target.verifiedAt = new Date().toISOString();

  saveLocalWhitelist(list);

  // Persist ke Firestore
  const db = getDb();
  if (db && target.adminId) {
    db.collection(WHITELIST_COLLECTION).doc(target.adminId).set(target, { merge: true }).catch((e) => {
      logger.warn(`Failed updating verified contact in Firestore: ${e.message}`);
    });
  }

  logger.info({ chatId, phone: normalized }, '🎉 [AdminWhitelist] Kontak Telegram berhasil diverifikasi dan disimpan ke Firestore!');
  return { success: true, admin: target };
}

export default {
  listAdmins,
  isAdmin,
  addAdmin,
  removeAdmin,
  verifyTelegramContact,
  syncWhitelistFromFirestore
};
