# Alur Data Analisa XAUUSD — Dokumentasi Transparansi

**The Founder Algorithmic Systems**
Versi dokumen: 5 Oktober 2026 · Revisi produksi `terunaconnectbot-00021-vs5`

---

## Ringkasan Eksekutif

Sistem ini menghasilkan laporan analisa emas (XAUUSD) secara otomatis setiap jam ke grup Telegram, memadukan tiga sudut pandang: data ekonomi, struktur teknikal, dan korelasi Dollar Index.

Satu prinsip memayungi seluruh arsitekturnya:

> **Angka dihitung oleh kode. Narasi ditulis oleh AI.**
> Model bahasa tidak pernah diminta menebak, membaca, atau mengarang harga.

Dokumen ini membuktikan klaim tersebut secara runtut — dari tick broker hingga pesan yang Anda baca di Telegram.

---

## 1. 🗺️ Arsitektur Tingkat Tinggi & Alur Ujung-ke-Ujung

### 1.1 Diagram Alur

```mermaid
flowchart TB
    subgraph SRC["① SUMBER DATA MENTAH"]
        MT5[("MetaTrader 5 — XAUUSD.GK<br/>+ 5 pair forex broker")]
        EXT[("Forex Factory<br/>Google Search grounding")]
    end

    subgraph BRIDGE["② JEMBATAN VM"]
        PY["FastAPI Bridge :8000<br/>mt5_fastapi_bridge.py"]
    end

    subgraph MATH["③ MESIN MATEMATIKA DETERMINISTIK"]
        IND["technicalIndicators.js<br/>900 baris · tanpa I/O · tanpa AI"]
        CALC["MA 50/100/200 · RSI 8 · ADX 14<br/>ATR · Fibonacci · Order Block · FVG"]
        SCORE["SKORING 7 KOMPONEN −2…+2<br/>Total → STRONG BUY … STRONG SELL"]
        CORR["Korelasi Pearson DXY ↔ emas<br/>20D · 50D · 100D + beta"]
    end

    subgraph AI["④ LAPISAN PENALARAN AI"]
        INJ["Injeksi JSON angka final<br/>goldAnalysisPrompts.js"]
        GEM["Gemini 3.1 Pro · Vertex AI<br/>menarasikan, tidak menghitung"]
    end

    subgraph OUT["⑤ PENGIRIMAN"]
        SCHED["Penjadwal Sen–Jum 07:00–23:00<br/>17 laporan/hari"]
        TG["Telegram: kartu angka + narasi"]
        API["REST API /api/gold/*"]
    end

    MT5 --> PY
    PY -->|"400 bar · M15/H1/H4"| IND
    PY -->|"D1 150 bar"| CORR
    IND --> CALC
    CALC --> SCORE
    SCORE -->|"JSON angka final"| INJ
    CORR -->|"koefisien terhitung"| INJ
    EXT -.->|"konteks makro"| INJ
    INJ --> GEM
    SCORE --> SCHED
    GEM --> SCHED
    SCHED --> TG
    SCORE --> API
    GEM --> API

    classDef src fill:#1b2a41,stroke:#4a90d9,color:#e8f0fa
    classDef math fill:#14301f,stroke:#2ecc71,color:#e6f7ec
    classDef ai fill:#2e2140,stroke:#9b59b6,color:#f2e9fa
    classDef out fill:#3a2a15,stroke:#e8a33d,color:#fbf0dd
    class MT5,EXT,PY src
    class IND,CALC,SCORE,CORR math
    class INJ,GEM ai
    class SCHED,TG,API out
```

### 1.2 Pemisahan Tugas (Separation of Concerns)

Arsitektur ini sengaja memecah tanggung jawab menjadi dua wilayah yang tidak boleh saling mencampuri:

| Wilayah | Tanggung Jawab | Sifat | Bisa Salah? |
| :--- | :--- | :--- | :--- |
| **Mesin Matematika** (Lapisan ③) | Menghasilkan *setiap* angka: harga, indikator, level, skor, sinyal | Deterministik — input sama selalu menghasilkan output sama | Hanya bila rumusnya salah, dan itu teruji 122 assertion |
| **Lapisan AI** (Lapisan ④) | Menjelaskan *mengapa* angka-angka itu bermakna, menyusun narasi dan skenario | Probabilistik — bisa bervariasi antar panggilan | Bisa, tetapi tidak pada angkanya |

