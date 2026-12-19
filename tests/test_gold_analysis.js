/**
 * ============================================================
 * test_gold_analysis.js — Uji Mesin Analisa XAUUSD Tri-Pillar
 * ============================================================
 * Menguji bagian DETERMINISTIK dari fitur analisa emas (tanpa
 * memanggil AI maupun broker):
 *   1. SMA / EMA terhadap nilai yang dihitung manual
 *   2. RSI Wilder terhadap deret referensi klasik
 *   3. ADX / DI pada tren naik & turun buatan
 *   4. Deteksi pola candlestick (engulfing, hammer, doji)
 *   5. Swing, Fibonacci retracement & golden pocket
 *   6. Order block + fair value gap
 *   7. analyzeTimeframe() end-to-end & konsistensi skor→sinyal
 *   8. Korelasi Pearson & klasifikasinya
 *   9. chunkText() tetap di bawah limit Telegram
 *  10. Prompt builder memuat seluruh bagian wajib
 * ============================================================
 */

const ti = await import('../src/utils/technicalIndicators.js');
const prompts = (await import('../src/services/goldAnalysisPrompts.js')).default;
const goldAnalysisService = (await import('../src/services/goldAnalysisService.js')).default;

console.log('====================================================');
console.log('🧪 Pengujian Mesin Analisa XAUUSD (Deterministik)');
console.log('====================================================\n');

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`  ✅ [PASS] ${message}`);
    passed++;
  } else {
    console.error(`  ❌ [FAIL] ${message}`);
    failed++;
  }
}

/** Pembanding float dengan toleransi. */
function near(actual, expected, tol = 0.01) {
  return actual != null && Math.abs(actual - expected) <= tol;
}

/** Membentuk candle dari OHLC sederhana. */
function candle(open, high, low, close, i = 0) {
  return {
    time: new Date(Date.UTC(2026, 0, 1, 0, i * 15)).toISOString(),
    open, high, low, close, volume: 1000
  };
}

/** Deret candle tren naik yang mulus (untuk uji MA/ADX). */
function uptrendSeries(count, start = 4000, step = 2) {
  const out = [];
  let price = start;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = price + step;
    out.push(candle(open, close + 0.5, open - 0.5, close, i));
    price = close;
  }
  return out;
}

// ============================================================
console.log('1️⃣  Moving Average');
// ============================================================
{
  const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  const s3 = ti.sma(values, 3);
  assert(s3[0] === null && s3[1] === null, 'SMA menghasilkan null sebelum periode matang');
  assert(near(s3[2], 2), 'SMA(3) titik pertama = 2 ((1+2+3)/3)');
  assert(near(s3[9], 9), 'SMA(3) titik terakhir = 9 ((8+9+10)/3)');

  // EMA(3): seed = SMA(1,2,3) = 2, k = 0.5 → 3, 3.5, 4.25, ...
  const e3 = ti.ema(values, 3);
  assert(near(e3[2], 2), 'EMA(3) seed = SMA periode pertama = 2');
  assert(near(e3[3], 3), 'EMA(3) langkah berikutnya = 3 (4*0.5 + 2*0.5)');
  assert(near(e3[4], 4), 'EMA(3) langkah ketiga = 4 (5*0.5 + 3*0.5)');

  assert(ti.movingAverage(values, 3, 'SMA')[9] === s3[9], 'movingAverage() memilih SMA saat diminta');
  assert(ti.movingAverage(values, 3, 'EMA')[9] === e3[9], 'movingAverage() default ke EMA');
  assert(ti.sma([1, 2], 5).every((v) => v === null), 'Data lebih pendek dari periode → seluruh series null');
}

// ============================================================
console.log('\n2️⃣  RSI (Wilder)');
// ============================================================
{
  // Deret referensi klasik Wilder (Welles Wilder, New Concepts, 1978)
  const closes = [
    44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42,
    45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28
  ];
  const r = ti.rsi(closes, 14);
  assert(near(r[14], 70.46, 0.5), `RSI(14) referensi Wilder ≈ 70.46 (dapat ${r[14]?.toFixed(2)})`);

  // Harga naik terus → RSI harus menempel di 100 (tidak ada loss sama sekali)
  const rising = Array.from({ length: 30 }, (_, i) => 100 + i);
  const rUp = ti.rsi(rising, 8);
  assert(near(rUp[29], 100, 0.001), 'RSI(8) = 100 pada kenaikan tanpa henti');

  // Harga turun terus → RSI harus 0
  const falling = Array.from({ length: 30 }, (_, i) => 100 - i);
  const rDown = ti.rsi(falling, 8);
  assert(near(rDown[29], 0, 0.001), 'RSI(8) = 0 pada penurunan tanpa henti');

  assert(ti.rsi([1, 2, 3], 8).every((v) => v === null), 'RSI null bila data kurang dari periode');
}

