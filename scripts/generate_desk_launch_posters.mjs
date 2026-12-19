import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const chromeCandidates = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const chromePath = chromeCandidates.find((p) => fs.existsSync(p));
if (!chromePath) {
  throw new Error('Browser Chrome/Edge tidak ditemukan.');
}

const outDir = path.join(rootDir, 'public', 'tenants', 'founder', 'images', 'announcements');
// Nama bot sinyal di kaki poster: username dari env, tidak ditulis mati.
const SIGNAL_BOT_HANDLE = process.env.TELEGRAM_SIGNAL_BOT_USERNAME
  ? `@${String(process.env.TELEGRAM_SIGNAL_BOT_USERNAME).replace(/^@/, '')}`
  : 'TheFounderAI';
fs.mkdirSync(outDir, { recursive: true });

const html = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap');

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    body {
      background: #020617;
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
      color: #f8fafc;
      display: flex;
      flex-direction: column;
      gap: 40px;
      padding: 20px;
    }

    .poster {
      width: 1080px;
      height: 1350px;
      position: relative;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 62px 64px 54px 64px;
      border: 1px solid rgba(148, 163, 184, 0.18);
    }

    .poster-gold {
      background:
        radial-gradient(circle at 88% 12%, rgba(245, 158, 11, 0.24) 0%, rgba(245, 158, 11, 0) 46%),
        radial-gradient(circle at 12% 86%, rgba(56, 189, 248, 0.22) 0%, rgba(56, 189, 248, 0) 48%),
        linear-gradient(155deg, #050b14 0%, #0a1628 52%, #040911 100%);
    }

    .poster-fx {
      background:
        radial-gradient(circle at 88% 12%, rgba(16, 185, 129, 0.24) 0%, rgba(16, 185, 129, 0) 46%),
        radial-gradient(circle at 12% 86%, rgba(99, 102, 241, 0.22) 0%, rgba(99, 102, 241, 0) 48%),
        linear-gradient(155deg, #040d12 0%, #081c26 52%, #040a10 100%);
    }

    .grid-bg {
      position: absolute;
      inset: 0;
      background-image:
        linear-gradient(rgba(148, 163, 184, 0.055) 1px, transparent 1px),
        linear-gradient(90deg, rgba(148, 163, 184, 0.055) 1px, transparent 1px);
      background-size: 36px 36px;
      pointer-events: none;
    }

    .corner-accent {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 6px;
    }
    .poster-gold .corner-accent {
      background: linear-gradient(90deg, #f59e0b 0%, #fbbf24 45%, #38bdf8 100%);
    }
    .poster-fx .corner-accent {
      background: linear-gradient(90deg, #10b981 0%, #34d399 45%, #6366f1 100%);
    }

    .z2 {
      position: relative;
      z-index: 2;
    }

    /* TOP BAR */
    .top-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .brand-badge {
      display: inline-flex;
      align-items: center;
      gap: 12px;
      padding: 11px 20px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.78);
      border: 1px solid rgba(148, 163, 184, 0.26);
      font-size: 14px;
      font-weight: 800;
      letter-spacing: 0.13em;
      text-transform: uppercase;
      color: #e2e8f0;
    }

    .live-dot {
      width: 11px;
      height: 11px;
      border-radius: 50%;
      background: #10b981;
      box-shadow: 0 0 14px #10b981;
    }

    .status-pill {
      font-family: 'JetBrains Mono', monospace;
      font-size: 14px;
      font-weight: 700;
      padding: 10px 18px;
      border-radius: 10px;
      background: rgba(16, 185, 129, 0.14);
      border: 1px solid rgba(16, 185, 129, 0.48);
      color: #34d399;
      letter-spacing: 0.06em;
    }

    /* HERO */
    .eyebrow {
      font-family: 'JetBrains Mono', monospace;
      font-size: 15px;
      font-weight: 700;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      margin-bottom: 14px;
    }
    .poster-gold .eyebrow { color: #fbbf24; }
    .poster-fx .eyebrow { color: #34d399; }

    .hero-title {
      font-size: 58px;
      font-weight: 800;
      line-height: 1.09;
      letter-spacing: -0.025em;
      color: #ffffff;
      margin-bottom: 18px;
    }

    .grad-gold {
      background: linear-gradient(90deg, #fde68a 0%, #f59e0b 45%, #38bdf8 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }

    .grad-fx {
      background: linear-gradient(90deg, #6ee7b7 0%, #10b981 48%, #818cf8 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }

    .hero-sub {
      font-size: 20px;
      line-height: 1.52;
      color: #cbd5e1;
      max-width: 920px;
    }

    /* INSTRUMENT CARDS */
    .dual-cards {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 22px;
    }

    .inst-card {
      background: rgba(15, 23, 42, 0.80);
      border-radius: 20px;
      padding: 26px 28px;
      border: 1px solid rgba(148, 163, 184, 0.22);
      position: relative;
      overflow: hidden;
    }

    .inst-card.gold-c {
      border-top: 4px solid #f59e0b;
      box-shadow: 0 18px 40px -20px rgba(245, 158, 11, 0.35);
    }

    .inst-card.nas-c {
      border-top: 4px solid #38bdf8;
      box-shadow: 0 18px 40px -20px rgba(56, 189, 248, 0.35);
    }

    .inst-card.usd-c {
      border-top: 4px solid #10b981;
      box-shadow: 0 18px 40px -20px rgba(16, 185, 129, 0.35);
    }

    .inst-card.jpy-c {
      border-top: 4px solid #818cf8;
      box-shadow: 0 18px 40px -20px rgba(129, 140, 248, 0.35);
    }

    .inst-tag {
      font-family: 'JetBrains Mono', monospace;
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      padding: 5px 11px;
      border-radius: 6px;
      display: inline-block;
      margin-bottom: 12px;
    }
    .gold-c .inst-tag { background: rgba(245, 158, 11, 0.18); color: #fde68a; }
    .nas-c  .inst-tag { background: rgba(56, 189, 248, 0.18); color: #7dd3fc; }
    .usd-c  .inst-tag { background: rgba(16, 185, 129, 0.18); color: #6ee7b7; }
    .jpy-c  .inst-tag { background: rgba(129, 140, 248, 0.18); color: #c7d2fe; }

    .inst-symbol {
      font-size: 32px;
      font-weight: 800;
      color: #ffffff;
      margin-bottom: 6px;
      letter-spacing: -0.01em;
    }

    .inst-desc {
      font-size: 16px;
      color: #94a3b8;
      line-height: 1.45;
      margin-bottom: 14px;
    }

    .inst-meta-row {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
    }

    .meta-chip {
      font-family: 'JetBrains Mono', monospace;
      font-size: 14px;
      font-weight: 600;
      padding: 7px 13px;
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.13);
      color: #f1f5f9;
    }

    /* SCHEDULE BANNER */
    .schedule-bar {
      background: linear-gradient(90deg, rgba(15, 23, 42, 0.92) 0%, rgba(30, 41, 59, 0.85) 100%);
      border: 1px solid rgba(148, 163, 184, 0.24);
      border-radius: 18px;
      padding: 22px 28px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 20px;
    }

    .sched-left-label {
      font-size: 13px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.12em;
      color: #94a3b8;
      margin-bottom: 5px;
    }

    .sched-time {
      font-family: 'JetBrains Mono', monospace;
      font-size: 25px;
      font-weight: 800;
      color: #ffffff;
    }

    .sched-right {
      text-align: right;
      font-size: 15.5px;
      color: #cbd5e1;
      line-height: 1.45;
    }

    .sched-highlight {
      color: #34d399;
      font-weight: 700;
    }

    /* 3 PILLARS */
    .pillars-list {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 18px;
    }

    .pillar-box {
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 16px;
      padding: 22px 22px;
    }

    .pillar-num {
      font-family: 'JetBrains Mono', monospace;
      font-size: 13px;
      font-weight: 700;
      color: #38bdf8;
      margin-bottom: 8px;
    }
    .poster-fx .pillar-num {
      color: #34d399;
    }

    .pillar-title {
      font-size: 18.5px;
      font-weight: 800;
      color: #ffffff;
      margin-bottom: 8px;
      line-height: 1.28;
    }

    .pillar-text {
      font-size: 15px;
      color: #94a3b8;
      line-height: 1.48;
    }

    /* FOOTER */
    .footer-bar {
      border-top: 1px solid rgba(148, 163, 184, 0.20);
      padding-top: 20px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 15px;
      color: #94a3b8;
    }

    .footer-strong {
      color: #f8fafc;
      font-weight: 700;
    }

    .risk-badge {
      font-family: 'JetBrains Mono', monospace;
      font-size: 14px;
      font-weight: 700;
      padding: 8px 15px;
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.16);
      color: #e2e8f0;
    }
  </style>
</head>
<body>

  <!-- ================= POSTER 1: GOLD & NASDAQ DESK ================= -->
  <div id="poster-gold" class="poster poster-gold">
    <div class="grid-bg"></div>
    <div class="corner-accent"></div>

    <div class="top-bar z2">
      <div class="brand-badge">
        <span class="live-dot"></span>
        THE FOUNDER QUANTITATIVE DESK
      </div>
      <div class="status-pill">● READY &amp; ONLINE</div>
    </div>

    <div class="z2">
      <div class="eyebrow">OFFICIAL DESK ACTIVATION • MULAI SENIN 30 NOV 2026</div>
      <h1 class="hero-title">
        Desk Khusus Komoditas &amp;<br />
        <span class="grad-gold">Indeks Utama AS (Gold &amp; Nasdaq)</span>
      </h1>
      <p class="hero-sub">
        Kanal eksklusif berkecepatan tinggi yang dipisahkan dari pasangan valas agar fokus eksekusi,
        ketepatan momentum, dan disiplin risiko portofolio Anda tetap tajam tanpa distraksi.
      </p>
    </div>

    <div class="dual-cards z2">
      <div class="inst-card gold-c">
        <span class="inst-tag">COMMODITY SPOT • KLASTER GOLD</span>
        <div class="inst-symbol">🟡 XAUUSD</div>
        <div class="inst-desc">Emas Spot terhadap Dolar AS dengan penguncian Breakeven cepat &amp; pengawalan tren makro.</div>
        <div class="inst-meta-row">
          <span class="meta-chip">Risiko: USD ($)</span>
          <span class="meta-chip">Presisi: 2 Desimal</span>
          <span class="meta-chip">Siklus: 15 Menit</span>
        </div>
      </div>

      <div class="inst-card nas-c">
        <span class="inst-tag">US TECH INDEX • KLASTER INDICES</span>
        <div class="inst-symbol">🔵 NAS100</div>
        <div class="inst-desc">Indeks Nasdaq 100 terisolasi dari klaster emas sehingga peluang keduanya tidak saling menahan.</div>
        <div class="inst-meta-row">
          <span class="meta-chip">Risiko: Poin Indeks</span>
          <span class="meta-chip">Presisi: 2 Desimal</span>
          <span class="meta-chip">Siklus: 15 Menit</span>
        </div>
      </div>
    </div>

    <div class="schedule-bar z2">
      <div>
        <div class="sched-left-label">JENDELA OPERASIONAL OTOMATIS (FEED LIVE BROKER)</div>
        <div class="sched-time">SENIN – JUMAT • 07:00 – 22:45 WIB</div>
      </div>
      <div class="sched-right">
        Sesi Pagi Asia Disaring Ekstra Ketat<br />
        <span class="sched-highlight">Fokus Likuiditas Utama London &amp; New York</span>
      </div>
    </div>

    <div class="pillars-list z2">
      <div class="pillar-box">
        <div class="pillar-num">PROTEKSI 01</div>
        <div class="pillar-title">US Macro News Shield</div>
        <div class="pillar-text">Otomatis menahan sinyal baru pada jendela rilis data berdampak tinggi AS (±15 menit) maupun saat pasar tanpa tren.</div>
      </div>
      <div class="pillar-box">
        <div class="pillar-num">PROTEKSI 02</div>
        <div class="pillar-title">Rencana + Konteks AI</div>
        <div class="pillar-text">Setiap sinyal memuat Entry, Stop Loss, TP1–TP3, titik Breakeven, jarak Trailing, &amp; kesimpulan 5 kalimat Timmy AI.</div>
      </div>
      <div class="pillar-box">
        <div class="pillar-num">PROTEKSI 03</div>
        <div class="pillar-title">Live Update TP1 – TP3</div>
        <div class="pillar-text">Notifikasi otomatis tiap 15 menit saat menyentuh TP1 (geser SL ke Entry / bebas risiko), TP2, hingga target puncak TP3.</div>
      </div>
    </div>

    <div class="footer-bar z2">
      <div>
        <span class="footer-strong">Engineered by Syord Sitanala</span> • ${SIGNAL_BOT_HANDLE}
      </div>
      <div class="risk-badge">⚖️ ACUAN RISIKO AMAN: 0.5% – 1.0% / POSISI</div>
    </div>
  </div>

  <!-- ================= POSTER 2: FOREX INSTITUTIONAL DESK ================= -->
  <div id="poster-fx" class="poster poster-fx">
    <div class="grid-bg"></div>
    <div class="corner-accent"></div>

    <div class="top-bar z2">
      <div class="brand-badge">
        <span class="live-dot"></span>
        THE FOUNDER QUANTITATIVE DESK
      </div>
      <div class="status-pill">● READY &amp; ONLINE</div>
    </div>

    <div class="z2">
      <div class="eyebrow">OFFICIAL DESK ACTIVATION • MULAI SENIN 30 NOV 2026</div>
      <h1 class="hero-title">
        Desk Khusus Valas Utama<br />
        <span class="grad-fx">Forex Institutional (9 Pasangan G7)</span>
      </h1>
      <p class="hero-sub">
        Kanal khusus 9 pasangan mata uang mayor &amp; cross Yen yang dipisahkan penuh dari Gold &amp; Nasdaq —
        dirancang untuk ritme transaksi yang bersih, tenang, dan terlindung dari eksposur ganda.
      </p>
    </div>

    <div class="dual-cards z2">
      <div class="inst-card usd-c">
        <span class="inst-tag">KLASTER 01 • 5 PASANGAN MAYOR AS</span>
        <div class="inst-symbol">💱 USD Majors</div>
        <div class="inst-desc">Presisi 5 desimal dalam satuan pips dengan validasi cermin indeks Eropa &amp; kuota gerak harian.</div>
        <div class="inst-meta-row">
          <span class="meta-chip">EURUSD</span>
          <span class="meta-chip">GBPUSD</span>
          <span class="meta-chip">AUDUSD</span>
          <span class="meta-chip">NZDUSD</span>
          <span class="meta-chip">USDCHF</span>
        </div>
      </div>

      <div class="inst-card jpy-c">
        <span class="inst-tag">KLASTER 02 • 4 PASANGAN CROSS YEN</span>
        <div class="inst-symbol">💱 JPY Crosses</div>
        <div class="inst-desc">Presisi 3 desimal dalam satuan pips dengan konfirmasi kekuatan merata Yen &amp; perisai bank sentral.</div>
        <div class="inst-meta-row">
          <span class="meta-chip">USDJPY</span>
          <span class="meta-chip">EURJPY</span>
          <span class="meta-chip">GBPJPY</span>
          <span class="meta-chip">AUDJPY</span>
        </div>
      </div>
    </div>

    <div class="schedule-bar z2">
      <div>
        <div class="sched-left-label">JENDELA OPERASIONAL OTOMATIS (ASIA • LONDON • NEW YORK)</div>
        <div class="sched-time">SENIN – JUMAT • 06:00 – 22:00 WIB</div>
      </div>
      <div class="sched-right">
        Evaluasi Sinyal Baru Tiap Jam Bulat (:00)<br />
        <span class="sched-highlight">Pantauan Otomatis TP1–TP3 Tiap 15 Menit</span>
      </div>
    </div>

    <div class="pillars-list z2">
      <div class="pillar-box">
        <div class="pillar-num">PROTEKSI 01</div>
        <div class="pillar-title">Anti-Korelasi Ganda</div>
        <div class="pillar-text">Saat banyak pair bergerak serentak, sistem meranking &amp; hanya merilis 1 setup terkuat per klaster agar bebas risiko ganda.</div>
      </div>
      <div class="pillar-box">
        <div class="pillar-num">PROTEKSI 02</div>
        <div class="pillar-title">News &amp; Central Bank Shield</div>
        <div class="pillar-text">Otomatis membekukan pair terkait pada jendela berita berdampak tinggi (±15m) &amp; guncangan intervensi bank sentral.</div>
      </div>
      <div class="pillar-box">
        <div class="pillar-num">PROTEKSI 03</div>
        <div class="pillar-title">Live Update TP1 – TP3</div>
        <div class="pillar-text">Pengawalan otomatis ke grup saat posisi menyentuh TP1 (geser SL ke Entry / Breakeven bebas risiko), TP2, hingga TP3.</div>
      </div>
    </div>

    <div class="footer-bar z2">
      <div>
        <span class="footer-strong">Engineered by Syord Sitanala</span> • ${SIGNAL_BOT_HANDLE}
      </div>
      <div class="risk-badge">⚖️ ACUAN RISIKO AMAN: 0.5% – 1.0% / POSISI</div>
    </div>
  </div>

</body>
</html>`;

const browser = await puppeteer.launch({
  executablePath: chromePath,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
});

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 2900, deviceScaleFactor: 2 });
  await page.setContent(html, { waitUntil: 'networkidle0', timeout: 30000 });

  const goldEl = await page.$('#poster-gold');
  const fxEl = await page.$('#poster-fx');

  const goldPath = path.join(outDir, 'official_launch_gold_nasdaq.png');
  const fxPath = path.join(outDir, 'official_launch_forex_institutional.png');
  const goldJpgPath = path.join(outDir, 'official_launch_gold_nasdaq.jpg');
  const fxJpgPath = path.join(outDir, 'official_launch_forex_institutional.jpg');

  await goldEl.screenshot({ path: goldPath });
  await fxEl.screenshot({ path: fxPath });
  await goldEl.screenshot({ path: goldJpgPath, type: 'jpeg', quality: 93 });
  await fxEl.screenshot({ path: fxJpgPath, type: 'jpeg', quality: 93 });

  console.log('✅ Poster Gold & Nasdaq :', goldPath, `(${(fs.statSync(goldJpgPath).size / 1024).toFixed(0)} KB JPG)`);
  console.log('✅ Poster Forex Desk    :', fxPath, `(${(fs.statSync(fxJpgPath).size / 1024).toFixed(0)} KB JPG)`);
} finally {
  await browser.close();
}