**Mengapa pemisahan ini penting.** Model bahasa pada dasarnya memprediksi teks yang paling masuk akal, bukan menghitung. Bila diminta membaca grafik atau mengingat harga, ia akan menghasilkan angka yang *terlihat* wajar — dan itu justru berbahaya karena sulit dibedakan dari angka benar. Dengan memindahkan seluruh perhitungan ke kode, kategori kesalahan itu dihilangkan secara struktural, bukan sekadar dilarang lewat instruksi.

---

## 2. 🔍 Rincian Alur Data Langkah demi Langkah

### Fase 1 — Penarikan Data Mentah (Data Ingestion)

#### 1a. Harga dari Broker

| Parameter | Nilai | Alasan |
| :--- | :--- | :--- |
| Sumber | Terminal MT5 fisik di VM Windows GCP | Tick broker asli, bukan agregator pihak ketiga |
| Simbol | `XAUUSD.GK` (dari env `GOLD_SYMBOL`) | Trive memakai sufiks `.GK`; nama salah membuat data kosong diam-diam |
| Timeframe | M15, H1, H4 | M15 untuk timing, H1 untuk struktur, H4 untuk arah |
| **Jumlah bar** | **400 per timeframe** | MA 200 butuh minimal 200 bar untuk matang. 400 memberi 200 bar tambahan agar slope, swing, dan divergensi punya ruang riwayat yang memadai |
| Endpoint | `GET /api/mt5/candles` | Ditambahkan khusus untuk analisa ini |

Permintaan mengalir: `goldAnalysisService` → `mt5BridgeService.getCandles()` → VPC → `mt5_fastapi_bridge.py` → `copy_rates_from_pos()`.

> **Penanda kejujuran data.** Setiap respons membawa field `source`. Nilai `MT5_LIVE` berarti harga broker asli; `SYNTHETIC_FALLBACK` berarti MT5 sedang mati dan angkanya simulasi. Bila sintetis, laporan menampilkan peringatan 🚨 **DATA TIDAK LIVE** di bagian paling atas dan seluruh tingkat keyakinan otomatis diturunkan ke RENDAH.

#### 1b. Kalender Ekonomi

Ditarik dari feed JSON resmi Forex Factory (`ff_calendar_thisweek.json`), disaring ke hari berjalan zona Asia/Jakarta, dengan cache 30 menit. Setiap event membawa `previous`, `forecast`, dan `actual` — field terakhir hanya terisi setelah rilis, dan itulah yang memungkinkan analisa *surprise*.

#### 1c. Dollar Index

Broker Trive tidak menyediakan simbol DXY. Alih-alih menyerah atau mengambil dari situs pihak ketiga yang rapuh, sistem **menyusun indeksnya sendiri** dari pair forex broker yang sama menggunakan rumus bobot resmi ICE.

Keunggulannya bersifat metodologis: jam sesi, hari libur, dan stempel waktunya identik dengan emas, sehingga korelasi tidak terdistorsi ketidaksejajaran kalender.

---

### Fase 2 — Mesin Perhitungan Deterministik

Seluruh fase ini berada di `src/utils/technicalIndicators.js` — **900 baris fungsi murni tanpa satu pun panggilan jaringan, database, atau AI**. Modul ini bisa diuji sepenuhnya secara offline, dan memang diuji.

#### 2a. Moving Average 50 / 100 / 200

```
EMA:  k = 2 / (periode + 1)
      seed = SMA dari `periode` nilai pertama
      EMA[i] = harga[i] × k + EMA[i-1] × (1 − k)

SMA:  rata-rata bergerak sederhana `periode` nilai terakhir
```

Jenis MA dapat dipilih lewat `GOLD_MA_TYPE` (default EMA). Yang diturunkan dari sini:
- **Susunan**: `BULLISH_STACK` (50>100>200), `BEARISH_STACK` (50<100<200), atau `TANGLED`
- **Slope**: membandingkan nilai sekarang dengan 5 bar lalu; ambang ±0,05%
- **Persilangan**: golden/death cross dalam 10 bar terakhir

#### 2b. RSI Periode 8 — Smoothing Wilder

```
Inisialisasi: avgGain, avgLoss = rata-rata gain/loss 8 periode pertama
Berikutnya:   avgGain = (avgGain × 7 + gain) / 8
              avgLoss = (avgLoss × 7 + loss) / 8
              RSI     = 100 − 100 / (1 + avgGain/avgLoss)
```