// ============================================================
console.log('\n3️⃣  ATR & ADX');
// ============================================================
{
  const up = uptrendSeries(80);
  const a = ti.adx(up, 14);

  assert(a.adx != null, 'ADX terhitung pada data yang cukup');
  assert(a.adx >= 0 && a.adx <= 100, `ADX berada di rentang 0-100 (${a.adx?.toFixed(1)})`);
  assert(a.plusDI > a.minusDI, `+DI dominan pada tren naik (+DI ${a.plusDI?.toFixed(1)} > -DI ${a.minusDI?.toFixed(1)})`);
  assert(a.adx > 25, `ADX mendeteksi tren kuat pada uptrend mulus (${a.adx?.toFixed(1)} > 25)`);

  // Tren turun — cermin dari uptrend
  const down = uptrendSeries(80).map((c, i, arr) => {
    const mirror = arr[arr.length - 1 - i];
    return candle(mirror.close, mirror.high, mirror.low, mirror.open, i);
  });
  const aDown = ti.adx(down, 14);
  assert(aDown.minusDI > aDown.plusDI, '-DI dominan pada tren turun');

  const atrVal = ti.atr(up, 14);
  assert(atrVal != null && atrVal > 0, `ATR bernilai positif (${atrVal?.toFixed(2)})`);
  assert(ti.adx(up.slice(0, 10), 14).adx === null, 'ADX null bila bar tidak cukup');
}

// ============================================================
console.log('\n4️⃣  Pola Candlestick');
// ============================================================
{
  // Bullish engulfing: candle turun kecil lalu candle naik yang menelan
  const engulf = [
    candle(100, 101, 99, 100, 0),
    candle(100, 101, 99, 100, 1),
    candle(100, 100.5, 97, 98, 2),   // bearish kecil
    candle(97.5, 103, 97, 102, 3)    // bullish menelan
  ];
  const pEngulf = ti.detectCandlestickPatterns(engulf, 3);
  assert(pEngulf.some((p) => p.name === 'Bullish Engulfing'), 'Mendeteksi Bullish Engulfing');

  // Hammer: badan kecil di atas, sumbu bawah panjang
  const hammer = [
    candle(100, 101, 99, 100, 0),
    candle(100, 101, 99, 100, 1),
    candle(100, 101, 99, 100, 2),
    candle(100, 100.5, 94, 100.2, 3)
  ];
  const pHammer = ti.detectCandlestickPatterns(hammer, 2);
  assert(pHammer.some((p) => p.name.includes('Hammer')), 'Mendeteksi Hammer / Bullish Pin Bar');

  // Doji: open ≈ close dengan range lebar
  const doji = [
    candle(100, 101, 99, 100, 0),
    candle(100, 101, 99, 100, 1),
    candle(100, 101, 99, 100, 2),
    candle(100, 104, 96, 100.05, 3)
  ];
  const pDoji = ti.detectCandlestickPatterns(doji, 2);
  assert(pDoji.some((p) => p.name === 'Doji'), 'Mendeteksi Doji');
  assert(pDoji.every((p) => ['BULLISH', 'BEARISH', 'NEUTRAL'].includes(p.bias)), 'Setiap pola punya bias yang valid');
  assert(ti.detectCandlestickPatterns([candle(1, 2, 0, 1)], 5).length === 0, 'Tidak crash pada data sangat pendek');
}

