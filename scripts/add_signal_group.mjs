/**
 * ============================================================
 * add_signal_group.mjs — Mendaftarkan grup tujuan sinyal emas
 * ============================================================
 * Menambahkan satu Chat ID ke GOLD_REPORT_CHAT_ID di .env, setelah
 * membuktikan bot benar-benar bisa mengirim ke sana.
 *
 * Urutan pembuktiannya sengaja: banyak kegagalan "laporan tidak masuk grup"
 * berasal dari bot yang belum jadi anggota atau tidak boleh mengirim pesan —
 * dan itu baru ketahuan berjam-jam kemudian saat jadwal berjalan. Di sini
 * dicek lebih dulu, sebelum deploy.
 *
 * Pemakaian, dari root repo:
 *
 *     node scripts/add_signal_group.mjs -1001234567890
 *     node scripts/add_signal_group.mjs -1001234567890 --dry-run
 *
 * Setelah ini salin nilainya ke konfigurasi Cloud Run dan deploy ulang
 * (docs/DEPLOY.md) supaya layanan memakai daftar yang baru.
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.join(__dirname, '..', '.env');
const KEY = 'GOLD_REPORT_CHAT_ID';

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
const chatId = argv.find((a) => !a.startsWith('--'));

function fail(msg) {
  console.error(`\n[GAGAL] ${msg}\n`);
  process.exit(1);
}

if (!chatId) {
  fail('Sebutkan Chat ID grup. Contoh: node scripts/add_signal_group.mjs -1001234567890\n' +
       '        Belum tahu ID-nya? Undang bot sinyal (TheFounderAI) ke grup, lalu ketik /chatid di sana.');
}
if (!/^-?\d+$/.test(chatId)) {
  fail(`"${chatId}" bukan Chat ID yang sah. Chat ID grup berupa angka, biasanya diawali tanda minus.`);
}

if (!fs.existsSync(ENV_PATH)) fail('.env tidak ditemukan. Jalankan dari root repo the-founder.');

const raw = fs.readFileSync(ENV_PATH, 'utf-8');
const lines = raw.split(/\r?\n/);
const idx = lines.findIndex((l) => l.trim().startsWith(`${KEY}=`));
if (idx === -1) fail(`${KEY} tidak ada di .env — tambahkan dulu baris itu.`);

const current = lines[idx].slice(lines[idx].indexOf('=') + 1).trim();
const existing = current.split(';').map((s) => s.trim()).filter(Boolean);

console.log('=== Mendaftarkan grup tujuan sinyal ===');
console.log(`  Tujuan sekarang : ${existing.length ? existing.join(', ') : '(kosong)'}`);
console.log(`  Akan ditambah   : ${chatId}`);

if (existing.includes(chatId)) {
  console.log('\n[LEWAT] Chat ID itu sudah terdaftar. Tidak ada yang diubah.\n');
  process.exit(0);
}

if (current.includes(',')) {
  fail(`Nilai ${KEY} saat ini memuat koma. --set-env-vars memisahkan variabel dengan koma, ` +
       'jadi nilai itu akan terpotong saat deploy. Perbaiki jadi pemisah ";" lebih dulu.');
}

// ------------------------------------------------------------------ token --
const env = {};
for (const line of lines) {
  const t = line.trim();
  if (!t || t.startsWith('#')) continue;
  const i = t.indexOf('=');
  if (i > 0) env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}
const token = env.GOLD_REPORT_BOT_TOKEN || env.TELEGRAM_SIGNAL_BOT_TOKEN;
if (!token) fail('TELEGRAM_SIGNAL_BOT_TOKEN tidak ada di .env.');

const api = async (method, payload) => {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.json();
};

async function main() {
  // 1. Bot harus benar-benar anggota chat itu --------------------------
  console.log('\n[1/3] Memeriksa bot punya akses ke chat...');
  const chat = await api('getChat', { chat_id: chatId });
  if (!chat.ok) {
    fail(`Telegram menolak: ${chat.description}\n` +
         '        Paling sering: bot belum diundang ke grup, atau Chat ID-nya salah.\n' +
         '        Undang bot sinyal (TheFounderAI) ke grup, lalu ketik /chatid di grup itu.');
  }
  const info = chat.result;
  console.log(`        OK — ${info.type} "${info.title || info.username || chatId}"`);

  // 2. Bukti bisa mengirim, bukan sekadar bisa membaca ------------------
  if (DRY_RUN) {
    console.log('\n[DRY RUN] Tidak mengirim pesan, tidak mengubah .env.');
    console.log(`          Nilai baru akan jadi: ${[...existing, chatId].join(';')}\n`);
    return;
  }

  console.log('\n[2/3] Mengirim pesan uji ke chat...');
  const sent = await api('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    text: [
      '✅ <b>Grup ini terdaftar sebagai tujuan sinyal</b>',
      '━━━━━━━━━━━━━━━━━━━━',
      'Mulai jadwal berikutnya, grup ini menerima:',
      '• Laporan teknikal XAUUSD tiap jam (07:00–23:00 WIB, Senin–Jumat)',
      '• Konfluensi penuh tiga pilar pada 07:00 dan 19:00 WIB',
      '━━━━━━━━━━━━━━━━━━━━',
      '<i>The Founder • Engineered by Syord Sitanala</i>'
    ].join('\n')
  });
  if (!sent.ok) {
    fail(`Bot ada di chat tapi tidak bisa mengirim: ${sent.description}\n` +
         '        Beri bot hak kirim pesan di pengaturan grup, lalu ulangi.');
  }
  console.log(`        OK — pesan terkirim (msg_id ${sent.result.message_id})`);

  // 3. Baru setelah terbukti, .env diubah -------------------------------
  console.log('\n[3/3] Memperbarui .env...');
  const updated = [...existing, chatId].join(';');
  lines[idx] = `${KEY}=${updated}`;
  fs.writeFileSync(ENV_PATH, lines.join('\n'), 'utf-8');
  console.log(`        ${KEY}=${updated}`);

  console.log('\n=== SELESAI ===');
  console.log('Langkah terakhir, supaya Cloud Run memakai daftar baru:\n');
  console.log('    salin nilai baru ke konfigurasi Cloud Run lalu deploy ulang (docs/DEPLOY.md)\n');
}

main().catch((err) => fail(err.message));