Memakai smoothing Wilder, bukan rata-rata sederhana — sesuai definisi asli RSI (Welles Wilder, *New Concepts in Technical Trading Systems*, 1978). Implementasi ini **diuji terhadap deret referensi resmi Wilder** dan menghasilkan 70,46 persis seperti pada buku aslinya.

Turunan: zona (OB ≥70 / OS ≤30), momentum (bandingkan 3 bar lalu), dan **divergensi reguler** terhadap dua swing terakhir.

#### 2c. ADX & Directional Movement

```
TR      = max(high−low, |high−close₋₁|, |low−close₋₁|)
+DM     = (high−high₋₁) bila > (low₋₁−low) dan > 0, selain itu 0
−DM     = (low₋₁−low)  bila > (high−high₋₁) dan > 0, selain itu 0

Smoothing Wilder: total = total − total/14 + nilai_baru
+DI = 100 × (+DM_smooth / TR_smooth)
−DI = 100 × (−DM_smooth / TR_smooth)
DX  = 100 × |+DI − −DI| / (+DI + −DI)
ADX = rata-rata Wilder dari DX selama 14 periode
```

Klasifikasi rezim: `<20` tidak ada tren · `20–25` tren mulai terbentuk · `25–40` tren kuat · `>40` tren sangat kuat.

#### 2d. ATR & Penentuan Batas Risiko

ATR 14 periode (Wilder) menjadi dasar penempatan Stop Loss dan Take Profit:

```
SL struktural = order block / swing terdekat
SL berbasis ATR = entry ∓ (ATR × 1,5)
SL final        = yang paling konservatif di antara keduanya

Risiko (R) = |entry − SL|
TP1 = entry ± 1R   (R:R 1:1)
TP2 = entry ± 2R   (R:R 1:2)
TP3 = entry ± 3R   (R:R 1:3)
```

Mengambil yang paling konservatif adalah keputusan sadar: stop yang terlalu rapat akan tersapu oleh derau pasar normal, sementara stop di luar struktur kehilangan makna teknikalnya.

#### 2e. Struktur Pasar & Smart Money

**Swing High/Low** — metode fractal simetris. Sebuah bar disebut swing high bila `high`-nya tertinggi di antara *n* bar kiri dan *n* bar kanan (n = 4 untuk M15, 5 untuk timeframe lain; M15 lebih rapat karena derainya lebih tinggi).

**Fibonacci Retracement** — ditarik dari leg swing terakhir, arah ditentukan oleh mana yang terbentuk belakangan. Level: 0 · 0,236 · 0,382 · 0,5 · 0,618 · 0,705 · 0,786 · 1, plus extension 1,272 dan 1,618. *Golden pocket* didefinisikan sebagai 0,618–0,705.

> **Jalur cadangan.** Pada tren searah yang kuat, titik ekstrem sering berada persis di tepi jendela data sehingga tidak membentuk fractal. Dalam kondisi itu sistem memakai high/low tertinggi dari candle — persis seperti analis manusia yang menarik fib dari puncak yang terlihat di layar.

**Order Block** — candle berlawanan arah terakhir sebelum terjadi *displacement*, yaitu candle impulsif dengan range melebihi **1,2 × ATR** yang menembus badan candle tersebut. Setiap zona dinilai: rentang harga, jarak ke harga sekarang, dan status sudah/belum ter-*mitigasi*.

**Fair Value Gap** — imbalance tiga candle: bullish bila `high[i−1] < low[i+1]`, bearish bila sebaliknya.

**Pola Candlestick** — sembilan pola terdeteksi pada 5 bar terakhir: Engulfing, Hammer/Pin Bar, Shooting Star, Doji, Marubozu, Inside Bar, Morning Star, Evening Star, Tweezer. Masing-masing membawa bias dan bobot kekuatan 1–3.

#### 2f. Matriks Skoring → Sinyal

Tujuh komponen dinilai independen pada skala **−2 hingga +2**:

