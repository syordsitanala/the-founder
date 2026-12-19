/**
 * ============================================================
 * profitSharingInvoiceService.js — Profit Sharing Invoicing & HWM
 * ============================================================
 * Modul pembuatan tagihan komisi bagi hasil 20% berbasis
 * High-Water Mark (HWM) dengan saluran pembayaran Crypto USDT TRC20
 * dan Transfer Bank / QRIS.
 * Terintegrasi penuh ke Google Cloud Firestore (Collection: founder_invoices).
 * Attribution: Engineered by Syord Sitanala.
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import admin from 'firebase-admin';
import { getAccountByLogin } from './mt5Service.js';
import * as telegramService from './telegramService.js';
import { getDefaultMt5Login } from '../config/mt5Account.js';
import logger from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INVOICES_FILE = path.join(__dirname, '..', '..', 'data', 'founder_invoices.json');
const INVOICES_COLLECTION = 'founder_invoices';

const USD_TO_IDR_RATE = 16250;

/**
 * Detail pembayaran dibaca dari environment, tidak pernah ditulis di kode:
 *   FOUNDER_PAYMENT_BANK_NAME     nama bank (mis. BCA)
 *   FOUNDER_PAYMENT_BANK_HOLDER   nama pemilik rekening
 *   FOUNDER_PAYMENT_BANK_ACCOUNT  nomor rekening
 *   FOUNDER_PAYMENT_USDT_TRC20    alamat wallet USDT (jaringan TRON / TRC20)
 * Nilai yang kosong tampil sebagai PAYMENT_NOT_CONFIGURED di invoice, bukan error.
 */
export const PAYMENT_NOT_CONFIGURED = 'belum dikonfigurasi (not configured)';

export function getPaymentDetails(env = process.env) {
  const read = (name) => String(env[name] || '').trim() || null;
  return {
    bankName: read('FOUNDER_PAYMENT_BANK_NAME'),
    accountHolder: read('FOUNDER_PAYMENT_BANK_HOLDER'),
    bankAccount: read('FOUNDER_PAYMENT_BANK_ACCOUNT'),
    usdtAddress: read('FOUNDER_PAYMENT_USDT_TRC20')
  };
}

/**
 * Detail pembayaran yang ditampilkan untuk satu invoice: nilai yang tersimpan
 * di invoice lebih dulu (detail saat invoice terbit), lalu environment saat ini.
 */
function resolveInvoicePayment(invoice = {}) {
  const env = getPaymentDetails();
  return {
    bankName: invoice.bankName || env.bankName || null,
    accountHolder: invoice.accountHolder || env.accountHolder || null,
    bankAccount: invoice.bcaNumber || env.bankAccount || null,
    usdtAddress: invoice.usdtAddress || env.usdtAddress || null
  };
}

/**
 * Invoice dengan detail pembayaran yang terisi: yang kosong di dokumen
 * diambil dari environment saat ini (null bila memang belum dikonfigurasi).
 */
export function withPaymentDetails(invoice) {
  if (!invoice) return invoice;
  const pay = resolveInvoicePayment(invoice);
  return {
    ...invoice,
    usdtAddress: pay.usdtAddress,
    bcaNumber: pay.bankAccount,
    bankName: pay.bankName,
    accountHolder: pay.accountHolder
  };
}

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
    // ignore
  }
  return null;
}

function loadLocalInvoices() {
  try {
    if (fs.existsSync(INVOICES_FILE)) {
      const data = JSON.parse(fs.readFileSync(INVOICES_FILE, 'utf-8'));
      if (Array.isArray(data)) return data;
    }
  } catch (e) {}
  return [];
}

