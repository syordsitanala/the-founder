/**
 * ============================================================
 * cleanup_founder.js — Standalone Cleaner for The Founder Data
 * ============================================================
 * Menghapus seluruh dokumen pada koleksi Firestore `founder_brain`.
 * Menjaga database tetap bersih kapan pun pengguna ingin me-reset.
 * 
 * Jalankan: node scripts/cleanup_founder.js
 * ============================================================
 */

import 'dotenv/config';
import admin from 'firebase-admin';

if (!admin.apps.length) {
  admin.initializeApp({
    projectId: process.env.GOOGLE_CLOUD_PROJECT || 'terunaconnectbot-503815',
  });
}

const db = admin.firestore();

async function cleanup() {
  console.log('🧹 Memulai pembersihan seluruh data koleksi `founder_brain`...');
  try {
    const snapshot = await db.collection('founder_brain').get();
    if (snapshot.empty) {
      console.log('ℹ️ Koleksi `founder_brain` sudah kosong. Tidak ada yang perlu dibersihkan.');
      return;
    }

    for (const doc of snapshot.docs) {
      const chunks = await doc.ref.collection('chunks').get();
      const batch = db.batch();
      chunks.forEach(c => batch.delete(c.ref));
      batch.delete(doc.ref);
      await batch.commit();
      console.log(`   🗑️ Dihapus: ${doc.id} (${doc.data().title || 'Untitled'})`);
    }

    console.log(`\n✅ Selesai! Sebanyak ${snapshot.size} dokumen berhasil dibersihkan dari Firestore.`);
  } catch (err) {
    console.error(`❌ Gagal membersihkan koleksi: ${err.message}`);
  }
}

cleanup();