| # | Komponen | Dasar Penilaian |
| :-- | :--- | :--- |
| a | `candlestick` | Pola berbias dalam 2 bar terakhir × bobot kekuatannya |
| b | `maStack` | Susunan MA, diperkuat bila slope MA50 searah |
| c | `priceVsMa200` | Jarak harga ke MA200, ambang ±0,5% |
| d | `rsi` | Zona + momentum; divergensi memaksa skor searah divergensi |
| e | `adx` | Arah +DI/−DI, **hanya dihitung bila ADX ≥ 20** |
| f | `fibonacci` | Posisi retracement; golden pocket bernilai penuh |
| g | `orderBlock` | Zona belum ter-mitigasi dan berjarak < 1,5% dari harga |

Catatan desain pada komponen (e): ADX di bawah 20 menghasilkan skor **0**, bukan skor kecil. Dalam pasar tanpa tren, arah DI tidak membawa informasi — memberinya bobot apa pun hanya menambah derau.

Total skor (rentang −14 hingga +14) dipetakan ke sinyal:

| Total Skor | Sinyal |
| :--- | :--- |
| ≥ +6 | **STRONG BUY** |
| +3 … +5 | **BUY** |
| −2 … +2 | **NEUTRAL / WAIT** |
| −5 … −3 | **SELL** |
| ≤ −6 | **STRONG SELL** |

#### 2g. Korelasi DXY ↔ XAUUSD

```
DXY = 50,14348112
      × EURUSD^(−0,576) × USDJPY^(+0,136) × GBPUSD^(−0,119)
      × USDCAD^(+0,091) × USDSEK^(+0,042) × USDCHF^(+0,036)
```

Bila ada komponen yang tidak tersedia di broker (pada Trive: USDSEK), bobot sisanya dinormalisasi ulang. Level absolut indeks menjadi tidak sebanding dengan DXY resmi — **tetapi koefisien korelasinya tetap sahih**, karena korelasi dihitung dari *return harian* dan return kebal terhadap konstanta pengali. Properti ini dibuktikan secara eksplisit dalam test suite.

```
return[i] = (harga[i] − harga[i−1]) / harga[i−1]
r         = Pearson(return_emas, return_dxy) untuk jendela 20D, 50D, 100D
β         = kovarian(return_dxy, return_emas) / varians(return_dxy)
```

Klasifikasi: `≤−0,70` negatif kuat · `≤−0,40` moderat · `≤−0,20` lemah · `−0,19…+0,19` tidak ada korelasi (*regime shift*) · `≥+0,20` anomali.

---

### Fase 3 — Injeksi & Grounding AI

Inilah titik di mana angka bertemu bahasa. Seluruh hasil Fase 2 di-serialisasi menjadi JSON dan **disuntikkan utuh ke dalam prompt** sebagai sumber kebenaran:

```
# HASIL PERHITUNGAN MESIN (JANGAN DIUBAH)
### H4
DATA TERHITUNG (JSON, sumber kebenaran):
{
  "lastPrice": 4140.43,
  "movingAverages": { "ma50": ..., "ma200": 4288.68, "stack": "BEARISH_STACK" },
  "rsi": { "period": 8, "value": 42.4, "zone": "NETRAL" },
  "adx": { "value": 19, "regime": "TIDAK ADA TREN" },
  "fibonacci": { ... }, "orderBlocks": { ... },
  "scores": { ... }, "totalScore": -8, "signal": "STRONG SELL"
}
```

Instruksi sistem yang menyertainya bersifat mengikat:

> Seluruh nilai indikator pada prompt **SUDAH DIHITUNG** oleh mesin kuantitatif dari harga broker asli. Angka-angka itu final — JANGAN mengubah, membulatkan ulang, atau mengarang nilai lain.
>
> Skor dan label sinyal juga sudah dihitung sistem. Tugasmu **MENJELASKAN** kenapa skor itu masuk akal, bukan menghitung ulang.
>
> Bila sebuah nilai bertanda `null` / N/A, tulis "N/A — data tidak cukup" dan jelaskan dampaknya ke keyakinan sinyal. **Jangan menebak.**

**Mengapa larangan ini mutlak.** Sebuah model bahasa yang diminta "baca grafik ini" akan menghasilkan angka yang plausibel secara statistik namun tidak berhubungan dengan pasar sesungguhnya — dan karena terlihat wajar, kesalahannya nyaris mustahil terdeteksi oleh pembaca. Dengan menyuplai angka final, satu-satunya hal yang bisa keliru adalah *interpretasinya*, dan interpretasi selalu bisa diperdebatkan pembaca. Angka palsu tidak bisa.