// ============================================================
console.log('\n5️⃣  Swing & Fibonacci');
// ============================================================
{
  // Bentuk V: turun ke 90 lalu naik ke 110
  const series = [];
  for (let i = 0; i < 20; i++) series.push(candle(110 - i, 111 - i, 109 - i, 110 - i, i));
  for (let i = 0; i < 20; i++) series.push(candle(90 + i, 91 + i, 89 + i, 90 + i, 20 + i));

  const swings = ti.findSwings(series, 3);
  assert(swings.lows.length > 0, `Menemukan swing low (${swings.lows.length} titik)`);
  assert(swings.highs.length === 0, 'Puncak di tepi jendela data memang tidak membentuk fractal (memicu jalur cadangan)');

  const fib = ti.fibonacciRetracement(swings, series[series.length - 1].close, series);
  if (fib) {
    assert(['UP', 'DOWN'].includes(fib.direction), `Arah leg terdeteksi: ${fib.direction}`);
    assert(fib.swingHigh.price > fib.swingLow.price, 'Swing high selalu di atas swing low');
    assert(near(fib.levels['0.000'], fib.direction === 'UP' ? fib.swingHigh.price : fib.swingLow.price, 0.01),
      'Level fib 0.0 bertepatan dengan ujung leg');
    assert(fib.goldenPocket.from < fib.goldenPocket.to, 'Golden pocket punya batas bawah < batas atas');
    assert(fib.extensions['1.618'] != null, 'Extension 1.618 tersedia untuk target');
  } else {
    assert(false, 'Fibonacci gagal dihitung pada pola V');
  }
}

// ============================================================
console.log('\n6️⃣  Order Block & Fair Value Gap');
// ============================================================
{
  const series = [];
  for (let i = 0; i < 30; i++) series.push(candle(100 + i * 0.1, 100.5 + i * 0.1, 99.5 + i * 0.1, 100.2 + i * 0.1, i));
  // Candle bearish (calon order block)
  series.push(candle(103.5, 103.6, 101.0, 101.2, 30));
  // Displacement naik tajam menembus high OB
  series.push(candle(101.3, 112.0, 101.2, 111.5, 31));
  for (let i = 0; i < 5; i++) series.push(candle(111.5 + i, 112.5 + i, 110.5 + i, 112 + i, 32 + i));

  const atrVal = ti.atr(series, 14);
  const obs = ti.detectOrderBlocks(series, atrVal);

  assert(obs.bullish != null, 'Mendeteksi bullish order block setelah displacement');
  if (obs.bullish) {
    assert(near(obs.bullish.high, 103.6, 0.01), `Zona atas OB = high candle OB (${obs.bullish.high})`);
    assert(near(obs.bullish.low, 101.0, 0.01), `Zona bawah OB = low candle OB (${obs.bullish.low})`);
    assert(obs.bullish.mitigated === false, 'OB belum ter-mitigasi karena harga tidak kembali ke zona');
  }
  assert(Array.isArray(obs.fairValueGaps), 'Daftar FVG selalu berupa array');
  assert(obs.fairValueGaps.some((g) => g.type === 'BULLISH'), 'Mendeteksi imbalance/FVG bullish pada displacement');
  assert(ti.detectOrderBlocks([], null).bullish === null, 'Aman saat dipanggil tanpa data');
}

// ============================================================
console.log('\n7️⃣  analyzeTimeframe() end-to-end');
// ============================================================
{
  // Data acak-deterministik yang cukup panjang untuk MA200
  const series = [];
  let price = 4000;
  for (let i = 0; i < 300; i++) {
    const drift = Math.sin(i / 11) * 6 + i * 0.08;
    const open = price;
    const close = 4000 + drift + (i % 3) * 0.4;
    series.push(candle(open, Math.max(open, close) + 1.5, Math.min(open, close) - 1.5, close, i));
    price = close;
  }

  const res = ti.analyzeTimeframe(series, { timeframe: 'H1', maType: 'EMA' });

  assert(!res.error, 'Analisa selesai tanpa error');
  assert(res.candleCount === 300, 'Jumlah candle tercatat benar');
  assert(res.movingAverages.ma200 != null, 'MA 200 terhitung pada 300 bar');
  assert(['BULLISH_STACK', 'BEARISH_STACK', 'TANGLED'].includes(res.movingAverages.stack), `Susunan MA valid: ${res.movingAverages.stack}`);
  assert(res.rsi.value >= 0 && res.rsi.value <= 100, `RSI dalam rentang wajar (${res.rsi.value})`);
  assert(res.adx.value != null, 'ADX terisi');
  assert(res.atr > 0, 'ATR positif');

  const keys = ['candlestick', 'maStack', 'priceVsMa200', 'rsi', 'adx', 'fibonacci', 'orderBlock'];
  assert(keys.every((k) => k in res.scores), 'Tujuh komponen skor lengkap');
  assert(keys.every((k) => res.scores[k] >= -2 && res.scores[k] <= 2), 'Setiap skor berada di rentang -2..+2');

  const sum = keys.reduce((a, k) => a + res.scores[k], 0);
  assert(sum === res.totalScore, `Total skor = jumlah komponen (${sum})`);
  assert(res.signal === ti.scoreToSignal(res.totalScore), `Label sinyal konsisten dengan skor: ${res.signal}`);

  if (res.plan) {
    const isBuy = res.plan.direction === 'BUY';
    assert(isBuy ? res.plan.stopLoss < res.plan.entry : res.plan.stopLoss > res.plan.entry,
      'Stop loss berada di sisi yang benar terhadap entry');
    assert(isBuy ? res.plan.takeProfits[0].price > res.plan.entry : res.plan.takeProfits[0].price < res.plan.entry,
      'Take profit berada di sisi yang benar terhadap entry');
    assert(res.plan.takeProfits.length === 3, 'Tiga level take profit tersedia');
  } else {
    assert(res.signal === 'NEUTRAL', 'Plan hanya kosong ketika sinyal NEUTRAL');
  }

  // Ambang skor → sinyal
  assert(ti.scoreToSignal(8) === 'STRONG BUY', 'Skor +8 → STRONG BUY');
  assert(ti.scoreToSignal(4) === 'BUY', 'Skor +4 → BUY');
  assert(ti.scoreToSignal(0) === 'NEUTRAL', 'Skor 0 → NEUTRAL');
  assert(ti.scoreToSignal(-4) === 'SELL', 'Skor -4 → SELL');
  assert(ti.scoreToSignal(-9) === 'STRONG SELL', 'Skor -9 → STRONG SELL');

  // Data terlalu pendek harus ditolak dengan rapi, bukan crash
  const short = ti.analyzeTimeframe(series.slice(0, 10), { timeframe: 'M15' });
  assert(short.error && short.candleCount === 10, 'Data kurang dari 30 bar ditolak dengan pesan jelas');
}

