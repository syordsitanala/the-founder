/**
 * scripts/check_telegram_group.js
 * Tool CLI untuk mendeteksi grup Telegram baru (seperti "the founder")
 * dan mendapatkan Chat ID resminya dari Telegram API.
 */

import 'dotenv/config';
import axios from 'axios';

const TELEGRAM_API_BASE = 'https://api.telegram.org';

// Bot utama TerunaConnect (Timmy AI) tidak lagi diperiksa dari repo ini.
const SIGNAL_BOT_HANDLE = process.env.TELEGRAM_SIGNAL_BOT_USERNAME
  ? `@${String(process.env.TELEGRAM_SIGNAL_BOT_USERNAME).replace(/^@/, '')}`
  : 'bot sinyal TheFounderAI';

const BOTS = [
  { name: 'TheFounderAI', key: 'TELEGRAM_SIGNAL_BOT_TOKEN', token: process.env.TELEGRAM_SIGNAL_BOT_TOKEN },
  { name: 'Timmy News', key: 'TELEGRAM_NEWS_BOT_TOKEN', token: process.env.TELEGRAM_NEWS_BOT_TOKEN }
].filter(b => !!b.token);

async function inspectBot(bot) {
  console.log(`\n============================================================`);
  console.log(`🔍 Memeriksa Bot: ${bot.name} (${bot.key})`);
  console.log(`============================================================`);

  try {
    // 1. Info Bot
    const meRes = await axios.get(`${TELEGRAM_API_BASE}/bot${bot.token}/getMe`, { timeout: 10000 });
    const botUser = meRes.data.result;
    console.log(`🤖 Akun Bot: ${botUser.first_name} (@${botUser.username}) | ID: ${botUser.id}`);

    // 2. Cek Webhook
    const whRes = await axios.get(`${TELEGRAM_API_BASE}/bot${bot.token}/getWebhookInfo`, { timeout: 10000 });
    const wh = whRes.data.result;
    if (wh.url) {
      console.log(`⚠️ Peringatan: Bot ini memiliki Webhook aktif (${wh.url}). getUpdates mungkin kosong karena pesan diteruskan ke webhook.`);
    }

    // 3. Ambil Updates (menggunakan allowed_updates agar event bot ditambahkan ke grup 'my_chat_member' ikut tertangkap)
    const updatesRes = await axios.post(`${TELEGRAM_API_BASE}/bot${bot.token}/getUpdates`, {
      allowed_updates: ['message', 'edited_message', 'channel_post', 'my_chat_member', 'chat_member']
    }, { timeout: 10000 });
    const updates = updatesRes.data.result || [];
    console.log(`📬 Total update mentah yang diterima: ${updates.length}`);

    if (updates.length === 0) {
      console.log(`ℹ️ Belum ada update/pesan masuk ke bot ini.`);
      console.log(`   👉 Pastikan Anda sudah:`);
      console.log(`      1. Menambahkan @${botUser.username} ke grup Telegram.`);
      console.log(`      2. Mengirim satu pesan di grup (misal: /start atau mention @${botUser.username}).`);
      console.log(`      3. (Opsional/Disarankan) Mengangkat bot sebagai Admin grup.`);
      return [];
    }

    const chatsMap = new Map();

    for (const update of updates) {
      const msg = update.message || update.channel_post || update.my_chat_member || update.chat_member;
      if (!msg || !msg.chat) continue;

      const chat = msg.chat;
      const isGroup = chat.type === 'group' || chat.type === 'supergroup' || chat.type === 'channel';
      
      const existing = chatsMap.get(chat.id) || {
        chatId: chat.id,
        title: chat.title || `${chat.first_name || ''} ${chat.last_name || ''}`.trim() || 'Unknown',
        type: chat.type,
        isGroup,
        lastMessage: msg.text || (msg.new_chat_participant ? 'Bot ditambahkan ke grup' : 'Media/Event'),
        date: msg.date ? new Date(msg.date * 1000).toLocaleString('id-ID') : 'Unknown'
      };

      chatsMap.set(chat.id, existing);
    }

    const detectedChats = Array.from(chatsMap.values());
    console.log(`\n📋 Daftar Chat / Grup yang terdeteksi:`);
    
    detectedChats.forEach((c, idx) => {
      const isTarget = c.title.toLowerCase().includes('founder');
      const badge = isTarget ? '🎯 [TARGET COCOK]' : (c.isGroup ? '👥 [GRUP]' : '👤 [PRIVATE]');
      console.log(`   ${idx + 1}. ${badge} "${c.title}"`);
      console.log(`      - Chat ID : ${c.chatId}`);
      console.log(`      - Tipe    : ${c.type}`);
      console.log(`      - Update  : ${c.lastMessage} (${c.date})`);
    });

    return detectedChats;
  } catch (err) {
    const errorMsg = err.response?.data?.description || err.message;
    console.error(`❌ Gagal memeriksa ${bot.name}: ${errorMsg}`);
    return [];
  }
}