function saveLocalInvoices(invoices) {
  try {
    const dir = path.dirname(INVOICES_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(INVOICES_FILE, JSON.stringify(invoices, null, 2), 'utf-8');
  } catch (err) {
    logger.error({ err: err.message }, '[InvoiceService] Failed to save local invoices');
  }
}

/**
 * Sinkronisasi invoice lokal ke Firestore jika di cloud belum ada
 */
export async function seedInvoicesIfEmpty() {
  const db = getDb();
  if (!db) return;

  try {
    const snap = await db.collection(INVOICES_COLLECTION).limit(1).get();
    if (snap.empty) {
      const locals = loadLocalInvoices();
      if (locals.length > 0) {
        logger.info(`🌱 Seeding ${locals.length} existing invoices to Firestore (${INVOICES_COLLECTION})...`);
        const batch = db.batch();
        for (const inv of locals) {
          if (inv.invoiceId) {
            batch.set(db.collection(INVOICES_COLLECTION).doc(inv.invoiceId), inv, { merge: true });
          }
        }
        await batch.commit();
        logger.info('✅ Invoices seeded successfully to Firestore.');
      }
    }
  } catch (err) {
    logger.warn(`⚠️ Firestore invoice seed error: ${err.message}`);
  }
}

// Inisialisasi seeding invoice
seedInvoicesIfEmpty().catch(() => {});

/**
 * Mengambil daftar invoice (bisa difilter berdasarkan login MT5)
 */
export async function listInvoices(login = null) {
  await seedInvoicesIfEmpty();
  const db = getDb();
  let list = [];

  if (db) {
    try {
      let query = db.collection(INVOICES_COLLECTION);
      if (login) {
        query = query.where('login', '==', String(login));
      }
      const snap = await query.get();
      if (!snap.empty) {
        snap.forEach((doc) => {
          list.push(doc.data());
        });
        list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      }
    } catch (err) {
      logger.warn(`Failed reading invoices from Firestore: ${err.message}. Using local file.`);
    }
  }

  if (list.length === 0) {
    const locals = loadLocalInvoices();
    list = login ? locals.filter((inv) => String(inv.login) === String(login)) : locals;
    list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  }

  return list.map(withPaymentDetails);
}

/**
 * Mengambil satu invoice berdasarkan invoiceId
 */
export async function getInvoiceById(invoiceId) {
  if (!invoiceId) return null;
  const db = getDb();

  if (db) {
    try {
      const doc = await db.collection(INVOICES_COLLECTION).doc(invoiceId).get();
      if (doc.exists) return doc.data();
    } catch (err) {
      logger.warn(`Failed fetching invoice ${invoiceId} from Firestore: ${err.message}`);
    }
  }

  const locals = loadLocalInvoices();
  return locals.find((inv) => inv.invoiceId === invoiceId) || null;
}

/**
 * Membuat Invoice Tagihan Bagi Hasil 20%
 */
export async function createInvoice(login = null, customProfit = null, clientChatId = null, clientName = 'Trader') {
  login = login || getDefaultMt5Login();
  const account = await getAccountByLogin(login);

  // Invoice adalah dokumen tagihan. Versi sebelumnya memulangkan laba
  // $1.000,00 saat akun tidak ditemukan, dan `Number(null)` → 0 saat laba
  // belum diketahui — dua-duanya menerbitkan tagihan atas angka yang tidak
  // pernah diukur. Lebih baik gagal dengan sebab yang jelas.
  const resolvedProfit = customProfit !== null && customProfit !== undefined && customProfit !== ''
    ? Number(customProfit)
    : (account?.netProfit ?? null);

  if (resolvedProfit === null || Number.isNaN(resolvedProfit)) {
    throw new Error(
      `Tidak bisa menerbitkan invoice untuk akun #${login}: laba bersih belum diketahui. ` +
      'Pastikan bridge MT5 terjangkau, atau kirim nilai profit secara eksplisit.'
    );
  }

  const netProfit = resolvedProfit;

  const clientShare = netProfit * 0.80;
  const commissionUsd = netProfit * 0.20;
  const commissionIdr = Math.round(commissionUsd * USD_TO_IDR_RATE);

  const invoiceId = `INV-GT-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
  const payment = getPaymentDetails();

  const invoiceRecord = {
    invoiceId,
    login: String(login),
    clientName,
    clientChatId: clientChatId ? String(clientChatId) : '1419274257',
    createdAt: new Date().toISOString(),
    netProfit: Number(netProfit.toFixed(2)),
    clientShare: Number(clientShare.toFixed(2)),
    commissionUsd: Number(commissionUsd.toFixed(2)),
    commissionIdr,
    status: 'UNPAID', // UNPAID, PENDING_CONFIRMATION, PAID
    usdtAddress: payment.usdtAddress,
    bcaNumber: payment.bankAccount,
    bankName: payment.bankName,
    accountHolder: payment.accountHolder
  };

  // Simpan ke Firestore
  const db = getDb();
  if (db) {
    try {
      await db.collection(INVOICES_COLLECTION).doc(invoiceId).set(invoiceRecord, { merge: true });
      logger.info(`🔥 [InvoiceService] Invoice ${invoiceId} saved to Firestore.`);
    } catch (err) {
      logger.warn(`Failed writing invoice to Firestore: ${err.message}`);
    }
  }

  // Simpan ke file lokal (mirror)
  const invoices = loadLocalInvoices();
  invoices.unshift(invoiceRecord);
  saveLocalInvoices(invoices);

  logger.info({ invoiceId, login, commissionUsd }, '🧾 [InvoiceService] Invoice created successfully');

  return invoiceRecord;
}

/**
 * Format Kartu Tagihan Invoice untuk Telegram
 */
export function formatInvoiceTelegramCard(invoice) {
  const pay = resolveInvoicePayment(invoice);
  const shown = (value) => (value ? value : `⚠️ ${PAYMENT_NOT_CONFIGURED}`);
  const qrUrl = pay.usdtAddress
    ? `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(pay.usdtAddress)}`
    : null;

  const html = `
🧾 <b>FAKTUR BAGI HASIL • THE FOUNDER EA</b>
<i>Engineered by Syord Sitanala • High-Water Mark Standard</i>
━━━━━━━━━━━━━━━━━━━━
<b>No. Invoice:</b> <code>${invoice.invoiceId}</code>
<b>Akun MT5:</b> <code>#${invoice.login}</code>
<b>Status:</b> ⏳ <b>${invoice.status}</b>
━━━━━━━━━━━━━━━━━━━━
📊 <b>Rincian Keuntungan Bersih:</b>
• Total Laba Akun: <b>+$${invoice.netProfit.toLocaleString('en-US', { minimumFractionDigits: 2 })}</b>
• Hak Klien (80%): <b>+$${invoice.clientShare.toLocaleString('en-US', { minimumFractionDigits: 2 })}</b>
• <b>Komisi The Founder (20%):</b> 🟢 <b>$${invoice.commissionUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })}</b>
• <i>Setara Rupiah:</i> <b>Rp ${invoice.commissionIdr.toLocaleString('id-ID')}</b> (Kurs: $1 = Rp 16.250)
━━━━━━━━━━━━━━━━━━━━
💳 <b>Pilihan Saluran Pembayaran:</b>