// ============================================================
console.log('\n8️⃣  Korelasi Pearson');
// ============================================================
{
  const a = [1, 2, 3, 4, 5, 6, 7, 8];
  const perfectUp = [2, 4, 6, 8, 10, 12, 14, 16];
  const perfectDown = [16, 14, 12, 10, 8, 6, 4, 2];

  assert(near(goldAnalysisService.pearson(a, perfectUp), 1, 0.0001), 'Korelasi +1 pada hubungan linear searah');
  assert(near(goldAnalysisService.pearson(a, perfectDown), -1, 0.0001), 'Korelasi -1 pada hubungan linear berlawanan');
  assert(goldAnalysisService.pearson([1, 2], [1, 2]) === null, 'Null bila sampel kurang dari 3');
  assert(goldAnalysisService.pearson(a, [5, 5, 5, 5, 5, 5, 5, 5]) === null, 'Null bila salah satu deret konstan');

  assert(goldAnalysisService.classifyCorrelation(-0.85) === 'NEGATIF KUAT', 'Klasifikasi -0.85 = negatif kuat');
  assert(goldAnalysisService.classifyCorrelation(-0.55) === 'NEGATIF MODERAT', 'Klasifikasi -0.55 = negatif moderat');
  assert(goldAnalysisService.classifyCorrelation(-0.30) === 'NEGATIF LEMAH', 'Klasifikasi -0.30 = negatif lemah');
  assert(goldAnalysisService.classifyCorrelation(0.05).includes('TIDAK ADA'), 'Klasifikasi 0.05 = tidak ada korelasi');
  assert(goldAnalysisService.classifyCorrelation(0.40).includes('ANOMALI'), 'Klasifikasi +0.40 = anomali positif');
  assert(goldAnalysisService.classifyCorrelation(null) === 'TIDAK TERSEDIA', 'Null ditangani sebagai TIDAK TERSEDIA');
}

// ============================================================
console.log('\n9️⃣  chunkText() untuk limit Telegram');
// ============================================================
{
  const long = Array.from({ length: 400 }, (_, i) => `Baris analisa nomor ${i} dengan isi yang cukup panjang.`).join('\n\n');
  const chunks = goldAnalysisService.chunkText(long, 3800);

  assert(chunks.length > 1, `Teks panjang dipecah menjadi ${chunks.length} bagian`);
  assert(chunks.every((c) => c.length <= 3800), 'Setiap potongan tetap di bawah limit 4096 Telegram');
  assert(chunks.join('').replace(/\s/g, '') === long.replace(/\s/g, ''), 'Tidak ada isi yang hilang saat dipecah');
  assert(goldAnalysisService.chunkText('pendek').length === 1, 'Teks pendek tidak dipecah');
  assert(goldAnalysisService.chunkText('').length === 0, 'Teks kosong menghasilkan array kosong');
}