**Grounding web** dipakai hanya pada pilar News dan DXY, dan hanya untuk konteks makro yang memang berada di luar jangkauan broker: level DXY resmi, yield obligasi, ekspektasi Fed, dan tajuk berita. Setiap klaim dari web wajib menyebut sumbernya.

---

### Fase 4 — Konfluensi Tiga Pilar

| Pilar | Masukan | Keluaran |
| :--- | :--- | :--- |
| 📰 **News** | Kalender Forex Factory + grounding web | Verdict *good/bad for USD* per rilis → arah emas |
| 📊 **Technical** | JSON deterministik M15 / H1 / H4 | Sinyal + rencana entry, SL, TP per timeframe |
| 💵 **DXY** | Koefisien korelasi terhitung + grounding web | Bias dolar + keandalan transmisinya ke emas |

Ketiganya dijalankan paralel, lalu digabung oleh prompt konfluensi dengan aturan keputusan yang eksplisit:

- **Ketiga pilar searah** → keyakinan TINGGI, ukuran posisi normal (risiko 1–2%)
- **Dua searah, satu berlawanan** → keyakinan SEDANG, kurangi ukuran posisi separuh
- **Terpecah tiga arah** → **NO TRADE**, tunggu konfirmasi
- **Korelasi DXY terputus** → abaikan bobot DXY, putuskan dari News + Technical saja, dan nyatakan bahwa ini dilakukan
- **Data teknikal sintetis** → turunkan keyakinan akhir ke RENDAH apa pun hasilnya

Hierarki timeframe juga ditegaskan: **H4 menentukan arah, H1 menentukan struktur, M15 menentukan timing.**

> **Contoh nyata — 5 Oktober 2026, 11:30 WIB.** Korelasi 20D terukur −0,255 (negatif lemah), jauh di bawah 100D yang −0,578. Karena 20D berada di bawah ambang moderat, sistem secara otomatis menyatakan **"TRANSMISI DXY→EMAS SEDANG TIDAK ANDAL"** dan model menurunkan bobot pilar tersebut dalam keputusan akhirnya. Ini bukan kegagalan sistem — ini rezim *decoupling* yang memang dirancang untuk dideteksi.

---

### Fase 5 — Pengiriman Output

#### Penjadwal Otomatis

| Parameter | Nilai |
| :--- | :--- |
| Hari | Senin – Jumat (pasar forex tutup akhir pekan) |
| Jam | 07:00 – 23:00 WIB, setiap jam |
| Volume | 17 laporan per hari kerja |
| Konfluensi penuh | 07:00 dan 19:00 |
| Jam lainnya | Teknikal M15/H1/H4 |
| Jendela pemicu | Menit 0–4 setiap jam |

Pembagian hibrida ini disengaja: kalender ekonomi dan korelasi DXY tidak berubah tiap jam, sementara struktur teknikal berubah. Hasilnya ±440 panggilan AI per bulan, bukan ±1.500 bila ketiga pilar dijalankan setiap jam.

Penjadwal berjalan **in-process** karena layanan dideploy dengan `--min-instances 1 --no-cpu-throttling`, sehingga selalu ada tepat satu instance hidup. Kunci slot per jam disimpan di Firestore agar restart container tidak memicu kiriman ganda, dan jendela menit 0–4 memastikan deploy yang jatuh tepat di menit 0 tidak membuat satu jam terlewat.

#### Format Pesan

Pesan dikirim dalam dua bagian dengan alasan teknis yang jelas:

1. **Kartu ringkas** — HTML Telegram, berisi murni angka hasil mesin. Aman di-render karena seluruh isinya berada dalam kendali kode.
2. **Narasi AI** — dikirim sebagai teks polos (`parse_mode` dimatikan) dan dipecah per ±3.800 karakter. Model menulis Markdown dengan tabel dan `**bold**`, yang akan ditolak parser HTML Telegram; memaksanya sebagai HTML justru membuat pesan gagal terkirim.

Setiap pengiriman diperiksa nilai kembaliannya — Telegram melaporkan penolakan lewat `{success: false}`, bukan dengan melempar error. Tanpa pemeriksaan ini, penjadwal akan mengaku sukses meski tidak ada pesan yang sampai.

#### Antarmuka Lain

