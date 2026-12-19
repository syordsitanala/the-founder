import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const htmlContent = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <title>Blueprint Fitur Ambisius Expert Advisor - The Founder</title>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@300;400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600;700&display=swap');

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    body {
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      color: #1e293b;
      background: #ffffff;
      line-height: 1.6;
      font-size: 10pt;
    }

    .page {
      padding: 0;
      position: relative;
    }

    .page-break {
      page-break-after: always;
      break-after: page;
    }

    .avoid-break {
      page-break-inside: avoid;
      break-inside: avoid;
    }

    /* ─── COVER PAGE ─── */
    .cover-page {
      height: 100vh;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      background: linear-gradient(145deg, #07121b 0%, #0c1a27 50%, #050b11 100%);
      color: #ffffff;
      padding: 60px 48px;
      position: relative;
      overflow: hidden;
    }

    .cover-page::before {
      content: '';
      position: absolute;
      top: -80px;
      right: -80px;
      width: 400px;
      height: 400px;
      background: radial-gradient(circle, rgba(16, 185, 129, 0.22) 0%, rgba(0,0,0,0) 70%);
      border-radius: 50%;
    }

    .cover-page::after {
      content: '';
      position: absolute;
      bottom: -100px;
      left: -100px;
      width: 450px;
      height: 450px;
      background: radial-gradient(circle, rgba(59, 130, 246, 0.18) 0%, rgba(0,0,0,0) 70%);
      border-radius: 50%;
    }

    .cover-header {
      position: relative;
      z-index: 2;
    }

    .cover-brand {
      display: inline-flex;
      align-items: center;
      gap: 12px;
      padding: 8px 16px;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 6px;
      font-size: 8.5pt;
      font-weight: 700;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: #38bdf8;
    }

    .cover-brand-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #10b981;
      box-shadow: 0 0 10px #10b981;
    }

    .cover-body {
      position: relative;
      z-index: 2;
      margin-top: auto;
      margin-bottom: auto;
    }

    .cover-badge-row {
      display: flex;
      gap: 8px;
      margin-bottom: 22px;
    }

    .cover-badge {
      font-size: 7.5pt;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      padding: 5px 12px;
      border-radius: 4px;
      background: rgba(16, 185, 129, 0.15);
      border: 1px solid rgba(16, 185, 129, 0.4);
      color: #34d399;
    }

    .cover-badge.alt {
      background: rgba(56, 189, 248, 0.15);
      border-color: rgba(56, 189, 248, 0.4);
      color: #38bdf8;
    }

    .cover-title {
      font-size: 27pt;
      font-weight: 800;
      line-height: 1.18;
      letter-spacing: -0.02em;
      color: #f8fafc;
      margin-bottom: 18px;
    }

    .cover-title span {
      background: linear-gradient(90deg, #38bdf8, #34d399);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }

    .cover-subtitle {
      font-size: 11pt;
      line-height: 1.6;
      color: #94a3b8;
      max-width: 580px;
      margin-bottom: 28px;
    }

    .cover-pillars-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 12px;
      margin-top: 10px;
    }

    .cover-pillar-card {
      background: rgba(15, 23, 42, 0.6);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 8px;
      padding: 14px;
    }

    .cover-pillar-num {
      font-family: 'JetBrains Mono', monospace;
      font-size: 8pt;
      color: #10b981;
      font-weight: 700;
      margin-bottom: 4px;
    }

    .cover-pillar-title {
      font-size: 9pt;
      font-weight: 700;
      color: #f1f5f9;
      margin-bottom: 2px;
    }

    .cover-pillar-desc {
      font-size: 7.5pt;
      color: #64748b;
      line-height: 1.35;
    }

    .cover-footer {
      position: relative;
      z-index: 2;
      border-top: 1px solid rgba(255, 255, 255, 0.1);
      padding-top: 20px;
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      font-size: 8pt;
      color: #64748b;
    }

    .cover-meta strong {
      color: #cbd5e1;
      display: block;
      font-size: 8.5pt;
    }

    /* ─── INTERIOR PAGE TYPOGRAPHY & LAYOUT ─── */
    .section-header {
      margin-bottom: 24px;
      padding-bottom: 12px;
      border-bottom: 2px solid #e2e8f0;
      position: relative;
    }

    .section-header::after {
      content: '';
      position: absolute;
      bottom: -2px;
      left: 0;
      width: 60px;
      height: 2px;
      background: #0284c7;
    }

    .section-eyebrow {
      font-size: 7.5pt;
      font-weight: 700;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: #0284c7;
      margin-bottom: 4px;
    }

    .section-title {
      font-size: 16pt;
      font-weight: 800;
      color: #0f172a;
      letter-spacing: -0.01em;
    }

    .subsection-title {
      font-size: 11.5pt;
      font-weight: 700;
      color: #1e293b;
      margin: 18px 0 8px;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .subsection-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      border-radius: 4px;
      background: #e0f2fe;
      color: #0284c7;
      font-size: 9pt;
      font-weight: 700;
    }

    p {
      margin-bottom: 10px;
      color: #334155;
      text-align: justify;
    }

    /* ─── CALLOUT ALERT BOXES ─── */
    .alert-box {
      border-radius: 6px;
      padding: 12px 16px;
      margin: 14px 0;
      font-size: 9pt;
      display: flex;
      gap: 12px;
    }

    .alert-box.info {
      background: #f0f9ff;
      border-left: 4px solid #0284c7;
      color: #0369a1;
    }

    .alert-box.danger {
      background: #fef2f2;
      border-left: 4px solid #ef4444;
      color: #991b1b;
    }

    .alert-box.success {
      background: #f0fdf4;
      border-left: 4px solid #10b981;
      color: #065f46;
    }

    .alert-box.warning {
      background: #fffbeb;
      border-left: 4px solid #f59e0b;
      color: #92400e;
    }

    .alert-title {
      font-weight: 700;
      margin-bottom: 2px;
      display: block;
    }

    /* ─── FEATURE PILLARS CARDS ─── */
    .feature-card {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 16px 18px;
      margin-bottom: 18px;
      position: relative;
    }

    .feature-card.primary {
      border-top: 3px solid #0284c7;
    }

    .feature-card.emerald {
      border-top: 3px solid #10b981;
    }

    .feature-card.amber {
      border-top: 3px solid #f59e0b;
    }

    .feature-card.rose {
      border-top: 3px solid #f43f5e;
    }

    .feature-card.indigo {
      border-top: 3px solid #6366f1;
    }

    .feature-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      margin-bottom: 10px;
    }

    .feature-title-wrap h3 {
      font-size: 11.5pt;
      font-weight: 700;
      color: #0f172a;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .feature-tag {
      font-size: 7pt;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      padding: 3px 8px;
      border-radius: 3px;
      background: #e2e8f0;
      color: #475569;
    }

    .feature-tag.zero-cost {
      background: #dcfce7;
      color: #15803d;
      border: 1px solid #bbf7d0;
    }

    .feature-body {
      font-size: 9pt;
      color: #334155;
    }

    .feature-points {
      list-style: none;
      margin: 10px 0 0 0;
      padding: 0;
    }

    .feature-points li {
      position: relative;
      padding-left: 16px;
      margin-bottom: 6px;
      font-size: 8.8pt;
      line-height: 1.45;
    }

    .feature-points li::before {
      content: '▸';
      position: absolute;
      left: 0;
      color: #0284c7;
      font-weight: bold;
    }

    /* ─── TABLES ─── */
    .styled-table {
      width: 100%;
      border-collapse: collapse;
      margin: 14px 0;
      font-size: 8.5pt;
    }

    .styled-table th {
      background: #0f172a;
      color: #ffffff;
      text-align: left;
      padding: 9px 12px;
      font-weight: 700;
      letter-spacing: 0.03em;
    }

    .styled-table td {
      padding: 9px 12px;
      border-bottom: 1px solid #e2e8f0;
      color: #334155;
      vertical-align: top;
    }

    .styled-table tr:nth-child(even) td {
      background: #f8fafc;
    }

    .badge-status {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 3px;
      font-size: 7pt;
      font-weight: 700;
      text-transform: uppercase;
    }

    .badge-status.free {
      background: #dcfce7;
      color: #15803d;
    }

    .badge-status.paid {
      background: #fee2e2;
      color: #991b1b;
    }

    /* ─── ARCHITECTURE BOX ─── */
    .arch-flow {
      background: #09121d;
      color: #e2e8f0;
      border-radius: 6px;
      padding: 14px 18px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 7.8pt;
      line-height: 1.6;
      margin: 14px 0;
      border: 1px solid #1e293b;
    }

    .arch-flow .accent {
      color: #38bdf8;
      font-weight: 600;
    }

    .arch-flow .success {
      color: #34d399;
      font-weight: 600;
    }

    .arch-flow .warning {
      color: #fbbf24;
    }

    /* ─── ROADMAP CARDS ─── */
    .roadmap-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
      margin-top: 12px;
    }

    .roadmap-card {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 12px 14px;
    }

    .roadmap-badge {
      font-size: 7pt;
      font-weight: 700;
      text-transform: uppercase;
      color: #0284c7;
      margin-bottom: 4px;
      display: block;
    }

    .roadmap-title {
      font-size: 9.5pt;
      font-weight: 700;
      color: #0f172a;
      margin-bottom: 6px;
    }

    .roadmap-card ul {
      list-style: none;
      padding-left: 0;
      font-size: 8pt;
      color: #475569;
    }

    .roadmap-card li {
      margin-bottom: 3px;
      padding-left: 12px;
      position: relative;
    }

    .roadmap-card li::before {
      content: '•';
      position: absolute;
      left: 0;
      color: #10b981;
    }
  </style>
