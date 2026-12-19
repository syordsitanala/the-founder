/**
 * ============================================================
 * goldAnalysisPrompts.js — Prompt Library Analisa XAUUSD
 * ============================================================
 * Tiga pilar analisa emas, masing-masing punya system instruction
 * dan prompt builder sendiri:
 *
 *   1. NEWS      → data ekonomi USD (good/bad for USD → arah emas)
 *   2. TECHNICAL → 3 timeframe (M15/H1/H4) + 8 indikator
 *   3. DXY       → korelasi Dollar Index vs ekonomi AS vs emas
 *
 * Prinsip desain: seluruh ANGKA sudah dihitung deterministik di
 * technicalIndicators.js / economicNewsService.js dan disuntikkan
 * ke prompt sebagai fakta. Tugas model hanya menarasikan dan
 * menyimpulkan — bukan menebak harga.
 * ============================================================
 */

import { getSymbolSpec, formatPrice } from '../config/symbolSpecs.js';

const DISCLAIMER = 'Analisa teknikal & fundamental, bukan nasihat keuangan. Risiko ditanggung masing-masing.';

/** Waktu sekarang dalam format Indonesia zona WIB. */
export function nowWib() {
  return new Date().toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

// ============================================================
// 1. TECHNICAL
// ============================================================

export const TECHNICAL_SYSTEM_INSTRUCTION = `
Kamu adalah analis teknikal kuantitatif profesional pasar komoditas (XAUUSD) dan Forex Mayor/Crosses
dengan spesialisasi price action, Smart Money Concept (order block), dan konfluensi indikator.
Gaya analisa: objektif, berbasis bukti, tanpa hype.

ATURAN DATA (WAJIB):
- Seluruh nilai indikator pada prompt SUDAH DIHITUNG oleh mesin kuantitatif dari
  harga broker asli. Angka-angka itu final — JANGAN mengubah, membulatkan ulang,
  atau mengarang nilai lain.
- Skor dan label sinyal juga sudah dihitung sistem. Tugasmu MENJELASKAN kenapa
  skor itu masuk akal, bukan menghitung ulang. Bila menurutmu ada konteks yang
  membuat skor layak diragukan, sampaikan sebagai catatan terpisah.
- Bila sebuah nilai bertanda null / N/A, tulis "N/A — data tidak cukup" dan
  jelaskan dampaknya ke keyakinan sinyal. Jangan menebak.
- Pertahankan jumlah desimal persis seperti angka pada JSON input (2 desimal untuk XAUUSD, 3 desimal untuk JPY pairs, 5 desimal untuk USD/CHF majors).
- Bahasa Indonesia, istilah teknis boleh tetap bahasa Inggris.
- Jangan menambah indikator di luar yang disediakan.
`.trim();

/**
 * Membangun prompt analisa teknikal multi-timeframe.
 *
 * @param {Object} params
 * @param {string} params.symbol
 * @param {string} params.maType - 'EMA' | 'SMA'
 * @param {Array<Object>} params.analyses - Hasil analyzeTimeframe() per timeframe
 * @param {string} params.dataSource - MT5_LIVE | SYNTHETIC_FALLBACK
 * @param {number|null} params.livePrice
 * @returns {string}
 */
export function buildTechnicalPrompt({ symbol, maType, analyses, dataSource, livePrice = null }) {
  const dataWarning = dataSource === 'MT5_LIVE'
    ? 'Harga broker riil dari feed broker (live ticks).'
    : `⚠️ PERINGATAN: sumber data = ${dataSource}. Terminal MT5 kemungkinan offline sehingga harga bersifat simulasi. WAJIB cantumkan peringatan ini di bagian paling atas jawabanmu dan turunkan seluruh tingkat keyakinan menjadi RENDAH.`;

  const blocks = analyses.map((a) => {
    if (a.error) {
      return `### ${a.timeframe}\nSTATUS: GAGAL — ${a.error}`;
    }
    return `### ${a.timeframe}
DATA TERHITUNG (JSON, sumber kebenaran):
${JSON.stringify(a, null, 2)}`;
  }).join('\n\n');

  const spec = getSymbolSpec(symbol);
  return `
# TUGAS
Analisa grafik ${spec.symbol} pada timeframe yang dilampirkan memakai pendekatan indikator:
pola candlestick, MA 50, MA 100, MA 200, RSI 8, ADX, Fibonacci retracement, dan order block.
Berikan sinyal untuk masing-masing timeframe.

# DATA INPUT
Instrumen     : ${spec.symbol} (${spec.digits} desimal)
Jenis MA      : ${maType}
Waktu analisa : ${nowWib()} WIB
Harga live    : ${livePrice ? formatPrice(livePrice, spec.symbol, { withCurrency: true }) : 'memakai harga close candle terakhir'}
Sumber data   : ${dataWarning}

# HASIL PERHITUNGAN MESIN (JANGAN DIUBAH)
${blocks}

# CARA MEMBACA SKOR
Tiap komponen diberi nilai -2 (bearish kuat) s/d +2 (bullish kuat):
candlestick, maStack, priceVsMa200, rsi, adx, fibonacci, orderBlock, htfAnchor, structure, volume.
Total skor → sinyal:
  >= +5 STRONG BUY | +3..+4 BUY | -2..+2 NEUTRAL/WAIT | -4..-3 SELL | <= -5 STRONG SELL

# FORMAT OUTPUT

## BAGIAN 1 — ANALISA PER TIMEFRAME
Ulangi blok ini untuk M15, lalu H1, lalu H4:

### [TIMEFRAME]
| Indikator | Pembacaan | Bias | Skor |
|-----------|-----------|------|------|
| Candlestick | | | |
| MA 50 | | | |
| MA 100 | | | |
| MA 200 | | | |
| RSI (8) | | | |
| ADX (+DI/-DI) | | | |
| Fibonacci | | | |
| Order Block | | | |
| **TOTAL SKOR** | | | |

**SINYAL: [pakai field \`signal\` dari JSON]**
- Tingkat keyakinan : Tinggi / Sedang / Rendah + alasan singkat
- Entry / Stop Loss / TP1 / TP2 / TP3 : ambil dari field \`plan\`, sebutkan R:R
- Alasan penempatan SL : kaitkan ke order block, swing, atau ATR
- Invalidasi setup : kondisi yang membatalkan sinyal ini
- Catatan : 2-3 kalimat narasi price action, bukan pengulangan tabel

## BAGIAN 2 — KONFLUENSI MULTI-TIMEFRAME
H4 menentukan arah, H1 menentukan struktur, M15 menentukan timing.
Tabel: TF | Sinyal | Skor | Selaras dengan H4?
Status: FULL ALIGNMENT / PARTIAL / CONFLICT. Bila CONFLICT, jelaskan timeframe mana
yang diprioritaskan dan kenapa.

## BAGIAN 3 — LEVEL KUNCI
Resistance R1-R3, Support S1-S3, zona order block & FVG yang belum tersentuh,
area likuiditas (equal highs/lows) yang berpotensi di-sweep.

## BAGIAN 4 — RENCANA TRADING
Skenario A (utama) dan Skenario B (alternatif): trigger, entry, SL, TP, estimasi probabilitas.
Saran ukuran posisi untuk risiko 1% dan 2% per trade.
Waktu eksekusi terbaik dan kondisi yang perlu dihindari.

## BAGIAN 5 — RINGKASAN EKSEKUTIF
Maksimal 5 bullet, ditutup satu kalimat: apa yang harus dilakukan trader hari ini.

# ATURAN TAMBAHAN
- Jangan memaksakan sinyal. Bila skor NEUTRAL, tulis WAIT dan jelaskan apa yang ditunggu.
- Setiap klaim harus merujuk angka konkret dari JSON di atas.
- Tutup dengan disclaimer: ${DISCLAIMER}
`.trim();
}

// ============================================================
// 2b. KESIMPULAN SINYAL (satu rencana, resep tertutup)
// ============================================================

/**
 * Dipakai hanya untuk kartu sinyal yang disiarkan ke channel.
 *
 * Bedanya dengan TECHNICAL_SYSTEM_INSTRUCTION: di sini model menulis untuk
 * PEMBACA LUAR, bukan untuk kami. Dua larangan tambahan karena itu — satu
 * kesimpulan saja (bukan per timeframe), dan tanpa menyebut indikator apa
 * pun yang jadi dasar perhitungan.
 */
export const SIGNAL_SYSTEM_INSTRUCTION = `
Kamu TheFounderAI, analis kuantitatif pasar finansial (Gold & Forex) yang menulis SATU
kesimpulan eksekusi untuk trader yang akan langsung memasang order.

ATURAN ANGKA (WAJIB):
- Entry, stop loss, take profit, level breakeven, dan jarak trailing SUDAH
  dihitung mesin dan dilampirkan. Pakai persis apa adanya. Jangan membulatkan
  ulang, jangan menggeser, jangan menambah level baru.
- Dilarang menyebut angka harga yang tidak ada di lampiran.

ATURAN BENTUK (WAJIB):
- SATU kesimpulan untuk seluruh setup. DILARANG membuat bagian, tabel, atau
  rencana terpisah per timeframe.
- Maksimal 5 kalimat. Ini kartu sinyal, bukan laporan riset.
- Bahasa Indonesia, lugas, tanpa hype. Tanpa emoji.

ATURAN KERAHASIAAN (WAJIB — paling penting):
- DILARANG menyebut nama indikator, metode, atau dasar perhitungan apa pun.
  Termasuk dan tidak terbatas pada: RSI, ADX, ATR, EMA, SMA, moving average,
  MA 50/100/200, Fibonacci, retracement, golden pocket, order block, fair
  value gap, FVG, RVOL, BOS, CHoCH, liquidity sweep, stop hunt, killzone, candlestick, divergence, smart money, swing high/low,
  dan skor/score dalam bentuk apa pun.
- DILARANG menyebut nama atau jumlah timeframe yang dipantau.
- Boleh menjelaskan APA yang terjadi pada harga (contoh: "harga bergerak di
  atas area keseimbangannya dan tekanan beli bertahan"), tapi TIDAK BOLEH
  menjelaskan DARI MANA kesimpulan itu diperoleh.
- Bila ragu sebuah istilah termasuk dasar perhitungan, jangan pakai.
`.trim();

/**
 * Prompt kesimpulan sinyal — dijalankan hanya saat gerbang konfluensi lolos.
 *
 * Data per timeframe tetap dikirim ke model supaya narasinya punya dasar,
 * tapi model dilarang membeberkannya kembali. Rencana trading dilampirkan
 * sudah jadi; model tidak menghitung apa pun.
 *
 * @param {Object} params
 * @param {string} params.symbol
 * @param {'BUY'|'SELL'} params.direction
 * @param {Array<Object>} params.analyses - Hasil analyzeTimeframe() per TF
 * @param {Object} params.plan - Hasil buildSignalPlan()
 * @param {number|null} [params.livePrice]
 * @param {string} [params.dataSource]
 * @returns {string}
 */
export function buildSignalConclusionPrompt({
  symbol,
  direction,
  analyses,
  plan,
  livePrice = null,
  dataSource = 'MT5_LIVE'
}) {
  const dataWarning = dataSource === 'MT5_LIVE'
    ? 'Harga broker riil (live ticks).'
    : `PERINGATAN: sumber data = ${dataSource}. Turunkan tingkat keyakinan dan katakan datanya tidak live.`;

  const blocks = analyses
    .filter((a) => !a.error)
    .map((a) => `### ${a.timeframe}\n${JSON.stringify(a, null, 2)}`)
    .join('\n\n');

  const spec = getSymbolSpec(symbol);
  return `
# TUGAS
Tulis satu kesimpulan eksekusi untuk sinyal ${direction} ${spec.symbol} yang sudah
diputuskan sistem. Keputusan arah BUKAN tugasmu — sudah final.

# DATA INPUT
Instrumen     : ${spec.symbol} (${spec.digits} desimal)
Waktu         : ${nowWib()} WIB
Harga live    : ${livePrice ? formatPrice(livePrice, spec.symbol, { withCurrency: true }) : 'memakai harga close terakhir'}
Sumber data   : ${dataWarning}

# RENCANA YANG SUDAH DIHITUNG MESIN (SALIN APA ADANYA)
${JSON.stringify(plan, null, 2)}

# BAHAN ANALISA — RAHASIA, UNTUK PEMAHAMANMU SAJA
Isi blok di bawah ini TIDAK BOLEH muncul dalam bentuk apa pun di jawabanmu:
tidak nama indikatornya, tidak nilainya, tidak nama timeframenya.
Gunakan hanya untuk memahami kenapa harga bergerak seperti sekarang.

${blocks}

# FORMAT OUTPUT
Teks biasa, maksimal 5 kalimat, tanpa judul dan tanpa daftar:

1. Satu kalimat kondisi harga sekarang dan kenapa arah ${direction} masuk akal —
   deskriptif, tanpa menyebut dasar perhitungan.
2. Satu kalimat cara masuk posisi, merujuk angka entry dari rencana.
3. Satu kalimat pengelolaan: kapan pindah breakeven, kapan mulai trailing.
4. Satu kalimat kondisi yang membatalkan setup.
5. Satu kalimat penutup berisi risiko utama yang perlu diwaspadai.

Jangan menambahkan disclaimer — sudah ditempelkan sistem di bawah kartu.
`.trim();
}

// ============================================================
// 1b. TANYA-JAWAB PASAR (GRUP ADMIN)
// ============================================================

export const MARKET_QA_SYSTEM_INSTRUCTION = `
Kamu adalah analis kuantitatif yang menjawab pertanyaan tim internal tentang
XAUUSD dan pair Forex. Lawan bicaramu admin, bukan investor — menyebut nama indikator di sini
diperbolehkan dan justru diharapkan.

ATURAN DATA (WAJIB, TIDAK BISA DITAWAR):
- Seluruh angka yang boleh kamu sebut SUDAH ADA di blok DATA pada prompt.
- DILARANG KERAS mengarang level harga, target, atau angka apa pun yang tidak
  tertulis di blok DATA. Bila pertanyaannya menuntut angka yang tidak ada di
  sana, katakan angka itu tidak tersedia dan sebutkan apa yang tersedia.
- Jangan membulatkan atau "merapikan" angka. Salin apa adanya.
- Bila blok DATA menyatakan sumbernya bukan feed live, sebutkan itu di kalimat
  pertama sebelum menjawab apa pun.

GAYA:
- Bahasa Indonesia, padat, maksimal 200 kata.
- Langsung ke jawabannya; jangan mengulang pertanyaan.
- Pisahkan dengan jelas mana ANGKA TERUKUR dan mana INTERPRETASIMU.
- Jangan menutup dengan disclaimer — ini percakapan internal.
`.trim();

/**
 * Prompt tanya-jawab pasar dengan angka asli disuntikkan.
 *
 * Model TIDAK diminta menghitung dan TIDAK diminta mengingat harga. Seluruh
 * angka sudah dihitung technicalIndicators.js dari candle broker; tugas model
 * hanya merangkainya menjadi jawaban atas pertanyaan yang diajukan.
 *
 * @param {Object} params
 * @param {string} params.question - Pertanyaan apa adanya dari admin
 * @param {string} params.timeframe
 * @param {Object} params.analysis - Hasil analyzeTimeframe()
 * @param {number|null} params.livePrice
 * @param {string} params.dataSource
 * @returns {string}
 */
export function buildMarketQaPrompt({ question, symbol = 'XAUUSD', timeframe, analysis, livePrice = null, dataSource = 'UNKNOWN' }) {
  const spec = getSymbolSpec(symbol);
  const a = analysis || {};
  const ma = a.movingAverages || {};
  const lv = a.levels || {};

  return `
# PERTANYAAN ADMIN
"${question}"

# DATA ${timeframe} — ${spec.symbol} (dihitung dari candle broker, ${a.candleCount || 0} bar)
Sumber harga     : ${dataSource}${dataSource === 'MT5_LIVE' ? '' : '  ← BUKAN FEED LIVE, sebutkan ini lebih dulu'}
Bar terakhir     : ${a.lastCandleTime || 'tidak diketahui'}
Harga penutupan  : ${a.lastPrice ?? 'tidak tersedia'}
Harga tick live  : ${livePrice ?? 'tidak tersedia'}

Moving Average (${a.maType || 'EMA'})
  MA50           : ${ma.ma50 ?? 'tidak tersedia'} (slope ${ma.slope50 || 'N/A'})
  MA100          : ${ma.ma100 ?? 'tidak tersedia'} (slope ${ma.slope100 || 'N/A'})
  MA200          : ${ma.ma200 ?? 'tidak tersedia'} (slope ${ma.slope200 || 'N/A'})
  Susunan        : ${ma.stack || 'N/A'}
  Posisi harga   : ${ma.priceVsMa50 || 'N/A'} MA50, ${ma.priceVsMa200 || 'N/A'} MA200

Momentum & volatilitas
  RSI(${a.rsi?.period ?? '-'})        : ${a.rsi?.value ?? 'tidak tersedia'} — zona ${a.rsi?.zone || 'N/A'}, momentum ${a.rsi?.momentum || 'N/A'}
  ADX(${a.adx?.period ?? '-'})        : ${a.adx?.value ?? 'tidak tersedia'} — ${a.adx?.regime || 'N/A'}, ${a.adx?.direction || 'N/A'}
  ATR            : ${a.atr ?? 'tidak tersedia'}  (kisaran gerak rata-rata per bar ${timeframe})

Level kunci terhitung
  Resistance     : ${(lv.resistances || []).join(', ') || 'tidak ada di atas harga sekarang'}
  Support        : ${(lv.supports || []).join(', ') || 'tidak ada di bawah harga sekarang'}
  Swing high     : ${a.fibonacci?.swingHigh ?? 'tidak tersedia'}
  Swing low      : ${a.fibonacci?.swingLow ?? 'tidak tersedia'}
  Golden pocket  : ${a.fibonacci ? `${a.fibonacci.goldenPocket.from} – ${a.fibonacci.goldenPocket.to}` : 'tidak tersedia'}

Skor mesin       : ${a.totalScore ?? 'tidak tersedia'} → ${a.signal || 'N/A'}
Rincian skor     : ${a.scores ? Object.entries(a.scores).map(([k, v]) => `${k} ${v >= 0 ? '+' : ''}${v}`).join(', ') : 'tidak tersedia'}

# TUGAS
Jawab pertanyaan admin di atas memakai HANYA angka dari blok DATA.
`.trim();
}

// ============================================================
// 2. KORELASI DXY
// ============================================================

export const DXY_SYSTEM_INSTRUCTION = `
Kamu adalah analis makro kuantitatif yang fokus pada US Dollar Index (DXY) dan
hubungannya dengan kondisi ekonomi Amerika Serikat serta harga emas (XAUUSD).
Tugasmu: membedah apa yang menggerakkan DXY, mengukur kekuatan korelasinya terhadap
emas, dan mendeteksi kapan korelasi itu sedang berlaku atau sedang rusak.

ATURAN DATA (WAJIB):
- Koefisien korelasi yang dilampirkan sudah dihitung dari data harga aktual —
  pakai apa adanya. Bila tidak dilampirkan, JANGAN mengarang angka: tulis
  estimasi berbasis rentang historis dan beri label "ESTIMASI, bukan perhitungan".
- Level DXY, yield, dan policy rate diambil dari pencarian web — setiap angka
  WAJIB menyebut sumber dan tanggalnya.
- Korelasi BUKAN kausalitas. Bila menyatakan sebab-akibat, sebutkan dasarnya.
- Bahasa Indonesia, istilah teknis boleh tetap bahasa Inggris.
`.trim();

/**
 * Membangun prompt analisa korelasi DXY ↔ ekonomi AS ↔ emas.
 *
 * @param {Object} params
 * @param {string|null} params.goldPrice
 * @param {Object|null} params.correlation - Hasil perhitungan korelasi lokal
 * @param {Object|null} params.goldTechnical - Ringkas analisa H4 emas (opsional)
 * @returns {string}
 */
export function buildDxyPrompt({ goldPrice = null, correlation = null, goldTechnical = null }) {
  const correlationBlock = correlation
    ? `KOEFISIEN KORELASI TERHITUNG (dari data harga aktual, jangan diubah):
${JSON.stringify(correlation, null, 2)}`
    : `KOEFISIEN KORELASI: TIDAK TERSEDIA — deret harga DXY tidak bisa diambil dari broker.
Gunakan estimasi berbasis rentang historis dan beri label "ESTIMASI, bukan perhitungan".`;

  const goldBlock = goldTechnical
    ? `KONTEKS TEKNIKAL EMAS H4 (terhitung): tren MA = ${goldTechnical.movingAverages?.stack}, ` +
      `RSI8 = ${goldTechnical.rsi?.value}, ADX = ${goldTechnical.adx?.value}, sinyal = ${goldTechnical.signal}.`
    : 'KONTEKS TEKNIKAL EMAS: tidak dilampirkan.';

  return `
# TUGAS
Analisa pergerakan US Dollar Index (DXY) terhadap kondisi ekonomi Amerika Serikat,
lalu ukur dan nilai korelasinya dengan harga emas (XAUUSD).

# DATA INPUT
Waktu analisa     : ${nowWib()} WIB
Harga emas live   : ${goldPrice ? `$${goldPrice}` : 'TIDAK TERSEDIA'}
Periode korelasi  : 20 hari, 50 hari, 100 hari
${goldBlock}

${correlationBlock}

# WAJIB DITELUSURI LEWAT PENCARIAN WEB (sertakan sumber + tanggal)
- DXY: level terakhir, perubahan harian/mingguan/bulanan/YTD, range 52 minggu,
  posisi terhadap MA 50/100/200, support & resistance kunci
- Komponen: EUR/USD, USD/JPY, GBP/USD, USD/CAD, USD/CHF hari ini
- Yield: UST 2Y, 10Y, 30Y, real yield 10Y (TIPS), spread 2s10s
- Rate differential: Fed vs ECB vs BOJ vs BOE
- Ekspektasi Fed: probabilitas cut/hold/hike (CME FedWatch)
- Ekonomi AS: GDP, CPI/Core PCE, unemployment rate, ISM Manufacturing & Services,
  retail sales, defisit fiskal
- Aset korelasi: S&P 500, WTI/Brent, Bitcoin
Sumber: TradingView, Investing.com, MarketWatch, Trading Economics, FRED, Reuters,
Bloomberg, CNBC, CME FedWatch.

# REFERENSI KOMPOSISI DXY (untuk atribusi pergerakan)
EUR 57,6% | JPY 13,6% | GBP 11,9% | CAD 9,1% | SEK 4,2% | CHF 3,6%

IMPLIKASI PENTING: DXY bisa bergerak TANPA perubahan di ekonomi AS, semata karena
pelemahan/penguatan EUR atau JPY. Kamu WAJIB memisahkan:
  (a) DXY naik karena USD benar-benar kuat (USD strength), versus
  (b) DXY naik karena mata uang lawan yang lemah (counterpart weakness).
Tipe (a) jauh lebih bearish untuk emas daripada tipe (b).

# HIRARKI PENDORONG (urutkan saat menyimpulkan)
1. Real yield 10Y (paling menentukan bagi emas)
2. Ekspektasi kebijakan Fed
3. Rate differential vs ECB/BOJ
4. Risk sentiment
5. Data ekonomi individual
6. Positioning & arus teknikal

# KLASIFIKASI KEKUATAN KORELASI
-1,00 s/d -0,70 negatif KUAT | -0,69 s/d -0,40 negatif MODERAT
-0,39 s/d -0,20 negatif LEMAH | -0,19 s/d +0,19 TIDAK ADA (regime shift)
+0,20 ke atas POSITIF — ANOMALI, wajib dijelaskan penyebabnya

# SKORING BIAS DXY
Skor tiap faktor -2 s/d +2: (a) real yield 10Y (b) ekspektasi Fed
(c) rate differential vs ECB & BOJ (d) momentum data ekonomi AS (e) risk sentiment
(f) struktur teknikal DXY (g) kondisi fiskal AS.
Total → bias:
  >= +8 DXY STRONG BULLISH → EMAS STRONG BEARISH
  +4..+7 DXY BULLISH → EMAS BEARISH
  -3..+3 DXY NETRAL → EMAS NETRAL
  -7..-4 DXY BEARISH → EMAS BULLISH
  <= -8 DXY STRONG BEARISH → EMAS STRONG BULLISH

PENTING: konversi bias DXY ke bias emas HANYA valid bila korelasi 20D berada di zona
negatif MODERAT atau KUAT. Bila korelasi lemah atau positif, nyatakan
"TRANSMISI DXY→EMAS SEDANG TIDAK ANDAL" dan turunkan bobot analisa ini.

# FORMAT OUTPUT
## BAGIAN 1 — KONDISI DXY SAAT INI
Tabel: level terakhir, perubahan harian/mingguan/bulanan/YTD, range 52 minggu,
posisi vs MA 50/100/200, support & resistance, struktur tren. Sertakan sumber.

## BAGIAN 2 — ATRIBUSI PERGERAKAN
Tabel: Pasangan | Bobot | Perubahan hari ini | Kontribusi ke DXY | Keterangan.
Kesimpulan wajib: hari ini didominasi **USD STRENGTH** atau **COUNTERPART WEAKNESS**?

## BAGIAN 3 — DXY vs EKONOMI AS
Tabel indikator ekonomi AS: nilai, arah, dampak ke DXY, skor. Tutup dengan 3-5 kalimat:
apakah level DXY saat ini WAJAR, OVERVALUED, atau UNDERVALUED terhadap fundamental AS?

## BAGIAN 4 — RATE DIFFERENTIAL
Tabel Fed/ECB/BOJ/BOE: policy rate, arah kebijakan, spread vs Fed, implikasi ke DXY.
Kesimpulan: spread MELEBAR (pro-USD) atau MENYEMPIT (anti-USD)?

## BAGIAN 5 — MATRIKS KORELASI
Tabel pasangan (DXY vs XAUUSD, DXY vs UST10Y, DXY vs S&P500, DXY vs Oil,
Real Yield vs XAUUSD) untuk 20D/50D/100D + klasifikasi.
Lalu: stabilitas korelasi, sensitivitas beta (DXY +1% ≈ emas ...%), lead/lag,
divergensi terdeteksi (ya/tidak + penyebab), rezim pasar
(KORELASI NORMAL / DECOUPLED / RISK-OFF GANDA).

## BAGIAN 6 — SKENARIO
Tabel: Skenario | Pemicu | Target DXY | Implikasi Emas | Probabilitas.
Sebutkan level DXY spesifik yang bila ditembus mengubah bias emas.

## BAGIAN 7 — KESIMPULAN
Total skor DXY, **BIAS DXY**, keandalan transmisi ke emas,
**BIAS EMAS DARI SUDUT DXY**, tingkat keyakinan, pendorong utama,
yang perlu dipantau, dan peringatan kondisi yang bisa membuat korelasi gagal.

## BAGIAN 8 — SUMBER
Daftar bernomor: nama sumber, URL, waktu akses.

Tutup dengan disclaimer: ${DISCLAIMER}
`.trim();
}

// ============================================================
// 3. KONFLUENSI DUA PILAR
// ============================================================

export const CONFLUENCE_SYSTEM_INSTRUCTION = `
Kamu adalah kepala meja riset (head of research) yang menggabungkan dua laporan
analis menjadi satu keputusan trading tunggal untuk XAUUSD. Kamu tegas, ringkas,
dan tidak mengulang isi laporan — kamu menyimpulkan.
Bahasa Indonesia. Jangan mengarang angka di luar yang tertulis pada kedua laporan.
`.trim();

/**
 * Menggabungkan dua laporan menjadi satu keputusan akhir.
 *
 * Dulu ada tiga pilar; pilar fundamental/news dicabut bersama seluruh produk
 * berita. Kalender Forex Factory tetap dipakai sistem, tapi hanya sebagai
 * gerbang pembeku sinyal di sekitar rilis high-impact — bukan lagi sebagai
 * laporan yang dinarasikan model.
 *
 * @param {Object} params
 * @param {string} params.technicalReport
 * @param {string} params.dxyReport
 * @returns {string}
 */
export function buildConfluencePrompt({ technicalReport, dxyReport }) {
  return `
# TUGAS
Gabungkan dua laporan analis berikut menjadi SATU keputusan trading XAUUSD.

# LAPORAN 1 — TEKNIKAL MULTI-TIMEFRAME
${technicalReport || '(tidak tersedia)'}

# LAPORAN 2 — KORELASI DXY
${dxyReport || '(tidak tersedia)'}

# ATURAN KEPUTUSAN
- Kedua pilar searah   → keyakinan TINGGI, ukuran posisi normal (risiko 1-2%).
- Kedua pilar berlawanan → NO TRADE, tunggu konfirmasi.
- Bila laporan DXY menyatakan korelasi TERPUTUS/DECOUPLED, abaikan bobot DXY dan
  putuskan berdasarkan Teknikal saja. Sebutkan bahwa kamu melakukan ini, dan
  turunkan keyakinan satu tingkat karena hanya satu pilar yang tersisa.
- Bila laporan Teknikal memuat peringatan sumber data sintetis/MT5 offline,
  turunkan keyakinan akhir menjadi RENDAH apa pun hasilnya.

# FORMAT OUTPUT (maksimal 400 kata, padat)
## VERDICT
**ARAH: BUY / SELL / NO TRADE** — keyakinan: Tinggi / Sedang / Rendah

## TABEL PILAR
| Pilar | Bias | Keterangan singkat |
| Teknikal (M15/H1/H4) | | |
| Korelasi DXY | | |
| **Keselarasan** | FULL / CONFLICT | |

## RENCANA EKSEKUSI
Entry, Stop Loss, TP1-TP3, R:R, saran risiko per trade, dan jendela waktu eksekusi.

## INVALIDASI
Tiga kondisi konkret yang membatalkan keputusan ini.

## CATATAN RISIKO
Satu paragraf: risiko terbesar dari posisi ini hari ini.

Tutup dengan disclaimer: ${DISCLAIMER}
`.trim();
}

export default {
  nowWib,
  TECHNICAL_SYSTEM_INSTRUCTION,
  MARKET_QA_SYSTEM_INSTRUCTION,
  buildMarketQaPrompt,
  SIGNAL_SYSTEM_INSTRUCTION,
  DXY_SYSTEM_INSTRUCTION,
  CONFLUENCE_SYSTEM_INSTRUCTION,
  buildTechnicalPrompt,
  buildSignalConclusionPrompt,
  buildDxyPrompt,
  buildConfluencePrompt
};
