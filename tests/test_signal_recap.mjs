/**
 * ============================================================
 * test_signal_recap.mjs — Jurnal hasil sinyal & recap admin
 * ============================================================
 * Menjaga hal-hal yang paling mudah salah pada recap:
 *
 *   1. MFE/MAE dihitung dengan konvensi pesimis (sisi rugi dianggap
 *      terjadi lebih dulu dalam satu bar), supaya jurnal tidak pernah
 *      melaporkan hasil lebih baik daripada kenyataan.
 *   2. Stop yang tersentuh SETELAH TP1 berakhir 0R, bukan -1R — kartu
 *      sinyal memang menginstruksikan geser stop ke breakeven di TP1.
 *   3. Persentase akurasi TIDAK ditampilkan sebelum sampelnya cukup.
 *   4. Minggu tanpa satu pun sinyal tetap menghasilkan recap yang utuh.
 *
 * Tidak menyentuh jaringan maupun Firestore: seluruhnya fungsi murni.
 * ============================================================
 */

import assert from 'node:assert/strict';

const journal = await import('../src/services/signalJournalService.js');
const recap = await import('../src/services/signalRecapService.js');

let passed = 0;
const ok = (n) => { console.log(`  ok  ${n}`); passed++; };

const bar = (time, high, low) => ({ time, high, low });

/** Sinyal BUY: entry 4200, stop 4190 → risiko 10, TP1 4210, TP2 4220, TP3 4230. */
const buy = {
  direction: 'BUY',
  entry: 4200,
  stopLoss: 4190,
  releasedAt: '2026-10-16T08:00:00.000Z'
};

/** Cerminannya: SELL entry 4200, stop 4210 → TP1 4190, TP2 4180, TP3 4170. */
const sell = {
  direction: 'SELL',
  entry: 4200,
  stopLoss: 4210,
  releasedAt: '2026-10-16T08:00:00.000Z'
};

// ============================================================
// 1. PENELUSURAN PERJALANAN SINYAL
// ============================================================

{
  const r = journal.trackExcursion(buy, [bar('2026-10-16T09:00:00.000Z', 4205, 4198)]);
  assert.strictEqual(r.resolved, false);
  assert.strictEqual(r.status, 'OPEN');
  assert.strictEqual(r.maxTpHit, 0);
  assert.strictEqual(r.mfeR, 0.5);
  assert.strictEqual(r.maeR, 0.2);
}
ok('setup berjalan: MFE & MAE terhitung, belum ada yang tertutup');

{
  const r = journal.trackExcursion(buy, [bar('2026-10-16T09:00:00.000Z', 4232, 4199)]);
  assert.strictEqual(r.resolved, true);
  assert.strictEqual(r.status, 'TP3');
  assert.strictEqual(r.finalR, 3);
  assert.strictEqual(r.resolvedAt, '2026-10-16T09:00:00.000Z');
}
ok('target terjauh tercapai → ditutup +3R');

{
  const r = journal.trackExcursion(buy, [bar('2026-10-16T09:00:00.000Z', 4203, 4188)]);
  assert.strictEqual(r.resolved, true);
  assert.strictEqual(r.status, 'SL');
  assert.strictEqual(r.finalR, -1);
}
ok('stop tersentuh sebelum TP1 → ditutup -1R');

{
  // TP1 lewat di bar pertama, stop tersentuh di bar kedua. Kartu sudah
  // menyuruh geser stop ke breakeven begitu TP1 kena, jadi hasilnya nol.
  const r = journal.trackExcursion(buy, [
    bar('2026-10-16T09:00:00.000Z', 4215, 4199),
    bar('2026-10-16T09:15:00.000Z', 4205, 4185)
  ]);
  assert.strictEqual(r.resolved, true);
  assert.strictEqual(r.status, 'BREAKEVEN');
  assert.strictEqual(r.finalR, 0, 'kerugian yang tidak pernah ditanggung pembaca jangan dicatat');
  assert.strictEqual(r.maxTpHit, 1);
}
ok('stop setelah TP1 dicatat impas, bukan kalah penuh');