1️⃣ <b>USDT TRC-20 (Jaringan Tron)</b>
<code>${shown(pay.usdtAddress)}</code>
<i>(Bisa scan QR code atau copy address di atas)</i>

2️⃣ <b>Transfer Bank Lokal (${pay.bankName || 'Bank'})</b>
• Bank: <b>${shown(pay.bankName)}</b>
• No. Rekening: <code>${shown(pay.bankAccount)}</code>
• Atas Nama: <b>${shown(pay.accountHolder)}</b>
━━━━━━━━━━━━━━━━━━━━
<i>Setelah transfer, tekan tombol konfirmasi di bawah ini.</i>
`.trim();

  const replyMarkup = {
    inline_keyboard: [
      [
        { text: '💳 Konfirmasi Pembayaran', callback_data: `pay_confirm_${invoice.invoiceId}` }
      ],
      [
        { text: '💬 Hubungi Admin', url: 'https://t.me/dragonremix911' }
      ]
    ]
  };

  return { html, qrUrl, replyMarkup };
}

/**
 * Mengirim invoice digital langsung ke Telegram klien
 */
export async function sendInvoiceToTelegram(invoice, targetChatId) {
  const { html, replyMarkup } = formatInvoiceTelegramCard(invoice);
  return await telegramService.sendTelegramMessage(targetChatId, html, { replyMarkup });
}

/**
 * Konfirmasi pembayaran oleh klien
 */
export async function confirmPayment(invoiceId, userSender = 'Klien') {
  const target = await getInvoiceById(invoiceId);
  if (!target) return { success: false, detail: 'Invoice tidak ditemukan' };

  target.status = 'PENDING_CONFIRMATION';
  target.confirmedAt = new Date().toISOString();

  // Update Firestore
  const db = getDb();
  if (db) {
    try {
      await db.collection(INVOICES_COLLECTION).doc(invoiceId).set(target, { merge: true });
      logger.info(`🔥 [InvoiceService] Invoice ${invoiceId} marked PENDING_CONFIRMATION in Firestore.`);
    } catch (err) {
      logger.warn(`Failed updating invoice in Firestore: ${err.message}`);
    }
  }

  // Update local file
  const invoices = loadLocalInvoices();
  const idx = invoices.findIndex((inv) => inv.invoiceId === invoiceId);
  if (idx >= 0) {
    invoices[idx] = target;
  } else {
    invoices.unshift(target);
  }
  saveLocalInvoices(invoices);

  // Beritahu admin Josh
  const adminAlert = `