```
GET  /api/gold/technical      Analisa teknikal (?narrative=false untuk angka saja)
GET  /api/gold/news           Pilar fundamental
GET  /api/gold/dxy            Pilar korelasi dolar
GET  /api/gold/correlation    Koefisien mentah, tanpa AI — cepat & gratis
GET  /api/gold/confluence     Keputusan gabungan tiga pilar
GET  /api/gold/scheduler      Status penjadwal
POST /api/gold/scheduler/run  Kirim laporan sekarang (uji manual)
```

Telegram `@TimmySignalsBot`: `/technical` · `/fundamental` · `/dxy` · `/analisa`

---

## 3. 📊 Tabel Transparansi: "Dari Mana Asal Angka Ini?"

| Nilai di Laporan | Dihasilkan Oleh | Rumus / Sumber Mentah | Mengapa Dihitung Begini |
| :--- | :--- | :--- | :--- |
| **Harga live** | `mt5_bridge.py` → `symbol_info_tick()` | Tick bid/ask broker, dengan 6× percobaan berjeda 0,25 dtk | Setelah `symbol_select()`, MT5 butuh waktu berlangganan; pembacaan pertama lazimnya nol |
| **Harga penutupan** | `mt5BridgeService.getCandles()` | `copy_rates_from_pos()`, 400 bar | Bar tertutup lebih stabil daripada tick untuk indikator |
| **MA 50/100/200** | `technicalIndicators.movingAverage()` | EMA: `k=2/(n+1)`, seed = SMA periode pertama | Seed SMA menghilangkan bias nilai awal yang mencemari EMA naif |
| **Susunan & slope MA** | `analyzeTimeframe()` | Urutan nilai MA + selisih vs 5 bar lalu, ambang ±0,05% | Ambang mencegah MA datar terbaca sebagai tren |
| **RSI (8)** | `technicalIndicators.rsi()` | Smoothing Wilder, bukan SMA | Sesuai definisi asli Wilder 1978; **diuji terhadap deret referensi buku aslinya** |
| **Divergensi RSI** | `detectRsiDivergence()` | Bandingkan 2 swing terakhir: harga vs nilai RSI di indeks yang sama | Divergensi hanya bermakna pada titik swing, bukan sembarang bar |
| **ADX & ±DI** | `technicalIndicators.adx()` | TR/±DM → smoothing Wilder → DX → rata-rata Wilder | Metode Wilder standar; ADX butuh 2× periode untuk matang |
| **ATR** | `technicalIndicators.atr()` | True Range dengan smoothing Wilder, 14 periode | Memperhitungkan gap antar bar, tidak sekadar `high−low` |
| **Stop Loss** | `analyzeTimeframe()` → `plan` | Paling konservatif antara struktur (OB/swing) dan `entry ∓ 1,5×ATR` | Stop rapat tersapu derau; stop di luar struktur kehilangan makna |
| **TP1 / TP2 / TP3** | `analyzeTimeframe()` → `plan` | `entry ± (1R, 2R, 3R)` dengan `R = \|entry − SL\|` | R:R eksplisit memungkinkan evaluasi ekspektansi, bukan sekadar target harga |
| **Swing High/Low** | `findSwings()` | Fractal simetris, lookback 4 (M15) / 5 (lainnya) | M15 lebih rapat karena rasio derai terhadap sinyal lebih tinggi |
| **Level Fibonacci** | `fibonacciRetracement()` | Leg swing terakhir; 0–1 + extension 1,272 & 1,618 | Arah leg ditentukan swing mana yang terbentuk belakangan |
| **Golden pocket** | `fibonacciRetracement()` | Rentang 0,618 – 0,705 | Zona retracement dengan probabilitas pembalikan historis tertinggi |
| **Order Block** | `detectOrderBlocks()` | Candle berlawanan terakhir sebelum displacement > **1,2 × ATR** | Ambang berbasis ATR membuatnya adaptif terhadap volatilitas, bukan nilai pip tetap |
| **Fair Value Gap** | `detectOrderBlocks()` | `high[i−1] < low[i+1]` (bullish) | Imbalance tiga candle, definisi standar SMC |
| **Pola candlestick** | `detectCandlestickPatterns()` | Rasio badan & sumbu terhadap **range**, bukan terhadap badan | Pin bar klasik berbadan sangat kecil — pembanding berbasis badan tidak akan pernah terpenuhi |
| **Skor per komponen** | `analyzeTimeframe()` → `scores` | Tujuh komponen, masing-masing −2 … +2 | Bobot setara mencegah satu indikator mendominasi keputusan |
| **Total skor & sinyal** | `scoreToSignal()` | Jumlah 7 komponen → ambang tetap | Ambang tetap membuat sinyal dapat direproduksi dan diaudit |
| **Korelasi 20D/50D/100D** | `computeDxyGoldCorrelation()` | Pearson atas **return harian** D1, tanggal disejajarkan | Korelasi level harga menghasilkan korelasi semu; return adalah praktik standar |
| **Beta sensitivitas** | `computeDxyGoldCorrelation()` | `kovarian(ΔDXY, ΔGold) / varians(ΔDXY)` | Slope regresi: berapa % emas bergerak per 1% gerakan dolar |
| **Nilai DXY** | `buildSyntheticDxyDaily()` | Rumus bobot ICE atas 5–6 pair broker | Sumber feed sama dengan emas → jam sesi dan hari libur otomatis sejajar |
| **Kalender ekonomi** | `economicNewsService.getTodayNews()` | Feed JSON Forex Factory, disaring zona Asia/Jakarta | Sumber resmi industri, mencakup `actual` setelah rilis |
| **Status Volatility Shield** | `getVolatilityShieldStatus()` | Jendela ±15 menit sekitar rilis high-impact | Spread melebar ekstrem saat rilis; eksekusi perlu dibekukan |
| **Level DXY, yield, Fed** | Gemini + Google Search | Web, wajib menyertakan sumber | Di luar jangkauan feed broker |
| **Narasi & skenario** | Gemini 3.1 Pro | Menalar atas JSON di atas | Satu-satunya keluaran yang bersifat interpretatif |

