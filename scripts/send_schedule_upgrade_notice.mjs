/**
 * ============================================================
 * send_schedule_upgrade_notice.mjs
 * ============================================================
 * Pengumuman resmi Upgrade Jam Operasional 19–24 Jam & Rapor Live Per-Desk
 * untuk 2 Grup Investor:
 *   1. The Founder Investor - Gold & Nasdaq (-1004442843454)
 *   2. The Founder Investor - FOREX (-1005775570342)
 *
 * Mode pakai:
 *   • Preview ke DM pribadi Founder (AMAN, default):
 *       node --env-file=.env scripts/send_schedule_upgrade_notice.mjs
 *   • Kirim LIVE ke ke-2 grup Investor + Admin (setelah di-approve Founder):
 *       node --env-file=.env scripts/send_schedule_upgrade_notice.mjs --live
 * ============================================================
 */

import * as telegramService from '../src/services/telegramService.js';

export const GOLD_NASDAQ_UPGRADE_NOTICE = [
  '⚡ <b>SYSTEM UPGRADE • GOLD &amp; NASDAQ AUTOPILOT</b>',
  '<i>The Founder Quantitative Desk • Live Account #39353843</i>',
  '━━━━━━━━━━━━━━━━━━━━',
  'Mulai hari ini, jam operasional sistem sinyal &amp; eksekusi otomatis <b>XAUUSD (Gold) &amp; NAS100 (Nasdaq)</b> ditingkatkan penuh mengikuti likuiditas pasar global:',
  '',
  '🕒 <b>1. Jam Operasional Baru (19 Jam + Proteksi 24 Jam)</b>',
  '• <b>Radar Entry Aktif:</b> Senin–Jumat pukul <b>07:00 WIB s/d 02:00 WIB dini hari</b> <i>(mengawal utuh sesi Asia, London, hingga puncak sesi Wall Street / New York)</i>.',
  '• <b>Manajemen Posisi 24 Jam:</b> Pengambilan profit bertahap (<i>Partial Close</i>) &amp; penguncian <i>Stop Loss</i> otomatis tetap aktif <b>24 jam penuh</b> hingga penutupan pasar AS subuh.',
  '• <b>Proteksi Akhir Pekan:</b> Pembukaan posisi baru tetap ditutup Jumat malam pukul <b>20:00 WIB</b> guna menghindari <i>gap</i> Senin pagi.',
  '',
  '📊 <b>2. Laporan Performa Visual Live (Transparansi Penuh)</b>',
  'Seluruh sinyal di grup ini dieksekusi otomatis 100% tanpa lipat lot (<i>Non-Martingale</i>) di akun Live <b>#39353843 ($10,000 Base)</b>. Rapor murni kontribusi divisi <b>Gold &amp; Nasdaq</b> akan dirilis otomatis setiap:',
  '• 🌑 <b>Rekap Harian:</b> Selasa – Jumat pukul <b>06:15 WIB pagi</b> <i>(merangkum penuh hasil sesi kemarin setelah pasar AS tutup subuh, dikirim setiap ada transaksi selesai)</i>.',
  '• ☀️ <b>Rekap Mingguan &amp; Kurva Challenge (+25%):</b> Setiap <b>Sabtu pukul 08:00 WIB pagi</b>.',
  '━━━━━━━━━━━━━━━━━━━━',
  '<i>Tetap disiplin pada manajemen risiko di setiap transaksi. Let the system work!</i> 🤖🔥'
].join('\n');

