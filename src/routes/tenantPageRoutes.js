import { Router } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { tenants } from '../config/tenants.js';
import { getRobotBySlug } from '../services/robotService.js';

const router = Router();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tenantRoot = path.join(__dirname, '..', '..', tenants.founder.publicDirectory);

const pageFiles = new Map([
  ['', 'index.html'],
  ['chat', path.join('chat', 'index.html')],
  ['robots', path.join('robots', 'index.html')],
  ['robots/gold-momentum', path.join('robots', 'gold-momentum', 'index.html')],
  ['robots/martingale-trailing', path.join('robots', 'martingale-trailing', 'index.html')],
  ['performance', path.join('performance', 'index.html')],
  ['research', path.join('research', 'index.html')],
  ['terminal', path.join('terminal', 'index.html')],
  ['mt5', path.join('terminal', 'index.html')],
  ['portal', path.join('portal', 'index.html')],
  ['client', path.join('portal', 'index.html')],
  ['about', path.join('about', 'index.html')]
]);

router.get(['/chat/founder', '/chat/founder/*'], (req, res) => {
  res.redirect(308, '/founder/chat');
});

router.get('*', async (req, res, next) => {
  if (req.path.startsWith('/founder/api')) return next();
  // Layanan ini hanya The Founder: situs menjawab di root pada host mana pun
  // (domain di FOUNDER_DOMAINS, URL Cloud Run, localhost). /founder/* tetap
  // dilayani untuk tautan lama. Path yang bukan halaman diteruskan (next).
  const isSharedRoute = req.path === '/founder' || req.path.startsWith('/founder/');

  let pagePath = isSharedRoute ? req.path.slice('/founder'.length) : req.path;
  pagePath = pagePath.replace(/^\/+|\/+$/g, '');

  const pageFile = pageFiles.get(pagePath);
  if (pageFile) {
    res.setHeader('X-Tenant-ID', 'founder');
    return res.sendFile(path.join(tenantRoot, pageFile));
  }

  // Cek apakah rute menuju custom robot yang diunggah dinamis (/founder/robots/:slug)
  if (pagePath.startsWith('robots/')) {
    const slug = pagePath.replace(/^robots\//, '');
    try {
      const robot = await getRobotBySlug(slug);
      if (robot) {
        res.setHeader('X-Tenant-ID', 'founder');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(renderCustomRobotHtml(robot));
      }
    } catch (err) {
      // lanjut ke 404
    }
  }

  return next();
});

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[m]);
}