---

## 4. 🔄 Sebelum vs Sesudah Pembaruan

### Sebelum

| Aspek | Kondisi | Risiko Nyata |
| :--- | :--- | :--- |
| **Sumber angka teknikal** | Tidak ada mesin indikator; analisa bergantung pembacaan model atas gambar chart | Halusinasi angka yang terlihat wajar namun tidak berhubungan dengan pasar |
| **Kejujuran data** | `generate_candlestick_chart.py` diam-diam jatuh ke data sintetis saat MT5 mati, tanpa penanda apa pun | Caption `/chart` menyatakan *"RoboForex-Pro Real Live Ticks"* padahal angkanya gelombang sinus |
| **Timeframe** | Bridge tidak punya pemetaan H4 | Permintaan H4 diam-diam dilayani sebagai M15 — analisa timeframe yang salah |
| **Kedalaman data** | 45 bar per permintaan | Tidak cukup untuk MA 200; indikator jangka panjang mustahil |
| **Kredensial** | Login, password, dan server ter-hardcode di 80+ titik termasuk berkas tes | Ganti akun berarti menyunting kode; password riil tersebar di repositori |
| **Nama simbol** | `XAUUSD` dikunci di banyak berkas | Broker bersufiks (`XAUUSD.GK`) menghasilkan tick kosong tanpa penjelasan |
| **Grounding web** | Memakai format tool `googleSearchRetrieval` | Ditolak model baru dengan HTTP 400 — pilar News dan DXY menghasilkan nol karakter |
| **Korelasi DXY** | Tidak ada | Pilar dolar sepenuhnya bersifat naratif tanpa dasar kuantitatif |
| **Pelaporan** | Manual atas permintaan | Tidak ada pemantauan berkelanjutan |
| **Verifikasi** | Tidak ada tes untuk logika analisa | Kesalahan rumus hanya ketahuan dari hasil yang janggal |

### Sesudah

