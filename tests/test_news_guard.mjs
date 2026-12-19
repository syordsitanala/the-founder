/**
 * ============================================================
 * test_news_guard.mjs — Gerbang berita & kejujuran kalender
 * ============================================================
 * Menjaga tiga hal yang pernah salah:
 *
 *   1. Kalender yang gagal ditarik dulu diisi lima agenda karangan
 *      (NFP 165K, FOMC 5.25%) berlabel "Institutional Macro Reference".
 *   2. Feed mati dulu menghasilkan `isSafeForTrading: true` — klaim aman
 *      yang dibuat justru saat tidak ada yang diketahui.
 *   3. Sinyal dulu bisa terbit tepat di jendela rilis berita high-impact.
 *
 * Tidak menyentuh jaringan: seluruhnya fungsi murni atas data buatan.
 * ============================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const news = await import('../src/services/economicNewsService.js');
const signal = await import('../src/services/goldSignalService.js');

let passed = 0;
const ok = (n) => { console.log(`  ok  ${n}`); passed++; };

// ------------------------------------------------ 1. Tidak ada karangan --
{
  const src = fs.readFileSync(path.join(ROOT, 'src/services/economicNewsService.js'), 'utf-8');

  /**
   * Komentar dibuang sebelum diperiksa. Catatan sejarah justru harus boleh
   * menyebut angka karangan yang dulu ada — yang dilarang adalah angka itu
   * hidup lagi sebagai kode.
   */
  const kode = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');

  for (const jejak of ['FALLBACK_EVENTS', 'Institutional Macro Reference', '165K', '5.25%', 'Non-Farm Payrolls']) {
    assert.ok(!kode.includes(jejak), `jejak data karangan masih ada di kode: ${jejak}`);
  }
}
ok('kode kalender tidak lagi memuat agenda karangan maupun labelnya');

// --------------------------------------- 2. Label shield untuk 3 keadaan --
{
  const aman = news.formatShieldLabel({ calendarAvailable: true, isSafeForTrading: true });
  const freeze = news.formatShieldLabel({ calendarAvailable: true, isSafeForTrading: false });
  const tidakTahu = news.formatShieldLabel({ calendarAvailable: false, isSafeForTrading: null });

  assert.ok(aman.includes('AMAN'), aman);
  assert.ok(freeze.includes('FREEZE'), freeze);
  assert.ok(tidakTahu.includes('TIDAK DIKETAHUI'), tidakTahu);

  // Yang paling penting: keadaan "tidak tahu" tidak boleh menyamar jadi
  // salah satu dari dua keadaan pasti.
  assert.ok(!tidakTahu.includes('FREEZE'), 'kalender tak terbaca tidak boleh tampil sebagai freeze');
  assert.ok(!tidakTahu.includes('AMAN'), 'kalender tak terbaca tidak boleh tampil sebagai aman');
  assert.ok(news.formatShieldLabel(null).includes('TIDAK DIKETAHUI'), 'shield kosong pun harus jujur');
}
ok('label shield membedakan aman, freeze, dan tidak-diketahui');

/**
 * Dua uji yang dulu berdiri di sini memeriksa kartu berita Telegram
 * (`formatNewsTelegramText`) — bahwa kalender gagal dilaporkan sebagai
 * gagal, dan hari kosong tidak disamakan dengan feed rusak. Kartunya sudah
 * tidak ada: seluruh produk berita dicabut, dan kalender kini hanya
 * melayani gerbang pembeku sinyal di bawah.
 *
 * Larangan data karangan tidak ikut hilang bersamanya — uji 1 memindai
 * kode sumbernya langsung, dan itu penjagaan yang lebih kuat daripada
 * memeriksa satu format tampilan.
 */

// ----------------------------------------- 3. Gerbang berita: freeze --
{
  const g = signal.evaluateNewsGuard({
    calendarAvailable: true,
    shieldMode: 'PROTECTION_ACTIVE',
    isSafeForTrading: false,
    activeDangerEvent: '[USD] Non-Farm Payrolls'
  });

  assert.strictEqual(g.block, true, 'jendela rilis harus menahan sinyal');
  assert.strictEqual(g.reason, 'FREEZE_BERITA');
  assert.ok(g.detail.includes('Non-Farm Payrolls'), 'agenda penyebabnya ikut disebut');
}
ok('sinyal ditahan saat ±15 menit rilis berita high-impact');

// ------------------------------------------ 4. Gerbang berita: aman --
{
  const g = signal.evaluateNewsGuard({
    calendarAvailable: true,
    shieldMode: 'STANDBY_MONITORING',
    isSafeForTrading: true,
    nextMajorEvent: '[USD] FOMC (01:00 WIB)'
  });

  assert.strictEqual(g.block, false);
  assert.strictEqual(g.reason, 'BERITA_AMAN');
  assert.strictEqual(g.guard.calendarAvailable, true);
}
ok('di luar jendela rilis, berita tidak menahan apa pun');

// ------------------------- 5. Kalender tak terbaca: lolos tapi tercatat --
{
  const g = signal.evaluateNewsGuard({
    calendarAvailable: false,
    shieldMode: 'UNKNOWN',
    isSafeForTrading: null,
    feedError: 'ENOTFOUND nfs.faireconomy.media'
  });

  assert.strictEqual(g.block, false, 'feed mati tidak boleh membisukan produk seharian');
  assert.strictEqual(g.reason, 'KALENDER_TIDAK_DIKETAHUI');
  assert.strictEqual(g.guard.calendarAvailable, false, 'keadaannya wajib tercatat, bukan disamarkan jadi aman');
  assert.ok(g.detail.includes('ENOTFOUND'), 'sebabnya ikut tercatat');

  assert.strictEqual(signal.evaluateNewsGuard(null).guard.calendarAvailable, false, 'shield kosong = tidak diketahui');
  assert.strictEqual(signal.evaluateNewsGuard(null).block, false);
}
ok('kalender tak terbaca: sinyal lolos, tapi keadaannya tercatat apa adanya');

console.log(`\n${passed} uji lulus`);
