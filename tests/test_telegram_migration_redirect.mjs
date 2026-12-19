import 'dotenv/config';
import assert from 'node:assert/strict';
import axios from 'axios';
import * as telegramService from '../src/services/telegramService.js';
import { getScheduleConfig } from '../src/services/goldReportScheduler.js';

console.log('=== TEST: Telegram Supergroup Migration Auto-Heal & Forex Routing ===\n');

// 1. Verifikasi konfigurasi .env terbaru untuk FOREX_REPORT_CHAT_ID
const scheduleCfg = getScheduleConfig();
console.log('1. Konfigurasi aktif:');
console.log('   • GOLD_REPORT_CHAT_ID  :', scheduleCfg.chatIds);
console.log('   • FOREX_REPORT_CHAT_ID :', scheduleCfg.forexChatIds);
assert.deepEqual(
  scheduleCfg.forexChatIds,
  ['-5568396155', '-1005775570342'],
  'FOREX_REPORT_CHAT_ID wajib mengarah ke Admin (-5568396155) dan Supergroup Forex baru (-1005775570342)'
);
console.log('   ✅ PASS: FOREX_REPORT_CHAT_ID sudah menunjuk ke Supergroup baru (-1005775570342)\n');

// 2. Verifikasi simulasi auto-redirect ketika Telegram mengembalikan HTTP 400 migrate_to_chat_id
const origPost = axios.post;
const callLog = [];
axios.post = async (url, payload) => {
  callLog.push({ url, chat_id: String(payload.chat_id) });
  if (String(payload.chat_id) === '-5294356098') {
    const err = new Error('Request failed with status code 400');
    err.response = {
      status: 400,
      data: {
        ok: false,
        error_code: 400,
        description: 'Bad Request: group chat was upgraded to a supergroup chat',
        parameters: { migrate_to_chat_id: -1005775570342 }
      }
    };
    throw err;
  }
  return {
    data: {
      ok: true,
      result: { message_id: 9001 }
    }
  };
};

try {
  const res1 = await telegramService.sendTelegramMessage('-5294356098', '<b>Test Simulasi</b>');
  assert.equal(res1.success, true, 'Kiriman pertama harus otomatis berhasil lewat retry migrate_to_chat_id');
  assert.equal(res1.resolvedChatId, '-1005775570342');
  assert.deepEqual(
    callLog.map((c) => c.chat_id),
    ['-5294356098', '-1005775570342'],
    'Harus mencoba ID lama sekali, lalu otomatis redirect ke -1005775570342'
  );

  // Kiriman kedua ke ID lama tidak perlu kena error 400 lagi karena sudah di-cache di memori
  const res2 = await telegramService.sendTelegramMessage('-5294356098', '<b>Test Kedua (Cached)</b>');
  assert.equal(res2.success, true);
  assert.equal(callLog[2].chat_id, '-1005775570342', 'Kiriman berikutnya harus langsung memakai cache -1005775570342');
  console.log('2. Simulasi Auto-Heal migrate_to_chat_id:');
  console.log('   • Urutan panggilan API :', callLog.map((c) => c.chat_id).join(' → '));
  console.log('   ✅ PASS: Auto-redirect & in-memory cache bekerja 100% mulus\n');
} finally {
  axios.post = origPost;
}

// 3. Verifikasi read-only (tanpa kirim chat spam) ke Telegram API getChat untuk memastikan bot aktif di ketiga grup
const token = process.env.GOLD_REPORT_BOT_TOKEN || process.env.TELEGRAM_SIGNAL_BOT_TOKEN;
const groupsToCheck = [
  { label: 'Admin Group', id: '-5568396155' },
  { label: 'Gold & Nasdaq Investor', id: '-1004442843454' },
  { label: 'Forex Investor (Supergroup Baru)', id: '-1005775570342' }
];

console.log('3. Verifikasi Live Read-Only Telegram getChat:');
for (const g of groupsToCheck) {
  const resp = await axios.get(`https://api.telegram.org/bot${token}/getChat`, {
    params: { chat_id: g.id },
    timeout: 10000
  });
  assert.equal(resp.data?.ok, true, `getChat gagal untuk ${g.label} (${g.id})`);
  console.log(`   ✅ ${g.label} (${g.id}) → "${resp.data.result.title}" [type=${resp.data.result.type}]`);
}

console.log('\n🎉 SEMUA TEST LULUS (3/3 PASS)!');