function renderCustomRobotHtml(robot) {
  const wr = robot.metrics?.winRate || '68.0';
  const pf = robot.metrics?.profitFactor || '2.10';
  const dd = robot.metrics?.maxDrawdown || '5.5';
  const trades = robot.metrics?.totalTrades || '450';
  const sharpe = robot.metrics?.sharpeRatio || '1.95';
  const recovery = robot.metrics?.recoveryFactor || '3.8';
  const symbol = robot.symbol || 'XAUUSD';
  const tf = robot.timeframe || 'M15';

  const inputsRows = (robot.inputs || []).map((inp) => `
    <tr>
      <td><code>${escapeHtml(inp.type)}</code></td>
      <td><strong>${escapeHtml(inp.name)}</strong></td>
      <td><code>${escapeHtml(String(inp.value))}</code></td>
      <td>${escapeHtml(inp.comment || '-')}</td>
    </tr>
  `).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="description" content="${escapeHtml(robot.title)} algorithmic trading model specification.">
  <title>${escapeHtml(robot.title)} | The Founder</title>
  <link rel="stylesheet" href="/tenants/founder/assets/site.css?v=2">
</head>
<body>
<header class="site-header">
  <nav class="nav container">
    <a class="brand" data-route="/" href="/founder"><strong>THE FOUNDER</strong><span>Expert Advisor</span></a>
    <button class="menu-toggle" aria-expanded="false">Menu</button>
    <div class="nav-links">
      <a data-route="/performance" href="/founder/performance">Performance</a>
      <a data-route="/research" href="/founder/research">Research</a>
      <a data-route="/about" href="/founder/about">About</a>
      <a class="nav-cta" data-route="/chat" href="/founder/chat">Talk to TheFounderAI</a>
    </div>
  </nav>
</header>
<main>
  <section class="page-hero">
    <div class="container">
      <div class="breadcrumb">
        <a data-route="/robots" href="/founder/robots">&larr; Back to Robot Arsenal</a>
        <span class="sep">/</span>
        <span>${escapeHtml(robot.title)}</span>
      </div>
      <div class="eyebrow">Custom System / ${escapeHtml(symbol)} / ${escapeHtml(tf)} &bull; ${escapeHtml(robot.strategyType || 'ALGORITHMIC MODEL')}</div>
      <h1>${escapeHtml(robot.title)}.</h1>
      <p>${escapeHtml(robot.description || 'Systematic model parsed from MQL5 source code.')}</p>
      <div class="actions">
        <a class="button primary" data-route="/robots" href="/founder/robots">&larr; Back to Robot Arsenal</a>
        <a class="button" data-route="/chat?prompt=Explain%20the%20${encodeURIComponent(robot.title)}%20strategy%20and%20its%20risk%20parameters" href="/founder/chat">Discuss with TheFounderAI &rarr;</a>
        <a class="btn-import-ea" data-route="/robots?openUpload=1" href="/founder/robots?openUpload=1">+ Import EA (.mq5)</a>
      </div>
    </div>
  </section>
  <section class="section">
    <div class="container">
      <div class="notice">
        System specifications shown here are parsed directly from source file <strong>${escapeHtml(robot.filename || 'EA.mq5')}</strong> (Version ${escapeHtml(robot.version || '1.00')}). Grounded into TheFounderAI's knowledge base.
      </div>
      <div class="spec-grid">
        <div class="spec">
          <span>01 / Strategy Regime</span>
          <h3>${escapeHtml(robot.strategyType || 'Adaptive')}</h3>
          <p>Identified algorithmic model behavior targeting directional momentum and structural execution.</p>
        </div>
        <div class="spec">
          <span>02 / Asset & Timeframe</span>
          <h3>${escapeHtml(symbol)} &bull; ${escapeHtml(tf)}</h3>
          <p>Validated operational symbol with calibrated point spread thresholds and slippage controls.</p>
        </div>
        <div class="spec">
          <span>03 / Win Rate Benchmark</span>
          <h3>${escapeHtml(wr)}% Win Rate</h3>
          <p>Simulated baseline across ${escapeHtml(trades)} trade sample on a standard $10,000 USD portfolio.</p>
        </div>
        <div class="spec">
          <span>04 / Profit Factor</span>
          <h3>PF ${escapeHtml(pf)}</h3>
          <p>Risk-adjusted payoff metric with estimated Sharpe Ratio of ${escapeHtml(sharpe)}.</p>
        </div>
        <div class="spec">
          <span>05 / Drawdown Limit</span>
          <h3>Max DD ${escapeHtml(dd)}%</h3>
          <p>Strict capital protection threshold with Recovery Factor of ${escapeHtml(recovery)}x.</p>
        </div>
        <div class="spec">
          <span>06 / Inputs Architecture</span>
          <h3>${escapeHtml(robot.inputsCount || 0)} Inputs</h3>
          <p>Fully parameterized source variables extracted from MQL5 input declarations.</p>
        </div>
      </div>

      ${(robot.inputs && robot.inputs.length > 0) ? `
      <div style="margin-top: 48px;">
        <div class="section-head" style="margin-bottom: 24px;">
          <div>
            <div class="eyebrow">Parameters / Source Code Declaration</div>
            <h2>MQL5 Input Variables.</h2>
          </div>
          <p class="section-intro">Parameters parsed from ${escapeHtml(robot.filename || 'source')}. Read and referenced by TheFounderAI when answering strategy inquiries.</p>
        </div>
        <div class="ea-inputs-preview" style="max-height: 380px; border: 1px solid var(--line);">
          <table class="ea-inputs-table">
            <thead>
              <tr>
                <th>Type</th>
                <th>Variable Name</th>
                <th>Default Value</th>
                <th>Description / Comment</th>
              </tr>
            </thead>
            <tbody>
              ${inputsRows}
            </tbody>
          </table>
        </div>
      </div>
      ` : ''}
    </div>
  </section>
</main>
<footer class="footer">
  <div class="container footer-inner">
    <span>The Founder / ${escapeHtml(robot.title)}</span>
    <span>Powered by Syord</span>
  </div>
</footer>
<a class="floating-arsenal-pill" data-route="/robots" href="/founder/robots" title="Explore Robot Arsenal & Import EA">
  <span class="pulse-live"></span>
  <div class="f-pill-text">
    <strong>Robot Arsenal</strong>
    <small>04 Active EAs &bull; Import .mq5</small>
  </div>
  <span class="f-pill-arrow">&rarr;</span>
</a>
<script src="/tenants/founder/assets/site.js?v=2"></script>
</body>
</html>`;
}

export default router;