// ============================================================
console.log('\n🔟 Prompt builder');
// ============================================================
{
  const analyses = [ti.analyzeTimeframe(uptrendSeries(300), { timeframe: 'H1' })];

  const techPrompt = prompts.buildTechnicalPrompt({
    symbol: 'XAUUSD', maType: 'EMA', analyses, dataSource: 'MT5_LIVE', livePrice: 4321.5
  });
  const techSections = ['MA 50', 'MA 100', 'MA 200', 'RSI (8)', 'ADX', 'Fibonacci', 'Order Block', 'KONFLUENSI MULTI-TIMEFRAME'];
  assert(techSections.every((s) => techPrompt.includes(s)), 'Prompt teknikal memuat seluruh 8 indikator + konfluensi');
  assert(techPrompt.includes('"signal"'), 'Prompt teknikal menyuntikkan JSON hasil perhitungan');

  const warnPrompt = prompts.buildTechnicalPrompt({
    symbol: 'XAUUSD', maType: 'EMA', analyses, dataSource: 'SYNTHETIC_FALLBACK'
  });
  assert(warnPrompt.includes('PERINGATAN') && warnPrompt.includes('RENDAH'),
    'Sumber data sintetis memicu peringatan wajib di prompt');

  const newsPrompt = prompts.buildNewsPrompt({
    calendar: {
      date: '4 Oktober 2026', source: 'Forex Factory', totalEvents: 1, highImpactCount: 1,
      events: [{ currency: 'USD', event: 'Core CPI', impact: 'High', timeWib: '19:30 WIB', forecast: '0.3%', previous: '0.2%', actual: '0.4%' }]
    },
    shield: { shieldMode: 'STANDBY_MONITORING', isSafeForTrading: true, nextMajorEvent: 'Core CPI' },
    goldPrice: '4300.00'
  });
  assert(newsPrompt.includes('Core CPI') && newsPrompt.includes('0.4%'), 'Prompt news menyuntikkan data kalender asli');
  assert(newsPrompt.includes('TERBALIK') && newsPrompt.includes('KORELASI TERPUTUS'),
    'Prompt news memuat aturan indikator terbalik & pengecualian korelasi');

  const dxyPrompt = prompts.buildDxyPrompt({
    goldPrice: '4300.00',
    correlation: { dxySymbol: 'USDX', coefficients: { '20D': { value: -0.78 } } },
    goldTechnical: analyses[0]
  });
  assert(dxyPrompt.includes('57,6%') && dxyPrompt.includes('USD STRENGTH'),
    'Prompt DXY memuat bobot komposisi & pemisahan USD strength vs counterpart weakness');
  assert(dxyPrompt.includes('-0.78'), 'Prompt DXY menyuntikkan koefisien korelasi terhitung');

  const noCorr = prompts.buildDxyPrompt({ goldPrice: null, correlation: null });
  assert(noCorr.includes('ESTIMASI, bukan perhitungan'),
    'Tanpa data korelasi, prompt memaksa model melabeli angkanya sebagai estimasi');

  const confluence = prompts.buildConfluencePrompt({
    newsReport: 'Bias emas bullish.', technicalReport: 'Sinyal BUY.', dxyReport: 'DXY bearish.'
  });
  assert(confluence.includes('NO TRADE') && confluence.includes('DECOUPLED'),
    'Prompt konfluensi memuat aturan NO TRADE & penanganan korelasi terputus');
}

