/**
 * ============================================================
 * test_daily_once.mjs — Penanda tugas harian Risk Sentinel
 * ============================================================
 * Rapor 23:59 dan briefing 07:00 dulu ditandai di `Map` memori saja, dan
 * penandanya ditulis SETELAH pengiriman selesai. Dua akibatnya:
 *
 *   • Loop berdetak tiap 20 detik; pengiriman yang lebih lama dari itu bisa
 *     dimulai dua kali dan investor menerima rapor ganda.
 *   • Penanda hilang tiap container diganti.
 *
 * Uji ini mengunci perilaku penggantinya: klaim di muka, sekali jalan, dan
 * klaim dilepas bila pengirimannya gagal supaya tick berikutnya mencoba lagi.
 *
 * Firestore tidak diinisialisasi di sini, jadi `getDb()` memulangkan null dan
 * penandanya murni memori — persis jalur yang dipakai saat Firestore mati.
 * ============================================================
 */

import assert from 'node:assert/strict';

const sentinel = await import('../src/services/riskSentinelService.js');

let passed = 0;
const ok = (n) => { console.log(`  ok  ${n}`); passed++; };

// ------------------------------------------------------- 1. Sekali saja --
{
  let jalan = 0;
  const kunci = `uji_sekali_${Date.now()}`;

  const pertama = await sentinel.runOncePerDay(kunci, async () => { jalan++; });
  const kedua = await sentinel.runOncePerDay(kunci, async () => { jalan++; });

  assert.strictEqual(pertama, true, 'panggilan pertama harus menjalankan tugasnya');
  assert.strictEqual(kedua, false, 'panggilan kedua di hari yang sama harus dilewati');
  assert.strictEqual(jalan, 1, `tugas hanya boleh jalan sekali, malah ${jalan}x`);
}
ok('tugas harian hanya dijalankan sekali untuk kunci yang sama');

// ------------------------------------------ 2. Dua pemicu berbarengan --
{
  let jalan = 0;
  const kunci = `uji_barengan_${Date.now()}`;
  const lambat = async () => {
    jalan++;
    await new Promise((r) => setTimeout(r, 50));
  };

  // Inilah yang dulu bisa terjadi: tick 20 detik datang lagi saat pengiriman
  // masih berjalan. Klaim di muka membuat yang kedua langsung mundur.
  const [a, b] = await Promise.all([
    sentinel.runOncePerDay(kunci, lambat),
    sentinel.runOncePerDay(kunci, lambat)
  ]);

  assert.strictEqual(jalan, 1, `pemicu berbarengan tidak boleh menggandakan kiriman (jalan ${jalan}x)`);
  assert.strictEqual([a, b].filter(Boolean).length, 1, 'tepat satu pemanggil yang melaporkan menjalankan tugas');
}
ok('dua pemicu berbarengan tetap menghasilkan satu kiriman');

// ------------------------------------------- 3. Gagal → boleh dicoba lagi --
{
  let percobaan = 0;
  const kunci = `uji_gagal_${Date.now()}`;

  await assert.rejects(
    () => sentinel.runOncePerDay(kunci, async () => {
      percobaan++;
      throw new Error('Telegram menolak');
    }),
    /Telegram menolak/,
    'kegagalan harus dilempar ke pemanggil, bukan ditelan'
  );

  const ulang = await sentinel.runOncePerDay(kunci, async () => { percobaan++; });

  assert.strictEqual(ulang, true, 'setelah gagal, percobaan berikutnya tidak boleh ikut terkunci');
  assert.strictEqual(percobaan, 2, `tugas harus dicoba dua kali, malah ${percobaan}`);
}
ok('pengiriman yang gagal melepas klaimnya supaya tick berikutnya mencoba lagi');

// ----------------------------------------- 4. Kunci beda = tugas beda --
{
  let jalan = 0;
  const stamp = Date.now();
  await sentinel.runOncePerDay(`rapor_${stamp}`, async () => { jalan++; });
  await sentinel.runOncePerDay(`briefing_${stamp}`, async () => { jalan++; });

  assert.strictEqual(jalan, 2, 'rapor dan briefing punya penanda sendiri-sendiri');
}
ok('rapor dan briefing tidak saling mengunci');

// ------------------------------- 5. Pemicu cron memakai penanda yang sama --
{
  const src = (await import('node:fs')).readFileSync('src/routes/cronRoutes.js', 'utf-8');
  assert.ok(
    src.includes('runDailyReportOnce') && src.includes('runMorningBriefingOnce'),
    'rute cron wajib lewat penanda harian, bukan memanggil pengiriman langsung — ' +
    'kalau tidak, mengaktifkan Cloud Scheduler akan menghasilkan kiriman ganda'
  );
  assert.ok(
    !/triggerDailyReport\(\)/.test(src),
    'rute cron tidak boleh lagi memanggil triggerDailyReport() langsung'
  );
}
ok('rute cron berbagi penanda harian dengan loop internal');

console.log(`\n${passed} uji lulus`);
