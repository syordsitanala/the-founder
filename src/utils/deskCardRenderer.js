/**
 * ============================================================
 * deskCardRenderer.js — Retina Visual Performance Card Renderer (JPEG)
 * ============================================================
 * Merender 3 desain kartu performa live akun #39353843 per Desk:
 *   1. DAILY      : Dark Obsidian High-Contrast + Giant Neon % + Session Bars
 *   2. WEEKLY     : Clean Editorial Off-White + Mon–Fri Bars + 2 Dark Stat Pills
 *   3. CUMULATIVE : Clean Editorial Off-White + Since Day One Curve + 3 Dark Pills (+25% Goal)
 *
 * Kompatibel penuh dengan Cloud Run Alpine (/usr/bin/chromium-browser)
 * maupun Windows lokal (Chrome / Edge).
 * ============================================================
 */

import fs from 'node:fs';
import puppeteer from 'puppeteer-core';

const BROWSER_CANDIDATES = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
].filter(Boolean);

export function resolveChromiumExecutablePath() {
  const found = BROWSER_CANDIDATES.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  if (!found) {
    throw new Error(
      'Chromium/Chrome tidak ditemukan untuk merender kartu performa. ' +
      'Pastikan PUPPETEER_EXECUTABLE_PATH diset atau Chrome/Chromium terpasang.'
    );
  }
  return found;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtUsdSmart(val, { withSign = false, forceDecimals = null } = {}) {
  const n = Number(val || 0);
  const abs = Math.abs(n);
  const hasCents = Math.abs(Math.round(abs * 100) % 100) > 0;
  const decimals = forceDecimals !== null ? forceDecimals : (hasCents ? 2 : 0);
  const str = abs.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  });
  const sign = n < 0 ? '-' : (withSign ? '+' : '');
  return `${sign}$${str}`;
}

function fmtHeroPct(val) {
  const n = Number(val || 0);
  const abs = Math.abs(n);
  const digits = abs >= 100 ? 0 : (abs >= 10 ? 1 : 2);
  return `${n >= 0 ? '+' : '-'}${abs.toFixed(digits)}%`;
}

