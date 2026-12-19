# Progress Migrasi MT5 Bridge ke VPS

Catatan berjalan untuk pemindahan MT5 FastAPI Bridge dari VM GCP
`dragonremix-instance` (internal `10.148.0.2`, tanpa IP publik) ke **VPS
`43.128.110.55`** yang punya IP publik.

Terakhir diperbarui: **16 Oktober 2026**

---

## Kenapa pindah

VM GCP tidak punya external IP, jadi Cloud Run hanya bisa menjangkaunya lewat
VPC connector dan RDP hanya lewat IAP tunnel — tiap diagnosa jadi berputar.
VPS ber-IP publik menghapus dua hambatan itu, dengan konsekuensi port 8000 kini
terjangkau internet (lihat bagian Keamanan).

## Status per 10 Okt 2026

| # | Langkah | Status |
|---|---------|--------|
| 1 | VPS `43.128.110.55` aktif, bisa RDP | ✅ selesai |
| 2 | MetaTrader 5 terpasang di VPS | ✅ selesai |
| 3 | **Login akun MT5 di terminal VPS** (`39353843` @ `TriveInvest-MT5-Live`) | ✅ selesai |
| 4–8 | Python, berkas bridge, env var, firewall, auto-start | ✅ selesai via `scripts/vps_bootstrap.ps1` |
| 9 | Uji dari internet (`http://43.128.110.55:8000/`) | ✅ selesai |
| 10 | Ubah `VM_BRIDGE_URL` di `.env` → IP publik, lalu `deploy.ps1` | ✅ selesai — revision `terunaconnectbot-00023-sz6` |
| 11 | Uji end-to-end dari Cloud Run (live + chart + candles) | ✅ selesai |

**Migrasi selesai.** VM GCP lama (`10.148.0.2`) sudah boleh dimatikan.

### Hasil uji 10 Okt 2026

Semua endpoint diuji **dari internet**, bukan dari dalam VPS:

| Uji | Hasil |
|---|---|
| `GET /` | `200` — `{"status":"MT5 Bridge API is running"}`, 124 ms |
| `GET /api/mt5/live` tanpa token | `401` ✅ |
| `GET /api/mt5/live` token salah | `401` ✅ |
| `GET /api/mt5/live` token benar | `success:true`, akun `39353843`, `connected:true`, ping 16 ms |
| `GET /api/mt5/candles` | `success:true`, 50 bar M15, `source:MT5_LIVE` |
| `GET /api/mt5/chart` | `success:true`, PNG valid 1200×675 (28 KB) |

Bridge mendengarkan di `0.0.0.0:8000`, Scheduled Task `TheFounderQuantBridge`
terpasang (AtStartup + AtLogOn).

**Yang memblokir sebelumnya ternyata firewall Tencent Cloud**, bukan Windows.
Uji lokal di VPS sudah lulus jauh sebelum uji dari internet lulus — selisih itu
persis menunjuk ke lapis panel penyedia. VPS ini Tencent Cloud region Singapore
(AS132203); aturan yang ditambahkan: inbound TCP 8000 dari `0.0.0.0/0`.

### Uji end-to-end lewat Cloud Run (langkah 11)

URL layanan: `https://terunaconnectbot-164947518133.asia-southeast1.run.app`

| Endpoint | Hasil |
|---|---|
| `GET /api/founder/mt5/live` | `success:true`, akun `39353843`, `connected:true` |
| `GET /api/gold/correlation` | `200`, 3,6 s (candles D1, tanpa AI) |
| `GET /api/founder/chart/snapshot?refresh=1` | `source:MT5_LIVE`, harga `4194.305` — **cocok persis** dengan bacaan langsung dari bridge |

`deploy.ps1` memakai `--vpc-egress private-ranges-only`, jadi trafik ke IP
publik VPS keluar lewat jalur internet biasa, bukan VPC connector. Tidak perlu
diubah meski VM lama sudah ditinggalkan.

### Catatan: pandas 3.0 ternyata aman

Sempat dikhawatirkan `mplfinance 0.12.10b0` patah di `pandas 3.0.6`. Tidak
terjadi — chart ter-render normal. Tidak perlu pin `pandas<3`.

> ⚠️ **Tes port dari luar tidak bisa dipercaya di VPS ini.** Port 8000, 3389,
> 9999, dan 54321 semuanya melaporkan "connection established" — termasuk port
> yang jelas tidak dipakai. Ada SYN-proxy/anti-DDoS di depan VPS yang
> menyelesaikan handshake atas nama host. Akibatnya `Test-NetConnection` dan
> `telnet` **selalu** bilang terbuka dan tidak membuktikan apa pun.
>
> Satu-satunya bukti yang sah adalah **body HTTP yang benar-benar kembali**:
>
> ```bash
> curl -sS -m 90 http://43.128.110.55:8000/
> # lulus hanya bila: {"status":"MT5 Bridge API is running"}
> ```
>
> Ini juga membatalkan diagnosa lama "timeout = firewall, refused = proses
> mati" — dari luar, keduanya tampak sama persis di sini.

---

## Yang sudah siap di sisi kode

Tidak ada perubahan kode aplikasi yang tersisa. Sisi Node sudah lengkap:

- `src/config/bridgeAuth.js` — mengirim header `X-Bridge-Token` dari env
  `MT5_BRIDGE_TOKEN`.
- `src/services/mt5BridgeService.js`, `src/services/chartSnapshotService.js` —
  membaca `VM_BRIDGE_URL`, gagal keras bila kosong.
- `scripts/mt5_fastapi_bridge.py` — token **wajib**; bridge menolak start kalau
  `MT5_BRIDGE_TOKEN` kosong, supaya port publik tidak pernah terbuka diam-diam.
- `scripts/3_START_API_BRIDGE.bat` — loop auto-restart, log ke `logs\bridge.log`.
- `scripts/setup_bridge_autostart.ps1` — Scheduled Task `TheFounderQuantBridge`
  (AtStartup + AtLogOn).

---

## Langkah berikutnya, berurutan

### 4–8. Satu skrip bootstrap di VPS

Langkah 4 sampai 8 digabung jadi satu berkas mandiri. Alasannya: tiap langkah
manual punya mode gagal diam-diam sendiri (pip "sukses" tapi impor gagal, env
var diset di jendela lama, Python terpasang di path yang tidak dibaca `.bat`),
dan tujuh perintah terpisah lewat RDP membuat semua itu baru ketahuan di akhir.

```powershell
# di mesin lokal — regenerate bila kredensial di .env berubah
powershell -ExecutionPolicy Bypass -File scripts\build_vps_bootstrap.ps1
```

Keluarannya `scripts/vps_bootstrap.ps1` (~62 KB). Keenam berkas bridge tertanam
di dalamnya sebagai base64 — **tidak ada transfer berkas terpisah**, jadi tidak
ada yang bisa terlewat. Bawa satu berkas itu ke VPS (clipboard RDP, atau tempel
isinya ke Notepad lalu simpan sebagai `C:\vps_bootstrap.ps1`), lalu di
PowerShell **Administrator**:

```powershell
powershell -ExecutionPolicy Bypass -File C:\vps_bootstrap.ps1
```

