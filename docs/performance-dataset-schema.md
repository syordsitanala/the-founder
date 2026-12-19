# Skema Dataset Performa — The Founder

Dokumen ini menutup satu butir PRD yang masih terbuka
(`docs/founder-ai-hub-prd.md` → *Next data integrations*): **"Connect
immutable backtest datasets"**, beserta kriteria suksesnya — *"No performance
figure is presented as verified without dataset metadata."*

Terakhir diperbarui: **16 Oktober 2026**

---

## Keadaan sekarang, apa adanya

| Permukaan | Angka yang tampil | Asalnya |
|---|---|---|
| `/founder/performance` | Net return +31,2% / +24,8%, PF 2,14 / 1,85, Sharpe 2,05 / 1,92 | **Tidak ada.** Angka placeholder yang ditulis langsung di HTML |
| Dashboard `/founder/terminal` → Audit | Winrate 81,58–89,42%, PF 1,20–1,38, 3.795 trade, gross profit $941.041,54 | `testRobotOnAccount()` — dihitung dari kategori robot, bukan dari backtest |
| Portal investor | — | Sejak 16 Okt sengaja dikosongkan sampai ada dataset |

Dua yang pertama **bukan hasil pengujian**. Tidak ada mesin tester yang pernah
dijalankan, tidak ada tick yang pernah diproses. Per 16 Okt 2026 keduanya
sudah diberi label:

- halaman performa: *"Placeholder — no backtest has been run."*
- keluaran `testRobotOnAccount()`: `isSimulated: true`,
  `dataSource: 'SIMULATED_PROJECTION'`, dan `auditSummary.status` berubah dari
  `VERIFIED_ROBUST` menjadi `SIMULATED_PROJECTION`. Klaim `tickQuality: '100%
  Real Ticks (9.269.084 Ticks diproses tanpa gap)'` dan
  `executionSlippage: '0.24 pips average'` dihapus — keduanya mengaku
  pengukuran.

Portal investor menolak menampilkan report yang bertanda `isSimulated`.

---

## Bentuk dataset yang diterima

Satu berkas JSON per robot per pengujian, disimpan di
`data/performance/<robot-slug>__<test-id>.json`. Sekali ditulis, jangan
disunting — koreksi dilakukan dengan menerbitkan berkas baru ber-`testId`
baru, supaya angka yang pernah dipublikasikan tetap bisa ditelusuri.

```json
{
  "schemaVersion": 1,
  "testId": "gold-momentum-2026Q3-m15",
  "robotSlug": "gold-momentum",

  "provenance": {
    "engine": "MetaTrader 5 Strategy Tester",
    "engineBuild": "4885",
    "modelingMode": "Every tick based on real ticks",
    "historyQualityPercent": 99.9,
    "dataSource": "Trive Invest — XAUUSD.GK tick history",
    "reportExportedAt": "2026-09-30T14:02:11Z",
    "reportFileSha256": "…",
    "runBy": "Syord Sitanala"
  },

  "conditions": {
    "symbol": "XAUUSD.GK",
    "timeframe": "M15",
    "periodStart": "2025-01-01",
    "periodEnd": "2026-01-01",
    "initialDeposit": 10000.00,
    "currency": "USD",
    "leverage": "1:500",
    "spreadModel": "current",
    "commissionPerLot": 7.00,
    "slippagePoints": 0
  },

  "results": {
    "netProfit": 3120.44,
    "grossProfit": 8840.12,
    "grossLoss": -5719.68,
    "profitFactor": 1.55,
    "expectedPayoff": 31.84,
    "recoveryFactor": 2.11,
    "sharpeRatio": 1.42,
    "totalTrades": 98,
    "profitTrades": 70,
    "lossTrades": 28,
    "maxBalanceDrawdown": 780.12,
    "maxBalanceDrawdownPercent": 7.8,
    "maxEquityDrawdown": 912.40,
    "maxEquityDrawdownPercent": 8.6,
    "largestProfitTrade": 412.00,
    "largestLossTrade": -268.50
  },

  "equityCurve": [
    { "t": "2025-01-03T10:15:00Z", "equity": 10042.10 },
    { "t": "2025-01-06T08:45:00Z", "equity": 10118.55 }
  ],

  "disclosure": {
    "isLive": false,
    "kind": "BACKTEST",
    "notes": "Tanpa periode forward test. Spread historis broker tidak tersedia; dipakai spread berjalan."
  }
}
```

### Aturan yang dipegang pembaca data

1. **Tanpa blok `provenance` yang lengkap, angka tidak ditampilkan.** Bukan
   ditampilkan dengan tanda tanya — tidak ditampilkan.
2. `kind` wajib salah satu dari `BACKTEST`, `FORWARD_TEST`, `LIVE`. Label
   itu ikut tampil di samping angkanya, selalu.
3. `equityCurve` opsional. Bila ada, kurva digambar dari titik-titik itu;
   bila tidak, kartu tampil tanpa kurva — bukan dengan kurva contoh.
4. Nilai yang tidak diketahui ditulis `null`, bukan 0 dan bukan ditebak.

---

## Yang saya butuhkan dari Anda untuk menutup butir PRD ini

Tanpa bahan di bawah, yang bisa saya kerjakan hanya kerangkanya; angkanya
harus datang dari pengujian yang benar-benar dijalankan.

| # | Bahan | Bentuk | Dipakai untuk |
|---|---|---|---|
| 1 | Laporan Strategy Tester per robot | HTML/XLSX hasil *Save Report* dari MT5, atau screenshot penuh | Mengisi `results` + `provenance` |
| 2 | Parameter pengujian | Simbol, timeframe, periode, deposit awal, spread/komisi | Mengisi `conditions` |
| 3 | Kurva ekuitas | CSV `waktu,equity`, atau laporan yang memuat grafiknya | `equityCurve` |
| 4 | Spesifikasi robot yang disetujui | Teks: strategi, entry, exit, recovery, batas risiko | Mengganti record ilustratif di `data/founder_robots.json` |
| 5 | Keputusan publikasi | Robot mana yang boleh tampil publik, mana yang internal | Menentukan isi `/founder/robots` dan `/founder/performance` |

Begitu nomor 1–3 ada untuk satu robot saja, saya bisa:

- menulis pembaca dataset + render halaman performa dari berkas, bukan dari HTML statis;
- mengganti `testRobotOnAccount()` dari penghasil angka jadi pembaca dataset,
  sehingga "Audit" di dashboard menampilkan pengujian yang nyata;
- menyalakan kembali Profit Factor di portal investor (sekarang sengaja `—`).

## Butir PRD lain yang masih terbuka

- **Authenticated conversation persistence and user isolation** — belum.
- **Tenant-scoped Firestore collections + administration roles** — belum;
  wajib sebelum advisor kedua di-onboard.
- **Simulator** — PRD sendiri menahannya sampai batas pengungkapan strategi
  dan lisensi data pasar disepakati.