// ============================================================
console.log('\n1️⃣0️⃣.5  DXY sintetis dari pair broker');
// ============================================================
{
  const K = 50.14348112;
  const COMP = [
    ['EURUSD', -0.576], ['USDJPY', 0.136], ['GBPUSD', -0.119],
    ['USDCAD', 0.091], ['USDSEK', 0.042], ['USDCHF', 0.036]
  ];

  const dxyFrom = (px, comps = COMP, renormalise = false) => {
    const scale = renormalise
      ? 1 / comps.reduce((a, [, e]) => a + Math.abs(e), 0)
      : 1;
    let v = K;
    for (const [s, e] of comps) v *= Math.pow(px[s], e * scale);
    return v;
  };

  // Bobot resmi ICE berjumlah 1.0 secara absolut
  const totalW = COMP.reduce((a, [, e]) => a + Math.abs(e), 0);
  assert(near(totalW, 1.0, 1e-9), `Bobot DXY berjumlah 1.0 (${totalW.toFixed(3)})`);

  // Arah bobot: pair ber-quote USD harus negatif
  const sign = Object.fromEntries(COMP);
  assert(sign.EURUSD < 0 && sign.GBPUSD < 0, 'EURUSD & GBPUSD bereksponen negatif (USD di penyebut)');
  assert(sign.USDJPY > 0 && sign.USDCAD > 0 && sign.USDCHF > 0, 'Pair ber-base USD bereksponen positif');

  // Arah indeks: USD menguat (EUR melemah) harus menaikkan DXY
  const base = { EURUSD: 1.0850, USDJPY: 149.50, GBPUSD: 1.2700, USDCAD: 1.3600, USDSEK: 10.450, USDCHF: 0.8800 };
  const usdStronger = { ...base, EURUSD: 1.0700, GBPUSD: 1.2600, USDJPY: 151.0 };
  assert(dxyFrom(usdStronger) > dxyFrom(base), 'USD menguat → indeks naik');

  const usdWeaker = { ...base, EURUSD: 1.1000, GBPUSD: 1.2850, USDJPY: 147.0 };
  assert(dxyFrom(usdWeaker) < dxyFrom(base), 'USD melemah → indeks turun');

  // Deret harga buatan untuk menguji korelasi
  const days = 120;
  const seriesFull = [];
  const seriesPartial = [];
  const goldSeries = [];
  for (let i = 0; i < days; i++) {
    const drift = Math.sin(i / 9) * 0.02 + i * 0.0004;
    const px = {
      EURUSD: 1.0850 * (1 - drift),
      USDJPY: 149.50 * (1 + drift * 0.8),
      GBPUSD: 1.2700 * (1 - drift * 0.9),
      USDCAD: 1.3600 * (1 + drift * 0.5),
      USDSEK: 10.450 * (1 + drift * 0.6),
      USDCHF: 0.8800 * (1 + drift * 0.7)
    };
    seriesFull.push(dxyFrom(px));
    seriesPartial.push(dxyFrom(px, COMP.filter(([s]) => s !== 'USDSEK'), true));
    // Emas bergerak berlawanan arah dolar, plus derau kecil
    goldSeries.push(4000 * (1 - drift * 1.4) + Math.cos(i / 4) * 2);
  }

  const returns = (arr) => arr.slice(1).map((v, i) => (v - arr[i]) / arr[i]);
  const rFull = goldAnalysisService.pearson(returns(goldSeries), returns(seriesFull));
  const rPartial = goldAnalysisService.pearson(returns(goldSeries), returns(seriesPartial));

  assert(rFull < -0.7, `Indeks penuh menangkap korelasi negatif kuat (${rFull.toFixed(3)})`);
  assert(
    near(rFull, rPartial, 0.05),
    `Indeks parsial memberi koefisien setara: penuh ${rFull.toFixed(3)} vs parsial ${rPartial.toFixed(3)}`
  );

  // Klaim inti: return kebal terhadap konstanta pengali, jadi level absolut
  // indeks boleh tidak sebanding dengan DXY resmi tanpa merusak korelasi.
  const scaled = seriesFull.map((v) => v * 7.3);
  const rScaled = goldAnalysisService.pearson(returns(goldSeries), returns(scaled));
  assert(near(rFull, rScaled, 1e-9), 'Korelasi tidak berubah saat seluruh deret dikali konstanta');

  assert(
    Math.abs(dxyFrom(base) - dxyFrom(base, COMP.filter(([s]) => s !== 'USDSEK'), true)) > 1,
    'Level absolut indeks parsial memang berbeda — itu sebabnya hanya return yang dipakai'
  );
}