| Aspek | Kondisi | Manfaat Terukur |
| :--- | :--- | :--- |
| **Sumber angka teknikal** | Mesin deterministik 900 baris, tanpa I/O | Kategori kesalahan "AI mengarang harga" **dihilangkan secara struktural** |
| **Kejujuran data** | Field `source` mengalir dari Python hingga caption Telegram | Saat MT5 mati, laporan berkata 🚨 **DATA SIMULASI** — bukan mengaku tick asli |
| **Timeframe** | Pemetaan penuh M1–W1 | H4 benar-benar H4 |
| **Kedalaman data** | 400 bar per timeframe | MA 200 matang, dengan 200 bar riwayat tambahan |
| **Kredensial** | Env-only, saklar `IS_ROBOFOREX` | **Nol password di seluruh repositori**; ganti akun cukup ubah env |
| **Nama simbol** | Satu env `GOLD_SYMBOL`, sufiks terdeteksi otomatis | Pindah broker tidak menyentuh kode |
| **Grounding web** | Satu helper bersama dengan fallback lintas generasi model | Pilar News 6.299 karakter, DXY 9.019 karakter — keduanya hidup |
| **Korelasi DXY** | Pearson atas return harian dari 5 pair broker | 145 hari data, koefisien 20D/50D/100D + beta sensitivitas |
| **Pelaporan** | Otomatis 17×/hari kerja, dedup via Firestore | Pemantauan berkelanjutan tanpa intervensi |
| **Verifikasi** | **122 assertion deterministik** | RSI diuji terhadap referensi Wilder 1978; invariansi korelasi dibuktikan matematis |

### Perbaikan yang Ditemukan Justru Oleh Pengujian

Tiga cacat berikut tidak dicari — semuanya tersingkap karena ada tes yang memaksa perilakunya dibuktikan:

1. **Deteksi Hammer tidak akan pernah berhasil.** Sumbu dibandingkan terhadap *badan* candle, padahal pin bar klasik justru berbadan sangat kecil. Kini dibandingkan terhadap *range*.
2. **Fibonacci mengembalikan kosong pada tren kuat.** Saat titik ekstrem berada di tepi jendela data, ia tidak membentuk fractal. Kini ada jalur cadangan ke high/low tertinggi.
3. **Penjadwal mengaku sukses meski Telegram menolak.** Nilai kembalian pengiriman tidak diperiksa. Kini setiap kiriman diverifikasi.

### Jalur Degradasi yang Terdefinisi

Sistem tidak pernah berpura-pura memiliki data yang tidak dimilikinya:

| Kondisi | Perilaku |
| :--- | :--- |
| MT5 mati | `SYNTHETIC_FALLBACK` + peringatan mencolok + keyakinan diturunkan ke RENDAH |
| Simbol emas salah | `goldSymbolWarning` menyebut nama env yang harus diperbaiki |
| Tidak ada tick (pasar tutup) | Memakai penutupan bar M1, ditandai `LAST_M1_CLOSE` |
| Komponen DXY tidak lengkap | Bobot dinormalisasi ulang; catatan menjelaskan level absolut tidak sebanding |
| Korelasi tidak tersedia | Prompt memaksa model melabeli angkanya "ESTIMASI, bukan perhitungan" |
| Data < 30 bar | Timeframe ditolak dengan pesan jelas, bukan menghasilkan angka setengah matang |
| Narasi AI gagal | Kartu angka tetap dikirim — **angka dihitung mesin, tidak bergantung AI** |

Baris terakhir itu adalah konsekuensi paling penting dari seluruh arsitektur ini: **bila lapisan AI mati total, nilai teknikal Anda tetap utuh dan akurat.**

---

## Lampiran — Peta Berkas

| Berkas | Baris | Peran |
| :--- | ---: | :--- |
| `src/utils/technicalIndicators.js` | 900 | Mesin matematika murni — seluruh indikator & skoring |
| `src/services/goldAnalysisService.js` | 714 | Orkestrasi, korelasi DXY, formatter |
| `src/services/goldAnalysisPrompts.js` | 493 | Empat prompt: News, Technical, DXY, Confluence |
| `src/services/goldReportScheduler.js` | 402 | Penjadwal per jam + dedup Firestore |
| `src/config/mt5Account.js` | 133 | Sumber kebenaran tunggal identitas akun & simbol |
| `scripts/mt5_bridge.py` | 240 | Telemetri akun & tick dari MT5 |
| `scripts/generate_candlestick_chart.py` | 346 | OHLC + render chart HD |
| `scripts/mt5_fastapi_bridge.py` | 84 | Endpoint HTTP di VM |
| `tests/test_gold_analysis.js` | 542 | 122 assertion deterministik |

---

*Dokumen ini menjelaskan sistem sebagaimana benar-benar berjalan di produksi pada tanggal penerbitan. Seluruh rumus, ambang, dan konstanta yang dikutip diverifikasi langsung dari kode sumber.*

*Analisa teknikal & fundamental, bukan nasihat keuangan. Risiko ditanggung masing-masing.*