</head>
<body>

  <!-- ==================== HALAMAN 1: COVER PAGE ==================== -->
  <div class="page cover-page page-break">
    <div class="cover-header">
      <div class="cover-brand">
        <span class="cover-brand-dot"></span>
        The Founder Algorithmic Systems
      </div>
    </div>

    <div class="cover-body">
      <div class="cover-badge-row">
        <span class="cover-badge">Edisi Khusus 2026</span>
        <span class="cover-badge alt">100% Zero-Cost Architecture</span>
        <span class="cover-badge">MetaTrader 5 Native</span>
      </div>

      <h1 class="cover-title">
        BLUEPRINT FITUR AMBISIUS<br>
        <span>EXPERT ADVISOR (EA)</span>
      </h1>

      <p class="cover-subtitle">
        Panduan Strategis dan Spesifikasi Rekayasa Sistem Kuantitatif: Solusi Perlindungan Risiko AI, Penjaga Tantangan Prop Firm, Pendeteksi Overfitting, dan Monitoring Akun Real-Time Tanpa Biaya Berlangganan.
      </p>

      <div class="cover-pillars-grid">
        <div class="cover-pillar-card">
          <div class="cover-pillar-num">PILAR 01</div>
          <div class="cover-pillar-title">Economic News Shield</div>
          <div class="cover-pillar-desc">Pelindung lonjakan volatilitas ekstrem berita merah (NFP/CPI/FOMC).</div>
        </div>
        <div class="cover-pillar-card">
          <div class="cover-pillar-num">PILAR 02</div>
          <div class="cover-pillar-title">Prop Firm Guardian</div>
          <div class="cover-pillar-desc">Sentinel pencegah diskualifikasi batas drawdown 5% akun tantangan.</div>
        </div>
        <div class="cover-pillar-card">
          <div class="cover-pillar-num">PILAR 03</div>
          <div class="cover-pillar-title">Overfitting Scanner</div>
          <div class="cover-pillar-desc">Audit kesehatan kurva backtest & stress test Walk-Forward multi-regime.</div>
        </div>
      </div>
    </div>

    <div class="cover-footer">
      <div class="cover-meta">
        <strong>Disusun Oleh: Tim Kuantitatif & Sistem Algoritmik The Founder</strong>
        The Founder Platform • Google Cloud & MetaTrader 5 Engine
      </div>
      <div>
        <strong>Status Dokumen: Blueprint Strategis</strong>
        September 2026 • Versi Dokumen 1.0
      </div>
    </div>
  </div>

  <!-- ==================== HALAMAN 2: EXECUTIVE SUMMARY & ANALISIS MASALAH ==================== -->
  <div class="page page-break" style="padding-top: 10px;">
    <div class="section-header">
      <div class="section-eyebrow">RINGKASAN EKSEKUTIF &amp; LATAR BELAKANG</div>
      <h2 class="section-title">Mengapa 90% Robot Trading Gagal di Akun Riil?</h2>
    </div>

    <p>
      Dunia *algorithmic trading* dan *Expert Advisor (EA)* saat ini berada pada era disrupsi besar. Ribuan trader dan developer mampu memprogram robot berbasis indikator teknikal dengan kurva backtest yang tampak sempurna (win rate di atas 90%). Namun, data industri menunjukkan fakta tragis: <strong>lebih dari 90% akun robot trading mengalami *Margin Call* atau kehancuran saldo dalam tempo 90 hari pertama di pasar riil</strong>.
    </p>

    <div class="alert-box danger avoid-break">
      <div style="font-size: 16pt;">⚠️</div>
      <div>
        <span class="alert-title">Fakta Krusial: Algoritma Jarang Gagal Karena Rumus Matematisnya</span>
        Robot trading hancur bukan karena rumus matematikanya salah, melainkan karena robot tersebut "buta" terhadap faktor-faktor eksternal pasar yang tidak tercakup dalam formula teknikal murni: lonjakan likuiditas berita ekonomi, pergeseran rezim pasar, dan jebakan korelasi portofolio tersembunyi.
      </div>
    </div>

    <div class="subsection-title">
      <span class="subsection-icon">✕</span>
      Empat Pembunuh Terbesar Robot Trading Konvensional
    </div>

    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 16px;" class="avoid-break">
      <div style="background: #fff1f2; border: 1px solid #fecdd3; border-radius: 6px; padding: 12px;">
        <strong style="color: #be123c; font-size: 9pt; display: block; margin-bottom: 3px;">1. Tabrakan Berita Merah (News Spikes)</strong>
        <p style="font-size: 8.2pt; color: #4c0519; margin: 0;">Rilis berita berdampak tinggi (NFP, CPI, suku bunga FOMC) memicu slippage ratusan pips dan melebarkan spread secara liar, merontokkan robot scalping dan grid/martingale.</p>
      </div>
      <div style="background: #fff7ed; border: 1px solid #fed7aa; border-radius: 6px; padding: 12px;">
        <strong style="color: #c2410c; font-size: 9pt; display: block; margin-bottom: 3px;">2. Diskualifikasi Aturan Prop Firm</strong>
        <p style="font-size: 8.2pt; color: #7c2d12; margin: 0;">Aturan batas *Max Daily Drawdown (5.00%)* pada akun evaluasi (FTMO, FundedNext) sangat kejam. Pelanggaran 0.01% selama 3 detik langsung mematikan akun modal $100.000.</p>
      </div>
      <div style="background: #fefce8; border: 1px solid #fef08a; border-radius: 6px; padding: 12px;">
        <strong style="color: #a16207; font-size: 9pt; display: block; margin-bottom: 3px;">3. Ilusi Curve-Fitting (Overfitting)</strong>
        <p style="font-size: 8.2pt; color: #713f12; margin: 0;">Robot dioptimasi berlebihan untuk "menghafal" data harga masa lalu. Ketika karakter pasar berubah (*Regime Shift*), robot tidak sanggup beradaptasi.</p>
      </div>
      <div style="background: #f5f3ff; border: 1px solid #ddd6fe; border-radius: 6px; padding: 12px;">
        <strong style="color: #6d28d9; font-size: 9pt; display: block; margin-bottom: 3px;">4. Tabrakan Korelasi Portofolio</strong>
        <p style="font-size: 8.2pt; color: #4c1d95; margin: 0;">Trader memasang beberapa robot di pair berbeda tanpa sadar bahwa posisinya searah melawan US Dollar, melipatgandakan risiko kerugian secara serentak.</p>
      </div>
    </div>

    <div class="subsection-title">
      <span class="subsection-icon">💡</span>
      Visi Baru Platform The Founder: Institutional Command Center
    </div>
    <p>
      Melalui integrasi arsitektur kuantitatif yang kita kembangkan, platform <strong>The Founder</strong> berevolusi dari sekadar penampil katalog robot web menjadi <strong>Sistem Komando Kuantitatif Kelas Institusi</strong>. Platform ini memberdayakan trader dengan sensor perlindungan risiko otomatis, audit kode mendalam, dan pemantauan akun live yang beroperasi <strong>100% GRATIS tanpa biaya sewa cloud pihak ketiga</strong>.
    </p>

    <div class="alert-box success avoid-break">
      <div style="font-size: 16pt;">🛡️</div>
      <div>
        <span class="alert-title">Prinsip Rekayasa Zero-Cost (Rp 0 Selamanya)</span>
        Seluruh fitur cerdas dalam blueprint ini dirancang memanfaatkan <strong>Official Python MetaTrader 5 Library</strong> resmi MetaQuotes (Gratis), <strong>Google Cloud Run Free Tier</strong> (Gratis 2 juta request/bulan), dan <strong>Telegram / WhatsApp Bot Webhook</strong> tanpa memerlukan langganan MetaApi atau VPS Windows berbayar.
      </div>
    </div>
  </div>

  <!-- ==================== HALAMAN 3: PILAR 1 & 2 ==================== -->
  <div class="page page-break" style="padding-top: 10px;">
    <div class="section-header">
      <div class="section-eyebrow">FITUR AMBISIUS 01 &amp; 02</div>
      <h2 class="section-title">Perlindungan Berita Merah &amp; Aturan Prop Firm</h2>
    </div>

    <!-- PILAR 1 -->
    <div class="feature-card rose avoid-break">
      <div class="feature-head">
        <div class="feature-title-wrap">
          <h3><span>🛡️</span> Pilar 1: AI "Red-Flag" Economic News Shield &amp; Volatility Guard</h3>
        </div>
        <span class="feature-tag zero-cost">100% Gratis</span>
      </div>
      <div class="feature-body">
        <p>
          Rilis data makroekonomi berkategori <em>High Impact</em> (ditandai folder merah) adalah pembunuh nomor satu robot trading. Sistem ini mengintegrasikan pemantau kalender ekonomi otomatis yang bekerja sebagai perisai dini sebelum volatilitas pasar meledak.
        </p>
        <ul class="feature-points">
          <li><strong>Kalender Makro Real-Time Gratis:</strong> Service background Cloud Run secara on-demand melakukan sinkronisasi jadwal berita ekonomi dunia (Forex Factory / Investing.com) tanpa API komersial berbayar.</li>
          <li><strong>Sensor Lonjakan Pips Historis:</strong> Sistem menghitung riwayat deviasi harga rata-rata instrumen (misal: XAUUSD rata-rata melonjak 350 pips pasca rilis Non-Farm Payrolls).</li>
          <li><strong>Pencegah Eksekusi Otomatis (Auto-Cooldown):</strong> Mengirimkan sinyal otomatis 30 menit sebelum berita rilis untuk membekukan pembukaan posisi baru oleh EA dan memperlebar trailing stop pelindung.</li>
          <li><strong>Sirene Peringatan Multi-Channel:</strong> Memberi notifikasi instan ke WhatsApp &amp; Telegram: <em>"Perhatian: 20 menit menuju rilis US CPI. Status EA: Diistirahatkan sementara hingga spread normal."</em></li>
        </ul>
      </div>
    </div>

    <!-- PILAR 2 -->
    <div class="feature-card amber avoid-break">
      <div class="feature-head">
        <div class="feature-title-wrap">
          <h3><span>🎯</span> Pilar 2: Prop Firm Challenge Guardian (FTMO / FundedNext Sentinel)</h3>
        </div>
        <span class="feature-tag zero-cost">100% Gratis</span>
      </div>
      <div class="feature-body">
        <p>
          Tantangan akun pendanaan modal besar ($50.000 s/d $200.000) menuntut disiplin batas risiko yang sangat matematis. Kesalahan floating sesaat dapat mendiskualifikasi akun seketika. Fitur ini dirancang khusus sebagai pengawal aturan akun evaluasi Anda.
        </p>
        <ul class="feature-points">
          <li><strong>Sinkronisasi Jam Server Broker (00:00 Reset Time):</strong> Mengalkulasi batas <em>Max Daily Loss</em> secara presisi berdasarkan saldo akun pada pergantian hari waktu server broker.</li>
          <li><strong>Speedometer Risiko Real-Time:</strong> Menampilkan meteran visual interaktif di terminal: persentase batas kerugian harian yang telah terpakai, sisa buffer kerugian dalam dollar, dan jarak menuju batas diskualifikasi.</li>
          <li><strong>AI Circuit Breaker:</strong> Memprediksi probabilitas menyentuh daily drawdown sebelum pasar tutup berdasarkan ukuran lot posisi yang sedang mengambang.</li>
          <li><strong>Emergency Hard-Stop:</strong> Secara darurat memutus otorisasi trading dan melikuidasi posisi jika floating kerugian mendekati 4.80% (sebelum menyentuh batas mutlak 5.00% prop firm).</li>
        </ul>
      </div>
    </div>

    <div class="arch-flow avoid-break">
      <div class="accent"># ALUR LOGIKA PENGAWALAN ATURAN PROP FIRM (ZERO-COST PIPELINE)</div>
      <div>[Server Broker MT5] ──► <span class="warning">Sync Reset Saldo Jam 00:00 Server</span></div>
      <div>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;▼</div>
      <div>[The Founder Risk Engine] ──► <span class="success">Hitung: Batas Rugi Hari Ini = Saldo * 5%</span></div>
      <div>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;▼</div>
      <div>[Floating Drawdown &gt; 4.5%] ──► <span class="warning">Trigger Telegram Siren Alert &amp; Kunci Sesi Trading</span></div>
    </div>
  </div>

  <!-- ==================== HALAMAN 4: PILAR 3 & 4 ==================== -->
  <div class="page page-break" style="padding-top: 10px;">
    <div class="section-header">
      <div class="section-eyebrow">FITUR AMBISIUS 03 &amp; 04</div>
      <h2 class="section-title">Audit Overfitting &amp; Dokter Kode MQL5</h2>
    </div>

    <!-- PILAR 3 -->
    <div class="feature-card emerald avoid-break">
      <div class="feature-head">
        <div class="feature-title-wrap">
          <h3><span>🧬</span> Pilar 3: AI Overfitting Scanner &amp; Walk-Forward Robustness Score</h3>
        </div>
        <span class="feature-tag zero-cost">100% Gratis</span>
      </div>
      <div class="feature-body">
        <p>
          Banyak trader terpedaya oleh hasil backtest indah yang sebenarnya merupakan jebakan ilusi <em>Curve-Fitting</em>. Robot hanya menghafal masa lalu dan rapuh terhadap perubahan dinamika harga. Fitur ini melakukan uji stres ilmiah terhadap setiap strategi.
        </p>
        <ul class="feature-points">
          <li><strong>Audit Proporsi Stop Loss vs Take Profit:</strong> Mendeteksi parameter anomali berisiko tinggi (contoh: strategi dengan Take Profit 4 pips tetapi Stop Loss 150 pips yang rentan hancur dalam 1 trade).</li>
          <li><strong>Simulasi Walk-Forward Analysis (WFA):</strong> Membagi data tick historis menjadi segmen <em>In-Sample</em> dan <em>Out-of-Sample</em> untuk menguji apakah algoritma konsisten mencetak alpha pada data yang belum pernah dilihat sebelumnya.</li>
          <li><strong>Stress Test 3 Rezim Pasar:</strong> Menguji performa robot di tiga kondisi pasar berbeda: (1) Strong Trending, (2) Choppy Sideway, dan (3) Krisis Volatilitas Tinggi.</li>
          <li><strong>Sertifikasi Robo-Health Score:</strong> Memberikan skor kuantitatif terstandarisasi (skala 0 - 100). Skor di atas 80 membuktikan bahwa EA memenuhi standar ketahanan institusional.</li>
        </ul>
      </div>
    </div>

    <!-- PILAR 4 -->
    <div class="feature-card primary avoid-break">
      <div class="feature-head">
        <div class="feature-title-wrap">
          <h3><span>🩺</span> Pilar 4: MQL5 Code Doctor &amp; Vulnerability Auto-Auditor</h3>
        </div>
        <span class="feature-tag zero-cost">100% Gratis</span>
      </div>
      <div class="feature-body">
        <p>
          Banyak file EA buatan sendiri atau hasil unduhan komunitas memiliki kelemahan kode tersembunyi yang berakibat fatal: <em>memory leaks</em>, loop tanpa henti saat server broker *re-quote*, hingga ketiadaan penanganan selip harga (*slippage*).
        </p>
        <ul class="feature-points">
          <li><strong>Pemeriksaan Statis Kode MQL5:</strong> Pengguna cukup mengunggah file <code>.mq5</code> atau menempelkan potongan kode ke antarmuka The Founder. Engine AI akan memindai seluruh sintaks program.</li>
          <li><strong>Deteksi Kegagalan Return Code:</strong> Memverifikasi apakah fungsi <code>OrderSend()</code> mengecek kode balasan broker (seperti <code>TRADE_RETCODE_DONE</code>, <code>TRADE_RETCODE_REQUOTE</code>, atau <code>TRADE_RETCODE_NO_MONEY</code>).</li>
          <li><strong>Validasi Akun Hedging vs Netting:</strong> Memastikan algoritma kompatibel dengan aturan penanganan posisi di server broker internasional.</li>
          <li><strong>Tombol Auto-Refactor:</strong> Cukup satu kali klik, AI The Founder akan menyusun ulang kode MQL5 yang berantakan menjadi kode yang bersih, efisien, berstandar industri, dan bebas bug eksekusi.</li>
        </ul>
      </div>
    </div>

    <div class="alert-box info avoid-break">
      <div style="font-size: 16pt;">💡</div>
      <div>
        <span class="alert-title">Keunggulan Bagi Pengembang EA Pemula &amp; Profesional</span>
        Fitur ini menghemat ratusan jam proses trial-and-error manual. Developer tidak perlu lagi mempertaruhkan uang sungguhan untuk menemukan kelemahan koding di akun riil.
      </div>
    </div>
  </div>

  <!-- ==================== HALAMAN 5: PILAR 5 & 6 ==================== -->
  <div class="page page-break" style="padding-top: 10px;">
    <div class="section-header">
      <div class="section-eyebrow">FITUR AMBISIUS 05 &amp; 06</div>
      <h2 class="section-title">Matriks Korelasi &amp; Copilot AI WhatsApp</h2>
    </div>

    <!-- PILAR 5 -->
    <div class="feature-card indigo avoid-break">
      <div class="feature-head">
        <div class="feature-title-wrap">
          <h3><span>🔀</span> Pilar 5: Multi-EA Cross-Correlation &amp; Hidden Exposure Matrix</h3>
        </div>
        <span class="feature-tag zero-cost">100% Gratis</span>
      </div>
      <div class="feature-body">
        <p>
          Ketika trader menjalankan lebih dari satu robot secara bersamaan, risiko sistemik terbesar adalah <em>Korelasi Tersembunyi</em>. Trader mengira telah melakukan diversifikasi, padahal portofolio mereka menumpuk risiko ke satu arah yang sama.
        </p>
        <ul class="feature-points">
          <li><strong>Heatmap Korelasi Posisi Real-Time:</strong> Menganalisis seluruh posisi mengambang dari seluruh robot yang terpasang di akun Anda.</li>
          <li><strong>Deteksi Tumpukan Risiko Mata Uang Tunggal:</strong> Mengidentifikasi jika akun membuka BUY XAUUSD, BUY EURUSD, dan SELL USDCHF secara serentak (artinya 100% bertaruh melawan mata uang US Dollar).</li>
          <li><strong>Kalkulasi Komposit Value at Risk (VaR):</strong> Memperkirakan potensi lonjakan drawdown jika terjadi pergerakan tiba-tiba pada indeks Dollar (DXY).</li>
          <li><strong>Rekomendasi Rebalancing Otomatis:</strong> Memberikan panduan taktis untuk membatasi jumlah lot maksimal pada instrumen yang berkorelasi tinggi di atas koefisien 0.85.</li>
        </ul>
      </div>
    </div>

    <!-- PILAR 6 -->
    <div class="feature-card emerald avoid-break">
      <div class="feature-head">
        <div class="feature-title-wrap">
          <h3><span>📱</span> Pilar 6: AI Trade Copilot &amp; "Second Opinion" via WhatsApp / Telegram</h3>
        </div>
        <span class="feature-tag zero-cost">100% Gratis</span>
      </div>
      <div class="feature-body">
        <p>
          Mengubah aplikasi pesan singkat di smartphone Anda menjadi terminal konsultan kuantitatif pribadi yang terhubung langsung dengan saldo akun investor Anda setiap saat.
        </p>
        <ul class="feature-points">
          <li><strong>Konsultasi Risiko Instan:</strong> Anda dapat mengirim pesan ke bot WhatsApp: <em>"Timmy, saya mau Buy Emas di 4350 lot 0.1 dengan SL 4338. Cek akun saya apakah aman?"</em></li>
          <li><strong>Analisis Margin &amp; Drawdown Real-Time:</strong> Timmy AI memeriksa saldo live, sisa margin bebas, dan posisi berjalan akun investor Anda, lalu menyajikan kalkulasi matematis objektif: <em>"Risiko Anda hanya $120 (0.2% dari modal). Margin level tetap aman di atas 300.000%."</em></li>
          <li><strong>Rapor Eksekutif Pagi Hari (Wall Street Style):</strong> Setiap pukul 06:00 WIB, bot otomatis mengirimkan ringkasan performa 24 jam terakhir (win rate, total profit dollar/pips, dan evaluasi kepatuhan strategi).</li>
        </ul>
      </div>
    </div>

    <div class="alert-box warning avoid-break">
      <div style="font-size: 16pt;">🔔</div>
      <div>
        <span class="alert-title">Sirene Darurat Otomatis (Emergency Siren)</span>
        Jika akun mengalami floating minus mendadak di atas 5% atau terdeteksi order yang lupa dipasangi Stop Loss saat pasar bergejolak, bot akan memicu pesan peringatan prioritas tinggi ke ponsel Anda dalam hitungan detik.
      </div>
    </div>
  </div>

  <!-- ==================== HALAMAN 6: PILAR 7 & ANALISIS BIAYA ==================== -->
  <div class="page page-break" style="padding-top: 10px;">
    <div class="section-header">
      <div class="section-eyebrow">FITUR AMBISIUS 07 &amp; EFISIENSI BIAYA</div>
      <h2 class="section-title">Portal Portofolio Publik &amp; Matriks Nol Biaya</h2>
    </div>

    <!-- PILAR 7 -->
    <div class="feature-card primary avoid-break">
      <div class="feature-head">
        <div class="feature-title-wrap">
          <h3><span>🌐</span> Pilar 7: Public Audited Portfolio Portal &amp; Investor Pitching</h3>
        </div>
        <span class="feature-tag zero-cost">100% Gratis</span>
      </div>
      <div class="feature-body">
        <p>
          Bagi pengembang EA yang ingin menjual lisensi robot atau mencari investor modal kelolaan, portal portofolio independen yang elegan adalah senjata pemasaran terbaik tanpa harus menautkan link ke situs publik pihak ketiga seperti Myfxbook.
        </p>
        <ul class="feature-points">
          <li><strong>Verifikasi Kredensial Broker Resmi:</strong> Menampilkan badge otentikasi live dari server RoboForex atau broker pilihan Anda secara matematis.</li>
          <li><strong>Privacy Shield Formula EA:</strong> Menampilkan transparansi riwayat keuntungan dan drawdown, namun menyamarkan titik Stop Loss / Take Profit spesifik agar formula rahasia robot Anda tidak dicuri orang.</li>
          <li><strong>Kalkulator Simulasi Pertumbuhan Interaktif:</strong> Calon investor dapat memasukkan angka investasi mereka untuk melihat proyeksi keuntungan historis yang terukur.</li>
        </ul>
      </div>
    </div>

    <div class="subsection-title">
      <span class="subsection-icon">💰</span>
      Matriks Komparasi: Solusi Komersial vs Arsitektur The Founder
    </div>

    <table class="styled-table avoid-break">
      <thead>
        <tr>
          <th>Komponen Sistem</th>
          <th>Solusi Komersial Tradisional</th>
          <th>Arsitektur The Founder (Zero-Cost)</th>
          <th>Status Biaya</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><strong>API Cloud Bridge MT5</strong></td>
          <td>MetaApi SaaS Cloud ($2.5 - $5/bln per akun)</td>
          <td>Official MetaTrader 5 Python IPC Bridge</td>
          <td><span class="badge-status free">100% Gratis</span></td>
        </tr>
        <tr>
          <td><strong>Server Hosting Web</strong></td>
          <td>Sewa VPS Windows ($15 - $25/bulan)</td>
          <td>Google Cloud Run Serverless (Free Tier)</td>
          <td><span class="badge-status free">100% Gratis</span></td>
        </tr>
        <tr>
          <td><strong>Database Telemetri</strong></td>
          <td>Database PostgreSQL / MySQL Berbayar</td>
          <td>Google Firebase Firestore (Spark Plan)</td>
          <td><span class="badge-status free">100% Gratis</span></td>
        </tr>
        <tr>
          <td><strong>Kecerdasan AI Quant</strong></td>
          <td>Konsultan Analis / Langganan ChatGPT Plus ($20/bln)</td>
          <td>Google Gemini 2.5 AI SDK Native Integration</td>
          <td><span class="badge-status free">100% Gratis</span></td>
        </tr>
        <tr>
          <td><strong>Sistem Sirene Pesan</strong></td>
          <td>Twilio SMS Gateway ($0.05 per pesan)</td>
          <td>WhatsApp Cloud API &amp; Telegram Bot API</td>
          <td><span class="badge-status free">100% Gratis</span></td>
        </tr>
        <tr style="background: #f1f5f9; font-weight: 700;">
          <td colspan="2">TOTAL ESTIMASI BIAYA TAHUNAN</td>
          <td style="color: #047857;">Rp 0 / TAHUN (HEMAT HINGGA RP 9.000.000+)</td>
          <td><span class="badge-status free">BEBAS BIAYA</span></td>
        </tr>
      </tbody>
    </table>
  </div>

  <!-- ==================== HALAMAN 7: ROADMAP IMPLEMENTASI & KESIMPULAN ==================== -->
  <div class="page" style="padding-top: 10px;">
    <div class="section-header">
      <div class="section-eyebrow">ROADMAP EKSEKUSI &amp; KESIMPULAN</div>
      <h2 class="section-title">Rencana Aksi Pengembangan 4 Fase</h2>
    </div>

    <p>
      Untuk mewujudkan ketujuh pilar fitur ambisius di atas secara terstruktur dan teruji tanpa menimbulkan gangguan pada sistem yang sudah stabil, pengembangan dibagi ke dalam empat fase rilis strategis:
    </p>

    <div class="roadmap-grid avoid-break">
      <div class="roadmap-card">
        <span class="roadmap-badge">FASE 01 • FONDASI RISIKO</span>
        <div class="roadmap-title">Sentinel &amp; Emergency Sirens</div>
        <ul>
          <li>Integrasi webhook notifikasi WhatsApp / Telegram.</li>
          <li>Sensor pemantau floating drawdown &gt; 5%.</li>
          <li>Deteksi order berjalan tanpa Stop Loss.</li>
          <li>Rapor harian eksekutif otomatis jam 06:00 WIB.</li>
        </ul>
      </div>

      <div class="roadmap-card">
        <span class="roadmap-badge">FASE 02 • PERLINDUNGAN EKSTERNAL</span>
        <div class="roadmap-title">News Shield &amp; Prop Firm Guard</div>
        <ul>
          <li>Koneksi kalender ekonomi berita merah (NFP/CPI).</li>
          <li>Perhitungan otomatis jam reset server 00:00.</li>
          <li>Speedometer batas harian Prop Firm (FTMO 5%).</li>
          <li>Sinyal peringatan jeda trading pra-berita.</li>
        </ul>
      </div>

      <div class="roadmap-card">
        <span class="roadmap-badge">FASE 03 • KECERDASAN STRATEGI</span>
        <div class="roadmap-title">Overfitting Scanner &amp; Code Doctor</div>
        <ul>
          <li>Fitur bedah kode MQL5 (.mq5) di web.</li>
          <li>Pemeriksaan validasi return code broker.</li>
          <li>Kalkulasi skor kesehatan strategi (Robo-Health Score).</li>
          <li>Generator refactoring kode instan dengan AI.</li>
        </ul>
      </div>

      <div class="roadmap-card">
        <span class="roadmap-badge">FASE 04 • SKALABILITAS PORTOFOLIO</span>
        <div class="roadmap-title">Whale Aggregator &amp; Public Portal</div>
        <ul>
          <li>Matriks korelasi posisi multi-EA real-time.</li>
          <li>Konsolidasi multi-akun broker ke 1 dashboard.</li>
          <li>Halaman portal portofolio publik terverifikasi.</li>
          <li>Kalkulator simulasi pertumbuhan untuk investor.</li>
        </ul>
      </div>
    </div>

    <div class="subsection-title" style="margin-top: 24px;">
      <span class="subsection-icon">🏁</span>
      Kesimpulan &amp; Langkah Berikutnya
    </div>
    <p>
      Membangun ekosistem trading algoritmik kelas dunia tidak selalu membutuhkan modal infrastruktur yang mahal. Dengan memanfaatkan keunggulan ekosistem <strong>Google Cloud Platform Free Tier</strong>, kekuatan kecerdasan buatan <strong>Gemini AI</strong>, dan pustaka resmi <strong>MetaTrader 5 Python</strong>, platform <strong>The Founder</strong> memiliki keunggulan kompetitif yang belum pernah dimiliki oleh solusi ritel mana pun di pasar.
    </p>

    <div class="alert-box success avoid-break" style="margin-top: 14px;">
      <div style="font-size: 16pt;">🚀</div>
      <div>
        <span class="alert-title">Kesiapan Eksekusi</span>
        Pondasi sistem pada service ini (backend Node.js, Python Bridge, terminal live telemetri, dan database Firestore) telah teruji stabil 100%. Kita dapat segera memulai pengembangan <strong>Fase 1 (Sirene Peringatan Risiko Telegram/WhatsApp &amp; Rapor Harian)</strong> kapan saja Anda siap.
      </div>
    </div>

    <div style="margin-top: 30px; text-align: center; font-size: 8pt; color: #94a3b8; border-top: 1px solid #e2e8f0; padding-top: 12px;">
      &copy; 2026 The Founder Algorithmic Systems • Quantitative Infrastructure &amp; Risk Sentinel Edition
    </div>
  </div>

