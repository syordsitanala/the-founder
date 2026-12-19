/**
 * ============================================================
 * test_market_question.mjs — Tanya-jawab pasar grup admin
 * ============================================================
 * Menjaga empat hal:
 *
 *   1. Pertanyaan pasar dikenali dan diarahkan ke timeframe yang benar —
 *      salah kenali berarti pertanyaan jatuh ke fallback chat bebas yang
 *      menjawab dengan level karangan.
 *   2. Obrolan biasa TIDAK dibajak jadi analisa.
 *   3. Kartu angka memuat seluruh angka terukur, dan menyatakan terang-
 *      terangan bila sumbernya bukan feed live.
 *   4. Prompt ke model memuat angkanya, dan melarang karangan.
 *
 * Tidak menyentuh jaringan: seluruhnya fungsi murni atas data buatan.
 * ============================================================
 */

import assert from 'node:assert/strict';

const mq = await import('../src/services/marketQuestionService.js');
const prompts = (await import('../src/services/goldAnalysisPrompts.js')).default;

let passed = 0;
const ok = (n) => { console.log(`  ok  ${n}`); passed++; };

// ============================================================
// 1. PENGENALAN NIAT
// ============================================================

{
  // Frasa persis yang diminta admin.
  assert.strictEqual(mq.isMarketQuestion('bikinin trend mingguan di berapa?'), true);
  assert.strictEqual(mq.detectTimeframe('bikinin trend mingguan di berapa?'), 'W1');
}
ok('"bikinin trend mingguan di berapa?" dikenali dan diarahkan ke W1');

{
  const kasus = [
    ['trend harian gimana', 'D1'],
    ['level support h4 di berapa', 'H4'],
    ['analisa m15 dong', 'M15'],
    ['resisten per jam', 'H1'],
    ['bias weekly emas', 'W1'],
    ['arah xauusd sepekan ke depan', 'W1']
  ];
  for (const [teks, tf] of kasus) {
    assert.strictEqual(mq.isMarketQuestion(teks), true, teks);
    assert.strictEqual(mq.detectTimeframe(teks), tf, teks);
  }
}
ok('kata timeframe Indonesia terpetakan ke W1/D1/H4/H1/M15');

{
  // Tanpa timeframe tapi jelas soal pasar → tetap dijawab, pakai default.
  assert.strictEqual(mq.isMarketQuestion('arah emas sekarang?'), true);
  assert.strictEqual(mq.detectTimeframe('arah emas sekarang?'), null);
}
ok('pertanyaan pasar tanpa timeframe tetap ditangkap, timeframe-nya default');

{
  for (const teks of ['pagi bos', 'makasih ya', 'ok siap', '/start', '/help', 'hm', '']) {
    assert.strictEqual(mq.isMarketQuestion(teks), false, `jangan bajak: "${teks}"`);
  }
}
ok('sapaan, perintah, dan pesan pendek tidak dibajak jadi analisa');

// ============================================================
// 1b. GERBANG GRUP ADMIN
// ============================================================

{
  /**
   * Whitelist admin berisi ID perorangan; pesan dari grup membawa ID grup.
   * Tanpa gerbang terpisah ini, fitur mati total di grup admin — diam,
   * tanpa error, dan pertanyaannya jatuh ke jalur yang mengarang angka.
   */
  const asli = process.env.FOUNDER_ADMIN_CHAT_ID;
  process.env.FOUNDER_ADMIN_CHAT_ID = '-5568396155';

  assert.strictEqual(mq.isAdminGroup('-5568396155'), true);
  assert.strictEqual(mq.isAdminGroup(-5568396155), true, 'angka maupun teks harus sama-sama dikenali');
  assert.strictEqual(mq.isAdminGroup('-1004442843454'), false, 'channel investor bukan grup admin');
  assert.strictEqual(mq.isAdminGroup(null), false);

  process.env.FOUNDER_ADMIN_CHAT_ID = '-100;  -200 ;';
  assert.strictEqual(mq.isAdminGroup('-200'), true, 'pemisah ";" dan spasi berlebih tetap terbaca');

  process.env.FOUNDER_ADMIN_CHAT_ID = '';
  assert.strictEqual(mq.isAdminGroup('-5568396155'), false, 'tanpa konfigurasi, tidak ada grup yang dipercaya');

  if (asli === undefined) delete process.env.FOUNDER_ADMIN_CHAT_ID;
  else process.env.FOUNDER_ADMIN_CHAT_ID = asli;
}
ok('grup admin dikenali dari FOUNDER_ADMIN_CHAT_ID, bukan whitelist perorangan');

// ============================================================
// 2. KARTU ANGKA
// ============================================================

const analisa = {
  timeframe: 'W1',
  candleCount: 260,
  lastCandleTime: '2026-10-12T00:00:00Z',
  lastPrice: 4215.8,
  maType: 'EMA',
  movingAverages: {
    ma50: 4102.33, ma100: 3890.5, ma200: 3450.12,
    slope50: 'NAIK', slope100: 'NAIK', slope200: 'NAIK',
    stack: 'BULLISH_STACK', priceVsMa50: 'DI ATAS', priceVsMa200: 'DI ATAS'
  },
  rsi: { period: 8, value: 68.4, zone: 'NETRAL', momentum: 'MENGUAT' },
  adx: { period: 14, value: 31.2, regime: 'TREN KUAT', direction: '+DI DOMINAN (BULLISH)' },
  atr: 86.44,
  levels: { supports: [4120.5, 4044.2], resistances: [4288.9] },
  fibonacci: { swingHigh: 4288.9, swingLow: 3980.1, goldenPocket: { from: 4100.2, to: 4140.6 } },
  scores: { maStack: 2, adx: 2, rsi: 1 },
  totalScore: 8,
  signal: 'STRONG BUY'
};