async function main() {
  console.log(`🚀 Telegram Chat & Group Detector — the-founder\n`);
  
  if (BOTS.length === 0) {
    console.error('❌ Tidak ada Telegram Bot Token yang ditemukan di .env.');
    process.exit(1);
  }

  const allFound = [];
  for (const bot of BOTS) {
    const res = await inspectBot(bot);
    allFound.push(...res);
  }

  console.log(`\n============================================================`);
  console.log(`📌 KESIMPULAN & LANGKAH SELANJUTNYA`);
  console.log(`============================================================`);
  const founderGroups = allFound.filter(c => c.title.toLowerCase().includes('founder'));

  if (founderGroups.length > 0) {
    console.log(`🎉 Grup "the founder" BERHASIL DITEMUKAN!`);
    founderGroups.forEach(g => {
      console.log(`👉 Nama: ${g.title}`);
      console.log(`👉 Chat ID: ${g.chatId}`);
    });
    console.log(`\nAnda dapat memasukkan Chat ID di atas ke .env jika ingin grup ini menerima notifikasi.`);
  } else {
    console.log(`⚠️ Grup "the founder" belum terdeteksi di antrean getUpdates.`);
    console.log(`Solusi:`);
    console.log(`1. Buka grup "the founder" di Telegram.`);
    console.log(`2. Tambahkan bot, misalnya ${SIGNAL_BOT_HANDLE}.`);
    console.log(`3. Ketikkan pesan di grup: /start atau halo ${SIGNAL_BOT_HANDLE}.`);
    console.log(`4. Jalankan script ini lagi: node scripts/check_telegram_group.js`);
    console.log(`   (Atau gunakan mode live monitor: node scripts/check_telegram_group.js --watch)`);
  }
}

// Mode Watch (Live Monitor)
async function runWatchMode() {
  console.log(`📡 Mode Live Monitor AKTIF... Menunggu bot ditambahkan ke grup atau ada pesan masuk.`);
  console.log(`👉 Silakan buka Telegram, tambahkan ${SIGNAL_BOT_HANDLE} ke grup "the founder", dan ketik /start di grup.`);
  console.log(`Tekan Ctrl+C untuk berhenti kapan saja.\n`);

  let lastUpdateId = 0;
  let detected = false;

  while (!detected) {
    for (const bot of BOTS) {
      try {
        const res = await axios.post(`${TELEGRAM_API_BASE}/bot${bot.token}/getUpdates`, {
          offset: lastUpdateId + 1,
          timeout: 5,
          allowed_updates: ['message', 'edited_message', 'channel_post', 'my_chat_member', 'chat_member']
        }, { timeout: 10000 });

        const updates = res.data.result || [];
        for (const update of updates) {
          lastUpdateId = Math.max(lastUpdateId, update.update_id);
          const msg = update.message || update.channel_post || update.my_chat_member || update.chat_member;
          if (!msg || !msg.chat) continue;

          const chat = msg.chat;
          const title = chat.title || `${chat.first_name || ''} ${chat.last_name || ''}`.trim() || 'Unknown';
          const isGroup = chat.type === 'group' || chat.type === 'supergroup' || chat.type === 'channel';

          console.log(`\n🔔 [UPDATE BARU DITERIMA oleh ${bot.name}!]`);
          console.log(`   📌 Judul Chat : "${title}"`);
          console.log(`   🆔 Chat ID    : ${chat.id}`);
          console.log(`   🏷️ Tipe Chat  : ${chat.type}`);

          if (title.toLowerCase().includes('founder') || isGroup) {
            console.log(`\n🎉 SUKSES! Grup berhasil terdeteksi!`);
            console.log(`============================================================`);
            console.log(`👉 Nama Grup : ${title}`);
            console.log(`👉 Chat ID   : ${chat.id}`);
            console.log(`============================================================`);
            console.log(`Catat Chat ID di atas untuk dimasukkan ke file .env.`);
            detected = true;
            return;
          }
        }
      } catch (err) {
        // Abaikan error timeout sementara
      }
    }
    await new Promise(r => setTimeout(r, 2000));
  }
}

// Fitur Opsional: Kirim test message jika user passing argumen --test <CHAT_ID>
const args = process.argv.slice(2);
const testIndex = args.indexOf('--test');
const isWatch = args.includes('--watch');

if (testIndex !== -1 && args[testIndex + 1]) {
  const targetId = args[testIndex + 1];
  const token = process.env.TELEGRAM_SIGNAL_BOT_TOKEN;
  console.log(`\n📤 Mencoba mengirim pesan tes ke Chat ID: ${targetId}...`);
  axios.post(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
    chat_id: targetId,
    text: '🤖 <b>Halo grup the founder!</b>\nBot <i>TheFounderAI</i> berhasil terhubung ke grup ini.',
    parse_mode: 'HTML'
  }).then(res => {
    console.log(`✅ PESAN BERHASIL TERKIRIM! Message ID: ${res.data.result?.message_id}`);
  }).catch(err => {
    console.error(`❌ Gagal kirim: ${err.response?.data?.description || err.message}`);
  });
} else if (isWatch) {
  runWatchMode();
} else {
  main();
}

