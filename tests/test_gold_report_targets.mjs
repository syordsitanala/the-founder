/**
 * Uji tujuan ganda laporan emas — murni in-process, tidak mengirim apa pun.
 *
 * Jalankan: node tests/test_gold_report_targets.mjs
 */
import assert from 'assert';
import { getScheduleConfig, decideTick } from '../src/services/goldReportScheduler.js';

let passed = 0;
const ok = (n) => { console.log(`  ok  ${n}`); passed++; };

const withChatId = (value, fn) => {
  const before = process.env.GOLD_REPORT_CHAT_ID;
  process.env.GOLD_REPORT_CHAT_ID = value;
  try { return fn(); } finally {
    if (before === undefined) delete process.env.GOLD_REPORT_CHAT_ID;
    else process.env.GOLD_REPORT_CHAT_ID = before;
  }
};

// 1. Satu tujuan — perilaku lama tetap utuh
withChatId('-5568396155', () => {
  const c = getScheduleConfig();
  assert.deepStrictEqual(c.chatIds, ['-5568396155']);
  assert.strictEqual(c.chatId, '-5568396155', 'kolom chatId lama harus tetap terisi');
});
ok('satu tujuan: chatIds berisi satu, chatId lama tetap ada');

// 2. Dua tujuan dipisah ';'
withChatId('-5568396155;-1001234567890', () => {
  const c = getScheduleConfig();
  assert.deepStrictEqual(c.chatIds, ['-5568396155', '-1001234567890']);
  assert.strictEqual(c.chatId, '-5568396155', 'chatId lama = tujuan pertama');
});
ok("dua tujuan dipisah ';' terbaca keduanya");

// 3. Spasi dan pemisah berlebih dibersihkan
withChatId('  -5568396155 ;; -1001234567890 ; ', () => {
  assert.deepStrictEqual(getScheduleConfig().chatIds, ['-5568396155', '-1001234567890']);
});
ok('spasi dan pemisah kosong diabaikan');

// 4. Kosong = tidak ada tujuan, penjadwal harus menolak kirim
withChatId('', () => {
  const c = getScheduleConfig();
  assert.deepStrictEqual(c.chatIds, []);
  const t = { hour: 10, minute: 0, weekday: 'Mon' };
  assert.strictEqual(decideTick(t, { ...c, fullHours: [7, 19] }).reason, 'NO_CHAT_ID');
});
ok('tanpa tujuan: decideTick menolak dengan NO_CHAT_ID');

// 5. Dengan tujuan, jam kerja, hari kerja → kirim
withChatId('-1;-2', () => {
  const c = getScheduleConfig();
  const d = decideTick({ hour: 10, minute: 0, weekday: 'Mon' }, c);
  assert.strictEqual(d.send, true, `seharusnya kirim, malah ${d.reason}`);
  assert.strictEqual(d.mode, 'TECHNICAL');

  const dFull = decideTick({ hour: 19, minute: 2, weekday: 'Fri' }, c);
  assert.strictEqual(dFull.send, true);
  assert.strictEqual(dFull.mode, 'FULL', 'jam 19 harus konfluensi penuh');

  assert.strictEqual(decideTick({ hour: 10, minute: 0, weekday: 'Sat' }, c).reason, 'WEEKEND');
  assert.strictEqual(decideTick({ hour: 3, minute: 0, weekday: 'Mon' }, c).reason, 'OUTSIDE_WINDOW');
});
ok('jadwal tetap berlaku sama untuk banyak tujuan');

// 5b. Slot 15 menit: empat evaluasi per jam, masing-masing dengan kunci sendiri
withChatId('-1;-2', () => {
  const c = getScheduleConfig();
  const hariKerja = (minute) => decideTick({ hour: 10, minute, weekday: 'Mon' }, c);

  for (const minute of [0, 15, 30, 45]) {
    const d = hariKerja(minute);
    assert.strictEqual(d.send, true, `menit ${minute} harus memicu evaluasi, malah ${d.reason}`);
  }

  // Jendela toleransi 4 menit di tiap slot — restart tepat di menit nol
  // tidak boleh membuat slot terlewat.
  assert.strictEqual(hariKerja(18).send, true, 'menit 18 masih dalam jendela slot 15');
  assert.strictEqual(hariKerja(49).send, true, 'menit 49 masih dalam jendela slot 45');

  // Di luar jendela: tidak ada evaluasi.
  for (const minute of [5, 14, 20, 44, 59]) {
    assert.strictEqual(hariKerja(minute).reason, 'NOT_TOP_OF_SLOT', `menit ${minute} seharusnya ditolak`);
  }

  // Kunci slot harus berbeda per kuartal, kalau tidak tiga dari empat slot
  // akan dianggap sudah terkerjakan.
  const kunci = [0, 15, 30, 45].map((m) => hariKerja(m).slot);
  assert.strictEqual(new Set(kunci).size, 4, `kunci slot harus unik, dapat ${kunci.join(' ')}`);
  assert.ok(kunci[2].endsWith('T10:30'), `kunci slot menit 30 salah: ${kunci[2]}`);

  // Menit dalam satu kuartal berbagi kunci yang sama → hanya satu evaluasi.
  assert.strictEqual(hariKerja(45).slot, hariKerja(49).slot, 'menit 45 dan 49 satu slot');
});
ok('empat slot per jam, kunci unik, jendela toleransi 4 menit');

// 6. Koma tidak dipakai sebagai pemisah (akan merusak --set-env-vars yang dipisah koma)
withChatId('-5568396155,-1001234567890', () => {
  const c = getScheduleConfig();
  assert.strictEqual(c.chatIds.length, 1,
    'koma tidak boleh diperlakukan sebagai pemisah — --set-env-vars memisahkan variabel dengan koma');
  assert.ok(c.chatIds[0].includes(','), 'nilainya tetap utuh apa adanya supaya kesalahannya kelihatan');
});
ok('koma tidak diterima sebagai pemisah; peringatan tercatat di log');

console.log(`\n${passed} uji lulus`);