{
  // Satu bar menyentuh TP2 DAN stop sekaligus. Urutan dalam bar tidak
  // diketahui; konvensi memilih yang merugikan.
  const r = journal.trackExcursion(buy, [bar('2026-10-16T09:00:00.000Z', 4225, 4185)]);
  assert.strictEqual(r.status, 'SL');
  assert.strictEqual(r.finalR, -1, 'bar yang menyentuh dua sisi dinilai dari sisi ruginya');
}
ok('bar yang menyentuh untung dan rugi sekaligus dinilai pesimis');

{
  const r = journal.trackExcursion(sell, [bar('2026-10-16T09:00:00.000Z', 4201, 4168)]);
  assert.strictEqual(r.status, 'TP3');
  assert.strictEqual(r.finalR, 3);
}
ok('SELL adalah cerminan BUY, bukan rumus terpisah');

{
  const r = journal.trackExcursion(buy, [bar('2026-10-16T07:00:00.000Z', 4232, 4185)]);
  assert.strictEqual(r.resolved, false, 'candle sebelum rilis tidak boleh ikut menilai');
  assert.strictEqual(r.barsChecked, 0);
}
ok('candle sebelum waktu rilis diabaikan');

{
  const rusak = { direction: 'BUY', entry: 4200, stopLoss: 4200, releasedAt: buy.releasedAt };
  const r = journal.trackExcursion(rusak, [bar('2026-10-16T09:00:00.000Z', 4300, 4100)]);
  assert.strictEqual(r.resolved, false, 'risiko nol tidak boleh menghasilkan R tak hingga');
}
ok('sinyal dengan risiko nol tidak menghasilkan angka karangan');

// ============================================================
// 2. SESI PERDAGANGAN
// ============================================================

{
  assert.strictEqual(journal.classifySession(8), 'ASIA');
  assert.strictEqual(journal.classifySession(13), 'ASIA');
  assert.strictEqual(journal.classifySession(14), 'LONDON');
  assert.strictEqual(journal.classifySession(19), 'LONDON');
  assert.strictEqual(journal.classifySession(20), 'NEWYORK');
  assert.strictEqual(journal.classifySession(2), 'NEWYORK');
}
ok('sesi perdagangan terpetakan dari jam WIB');

// ============================================================
// 3. RINGKASAN STATISTIK
// ============================================================

const contoh = [
  { status: 'TP3', finalR: 3, maxTpHit: 3, mfeR: 3.2, maeR: 0.3, direction: 'BUY', session: 'LONDON' },
  { status: 'SL', finalR: -1, maxTpHit: 0, mfeR: 0.2, maeR: 1.0, direction: 'SELL', session: 'ASIA' },
  { status: 'BREAKEVEN', finalR: 0, maxTpHit: 1, mfeR: 1.4, maeR: 1.0, direction: 'BUY', session: 'NEWYORK' },
  { status: 'OPEN', finalR: null, maxTpHit: 1, mfeR: 1.1, maeR: 0.4, direction: 'BUY', session: 'LONDON' }
];

{
  const s = journal.computeRecapStats(contoh);
  assert.strictEqual(s.total, 4);
  assert.strictEqual(s.selesai, 3);
  assert.strictEqual(s.terbuka, 1);
  assert.strictEqual(s.menang, 1);
  assert.strictEqual(s.kalah, 1);
  assert.strictEqual(s.impas, 1);
  assert.strictEqual(s.totalR, 2, 'hasil bersih = 3 + (-1) + 0');
  assert.strictEqual(s.sentuhTp1, 2);
  assert.strictEqual(s.perArah.BUY, 3);
  assert.strictEqual(s.perSesi.ASIA, 1);
}
ok('ringkasan menghitung menang, kalah, impas, dan total R');

{
  const s = journal.computeRecapStats(contoh);
  assert.strictEqual(s.rateSiap, false, '3 sinyal jauh di bawah ambang sampel');
  assert.ok(s.winRate !== null, 'nilainya tetap dihitung, tapi pemakaiannya dijaga rateSiap');
}
ok('sampel kecil ditandai belum siap untuk persentase');

{
  const s = journal.computeRecapStats([]);
  assert.strictEqual(s.total, 0);
  assert.strictEqual(s.totalR, 0);
  assert.strictEqual(s.winRate, null, 'nol sinyal tidak boleh jadi 0% maupun 100%');
}
ok('tanpa sinyal, tidak ada persentase yang dikarang');

// ============================================================
// 4. JADWAL RECAP
// ============================================================

