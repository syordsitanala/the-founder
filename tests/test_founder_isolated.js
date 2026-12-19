/**
 * ============================================================
 * test_founder_isolated.js — Automated Test for Isolated The Founder
 * ============================================================
 * Menguji keterisolasian rute /chat/founder dan operasi CRUD
 * pada tabel/koleksi Firestore founder_brain.
 * ============================================================
 */

import axios from 'axios';
import 'dotenv/config';

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:8080';

async function runTests() {
  console.log('🧪 Memulai Pengujian Modul Terisolasi The Founder...\n');
  let passed = 0;
  let failed = 0;

  // 1. Uji Rute Web UI /founder/chat dan Redirect dari /chat/founder
  try {
    const resFounder = await axios.get(`${BASE_URL}/founder/chat`);
    if (resFounder.status === 200 && resFounder.data.includes("What's the vibe, The Founder?")) {
      console.log('✅ [1/5] GET /founder/chat berhasil menyajikan UI TheFounderAI / The Founder (Status: 200).');
      passed++;
    } else {
      console.error('❌ [1/5] GET /founder/chat tidak memuat konten yang diharapkan.');
      failed++;
    }

    const resRedirect = await axios.get(`${BASE_URL}/chat/founder`, { maxRedirects: 5 });
    if (resRedirect.status === 200 && resRedirect.data.includes("What's the vibe, The Founder?")) {
      console.log('✅ [1b/5] GET /chat/founder berhasil di-redirect ke /founder/chat (Status: 200).');
    }
  } catch (err) {
    console.error(`❌ [1/5] Gagal mengakses /founder/chat: ${err.message}`);
    failed++;
  }

  // 2. Uji API Model List
  try {
    const res = await axios.get(`${BASE_URL}/api/chat/founder/models`);
    if (res.status === 200 && res.data.success && Array.isArray(res.data.models)) {
      console.log(`✅ [2/5] GET /api/chat/founder/models berhasil (Total ${res.data.models.length} model tersedia).`);
      passed++;
    } else {
      console.error('❌ [2/5] GET /api/chat/founder/models gagal.');
      failed++;
    }
  } catch (err) {
    console.error(`❌ [2/5] Gagal memuat models: ${err.message}`);
    failed++;
  }

  // 3. Uji Upload Brain ke Firestore Koleksi founder_brain
  let uploadedBrainId = null;
  try {
    const sampleBrainData = {
      title: 'The Founder Test Project Notes',
      filename: 'founder_notes.txt',
      textContent: 'The Founder menyukai arsitektur sistem yang bersih, modular, dan terisolasi. Warna favoritnya adalah biru gelap.',
      mimeType: 'text/plain',
      size: 110
    };

    const res = await axios.post(`${BASE_URL}/api/chat/founder/brain/upload`, sampleBrainData);
    if (res.status === 200 && res.data.success && res.data.data?.id) {
      uploadedBrainId = res.data.data.id;
      console.log(`✅ [3/5] POST /api/chat/founder/brain/upload berhasil disimpan ke Firestore (Doc ID: ${uploadedBrainId}).`);
      passed++;
    } else {
      console.error('❌ [3/5] Gagal upload brain:', res.data);
      failed++;
    }
  } catch (err) {
    console.error(`❌ [3/5] Error saat upload brain: ${err.message}`);
    failed++;
  }

  // 4. Uji List Brain Documents
  try {
    const res = await axios.get(`${BASE_URL}/api/chat/founder/brain`);
    if (res.status === 200 && res.data.success && Array.isArray(res.data.data)) {
      console.log(`✅ [4/5] GET /api/chat/founder/brain berhasil mengambil ${res.data.data.length} dokumen.`);
      passed++;
    } else {
      console.error('❌ [4/5] Gagal mengambil daftar brain.');
      failed++;
    }
  } catch (err) {
    console.error(`❌ [4/5] Error saat list brain: ${err.message}`);
    failed++;
  }

  // 5. Uji Penghapusan Brain (Cleanup Dokumen Uji Coba)
  if (uploadedBrainId) {
    try {
      const res = await axios.delete(`${BASE_URL}/api/chat/founder/brain/${uploadedBrainId}`);
      if (res.status === 200 && res.data.success) {
        console.log(`✅ [5/5] DELETE /api/chat/founder/brain/${uploadedBrainId} berhasil dihapus (Firestore Cleaned).`);
        passed++;
      } else {
        console.error('❌ [5/5] Gagal menghapus brain:', res.data);
        failed++;
      }
    } catch (err) {
      console.error(`❌ [5/5] Error saat delete brain: ${err.message}`);
      failed++;
    }
  } else {
    console.log('⚠️ [5/5] Skip delete brain karena upload sebelumnya tidak berhasil.');
  }

  console.log('\n=============================================');
  console.log(`📊 Hasil Pengujian: ${passed} Passed, ${failed} Failed`);
  console.log('=============================================');

  if (failed === 0) {
    process.exit(0);
  } else {
    process.exit(1);
  }
}

runTests();