🔔 <b>KONFIRMASI PEMBAYARAN KOMISI DITERIMA!</b>
━━━━━━━━━━━━━━━━━━━━
<b>Invoice:</b> <code>${target.invoiceId}</code>
<b>Akun MT5:</b> <code>#${target.login}</code>
<b>Pengirim:</b> ${userSender}
<b>Jumlah:</b> $${target.commissionUsd} (Rp ${target.commissionIdr.toLocaleString('id-ID')})
━━━━━━━━━━━━━━━━━━━━
<i>Silakan cek mutasi wallet USDT atau rekening ${resolveInvoicePayment(target).bankName || 'bank'} Anda.</i>
`.trim();

  await telegramService.sendTelegramMessage('1419274257', adminAlert);

  return { success: true, invoice: target };
}

/**
 * Menandai invoice sebagai lunas (PAID) oleh admin
 */
export async function markInvoicePaid(invoiceId, paymentDetails = {}) {
  const target = await getInvoiceById(invoiceId);
  if (!target) return { success: false, detail: 'Invoice tidak ditemukan' };

  target.status = 'PAID';
  target.paidAt = new Date().toISOString();
  target.paymentMethod = paymentDetails.method || 'USDT_TRC20';
  target.txHash = paymentDetails.txHash || null;

  const db = getDb();
  if (db) {
    try {
      await db.collection(INVOICES_COLLECTION).doc(invoiceId).set(target, { merge: true });
      logger.info(`🔥 [InvoiceService] Invoice ${invoiceId} marked PAID in Firestore.`);
    } catch (err) {
      logger.warn(`Failed marking invoice PAID in Firestore: ${err.message}`);
    }
  }

  const invoices = loadLocalInvoices();
  const idx = invoices.findIndex((inv) => inv.invoiceId === invoiceId);
  if (idx >= 0) invoices[idx] = target;
  saveLocalInvoices(invoices);

  return { success: true, invoice: target };
}

export default {
  getPaymentDetails,
  withPaymentDetails,
  createInvoice,
  formatInvoiceTelegramCard,
  sendInvoiceToTelegram,
  confirmPayment,
  markInvoicePaid,
  listInvoices,
  getInvoiceById,
  seedInvoicesIfEmpty
};