Yang dikerjakannya, berhenti pada kegagalan pertama:

1. menulis berkas bridge ke `C:\TheFounderQuantBridge`
2. memastikan Python 3.11 ada di `C:\Python311` — mengunduh dan memasang bila
   belum (`TargetDir` dikunci, karena path itu di-hardcode di `.bat`)
3. memasang dependensi, lalu **membuktikan semuanya bisa diimpor** — exit code
   pip saja tidak cukup; `fastapi`/`uvicorn`/`pillow` pernah lolos pip tapi
   gagal diimpor, dan baru ketahuan saat bridge mati
4. mencari `terminal64.exe` yang benar-benar terpasang (tiap broker beda folder)
5. menulis env var scope Machine **dan ke proses skrip itu sendiri** — ini yang
   menghapus jebakan "harus buka jendela PowerShell baru"
6. membuka port 8000 di Windows Firewall
7. menjalankan `mt5_account.py` untuk memverifikasi login
8. memasang Scheduled Task `TheFounderQuantBridge` lalu menyalakan bridge
9. menguji `/` dan `/api/mt5/live` dari dalam VPS, dengan tenggang 90 detik
   untuk cold-start; bila gagal, mencetak 40 baris terakhir `bridge.log`

Berkas hasil generate memuat kredensial asli — sudah di-`.gitignore`, dan
hapus dari VPS setelah selesai (`Remove-Item C:\vps_bootstrap.ps1`).

Yang **tidak** bisa dikerjakan skrip ini: membuka port 8000 di panel firewall /
security group penyedia VPS. Itu lapis terpisah di luar Windows dan harus
dibuka lewat dashboard penyedia.

Template skrip ada di `scripts/vps_bootstrap.template.ps1`; sunting di situ
lalu generate ulang, jangan sunting hasilnya.

### 9. Uji dari internet

Dari mesin lokal:

```bash
curl http://43.128.110.55:8000/
# harap: {"status":"MT5 Bridge API is running"}

curl -H "X-Bridge-Token: <isi MT5_BRIDGE_TOKEN>" \
     http://43.128.110.55:8000/api/mt5/live
```

Panggilan pertama bisa makan **~17 detik** (MT5 cold-start: `initialize()`
meluncurkan `terminal64.exe` lalu login). Panggilan berikutnya ~15 ms. Karena
itu `MT5_BRIDGE_TIMEOUT_MS=45000` jangan diturunkan.

### 10. Arahkan Cloud Run ke VPS

Di `.env` lokal:

```
VM_BRIDGE_URL=http://43.128.110.55:8000
```

Lalu `.\deploy.ps1`. Ingat: `deploy.ps1` menggabungkan semua baris `.env` dengan
koma untuk `--set-env-vars`, jadi **tidak boleh ada koma di dalam nilai** —
pakai `;` untuk variabel berisi daftar.

### 11. Uji end-to-end

Lewat bot/Cloud Run: minta data live, chart, dan candles. Pastikan ketiga
endpoint menjawab, bukan cuma `/`.

---

## Keamanan — perlu keputusan

Bridge kini di IP publik dengan **HTTP polos**, dilindungi hanya oleh token
bersama. Artinya:

1. Token melintas sebagai teks biasa di tiap permintaan.
2. Siapa pun di internet bisa memindai port 8000 dan mencoba menebak token.
3. `/api/mt5/live` menyiarkan balance, equity, dan seluruh posisi terbuka.

Token 64-hex yang dipakai sekarang praktis tidak bisa ditebak paksa, dan
`compare_digest` menutup celah timing — jadi ini bukan lubang terbuka. Tapi
sebelum dianggap selesai, perlu pengerasan.

**Keputusan 16 Okt 2026: bungkus TLS dengan Caddy.** Alternatifnya (batasi IP
sumber lewat VPC connector + Cloud NAT ber-IP statis) lebih efektif menutup
pemindai, tapi trafiknya tetap HTTP polos, menambah biaya Cloud NAT, dan
mengubah konfigurasi egress Cloud Run yang sekarang sudah jalan.

Skripnya: **`scripts/setup_bridge_tls.ps1`** — dijalankan di PowerShell
Administrator di VPS:

```powershell
powershell -ExecutionPolicy Bypass -File C:\setup_bridge_tls.ps1 -Domain bridge.syordsitanala.com
```