const cfg = { enabled: true, chatIds: ['-100'], dailyHour: 23, weeklyHour: 8 };
const saat = (weekday, hour, minute) => ({ year: '2026', month: '10', day: '19', weekday, hour, minute });

{
  assert.strictEqual(recap.decideRecapTick(saat('Mon', 23, 0), cfg).kind, 'DAILY');
  assert.strictEqual(recap.decideRecapTick(saat('Fri', 23, 4), cfg).kind, 'DAILY');
  assert.strictEqual(recap.decideRecapTick(saat('Sat', 8, 2), cfg).kind, 'WEEKLY');
}
ok('harian jatuh Senin-Jumat, mingguan jatuh Sabtu');

{
  assert.strictEqual(recap.decideRecapTick(saat('Mon', 23, 7), cfg).kind, null, 'di luar jendela pemicu');
  assert.strictEqual(recap.decideRecapTick(saat('Mon', 12, 0), cfg).kind, null, 'bukan jam recap');
  assert.strictEqual(recap.decideRecapTick(saat('Sat', 23, 0), cfg).kind, null, 'Sabtu tidak punya recap harian');
  assert.strictEqual(recap.decideRecapTick(saat('Sun', 8, 0), cfg).kind, null, 'Minggu tidak punya recap apa pun');
}
ok('di luar jadwal tidak ada recap yang dikirim');

{
  assert.strictEqual(recap.decideRecapTick(saat('Mon', 23, 0), { ...cfg, enabled: false }).reason, 'DISABLED');
  assert.strictEqual(recap.decideRecapTick(saat('Mon', 23, 0), { ...cfg, chatIds: [] }).reason, 'NO_CHAT_ID');
}
ok('recap dimatikan dan tanpa tujuan dibedakan alasannya');

// ============================================================
// 5. BATAS HARI WIB
// ============================================================

{
  // 00:00 WIB 19 Okt = 17:00 UTC 18 Okt. Tanpa konversi ini, sinyal pagi
  // WIB akan jatuh ke recap hari sebelumnya.
  assert.strictEqual(recap.wibDayStartIso(2026, 10, 19), '2026-10-18T17:00:00.000Z');
  assert.strictEqual(recap.wibDayStartIso(2026, 1, 1), '2025-12-31T17:00:00.000Z');
}
ok('batas hari dihitung menurut WIB, bukan UTC');

{
  const keys = recap.wibDateKeys(2026, 10, 19, 7);
  assert.strictEqual(keys.length, 7);
  assert.strictEqual(keys[0], '2026-10-13');
  assert.strictEqual(keys[6], '2026-10-19');
}
ok('kunci tanggal mingguan menyeberangi batas dengan benar');

// ============================================================
// 6. ISI RECAP
// ============================================================

const gate = {
  evaluasi: 448,
  rilis: 6,
  alasan: { BELUM_KONFIRM: 310, SETUP_MASIH_BERJALAN: 95, DATA_BUKAN_LIVE: 20, FREEZE_BERITA: 17 }
};

{
  const teks = recap.formatWeeklyRecap({
    periode: '12 – 18 Oktober 2026',
    stats: journal.computeRecapStats(contoh),
    kumulatif: journal.computeRecapStats(contoh),
    gate
  });

  assert.ok(teks.includes('+2.0R'), 'hasil bersih R wajib tampil');
  assert.ok(!/\d+\.\d%/.test(teks.split('Gerbang')[0]) || !teks.includes('░'),
    'batang persentase tidak boleh muncul saat sampel belum cukup');
  assert.ok(teks.includes('belum ditampilkan'), 'alasan penahanan persentase wajib dinyatakan');
  assert.ok(teks.includes('448'), 'tally gerbang ikut dilaporkan');
  assert.ok(teks.includes('⚠️'), 'data bukan live wajib diberi tanda');
}
ok('recap mingguan menaruh R di depan dan menahan persentase');

{
  const banyak = Array.from({ length: 26 }, (_, i) => (
    i < 16
      ? { status: 'TP3', finalR: 3, maxTpHit: 3, mfeR: 3.1, maeR: 0.3, direction: 'BUY', session: 'LONDON' }
      : { status: 'SL', finalR: -1, maxTpHit: 0, mfeR: 0.2, maeR: 1.0, direction: 'SELL', session: 'ASIA' }
  ));
  const kumulatif = journal.computeRecapStats(banyak);
  assert.strictEqual(kumulatif.rateSiap, true);

  const teks = recap.formatWeeklyRecap({
    periode: '12 – 18 Oktober 2026',
    stats: journal.computeRecapStats(contoh),
    kumulatif,
    gate
  });
  assert.ok(teks.includes('61.5%'), 'persentase muncul setelah sampel cukup');
  assert.ok(teks.includes('█'), 'batang proporsi ikut tampil');
  assert.ok(!teks.includes('belum ditampilkan'));
}
ok('persentase dan batang muncul begitu sampel mencukupi');