export const FOREX_UPGRADE_NOTICE = [
  '⚡ <b>SYSTEM UPGRADE • FOREX INSTITUTIONAL AUTOPILOT</b>',
  '<i>The Founder Quantitative Desk • Live Account #39353843</i>',
  '━━━━━━━━━━━━━━━━━━━━',
  'Mulai hari ini, jam operasional sistem sinyal &amp; eksekusi otomatis <b>9 Pair Utama Forex</b> ditingkatkan penuh mengikuti siklus bank-bank besar dunia:',
  '',
  '🕒 <b>1. Jam Operasional Baru (19 Jam + Proteksi 24 Jam)</b>',
  '• <b>Radar Entry Aktif:</b> Senin–Jumat pukul <b>06:00 WIB s/d 01:00 WIB dini hari</b> <i>(mengawal penuh pembukaan bursa Tokyo, sesi London, hingga overlap London–New York sebelum jam spread rollover subuh)</i>.',
  '• <b>Manajemen Posisi 24 Jam:</b> Pengambilan profit bertahap (<i>Partial Close</i>) &amp; penguncian <i>Stop Loss</i> otomatis tetap aktif <b>24 jam penuh</b>.',
  '• <b>Proteksi Akhir Pekan:</b> Pembukaan posisi baru tetap ditutup Jumat malam pukul <b>20:00 WIB</b> guna menghindari risiko <i>gap</i> akhir pekan.',
  '',
  '📊 <b>2. Laporan Performa Visual Live (Transparansi Penuh)</b>',
  'Seluruh sinyal di grup ini dieksekusi otomatis 100% tanpa lipat lot (<i>Non-Martingale</i>) di akun Live <b>#39353843 ($10,000 Base)</b>. Rapor murni kontribusi divisi <b>Forex</b> akan dirilis otomatis setiap:',
  '• 🌑 <b>Rekap Harian:</b> Selasa – Jumat pukul <b>06:15 WIB pagi</b> <i>(merangkum penuh hasil sesi kemarin setelah pasar tutup subuh, dikirim setiap ada transaksi selesai)</i>.',
  '• ☀️ <b>Rekap Mingguan &amp; Kurva Challenge (+25%):</b> Setiap <b>Sabtu pukul 08:00 WIB pagi</b>.',
  '━━━━━━━━━━━━━━━━━━━━',
  '<i>Tetap disiplin pada manajemen risiko di setiap transaksi. Let the system work!</i> 🤖🔥'
].join('\n');

async function main() {
  const isLive = process.argv.includes('--live');
  const dmChatId = process.env.TELEGRAM_ADMIN_CHAT_ID || process.env.TELEGRAM_CHAT_ID || '1419274257';

  if (!isLive) {
    console.log(`📤 [PREVIEW MODE] Mengirim draft pengumuman ke-2 grup ke DM pribadi (${dmChatId})...`);
    await telegramService.sendTelegramMessage(
      dmChatId,
      '📝 <b>DRAFT PENGUMUMAN UNTUK 2 GRUP INVESTOR (BELUM DIKIRIM KE GRUP)</b>\n' +
      'Cek 2 pesan di bawah ini (1 untuk <b>Gold &amp; Nasdaq</b>, 1 untuk <b>Forex</b>):'
    );
    const r1 = await telegramService.sendTelegramMessage(dmChatId, GOLD_NASDAQ_UPGRADE_NOTICE);
    console.log(`  [DRAFT GOLD & NASDAQ] -> success=${r1.success} msg_id=${r1.messageId}`);
    const r2 = await telegramService.sendTelegramMessage(dmChatId, FOREX_UPGRADE_NOTICE);
    console.log(`  [DRAFT FOREX]         -> success=${r2.success} msg_id=${r2.messageId}`);
    return;
  }

  const goldTargets = String(process.env.GOLD_REPORT_CHAT_ID || '-5568396155;-1004442843454')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const forexTargets = String(process.env.FOREX_REPORT_CHAT_ID || '-5568396155;-1005775570342')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

  console.log('🚀 [LIVE MODE] Mengirim pengumuman resmi ke Grup Gold&Nasdaq, Grup Forex, & Admin...');
  for (const cid of goldTargets) {
    const res = await telegramService.sendTelegramMessage(cid, GOLD_NASDAQ_UPGRADE_NOTICE);
    console.log(`  [LIVE GOLD & NASDAQ -> ${cid}] success=${res.success} msg_id=${res.messageId}`);
  }
  for (const cid of forexTargets) {
    const res = await telegramService.sendTelegramMessage(cid, FOREX_UPGRADE_NOTICE);
    console.log(`  [LIVE FOREX -> ${cid}] success=${res.success} msg_id=${res.messageId}`);
  }
}

const isDirectRun = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('scripts/send_schedule_upgrade_notice.mjs');
if (isDirectRun) {
  main().catch((err) => {
    console.error('❌ Gagal:', err);
    process.exit(1);
  });
}