// ============================================================
console.log('\n1️⃣1️⃣  Penjadwal laporan per jam');
// ============================================================
{
  const sched = await import('../src/services/goldReportScheduler.js');

  // --- Pembacaan konfigurasi dari environment ---
  process.env.GOLD_REPORT_CHAT_ID = '-5568396155';
  process.env.GOLD_REPORT_FULL_HOURS = '7;19';
  const cfg = sched.getScheduleConfig();

  assert(cfg.chatId === '-5568396155', 'Chat ID grup terbaca dari environment');
  assert(cfg.startHour === 7 && cfg.endHour === 23, `Jendela default 07:00-23:00 (${cfg.startHour}-${cfg.endHour})`);
  assert(JSON.stringify(cfg.fullHours) === '[7,19]', 'GOLD_REPORT_FULL_HOURS dipisah dengan ";" bukan koma');
  assert(cfg.enabled === true, 'Penjadwal aktif secara default');

  // --- Keputusan per slot waktu (fungsi murni, tidak menyentuh jaringan) ---
  const at = (weekday, hour, minute = 0) => ({
    year: '2026', month: '10', day: '05', weekday, hour, minute
  });

  const senin10 = sched.decideTick(at('Mon', 10), cfg);
  assert(senin10.send === true, 'Senin 10:00 → kirim');
  assert(senin10.mode === 'TECHNICAL', 'Jam biasa memakai mode TECHNICAL');

  const senin7 = sched.decideTick(at('Mon', 7), cfg);
  assert(senin7.send === true && senin7.mode === 'FULL', 'Senin 07:00 → konfluensi penuh');

  const senin19 = sched.decideTick(at('Mon', 19), cfg);
  assert(senin19.mode === 'FULL', 'Senin 19:00 → konfluensi penuh');

  assert(sched.decideTick(at('Mon', 23), cfg).send === true, 'Jam 23:00 masih dalam jendela (batas akhir)');
  assert(sched.decideTick(at('Mon', 6), cfg).reason === 'OUTSIDE_WINDOW', 'Jam 06:00 di luar jendela');
  assert(sched.decideTick(at('Mon', 0), cfg).reason === 'OUTSIDE_WINDOW', 'Tengah malam di luar jendela');
  assert(sched.decideTick(at('Sat', 10), cfg).reason === 'WEEKEND', 'Sabtu dilewati');
  assert(sched.decideTick(at('Sun', 10), cfg).reason === 'WEEKEND', 'Minggu dilewati');
  assert(sched.decideTick(at('Mon', 10, 37), cfg).reason === 'NOT_TOP_OF_SLOT', 'Menit 37 tidak memicu evaluasi');
  // Slot 15 menit, selaras penutupan bar M15: 00, 15, 30, 45.
  for (const m of [0, 15, 30, 45]) {
    assert(sched.decideTick(at('Mon', 10, m), cfg).send === true, `Menit ${m} memicu evaluasi`);
  }
  // Jendela menit 0-4 tiap slot: deploy yang jatuh tepat di menit 0 tidak membuat satu slot hilang
  assert(sched.decideTick(at('Mon', 10, 4), cfg).send === true, 'Menit 4 masih dalam jendela pemicu');
  assert(sched.decideTick(at('Mon', 10, 34), cfg).send === true, 'Menit 34 masih dalam jendela slot 30');
  assert(sched.decideTick(at('Mon', 10, 5), cfg).reason === 'NOT_TOP_OF_SLOT', 'Menit 5 sudah di luar jendela');
  assert(
    sched.decideTick(at('Mon', 10, 0), cfg).slot === sched.decideTick(at('Mon', 10, 4), cfg).slot,
    'Seluruh jendela berbagi satu slot, sehingga dedup Firestore mencegah evaluasi ganda'
  );
  assert(
    sched.decideTick(at('Mon', 10, 0), cfg).slot !== sched.decideTick(at('Mon', 10, 15), cfg).slot,
    'Slot berbeda dalam jam yang sama harus punya kunci berbeda'
  );

  // --- Hitung jumlah laporan per hari kerja ---
  let sendCount = 0;
  let fullCount = 0;
  const slotKeys = new Set();
  for (let h = 0; h < 24; h++) {
    for (const m of [0, 15, 30, 45]) {
      const d = sched.decideTick(at('Wed', h, m), cfg);
      if (d.send) {
        sendCount++;
        slotKeys.add(d.slot);
        if (d.mode === 'FULL') fullCount++;
      }
    }
  }
  assert(sendCount === 68, `68 evaluasi per hari kerja — 17 jam × 4 slot (dapat ${sendCount})`);
  assert(slotKeys.size === 68, `tiap evaluasi punya kunci slot sendiri (dapat ${slotKeys.size})`);
  assert(fullCount === 8, `2 jam konfluensi penuh × 4 slot (dapat ${fullCount})`);

  // --- Slot unik per 15 menit, dipakai mencegah evaluasi ganda ---
  const a = sched.decideTick(at('Mon', 10), cfg).slot;
  const b = sched.decideTick(at('Mon', 10, 0), cfg).slot;
  const c = sched.decideTick(at('Mon', 11), cfg).slot;
  assert(a === b, 'Slot sama untuk kuartal yang sama');
  assert(a !== c, 'Slot berbeda untuk jam berbeda');
  assert(/^2026-10-05T10:00$/.test(a), `Format slot jelas & terurut: ${a}`);

  // --- Saklar mati & chat belum diset ---
  const offCfg = { ...cfg, enabled: false };
  assert(sched.decideTick(at('Mon', 10), offCfg).reason === 'DISABLED', 'GOLD_REPORT_ENABLED=false menghentikan kiriman');
  // Tujuan sekarang berupa daftar; mengosongkan `chatId` tunggal saja tidak
  // cukup, karena itu bukan lagi sumber kebenarannya.
  const noChat = { ...cfg, chatIds: [], chatId: '' };
  assert(sched.decideTick(at('Mon', 10), noChat).reason === 'NO_CHAT_ID', 'Tanpa chat ID tidak ada kiriman');

  // --- Tanpa chat ID, tick paksa pun harus menolak (tidak boleh kirim ke mana-mana) ---
  delete process.env.GOLD_REPORT_CHAT_ID;
  const forced = await sched.runSchedulerTick({ force: true });
  assert(forced.skipped === 'NO_CHAT_ID', 'Tick paksa tetap menolak saat chat ID kosong');
  process.env.GOLD_REPORT_CHAT_ID = '-5568396155';

  // --- Ambang konfluensi ---
  delete process.env.GOLD_SIGNAL_MIN_SCORE;
  assert(sched.getScheduleConfig().minScore === 5, 'Ambang konfluensi default ±5');
  process.env.GOLD_SIGNAL_MIN_SCORE = '7';
  assert(sched.getScheduleConfig().minScore === 7, 'GOLD_SIGNAL_MIN_SCORE menggeser ambang');
  delete process.env.GOLD_SIGNAL_MIN_SCORE;

  // --- Bar berjalan dibuang sebelum skor dihitung ---
  //
  // Bridge memulangkan bar posisi 0 yang belum tutup. Gerbang sinyal tidak
  // boleh berdiri di atasnya: skornya masih bisa berubah sampai bar ditutup,
  // sementara sinyal yang telanjur dikirim mengunci setup sampai stop/target.
  const bars = [
    { time: '2026-10-05T10:00:00Z', close: 1 },
    { time: '2026-10-05T10:15:00Z', close: 2 },
    { time: '2026-10-05T10:30:00Z', close: 3 }
  ];
  const tertutup = goldAnalysisService.dropFormingBar(bars, true);
  assert(tertutup.length === 2, `Bar berjalan dibuang (sisa ${tertutup.length})`);
  assert(tertutup[tertutup.length - 1].close === 2, 'Bar terakhir yang dinilai adalah bar yang sudah tutup');
  assert(goldAnalysisService.dropFormingBar(bars, false).length === 3, 'Tanpa flag, seluruh bar dipakai apa adanya');
  assert(goldAnalysisService.dropFormingBar(bars, true) !== bars, 'Array asal tidak dimutasi');
  assert(bars.length === 3, 'Array asal tetap utuh setelah pembuangan');
  assert(goldAnalysisService.dropFormingBar([bars[0]], true).length === 1, 'Satu bar tidak dikosongkan jadi nol');
  assert(goldAnalysisService.dropFormingBar([], true).length === 0, 'Daftar kosong tetap kosong, bukan error');

  // --- Status untuk endpoint diagnostik ---
  const st = await sched.getSchedulerStatus();
  assert(st.config.evaluasiPerHari === 68, 'Status melaporkan 68 evaluasi per hari (17 jam × 4 slot)');
  assert(st.config.intervalMenit === 15, 'Status menyebut jarak evaluasi 15 menit');
  assert(
    st.config.dasarSkor.includes('bar tertutup'),
    'Status menyatakan skor dihitung dari bar tertutup, bukan bar berjalan'
  );
  assert(st.config.days === 'Senin - Jumat', 'Status melaporkan hari kerja saja');
  assert(typeof st.now === 'string' && st.now.includes('WIB'), 'Status menampilkan waktu WIB');
  assert(st.config.triggerWindow.includes('0-4'), 'Status menyebut jendela pemicu menit 0-4');
  assert(
    st.config.ambangKonfluensi.includes('M15'),
    'Status menyebut syarat konfirmasi ketiga timeframe'
  );
  assert(
    'activeSignal' in st,
    'Status memuat sinyal yang sedang berjalan (dasar aturan satu-sinyal-per-setup)'
  );
}

// ============================================================
console.log('\n====================================================');
console.log(`📊 HASIL: ${passed} lulus, ${failed} gagal`);
console.log('====================================================');

if (failed > 0) process.exit(1);
console.log('🎉 Seluruh pengujian deterministik lulus.\n');