Yang dikerjakannya: verifikasi DNS benar-benar menunjuk VPS ini (kalau tidak,
Let's Encrypt pasti gagal dan skrip berhenti di situ), unduh Caddy, tulis
Caddyfile `domain -> 127.0.0.1:8000`, buka 80/443 di Windows Firewall, pasang
Scheduled Task `TheFounderCaddyTLS` (AtStartup, auto-restart), lalu uji HTTPS
dari luar.

Prasyarat yang harus disiapkan lebih dulu, keduanya di luar jangkauan skrip:

1. **DNS** — A record `bridge.syordsitanala.com` → `43.128.110.55`.
2. **Panel Tencent Cloud** — buka inbound TCP **80** dan **443**. Port 80
   dipakai tantangan HTTP-01; tanpa itu sertifikat tidak akan terbit. Lapis
   inilah yang dulu memblokir port 8000, bukan Windows Firewall.

Setelah HTTPS terbukti jalan dan `VM_BRIDGE_URL` diarahkan ke `https://`,
**tutup kembali inbound TCP 8000 di panel Tencent**. Selama 8000 masih
terbuka, jalur HTTP polos yang lama tetap bisa dipakai dan TLS-nya cuma jadi
pintu kedua yang lebih rapi.

### Selesai dan terverifikasi, 16 Okt 2026

Skrip sudah dijalankan dan jalurnya berpindah penuh ke HTTPS:

| Uji (dari luar VPS) | Hasil |
|---|---|
| Sertifikat `bridge.syordsitanala.com` | Let's Encrypt, terbit 16 Okt 07:58 GMT, berlaku s/d 14 Jan 2027 |
| `GET https://bridge.syordsitanala.com/` | `200`, 274 ms |
| `GET /api/mt5/live` + token | `connected:true`, akun `39353843`, terminal build 6249, ping 17 ms |
| `GET http://43.128.110.55:8000/` | **timeout** — port polos sudah ditutup di panel Tencent |
| Cloud Run → bridge (`/chart/snapshot?refresh=1`) | `source:MT5_LIVE`, `stale:false`, 290 ms |

`VM_BRIDGE_URL` kini `https://bridge.syordsitanala.com` di `.env` maupun di
revisi Cloud Run yang berjalan.

### Pengerasan lanjutan yang ikut dikerjakan

- **Bridge diikat ke loopback.** `mt5_fastapi_bridge.py` mendengarkan di
  `127.0.0.1`, bukan `0.0.0.0`. Bedanya bukan kosmetik: dengan `0.0.0.0`,
  keamanannya bergantung pada satu aturan firewall cloud yang bisa terhapus
  tanpa ada yang sadar. `BRIDGE_HOST` disediakan untuk keadaan darurat dan
  memunculkan peringatan bila dipakai.
- **Auto-start tahan Ctrl+C.** 16 Okt bridge kena Ctrl+C dan "restart on
  failure" milik Task Scheduler tidak pernah menyalakannya kembali — produksi
  menyajikan cache basi 40 menit. Sekarang ada pemicu berulang tiap 2 menit
  dengan `-MultipleInstances IgnoreNew`: pemulihan maksimal 2 menit, apa pun
  sebab matinya. Tugas tetap berjalan sebagai akun interaktif, bukan SYSTEM,
  karena paket MetaTrader5 harus menempel ke terminal di sesi yang login.

---

## Perbaikan pasca-migrasi (10 Okt 2026)

Tiga temuan dari uji end-to-end, semuanya sudah dikerjakan. Revision Cloud Run
`terunaconnectbot-00024-qtq`.

### 1. Label broker di chart ✅

`Feed: RoboForex-Pro Real Live Ticks` → `Feed: Trive Invest Real Live Ticks`.
Sudah terpasang di VPS dan terlihat di chart produksi.

### 2. Berhenti mengarang harga ✅

`generate_candlestick_chart.py` dulu mengarang candle dari gelombang sinus
dengan `base_price = 4295.0` saat MT5 tidak terjangkau, lalu melaporkan
`success:true` dengan `source:SYNTHETIC_FALLBACK`. Itulah asal harga palsu
`4294.97` — meleset ~100 poin dari `4194.305`, tapi chart-nya tampil
meyakinkan. Diperparah `except Exception: pass` yang menelan penyebab asli,
sehingga semua kegagalan terlihat sama.

Yang berubah:

- Generator sintetis **dihapus seluruhnya**. `get_rates_with_meta` kini
  melempar `Mt5DataError` dengan kode spesifik: `UNKNOWN_SYMBOL`,
  `UNKNOWN_TIMEFRAME`, `SYMBOL_SELECT_FAILED`, `MT5_INITIALIZE_FAILED`,
  `MT5_LOGIN_FAILED`, `NO_RATES`, `MT5_PACKAGE_MISSING`.
- Simbol tidak dikenal mengembalikan **daftar kandidat** dari
  `mt5.symbols_get()` — 'XAUUSD' → menyarankan 'XAUUSD.GK'. Tidak diganti
  otomatis: mengganti simbol diam-diam adalah bentuk lain dari berbohong.
- `mt5.shutdown()` dipindah ke `finally` supaya sesi terminal tidak bocor saat
  terjadi error.
- Bridge FastAPI memetakan kode itu ke status HTTP yang benar (404 simbol
  salah, 503 MT5 mati) — pemanggil bisa membedakan mana yang bisa ia perbaiki
  sendiri.
- `chartSnapshotService.js`: cache basi yang terpaksa disajikan **selalu
  ditandai** `stale:true` + `staleAgeMs`, dan ditolak bila lebih tua dari
  `CHART_STALE_MAX_MS` (default 10 menit).

**Bonus bug yang ikut ketahuan:** cache chart dulu satu variabel global tanpa
kunci simbol/timeframe, jadi permintaan H1 dalam 15 detik setelah M15 menerima
chart M15 — data benar, label salah. Sekarang dikunci per `(symbol, timeframe)`,
termasuk single-flight-nya. Sudah diverifikasi: minta M15 lalu H1 berturut-turut
mengembalikan H1 yang benar.

Terpasang di VPS dan diverifikasi dari internet:

| Uji | Hasil |
|---|---|
| Bridge `?symbol=XAUUSD` | `404` + `{"errorCode":"UNKNOWN_SYMBOL","suggestions":["XAUUSD.GK"]}` |
| Bridge simbol benar | `200`, `MT5_LIVE` |
| Cloud Run `?symbol=XAUUSD` | `404`, kode + saran diteruskan utuh |
| Cloud Run default | `200`, `MT5_LIVE`, `4194.305`, `stale:false` |

Harga palsu `4294.97` tidak bisa muncul lagi dari jalur mana pun.

### 3. Endpoint saldo & portal investor ✅

`curl` tanpa kredensial ke `*.run.app/api/founder/mt5/live` dulu mengembalikan
balance, equity, dan posisi terbuka. `loginGate` hanya menjaga host di
`LOGIN_GATE_HOSTS`, jadi URL Cloud Run mentah melewatinya.

`src/middlewares/apiAuth.js` (baru) **tidak melihat host sama sekali**, jadi
tidak ada lagi pintu belakang lewat URL alternatif:

- `requireDashboardAuth` — sesi login-gate **atau** `FOUNDER_ADMIN_TOKEN`.
  Dipasang di seluruh `/mt5/*`, `/sentinel/toggle`,
  `/sentinel/trigger-daily-report`, `/briefing/trigger`, `/robots/upload`,
  `/robots/:slug` (DELETE). Baca katalog robot tetap terbuka.
- `requirePortalSession` — cookie sesi portal bertanda tangan HMAC, dan nomor
  login di URL **harus sama** dengan yang ada di sesi. Tanpa cek kedua itu,
  investor yang sudah login bisa membaca akun orang lain cukup dengan
  mengganti angka di URL.

`POST /portal/auth` dulu mengambil `password` dari body lalu tidak pernah
memeriksanya. Sekarang diadu dengan password investor tersimpan memakai
`timingSafeEqual`, balasan gagal **identik** untuk "akun tidak ada" dan
"password salah" (supaya tidak bisa dipakai memetakan nomor akun yang valid),
dan sukses memasang cookie `HttpOnly`.

Pengarangan data kedua ikut dihapus: `/portal/data/:login` dulu mengembalikan
akun fiktif lengkap (`balance: 52362.41`, `winRate: 97.58`) bila akun tidak
ditemukan — sekarang 404.

`FOUNDER_ADMIN_TOKEN` sebelumnya tidak ada di `.env` (akibatnya rute The Founder
Brain selalu 503); sudah digenerate dan dipasang.

Diverifikasi di produksi:

| Uji | Hasil |
|---|---|
| `/mt5/live` tanpa auth | `401` |
| `/mt5/live` token salah | `401` |
| `/mt5/live` token benar | `200` |
| `/mt5/accounts` tanpa auth | `401` |
| `/portal/data/39353843` tanpa sesi | `401` |
| `/portal/auth` tanpa password | `400` |
| `/portal/auth` password salah | `401` |
| Sesi portal → akun login lain | `403` (uji unit) |

#### ✅ Portal terbuka sejak 16 Okt 2026 — riwayat masalahnya di bawah

**Koreksi atas catatan sebelumnya.** Dokumen ini sempat menyimpulkan "ada
password tersimpan, tapi bukan password terminal" dari balasan `401`. Itu
salah baca: di `/portal/auth` **akun yang tidak ditemukan juga menjawab 401**
— memang disengaja, supaya endpoint ini tidak bisa dipakai memetakan nomor
akun yang valid. Jadi 401 tidak membuktikan apa pun soal isi penyimpanan.

Keadaan sebenarnya, dari inventaris langsung Firestore: koleksi
`founder_mt5_accounts` hanya berisi **satu dokumen**, dan `39353843` bukan
salah satunya. Akunnya belum pernah dibuat. Portal karena itu terkunci untuk
siapa pun — mode gagal yang aman, tapi harus dibereskan sebelum ada investor
yang memakainya.

Record-nya dibuat 16 Okt 2026 lewat `scripts/setup_portal_account.mjs`, dan
portal kini bisa dibuka investor. Prosedur manualnya tetap dicatat di sini
karena akun berikutnya akan melewati jalan yang sama.

Urutannya **dua langkah**, bukan satu. `PUT .../credentials` saja akan gagal
(`Akun MT5 #39353843 tidak ditemukan.`) karena ia hanya memperbarui record
yang sudah ada:

```bash
# 1. Buat recordnya
curl -X POST \
  -H "x-founder-admin-token: <FOUNDER_ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"login":"39353843","server":"TriveInvest-MT5-Live","broker":"Trive Invest","password":"<password-portal>"}' \
  https://terunaconnectbot-164947518133.asia-southeast1.run.app/api/founder/mt5/accounts

# 2. Ganti password kapan pun setelahnya
curl -X PUT \
  -H "x-founder-admin-token: <FOUNDER_ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"password":"<password-portal-baru>"}' \
  https://terunaconnectbot-164947518133.asia-southeast1.run.app/api/founder/mt5/accounts/39353843/credentials
```

Pakai password yang **berbeda** dari password trading MT5 — portal hanya untuk
melihat, tidak perlu memegang kredensial yang bisa menyentuh akun.

### Yang sengaja dibiarkan terbuka — kini dibatasi lajunya (16 Okt 2026)

`/api/gold/*` dan `/chart/snapshot` tetap publik: isinya data pasar, bukan data
akun. Tapi konsekuensi yang dicatat di sini — keduanya bisa dipakai pihak luar
untuk membebani terminal MT5 yang sama dengan akun live — sekarang ditutup
dengan pembatas laju di `src/middlewares/rateLimit.js`:

| Jalur | Batas bawaan | Env override |
|---|---|---|
| `/api/gold/*` | 30 permintaan / menit / IP | `MARKET_DATA_RATE_LIMIT` |
| `/api/founder/chart/snapshot` | 10 permintaan / menit / IP | `CHART_RATE_LIMIT` |

Pemanggil bertoken admin (`x-founder-admin-token`) dan sesi dashboard
dilewatkan. IP klien dibaca dari entri pertama `X-Forwarded-For`, karena di
belakang Cloud Run `req.ip` selalu berisi alamat proxy.

Batasnya **per-instance**, bukan global: saat layanan diskalakan ke N
instance, batas efektifnya N kali lipat. Memadai untuk menahan pemindai dan
skrip berulang; untuk serangan terdistribusi perlu Cloud Armor di depan.

Satu rute lain di berkas yang sama ikut ditutup: `POST /api/gold/scheduler/run`
menyiarkan laporan ke channel Telegram — itu aksi operator, bukan pembacaan
data pasar, tapi selama ini terbuka tanpa penjaga. Sekarang
`requireDashboardAuth`.

---

## Membuka portal investor (16 Okt 2026)

Tujuan: membuat record akun `39353843` dan menyetel password portalnya.
Pekerjaan itu tidak bisa langsung dilakukan — jalur penyimpanan akun masih
menulis data karangan, jadi membuat recordnya sekarang berarti mengabadikan
karangan itu di produksi. Urutan nyatanya jadi: bereskan dulu, baru tulis.

### Yang dikarang dan sudah dihapus

| Tempat | Karangannya | Sekarang |
|---|---|---|
| `mt5Service.validateMt5Credentials()` | Journal log MT5 lengkap: access point `185.97.161.44:443`, ping 18 ms, `Auth: ✅ Authorized` — tanpa koneksi apa pun ke broker. "Valid" = password ≥ 5 karakter | Pemeriksaan lokal apa adanya: hanya menilai password portal sudah diset dan cukup panjang. `logs: []`, status `UNVERIFIED` |
| `mt5Service.saveAccount()` | `pingMs: Math.random()*15+12` disimpan sebagai latency | Ping hanya dari bridge, kalau tidak ada → `null` |
| `getDefaultMt5Accounts()` | Potret akun ter-hardcode: saldo 57287.93, equity 57298.03, margin level 657841.91, posisi SELL `#2533246203`, tick 4348.51/4348.71 — ikut ter-seed ke Firestore dan jadi fallback saat bridge mati | Kerangka identitas saja; semua angka `null` |
| `handleCreateAccount()` | Default `broker: 'RoboForex Ltd'` dan `initialDeposit: 100000.00` | Broker dari konfigurasi akun aktif; deposit tidak ditebak |
| `enrichWithLiveBridge()` | Kegagalan bridge ditelan (`// Graceful fallback`); akun tetap memulangkan angka lama berstatus `CONNECTED` | `BRIDGE_UNREACHABLE` + `liveDataError`, angka dikosongkan |
| Portal `renderAccountDetails()` | `acc.balance \|\| 52362.41`, `equity \|\| 52461.95`, `deposit \|\| 33402.30`, `winRate \|\| 97.58`, `maxDd \|\| 0.82` | Nilai tak diketahui → `—`, plus pita merah saat bridge mati |
| Portal kurva ekuitas | Garis naik ter-hardcode di SVG, dilabeli "Tick-By-Tick", tidak pernah disentuh data | Digambar dari deal nyata; tanpa deal → keadaan kosong |
| Portal tabel deals | `acc.deals \|\| generateSampleDeals()` — dan backend tidak pernah mengirim kolom `deals`, jadi **delapan transaksi karangan selalu tampil** ke investor | Hanya `tradeHistory` dari terminal; kosong → dikatakan kosong |
| `testRobotOnAccount()` | Laporan Strategy Tester karangan (winrate 81–89%, 3.795 trade, gross profit $941.041,54), `status: VERIFIED_ROBUST`, `'100% Real Ticks (9.269.084 Ticks)'`, `'0.24 pips average'` | Ditandai `isSimulated: true` / `SIMULATED_PROJECTION`; klaim pengukuran dihapus; portal menolak menampilkannya. Penggantian penuh menunggu dataset — lihat `performance-dataset-schema.md` |

### Jalur Telegram — gelombang kedua (perlu deploy kedua)

Membersihkan jalur akun membuka masalah yang lebih luas: **Telegram membaca
akun yang sama**, dan di sana nilai cadangan karangan masih utuh. Tidak ada
yang crash (semua pakai `Number(x || 0)`), tapi justru itu masalahnya — angka
kosong tersiar sebagai `$0.00`, dan sebagian kolom punya cadangan karangan.

| Berkas | Yang tersiar ke Telegram | Sekarang |
|---|---|---|
| `notificationService.js` | Rapor harian 23:59: `winRate \|\| 97.58`, saldo `$0.00` saat tak diketahui, dan baris tetap *"Drawdown Status: ✅ Aman Terkendali (< 1.0%)"* tanpa pernah mengukur | `—` untuk yang tak diketahui, baris drawdown dihapus, plus catatan sebab bila bridge mati |
| `telegramBotDispatcher.js` | Kartu "AUDIT KINERJA LIVE": saldo 52461.95, profit 24429.11, win rate 97.6%, modal 28032.84, *"Max Drawdown 0.82% (Sangat Sehat)"*. Inline query: saldo 57287.93, profit 23885.63 `(+71.5%)`, *"Drawdown 0.82% (Institutional Grade)"* | Nilai nyata atau `—`; baris drawdown dan ROI palsu dihapus |
| `channelBillboardService.js` | Papan publik channel, dilabeli *"Real Feed"*: saldo 52362.41, equity 52465.15, profit 23885.63 `(+71.5%)`, win rate 97.58% *(Audit Real Ticks Broker)* | Nilai nyata atau `—`; label "Real Feed" hanya muncul bila datanya memang dari bridge |
| `morningBriefingService.js` | Briefing suara 07:00: harga emas bawaan `$4,300.00` bila feed mati, ekuitas 52400 | Dikatakan "tidak tersedia", naskah suaranya ikut menyesuaikan |
| `profitSharingInvoiceService.js` | `createInvoice()` memulangkan laba **$1.000,00** bila akun tidak ditemukan — menerbitkan tagihan atas angka karangan | Menolak terbit dengan sebab jelas bila laba belum diketahui |
| `riskSentinelService.js` | Audit drawdown memakai `initialDeposit \|\| 50000` sebagai pengganti equity/balance kosong — alarm bisa dipicu angka yang tidak ada | Audit dilewati dengan log bila equity/balance belum diketahui |
| `notificationController.js` | Uji notifikasi mengirim potret akun karangan bila tidak ada akun tersimpan | Identitas saja, angka `null` |

Dijaga oleh `tests/test_telegram_formatters.mjs` (9 uji): tidak crash saat
semua kolom `null`, tidak ada `$0.00` untuk nilai tak diketahui, nol
kemunculan angka karangan lama, sebab spesifik ikut tersiar saat bridge mati,
dan angka nyata tetap tampil apa adanya.

**Yang sudah berjalan normal di produksi** (revisi pertama, dicek lewat Cloud
Logging): penjadwal GoldReport mengirim ke chat `-5568396155` tiap jam tanpa
putus — 09:00, 10:00, 11:00, 12:00, 13:00 WIB semuanya `Pesan berhasil
dikirim`. Nol entri `ERROR` sejak deploy. Jalur itu memang tidak menyentuh
angka akun.

### Kredensial portal

- Password portal kini disimpan sebagai **hash scrypt bergaram**
  (`passwordHash`), bukan plaintext. Dokumen warisan ber-plaintext masih bisa
  login dan ter-migrasi otomatis saat penyimpanan berikutnya; kolom
  `password` lamanya dihapus eksplisit dari Firestore (merge tidak
  menghapusnya sendiri).
- `GET /mt5/accounts` dan `/portal/data/:login` dulu mengirim dokumen akun
  **utuh** ke browser — termasuk password portal, dan untuk akun fallback,
  password trading dari environment. Sekarang lewat `sanitizeAccountForClient()`.
- Form "ganti password" di dashboard tidak lagi mengisi ulang kolom password
  dari server (nilainya memang sudah tidak ada); kolomnya kosong dengan
  keterangan sudah-diset / belum.
- `/portal/auth`: percobaan ke akun yang tidak ada kini ikut membayar biaya
  scrypt, supaya selisih waktu tidak membocorkan nomor akun yang valid.
- `POST /portal/invoice/create` (dulu terbuka) → `requireDashboardAuth`.
  `POST /portal/invoice/confirm` (dulu terbuka) → wajib sesi portal **dan**
  invoice harus milik login di sesi itu.

### Terverifikasi di produksi, 16 Okt 2026

Seluruh perubahan di atas sudah ter-deploy dan diuji dari internet. 22 uji
lulus, nol gagal:

| Uji | Hasil |
|---|---|
| `/mt5/live` tanpa token / token salah / token benar | `401` / `401` / `200`, akun `39353843`, `connected:true` |
| `/mt5/accounts` memuat kolom kredensial | tidak ada (`password` & `passwordHash` tersaring) |
| `/portal/auth` tanpa password / salah / benar | `400` / `401` / `200` + cookie sesi |
| Sesi portal → akun login lain | `403` |
| `/portal/data` tanpa sesi | `401` |
| `POST /gold/scheduler/run` tanpa auth | `401` |
| `POST /portal/invoice/create` tanpa auth | `401` |
| `POST /portal/invoice/confirm` tanpa sesi | `401` |
| Rate limit chart | `429` pada permintaan ke-11, `Retry-After: 60` |
| Token admin vs rate limit | lolos (`200`) |
| Halaman portal memuat `52,362.41` / `generateSampleDeals()` / kurva hardcode | tidak lagi |
| Halaman performa | berlabel *"no backtest has been run"* |

Isi portal untuk `39353843`, seluruhnya dari terminal: broker Trive Invest,
server `TriveInvest-MT5-Live`, leverage 1:400, ping 17 ms, `isLiveBridge:true`,
`journalLogs` kosong, nol posisi terbuka, nol deal.

---

## Sinyal XAUUSD: dari laporan per jam ke gerbang konfluensi (16 Okt 2026)

Penjadwal dulu mengirim laporan **tiap jam tanpa syarat** — 17 pesan per hari
kerja, sebagian besar tidak bisa dieksekusi. Sekarang yang terjadi tiap slot
adalah evaluasi, dan pesan hanya keluar bila setupnya layak.

| Aspek | Dulu | Sekarang |
|---|---|---|
| Jarak evaluasi | 1 jam | **15 menit** (`:00/:15/:30/:45`), 68 evaluasi/hari |
| Dasar skor | Bar berjalan ikut dinilai | **Bar tertutup saja** |
| Syarat kirim | Tidak ada | M15+H1+H4 sepakat, `\|skor\| >= 5` |
| Sumber harga | Non-live cukup diberi pita merah | Wajib `MT5_LIVE`, selain itu ditolak |
| Berita | Tidak diperiksa | Ditahan ±15 menit sekitar agenda high-impact |
| Pengulangan | — | Satu sinyal per setup |

**Kenapa 15 menit dan bukan tiap menit.** Bridge menarik candle dengan
`copy_rates_from_pos(symbol, tf, 0, count)` — posisi `0` adalah bar yang
belum tutup. Skor di atasnya bergoyang selama bar itu hidup: menit ke-7 bisa
menyentuh ambang lalu ditutup di bawahnya. Sinyalnya telanjur terkirim, dan
aturan satu-sinyal-per-setup justru mengunci setup itu sampai stop/target
tersentuh. Jadi evaluasi lebih sering tanpa bar tertutup bukan "lebih
responsif", melainkan "lebih sering salah". Harga entry tetap tick live.

Evaluasi penuh terukur **0,3–0,6 detik** (3×400 bar) — 68 evaluasi sehari
hanya ~20 detik kerja. Narasi AI tetap dipanggil hanya setelah gerbang lolos.

## Perbaikan kejujuran & keandalan gelombang ketiga (16 Okt 2026)

| Tempat | Masalah | Sekarang |
|---|---|---|
| `economicNewsService.js` | Kalender kosong **atau gagal ditarik** diisi lima agenda ter-hardcode (NFP 165K, FOMC 5,25%, CPI 0,2%) berlabel *"Institutional Macro Reference"* | Fallback dihapus. Kosong dikatakan kosong, gagal dikatakan gagal berikut sebabnya (`feedStatus`, `feedError`) |
| `getVolatilityShieldStatus()` | Feed mati tetap memulangkan `isSafeForTrading: true` + *"KONDISI PASAR AMAN"* — klaim aman dibuat justru saat tidak ada yang diketahui | Keadaan ketiga: `isSafeForTrading: null`, `shieldMode: 'UNKNOWN'`. Lima tempat tampilan kini lewat `formatShieldLabel()` |
| `morningBriefingService.js` | `e.impact === 'HIGH'` — Forex Factory menulis `'High'`, jadi daftarnya **selalu** kosong dan briefing tiap pagi berkata "tidak ada rilis berdampak ekstrem", termasuk hari NFP | Pakai `isHighImpact` yang sudah dihitung |
| `riskSentinelService.js` | Penanda "rapor sudah terkirim" hanya di `Map` memori dan ditulis **setelah** pengiriman. Restart di menit 23:59 → rapor ganda; restart melewati jendela → rapor hilang | Penanda di Firestore, **diklaim sebelum** jalan, dilepas bila gagal |
| `riskSentinelService.js` | Rapor 23:59 & briefing 07:00 bersarang di `if (status === 'CONNECTED')` — bridge putus berarti sunyi total, padahal formatter-nya sudah bisa menulis `—` | Dipindah keluar; audit risiko saja yang tetap butuh `CONNECTED` |
| `cronRoutes.js` | Memanggil pengiriman langsung. Cloud Scheduler API ternyata **belum pernah diaktifkan** di proyek ini, jadi rutenya tak pernah dipanggil — dan bila kelak diaktifkan akan bertabrakan dengan loop internal | Lewat `runDailyReportOnce()` / `runMorningBriefingOnce()`; penanda harian dibagi dengan loop |
| `/api/gold/news` | 87 detik tanpa batas waktu; pemanggil mengira endpoint mati | `?narrative=false` (<1 detik) + batas waktu `GOLD_NEWS_TIMEOUT_MS` (default 120 s) |

Dijaga oleh `npm run test:news-guard` (7 uji) dan `npm run test:daily-once`
(5 uji), termasuk uji yang memastikan angka karangan tidak bisa hidup lagi
sebagai kode dan uji dua pemicu berbarengan tetap menghasilkan satu kiriman.

---

## Akun kedua `39362052`: order manual Telegram + AI (Des 2026)

Akun `39353843` tetap AI-only dan jalurnya tidak berubah. Akun `39362052`
(TriveInvest-MT5-Live) menerima order manual dari grup Telegram
`39362052-Triveinvest-MT5-Live` (`-5363451035`) **dan** eksekusi AI.

### Kenapa bridge kedua, bukan satu bridge dua akun

Satu terminal MT5 hanya bisa login satu akun, dan bridge me-login-kan
terminalnya ke akun di env pada **setiap** panggilan. Login akun kedua di
terminal akun utama akan dipindah balik ke `39353843` pada tick berikutnya.
Jadi akun kedua punya:

| | Akun utama | Akun kedua |
|---|---|---|
| Terminal | instalasi yang sudah ada | instalasi Trive MT5 **kedua** (folder lain) |
| Folder | `C:\TheFounderQuantBridge` | `C:\TheFounderQuantBridgeAcc2` |
| Proses | `mt5_fastapi_bridge.py`, port 8000 | `mt5_bridge_server.py`, port 8001 |
| Task | `TheFounderQuantBridge` | `TheFounderQuantBridgeAcc2` |
| URL | `https://bridge.syordsitanala.com/` | `https://bridge.syordsitanala.com/acc2/` |
| Env VPS | `MT5_*` | `MT5_ACC2_*` (dipetakan di Python, bukan di `.bat`) |
| Kill-switch | `founder_risk_killswitch/master` | `founder_risk_killswitch/master__acct_39362052` |

`mt5_bridge_server.py` mengimpor app bridge terkunci apa adanya lalu
menambah rute `/api/mt5/manual/*` (preview, commit, status, cancel) yang
dijaga `X-Bridge-Token` **dan** tanda tangan HMAC (jendela 30 detik, nonce
sekali pakai). Ia menolak start bila profil menunjuk terminal, login, atau
port milik akun utama.

### Memasang di VPS

```powershell
# lokal: generate (token & rahasia dari .env; password TIDAK ikut)
powershell -ExecutionPolicy Bypass -File scripts\build_vps_bootstrap_acc2.ps1
# VPS, PowerShell Administrator:
powershell -ExecutionPolicy Bypass -File C:\vps_bootstrap_acc2.ps1
```

Skrip mencari terminal yang sedang login `39362052` (terminal akun utama
dilewati), meminta password master lewat `Read-Host -AsSecureString`,
memverifikasi login lewat jalur bridge, memasang task, lalu menambah route
`/acc2` di Caddy. Caddyfile dicadangkan, divalidasi, restart hanya di luar
menit cron (:13–:02), dan **dikembalikan otomatis** bila bridge akun utama
tidak menjawab benar sesudahnya.

**Terpasang 9 Des 2026 23:22 WIB.** Terminal akun kedua
`C:\MT5_Account2\terminal64.exe` (salinan folder `C:\Program Files\MetaTrader 5`;
build generik MetaQuotes, jadi server Trive dicari lewat File > Open an
Account > "Trive"). Cadangan Caddyfile lama:
`C:\Caddy\Caddyfile.bak-20261209-232203`. Cloud Run tersambung di revisi
`terunaconnectbot-00055-xrg` (env `MT5_ACC2_BRIDGE_URL/TOKEN/MANUAL_HMAC_SECRET`);
AI dan order manual akun kedua masih dry-run.

Dua bug skrip yang muncul saat pemasangan dan sudah diperbaiki:
`[TimeSpan]::MaxValue` sebagai durasi pengulangan task ditolak Task Scheduler
Server 2022 (`0x80041318`, kini `New-TimeSpan -Days 3650`, juga di
`setup_bridge_autostart.ps1` akun utama), dan log info Caddy di stderr menjadi
`NativeCommandError` di PowerShell 5.1 (kini lewat `Invoke-Native`, exit code
yang menentukan). Langkah 7 kini dilewati bila task & bridge sudah sehat, jadi
skrip aman dijalankan ulang. Saat memandu lewat RDP, beri perintah **satu
baris** — paste banyak baris sekaligus pernah tereksekusi terbalik.

### Pemakaian di grup

```
/o xau sell limit 3788 sl 3791 tp 3732
/o xau 3788 sl 3791 tp 3732          (arah & tipe ditebak dari harga live)
/o xau sell now sl 3775.5 tp 3740    (market)
opsi: r0.5 · $50 · lot 0.2 · gtc     reply /o ke pesan sinyal juga bisa
/orders                              posisi & pending akun kedua
```

`/o` saja (tanpa argumen) membalas **tutorial open posisi**
(`buildOrderTutorial` di `manualOrderCard.js`): format, lima contoh siap salin
yang dihitung dari harga XAUUSD live saat itu (sell/buy limit, buy/sell stop,
market), opsi risiko/lot/gtc, alur tombol, dan tanda mode DRY-RUN/LIVE. Setiap
contoh diuji ulang lewat parser asli (`tests/test_manual_order_tutorial.mjs`).

Bot membalas kartu (lot, risiko $/%, R:R, heat termasuk pending, margin,
rugi harian). Tombol Kirim hanya untuk pembuat kartu, berlaku 90 detik;
peringatan (mis. SL < 15× spread) butuh tombol "saya paham". Balas kartu
dengan `sl 3792` / `lot 0.2` / `now` untuk mengubahnya.

Flag (Cloud Run): `MT5_ACC2_MANUAL_TRADING_ENABLED`, `MT5_ACC2_MANUAL_DRY_RUN`,
`MT5_ACC2_AUTO_EXECUTION_ENABLED`, `MT5_ACC2_AUTO_EXECUTION_DRY_RUN`. Kirim
LIVE ditolak bila `TELEGRAM_WEBHOOK_SECRET` belum terpasang.

`MT5_ACC2_AUTO_EXECUTION_SYMBOLS` (12 Des 2026: `NAS100`) membatasi simbol yang
boleh dibuka AI di akun kedua; sinyal lain dilewati sebelum menyentuh bridge dan
tidak dikabarkan ke grup akun kedua. Kosong = semua simbol. Order manual tidak
dibatasi (semua instrumen). Catatan: dengan modal $10.000, lot minimum NQ20R 0.10
pada SL sinyal M15 (±200–260 poin) berisiko 4–5%, di atas plafon RiskKernel
terkunci 2,5%, jadi sebagian besar sinyal NAS100 akan ditolak
`MIN_LOT_EXCEEDS_HARD_CEILING` sampai SL ≤ ±125 poin atau ekuitas lebih besar.

Uji: `node tests/test_secondary_account_manual_orders.mjs` (Node, termasuk
integrasi HTTP ke bridge Python palsu bila `BRIDGE_TEST_PYTHON` punya
fastapi) dan `python tests/test_mt5_manual_order.py` (mesin order, terminal
MT5 palsu).

---

## Perintah grup per akun, `/analisa` khusus admin, Event Brief & rekap makro (9 Des 2026)

Pemicu: di grup *The Founder Investor - FOREX* (`-1005775570342`) keempat
perintah admin grup sampai ke bot tapi balasannya rusak — `/stats` ditolak
Telegram (`BUTTON_TYPE_INVALID`: tombol `web_app` hanya sah di chat pribadi),
`/briefing` tidak menyebut FOMC, dan `/analisa <pertanyaan>` jatuh ke chat
bebas AI tanpa angka pasar lalu hilang karena caption foto > 1024 karakter.
Log error axios juga mencetak token bot utuh ke Cloud Logging (30 Nov, 2 Des,
9 Des) — logger kini menyaringnya; token lama tetap perlu di-revoke.

| Perintah | Perilaku |
|---|---|
| `/help` | Isi mengikuti tempat: grup (tanpa janji chat bebas), akun grup, admin |
| `/stats` | Akun milik chat: grup akun kedua → `#39362052`, lainnya → `#39353843`; tombol URL di grup |
| `/briefing` | Equity akun milik chat + rilis high-impact 24 jam + jam jeda entri; 1×/15 menit per grup |
| `/kalender` | Rilis high-impact minggu ini (WIB) + jendela jeda ±15 menit |
| `/analisa [tanya]` | Admin whitelist bot atau admin/pembuat grup. FOMC/CPI/NFP → Event Brief; level/tren → kartu teknikal (chat admin) atau gambaran pasar (grup lain) |
| `/technical`, `/dxy` | Admin, dan hanya di chat pribadi/grup admin (memuat nama indikator) |

- **Audiens ditentukan chat, bukan penanya** (`src/config/chatAccounts.js`):
  admin yang bertanya di grup investor tetap mendapat versi tanpa resep.
- **Event Brief** (`eventBriefService.js`): kalender Forex Factory, harga &
  spread live, range hari ini vs normal 20 hari, zona atas/bawah, reaksi
  rilis lalu (FOMC: jadwal resmi The Fed di `macroEventHistory.js` + candle
  H4/D1 broker), narasi AI yang dicek `numberGuard.js` — angka atau jam di
  luar paket data → narasi dibuang, kartu tetap dikirim.
- **Rekap pasca-rilis** (`macroEventRecapService.js`, tick cron): FOMC, CPI,
  NFP, 30 menit setelah rilis terakhir klaster (FOMC 02:00+02:30 → 03:00 WIB),
  maks. 3 jam; ke grup admin + grup investor, baris akun per chat. Rekap yang
  terkirim 22:00–05:59 WIB masuk tanpa bunyi (`disable_notification`). Feed
  tidak memuat angka aktual, jadi rekap tidak menyebutnya. Klaim Firestore
  `founder_macro_event_recaps/{klaster}` mencegah kirim ganda.
- **Cadangan kalender** Firestore `founder_macro_calendar/forexfactory_thisweek`
  dipakai hanya saat feed gagal (mis. 429) dan cache memori kosong; salinan
  minggu lalu ditolak.
- **Laporan P/L ke grup investor dibuka lagi** (keputusan 9 Des 2026):
  `DESK_PERF_GOLD_CHAT_ID=-5568396155;-1004442843454`,
  `DESK_PERF_FOREX_CHAT_ID=-5568396155;-1005775570342`.
- **Menu "/" bot** dipasang per cakupan lewat
  `node --env-file=.env scripts/sync_telegram_commands.mjs` (8 cakupan: default,
  chat pribadi, semua grup, admin semua grup, grup admin, grup akun kedua +
  adminnya, chat pribadi admin). Tidak butuh deploy; jalankan ulang bila daftar
  perintah berubah (`--dry-run` untuk melihat saja).
- Env opsional: `MACRO_RECAP_ENABLED`, `MACRO_RECAP_EVENT_TYPES` (default
  `FOMC;CPI;NFP`), `MACRO_RECAP_CHAT_IDS`, `TELEGRAM_SIGNAL_BOT_USERNAME`.
- Test: `node tests/test_group_commands_event_brief.mjs`,
  `node tests/test_macro_event_recap.mjs`, `node tests/test_log_redaction.mjs`.
  Smoke test lokal pakai `node --env-file=.env` (sourcing bash merusak daftar
  `;`), dan jangan terlalu sering menarik feed Forex Factory dari satu IP.

---

## `/stats` selalu live, tanpa angka karangan (12 Des 2026)

Keputusan user: `/stats` untuk semua akun menembak MT5 saat itu juga dan
tidak pernah menampilkan data dummy atau angka karangan.

- **`/stats` akun utama** dulu lewat `getLiveBrokerData()`: cache 2 detik,
  dan bila bridge gagal diam-diam mengembalikan cache lama yang tetap ditandai
  live. Sekarang lewat `fetchLiveBrokerDataStrict()`: tanpa cache, gagal =
  error. Akun kedua sudah `getLive({ force: true })`.
- **Isi kartu** (`src/services/liveAccountStats.js`):
  - saldo, ekuitas, P/L posisi berjalan
  - P/L transaksi tertutup = Σ profit + swap + komisi deal keluar. Bila daftar
    deal bridge terpotong (>50), pakai `netProfit` bridge dan disebut "belum
    termasuk swap/komisi".
  - win rate beserta jumlah profit/rugi/impas, dan jam data diambil (WIB)
  - akun di payload harus sama dengan akun milik chat, dan terminal yang
    `connected:false` ditolak
- **"Modal Awal" dan ROI dihapus.** Bridge tidak membaca setoran dari MT5:
  `initialDeposit` = saldo − profit tertutup, dihitung di `mt5_bridge.py`
  (terkunci). Akibatnya akun #39353843 tampil $9.999. Semua deal keluarnya
  bersih tanpa swap atau komisi, jadi selisih $1 itu tidak bisa dijelaskan
  dari data yang dikirim bridge.
- **Rekap harian/mingguan akun utama** (`mt5OrderMonitorService`):
  - Dulu, bila bridge error, rekap memakai cache lama, dan field yang kosong
    diisi $10,000 karangan. Sekarang rekap DIBATALKAN dan hanya dicatat di log
    (`MT5_LIVE_UNAVAILABLE`).
  - Fallback 10000 dan baris "Modal Awal → Saldo" dihapus.
- **Self-heal webhook** di `/cron/tick` (`ensureTelegramWebhooks`). Revoke token
  menghapus webhook, dan auto-register saat boot bisa timeout karena CPU
  di-throttle (12 Des: bot sinyal gagal daftar). Tiap tick, webhook didaftar
  ulang bila:
  - url kosong
  - url bukan target resmi
  - Telegram menerima 401 dari kita dalam 30 menit terakhir

  Hanya jalan di Cloud Run (`K_SERVICE`).
- Test: `node tests/test_live_stats_no_fabrication.mjs` (30 uji).

### `scripts/mt5_bridge.py` diubah atas izin user (12 Des 2026)

Berkas ini terkunci. User menyetujui ("gas ubah") tiga perubahan berikut:

1. **Riwayat deal sampai besok** (`date_to = now + 1 hari`). Waktu deal
   tercatat dalam jam server broker (EET), sedangkan batas lama memakai jam VPS.
   Akibatnya deal yang baru ditutup tidak terbaca selama 2–3 jam.
2. **Modal asli dari MT5** (`summarize_funding`). Field baru:
   - `totalDeposits`, `totalWithdrawals`, `netDeposits`, dari deal
     `DEAL_TYPE_BALANCE`
   - `tradingNetPnl`, dari semua deal BUY/SELL termasuk komisi entry
   - `nonTradeAdjustments` (charge, koreksi, dll.; kredit tidak dihitung)
   - `balanceOperationsCount`

   `initialDeposit` kini = `netDeposits`, bukan saldo − profit. Bila setoran
   tidak ditemukan atau riwayat tidak terbaca, nilainya `None`, bukan 0.
3. **Tanpa angka contoh** saat `terminal_info` kosong (dulu `connected:true`,
   ping 18, build 6075). Sekarang `None`.

Field lama (`netProfit`, `winRate`, `closedTradesCount`, `deals`) tidak
berubah artinya.

Bot membaca field baru bila ada (bridge lama tetap didukung):

- kartu `/stats` menampilkan "Modal (setoran bersih)", "Total P/L" (= equity −
  setoran bersih, beserta %), P/L tertutup dari `tradingNetPnl`, dan biaya
  non-trading
- bila saldo ≠ setoran bersih + P/L trading + biaya, selisihnya disebut
- rekap mingguan kembali menampilkan pertumbuhan terhadap setoran bersih

**Update di VPS** (kedua bridge memakai berkas yang sama; akun kedua lewat
`mt5_fastapi_bridge` → `mt5_bridge`):

```powershell
node scripts/build_vps_update_bridge_history.mjs   # di laptop -> scripts/vps_update_bridge_history.ps1
powershell -ExecutionPolicy Bypass -File C:\TheFounderQuantBridge\vps_update_bridge_history.ps1   # di VPS, PowerShell Administrator
```

Urutan skrip:

1. cek akun & posisi kedua bridge
2. staging + SHA256
3. tunggu menit aman
4. per bridge: backup `backup_<stamp>`, pasang, restart, verifikasi (akun benar
   dan field baru ada). Bila gagal, rollback otomatis.

Akun utama dikerjakan lebih dulu; bila gagal, akun kedua tidak disentuh.

Test: `python tests/test_mt5_bridge_funding.py` (6 uji). Skrip lolos parse
PowerShell 5.1, base64-nya cocok SHA256, dan ASCII murni.

**Status: terpasang di kedua bridge (13 Des 2026).** User menjalankan skrip di
VPS. Kedua bridge lolos verifikasi; backup ada di `backup_20261212-235839` di
masing-masing folder. Hasil cek dari luar lewat Caddy:

- Akun utama: setoran 10.000, penarikan 0, setoran bersih 10.000, P/L trading
  −109,06, non-trading 0, saldo 9.890,94, 14 transaksi tertutup. Saldo sama
  persis dengan setoran bersih + P/L trading (selisih 0).
- Selisih $1 yang dulu tidak terjelaskan sudah terjawab. Profit + swap + komisi
  14 deal penutupan berjumlah −108,06, sedangkan P/L semua deal BUY/SELL
  −109,06. Ada biaya $1 (komisi/fee) yang tidak tercatat di deal penutupan.
  Itu sebabnya bridge lama menghitung modal $9.999.
- Akun kedua: setoran bersih 10.000, belum ada transaksi.
- Kedua bridge: `connected=true`, ping 17–18 ms, build terminal 6380. Ini angka
  asli; angka contoh lama 6075.
- Portal investor membaca `initialDeposit`, jadi mestinya langsung menampilkan
  $10.000 (belum dilihat langsung di browser).
- Bot membaca field baru sejak revisi `00062-zwk` (commit `8b53658`, deploy
  13 Des 2026 01:28 WIB, setelan dan env tidak berubah). Kartu `/stats` akun
  utama dari kode ini, dirender lokal dengan data live 13 Des, menulis Modal
  $10.000, Total P/L −$109,06 (−1,09%), dan P/L tertutup −$109,06. Revisi
  `00061` sebelumnya masih menulis −$108,06 karena hanya menjumlah deal
  penutupan.
- Bersihkan sekitar 17 Des bila tidak ada masalah: kedua folder
  `backup_20261212-235839` dan `C:\TheFounderQuantBridge\vps_update_bridge_history.ps1`.
  Folder staging di `%TEMP%` sudah dihapus otomatis oleh skrip.

---

## Rujukan cepat

- Akun: `39353843` @ `TriveInvest-MT5-Live` (Trive Invest), simbol emas
  `XAUUSD.GK`.
- Akun kedua: `39362052` @ `TriveInvest-MT5-Live`, bridge `/acc2`, grup
  `-5363451035`.
- Kredensial **hanya** dari env var — tidak pernah jadi literal/fallback di
  kode, termasuk `.env.example` yang hanya berisi kunci kosong.
- Workdir VPS: `C:\TheFounderQuantBridge`, Python `C:\Python311\python.exe`,
  log `C:\TheFounderQuantBridge\logs\bridge.log`.
- VM GCP lama masih ada; baru boleh dimatikan setelah langkah 11 lulus.