function fmtBarPct(val, digits = 2) {
  const n = Number(val || 0);
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

// ============================================================
// 1. TEMPLATE HTML KARTU HARIAN (DARK HIGH-CONTRAST — GAYA FOTO #1)
// ============================================================

function buildDailyDarkCardHtml(snapshot) {
  const { desk, deskMeta, accountLogin, daily } = snapshot;
  const isGoldDesk = desk === 'GOLD_NASDAQ';
  const isNegative = daily.netUsd < 0;

  // Aksen khas per grup: Neon Lime-Gold (#D9FF00) untuk Gold & Nasdaq, Electric Mint (#00F59B) untuk Forex
  const accent = isNegative
    ? '#FF5C6C'
    : (isGoldDesk ? '#DCFF00' : '#00F59B');
  const accentGlow = isNegative
    ? 'rgba(255, 92, 108, 0.20)'
    : (isGoldDesk ? 'rgba(220, 255, 0, 0.18)' : 'rgba(0, 245, 155, 0.18)');
  const badgeTint = isGoldDesk ? '#FDE047' : '#34D399';

  const bars = daily.bars || [];
  const maxAbsPct = Math.max(
    1.5,
    ...bars.map((b) => Math.abs(Number(b.pct || 0)))
  );

  const barColumnsHtml = bars.map((b) => {
    const absPct = Math.abs(Number(b.pct || 0));
    const ratio = Math.min(1, absPct / maxAbsPct);
    const heightPx = b.state === 'upcoming' || b.state === 'empty'
      ? 10
      : Math.max(28, Math.round(32 + ratio * 124));

    let barBg = accent;
    let valText = fmtBarPct(b.pct, 2);
    let valColor = '#FFFFFF';
    let ringStyle = b.isToday ? `box-shadow: 0 0 24px ${accentGlow};` : '';

    if (b.state === 'loss') {
      barBg = '#FF5C6C';
      valColor = '#FDA4AF';
      ringStyle = '';
    } else if (b.state === 'flat') {
      barBg = '#475569';
      valText = '0.00%';
      valColor = '#94A3B8';
    } else if (b.state === 'upcoming' || b.state === 'empty') {
      barBg = 'rgba(148, 163, 184, 0.14)';
      valText = '—';
      valColor = '#475569';
      ringStyle = '';
    }

    return `
      <div class="bar-col">
        <div class="bar-val" style="color:${valColor}">${escapeHtml(valText)}</div>
        <div class="bar-fill" style="height:${heightPx}px; background:${barBg}; ${ringStyle}"></div>
        <div class="bar-day ${b.isToday ? 'today' : ''}">${escapeHtml(b.label)}</div>
      </div>
    `;
  }).join('');

  const topMoverHtml = daily.topSymbol
    ? `<span class="meta-sep">•</span><span>Top: <b>${escapeHtml(daily.topSymbol.symbol)} ${escapeHtml(fmtUsdSmart(daily.topSymbol.netUsd, { withSign: true, forceDecimals: 2 }))}</b></span>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap');
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 540px;
    height: 590px;
    background: #050608;
    font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    color: #FFFFFF;
    overflow: hidden;
  }
  .card {
    width: 540px;
    height: 590px;
    padding: 34px 36px 26px 36px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    position: relative;
    background:
      radial-gradient(circle at 82% 14%, ${accentGlow} 0%, rgba(0,0,0,0) 52%),
      linear-gradient(180deg, #07090D 0%, #040507 100%);
  }
  .top-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .desk-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.11);
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: #E2E8F0;
  }
  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: ${badgeTint};
    box-shadow: 0 0 8px ${badgeTint};
  }
  .date-tag {
    font-size: 11.5px;
    font-weight: 600;
    color: #94A3B8;
  }
  .hero-block {
    margin-top: 8px;
  }
  .balance-line {
    font-size: 31px;
    font-weight: 800;
    letter-spacing: -0.025em;
    color: #F8FAFC;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .arrow {
    color: #64748B;
    font-weight: 600;
    font-size: 24px;
  }
  .giant-pct {
    font-size: 102px;
    font-weight: 800;
    line-height: 0.98;
    letter-spacing: -0.045em;
    color: ${accent};
    margin-top: 8px;
  }
  .sub-strip {
    margin-top: 14px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 7px 13px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.055);
    font-size: 12.5px;
    font-weight: 600;
    color: #CBD5E1;
  }
  .sub-strip b {
    color: #FFFFFF;
    font-weight: 700;
  }
  .meta-sep {
    color: #475569;
  }
  .bars-wrap {
    margin-top: auto;
    padding-top: 18px;
  }
  .bars-grid {
    display: grid;
    grid-template-columns: repeat(${Math.max(bars.length, 1)}, 1fr);
    gap: 14px;
    align-items: end;
    height: 204px;
    padding-bottom: 4px;
  }
  .bar-col {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    height: 100%;
  }
  .bar-val {
    font-size: 13.5px;
    font-weight: 800;
    letter-spacing: -0.02em;
    margin-bottom: 7px;
    text-align: left;
  }
  .bar-fill {
    width: 100%;
    border-radius: 4px;
  }
  .bar-day {
    margin-top: 9px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: #94A3B8;
  }
  .bar-day.today {
    color: #FFFFFF;
  }
  .footer-line {
    margin-top: 14px;
    padding-top: 11px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    justify-content: space-between;
    font-size: 10px;
    font-weight: 600;
    color: #64748B;
    letter-spacing: 0.02em;
  }
</style>
</head>
<body>
  <div class="card">
    <div>
      <div class="top-row">
        <div class="desk-pill">
          <span class="live-dot"></span>
          <span>${escapeHtml(deskMeta.title)} • #${escapeHtml(accountLogin)}</span>
        </div>
        <div class="date-tag">${escapeHtml(daily.dateLabelId)}</div>
      </div>

      <div class="hero-block">
        <div class="balance-line">
          <span>${escapeHtml(fmtUsdSmart(daily.startBalance, { forceDecimals: 2 }))}</span>
          <span class="arrow">→</span>
          <span>${escapeHtml(fmtUsdSmart(daily.endBalance, { forceDecimals: 2 }))}</span>
        </div>
        <div class="giant-pct">${escapeHtml(fmtHeroPct(daily.pct))}</div>
        <div class="sub-strip">
          <span>Net Today: <b>${escapeHtml(fmtUsdSmart(daily.netUsd, { withSign: true, forceDecimals: 2 }))}</b></span>
          ${topMoverHtml}
        </div>
      </div>
    </div>

    <div class="bars-wrap">
      <div class="bars-grid">
        ${barColumnsHtml}
      </div>
      <div class="footer-line">
        <span>Verified Live MT5 #${escapeHtml(accountLogin)} • Isolated ${escapeHtml(deskMeta.shortName)} PnL</span>
        <span>Non-Martingale Autopilot</span>
      </div>
    </div>
  </div>
</body>
</html>`;
}

// ============================================================
// 2. TEMPLATE HTML KARTU MINGGUAN (EDITORIAL LIGHT — GAYA FOTO #2)
// ============================================================

function buildWeeklyEditorialCardHtml(snapshot) {
  const { desk, deskMeta, accountLogin, weekly } = snapshot;
  const isGoldDesk = desk === 'GOLD_NASDAQ';
  const isNegative = weekly.netUsd < 0;

  const heroColor = isNegative ? '#DC2626' : (isGoldDesk ? '#058842' : '#047857');
  const barTopColor = isGoldDesk ? '#12B76A' : '#10B981';
  const barBottomColor = isGoldDesk ? '#058842' : '#047857';
  const tagAccent = isGoldDesk ? '#B45309' : '#0369A1';
  const tagBg = isGoldDesk ? '#FEF3C7' : '#E0F2FE';

  const bars = weekly.bars || [];
  const maxAbsPct = Math.max(
    1.5,
    ...bars.map((b) => Math.abs(Number(b.pct || 0)))
  );

  const barsHtml = bars.map((b) => {
    const absPct = Math.abs(Number(b.pct || 0));
    const ratio = Math.min(1, absPct / maxAbsPct);

    let heightPx = 8;
    let fillStyle = 'background: #CBD5E1;';
    let topText = '—';
    let statusClass = 'status-muted';

    if (b.state === 'profit') {
      heightPx = Math.max(30, Math.round(30 + ratio * 112));
      fillStyle = `background: linear-gradient(180deg, ${barTopColor} 0%, ${barBottomColor} 100%);`;
      topText = fmtBarPct(b.pct, 1);
      statusClass = 'status-profit';
    } else if (b.state === 'loss') {
      heightPx = Math.max(22, Math.round(22 + ratio * 80));
      fillStyle = 'background: linear-gradient(180deg, #F97066 0%, #DC2626 100%);';
      topText = fmtBarPct(b.pct, 1);
      statusClass = 'status-loss';
    } else if (b.state === 'flat' && b.dealsCount > 0) {
      heightPx = 14;
      fillStyle = 'background: #94A3B8;';
      topText = '0.0%';
    }

    return `
      <div class="w-col">
        <div class="w-bar-area">
          <div class="w-val">${escapeHtml(topText)}</div>
          <div class="w-bar" style="height:${heightPx}px; ${fillStyle}"></div>
        </div>
        <div class="w-day">${escapeHtml(b.label)}</div>
        <div class="w-status ${statusClass}">${escapeHtml(b.statusText)}</div>
      </div>
    `;
  }).join('');

  const denomDays = Math.max(weekly.activeDaysCount, 1);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  @import url('https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@1&family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap');
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 540px;
    height: 620px;
    background: #F4F5F7;
    font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    color: #0F172A;
    overflow: hidden;
  }
  .card {
    width: 540px;
    height: 620px;
    padding: 32px 34px 26px 34px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    background: #F4F5F7;
  }
  .header-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .eyebrow {
    font-family: 'Instrument Serif', Georgia, 'Times New Roman', serif;
    font-style: italic;
    font-size: 21px;
    color: #475569;
    letter-spacing: -0.01em;
    white-space: nowrap;
  }
  .desk-chip {
    padding: 5px 11px;
    border-radius: 999px;
    font-size: 9.5px;
    font-weight: 800;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: ${tagAccent};
    background: ${tagBg};
    white-space: nowrap;
    flex-shrink: 0;
  }
  .hero-pct {
    font-size: 88px;
    font-weight: 800;
    line-height: 0.98;
    letter-spacing: -0.045em;
    color: ${heroColor};
    margin-top: 6px;
  }
  .balance-row {
    margin-top: 10px;
    font-size: 22px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #111827;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .balance-row .arr {
    color: #9CA3AF;
    font-weight: 600;
    font-size: 18px;
  }
  .chart-box {
    margin-top: 20px;
    background: #EAECEF;
    border-radius: 18px;
    padding: 20px 20px 16px 20px;
    background-image: linear-gradient(rgba(15, 23, 42, 0.045) 1px, transparent 1px);
    background-size: 100% 38px;
  }
  .w-grid {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 12px;
    align-items: end;
  }
  .w-col {
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .w-bar-area {
    height: 168px;
    width: 100%;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    align-items: center;
  }
  .w-val {
    font-size: 12px;
    font-weight: 800;
    color: #1E293B;
    margin-bottom: 6px;
  }
  .w-bar {
    width: 100%;
    border-radius: 7px 7px 4px 4px;
  }
  .w-day {
    margin-top: 9px;
    font-size: 12px;
    font-weight: 800;
    color: #1E293B;
  }
  .w-status {
    margin-top: 2px;
    font-size: 10px;
    font-weight: 700;
  }
  .status-profit { color: #058842; }
  .status-loss { color: #DC2626; }
  .status-muted { color: #94A3B8; }

  .pills-row {
    margin-top: 14px;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  .stat-pill {
    background: #0D1117;
    color: #FFFFFF;
    border-radius: 14px;
    padding: 14px 18px;
  }
  .pill-label {
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: #94A3B8;
  }
  .pill-val {
    margin-top: 5px;
    font-size: 23px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #FFFFFF;
  }
  .micro-foot {
    margin-top: 12px;
    display: flex;
    justify-content: space-between;
    font-size: 9.5px;
    font-weight: 600;
    color: #64748B;
  }
</style>
</head>
<body>
  <div class="card">
    <div>
      <div class="header-top">
        <div class="eyebrow">${escapeHtml(weekly.eyebrowEn)}</div>
        <div class="desk-chip">${escapeHtml(deskMeta.shortName)} • #${escapeHtml(accountLogin)}</div>
      </div>
      <div class="hero-pct">${escapeHtml(fmtHeroPct(weekly.pct))}</div>
      <div class="balance-row">
        <span>${escapeHtml(fmtUsdSmart(weekly.startBalance, { forceDecimals: 2 }))}</span>
        <span class="arr">→</span>
        <span>${escapeHtml(fmtUsdSmart(weekly.endBalance, { forceDecimals: 2 }))}</span>
      </div>

      <div class="chart-box">
        <div class="w-grid">
          ${barsHtml}
        </div>
      </div>
    </div>

    <div>
      <div class="pills-row">
        <div class="stat-pill">
          <div class="pill-label">Profit This Week</div>
          <div class="pill-val">${escapeHtml(fmtUsdSmart(weekly.netUsd, { withSign: true, forceDecimals: 2 }))}</div>
        </div>
        <div class="stat-pill">
          <div class="pill-label">Green Sessions</div>
          <div class="pill-val">${weekly.greenDaysCount} / ${denomDays} days</div>
        </div>
      </div>
      <div class="micro-foot">
        <span>PT Trive Invest Futures • Account #${escapeHtml(accountLogin)} (${escapeHtml(deskMeta.shortName)} Desk)</span>
        <span>100% Autopilot • Non-Martingale</span>
      </div>
    </div>
  </div>
</body>
</html>`;
}

// ============================================================
// 3. TEMPLATE HTML KARTU SINCE DAY ONE CURVE (GAYA FOTO #3)
// ============================================================

function buildCumulativeCurveCardHtml(snapshot) {
  const { desk, deskMeta, accountLogin, cumulative } = snapshot;
  const isGoldDesk = desk === 'GOLD_NASDAQ';

  const lineColor = isGoldDesk ? '#1447E6' : '#0284C7';
  const tagAccent = isGoldDesk ? '#1D4ED8' : '#0369A1';
  const tagBg = isGoldDesk ? '#DBEAFE' : '#E0F2FE';

  const pts = cumulative.curvePoints || [];
  const balances = pts.map((p) => Number(p.balance || cumulative.baseCapitalUsd));
  const refBal = Number(cumulative.chartReferenceBalance || cumulative.goal.targetBalanceUsd);

  const minVal = Math.min(...balances, cumulative.baseCapitalUsd);
  const maxDataVal = Math.max(...balances, refBal);
  const span = Math.max(100, maxDataVal - minVal);
  const padBottom = span * 0.14;
  const padTop = span * 0.14;
  const yMin = minVal - padBottom;
  const yMax = maxDataVal + padTop;

  const svgW = 432;
  const svgH = 178;
  const plotLeft = 14;
  const plotRight = svgW - 14;
  const plotTop = 18;
  const plotBottom = svgH - 28;

  const mapX = (idx) => {
    if (pts.length <= 1) return (plotLeft + plotRight) / 2;
    return plotLeft + (idx / (pts.length - 1)) * (plotRight - plotLeft);
  };
  const mapY = (val) => {
    const ratio = (val - yMin) / Math.max(1, yMax - yMin);
    return plotBottom - ratio * (plotBottom - plotTop);
  };

  const coords = pts.map((p, i) => ({
    x: Math.round(mapX(i) * 10) / 10,
    y: Math.round(mapY(p.balance) * 10) / 10,
    label: p.label
  }));

  const linePath = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x} ${c.y}`).join(' ');
  const areaPath = coords.length > 0
    ? `${linePath} L ${coords[coords.length - 1].x} ${plotBottom} L ${coords[0].x} ${plotBottom} Z`
    : '';

  const refY = Math.round(mapY(refBal) * 10) / 10;

  const nodesSvg = coords.map((c) => `
    <circle cx="${c.x}" cy="${c.y}" r="5.2" fill="#FFFFFF" stroke="${lineColor}" stroke-width="3" />
    <text x="${c.x}" y="${svgH - 6}" text-anchor="middle" font-size="10" font-weight="700" fill="#64748B">${escapeHtml(c.label)}</text>
  `).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  @import url('https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@1&family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap');
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 540px;
    height: 620px;
    background: #F4F5F7;
    font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    color: #0F172A;
    overflow: hidden;
  }
  .card {
    width: 540px;
    height: 620px;
    padding: 32px 34px 26px 34px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    background: #F4F5F7;
  }
  .header-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .eyebrow {
    font-family: 'Instrument Serif', Georgia, 'Times New Roman', serif;
    font-style: italic;
    font-size: 21px;
    color: #475569;
    white-space: nowrap;
  }
  .desk-chip {
    padding: 5px 11px;
    border-radius: 999px;
    font-size: 9.5px;
    font-weight: 800;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: ${tagAccent};
    background: ${tagBg};
    white-space: nowrap;
    flex-shrink: 0;
  }
  .hero-pct {
    font-size: 88px;
    font-weight: 800;
    line-height: 0.98;
    letter-spacing: -0.045em;
    color: ${lineColor};
    margin-top: 6px;
  }
  .balance-row {
    margin-top: 10px;
    font-size: 22px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #111827;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .balance-row .arr {
    color: #9CA3AF;
    font-weight: 600;
    font-size: 18px;
  }
  .curve-box {
    margin-top: 20px;
    background: #EAECEF;
    border-radius: 18px;
    padding: 18px 20px 12px 20px;
  }
  .pills-3 {
    margin-top: 14px;
    display: grid;
    grid-template-columns: 1.2fr 0.85fr 1.05fr;
    gap: 10px;
  }
  .stat-pill {
    background: #0D1117;
    color: #FFFFFF;
    border-radius: 14px;
    padding: 13px 15px;
  }
  .pill-label {
    font-size: 9px;
    font-weight: 700;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: #94A3B8;
  }
  .pill-val {
    margin-top: 5px;
    font-size: 20px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #FFFFFF;
  }
  .micro-foot {
    margin-top: 12px;
    display: flex;
    justify-content: space-between;
    font-size: 9.5px;
    font-weight: 600;
    color: #64748B;
  }
</style>
</head>
<body>
  <div class="card">
    <div>
      <div class="header-top">
        <div class="eyebrow">${escapeHtml(cumulative.eyebrowEn)}</div>
        <div class="desk-chip">${escapeHtml(deskMeta.shortName)} • #${escapeHtml(accountLogin)}</div>
      </div>
      <div class="hero-pct">${escapeHtml(fmtHeroPct(cumulative.totalPct))}</div>
      <div class="balance-row">
        <span>${escapeHtml(fmtUsdSmart(cumulative.baseCapitalUsd, { forceDecimals: 0 }))}</span>
        <span class="arr">→</span>
        <span>${escapeHtml(fmtUsdSmart(cumulative.currentBalance, { forceDecimals: 2 }))}</span>
      </div>

      <div class="curve-box">
        <svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="curveGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="${lineColor}" stop-opacity="0.22" />
              <stop offset="100%" stop-color="${lineColor}" stop-opacity="0.01" />
            </linearGradient>
          </defs>

          <!-- Garis referensi checkpoint / target -->
          <line x1="${plotLeft}" y1="${refY}" x2="${plotRight}" y2="${refY}" stroke="#94A3B8" stroke-width="1.3" stroke-dasharray="5 5" />
          <text x="${plotLeft + 2}" y="${Math.max(12, refY - 6)}" font-size="9.5" font-weight="700" fill="#64748B">${escapeHtml(cumulative.chartReferenceLabel)}</text>

          <!-- Area & Kurva Equity -->
          <path d="${areaPath}" fill="url(#curveGrad)" />
          <path d="${linePath}" fill="none" stroke="${lineColor}" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" />

          <!-- Titik Sesi & Label Tanggal -->
          ${nodesSvg}
        </svg>
      </div>
    </div>

    <div>
      <div class="pills-3">
        <div class="stat-pill">
          <div class="pill-label">Profit</div>
          <div class="pill-val">${escapeHtml(fmtUsdSmart(cumulative.totalNetUsd, { withSign: true, forceDecimals: 2 }))}</div>
        </div>
        <div class="stat-pill">
          <div class="pill-label">Green Days</div>
          <div class="pill-val">${cumulative.greenDaysCount}/${Math.max(cumulative.tradingDaysCount, 1)}</div>
        </div>
        <div class="stat-pill">
          <div class="pill-label">Goal (+${cumulative.goal.targetPct}%)</div>
          <div class="pill-val">${escapeHtml(fmtUsdSmart(cumulative.goal.targetBalanceUsd, { forceDecimals: 0 }))}</div>
        </div>
      </div>
      <div class="micro-foot">
        <span>Since Day One • Live MT5 #${escapeHtml(accountLogin)} (${escapeHtml(deskMeta.shortName)} Attribution)</span>
        <span>Road to +${cumulative.goal.targetPct}% Challenge</span>
      </div>
    </div>
  </div>
</body>
</html>`;
}

export function buildCardHtmlByKind(kind, snapshot) {
  if (kind === 'DAILY') return buildDailyDarkCardHtml(snapshot);
  if (kind === 'WEEKLY') return buildWeeklyEditorialCardHtml(snapshot);
  if (kind === 'CUMULATIVE') return buildCumulativeCurveCardHtml(snapshot);
  throw new Error(`Jenis kartu tidak dikenali: ${kind}`);
}

/**
 * Merender kartu performa (DAILY | WEEKLY | CUMULATIVE) menjadi Buffer JPEG Retina (2x).
 */
export async function renderDeskPerformanceCard(kind, snapshot, options = {}) {
  const html = buildCardHtmlByKind(kind, snapshot);
  const width = 540;
  const height = kind === 'DAILY' ? 590 : 620;
  const executablePath = resolveChromiumExecutablePath();

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--font-render-hinting=none'
    ]
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({
      width,
      height,
      deviceScaleFactor: options.deviceScaleFactor || 2
    });

    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 15000 });

    // Tunggu webfont siap (maksimal 2.5 detik agar tidak pernah macet bila jaringan lambat)
    await Promise.race([
      page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve())),
      new Promise((r) => setTimeout(r, 2500))
    ]);

    const buffer = await page.screenshot({
      type: 'jpeg',
      quality: options.quality || 93,
      clip: { x: 0, y: 0, width, height }
    });

    return Buffer.from(buffer);
  } finally {
    await browser.close().catch(() => {});
  }
}

export default {
  resolveChromiumExecutablePath,
  buildCardHtmlByKind,
  renderDeskPerformanceCard
};