{
  const kosong = journal.computeRecapStats([]);
  const teks = recap.formatWeeklyRecap({
    periode: '12 – 18 Oktober 2026',
    stats: kosong,
    kumulatif: kosong,
    gate: { evaluasi: 0, rilis: 0, alasan: {} }
  });
  assert.ok(teks.length > 100, 'minggu kosong tetap menghasilkan recap utuh');
  assert.ok(!teks.includes('NaN') && !teks.includes('undefined'), teks);
}
ok('minggu tanpa satu pun sinyal tidak merusak recap');

{
  const t = { year: '2026', month: '10', day: '19', weekday: 'Mon', hour: 23, minute: 0 };
  const teks = recap.formatDailyRecap({ t, signals: [], openSignals: [], gate });
  assert.ok(teks.includes('Tidak ada sinyal hari ini'), 'diam harus dinyatakan, bukan dikosongkan');
  assert.ok(teks.includes('19 Oktober 2026'));
}
ok('hari tanpa sinyal tetap dilaporkan apa adanya');

{
  const t = { year: '2026', month: '10', day: '19', weekday: 'Mon', hour: 23, minute: 0 };
  const teks = recap.formatDailyRecap({
    t,
    signals: [{ direction: 'BUY', entry: 4208.5, releasedAt: '2026-10-19T07:30:00.000Z' }],
    openSignals: [{ direction: 'BUY', releasedAt: '2026-10-19T07:30:00.000Z', mfeR: 1.8, maeR: 0.4, maxTpHit: 1 }],
    gate
  });
  assert.ok(teks.includes('4208.50'));
  assert.ok(teks.includes('+1.8R') && teks.includes('-0.4R'), 'puncak dan titik terdalam ikut dilaporkan');
}
ok('recap harian memuat sinyal hari ini dan setup yang masih jalan');

// ============================================================
// 7. DIAGNOSIS KEKALAHAN
// ============================================================

const kalahDengan = (mfe, n) => journal.computeRecapStats(
  Array.from({ length: n }, () => ({
    status: 'SL', finalR: -1, maxTpHit: mfe >= 1 ? 1 : 0, mfeR: mfe, maeR: 1.0, direction: 'BUY', session: 'LONDON'
  }))
);

{
  const teks = recap.formatDiagnosisBlock(kalahDengan(1.5, 4));
  assert.ok(/manajemen posisi/.test(teks), 'MFE tinggi menunjuk manajemen posisi');
}
ok('kekalahan yang sempat untung didiagnosis sebagai manajemen posisi');

{
  const teks = recap.formatDiagnosisBlock(kalahDengan(0.15, 4));
  assert.ok(/persoalan arah/.test(teks), 'MFE rendah menunjuk persoalan arah');
}
ok('kekalahan yang langsung melawan didiagnosis sebagai persoalan arah');

{
  // Satu kekalahan tidak boleh melahirkan vonis. Ambang sampel pada
  // akurasi tidak ada artinya bila diagnosis boleh menyimpulkan dari n=1.
  const teks = recap.formatDiagnosisBlock(kalahDengan(0.15, 1));
  assert.ok(/Belum cukup untuk menyimpulkan/.test(teks), teks);
  assert.ok(!/persoalan arah/.test(teks), 'vonis dari satu sinyal harus ditahan');
  assert.ok(/\+0\.2R|\+0\.1R/.test(teks), 'angkanya tetap dilaporkan apa adanya');
}
ok('diagnosis ditahan selama kekalahan belum mencapai ambang');

{
  assert.strictEqual(recap.formatDiagnosisBlock(journal.computeRecapStats([])), '', 'tanpa kekalahan, tidak ada blok diagnosis');
}
ok('tanpa kekalahan sama sekali, diagnosis tidak dipaksakan muncul');

console.log(`\n${passed} uji lulus`);