</body>
</html>`;

async function generatePdf() {
  console.log('🚀 Memulai pembuatan PDF Blueprint Fitur Ambisius...');

  const outputDirs = [
    path.join(rootDir, 'public', 'tenants', 'founder', 'docs'),
    path.join(rootDir, 'docs'),
    path.join('C:\\Users\\JOSH\\.gemini\\antigravity-ide\\brain\\849ad1df-685c-4eb6-96ae-e680d105a3db')
  ];

  for (const dir of outputDirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const browser = await puppeteer.launch({
    executablePath: chromePath,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=medium']
  });

  const page = await browser.newPage();
  await page.setContent(htmlContent, { waitUntil: 'networkidle0' });

  const pdfBuffer = await page.pdf({
    format: 'A4',
    printBackground: true,
    margin: {
      top: '14mm',
      bottom: '16mm',
      left: '12mm',
      right: '12mm'
    },
    displayHeaderFooter: true,
    headerTemplate: `
      <div style="font-size: 7.5pt; font-family: 'Plus Jakarta Sans', sans-serif; color: #94a3b8; width: 100%; padding: 0 14mm; display: flex; justify-content: space-between; border-bottom: 1px solid #f1f5f9; padding-bottom: 4px;">
        <span>THE FOUNDER • QUANTITATIVE EA BLUEPRINT</span>
        <span>ZERO-COST INSTITUTIONAL ARCHITECTURE</span>
      </div>
    `,
    footerTemplate: `
      <div style="font-size: 7.5pt; font-family: 'Plus Jakarta Sans', sans-serif; color: #94a3b8; width: 100%; padding: 0 14mm; display: flex; justify-content: space-between; border-top: 1px solid #f1f5f9; padding-top: 4px;">
        <span>MetaTrader 5 &amp; Google Cloud Integration</span>
        <span>Halaman <span class="pageNumber"></span> dari <span class="totalPages"></span></span>
      </div>
    `
  });

  await browser.close();

  const fileName = 'Blueprint_Fitur_Ambisius_Expert_Advisor_The_Founder.pdf';

  for (const dir of outputDirs) {
    const fullPath = path.join(dir, fileName);
    fs.writeFileSync(fullPath, pdfBuffer);
    console.log(`✅ Berhasil menyimpan PDF di: ${fullPath} (${(pdfBuffer.length / 1024).toFixed(1)} KB)`);
  }

  console.log('\n🎉 Selesai! PDF berkualitas tinggi telah berhasil dibuat.');
}

generatePdf().catch((err) => {
  console.error('❌ Gagal membuat PDF:', err);
  process.exit(1);
});