{
  const kartu = mq.formatMarketCard({
    timeframe: 'W1', analysis: analisa, livePrice: 4216.25, dataSource: 'MT5_LIVE'
  });

  for (const angka of ['4215.80', '4216.25', '3450.12', '86.44', '4288.90', '4120.50', '31.2', '68.4']) {
    assert.ok(kartu.includes(angka), `angka ${angka} hilang dari kartu`);
  }
  assert.ok(kartu.includes('+8'), 'skor mesin ikut tampil');
  assert.ok(kartu.includes('mingguan'), 'label timeframe dalam bahasa manusia');
  assert.ok(!kartu.includes('SUMBER BUKAN FEED LIVE'));
}
ok('kartu memuat seluruh angka terukur saat feed live');

{
  const kartu = mq.formatMarketCard({
    timeframe: 'W1', analysis: analisa, livePrice: null, dataSource: 'SYNTHETIC_FALLBACK'
  });
  assert.ok(kartu.includes('SUMBER BUKAN FEED LIVE'), 'sumber palsu wajib diumumkan');
  assert.ok(kartu.includes('SYNTHETIC_FALLBACK'), 'sebutkan sumbernya apa');
}
ok('sumber yang bukan feed live diumumkan terang-terangan di kartu');

{
  const kosong = mq.formatMarketCard({
    timeframe: 'H4', analysis: { timeframe: 'H4', candleCount: 40 }, livePrice: null, dataSource: 'MT5_LIVE'
  });
  assert.ok(!kosong.includes('NaN') && !kosong.includes('undefined'), kosong);
  assert.ok(kosong.includes('—'), 'angka yang tidak ada ditulis sebagai tanda kosong, bukan nol');
}
ok('indikator yang tidak terhitung tampil kosong, bukan nol karangan');

{
  const kartu = mq.formatMarketCard({
    timeframe: 'W1', analysis: analisa, livePrice: 4216.25, dataSource: 'MT5_LIVE'
  });
  assert.ok(/jangan diteruskan ke channel investor/i.test(kartu),
    'kartu admin memuat dasar perhitungan — peringatannya wajib menempel');
}
ok('kartu admin membawa peringatan agar tidak diteruskan ke investor');

{
  // Mesin memulangkan swing menurut urutan waktu. Di W1 itu menaruh level
  // bertahun lalu di depan level terdekat, dan pembaca mengambil yang depan.
  const acak = {
    ...analisa,
    levels: { resistances: [4381.24, 5596.72, 4696.59], supports: [2536.67, 4099.05, 3942.57] }
  };
  const kartu = mq.formatMarketCard({
    timeframe: 'W1', analysis: acak, livePrice: null, dataSource: 'MT5_LIVE'
  });

  const baris = kartu.split('\n');
  const res = baris.find((l) => l.startsWith('Resistance:'));
  const sup = baris.find((l) => l.startsWith('Support:'));

  assert.ok(res.indexOf('4381.24') < res.indexOf('4696.59'), res);
  assert.ok(res.indexOf('4696.59') < res.indexOf('5596.72'), res);
  assert.ok(sup.indexOf('4099.05') < sup.indexOf('3942.57'), sup);
  assert.ok(sup.indexOf('3942.57') < sup.indexOf('2536.67'), sup);
}
ok('level diurutkan dari yang terdekat ke harga, bukan menurut waktu swing');

// ============================================================
// 3. PROMPT KE MODEL
// ============================================================

{
  const p = prompts.buildMarketQaPrompt({
    question: 'bikinin trend mingguan di berapa?',
    timeframe: 'W1',
    analysis: analisa,
    livePrice: 4216.25,
    dataSource: 'MT5_LIVE'
  });

  assert.ok(p.includes('bikinin trend mingguan di berapa?'), 'pertanyaan asli ikut dikirim');
  for (const angka of ['4215.8', '3450.12', '86.44', '4288.9', '31.2']) {
    assert.ok(p.includes(angka), `angka ${angka} tidak disuntikkan ke prompt`);
  }
  assert.ok(/DILARANG KERAS mengarang/.test(prompts.MARKET_QA_SYSTEM_INSTRUCTION));
}
ok('prompt menyuntikkan angka terhitung dan melarang karangan');

{
  const p = prompts.buildMarketQaPrompt({
    question: 'trend mingguan?',
    timeframe: 'W1',
    analysis: analisa,
    livePrice: null,
    dataSource: 'SYNTHETIC_FALLBACK'
  });
  assert.ok(/BUKAN FEED LIVE/.test(p), 'model wajib diberi tahu sumbernya palsu');
}
ok('prompt memerintahkan model menyebut sumber palsu lebih dulu');

{
  const p = prompts.buildMarketQaPrompt({
    question: 'level w1?', timeframe: 'W1',
    analysis: { timeframe: 'W1', candleCount: 35, lastPrice: 4200 },
    livePrice: null, dataSource: 'MT5_LIVE'
  });
  assert.ok(p.includes('tidak tersedia'), 'indikator kosong ditulis apa adanya ke model');
  assert.ok(!p.includes('undefined') && !p.includes('null,'), p.slice(0, 400));
}
ok('indikator yang kosong dikirim sebagai "tidak tersedia", bukan undefined');

console.log(`\n${passed} uji lulus`);
