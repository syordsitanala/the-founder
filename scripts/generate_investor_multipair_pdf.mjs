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
  throw new Error('Browser Chrome/Edge tidak ditemukan untuk merender PDF.');
}

const previewDir = process.argv[2] || path.join(rootDir, 'scratch', 'pdf_previews');

const htmlContent = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <title>The Founder — Ekspansi Kuantitatif Multi-Aset 2026 (Investor Brief)</title>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap');

    @page {
      size: A4 portrait;
      margin: 0;
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }

    body {
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      color: #0f172a;
      background: #cbd5e1;
      font-size: 9.2pt;
      line-height: 1.48;
    }

    .sheet {
      width: 210mm;
      height: 297mm;
      background: #ffffff;
      position: relative;
      overflow: hidden;
      page-break-after: always;
      break-after: page;
      display: flex;
      flex-direction: column;
    }

    .sheet:last-child {
      page-break-after: auto;
      break-after: auto;
    }

    /* ─── COVER SHEET (PAGE 1) ─── */
    .cover {
      background: radial-gradient(circle at 88% 12%, rgba(16, 185, 129, 0.22) 0%, rgba(16, 185, 129, 0) 44%),
                  radial-gradient(circle at 10% 88%, rgba(56, 189, 248, 0.20) 0%, rgba(56, 189, 248, 0) 48%),
                  linear-gradient(150deg, #050d17 0%, #0a1929 52%, #06101b 100%);
      color: #f8fafc;
      padding: 18mm 18mm 16mm 18mm;
      justify-content: space-between;
    }

    .cover-grid-overlay {
      position: absolute;
      inset: 0;
      background-image:
        linear-gradient(rgba(148, 163, 184, 0.05) 1px, transparent 1px),
        linear-gradient(90deg, rgba(148, 163, 184, 0.05) 1px, transparent 1px);
      background-size: 24px 24px;
      pointer-events: none;
    }

    .cover-top, .cover-main, .cover-bottom {
      position: relative;
      z-index: 2;
    }

    .cover-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .brand-pill {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      padding: 7px 14px;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 999px;
      font-size: 8pt;
      font-weight: 700;
      letter-spacing: 0.11em;
      text-transform: uppercase;
      color: #e2e8f0;
    }

    .brand-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #10b981;
      box-shadow: 0 0 10px #10b981;
    }

    .doc-tag {
      font-family: 'JetBrains Mono', monospace;
      font-size: 7.8pt;
      color: #38bdf8;
      background: rgba(56, 189, 248, 0.10);
      border: 1px solid rgba(56, 189, 248, 0.30);
      padding: 5px 11px;
      border-radius: 6px;
      letter-spacing: 0.06em;
    }

    .cover-badges {
      display: flex;
      gap: 8px;
      margin-bottom: 16px;
      flex-wrap: wrap;
    }

    .c-badge {
      font-size: 7.5pt;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      padding: 5px 11px;
      border-radius: 5px;
    }

    .c-badge.emerald {
      background: rgba(16, 185, 129, 0.16);
      border: 1px solid rgba(16, 185, 129, 0.45);
      color: #34d399;
    }

    .c-badge.sky {
      background: rgba(56, 189, 248, 0.15);
      border: 1px solid rgba(56, 189, 248, 0.42);
      color: #38bdf8;
    }

    .c-badge.gold {
      background: rgba(245, 158, 11, 0.16);
      border: 1px solid rgba(245, 158, 11, 0.45);
      color: #fbbf24;
    }

    .cover-title {
      font-size: 26pt;
      font-weight: 800;
      line-height: 1.16;
      letter-spacing: -0.025em;
      color: #ffffff;
      margin-bottom: 14px;
    }

    .cover-title .accent {
      background: linear-gradient(90deg, #38bdf8 0%, #34d399 55%, #fbbf24 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }

    .cover-lead {
      font-size: 10.5pt;
      line-height: 1.62;
      color: #cbd5e1;
      max-width: 168mm;
      margin-bottom: 22px;
    }

    .asset-ribbon {
      background: rgba(15, 23, 42, 0.78);
      border: 1px solid rgba(148, 163, 184, 0.20);
      border-left: 3.5px solid #38bdf8;
      border-radius: 10px;
      padding: 13px 16px;
      margin-bottom: 20px;
    }

    .asset-ribbon-label {
      font-size: 7.5pt;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.10em;
      color: #94a3b8;
      margin-bottom: 8px;
    }

    .pair-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .pair-chip {
      font-family: 'JetBrains Mono', monospace;
      font-size: 8pt;
      font-weight: 600;
      padding: 4px 9px;
      border-radius: 5px;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.14);
      color: #f1f5f9;
    }

    .pair-chip.gold-pair {
      background: rgba(245, 158, 11, 0.18);
      border-color: rgba(245, 158, 11, 0.5);
      color: #fde68a;
    }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 10px;
    }

    .kpi-card {
      background: rgba(15, 23, 42, 0.78);
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 10px;
      padding: 13px 12px;
    }

    .kpi-val {
      font-family: 'JetBrains Mono', monospace;
      font-size: 16.5pt;
      font-weight: 700;
      color: #34d399;
      line-height: 1.15;
      margin-bottom: 5px;
    }

    .kpi-val.sky { color: #38bdf8; }
    .kpi-val.gold { color: #fbbf24; }

    .kpi-label {
      font-size: 8pt;
      font-weight: 700;
      color: #f1f5f9;
      margin-bottom: 3px;
    }

    .kpi-sub {
      font-size: 7.2pt;
      color: #94a3b8;
      line-height: 1.35;
    }

    .cover-bottom {
      border-top: 1px solid rgba(148, 163, 184, 0.18);
      padding-top: 13px;
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      font-size: 8pt;
      color: #94a3b8;
    }

    .cover-meta-strong {
      color: #f8fafc;
      font-weight: 700;
      font-size: 8.8pt;
      margin-bottom: 2px;
    }

    /* ─── INNER PAGES LAYOUT (PAGES 2-4) ─── */
    .inner-page {
      padding: 12mm 15mm 12mm 15mm;
      justify-content: space-between;
    }

    .page-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 8px;
      border-bottom: 1.5px solid #e2e8f0;
      margin-bottom: 12px;
    }

    .ph-left {
      font-size: 7.6pt;
      font-weight: 800;
      letter-spacing: 0.10em;
      text-transform: uppercase;
      color: #0f172a;
    }

    .ph-left span {
      color: #0284c7;
    }

    .ph-right {
      font-family: 'JetBrains Mono', monospace;
      font-size: 7.4pt;
      color: #64748b;
    }

    .page-content {
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 8.5px;
    }

    .page-footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-top: 8px;
      border-top: 1px solid #e2e8f0;
      font-size: 7.4pt;
      color: #64748b;
      margin-top: 8px;
    }

    .sec-eyebrow {
      font-size: 7.4pt;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.11em;
      color: #0284c7;
      margin-bottom: 3px;
    }

    .sec-title {
      font-size: 14.5pt;
      font-weight: 800;
      color: #0f172a;
      letter-spacing: -0.015em;
      line-height: 1.22;
    }

    .sec-desc {
      font-size: 8.9pt;
      color: #475569;
      margin-top: 4px;
    }

    /* ─── DUAL GEAR CARDS ─── */
    .gear-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }

    .gear-card {
      border-radius: 10px;
      padding: 9.5px 12px;
      border: 1px solid #cbd5e1;
      background: #f8fafc;
    }

    .gear-card.gold-gear {
      background: linear-gradient(180deg, #fffbeb 0%, #ffffff 100%);
      border-color: #fcd34d;
      border-top: 3.5px solid #f59e0b;
    }

    .gear-card.fx-gear {
      background: linear-gradient(180deg, #f0f9ff 0%, #ffffff 100%);
      border-color: #7dd3fc;
      border-top: 3.5px solid #0284c7;
    }

    .gear-badge {
      display: inline-block;
      font-family: 'JetBrains Mono', monospace;
      font-size: 7.2pt;
      font-weight: 700;
      padding: 3px 8px;
      border-radius: 4px;
      margin-bottom: 6px;
    }

    .gold-gear .gear-badge {
      background: #fef3c7;
      color: #b45309;
    }

    .fx-gear .gear-badge {
      background: #e0f2fe;
      color: #0369a1;
    }

    .gear-title {
      font-size: 10.5pt;
      font-weight: 800;
      color: #0f172a;
      margin-bottom: 5px;
    }

    .gear-list {
      padding-left: 15px;
      font-size: 8.4pt;
      color: #334155;
    }

    .gear-list li {
      margin-bottom: 2px;
    }

    .tracker-banner {
      background: linear-gradient(90deg, #064e3b 0%, #0f172a 100%);
      color: #f8fafc;
      border-radius: 9px;
      padding: 8px 12px;
      display: flex;
      align-items: center;
      gap: 12px;
    }

    .tracker-icon {
      font-family: 'JetBrains Mono', monospace;
      font-size: 9pt;
      font-weight: 800;
      background: rgba(52, 211, 153, 0.18);
      border: 1px solid rgba(52, 211, 153, 0.5);
      color: #6ee7b7;
      padding: 6px 10px;
      border-radius: 7px;
      white-space: nowrap;
    }

    .tracker-text {
      font-size: 8.3pt;
      color: #e2e8f0;
      line-height: 1.42;
    }

    /* ─── TABLES ─── */
    table.clean-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 8.1pt;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      overflow: hidden;
    }

    table.clean-table th {
      background: #0f172a;
      color: #f8fafc;
      font-weight: 700;
      text-align: left;
      padding: 5.5px 8px;
      font-size: 7.4pt;
      letter-spacing: 0.03em;
      text-transform: uppercase;
    }

    table.clean-table td {
      padding: 4.5px 8px;
      border-bottom: 1px solid #e2e8f0;
      color: #1e293b;
      vertical-align: middle;
      line-height: 1.35;
    }

    table.clean-table tr:nth-child(even) td {
      background: #f8fafc;
    }

    .mono {
      font-family: 'JetBrains Mono', monospace;
      font-weight: 600;
    }

    .pill {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 4px;
      font-size: 7pt;
      font-weight: 700;
      font-family: 'JetBrains Mono', monospace;
    }

    .pill-gold { background: #fef3c7; color: #92400e; }
    .pill-usd  { background: #dbeafe; color: #1e40af; }
    .pill-jpy  { background: #ede9fe; color: #5b21b6; }
    .pill-pos  { background: #dcfce7; color: #166534; }

    /* ─── 6 PILLARS GRID (PAGE 3) ─── */
    .pillars-6 {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }

    .p6-card {
      border: 1px solid #cbd5e1;
      border-left: 3.5px solid #0f172a;
      border-radius: 9px;
      padding: 10.5px 12px;
      background: #ffffff;
    }

    .p6-card.c1 { border-left-color: #0284c7; }
    .p6-card.c2 { border-left-color: #10b981; }
    .p6-card.c3 { border-left-color: #f59e0b; }
    .p6-card.c4 { border-left-color: #8b5cf6; }
    .p6-card.c5 { border-left-color: #ef4444; }
    .p6-card.c6 { border-left-color: #0d9488; }

    .p6-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 4px;
    }

    .p6-num {
      font-family: 'JetBrains Mono', monospace;
      font-size: 7.2pt;
      font-weight: 700;
      color: #64748b;
      background: #f1f5f9;
      padding: 2px 7px;
      border-radius: 4px;
    }

    .p6-title {
      font-size: 9.6pt;
      font-weight: 800;
      color: #0f172a;
      margin-bottom: 4px;
    }

    .p6-body {
      font-size: 8.2pt;
      color: #334155;
      line-height: 1.44;
    }

    .workflow-strip {
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      border-radius: 9px;
      padding: 10px 12px;
    }

    .wf-steps {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 7px;
      margin-top: 7px;
    }

    .wf-step {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 7px;
      padding: 7px 8px;
      text-align: center;
    }

    .wf-step-num {
      font-family: 'JetBrains Mono', monospace;
      font-size: 7pt;
      font-weight: 700;
      color: #0284c7;
      margin-bottom: 2px;
    }

    .wf-step-title {
      font-size: 7.7pt;
      font-weight: 800;
      color: #0f172a;
      margin-bottom: 2px;
    }

    .wf-step-desc {
      font-size: 6.9pt;
      color: #64748b;
      line-height: 1.3;
    }

    /* ─── TELEGRAM PREVIEW + VALIDATION (PAGE 4) ─── */
    .tg-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }

    .tg-card {
      background: #0f172a;
      color: #e2e8f0;
      border-radius: 9px;
      padding: 10px 12px;
      font-size: 7.7pt;
      line-height: 1.42;
      border: 1px solid #334155;
    }

    .tg-head {
      font-weight: 800;
      color: #ffffff;
      font-size: 8.3pt;
      margin-bottom: 4px;
    }

    .tg-divider {
      border-top: 1px dashed #334155;
      margin: 5px 0;
    }

    .tg-code {
      font-family: 'JetBrains Mono', monospace;
      color: #38bdf8;
      font-weight: 600;
    }

    .tg-tp {
      font-family: 'JetBrains Mono', monospace;
      color: #34d399;
      font-weight: 600;
    }

    .val-metrics-4 {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 8px;
    }

    .vm-box {
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 8px 10px;
      background: #f8fafc;
    }

    .vm-val {
      font-family: 'JetBrains Mono', monospace;
      font-size: 13pt;
      font-weight: 800;
      color: #059669;
      line-height: 1.15;
    }

    .vm-lbl {
      font-size: 7.7pt;
      font-weight: 800;
      color: #0f172a;
      margin-top: 2px;
    }

    .vm-sub {
      font-size: 6.9pt;
      color: #64748b;
      line-height: 1.3;
    }

    .disclaimer-box {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-left: 3px solid #64748b;
      border-radius: 6px;
      padding: 7.5px 10px;
      font-size: 7.2pt;
      color: #475569;
      line-height: 1.4;
    }
  </style>
</head>
<body>

  <!-- ==================== PAGE 1: EXECUTIVE COVER ==================== -->
  <section class="sheet cover">
    <div class="cover-grid-overlay"></div>

    <div class="cover-top">
      <div class="brand-pill">
        <span class="brand-dot"></span>
        THE FOUNDER ALGORITHMIC SYSTEMS
      </div>
      <div class="doc-tag">INVESTOR RELEASE BRIEF • v2026.11</div>
    </div>

    <div class="cover-main">
      <div class="cover-badges">
        <span class="c-badge gold">GOLD (XAUUSD)</span>
        <span class="c-badge sky">5 USD MAJORS</span>
        <span class="c-badge emerald">4 JPY CROSSES</span>
      </div>

      <h1 class="cover-title">
        Ekspansi Mesin Sinyal Kuantitatif<br />
        <span class="accent">Dual-Gear Multi-Aset (10 Instrumen)</span>
      </h1>

      <p class="cover-lead">
        Peningkatan menyeluruh infrastruktur sinyal &amp; manajemen risiko otomatis <strong>TheFounderAI</strong>
        dari fokus instrumen tunggal (<em>XAUUSD</em>) menjadi portofolio lintas-aset 10 instrumen likuiditas utama dunia —
        menggabungkan <strong>Dual-Gear Hybrid Execution</strong>, <strong>Cluster Correlation Sniper</strong>,
        <strong>Currency Strength Matrix</strong>, dan <strong>Live Auto-Breakeven Tracking</strong> di atas feed real-time MetaTrader 5.
      </p>

      <div class="asset-ribbon">
        <div class="asset-ribbon-label">Cakupan Portofolio Aktif (All-in-One Investor Channel • Senin–Jumat 06:00–22:00 WIB)</div>
        <div class="pair-chips">
          <span class="pair-chip gold-pair">🟡 XAUUSD</span>
          <span class="pair-chip">💱 EURUSD</span>
          <span class="pair-chip">💱 GBPUSD</span>
          <span class="pair-chip">💱 AUDUSD</span>
          <span class="pair-chip">💱 NZDUSD</span>
          <span class="pair-chip">💱 USDCHF</span>
          <span class="pair-chip">💱 USDJPY</span>
          <span class="pair-chip">💱 EURJPY</span>
          <span class="pair-chip">💱 GBPJPY</span>
          <span class="pair-chip">💱 AUDJPY</span>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-val gold">10 Pair</div>
          <div class="kpi-label">3 Klaster Terisolasi</div>
          <div class="kpi-sub">Emas, USD Majors, dan JPY Crosses dengan batas eksposur ketat.</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">100%</div>
          <div class="kpi-label">Stabilitas Parameter</div>
          <div class="kpi-sub">9/9 skenario permukaan uji stress-test mencetak ekspektansi positif.</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val sky">0.16%</div>
          <div class="kpi-label">Risk of Ruin</div>
          <div class="kpi-sub">Uji Monte Carlo 5.000 permutasi acak pada alokasi risiko 0.75%/posisi.</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">&lt; 0.6 dtk</div>
          <div class="kpi-label">Latensi Sinkronisasi</div>
          <div class="kpi-sub">Penarikan batch langsung dari terminal live MetaTrader 5 ke Cloud Run.</div>
        </div>
      </div>
    </div>

    <div class="cover-bottom">
      <div>
        <div class="cover-meta-strong">Engineered by Syord Sitanala</div>
        <div>The Founder Quantitative Infrastructure • Google Cloud Run &amp; Dedicated MT5 Bridge</div>
      </div>
      <div style="text-align: right;">
        <div class="cover-meta-strong">Status Sistem: LIVE PRODUCTION</div>
        <div>Halaman 1 / 4</div>
      </div>
    </div>
  </section>

  <!-- ==================== PAGE 2: DUAL-GEAR ARCHITECTURE & 10 ASSETS ==================== -->
  <section class="sheet inner-page">
    <div class="page-header">
      <div class="ph-left">THE FOUNDER • <span>ARSITEKTUR DUAL-GEAR &amp; MATRIKS PORTOFOLIO</span></div>
      <div class="ph-right">INVESTOR BRIEFING 2026</div>
    </div>

    <div class="page-content">
      <div>
        <div class="sec-eyebrow">01 • Rekayasa Struktur Waktu &amp; Biaya Eksekusi</div>
        <h2 class="sec-title">Arsitektur "Dual-Gear Hybrid Engine"</h2>
        <p class="sec-desc">
          Riset empiris pada data riil broker membuktikan bahwa emas dan pasangan mata uang valas memiliki rasio
          <em>biaya spread terhadap jangkauan volatilitas</em> yang berbeda. Sistem baru memisahkan gigi kecepatan evaluasi
          agar setiap kelas aset bekerja pada titik efisiensi tertingginya tanpa sinyal berisik (<em>overtrading</em>).
        </p>
      </div>

      <div class="gear-grid">
        <div class="gear-card gold-gear">
          <span class="gear-badge">GEAR 01 • HIGH-VELOCITY GOLD ENGINE</span>
          <div class="gear-title">🟡 XAUUSD — Evaluasi Presisi Tiap 15 Menit</div>
          <ul class="gear-list">
            <li><strong>Ritme Pemindaian:</strong> Setiap penutupan bar 15 menit (<code>:00, :15, :30, :45</code> WIB) pukul 07:00–22:00 WIB.</li>
            <li><strong>Keunggulan Struktural:</strong> Volatilitas intraday emas yang lebar membuat rasio spread sangat kecil (~2% dari rentang gerak), ideal untuk menangkap akselerasi momentum cepat.</li>
            <li><strong>Satuan &amp; Presisi:</strong> Kalkulasi otomatis 2 desimal dalam satuan Dolar (<code>$</code>) dengan penguncian <em>Breakeven</em> cepat di TP1.</li>
          </ul>
        </div>

        <div class="gear-card fx-gear">
          <span class="gear-badge">GEAR 02 • INSTITUTIONAL FOREX SWING ENGINE</span>
          <div class="gear-title">💱 9 Pair Forex — Evaluasi Jam Bulat + Jangkar Makro</div>
          <ul class="gear-list">
            <li><strong>Ritme Pemindaian:</strong> Setiap pergantian jam bulat (<code>:00</code> WIB) menggunakan struktur 1-Jam yang dikunci searah tren makro 4-Jam &amp; Harian.</li>
            <li><strong>Bebas Gerusan Spread:</strong> Menekan rasio friksi spread ke bawah 8% dari ruang napas posisi, menyaring <em>false breakout</em> mikro antar-sesi.</li>
            <li><strong>Satuan &amp; Presisi:</strong> Presisi 5 desimal (USD/CHF Majors) &amp; 3 desimal (JPY Crosses) dengan kalkulasi risiko dalam <code>pips</code>.</li>
          </ul>
        </div>
      </div>

      <div class="tracker-banner">
        <div class="tracker-icon">⚡ REAL-TIME 15M TP MONITOR</div>
        <div class="tracker-text">
          <strong>Pengawalan Posisi Aktif Tanpa Jeda:</strong> Meskipun sinyal baru Forex disaring ketat setiap pergantian jam,
          seluruh posisi Emas maupun Forex yang sedang berjalan (<code>OPEN</code>) tetap diperiksa <strong>setiap 15 menit</strong>
          untuk mengirimkan notifikasi instan begitu harga menyentuh <strong>TP1 (Geser SL ke Entry / Bebas Risiko)</strong>, <strong>TP2</strong>, hingga <strong>TP3</strong>.
        </div>
      </div>

      <div>
        <div class="sec-eyebrow" style="margin-bottom: 5px;">02 • Spesifikasi Kuantitatif 10 Instrumen Aktif</div>
        <table class="clean-table">
          <thead>
            <tr>
              <th>Instrumen</th>
              <th>Klaster Risiko</th>
              <th>Gigi Evaluasi</th>
              <th>Jam Aktif (WIB)</th>
              <th>Presisi</th>
              <th>Karakteristik &amp; Penyesuaian Rezim</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="mono">🟡 XAUUSD</td>
              <td><span class="pill pill-gold">GOLD</span></td>
              <td class="mono">Gear 1 (15m)</td>
              <td>07:00 – 22:00</td>
              <td class="mono">2 Desimal ($)</td>
              <td>Momentum komoditas makro; seleksi ekstra ketat di sesi pagi Asia; maks 1 posisi aktif.</td>
            </tr>
            <tr>
              <td class="mono">💱 GBPUSD</td>
              <td><span class="pill pill-usd">USD_MAJORS</span></td>
              <td class="mono">Gear 2 (1H)</td>
              <td>07:00 – 22:00</td>
              <td class="mono">5 Desimal (pips)</td>
              <td><em>Cable</em> volatilitas tinggi; bantalan Stop Loss diperlebar adaptif terhadap sumbu likuiditas London.</td>
            </tr>
            <tr>
              <td class="mono">💱 EURUSD</td>
              <td><span class="pill pill-usd">USD_MAJORS</span></td>
              <td class="mono">Gear 2 (1H)</td>
              <td>07:00 – 22:00</td>
              <td class="mono">5 Desimal (pips)</td>
              <td>Likuiditas institusi terdalam; divalidasi silang terhadap cerminan indeks <code>USDCHF</code>.</td>
            </tr>
            <tr>
              <td class="mono">💱 AUDUSD</td>
              <td><span class="pill pill-usd">USD_MAJORS</span></td>
              <td class="mono">Gear 2 (1H)</td>
              <td>06:00 – 22:00</td>
              <td class="mono">5 Desimal (pips)</td>
              <td>Aktif sejak pembukaan pasar Asia-Pasifik (06:00 WIB); karakter tren halus &amp; terukur.</td>
            </tr>
            <tr>
              <td class="mono">💱 NZDUSD</td>
              <td><span class="pill pill-usd">USD_MAJORS</span></td>
              <td class="mono">Gear 2 (1H)</td>
              <td>06:00 – 22:00</td>
              <td class="mono">5 Desimal (pips)</td>
              <td>Komoditas Pasifik; dilengkapi bantalan anti-whipsaw &amp; pembatas kuota gerak harian (ADR).</td>
            </tr>
            <tr>
              <td class="mono">💱 USDCHF</td>
              <td><span class="pill pill-usd">USD_MAJORS</span></td>
              <td class="mono">Gear 2 (1H)</td>
              <td>07:00 – 22:00</td>
              <td class="mono">5 Desimal (pips)</td>
              <td><em>Safe-haven</em> Eropa; pengaman korelasi negatif struktural terhadap <code>EURUSD</code>.</td>
            </tr>
            <tr>
              <td class="mono">💱 USDJPY</td>
              <td><span class="pill pill-jpy">JPY_CROSSES</span></td>
              <td class="mono">Gear 2 (1H)</td>
              <td>06:00 – 22:00</td>
              <td class="mono">3 Desimal (pips)</td>
              <td>Penggerak utama suku bunga AS–Jepang; dilindungi detektor guncangan intervensi BoJ.</td>
            </tr>
            <tr>
              <td class="mono">💱 EURJPY</td>
              <td><span class="pill pill-jpy">JPY_CROSSES</span></td>
              <td class="mono">Gear 2 (1H)</td>
              <td>06:00 – 22:00</td>
              <td class="mono">3 Desimal (pips)</td>
              <td>Cross likuid Tokyo–London; wajib selaras dengan pelemahan/penguatan merata Yen lintas-pair.</td>
            </tr>
            <tr>
              <td class="mono">💱 GBPJPY</td>
              <td><span class="pill pill-jpy">JPY_CROSSES</span></td>
              <td class="mono">Gear 2 (1H)</td>
              <td>06:00 – 22:00</td>
              <td class="mono">3 Desimal (pips)</td>
              <td><em>High-Beta Runner</em>; rasio target diperluas dengan lantai SL minimum anti-pelebaran spread.</td>
            </tr>
            <tr>
              <td class="mono">💱 AUDJPY</td>
              <td><span class="pill pill-jpy">JPY_CROSSES</span></td>
              <td class="mono">Gear 2 (1H)</td>
              <td>06:00 – 22:00</td>
              <td class="mono">3 Desimal (pips)</td>
              <td>Barometer sentimen risiko Asia; aktif sejak pukul 06:00 WIB dengan target bertingkat dinamis.</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="page-footer">
      <span>The Founder Algorithmic Systems • Multi-Asset Quantitative Upgrade</span>
      <span>Halaman 2 / 4</span>
    </div>
  </section>

  <!-- ==================== PAGE 3: 6 RISK & ALPHA SHIELDS ==================== -->
  <section class="sheet inner-page">
    <div class="page-header">
      <div class="ph-left">THE FOUNDER • <span>6 LAPIS PROTEKSI MODAL &amp; REKAYASA TAKE PROFIT</span></div>
      <div class="ph-right">INSTITUTIONAL RISK ENGINE</div>
    </div>

    <div class="page-content">
      <div>
        <div class="sec-eyebrow">03 • Manajemen Risiko &amp; Seleksi Kualitas Sinyal 2026</div>
        <h2 class="sec-title">Enam Perisai Kuantitatif Sebelum Sinyal Dirilis</h2>
        <p class="sec-desc">
          Memperluas pantauan ke 10 instrumen bukan berarti membanjiri channel dengan banyak posisi. Setiap kandidat setup
          wajib melewati 6 gerbang penyaringan berlapis agar hanya peluang paling bersih yang sampai ke investor.
        </p>
      </div>

      <div class="pillars-6">
        <div class="p6-card c1">
          <div class="p6-head"><span class="p6-num">PERISAI 01 • ANTI-KORELASI GANDA</span></div>
          <div class="p6-title">Cluster Correlation Sniper</div>
          <p class="p6-body">
            Saat Dolar AS bergerak tajam, 4–5 pair sering memberi sinyal serentak. Mesin mengelompokkan aset ke dalam 3 klaster
            (<code>GOLD</code>, <code>USD_MAJORS</code>, <code>JPY_CROSSES</code>), meranking kekuatan konfluensi, volume partisipasi,
            dan ruang gerak, lalu <strong>hanya merilis 1 pemenang terkuat per klaster</strong> (serta menahan posisi baru jika kuota klaster penuh).
          </p>
        </div>

        <div class="p6-card c2">
          <div class="p6-head"><span class="p6-num">PERISAI 02 • VALIDASI LINTAS MATA UANG</span></div>
          <div class="p6-title">Currency Strength &amp; Mirror Matrix</div>
          <p class="p6-body">
            Menghitung peta kekuatan 7 mata uang utama secara real-time. Posisi pada klan Yen hanya diizinkan bila pergerakan Yen
            terkonfirmasi merata lintas-pair (mencegah jebakan tarik-tambang), serta memblokir sinyal bila pasangan cermin
            <code>EURUSD</code> dan <code>USDCHF</code> menunjukkan anomali arah yang bertabrakan.
          </p>
        </div>

        <div class="p6-card c3">
          <div class="p6-head"><span class="p6-num">PERISAI 03 • PRESISI EKSEKUSI TARGET</span></div>
          <div class="p6-title">Liquidity TP Front-Running</div>
          <p class="p6-body">
            Banyak posisi ritel gagal tipis beberapa pip sebelum target akibat antrean order institusi di angka psikologis bulat
            (<code>.000</code> / <code>.500</code>) dan batas tertinggi/terendah hari sebelumnya (<em>PDH/PDL</em>). Mesin otomatis
            menarik target Take Profit sedikit di depan tembok likuiditas tersebut agar profit terkunci bersih sebelum pantulan.
          </p>
        </div>

        <div class="p6-card c4">
          <div class="p6-head"><span class="p6-num">PERISAI 04 • FILTER KEJENUHAN HARIAN</span></div>
          <div class="p6-title">Daily Range Fuel Gauge (ADR) &amp; Room-to-Run</div>
          <p class="p6-body">
            Mengukur sisa "bahan bakar" jangkauan harian rata-rata setiap pair serta jarak menuju zona resistensi/support lawan terdekat.
            Apabila kuota gerak harian suatu mata uang sudah jenuh di ujung sesi atau terhalang tembok harga di depan TP1,
            sinyal otomatis ditahan demi menghindari aksi ambil untung institusi.
          </p>
        </div>

        <div class="p6-card c5">
          <div class="p6-head"><span class="p6-num">PERISAI 05 • PROTEKSI BANK SENTRAL</span></div>
          <div class="p6-title">BoJ Shockwave &amp; Regime Trend Filter</div>
          <p class="p6-body">
            Khusus klan <code>JPY</code> yang sensitif terhadap intervensi mendadak otoritas moneter Jepang, detektor guncangan
            otomatis menerapkan masa tenang (<em>cooldown</em>) pasca-lonjakan sumbu ekstrem, serta menolak pembukaan sinyal
            ketika pasar sedang bergerak menyamping tanpa kekuatan tren (<em>low-momentum chop</em>).
          </p>
        </div>

        <div class="p6-card c6">
          <div class="p6-head"><span class="p6-num">PERISAI 06 • PERISAI KALENDER EKONOMI</span></div>
          <div class="p6-title">Currency-Aware Red-Folder News Shield</div>
          <p class="p6-body">
            Menyinkronkan jadwal rilis berita berdampak tinggi secara otomatis. Dalam jendela berbahaya <code>±15 menit</code>:
            berita utama <strong>USD</strong> membekukan seluruh 10 instrumen, sedangkan berita spesifik regional
            (mis. suku bunga <code>AUD</code> atau <code>GBP</code>) hanya membekukan pair yang mengandung mata uang tersebut.
          </p>
        </div>
      </div>

      <div class="workflow-strip">
        <div class="sec-eyebrow">Alur Keputusan Otomatis Tanpa Campur Tangan Emosi (Deterministic Pipeline)</div>
        <div class="wf-steps">
          <div class="wf-step">
            <div class="wf-step-num">TAHAP 01</div>
            <div class="wf-step-title">Sinkronisasi MT5</div>
            <div class="wf-step-desc">Tarik candle tertutup real-time dari server broker.</div>
          </div>
          <div class="wf-step">
            <div class="wf-step-num">TAHAP 02</div>
            <div class="wf-step-title">Seleksi Rezim &amp; Tren</div>
            <div class="wf-step-desc">Uji konfluensi multi-dimensi, jangkar makro, &amp; ADR.</div>
          </div>
          <div class="wf-step">
            <div class="wf-step-num">TAHAP 03</div>
            <div class="wf-step-title">News &amp; Matrix Check</div>
            <div class="wf-step-desc">Saring jadwal berita &amp; peta kekuatan 7 mata uang.</div>
          </div>
          <div class="wf-step">
            <div class="wf-step-num">TAHAP 04</div>
            <div class="wf-step-title">Cluster Sniper</div>
            <div class="wf-step-desc">Pilih 1 setup peringkat tertinggi per klaster aset.</div>
          </div>
          <div class="wf-step">
            <div class="wf-step-num">TAHAP 05</div>
            <div class="wf-step-title">Siaran &amp; Kawal TP</div>
            <div class="wf-step-desc">Kirim kartu sinyal + narasi AI &amp; kawal TP1–TP3 tiap 15m.</div>
          </div>
        </div>
      </div>
    </div>

    <div class="page-footer">
      <span>The Founder Algorithmic Systems • Institutional Risk &amp; Execution Shields</span>
      <span>Halaman 3 / 4</span>
    </div>
  </section>

  <!-- ==================== PAGE 4: INVESTOR EXPERIENCE & QUANT VALIDATION ==================== -->
  <section class="sheet inner-page">
    <div class="page-header">
      <div class="ph-left">THE FOUNDER • <span>FORMAT KARTU INVESTOR &amp; VALIDASI KUANTITATIF</span></div>
      <div class="ph-right">VERIFIED BENCHMARK</div>
    </div>

    <div class="page-content">
      <div>
        <div class="sec-eyebrow">04 • Standar Penyajian Sinyal di Channel Investor</div>
        <h2 class="sec-title">Format Kartu Presisi + Pengawalan Otomatis TP1, TP2 &amp; TP3</h2>
        <p class="sec-desc">
          Seluruh sinyal masuk ke satu channel terpadu dengan penanda visual tegas (<strong>🟡 GOLD</strong> vs <strong>💱 FOREX</strong>),
          dilengkapi angka Entry, Stop Loss, tiga tingkat Take Profit, titik pindah <em>Breakeven</em>, serta ringkasan konteks pasar 5 kalimat oleh <strong>Timmy AI</strong>.
        </p>
      </div>

      <div class="tg-grid">
        <div class="tg-card">
          <div class="tg-head">🟢 💱 FOREX • SINYAL BUY GBPJPY</div>
          <div style="color:#94a3b8; font-style:italic; font-size:7.2pt;">Terkonfirmasi di seluruh timeframe pantauan</div>
          <div class="tg-divider"></div>
          <div>📍 <strong>Entry</strong> <span class="tg-code">209.068</span> &nbsp;|&nbsp; 💰 Live <span class="tg-code">209.068</span></div>
          <div>🛡 <strong>Stop Loss</strong> <span class="tg-code">208.749</span> <span style="color:#94a3b8;">(risiko 31.9 pips)</span></div>
          <div style="margin-top:4px;">
            🎯 <strong>TP1</strong> <span class="tg-tp">209.387</span> <em>(1:1.1)</em> &rarr; <strong>Geser SL ke Breakeven!</strong><br />
            🎯 <strong>TP2</strong> <span class="tg-tp">209.706</span> <em>(1:2.2)</em> &rarr; <strong>Mulai Trailing Profit</strong><br />
            🎯 <strong>TP3</strong> <span class="tg-tp">209.975</span> <em>(Front-Run di depan tembok 210.000)</em>
          </div>
          <div class="tg-divider"></div>
          <div style="color:#cbd5e1; font-size:7.2pt;">
            <strong>🎯 Auto-Update Live:</strong> <em>"💱 GBPJPY — TP1 TERCAPAI (209.387). Silakan amankan profit sebagian &amp; geser Stop Loss ke Entry (Breakeven). Posisi 100% bebas risiko!"</em>
          </div>
        </div>

        <div class="tg-card">
          <div class="tg-head">📊 TATA KELOLA AUDIT &amp; KOMANDO INTERAKTIF</div>
          <div class="tg-divider"></div>
          <div style="margin-bottom:5px;">
            <strong style="color:#38bdf8;">• Jurnal Audit Independen (Firestore):</strong><br />
            Setiap sinyal yang dirilis terekam otomatis beserta perjalanan profit maksimum (<em>MFE</em>), tekanan balik (<em>MAE</em>), dan status akhir (<code>TP3</code>, <code>BREAKEVEN</code>, atau <code>SL</code>).
          </div>
          <div style="margin-bottom:5px;">
            <strong style="color:#34d399;">• Pemisahan Track Record Murni &amp; Leaderboard:</strong><br />
            Rekap mingguan menyajikan total pertumbuhan dalam satuan <strong>R-Multiple</strong>, memisahkan sub-rekor murni <code>XAUUSD</code> vs <code>9 Pair Forex</code>, serta menampilkan <em>Leaderboard Pair Terbaik</em>.
          </div>
          <div>
            <strong style="color:#fbbf24;">• Snapshot HD &amp; Analisa On-Demand:</strong><br />
            Mendukung perintah interaktif <code>/chart [PAIR] [TF]</code> dan <code>/technical [PAIR]</code> untuk ke-10 instrumen secara real-time.
          </div>
        </div>
      </div>

      <div>
        <div class="sec-eyebrow" style="margin-bottom: 5px;">05 • Ringkasan Uji Kuantitatif &amp; Ketahanan Risiko (Data Riil MT5 Broker)</div>
        <div class="val-metrics-4" style="margin-bottom: 8px;">
          <div class="vm-box">
            <div class="vm-val">+9.37R</div>
            <div class="vm-lbl">Median 100 Transaksi</div>
            <div class="vm-sub">+6.94% pertumbuhan bersih pada risiko konservatif 0.75%/posisi.</div>
          </div>
          <div class="vm-box">
            <div class="vm-val">56.4%–59.1%</div>
            <div class="vm-lbl">Pencapaian TP1+ (BEP)</div>
            <div class="vm-sub">Mayoritas posisi mencapai titik bebas risiko (<em>Risk-Free Breakeven</em>).</div>
          </div>
          <div class="vm-box">
            <div class="vm-val">6.20%</div>
            <div class="vm-lbl">Median Max Drawdown</div>
            <div class="vm-sub">Sangat terkendali di bawah batas toleransi akun institusi / Prop Firm.</div>
          </div>
          <div class="vm-box">
            <div class="vm-val">9 / 9 Lulus</div>
            <div class="vm-lbl">Anti Curve-Fitting</div>
            <div class="vm-sub">100% grid variasi parameter tetap profitabel + tahan 2x pelebaran spread.</div>
          </div>
        </div>

        <table class="clean-table">
          <thead>
            <tr>
              <th>Metode Pengujian Kuantitatif</th>
              <th>Cakupan &amp; Skenario Uji</th>
              <th>Hasil Terukur</th>
              <th>Kesimpulan Kelayakan Produksi</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>Head-to-Head A/B Backtest</strong></td>
              <td>Model Generasi Lama vs <em>Dual-Gear 2026</em> (+ biaya spread &amp; slippage)</td>
              <td class="mono">-12.94R &rarr; +7.75R s/d +10.33R</td>
              <td><span class="pill pill-pos">LULUS • EDGE POSITIF</span></td>
            </tr>
            <tr>
              <td><strong>Parameter Surface Stress Test</strong></td>
              <td>9 kombinasi ambang selektivitas &times; jarak Stop Loss berbasis volatilitas</td>
              <td class="mono">100% (9/9 Sel Profitabel)</td>
              <td><span class="pill pill-pos">LULUS • BEBAS OVERFIT</span></td>
            </tr>
            <tr>
              <td><strong>Execution Friction Stress Test</strong></td>
              <td>Simulasi lonjakan biaya spread &amp; slippage <code>2.0x</code> lipat kondisi normal</td>
              <td class="mono">Tetap Positif (+2.04R)</td>
              <td><span class="pill pill-pos">LULUS • TAHAN SPREAD</span></td>
            </tr>
            <tr>
              <td><strong>Monte Carlo Simulation</strong></td>
              <td>5.000 jalur acak pengurutan transaksi &amp; guncangan eksekusi (risiko 0.75%)</td>
              <td class="mono">Risk of Ruin 0.16% (DD &ge; 20%)</td>
              <td><span class="pill pill-pos">LULUS • RISIKO TERKENDALI</span></td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="disclaimer-box">
        <strong>Pernyataan Manajemen Risiko &amp; Kepatuhan:</strong> Seluruh sinyal dan analitik kuantitatif disusun secara algoritmik dari data harga real-time broker untuk tujuan informasi dan dukungan keputusan, bukan janji imbal hasil pasti. Kinerja historis dan hasil simulasi statistik tidak menjamin hasil identik di masa depan; disiplin ukuran lot (disarankan 0.5%–1.0% risiko per transaksi) tetap menjadi kunci utama pelestarian modal.
      </div>
    </div>

    <div class="page-footer">
      <span>&copy; 2026 The Founder Algorithmic Systems • Engineered by Syord Sitanala</span>
      <span>Halaman 4 / 4</span>
    </div>
  </section>

</body>
</html>`;

async function main() {
  const fileName = 'The_Founder_MultiAsset_Quant_Upgrade_2026.pdf';
  const outputDirs = [
    path.join(rootDir, 'docs'),
    path.join(rootDir, 'public', 'tenants', 'founder', 'docs')
  ];

  for (const dir of [...outputDirs, previewDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const browser = await puppeteer.launch({
    executablePath: chromePath,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=medium']
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1240, height: 1754, deviceScaleFactor: 2 });
    await page.setContent(htmlContent, { waitUntil: 'networkidle0', timeout: 30000 });

    const pdfBuffer = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: 0, right: 0, bottom: 0, left: 0 }
    });

    for (const dir of outputDirs) {
      const fullPath = path.join(dir, fileName);
      fs.writeFileSync(fullPath, pdfBuffer);
      console.log(`✅ PDF tersimpan: ${fullPath} (${(pdfBuffer.length / 1024).toFixed(1)} KB)`);
    }

    // Render PNG per halaman untuk inspeksi visual kualitas tinggi
    const sheets = await page.$$('.sheet');
    console.log(`🖼️  Merender ${sheets.length} halaman PNG untuk inspeksi visual...`);
    for (let i = 0; i < sheets.length; i++) {
      const pngPath = path.join(previewDir, `page_${i + 1}.png`);
      await sheets[i].screenshot({ path: pngPath });
      console.log(`   • Halaman ${i + 1}: ${pngPath}`);
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('❌ Gagal merender PDF Investor:', err);
  process.exit(1);
});
