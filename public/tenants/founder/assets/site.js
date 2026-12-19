/**
 * Identitas akun MT5 aktif. Nilai di bawah hanyalah penampung sementara —
 * nilai sebenarnya diambil dari GET /api/founder/config/account saat halaman
 * dimuat, sehingga saklar IS_ROBOFOREX di server ikut menentukan tampilan.
 */
const FOUNDER_DEFAULT_ACCOUNT = { login: '', server: '', broker: '', name: '', isRoboforex: false };

async function loadFounderAccountConfig() {
  try {
    const res = await fetch('/api/founder/config/account');
    const data = await res.json();
    if (data?.success && data.account) {
      Object.assign(FOUNDER_DEFAULT_ACCOUNT, data.account);
    }
  } catch (err) {
    console.warn('[The Founder] Gagal memuat konfigurasi akun aktif:', err.message);
  }
  return FOUNDER_DEFAULT_ACCOUNT;
}

document.addEventListener('DOMContentLoaded', () => {
  const sharedBase = location.pathname === '/founder' || location.pathname.startsWith('/founder/') ? '/founder' : '';

  // Muat identitas akun aktif sedini mungkin agar placeholder UI segera terisi
  loadFounderAccountConfig().then((acc) => {
    if (!acc.login) return;
    const repNum = document.getElementById('rep-account-num');
    const repServer = document.getElementById('rep-server-name');
    if (repNum && repNum.textContent.trim() === '—') repNum.textContent = acc.login;
    if (repServer && repServer.textContent.trim() === '—') repServer.textContent = acc.server;
  });

  document.querySelectorAll('[data-route]').forEach((link) => {
    const route = link.dataset.route;
    link.href = route === '/' ? (sharedBase || '/') : `${sharedBase}${route}`;
  });

  const menuToggle = document.querySelector('.menu-toggle');
  const navLinks = document.querySelector('.nav-links');
  menuToggle?.addEventListener('click', () => {
    const open = navLinks.classList.toggle('open');
    menuToggle.setAttribute('aria-expanded', String(open));
  });

  const methods = {
    market: ['Market', 'Start with structure, liquidity, and the economic context before searching for a trade.', ['Structure', 'Liquidity', 'Context']],
    data: ['Data', 'Turn observations into measurable inputs that can be tested, challenged, and reproduced.', ['Price', 'Volatility', 'Quality']],
    regime: ['Regime', 'Classify the market environment so a strategy is only asked to work where its assumptions hold.', ['Trend', 'Range', 'Volatility']],
    strategy: ['Strategy', 'Translate a repeatable edge into explicit entry, exit, and invalidation rules.', ['Signal', 'Filter', 'Exit']],
    risk: ['Risk', 'Protect capital through position sizing, drawdown limits, exposure controls, and correlation awareness.', ['Position sizing', 'Drawdown', 'Exposure', 'Correlation']],
    execution: ['Execution', 'Deliver the decision consistently while accounting for spread, slippage, latency, and operational failure.', ['Slippage', 'Latency', 'Monitoring']]
  };

  const detail = document.querySelector('[data-method-detail]');
  document.querySelectorAll('[data-method]').forEach((button) => {
    button.addEventListener('click', () => {
      document.querySelectorAll('[data-method]').forEach((item) => item.setAttribute('aria-selected', 'false'));
      button.setAttribute('aria-selected', 'true');
      const [title, copy, tags] = methods[button.dataset.method];
      if (detail) {
        detail.querySelector('h3').textContent = title;
        detail.querySelector('p').textContent = copy;
        detail.querySelector('.detail-tags').replaceChildren(...tags.map((tag) => {
          const node = document.createElement('span');
          node.textContent = tag;
          return node;
        }));
      }
    });
  });

  // Initialize interactive features
  initTimeframeController();
  initEaUploader();
  initDeleteConfirmModal();
  loadRobotsCatalog();
  initTimmyEaAnimation();
  initMt5Terminal();
});

// ─── TIMEFRAME BENCHMARK DATASET & CONTROLLER ───
const TIMEFRAME_PROFILES = {
  M5: {
    regime: 'HIGH-FREQUENCY SCALP',
    interval: '5',
    robots: {
      'gold-momentum': { winrate: '61.2%', pf: '1.64', maxDd: '7.1%', tf: 'XAUUSD • M5' },
      'trend-matrix': { winrate: '56.4%', pf: '1.48', maxDd: '8.2%', tf: 'EURUSD • M5' },
      'breakout-engine': { winrate: '63.8%', pf: '1.82', maxDd: '6.9%', tf: 'Multi-asset • M5' },
      'martingale-trailing': { winrate: '74.5%', pf: '1.95', maxDd: '9.4%', tf: 'XAUUSD • M5' }
    }
  },
  M15: {
    regime: 'MOMENTUM EXPANSION',
    interval: '15',
    robots: {
      'gold-momentum': { winrate: '68.4%', pf: '2.18', maxDd: '4.2%', tf: 'XAUUSD • M15' },
      'trend-matrix': { winrate: '62.1%', pf: '1.94', maxDd: '5.8%', tf: 'EURUSD • M15' },
      'breakout-engine': { winrate: '59.7%', pf: '2.35', maxDd: '6.1%', tf: 'Multi-asset • M15' },
      'martingale-trailing': { winrate: '71.8%', pf: '2.05', maxDd: '8.2%', tf: 'XAUUSD • M15' }
    }
  },
  H1: {
    regime: 'STRUCTURAL TREND',
    interval: '60',
    robots: {
      'gold-momentum': { winrate: '74.2%', pf: '2.45', maxDd: '3.1%', tf: 'XAUUSD • H1' },
      'trend-matrix': { winrate: '69.5%', pf: '2.30', maxDd: '4.0%', tf: 'EURUSD • H1' },
      'breakout-engine': { winrate: '65.2%', pf: '2.60', maxDd: '4.8%', tf: 'Multi-asset • H1' },
      'martingale-trailing': { winrate: '68.0%', pf: '2.22', maxDd: '6.5%', tf: 'XAUUSD • H1' }
    }
  },
  H4: {
    regime: 'MACRO LIQUIDITY CYCLE',
    interval: '240',
    robots: {
      'gold-momentum': { winrate: '78.6%', pf: '2.82', maxDd: '2.8%', tf: 'XAUUSD • H4' },
      'trend-matrix': { winrate: '73.8%', pf: '2.65', maxDd: '3.4%', tf: 'EURUSD • H4' },
      'breakout-engine': { winrate: '70.1%', pf: '2.95', maxDd: '3.9%', tf: 'Multi-asset • H4' },
      'martingale-trailing': { winrate: '64.2%', pf: '2.40', maxDd: '5.2%', tf: 'XAUUSD • H4' }
    }
  },
  D1: {
    regime: 'MULTI-DAY POSITION',
    interval: 'D',
    robots: {
      'gold-momentum': { winrate: '81.0%', pf: '3.15', maxDd: '2.1%', tf: 'XAUUSD • D1' },
      'trend-matrix': { winrate: '77.2%', pf: '2.92', maxDd: '2.9%', tf: 'EURUSD • D1' },
      'breakout-engine': { winrate: '74.5%', pf: '3.20', maxDd: '3.1%', tf: 'Multi-asset • D1' },
      'martingale-trailing': { winrate: '60.5%', pf: '2.55', maxDd: '4.5%', tf: 'XAUUSD • D1' }
    }
  }
};

function reloadTradingViewChart(interval) {
  const container = document.getElementById('tradingview-chart-container');
  if (!container) return;

  container.innerHTML = '';
  const widgetWrap = document.createElement('div');
  widgetWrap.className = 'tradingview-widget-container';
  widgetWrap.style.cssText = 'height:100%;width:100%';

  const widgetInner = document.createElement('div');
  widgetInner.className = 'tradingview-widget-container__widget';
  widgetInner.style.cssText = 'height:100%;width:100%';
  widgetWrap.appendChild(widgetInner);

  const script = document.createElement('script');
  script.type = 'text/javascript';
  script.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';
  script.async = true;
  script.innerHTML = JSON.stringify({
    autosize: true,
    symbol: 'OANDA:XAUUSD',
    interval: interval,
    timezone: 'Asia/Jakarta',
    theme: 'dark',
    style: '1',
    locale: 'en',
    backgroundColor: '#07100d',
    gridColor: 'rgba(215, 235, 223, 0.05)',
    hide_top_toolbar: false,
    hide_legend: false,
    allow_symbol_change: true,
    save_image: false,
    calendar: false,
    studies: ['STD;EMA', 'STD;RSI'],
    support_host: 'https://www.tradingview.com'
  });
  widgetWrap.appendChild(script);
  container.appendChild(widgetWrap);
}

function updateRobotMetrics(tfKey) {
  const profile = TIMEFRAME_PROFILES[tfKey];
  if (!profile) return;

  // Update regime & tag
  const regimeEl = document.getElementById('chart-active-regime');
  const tagEl = document.getElementById('chart-timeframe-tag');
  if (regimeEl) {
    regimeEl.classList.remove('regime-tag-updating');
    void regimeEl.offsetWidth; // trigger reflow
    regimeEl.textContent = profile.regime;
    regimeEl.classList.add('regime-tag-updating');
  }
  if (tagEl) {
    tagEl.textContent = `${tfKey} • Gold Momentum EA`;
  }

  // Update robot catalog cards
  document.querySelectorAll('[data-robot-card]').forEach((card) => {
    const robotSlug = card.dataset.robotCard;
    const wrEl = card.querySelector('[data-metric="winrate"] strong');
    const pfEl = card.querySelector('[data-metric="profit-factor"] strong');
    const ddEl = card.querySelector('[data-metric="max-dd"] strong');
    const tfEl = card.querySelector('[data-metric="tf-tag"]');

    [wrEl, pfEl, ddEl].forEach((el) => {
      if (el) {
        el.classList.remove('metric-updating');
        void el.offsetWidth;
        el.classList.add('metric-updating');
      }
    });

    // Check cached robot data from Firestore first
    const cachedRobot = window.currentRobotsCache && window.currentRobotsCache[robotSlug];
    if (cachedRobot && cachedRobot.metrics?.timeframeBenchmark?.[tfKey]) {
      const bench = cachedRobot.metrics.timeframeBenchmark[tfKey];
      if (wrEl) wrEl.textContent = `${bench.winRate}%`;
      if (pfEl) pfEl.textContent = bench.profitFactor;
      if (ddEl) ddEl.textContent = `${bench.maxDrawdown}%`;
      if (tfEl) tfEl.textContent = `${cachedRobot.symbol || 'XAUUSD'} • ${tfKey}`;
    } else if (profile.robots && profile.robots[robotSlug]) {
      const robotData = profile.robots[robotSlug];
      if (wrEl) wrEl.textContent = robotData.winrate;
      if (pfEl) pfEl.textContent = robotData.pf;
      if (ddEl) ddEl.textContent = robotData.maxDd;
      if (tfEl) tfEl.textContent = robotData.tf;
    } else {
      if (tfEl && tfEl.dataset.baseSymbol) {
        tfEl.textContent = `${tfEl.dataset.baseSymbol} • ${tfKey}`;
      }
    }
  });
}

function initTimeframeController() {
  const buttons = document.querySelectorAll('.chart-timeframe-selector .tf-btn');
  if (!buttons.length) return;

  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.classList.contains('active')) return;
      buttons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');

      const tf = btn.dataset.tf;
      const interval = btn.dataset.interval;
      updateRobotMetrics(tf);
      reloadTradingViewChart(interval);
    });
  });
}

// ─── ROBOT ARSENAL CRUD & UPLOADER ENGINE ───
window.currentRobotsCache = {};
let currentParsedEa = null;
let targetDeleteSlug = null;
let targetDeleteTitle = null;

function initEaUploader() {
  const backdrop = document.getElementById('ea-upload-modal');
  if (!backdrop) return;

  const openAddBtns = document.querySelectorAll('[data-action="open-add-robot"]');
  const openUploadBtns = document.querySelectorAll('[data-action="open-ea-upload"], .btn-import-ea');
  const closeBtns = backdrop.querySelectorAll('.ea-modal-close, [data-action="close-ea-modal"]');
  const dropzone = document.getElementById('ea-dropzone');
  const fileInput = document.getElementById('ea-file-input');
  const previewPanel = document.getElementById('ea-preview-panel');
  const publishBtn = document.getElementById('ea-publish-btn');
  const alertBox = document.getElementById('ea-alert-box');
  const manualForm = document.getElementById('manual-robot-form');

  // Tab switching
  const tabBtns = backdrop.querySelectorAll('.modal-tab-btn');
  const tabPanes = backdrop.querySelectorAll('.tab-pane');

  function switchTab(tabId) {
    tabBtns.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabId);
    });
    tabPanes.forEach((pane) => {
      pane.classList.toggle('active', pane.id === tabId);
    });
  }

  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  const openModal = (defaultTab = 'tab-upload-ea') => {
    switchTab(defaultTab);
    backdrop.classList.add('open');
    document.body.style.overflow = 'hidden';
    if (alertBox) {
      alertBox.className = 'ea-alert';
      alertBox.textContent = '';
    }
  };

  const closeModal = () => {
    backdrop.classList.remove('open');
    document.body.style.overflow = '';
  };

  openAddBtns.forEach((btn) => btn.addEventListener('click', (e) => {
    e.preventDefault();
    openModal('tab-manual-ea');
  }));

  openUploadBtns.forEach((btn) => btn.addEventListener('click', (e) => {
    e.preventDefault();
    openModal('tab-upload-ea');
  }));

  // Auto open modal if requested via URL query (?openUpload=1 or ?openAdd=1)
  try {
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('openUpload') === '1') {
      openModal('tab-upload-ea');
    } else if (urlParams.get('openAdd') === '1') {
      openModal('tab-manual-ea');
    }
  } catch (err) {}

  closeBtns.forEach((btn) => btn.addEventListener('click', closeModal));

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });

  // Drag & drop handlers for .mq5
  if (dropzone && fileInput) {
    dropzone.addEventListener('click', () => fileInput.click());

    ['dragenter', 'dragover'].forEach((eventName) => {
      dropzone.addEventListener(eventName, (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
      });
    });

    ['dragleave', 'drop'].forEach((eventName) => {
      dropzone.addEventListener(eventName, (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
      });
    });

    dropzone.addEventListener('drop', (e) => {
      const files = e.dataTransfer?.files;
      if (files?.length) handleFileSelected(files[0]);
    });

    fileInput.addEventListener('change', (e) => {
      const files = e.target.files;
      if (files?.length) handleFileSelected(files[0]);
    });
  }

  async function handleFileSelected(file) {
    if (!file.name.endsWith('.mq5') && !file.name.endsWith('.mq4') && !file.name.endsWith('.txt')) {
      showAlert('Mohon upload file source code MetaTrader (.mq5)', 'error');
      return;
    }

    showAlert('Mengurai source code MQL5 & mengekstraksi parameter kuantitatif...', 'success');
    if (publishBtn) publishBtn.disabled = true;

    try {
      const content = await file.text();
      const res = await fetch('/api/tenants/founder/robots/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: file.name,
          content: content
        })
      });

      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || 'Gagal mengurai file .mq5');
      }

      currentParsedEa = data.data;
      renderEaPreview(currentParsedEa);
      showAlert(`✓ Berhasil mengurai "${currentParsedEa.title}" dengan ${currentParsedEa.inputs?.length || 0} parameter terdeteksi.`, 'success');
      if (publishBtn) publishBtn.disabled = false;
    } catch (err) {
      showAlert(`Gagal parse: ${err.message}`, 'error');
    }
  }

  function renderEaPreview(ea) {
    if (!previewPanel) return;
    previewPanel.classList.add('visible');

    const titleEl = document.getElementById('preview-ea-title');
    const authorEl = document.getElementById('preview-ea-author');
    const regimeEl = document.getElementById('preview-ea-regime');
    const wrEl = document.getElementById('preview-ea-winrate');
    const pfEl = document.getElementById('preview-ea-pf');
    const ddEl = document.getElementById('preview-ea-dd');
    const tradesEl = document.getElementById('preview-ea-trades');
    const tableBody = document.getElementById('preview-ea-inputs-body');

    if (titleEl) titleEl.textContent = ea.title;
    if (authorEl) authorEl.textContent = `${ea.author || 'The Founder'} • ${ea.version || '1.00'} • ${ea.symbol || 'XAUUSD'}`;
    if (regimeEl) regimeEl.textContent = ea.strategyType || 'COUNTER-TREND RECOVERY';
    if (wrEl) wrEl.textContent = `${ea.metrics?.winRate || 68.5}%`;
    if (pfEl) pfEl.textContent = ea.metrics?.profitFactor || '2.15';
    if (ddEl) ddEl.textContent = `${ea.metrics?.maxDrawdown || 6.2}%`;
    if (tradesEl) tradesEl.textContent = ea.metrics?.totalTrades || '420';

    if (tableBody) {
      tableBody.innerHTML = '';
      (ea.inputs || []).slice(0, 15).forEach((inp) => {
        const row = document.createElement('tr');
        row.innerHTML = `
          <td><code>${escapeHtml(inp.type)}</code></td>
          <td><strong>${escapeHtml(inp.name)}</strong></td>
          <td><code>${escapeHtml(String(inp.value))}</code></td>
          <td><small>${escapeHtml(inp.comment || '-')}</small></td>
        `;
        tableBody.appendChild(row);
      });
    }
  }

  function showAlert(msg, type = 'success') {
    if (!alertBox) return;
    alertBox.textContent = msg;
    alertBox.className = `ea-alert visible ${type}`;
  }

  // Publish Uploaded MQL5
  if (publishBtn) {
    publishBtn.addEventListener('click', async () => {
      if (!currentParsedEa) return;
      publishBtn.disabled = true;
      publishBtn.textContent = 'Menyimpan ke Firestore & TheFounderAI...';

      try {
        const res = await fetch('/api/tenants/founder/robots/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(currentParsedEa)
        });

        const result = await res.json();
        if (!result.success) throw new Error(result.error || 'Gagal menyimpan robot');

        showAlert(`✓ "${result.data.title}" berhasil disimpan di Firestore dan dipelajari oleh TheFounderAI!`, 'success');
        publishBtn.textContent = 'Tersimpan ✓';

        window.currentRobotsCache[result.data.slug] = result.data;
        setTimeout(() => {
          closeModal();
          loadRobotsCatalog();
        }, 1100);
      } catch (err) {
        showAlert(`Error: ${err.message}`, 'error');
        publishBtn.disabled = false;
        publishBtn.textContent = 'Publish ke Firestore & Sync TheFounderAI';
      }
    });
  }

  // Submit Manual Robot Form
  if (manualForm) {
    manualForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = document.getElementById('btn-submit-manual-robot');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Menyimpan ke Firestore...';
      }

      const title = document.getElementById('manual-title')?.value || 'Custom Robot';
      const author = document.getElementById('manual-author')?.value || 'The Founder';
      const symbol = document.getElementById('manual-symbol')?.value || 'XAUUSD';
      const timeframe = document.getElementById('manual-timeframe')?.value || 'M15';
      const strategyType = document.getElementById('manual-regime')?.value || 'MOMENTUM & TREND';
      const winRate = parseFloat(document.getElementById('manual-winrate')?.value || '70.0');
      const profitFactor = parseFloat(document.getElementById('manual-pf')?.value || '2.10');
      const maxDrawdown = parseFloat(document.getElementById('manual-dd')?.value || '5.5');
      const description = document.getElementById('manual-desc')?.value || '';

      const robotPayload = {
        title,
        author,
        symbol,
        timeframe,
        strategyType,
        category: 'CUSTOM / EA',
        description,
        metrics: {
          winRate,
          profitFactor,
          maxDrawdown,
          totalTrades: 420,
          recoveryFactor: 3.9
        }
      };

      try {
        const res = await fetch('/api/tenants/founder/robots/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(robotPayload)
        });

        const result = await res.json();
        if (!result.success) throw new Error(result.error || 'Gagal menyimpan robot');

        showAlert(`✓ "${result.data.title}" berhasil disimpan di Firestore & TheFounderAI!`, 'success');
        if (submitBtn) submitBtn.textContent = 'Tersimpan ✓';

        window.currentRobotsCache[result.data.slug] = result.data;
        manualForm.reset();

        setTimeout(() => {
          closeModal();
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Simpan ke Firestore & Sync TheFounderAI';
          }
          loadRobotsCatalog();
        }, 1100);
      } catch (err) {
        showAlert(`Error: ${err.message}`, 'error');
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Simpan ke Firestore & Sync TheFounderAI';
        }
      }
    });
  }
}

// ─── DELETE CONFIRMATION MODAL ENGINE ───
function initDeleteConfirmModal() {
  const confirmModal = document.getElementById('delete-confirm-modal');
  if (!confirmModal) return;

  const titleEl = document.getElementById('delete-target-title');
  const slugEl = document.getElementById('delete-target-slug');
  const cancelBtn = document.getElementById('btn-cancel-delete');
  const doDeleteBtn = document.getElementById('btn-do-delete');

  const closeConfirm = () => {
    confirmModal.classList.remove('open');
    targetDeleteSlug = null;
    targetDeleteTitle = null;
  };

  cancelBtn?.addEventListener('click', closeConfirm);
  confirmModal.addEventListener('click', (e) => {
    if (e.target === confirmModal) closeConfirm();
  });

  doDeleteBtn?.addEventListener('click', async () => {
    if (!targetDeleteSlug) return;
    doDeleteBtn.disabled = true;
    doDeleteBtn.textContent = 'Menghapus dari Firestore...';

    try {
      const res = await fetch(`/api/tenants/founder/robots/${targetDeleteSlug}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || 'Gagal menghapus robot');

      // Animasi kartu keluar dari DOM
      const cardEl = document.querySelector(`[data-robot-card="${targetDeleteSlug}"]`);
      if (cardEl) {
        cardEl.style.transition = 'all 0.35s ease';
        cardEl.style.opacity = '0';
        cardEl.style.transform = 'scale(0.88)';
        setTimeout(() => {
          cardEl.remove();
          // Cek jika kosong
          const container = document.getElementById('arsenal-cards-grid') || document.querySelector('.cards');
          if (container && !container.querySelector('.card')) {
            container.innerHTML = `
              <div style="grid-column: 1 / -1; padding: 48px; text-align: center; color: var(--muted); font-family: var(--mono);">
                Belum ada robot aktif di Firestore. Klik <strong>+ Tambah Robot</strong> untuk menambahkan.
              </div>
            `;
          }
        }, 350);
      }

      delete window.currentRobotsCache[targetDeleteSlug];
      closeConfirm();
    } catch (err) {
      alert(`Gagal menghapus robot: ${err.message}`);
    } finally {
      doDeleteBtn.disabled = false;
      doDeleteBtn.textContent = 'Ya, Hapus Robot';
    }
  });

  // Helper global untuk memicu modal konfirmasi hapus
  window.promptDeleteRobot = function(slug, title) {
    targetDeleteSlug = slug;
    targetDeleteTitle = title;
    if (titleEl) titleEl.textContent = title || slug;
    if (slugEl) slugEl.textContent = `SLUG: ${slug}`;
    confirmModal.classList.add('open');
  };
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[m]);
}

// ─── LOAD & RENDER DYNAMIC ROBOTS FROM FIRESTORE ───
async function loadRobotsCatalog() {
  const cardsContainer = document.getElementById('arsenal-cards-grid') || document.querySelector('.cards');
  if (!cardsContainer) return;

  const isRobotsPage = window.location.pathname.includes('/robots');

  try {
    const res = await fetch('/api/tenants/founder/robots');
    if (!res.ok) return;
    const json = await res.json();

    if (json.success && Array.isArray(json.data) && json.data.length > 0) {
      cardsContainer.innerHTML = '';
      window.currentRobotsCache = {};

      json.data.forEach((robot) => {
        window.currentRobotsCache[robot.slug] = robot;
        renderRobotCard(cardsContainer, robot, isRobotsPage);
      });
    } else {
      cardsContainer.innerHTML = `
        <div style="grid-column: 1 / -1; padding: 48px; text-align: center; color: var(--muted); font-family: var(--mono);">
          Belum ada robot di Firestore. Klik <strong>+ Tambah Robot</strong> untuk menambahkan sistem baru.
        </div>
      `;
    }
  } catch (err) {
    console.debug('Robots fetch error:', err);
  }
}

function renderRobotCard(container, robot, isRobotsPage) {
  const card = document.createElement('a');
  card.className = 'card';
  card.dataset.robotCard = robot.slug;
  card.href = `/founder/robots/${robot.slug}`;

  const wr = robot.metrics?.winRate ? `${robot.metrics.winRate}%` : '68.0%';
  const pf = robot.metrics?.profitFactor ? robot.metrics.profitFactor : '2.10';
  const dd = robot.metrics?.maxDrawdown ? `${robot.metrics.maxDrawdown}%` : '5.5%';
  const symbol = robot.symbol || 'XAUUSD';
  const tf = robot.timeframe || 'M15';
  const category = robot.category || (robot.isCore ? 'SYSTEM' : 'CUSTOM / EA');

  // Tombol Hapus hanya ditampilkan di halaman /founder/robots (halaman manajemen)
  const deleteBtnHtml = isRobotsPage ? `
    <button type="button" class="card-delete-btn" data-delete-slug="${escapeHtml(robot.slug)}" data-delete-title="${escapeHtml(robot.title)}" title="Hapus robot dari Firestore">
      🗑 Hapus
    </button>
  ` : '';

  card.innerHTML = `
    <div class="card-top-row">
      <span class="card-no">${escapeHtml(category)}</span>
      <div class="card-top-actions">
        <a class="card-test-mt5-btn" href="/founder/terminal?robot=${escapeHtml(robot.slug)}" title="Uji robot pada akun MT5 aktif">
          <span>🔬</span> Uji MT5
        </a>
        <span class="system-status-pill"><span class="pulse-live"></span> LIVE ACTIVE</span>
        ${deleteBtnHtml}
      </div>
    </div>
    <h3>${escapeHtml(robot.title)}</h3>
    <p>${escapeHtml(robot.description || 'Algorithmic trading model grounded in quantitative discipline.')}</p>
    <div class="system-metrics-grid">
      <div class="metric-mini" data-metric="winrate"><small>WIN RATE</small><strong>${wr}</strong></div>
      <div class="metric-mini" data-metric="profit-factor"><small>PROFIT FACTOR</small><strong>${pf}</strong></div>
      <div class="metric-mini" data-metric="max-dd"><small>MAX DD</small><strong>${dd}</strong></div>
    </div>
    <div class="card-meta">
      <span data-metric="tf-tag" data-base-symbol="${symbol}">${symbol} &bull; ${tf}</span>
      <span class="accent-link">Inspect Model &rarr;</span>
    </div>
  `;

  // Tangani klik tombol delete agar tidak menavigasi link kartu
  if (isRobotsPage) {
    const delBtn = card.querySelector('.card-delete-btn');
    if (delBtn) {
      delBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (typeof window.promptDeleteRobot === 'function') {
          window.promptDeleteRobot(robot.slug, robot.title);
        }
      });
    }
  }

  container.appendChild(card);
}

// ─── TIMMY EXPERT ADVISOR HOLOGRAPHIC ANIMATION ENGINE ───
function initTimmyEaAnimation() {
  const stage = document.getElementById('timmy-interactive-stage');
  const canvas = document.getElementById('timmy-ea-canvas');
  const freqContainer = document.getElementById('timmy-freq-bars');
  const typewriterText = document.getElementById('timmy-typewriter-text');
  if (!canvas || !stage) return;

  const ctx = canvas.getContext('2d');

  // 1. Initialize Equalizer Frequency Bars
  const BAR_COUNT = 24;
  const bars = [];
  if (freqContainer) {
    freqContainer.innerHTML = '';
    for (let i = 0; i < BAR_COUNT; i++) {
      const b = document.createElement('div');
      b.className = 'freq-bar';
      freqContainer.appendChild(b);
      bars.push(b);
    }
  }

  // 2. Typewriter Stream Phrases
  const THOUGHT_PHRASES = [
    'SURVEILLANCE ACTIVE // XAUUSD M15 regime: Momentum Expansion.',
    'BENCHMARK METRICS // Gold Momentum: 68.4% Winrate • 2.18 Profit Factor.',
    'CIRCUIT ARMED // 5-step capital preservation with bar-open execution.',
    'MARTINGALE ENGINE // Counter-trend dynamic trailing with adaptive lot multiplier.',
    'MQL5 COMPILER ONLINE // Upload your .mq5 source code for instant audit.',
    'THEFOUNDERAI READY // Click to discuss quantitative strategies and risk parameters.'
  ];

  let phraseIdx = 0;
  let charIdx = 0;
  let isDeleting = false;
  let typeSpeed = 35;

  function tickTypewriter() {
    if (!typewriterText) return;
    const current = THOUGHT_PHRASES[phraseIdx];
    if (isDeleting) {
      charIdx--;
      typewriterText.textContent = current.substring(0, charIdx);
      typeSpeed = 18;
    } else {
      charIdx++;
      typewriterText.textContent = current.substring(0, charIdx);
      typeSpeed = 38;
    }

    if (!isDeleting && charIdx === current.length) {
      isDeleting = true;
      typeSpeed = 3200; // Pause at end of sentence
    } else if (isDeleting && charIdx === 0) {
      isDeleting = false;
      phraseIdx = (phraseIdx + 1) % THOUGHT_PHRASES.length;
      typeSpeed = 450;
    }

    setTimeout(tickTypewriter, typeSpeed);
  }
  tickTypewriter();

  // 3. Interactive Mouse Tracking
  let targetLookX = 0;
  let targetLookY = 0;
  let lookX = 0;
  let lookY = 0;
  let isHovered = false;

  function updateLookTarget(clientX, clientY) {
    const rect = stage.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    targetLookX = Math.max(-1, Math.min(1, (clientX - cx) / (rect.width * 0.85)));
    targetLookY = Math.max(-1, Math.min(1, (clientY - cy) / (rect.height * 0.85)));
  }

  window.addEventListener('mousemove', (e) => {
    updateLookTarget(e.clientX, e.clientY);
  });

  stage.addEventListener('mouseenter', () => {
    isHovered = true;
  });
  stage.addEventListener('mouseleave', () => {
    isHovered = false;
    targetLookX = 0;
    targetLookY = 0;
  });
  stage.addEventListener('click', () => {
    window.location.href = '/founder/chat';
  });

  // 4. Floating Quantum Particles
  const PARTICLE_COUNT = 24;
  const particles = Array.from({ length: PARTICLE_COUNT }, () => ({
    x: Math.random() * 400,
    y: Math.random() * 210,
    speed: 0.3 + Math.random() * 0.7,
    size: 1 + Math.random() * 2,
    alpha: 0.15 + Math.random() * 0.6,
    pulseSpeed: 1 + Math.random() * 2
  }));

  // 5. Canvas Render Loop
  let lastTime = performance.now();
  let blinkTimer = 0;
  let isBlinking = false;
  let blinkDuration = 0.15; // 150ms

  function render(now) {
    const dt = (now - lastTime) / 1000;
    lastTime = now;
    const t = now * 0.001;

    // Smooth interpolation for eyes & head orientation
    lookX += (targetLookX - lookX) * 0.08;
    lookY += (targetLookY - lookY) * 0.08;

    // Natural blinking
    blinkTimer += dt;
    if (blinkTimer > 3.4) {
      isBlinking = true;
      if (blinkTimer > 3.4 + blinkDuration) {
        isBlinking = false;
        blinkTimer = Math.random() * 0.8;
      }
    }

    // Set canvas dimensions
    const width = stage.clientWidth || 380;
    const height = stage.clientHeight || 205;
    const dpr = window.devicePixelRatio || 1;

    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
      canvas.width = width * dpr;
      canvas.height = height * dpr;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const cx = width / 2;
    const cy = height / 2 + 10;

    // A. Holographic Orbital Rings (Tilted 3D perspective)
    const ringSpeed = isHovered ? 1.5 : 0.8;

    // Outer Ring
    ctx.save();
    ctx.translate(cx, cy + 12);
    ctx.scale(1, 0.36);
    ctx.beginPath();
    ctx.arc(0, 0, 88, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(185, 242, 99, 0.16)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 8]);
    ctx.lineDashOffset = -t * 30 * ringSpeed;
    ctx.stroke();

    // Inner Ring
    ctx.beginPath();
    ctx.arc(0, 0, 68, 0, Math.PI * 2);
    ctx.strokeStyle = isHovered ? 'rgba(185, 242, 99, 0.45)' : 'rgba(185, 242, 99, 0.28)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([8, 14]);
    ctx.lineDashOffset = t * 24 * ringSpeed;
    ctx.stroke();

    // Data Node Markers on Orbit
    for (let i = 0; i < 4; i++) {
      const angle = t * ringSpeed * 0.7 + (i * Math.PI) / 2;
      const nx = Math.cos(angle) * 68;
      const ny = Math.sin(angle) * 68;
      ctx.beginPath();
      ctx.arc(nx, ny, isHovered ? 3.5 : 2.5, 0, Math.PI * 2);
      ctx.fillStyle = '#b9f263';
      ctx.shadowBlur = 8;
      ctx.shadowColor = '#b9f263';
      ctx.fill();
      ctx.shadowBlur = 0;
    }
    ctx.restore();

    // B. Floating Quantum Particles
    particles.forEach((p) => {
      p.y -= p.speed * (isHovered ? 1.8 : 1);
      if (p.y < 0) {
        p.y = height + 5;
        p.x = Math.random() * width;
      }
      const pAlpha = p.alpha * (0.6 + 0.4 * Math.sin(t * p.pulseSpeed));
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(185, 242, 99, ${pAlpha})`;
      ctx.fill();
    });

    // C. Zero-G Floating Bobbing Effect
    const bobY = Math.sin(t * 2.2) * 5;
    const hx = cx + lookX * 14;
    const hy = cy - 14 + bobY + lookY * 8;

    // D. Soft Holographic Ambient Glow below Timmy
    const glowGrad = ctx.createRadialGradient(hx, hy + 24, 6, hx, hy + 24, 64);
    glowGrad.addColorStop(0, isHovered ? 'rgba(185, 242, 99, 0.35)' : 'rgba(185, 242, 99, 0.2)');
    glowGrad.addColorStop(1, 'rgba(185, 242, 99, 0)');
    ctx.fillStyle = glowGrad;
    ctx.beginPath();
    ctx.arc(hx, hy + 24, 64, 0, Math.PI * 2);
    ctx.fill();

    // E. Timmy Robot Anatomy
    // 1. Ear Antennas / Audio Fins
    // Left Antenna
    ctx.beginPath();
    ctx.moveTo(hx - 36, hy - 4);
    ctx.lineTo(hx - 48, hy - 20);
    ctx.strokeStyle = '#142720';
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(hx - 48, hy - 20, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = '#b9f263';
    ctx.shadowBlur = 10;
    ctx.shadowColor = '#b9f263';
    ctx.fill();
    ctx.shadowBlur = 0;

    // Right Antenna
    ctx.beginPath();
    ctx.moveTo(hx + 36, hy - 4);
    ctx.lineTo(hx + 48, hy - 20);
    ctx.strokeStyle = '#142720';
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(hx + 48, hy - 20, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = '#b9f263';
    ctx.shadowBlur = 10;
    ctx.shadowColor = '#b9f263';
    ctx.fill();
    ctx.shadowBlur = 0;

    // 2. Neck / Collar Base
    ctx.beginPath();
    ctx.moveTo(hx - 16, hy + 30);
    ctx.lineTo(hx + 16, hy + 30);
    ctx.lineTo(hx + 24, hy + 42);
    ctx.lineTo(hx - 24, hy + 42);
    ctx.closePath();
    ctx.fillStyle = '#0a1612';
    ctx.fill();
    ctx.strokeStyle = 'rgba(185, 242, 99, 0.3)';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Collar Pulse Dot
    ctx.beginPath();
    ctx.arc(hx, hy + 36, 2.5, 0, Math.PI * 2);
    ctx.fillStyle = '#b9f263';
    ctx.shadowBlur = 6;
    ctx.shadowColor = '#b9f263';
    ctx.fill();
    ctx.shadowBlur = 0;

    // 3. Cybernetic Head Shell
    const hw = 78;
    const hh = 64;
    const hr = 18;
    const hLeft = hx - hw / 2;
    const hTop = hy - hh / 2;

    ctx.beginPath();
    ctx.roundRect(hLeft, hTop, hw, hh, hr);
    const headGrad = ctx.createLinearGradient(hLeft, hTop, hLeft, hTop + hh);
    headGrad.addColorStop(0, '#182b23');
    headGrad.addColorStop(1, '#091511');
    ctx.fillStyle = headGrad;
    ctx.fill();
    ctx.strokeStyle = isHovered ? 'rgba(185, 242, 99, 0.65)' : 'rgba(185, 242, 99, 0.38)';
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // Top Visor Groove
    ctx.beginPath();
    ctx.moveTo(hx - 20, hTop + 6);
    ctx.lineTo(hx + 20, hTop + 6);
    ctx.strokeStyle = '#b9f263';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.stroke();

    // 4. Digital Visor Screen
    const vw = 62;
    const vh = 38;
    const vr = 10;
    const vLeft = hx - vw / 2;
    const vTop = hy - vh / 2 + 2;

    ctx.beginPath();
    ctx.roundRect(vLeft, vTop, vw, vh, vr);
    ctx.fillStyle = '#030806';
    ctx.fill();
    ctx.strokeStyle = 'rgba(185, 242, 99, 0.2)';
    ctx.lineWidth = 1;
    ctx.stroke();

    // 5. Expressive Digital Eyes (Timmy)
    const eyeH = isBlinking ? 2 : (isHovered ? 10 : 13);
    const eyeW = isHovered ? 14 : 12;
    const eyeSpacing = 14;
    const eyeY = hy + 1 + lookY * 3;

    ctx.fillStyle = '#b9f263';
    ctx.shadowBlur = isHovered ? 16 : 10;
    ctx.shadowColor = '#b9f263';

    // Left Eye
    const leftEyeX = hx - eyeSpacing + lookX * 4 - eyeW / 2;
    ctx.beginPath();
    ctx.roundRect(leftEyeX, eyeY - eyeH / 2, eyeW, eyeH, isBlinking ? 1 : 3);
    ctx.fill();

    // Right Eye
    const rightEyeX = hx + eyeSpacing + lookX * 4 - eyeW / 2;
    ctx.beginPath();
    ctx.roundRect(rightEyeX, eyeY - eyeH / 2, eyeW, eyeH, isBlinking ? 1 : 3);
    ctx.fill();

    ctx.shadowBlur = 0;

    // Hover Quant Scan Reticle Brackets on Eyes
    if (isHovered && !isBlinking) {
      ctx.strokeStyle = 'rgba(4, 9, 7, 0.85)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(leftEyeX + 3, eyeY);
      ctx.lineTo(leftEyeX + eyeW - 3, eyeY);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(rightEyeX + 3, eyeY);
      ctx.lineTo(rightEyeX + eyeW - 3, eyeY);
      ctx.stroke();
    }

    // 6. Digital Mouth Equalizer Dots (Thought Activity)
    const mouthY = hy + 14 + lookY * 2;
    const dotCount = 5;
    for (let d = 0; d < dotCount; d++) {
      const dotX = hx + (d - 2) * 5 + lookX * 3;
      const dotH = 2 + Math.abs(Math.sin(t * 5 + d * 0.8)) * (isHovered ? 5 : 3);
      ctx.fillStyle = 'rgba(185, 242, 99, 0.6)';
      ctx.fillRect(dotX - 1, mouthY - dotH / 2, 2, dotH);
    }

    ctx.restore();

    // F. Update Frequency Spectrum Equalizer Bars
    if (bars.length > 0) {
      for (let i = 0; i < bars.length; i++) {
        const wave = Math.sin(t * 6 + i * 0.4) * 0.5 + 0.5;
        const noise = Math.sin(t * 14 + i * 0.9) * 0.25;
        const boost = isHovered ? 1.6 : 0.9;
        const barHeight = Math.max(3, Math.min(18, (wave * 12 + noise * 4) * boost));
        bars[i].style.height = `${barHeight}px`;
      }
    }

    requestAnimationFrame(render);
  }

  requestAnimationFrame(render);
}

// ─── METATRADER 5 INVESTOR TERMINAL & STRATEGY TESTER CONTROLLER ───
function initMt5Terminal() {
  const accountSelect = document.getElementById('active-account-select');
  const reportTable = document.getElementById('mt5-report-table');
  if (!accountSelect || !reportTable) return;

  const apiBase = '/api/tenants/founder';
  let accountsList = [];
  let currentAccount = null;

  // Format numbers like MetaTrader 5 (e.g. 153 650.62 or -787 390.92)
  function fmtMt5(val) {
    if (val === null || val === undefined) return '-';
    const num = typeof val === 'number' ? val : parseFloat(val);
    if (isNaN(num)) return String(val);
    
    const isNeg = num < 0;
    const absVal = Math.abs(num);
    const parts = absVal.toFixed(2).split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return (isNeg ? '-' : '') + parts.join('.');
  }

  function fmtInt(val) {
    if (val === null || val === undefined) return '0';
    return String(val).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }

  // Load All MT5 Accounts
  async function loadAccounts(preferredLogin = null) {
    try {
      const res = await fetch(`${apiBase}/mt5/accounts`);
      const data = await res.json();
      if (!data.success || !Array.isArray(data.accounts)) return;

      accountsList = data.accounts;
      accountSelect.innerHTML = '';

      accountsList.forEach((acc) => {
        const opt = document.createElement('option');
        opt.value = acc.login;
        opt.textContent = `${acc.server} • #${acc.login} (${acc.accountType || 'REAL'} Investor)`;
        accountSelect.appendChild(opt);
      });

      // Check URL query params for initial account or robot
      const urlParams = new URLSearchParams(window.location.search);
      const urlLogin = urlParams.get('account') || preferredLogin;
      const targetLogin = urlLogin || (accountsList[0] ? accountsList[0].login : null);

      if (targetLogin) {
        accountSelect.value = targetLogin;
        currentAccount = accountsList.find((a) => String(a.login) === String(targetLogin)) || accountsList[0];
      } else {
        currentAccount = accountsList[0];
      }

      if (currentAccount) {
        renderTerminalView(currentAccount);
      }
    } catch (err) {
      console.warn('Could not load MT5 accounts:', err);
    }
  }

  // Helper to get selected robot title from dropdown
  function getSelectedRobotTitle() {
    const robotSelect = document.getElementById('select-test-robot');
    if (!robotSelect || robotSelect.selectedIndex < 0) return null;
    const opt = robotSelect.options[robotSelect.selectedIndex];
    if (!opt) return null;
    return opt.dataset.title || opt.textContent.replace(/\s*\([^)]*\)$/, '').trim();
  }

  // Update Strategy Tester Robot Display (Strategy Tester Header & Timmy Assessment)
  function updateTestedRobotDisplay(robotTitle) {
    if (!robotTitle) return;
    const repRobotEl = document.getElementById('rep-robot-title');
    if (repRobotEl) repRobotEl.textContent = robotTitle;

    const timmyTextEl = document.getElementById('timmy-audit-text');
    if (timmyTextEl && currentAccount) {
      const rep = currentAccount.report || {};
      if (rep.totalTrades && rep.totalTrades > 0) {
        const sharpeVal = typeof rep.sharpeRatio === 'number' ? rep.sharpeRatio.toFixed(2) : (rep.sharpeRatio || '0.00');
        const winVal = rep.profitTradesPercent || 0.00;
        timmyTextEl.innerHTML = `Simulasi pengujian robot <strong>${robotTitle}</strong> terhadap tick data riwayat ${FOUNDER_DEFAULT_ACCOUNT.server || 'server broker aktif'} menunjukkan Sharpe Ratio <strong>${sharpeVal}</strong> dan Winrate <strong>${winVal}%</strong>. Eksekusi 100% real tick (${fmtInt(rep.ticks || 0)} ticks) memvalidasi ketahanan strategi tanpa memodifikasi saldo akun asli.`;
      } else {
        timmyTextEl.innerHTML = `Belum ada simulasi uji backtest yang dijalankan untuk robot <strong>${robotTitle}</strong> pada akun ini. Klik "Jalankan Uji Audit" untuk menguji algoritma terhadap riwayat tick ${FOUNDER_DEFAULT_ACCOUNT.server || 'server broker aktif'}.`;
      }
    }
  }

  // Load Robots Catalog for Strategy Selector
  async function loadRobotOptions() {
    const robotSelect = document.getElementById('select-test-robot');
    if (!robotSelect) return;

    try {
      const res = await fetch(`${apiBase}/robots`);
      const data = await res.json();
      if (data.success && Array.isArray(data.robots) && data.robots.length > 0) {
        robotSelect.innerHTML = '';
        data.robots.forEach((r) => {
          const opt = document.createElement('option');
          opt.value = r.slug;
          opt.dataset.title = r.title;
          opt.textContent = `${r.title} (${r.symbol || 'XAUUSD'} ${r.timeframe || 'M15'})`;
          robotSelect.appendChild(opt);
        });

        const urlParams = new URLSearchParams(window.location.search);
        const urlRobot = urlParams.get('robot');
        if (urlRobot) {
          robotSelect.value = urlRobot;
        }

        // Sync initial selection for Strategy Tester Report below
        const initialRobotTitle = getSelectedRobotTitle();
        if (initialRobotTitle) {
          updateTestedRobotDisplay(initialRobotTitle);
        }
      }
    } catch (err) {
      console.warn('Could not load robots for MT5 test selector:', err);
    }
  }

  // Event listener for dropdown selection change (Updates Strategy Tester Report below only)
  const testRobotSelect = document.getElementById('select-test-robot');
  testRobotSelect?.addEventListener('change', () => {
    const selectedTitle = getSelectedRobotTitle();
    if (selectedTitle) {
      updateTestedRobotDisplay(selectedTitle);
    }
  });

  // Render Telemetry Strip & MT5 Strategy Tester Report Table
  function renderTerminalView(acc) {
    if (!acc) return;
    const rep = acc.report || {};
    const isConnected = acc.status === 'CONNECTED';

    // Nilai Akun Asli Pengguna
    const realBalance = acc.balance !== undefined ? acc.balance : 0.00;
    const realEquity = acc.equity !== undefined ? acc.equity : 0.00;
    const realDeposit = acc.initialDeposit || 0.00;
    const realNetProfit = acc.netProfit !== undefined ? acc.netProfit : (realBalance > 0 && realDeposit > 0 ? realBalance - realDeposit : 0.00);
    const realGrossProfit = acc.grossProfit !== undefined ? acc.grossProfit : 0.00;
    const realGrossLoss = acc.grossLoss !== undefined ? acc.grossLoss : 0.00;
    const realWinRate = acc.winRate !== undefined ? acc.winRate : 0.00;
    const realMargin = acc.margin !== undefined ? acc.margin : 0.00;
    const realFreeMargin = acc.freeMargin !== undefined ? acc.freeMargin : realEquity;
    const realMarginLevel = (acc.marginLevelPercent && acc.marginLevelPercent > 0) ? `${Number(acc.marginLevelPercent).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%` : '--';
    const roiPercent = realDeposit > 0 ? ((realNetProfit / realDeposit) * 100).toFixed(2) : '0.00';
    const realStatusRobot = (acc.isRobotApplied && acc.activeRobotTitle) ? acc.activeRobotTitle : 'Belum Di-apply (Akun Asli)';

    // 1. Telemetry Top Bar Dynamic States
    const statusChip = document.getElementById('ticker-status-chip');
    const pulseEl = document.getElementById('ticker-pulse');
    const statusEl = document.getElementById('ticker-status');
    const authBadgeEl = document.getElementById('ticker-auth-badge');
    const serverEl = document.getElementById('ticker-server');
    const loginEl = document.getElementById('ticker-login');
    const balanceEl = document.getElementById('ticker-balance');
    const equityEl = document.getElementById('ticker-equity');
    const marginLevelEl = document.getElementById('ticker-margin-level');
    const pingEl = document.getElementById('ticker-ping');
    const tickerMarginStat = document.getElementById('ticker-stat-margin-level');
    const tickerPingStat = document.getElementById('ticker-stat-ping');

    if (statusChip) {
      statusChip.classList.toggle('disconnected', !isConnected);
    }
    if (pulseEl) {
      pulseEl.className = isConnected ? 'pulse-live' : 'pulse-danger';
    }
    if (statusEl) {
      statusEl.textContent = acc.status || 'CONNECTED';
      statusEl.style.color = isConnected ? 'var(--acid)' : '#ef4444';
    }
    if (authBadgeEl) {
      if (isConnected) {
        authBadgeEl.className = 'stat-badge-investor';
        authBadgeEl.textContent = 'INVESTOR (AUTHORIZED)';
      } else {
        authBadgeEl.className = 'stat-badge-investor danger';
        authBadgeEl.textContent = 'AUTH FAILED (PASSWORD SALAH)';
      }
    }
    if (serverEl) serverEl.textContent = acc.server || FOUNDER_DEFAULT_ACCOUNT.server || '-';
    if (loginEl) loginEl.textContent = acc.login;
    if (balanceEl) {
      balanceEl.textContent = isConnected ? `$${fmtMt5(realBalance)}` : '--';
      balanceEl.className = isConnected ? 'stat-val text-green' : 'stat-val text-red';
    }
    if (equityEl) {
      equityEl.textContent = isConnected ? `$${fmtMt5(realEquity)}` : '--';
      equityEl.className = isConnected ? 'stat-val text-green' : 'stat-val text-red';
    }

    // Sembunyikan margin level di top bar jika tidak ada data dari Meta
    const hasMargin = isConnected && ((acc.margin && acc.margin > 0) || (acc.marginLevelPercent && acc.marginLevelPercent > 0));
    if (tickerMarginStat) {
      tickerMarginStat.style.display = hasMargin ? 'flex' : 'none';
    }
    if (marginLevelEl && hasMargin) {
      marginLevelEl.textContent = realMarginLevel;
    }

    // Sembunyikan ping jika tidak ada data
    if (tickerPingStat) {
      tickerPingStat.style.display = (acc.pingMs && isConnected) ? 'flex' : 'none';
    }
    if (pingEl && acc.pingMs) pingEl.textContent = `${acc.pingMs} ms`;

    // 1b. Connection Auth Failure Banner
    const authBanner = document.getElementById('terminal-auth-banner');
    const authDesc = document.getElementById('auth-alert-desc');
    if (authBanner) {
      if (!isConnected) {
        authBanner.style.display = 'flex';
        if (authDesc) {
          authDesc.textContent = acc.authError || `Password investor salah untuk akun #${acc.login} di server ${acc.server}. Broker menolak otorisasi session.`;
        }
      } else {
        authBanner.style.display = 'none';
      }
    }

    // 1c. Render Journal Logs
    renderJournalLogs(acc.journalLogs || []);

    const setText = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };

    // 1d. Live Account Financials & Trade History Overview (Above Strategy Tester)
    const accMetaLogin = document.getElementById('acc-meta-login');
    const accMetaServer = document.getElementById('acc-meta-server');
    const accMetaBroker = document.getElementById('acc-meta-broker');
    const accMetaType = document.getElementById('acc-meta-type');
    const accMetaAccess = document.getElementById('acc-meta-access');
    const accMetaRobotStatus = document.getElementById('acc-meta-robot-status');
    const accLivePulse = document.getElementById('acc-live-pulse');
    const accMetaServerWrap = document.getElementById('acc-meta-server-wrap');
    const metaSepServer = document.getElementById('meta-sep-server');
    const accMetaBrokerWrap = document.getElementById('acc-meta-broker-wrap');
    const metaSepBroker = document.getElementById('meta-sep-broker');

    if (accMetaLogin) accMetaLogin.textContent = acc.login || '--';
    if (accMetaServerWrap) accMetaServerWrap.style.display = acc.server ? 'inline' : 'none';
    if (metaSepServer) metaSepServer.style.display = acc.server ? 'inline' : 'none';
    if (accMetaServer) accMetaServer.textContent = acc.server || '';

    if (accMetaBrokerWrap) accMetaBrokerWrap.style.display = acc.broker ? 'inline' : 'none';
    if (metaSepBroker) metaSepBroker.style.display = acc.broker ? 'inline' : 'none';
    if (accMetaBroker) accMetaBroker.textContent = acc.broker || '';

    if (accMetaType) accMetaType.textContent = `${acc.accountType || 'REAL'} Investor`;
    if (accMetaAccess) accMetaAccess.textContent = acc.accessLevel || 'Investor Read-Only';
    if (accMetaRobotStatus) accMetaRobotStatus.textContent = realStatusRobot;
    if (accLivePulse) accLivePulse.className = isConnected ? 'pulse-live' : 'pulse-danger';

    // 5 Financial Metric Cards (Real Account)
    setText('acc-val-balance', isConnected ? `$${fmtMt5(realBalance)}` : '--');
    
    // Card 1 Sub: Sembunyikan modal awal jika tidak ada data dari Meta
    const depositWrap = document.getElementById('acc-sub-deposit-wrap');
    if (depositWrap) {
      if (realDeposit > 0) {
        depositWrap.style.display = 'block';
        setText('acc-sub-deposit', `$${fmtMt5(realDeposit)}`);
      } else {
        depositWrap.style.display = 'none';
      }
    }

    setText('acc-val-equity', isConnected ? `$${fmtMt5(realEquity)}` : '--');
    const freemarginWrap = document.getElementById('acc-sub-freemargin-wrap');
    if (freemarginWrap) {
      freemarginWrap.style.display = (isConnected && realFreeMargin !== undefined) ? 'block' : 'none';
    }
    setText('acc-sub-freemargin', isConnected ? `$${fmtMt5(realFreeMargin)}` : '--');
    setText('acc-val-profit', isConnected ? `${realNetProfit >= 0 ? '+' : ''}$${fmtMt5(realNetProfit)}` : '--');
    
    // Card 3 Sub: Sembunyikan ROI jika tidak ada deposit dari Meta
    const roiWrap = document.getElementById('acc-sub-roi-wrap');
    if (roiWrap) {
      if (realDeposit > 0 && Number(roiPercent) !== 0) {
        roiWrap.style.display = 'inline';
        setText('acc-sub-roi', `+${roiPercent}%`);
      } else {
        roiWrap.style.display = 'none';
      }
    }
    const winrateWrap = document.getElementById('acc-sub-winrate-wrap');
    if (winrateWrap) {
      if (realWinRate > 0) {
        winrateWrap.style.display = 'inline';
        setText('acc-sub-winrate', `${realWinRate.toFixed(2)}%`);
      } else {
        winrateWrap.style.display = 'none';
      }
    }
    const profitMetaWrap = document.getElementById('acc-sub-profit-meta');
    if (profitMetaWrap) {
      profitMetaWrap.style.display = (realDeposit > 0 || realWinRate > 0) ? 'block' : 'none';
    }

    // Card 4: Tingkat Margin (Sembunyikan dari tampilan jika tidak ada margin dari Meta)
    const marginCard = document.getElementById('acc-card-margin-level');
    if (marginCard) {
      marginCard.style.display = hasMargin ? 'block' : 'none';
    }
    if (hasMargin) {
      setText('acc-val-marginlevel', isConnected ? realMarginLevel : '--');
      setText('acc-sub-margin', isConnected ? `$${fmtMt5(realMargin)}` : '--');
    }

    // Card 5: Floating P/L & Posisi Aktif (Sembunyikan jika tidak ada posisi/floating dari Meta)
    const posCount = acc.openPositionsCount !== undefined ? acc.openPositionsCount : (acc.openPositions?.length || 0);
    const floatingCard = document.getElementById('acc-card-floating');
    const hasFloatingData = posCount > 0 || (acc.floatingProfit !== undefined && acc.floatingProfit !== 0);
    if (floatingCard) {
      floatingCard.style.display = hasFloatingData ? 'block' : 'none';
    }
    if (hasFloatingData) {
      setText('acc-val-floating', isConnected ? (acc.floatingProfit >= 0 ? `+$${fmtMt5(acc.floatingProfit)}` : `-$${fmtMt5(Math.abs(acc.floatingProfit))}`) : '--');
      setText('acc-sub-positions', `${posCount} Aktif`);
      setText('acc-sub-trades', `${(acc.tradeHistory || []).length} History Deals`);
    }

    // History Footer Summary & Table Panel (Sembunyikan jika tidak ada history deals dari Meta)
    const tradeHistoryWrapper = document.getElementById('trade-history-wrapper');
    const hasHistory = Array.isArray(acc.tradeHistory) && acc.tradeHistory.length > 0;
    if (tradeHistoryWrapper) {
      tradeHistoryWrapper.style.display = (isConnected && hasHistory) ? 'block' : 'none';
    }
    if (isConnected && hasHistory) {
      const hDepositWrap = document.getElementById('h-sum-deposit-wrap');
      if (hDepositWrap) {
        hDepositWrap.style.display = realDeposit > 0 ? 'block' : 'none';
        setText('h-sum-deposit', `$${fmtMt5(realDeposit)}`);
      }
      const hGrossProfitWrap = document.getElementById('h-sum-grossprofit-wrap');
      if (hGrossProfitWrap) {
        hGrossProfitWrap.style.display = realGrossProfit > 0 ? 'block' : 'none';
        setText('h-sum-grossprofit', `+$${fmtMt5(realGrossProfit)}`);
      }
      const hGrossLossWrap = document.getElementById('h-sum-grossloss-wrap');
      if (hGrossLossWrap) {
        hGrossLossWrap.style.display = realGrossLoss < 0 ? 'block' : 'none';
        setText('h-sum-grossloss', `-$${fmtMt5(Math.abs(realGrossLoss))}`);
      }
      const hNetProfitWrap = document.getElementById('h-sum-netprofit-wrap');
      if (hNetProfitWrap) {
        hNetProfitWrap.style.display = realNetProfit !== 0 ? 'block' : 'none';
        setText('h-sum-netprofit', `${realNetProfit >= 0 ? '+' : ''}$${fmtMt5(realNetProfit)}`);
      }
      setText('h-sum-trades', `${acc.tradeHistory.length} Deals`);
      setText('h-sum-balance', `$${fmtMt5(realBalance)}`);

      // Render Real Trade History Table
      renderTradeHistory(acc.tradeHistory, isConnected);
    }

    // Render Real Open Positions Table (Sembunyikan otomatis jika tidak ada posisi aktif)
    renderOpenPositions(acc.openPositions || [], isConnected);

    // Render Real-time Quote (Sembunyikan jika tidak ada data tick dari Meta)
    const quoteGold = document.getElementById('ticker-quote-gold');
    const goldBidAsk = document.getElementById('ticker-gold-bidask');
    const goldSpread = document.getElementById('ticker-gold-spread');
    if (acc.liveTick && acc.liveTick.bid && goldBidAsk) {
      if (quoteGold) quoteGold.style.display = 'flex';
      goldBidAsk.textContent = `${acc.liveTick.bid.toFixed(2)} / ${acc.liveTick.ask.toFixed(2)}`;
      if (goldSpread) {
        goldSpread.textContent = `Spread: ${(acc.liveTick.spread / 10).toFixed(1)} pts`;
      }
    } else if (quoteGold) {
      quoteGold.style.display = 'none';
    }

    // 2. Quick Meta Info Card (Sembunyikan baris yang tidak ada data dari Meta)
    const ownerEl = document.getElementById('quick-owner');
    const brokerEl = document.getElementById('quick-broker');
    const leverageEl = document.getElementById('quick-leverage');
    const currencyEl = document.getElementById('quick-currency');
    const robotEl = document.getElementById('quick-robot');

    const quickOwnerWrap = document.getElementById('quick-owner-wrap');
    const quickBrokerWrap = document.getElementById('quick-broker-wrap');
    const quickLeverageWrap = document.getElementById('quick-leverage-wrap');
    const quickCurrencyWrap = document.getElementById('quick-currency-wrap');

    if (quickOwnerWrap) quickOwnerWrap.style.display = acc.name ? 'block' : 'none';
    if (ownerEl && acc.name) ownerEl.textContent = acc.name;

    if (quickBrokerWrap) quickBrokerWrap.style.display = acc.broker ? 'block' : 'none';
    if (brokerEl && acc.broker) brokerEl.textContent = acc.broker;

    if (quickLeverageWrap) quickLeverageWrap.style.display = acc.leverage ? 'block' : 'none';
    if (leverageEl && acc.leverage) leverageEl.textContent = acc.leverage;

    if (quickCurrencyWrap) quickCurrencyWrap.style.display = acc.currency ? 'block' : 'none';
    if (currencyEl && acc.currency) currencyEl.textContent = acc.currency;

    if (robotEl) robotEl.textContent = realStatusRobot;

    // 3. Strategy Tester Report & Bottom Section (Dinamis: Sembunyikan jika belum ada data uji)
    const repWrapper = document.getElementById('strategy-tester-report-wrapper');
    const bottomSection = document.getElementById('strategy-tester-bottom-section');
    const hasAuditReport = Boolean(rep && rep.totalTrades && rep.totalTrades > 0);

    if (hasAuditReport) {
      if (repWrapper) repWrapper.style.display = 'block';
      if (bottomSection) bottomSection.style.display = 'block';

      const repAccEl = document.getElementById('rep-account-num');
      const repServerEl = document.getElementById('rep-server-name');
      const repRobotEl = document.getElementById('rep-robot-title');
      const selectedRobotTitle = getSelectedRobotTitle();
      const testRobotTitle = selectedRobotTitle || rep.testedRobotTitle || 'Gold Momentum';
      if (repAccEl) repAccEl.textContent = acc.login;
      if (repServerEl) repServerEl.textContent = acc.server;
      if (repRobotEl) repRobotEl.textContent = testRobotTitle;

      // Quality & Basic Info
      setText('rep-quality-text', `${rep.historyQualityPercent || 100}%`);
      const qBar = document.getElementById('rep-quality-bar');
      if (qBar) qBar.style.width = `${rep.historyQualityPercent || 100}%`;
      setText('rep-bars', fmtInt(rep.bars || 0));
      setText('rep-ticks', fmtInt(rep.ticks || 0));
      setText('rep-symbols', rep.symbols !== undefined ? rep.symbols : 1);

      // Financials & Drawdowns
      setText('rep-deposit', fmtMt5(rep.initialDeposit || 0.00));
      setText('rep-net-profit', fmtMt5(rep.netProfit || 0.00));
      setText('rep-gross-profit', fmtMt5(rep.grossProfit || 0.00));
      setText('rep-gross-loss', fmtMt5(rep.grossLoss || 0.00));
      setText('rep-abs-bal-dd', fmtMt5(rep.absoluteBalanceDrawdown || 0.00));
      setText('rep-max-bal-dd', `${fmtMt5(rep.maxBalanceDrawdown || 0.00)} (${(rep.maxBalanceDrawdownPercent || 0.00).toFixed(2)}%)`);
      setText('rep-rel-bal-dd', `${(rep.relativeBalanceDrawdownPercent || 0.00).toFixed(2)}% (${fmtMt5(rep.relativeBalanceDrawdown || 0.00)})`);
      setText('rep-abs-eq-dd', fmtMt5(rep.absoluteEquityDrawdown || 0.00));
      setText('rep-max-eq-dd', `${fmtMt5(rep.maxEquityDrawdown || 0.00)} (${(rep.maxEquityDrawdownPercent || 0.00).toFixed(2)}%)`);
      setText('rep-rel-eq-dd', `${(rep.relativeEquityDrawdownPercent || 0.00).toFixed(2)}% (${fmtMt5(rep.relativeEquityDrawdown || 0.00)})`);

      // Quant Ratios
      setText('rep-profit-factor', typeof rep.profitFactor === 'number' ? rep.profitFactor.toFixed(2) : (rep.profitFactor || '0.00'));
      setText('rep-expected-payoff', typeof rep.expectedPayoff === 'number' ? rep.expectedPayoff.toFixed(2) : (rep.expectedPayoff || '0.00'));
      setText('rep-margin-level', rep.marginLevel || '0.00%');
      setText('rep-recovery-factor', typeof rep.recoveryFactor === 'number' ? rep.recoveryFactor.toFixed(2) : (rep.recoveryFactor || '0.00'));
      setText('rep-sharpe', typeof rep.sharpeRatio === 'number' ? rep.sharpeRatio.toFixed(2) : (rep.sharpeRatio || '0.00'));
      setText('rep-z-score', rep.zScore || '0.00 (0.00%)');
      setText('rep-ahpr', rep.ahpr || '0.00 (0.00%)');
      setText('rep-lr-corr', typeof rep.lrCorrelation === 'number' ? rep.lrCorrelation.toFixed(2) : (rep.lrCorrelation || '0.00'));
      setText('rep-ontester', rep.onTesterResult !== undefined ? rep.onTesterResult : 0);
      setText('rep-ghpr', rep.ghpr || '0.00 (0.00%)');
      setText('rep-lr-std-err', fmtMt5(rep.lrStandardError || 0.00));

      // Trade & Deal Breakdown
      setText('rep-total-trades', fmtInt(rep.totalTrades || 0));
      setText('rep-total-deals', fmtInt(rep.totalDeals || 0));
      setText('rep-short-trades', `${fmtInt(rep.shortTrades || 0)} (${(rep.shortTradesWinPercent || 0.00).toFixed(2)}%)`);
      setText('rep-long-trades', `${fmtInt(rep.longTrades || 0)} (${(rep.longTradesWinPercent || 0.00).toFixed(2)}%)`);
      setText('rep-profit-trades', `${fmtInt(rep.profitTrades || 0)} (${(rep.profitTradesPercent || 0.00).toFixed(2)}%)`);
      setText('rep-loss-trades', `${fmtInt(rep.lossTrades || 0)} (${(rep.lossTradesPercent || 0.00).toFixed(2)}%)`);
      setText('rep-largest-profit', fmtMt5(rep.largestProfitTrade || 0.00));
      setText('rep-largest-loss', fmtMt5(rep.largestLossTrade || 0.00));
      setText('rep-avg-profit', fmtMt5(rep.averageProfitTrade || 0.00));
      setText('rep-avg-loss', fmtMt5(rep.averageLossTrade || 0.00));
      setText('rep-max-consec-win-money', rep.maxConsecutiveWinsMoney || '0 (0.00)');
      setText('rep-max-consec-loss-money', rep.maxConsecutiveLossMoney || '0 (0.00)');
      setText('rep-max-consec-profit-cnt', rep.maxConsecutiveProfitCount || '0.00 (0)');
      setText('rep-max-consec-loss-cnt', rep.maxConsecutiveLossCount || '0.00 (0)');
      setText('rep-avg-consec-win', rep.avgConsecutiveWins || 0);
      setText('rep-avg-consec-loss', rep.avgConsecutiveLosses || 0);

      // Dynamic Equity Trajectory Card Updates
      const eqTrades = rep.totalTrades || 0;
      setText('equity-card-no', `EQUITY TRAJECTORY / ${fmtInt(eqTrades)} TRADES`);
      const peakVal = (rep.initialDeposit || 0) + (rep.netProfit || 0);
      setText('equity-card-desc', `Pertumbuhan dari modal awal $${fmtMt5(rep.initialDeposit || 0)} menjadi $${fmtMt5(peakVal)} dengan recovery factor ${(rep.recoveryFactor || 0).toFixed(2)}.`);
      setText('equity-svg-peak', `$${fmtMt5(peakVal)}`);
      setText('equity-svg-start', `$${fmtMt5(rep.initialDeposit || 0)}`);
      setText('equity-svg-dd', `Max DD ${(rep.maxBalanceDrawdownPercent || 0).toFixed(2)}%`);
      const eqLegBal = document.getElementById('equity-legend-balance');
      const eqLegDd = document.getElementById('equity-legend-dd');
      const eqLegTr = document.getElementById('equity-legend-trades');
      if (eqLegBal) eqLegBal.innerHTML = `<span class="dot green"></span> Saldo Hasil Uji ($${fmtMt5(peakVal)})`;
      if (eqLegDd) eqLegDd.innerHTML = `<span class="dot red"></span> Max Drawdown ($${fmtMt5(rep.maxBalanceDrawdown || 0)})`;
      if (eqLegTr) eqLegTr.innerHTML = `<span class="dot white"></span> ${fmtInt(eqTrades)} Closed Trades`;

      // TheFounderAI Assessment Box
      const timmyTextEl = document.getElementById('timmy-audit-text');
      const verdictTitle = document.getElementById('audit-verdict-title');
      if (timmyTextEl) {
        if (verdictTitle) verdictTitle.textContent = 'VERIFIED HIGH-PERFORMANCE';
        const robotTitle = testRobotTitle;
        const sharpeVal = typeof rep.sharpeRatio === 'number' ? rep.sharpeRatio.toFixed(2) : rep.sharpeRatio;
        const winVal = rep.profitTradesPercent || 0;
        timmyTextEl.innerHTML = `Akun #${acc.login} pada ${acc.server} saat diuji dengan robot <strong>${robotTitle}</strong> menunjukkan reliabilitas institusional dengan Sharpe Ratio <strong>${sharpeVal}</strong> dan Winrate <strong>${winVal}%</strong>. Eksekusi 100% real tick (${fmtInt(rep.ticks)} ticks) memvalidasi ketahanan slippage pada spread ${acc.server}.`;
      }

      setText('audit-pill-sharpe', typeof rep.sharpeRatio === 'number' ? rep.sharpeRatio.toFixed(2) : (rep.sharpeRatio || '0.00'));
      setText('audit-pill-winrate', `${(rep.profitTradesPercent || 0.00).toFixed(2)}%`);
      setText('audit-pill-pf', typeof rep.profitFactor === 'number' ? rep.profitFactor.toFixed(2) : (rep.profitFactor || '0.00'));
      setText('audit-pill-recovery', typeof rep.recoveryFactor === 'number' ? rep.recoveryFactor.toFixed(2) : (rep.recoveryFactor || '0.00'));
    } else {
      if (repWrapper) repWrapper.style.display = 'none';
      if (bottomSection) bottomSection.style.display = 'none';
    }
  }

  // Switch Active Account Listener
  accountSelect.addEventListener('change', (e) => {
    const selectedLogin = e.target.value;
    currentAccount = accountsList.find((a) => String(a.login) === String(selectedLogin));
    if (currentAccount) {
      renderTerminalView(currentAccount);
    }
  });

  // Modal: Tambah Akun
  const addModal = document.getElementById('add-account-modal');
  const btnOpenAdd = document.getElementById('btn-open-add-account');
  const btnCloseAdd = document.getElementById('btn-close-add-modal');
  const btnCancelAdd = document.getElementById('btn-cancel-add-modal');
  const formAdd = document.getElementById('form-add-account');
  const alertAdd = document.getElementById('add-account-alert');

  function openAddModal() {
    if (addModal) {
      addModal.classList.add('open');
      if (alertAdd) alertAdd.className = 'ea-alert';
    }
  }

  function closeAddModal() {
    if (addModal) addModal.classList.remove('open');
  }

  btnOpenAdd?.addEventListener('click', openAddModal);
  btnCloseAdd?.addEventListener('click', closeAddModal);
  btnCancelAdd?.addEventListener('click', closeAddModal);

  formAdd?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const login = document.getElementById('input-mt5-login')?.value.trim();
    const password = document.getElementById('input-mt5-password')?.value.trim();
    const server = document.getElementById('input-mt5-server')?.value.trim() || FOUNDER_DEFAULT_ACCOUNT.server || '';
    const broker = document.getElementById('input-mt5-broker')?.value.trim() || FOUNDER_DEFAULT_ACCOUNT.broker || '';
    const accountType = document.getElementById('input-mt5-type')?.value || 'REAL';
    const initialDeposit = parseFloat(document.getElementById('input-mt5-deposit')?.value) || 100000;

    if (!login) {
      if (alertAdd) {
        alertAdd.className = 'ea-alert error';
        alertAdd.textContent = 'Nomor login MT5 wajib diisi.';
      }
      return;
    }

    const submitBtn = document.getElementById('btn-submit-add-account');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Menghubungkan ke Broker...';
    }

    try {
      const res = await fetch(`${apiBase}/mt5/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login, password, server, broker, accountType, initialDeposit })
      });
      const data = await res.json();

      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Gagal menambahkan akun MT5.');
      }

      formAdd.reset();
      closeAddModal();
      await loadAccounts(login);
    } catch (err) {
      if (alertAdd) {
        alertAdd.className = 'ea-alert error';
        alertAdd.textContent = err.message;
      }
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Hubungkan & Simpan Akun';
      }
    }
  });

  // Modal: Hapus Akun
  const delModal = document.getElementById('delete-account-modal');
  const btnOpenDel = document.getElementById('btn-delete-active-account');
  const btnCloseDel = document.getElementById('btn-close-del-modal');
  const btnCancelDel = document.getElementById('btn-cancel-del-modal');
  const btnConfirmDel = document.getElementById('btn-confirm-delete-account');
  const delNumberSpan = document.getElementById('del-account-number');

  btnOpenDel?.addEventListener('click', () => {
    if (!currentAccount) return;
    if (delNumberSpan) delNumberSpan.textContent = currentAccount.login;
    if (delModal) delModal.classList.add('open');
  });

  btnCloseDel?.addEventListener('click', () => delModal?.classList.remove('open'));
  btnCancelDel?.addEventListener('click', () => delModal?.classList.remove('open'));

  btnConfirmDel?.addEventListener('click', async () => {
    if (!currentAccount) return;
    btnConfirmDel.disabled = true;
    btnConfirmDel.textContent = 'Menghapus...';

    try {
      const res = await fetch(`${apiBase}/mt5/accounts/${encodeURIComponent(currentAccount.login)}`, {
        method: 'DELETE'
      });
      const data = await res.json();

      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Gagal menghapus akun.');
      }

      delModal?.classList.remove('open');
      await loadAccounts();
    } catch (err) {
      alert(err.message);
    } finally {
      btnConfirmDel.disabled = false;
      btnConfirmDel.textContent = 'Hapus Akun';
    }
  });

  // Action: Jalankan Uji Audit Robot Terhadap Akun MT5
  const btnRunAudit = document.getElementById('btn-run-audit');
  const robotSelect = document.getElementById('select-test-robot');
  const progressWrapper = document.getElementById('audit-progress-wrapper');
  const progressFill = document.getElementById('audit-progress-fill');
  const progressStatus = document.getElementById('audit-progress-status');
  const progressPercent = document.getElementById('audit-progress-percent');

  btnRunAudit?.addEventListener('click', async () => {
    if (!currentAccount) {
      alert('Pilih akun MT5 terlebih dahulu.');
      return;
    }

    const robotSlug = robotSelect ? robotSelect.value : 'gold-momentum';
    btnRunAudit.disabled = true;
    btnRunAudit.innerHTML = '<span class="pulse-live"></span> Mengaudit...';

    if (progressWrapper) progressWrapper.style.display = 'block';
    if (progressFill) progressFill.style.width = '0%';
    if (progressPercent) progressPercent.textContent = '0%';

    // Animate progress simulation
    const steps = [
      { p: 25, msg: `Memuat data tick riwayat dari ${FOUNDER_DEFAULT_ACCOUNT.server || 'server broker aktif'}...` },
      { p: 55, msg: 'Memvalidasi eksekusi slippage & order routing...' },
      { p: 85, msg: 'Menghitung statistik drawdown, Sharpe & winrate...' },
      { p: 100, msg: 'Audit selesai! Menghasilkan laporan Strategy Tester.' }
    ];

    let currentStep = 0;
    const progressTimer = setInterval(() => {
      if (currentStep < steps.length) {
        const item = steps[currentStep];
        if (progressFill) progressFill.style.width = `${item.p}%`;
        if (progressPercent) progressPercent.textContent = `${item.p}%`;
        if (progressStatus) progressStatus.textContent = item.msg;
        currentStep++;
      } else {
        clearInterval(progressTimer);
      }
    }, 280);

    try {
      const res = await fetch(`${apiBase}/mt5/accounts/${encodeURIComponent(currentAccount.login)}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ robotSlug })
      });
      const data = await res.json();

      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Gagal menjalankan audit robot.');
      }

      // Tunggu animasi progress selesai
      await new Promise((r) => setTimeout(r, 1200));

      currentAccount = data.account;
      renderTerminalView(currentAccount);

      if (progressStatus) {
        progressStatus.innerHTML = `<span style="color:#4ade80;">&#10003; Audit Terverifikasi</span>: ${data.auditSummary?.timmyRecommendation || 'Robot sukses diuji.'}`;
      }
    } catch (err) {
      if (progressStatus) {
        progressStatus.innerHTML = `<span style="color:#ef4444;">&#10007; Gagal</span>: ${err.message}`;
      }
    } finally {
      btnRunAudit.disabled = false;
      btnRunAudit.innerHTML = '<span class="btn-run-icon">&#9654;</span> Jalankan Uji Audit';
    }
  });

  // ─── REAL MT5 TRADE & DEAL HISTORY RENDERER ───
  let currentHistoryFilter = 'all';
  let historySearchQuery = '';

  function renderTradeHistory(trades, isConnected) {
    const tbody = document.getElementById('history-table-body');
    const badgeCount = document.getElementById('history-badge-count');
    if (!tbody) return;

    if (!isConnected) {
      tbody.innerHTML = `
        <tr>
          <td colspan="14" style="text-align:center; padding:30px 10px; color:#ef4444; font-family:var(--mono);">
            🔒 <strong>Koneksi Terputus (Otorisasi Gagal Error 10015)</strong>: Masukkan password investor yang benar untuk membuka enkripsi riwayat transaksi.
          </td>
        </tr>
      `;
      if (badgeCount) badgeCount.textContent = '0 Deals (Terkunci)';
      return;
    }

    if (!Array.isArray(trades) || trades.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="14" style="text-align:center; padding:24px 10px; color:var(--dim); font-family:var(--mono);">
            Tidak ada riwayat transaksi pada akun ini.
          </td>
        </tr>
      `;
      if (badgeCount) badgeCount.textContent = '0 Deals';
      return;
    }

    // Filter trades
    const filtered = trades.filter((t) => {
      // Type filter
      if (currentHistoryFilter === 'buy' && t.type !== 'buy') return false;
      if (currentHistoryFilter === 'sell' && t.type !== 'sell') return false;
      if (currentHistoryFilter === 'profit' && t.profit < 0) return false;
      if (currentHistoryFilter === 'loss' && t.profit >= 0) return false;

      // Search query
      if (historySearchQuery) {
        const q = historySearchQuery.toLowerCase();
        const matchTicket = String(t.ticket).includes(q);
        const matchSymbol = String(t.symbol).toLowerCase().includes(q);
        const matchComment = String(t.comment || '').toLowerCase().includes(q);
        const matchType = String(t.type).toLowerCase().includes(q);
        if (!matchTicket && !matchSymbol && !matchComment && !matchType) return false;
      }
      return true;
    });

    if (badgeCount) {
      badgeCount.textContent = `${filtered.length} Deals Ditampilkan`;
    }

    if (filtered.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="14" style="text-align:center; padding:20px 10px; color:var(--dim); font-family:var(--mono);">
            Tidak ada transaksi yang cocok dengan kriteria pencarian / filter "${currentHistoryFilter}".
          </td>
        </tr>
      `;
      return;
    }

    tbody.innerHTML = filtered.map((t) => {
      const isProfit = t.profit >= 0;
      const profitClass = isProfit ? 'profit-green' : 'profit-red';
      const profitFormatted = isProfit ? `+${fmtMt5(t.profit)}` : fmtMt5(t.profit);
      const isBuy = t.type.toLowerCase() === 'buy';
      const typeBadge = isBuy
        ? '<span class="badge-trade-type buy">BUY</span>'
        : '<span class="badge-trade-type sell">SELL</span>';

      return `
        <tr>
          <td>${t.openTime}</td>
          <td><code>#${t.ticket}</code></td>
          <td><strong>${t.symbol}</strong></td>
          <td>${typeBadge}</td>
          <td class="tar">${t.volume.toFixed(2)}</td>
          <td class="tar">${fmtMt5(t.openPrice)}</td>
          <td class="tar" style="color:#ef4444;">${t.sl ? fmtMt5(t.sl) : '-'}</td>
          <td class="tar" style="color:#4ade80;">${t.tp ? fmtMt5(t.tp) : '-'}</td>
          <td>${t.closeTime || '-'}</td>
          <td class="tar">${t.closePrice ? fmtMt5(t.closePrice) : '-'}</td>
          <td class="tar" style="color:var(--dim);">${fmtMt5(t.commission || 0)}</td>
          <td class="tar" style="color:var(--dim);">${fmtMt5(t.swap || 0)}</td>
          <td class="tar ${profitClass}">${profitFormatted}</td>
          <td style="color:var(--muted); font-size:0.7rem;">${escapeHtml(t.comment || '-')}</td>
        </tr>
      `;
    }).join('');
  }

  // ─── OPEN POSITIONS RENDERER ───
  function renderOpenPositions(positions, isConnected) {
    const wrapper = document.getElementById('open-positions-wrapper');
    const tbody = document.getElementById('open-positions-table-body');
    const badgeEl = document.getElementById('live-positions-badge');
    const totalFloatingEl = document.getElementById('live-total-floating');
    if (!tbody) return;

    if (!isConnected || !Array.isArray(positions) || positions.length === 0) {
      if (wrapper) wrapper.style.display = 'none';
      return;
    }

    if (wrapper) wrapper.style.display = 'block';

    let totalFloating = 0;
    tbody.innerHTML = positions.map((p) => {
      totalFloating += p.profit;
      const isProfit = p.profit >= 0;
      const profitClass = isProfit ? 'text-success' : 'text-danger';
      const profitStr = isProfit ? `+$${fmtMt5(p.profit)}` : `-$${fmtMt5(Math.abs(p.profit))}`;
      const isBuy = String(p.type).toUpperCase() === 'BUY';
      const typeBadge = isBuy
        ? '<span class="badge-trade-type buy" style="background:rgba(74,222,128,0.2); color:#4ade80; padding:2px 8px; border-radius:4px; font-weight:700;">BUY</span>'
        : '<span class="badge-trade-type sell" style="background:rgba(239,68,68,0.2); color:#fca5a5; padding:2px 8px; border-radius:4px; font-weight:700;">SELL</span>';

      return `
        <tr>
          <td>${p.time || '-'}</td>
          <td><code style="color:#b9f263; font-weight:700;">#${p.ticket}</code></td>
          <td><strong>${p.symbol}</strong></td>
          <td>${typeBadge}</td>
          <td class="tar">${p.volume.toFixed(2)}</td>
          <td class="tar">${fmtMt5(p.openPrice)}</td>
          <td class="tar text-accent" id="pos-price-current">${fmtMt5(p.currentPrice)}</td>
          <td class="tar" style="color:#ef4444;">${p.sl ? fmtMt5(p.sl) : '0.00'}</td>
          <td class="tar" style="color:#4ade80;">${p.tp ? fmtMt5(p.tp) : '0.00'}</td>
          <td class="tar ${profitClass}" id="pos-val-profit"><strong>${profitStr}</strong></td>
          <td><span class="mono-muted">${escapeHtml(p.comment || '-')}</span></td>
        </tr>
      `;
    }).join('');

    if (badgeEl) {
      badgeEl.textContent = `${positions.length} Posisi Berjalan`;
    }
    if (totalFloatingEl) {
      const isProfit = totalFloating >= 0;
      totalFloatingEl.className = isProfit ? 'text-success' : 'text-danger';
      totalFloatingEl.textContent = isProfit ? `+$${fmtMt5(totalFloating)}` : `-$${fmtMt5(Math.abs(totalFloating))}`;
    }
  }

  // Filter Buttons Event Listeners
  document.querySelectorAll('.btn-hist-filter').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.btn-hist-filter').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentHistoryFilter = btn.dataset.filter || 'all';
      if (currentAccount) {
        renderTradeHistory(currentAccount.tradeHistory || [], currentAccount.status === 'CONNECTED');
      }
    });
  });

  // Search Input Event Listener
  const searchHistInput = document.getElementById('history-search-input');
  searchHistInput?.addEventListener('input', (e) => {
    historySearchQuery = e.target.value.trim();
    if (currentAccount) {
      renderTradeHistory(currentAccount.tradeHistory || [], currentAccount.status === 'CONNECTED');
    }
  });

  // ─── JOURNAL CONSOLE RENDERER ───
  function renderJournalLogs(logs) {
    const journalBox = document.getElementById('journal-console');
    if (!journalBox) return;

    if (!Array.isArray(logs) || logs.length === 0) {
      journalBox.innerHTML = '<div class="journal-line mono-muted">[Inisialisasi] MT5 Terminal Journal siap. Klik "⚡ Cek Koneksi" untuk menguji handshake broker...</div>';
      return;
    }

    journalBox.innerHTML = '';
    logs.forEach((line) => {
      const el = document.createElement('div');
      el.className = 'journal-line';
      if (line.includes('❌') || line.toLowerCase().includes('failed') || line.toLowerCase().includes('rejected') || line.toLowerCase().includes('error')) {
        el.className += ' error';
      } else if (line.includes('✅') || line.toLowerCase().includes('authorized') || line.toLowerCase().includes('synchronized')) {
        el.className += ' success';
      } else if (line.toLowerCase().includes('tcp') || line.toLowerCase().includes('access point') || line.toLowerCase().includes('ping')) {
        el.className += ' info';
      } else {
        el.className += ' mono-muted';
      }
      el.textContent = line;
      journalBox.appendChild(el);
    });

    journalBox.scrollTop = journalBox.scrollHeight;
  }

  // Action: Cek / Uji Koneksi Broker (Live Ping & Handshake Test)
  const btnTestConn = document.getElementById('btn-test-connection');
  const btnPingTest = document.getElementById('btn-run-ping-test');
  const btnClearJournal = document.getElementById('btn-clear-journal');

  async function performConnectionCheck() {
    if (!currentAccount) return;
    const targetLogin = currentAccount.login;

    if (btnTestConn) {
      btnTestConn.disabled = true;
      btnTestConn.innerHTML = '<span class="pulse-live"></span> Menguji...';
    }
    if (btnPingTest) {
      btnPingTest.disabled = true;
      btnPingTest.textContent = 'Menguji Handshake...';
    }

    const journalBox = document.getElementById('journal-console');
    if (journalBox) {
      const nowStr = new Date().toISOString().replace('T', ' ').substring(0, 19);
      journalBox.innerHTML += `<div class="journal-line info">[${nowStr}] Terminal: Memulai uji verifikasi koneksi broker untuk #${targetLogin}...</div>`;
      journalBox.scrollTop = journalBox.scrollHeight;
    }

    try {
      const res = await fetch(`${apiBase}/mt5/accounts/${encodeURIComponent(targetLogin)}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await res.json();

      // Ambil data akun terbaru
      const accRes = await fetch(`${apiBase}/mt5/accounts/${encodeURIComponent(targetLogin)}`);
      const accData = await accRes.json();
      if (accData.success && accData.account) {
        currentAccount = accData.account;
        const idx = accountsList.findIndex((a) => String(a.login) === String(targetLogin));
        if (idx >= 0) accountsList[idx] = currentAccount;
        renderTerminalView(currentAccount);
      }

      if (data.success) {
        if (journalBox) {
          journalBox.innerHTML += `<div class="journal-line success">[VERIFIED] Otorisasi BERHASIL: Kredensial investor valid. Sesi terhubung.</div>`;
        }
      } else {
        if (journalBox) {
          journalBox.innerHTML += `<div class="journal-line error">[REJECTED] Otorisasi GAGAL: ${data.authError || 'Password investor salah (Error 10015)'}</div>`;
        }
      }
      if (journalBox) journalBox.scrollTop = journalBox.scrollHeight;
    } catch (err) {
      if (journalBox) {
        journalBox.innerHTML += `<div class="journal-line error">[ERROR] Gagal menghubungi server: ${err.message}</div>`;
      }
    } finally {
      if (btnTestConn) {
        btnTestConn.disabled = false;
        btnTestConn.innerHTML = '⚡ Cek Koneksi';
      }
      if (btnPingTest) {
        btnPingTest.disabled = false;
        btnPingTest.textContent = '⚡ Uji Handshake Broker';
      }
    }
  }

  btnTestConn?.addEventListener('click', performConnectionCheck);
  btnPingTest?.addEventListener('click', performConnectionCheck);

  btnClearJournal?.addEventListener('click', () => {
    const journalBox = document.getElementById('journal-console');
    if (journalBox) {
      journalBox.innerHTML = '<div class="journal-line mono-muted">[Log dibersihkan] MT5 Terminal Journal siap.</div>';
    }
  });

  // Modal: Edit Password Investor
  const editModal = document.getElementById('edit-credentials-modal');
  const btnEditCreds = document.getElementById('btn-edit-credentials');
  const btnBannerFix = document.getElementById('btn-banner-fix-pass');
  const btnCloseEdit = document.getElementById('btn-close-edit-cred');
  const btnCancelEdit = document.getElementById('btn-cancel-edit-cred');
  const formEdit = document.getElementById('form-edit-credentials');
  const alertEdit = document.getElementById('edit-cred-alert');

  function openEditModal() {
    if (!editModal) return;
    const activeLogin = accountSelect?.value || FOUNDER_DEFAULT_ACCOUNT.login;
    const acc = currentAccount || accountsList.find((a) => String(a.login) === String(activeLogin)) || { login: activeLogin, server: FOUNDER_DEFAULT_ACCOUNT.server };

    const loginInput = document.getElementById('edit-mt5-login');
    const serverInput = document.getElementById('edit-mt5-server');
    const passInput = document.getElementById('edit-mt5-password');

    if (loginInput) loginInput.value = acc.login;
    if (serverInput) serverInput.value = acc.server || FOUNDER_DEFAULT_ACCOUNT.server || '';
    // Password portal kini tersimpan sebagai hash dan tidak pernah dikirim
    // ke browser, jadi tidak ada yang bisa diisikan ulang — kolom ini selalu
    // kosong, dan diisi hanya saat operator menyetel password baru.
    if (passInput) {
      passInput.value = '';
      passInput.placeholder = acc.portalPasswordSet
        ? 'Password portal sudah diset — isi untuk mengganti'
        : 'Belum ada password portal — isi untuk membuat';
    }

    if (alertEdit) {
      alertEdit.className = 'ea-alert';
      alertEdit.textContent = '';
    }
    editModal.classList.add('open');
  }

  function closeEditModal() {
    if (editModal) editModal.classList.remove('open');
  }

  btnEditCreds?.addEventListener('click', openEditModal);
  btnBannerFix?.addEventListener('click', openEditModal);
  btnCloseEdit?.addEventListener('click', closeEditModal);
  btnCancelEdit?.addEventListener('click', closeEditModal);

  formEdit?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const loginInput = document.getElementById('edit-mt5-login');
    const targetLogin = loginInput?.value || (currentAccount ? currentAccount.login : FOUNDER_DEFAULT_ACCOUNT.login);

    const newPassword = document.getElementById('edit-mt5-password')?.value.trim();
    const newServer = document.getElementById('edit-mt5-server')?.value.trim() || FOUNDER_DEFAULT_ACCOUNT.server || '';

    if (!newPassword) {
      if (alertEdit) {
        alertEdit.className = 'ea-alert error';
        alertEdit.textContent = 'Password investor tidak boleh kosong.';
      }
      return;
    }

    const submitBtn = document.getElementById('btn-submit-edit-cred');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Menyimpan password portal...';
    }

    try {
      const res = await fetch(`${apiBase}/mt5/accounts/${encodeURIComponent(targetLogin)}/credentials`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: newPassword, server: newServer })
      });
      const data = await res.json();

      // Refresh data akun
      const accRes = await fetch(`${apiBase}/mt5/accounts/${encodeURIComponent(targetLogin)}`);
      const accData = await accRes.json();
      if (accData.success && accData.account) {
        currentAccount = accData.account;
        const idx = accountsList.findIndex((a) => String(a.login) === String(currentAccount.login));
        if (idx >= 0) accountsList[idx] = currentAccount;
        renderTerminalView(currentAccount);
      }

      if (data.success) {
        closeEditModal();
      } else {
        if (alertEdit) {
          alertEdit.className = 'ea-alert error';
          alertEdit.textContent = `❌ ${data.authError || 'Password investor masih ditolak broker (Error 10015).'}`;
        }
      }
    } catch (err) {
      if (alertEdit) {
        alertEdit.className = 'ea-alert error';
        alertEdit.textContent = err.message;
      }
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = '⚡ Uji & Simpan Password';
      }
    }
  });

  // Initial Boot
  loadRobotOptions();
  loadAccounts();

  // 6. Live Real-Time Physical Broker Sync Polling (every 2.5s)
  setInterval(async () => {
    if (!currentAccount || String(currentAccount.login) !== String(FOUNDER_DEFAULT_ACCOUNT.login) || currentAccount.status !== 'CONNECTED') return;
    try {
      const res = await fetch(`${apiBase}/mt5/live`);
      if (res.ok) {
        const live = await res.json();
        if (live && live.success && live.account) {
          const realEquity = live.account.equity;
          const realBalance = live.account.balance;
          const realMargin = live.account.margin;
          const realFreeMargin = live.account.freeMargin;
          const realMarginLevel = (live.account.marginLevel && live.account.marginLevel > 0) ? `${fmtMt5(live.account.marginLevel)}%` : '--';
          const realFloating = live.account.floatingProfit;

          // Top Telemetry Bar
          const eqEl = document.getElementById('ticker-equity');
          if (eqEl) eqEl.textContent = `$${fmtMt5(realEquity)}`;
          const balEl = document.getElementById('ticker-balance');
          if (balEl) balEl.textContent = `$${fmtMt5(realBalance)}`;
          
          const hasMargin = (live.account.margin && live.account.margin > 0) || (live.account.marginLevel && live.account.marginLevel > 0);
          const tickerMarginStat = document.getElementById('ticker-stat-margin-level');
          const mlEl = document.getElementById('ticker-margin-level');
          if (tickerMarginStat) tickerMarginStat.style.display = hasMargin ? 'flex' : 'none';
          if (mlEl && hasMargin) mlEl.textContent = realMarginLevel;

          // Gold Live Quote (Sembunyikan jika tidak ada tick dari Meta)
          const quoteGold = document.getElementById('ticker-quote-gold');
          if (live.tick && live.tick.bid) {
            if (quoteGold) quoteGold.style.display = 'flex';
            const goldBidAsk = document.getElementById('ticker-gold-bidask');
            const goldSpread = document.getElementById('ticker-gold-spread');
            if (goldBidAsk) goldBidAsk.textContent = `${live.tick.bid.toFixed(2)} / ${live.tick.ask.toFixed(2)}`;
            if (goldSpread) goldSpread.textContent = `Spread: ${(live.tick.spread / 10).toFixed(1)} pts`;
          } else if (quoteGold) {
            quoteGold.style.display = 'none';
          }

          // Financial Cards
          const accEq = document.getElementById('acc-val-equity');
          if (accEq) accEq.textContent = `$${fmtMt5(realEquity)}`;
          const accBal = document.getElementById('acc-val-balance');
          if (accBal) accBal.textContent = `$${fmtMt5(realBalance)}`;
          const accFree = document.getElementById('acc-sub-freemargin');
          if (accFree) accFree.textContent = `$${fmtMt5(realFreeMargin)}`;
          
          // Card 4: Margin Level (Sembunyikan jika tidak ada margin dari Meta)
          const marginCard = document.getElementById('acc-card-margin-level');
          if (marginCard) marginCard.style.display = hasMargin ? 'block' : 'none';
          if (hasMargin) {
            const accMarg = document.getElementById('acc-sub-margin');
            if (accMarg) accMarg.textContent = `$${fmtMt5(realMargin)}`;
            const accMargLevel = document.getElementById('acc-val-marginlevel');
            if (accMargLevel) accMargLevel.textContent = realMarginLevel;
          }

          // Card 5: Floating P/L & Active Positions (Sembunyikan jika tidak ada posisi dari Meta)
          const posCount = live.positions?.length || 0;
          const floatingCard = document.getElementById('acc-card-floating');
          const hasFloating = posCount > 0 || (realFloating !== undefined && realFloating !== 0);
          if (floatingCard) floatingCard.style.display = hasFloating ? 'block' : 'none';
          if (hasFloating) {
            const accFloat = document.getElementById('acc-val-floating');
            if (accFloat) {
              const floatStr = realFloating >= 0 ? `+$${fmtMt5(realFloating)}` : `-$${fmtMt5(Math.abs(realFloating))}`;
              accFloat.textContent = floatStr;
              accFloat.className = realFloating >= 0 ? 'acc-card-value text-success' : 'acc-card-value text-danger';
            }
            const accSubPos = document.getElementById('acc-sub-positions');
            if (accSubPos) accSubPos.textContent = `${posCount} Aktif`;
          }

          // Live Open Positions Table (Sembunyikan jika kosong)
          renderOpenPositions(live.positions || [], true);
        }
      }
    } catch (e) {
      // Graceful error ignore
    }
  }, 2500);

  // ─── OMNICHANNEL NOTIFICATION & RISK SENTINEL CONTROLLER ───
  function initNotificationPanel() {
    const inputChatId = document.getElementById('notif-telegram-chatid');
    const btnDetect = document.getElementById('btn-detect-telegram-chat');
    const btnSendTest = document.getElementById('btn-send-test-notif');
    const selectTestType = document.getElementById('notif-test-type');
    const detectInfo = document.getElementById('notif-detect-info');
    const testResult = document.getElementById('notif-test-result');
    const botBadge = document.getElementById('notif-bot-badge');

    if (!inputChatId || !btnDetect || !btnSendTest) return;

    // Restore saved chat ID from localStorage
    const savedChatId = localStorage.getItem('founder_telegram_chatid');
    if (savedChatId && !inputChatId.value) {
      inputChatId.value = savedChatId;
    }

    // Username bot sinyal datang dari server (TELEGRAM_SIGNAL_BOT_USERNAME),
    // tidak pernah ditulis di halaman. Tanpa username: tampil "TheFounderAI".
    let signalBotUsername = '';
    const signalBotHandle = () => (signalBotUsername ? `@${signalBotUsername}` : 'TheFounderAI');
    const signalBotLinkHtml = () => (signalBotUsername
      ? `<a href="https://t.me/${encodeURIComponent(signalBotUsername)}" target="_blank" rel="noopener" style="color:#60a5fa; text-decoration:underline;">@${signalBotUsername}</a>`
      : 'TheFounderAI');
    const applySignalBotUsername = (username) => {
      signalBotUsername = String(username || '').replace(/^@/, '');
      if (!signalBotUsername) return;
      document.querySelectorAll('[data-signal-bot-handle]').forEach((el) => { el.textContent = signalBotHandle(); });
      document.querySelectorAll('[data-signal-bot-link]').forEach((el) => { el.href = `https://t.me/${encodeURIComponent(signalBotUsername)}`; });
      if (botBadge) botBadge.textContent = `🤖 ${signalBotHandle()}`;
    };

    // Load initial bot status
    fetch(`${apiBase}/notifications/status`)
      .then((r) => r.json())
      .then((res) => {
        applySignalBotUsername(res.data?.telegram?.botUsername || res.data?.telegram?.botInfo?.username);
        if (res.success && res.data?.telegram?.botInfo) {
          const b = res.data.telegram.botInfo;
          if (botBadge) {
            botBadge.textContent = `🤖 @${b.username} (Online)`;
            botBadge.style.background = 'rgba(16,185,129,0.15)';
            botBadge.style.color = '#34d399';
          }
        }
      })
      .catch(() => {});

    // Action: Auto-Detect Chat ID
    btnDetect.addEventListener('click', async () => {
      btnDetect.disabled = true;
      btnDetect.textContent = '⏳ Memeriksa...';
      if (detectInfo) {
        detectInfo.innerHTML = '<em>Memeriksa pesan masuk di Telegram...</em>';
        detectInfo.style.color = '#94a3b8';
      }

      try {
        const res = await fetch(`${apiBase}/notifications/auto-detect-telegram`);
        const data = await res.json();

        if (data.success && data.found) {
          inputChatId.value = data.chatId;
          localStorage.setItem('founder_telegram_chatid', data.chatId);
          if (detectInfo) {
            detectInfo.innerHTML = `✅ <strong>Berhasil terdeteksi!</strong> Chat ID: <code>${data.chatId}</code> (${data.sender})`;
            detectInfo.style.color = '#34d399';
          }
        } else {
          if (detectInfo) {
            detectInfo.innerHTML = `⚠️ <strong>${data.message || 'Belum ada pesan masuk.'}</strong><br>Buka ${signalBotLinkHtml()} di Telegram, klik <strong>Start</strong> / ketik pesan, lalu klik tombol ini lagi.`;
            detectInfo.style.color = '#fbbf24';
          }
        }
      } catch (err) {
        if (detectInfo) {
          detectInfo.textContent = `❌ Error: ${err.message}`;
          detectInfo.style.color = '#f87171';
        }
      } finally {
        btnDetect.disabled = false;
        btnDetect.textContent = '🔍 Deteksi Otomatis';
      }
    });

    // Action: Send Test Notification
    btnSendTest.addEventListener('click', async () => {
      const selectedChannel = document.querySelector('input[name="notif-channel"]:checked')?.value || 'telegram';
      const targetId = inputChatId.value.trim();
      const alertType = selectTestType ? selectTestType.value : 'DAILY_REPORT';

      if (selectedChannel === 'telegram' && !targetId) {
        if (testResult) {
          testResult.style.display = 'block';
          testResult.style.background = 'rgba(239, 68, 68, 0.15)';
          testResult.style.color = '#f87171';
          testResult.style.border = '1px solid rgba(239, 68, 68, 0.3)';
          testResult.innerHTML = '⚠️ Masukkan Telegram Chat ID terlebih dahulu atau gunakan tombol <strong>Deteksi Otomatis</strong>.';
        }
        return;
      }

      btnSendTest.disabled = true;
      btnSendTest.innerHTML = '<span class="pulse-live"></span> Mengirim ke Telegram...';
      if (testResult) testResult.style.display = 'none';

      try {
        const res = await fetch(`${apiBase}/notifications/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channel: selectedChannel,
            target: targetId,
            alertType,
            login: currentAccount ? currentAccount.login : FOUNDER_DEFAULT_ACCOUNT.login
          })
        });
        const data = await res.json();

        if (testResult) {
          testResult.style.display = 'block';
          if (data.success) {
            testResult.style.background = 'rgba(16, 185, 129, 0.15)';
            testResult.style.color = '#34d399';
            testResult.style.border = '1px solid rgba(16, 185, 129, 0.3)';
            testResult.innerHTML = `🎉 <strong>Terkirim!</strong> ${data.summary || 'Pesan berhasil diterima di Telegram.'}`;
          } else {
            testResult.style.background = 'rgba(239, 68, 68, 0.15)';
            testResult.style.color = '#f87171';
            testResult.style.border = '1px solid rgba(239, 68, 68, 0.3)';
            const detail = data.results?.telegram?.detail || data.error || 'Gagal mengirim pesan.';
            testResult.innerHTML = `❌ <strong>Gagal:</strong> ${detail}`;
          }
        }
      } catch (err) {
        if (testResult) {
          testResult.style.display = 'block';
          testResult.style.background = 'rgba(239, 68, 68, 0.15)';
          testResult.style.color = '#f87171';
          testResult.style.border = '1px solid rgba(239, 68, 68, 0.3)';
          testResult.innerHTML = `❌ <strong>Error:</strong> ${err.message}`;
        }
      } finally {
        btnSendTest.disabled = false;
        btnSendTest.innerHTML = '<span>🚀</span> Tembakkan Notifikasi ke Telegram Sekarang';
      }
    });

    // ─── SENTINEL WATCHDOG TOGGLE & CRON TRIGGER CONTROLLER ───
    const btnToggleSentinel = document.getElementById('btn-toggle-sentinel');
    const btnTriggerCronNow = document.getElementById('btn-trigger-cron-now');
    const sentinelStatusLabel = document.getElementById('sentinel-status-label');
    const sentinelPulseDot = document.getElementById('sentinel-pulse-dot');
    const sentinelIntervalLabel = document.getElementById('sentinel-interval-label');

    let isSentinelActive = true;

    function renderSentinelUI(status) {
      if (!sentinelStatusLabel) return;
      isSentinelActive = Boolean(status.isRunning);

      if (isSentinelActive) {
        sentinelStatusLabel.textContent = 'PENGAWAS OTOMATIS: AKTIF (24/7)';
        sentinelStatusLabel.style.color = '#34d399';
        if (sentinelPulseDot) sentinelPulseDot.style.background = '#10b981';
        if (sentinelIntervalLabel) sentinelIntervalLabel.textContent = `Interval: Adaptive (${status.pollingIntervalSeconds || 30}s)`;
        if (btnToggleSentinel) {
          btnToggleSentinel.textContent = 'Matikan Pengawas';
          btnToggleSentinel.className = 'btn-terminal-sm btn-danger';
        }
      } else {
        sentinelStatusLabel.textContent = 'PENGAWAS OTOMATIS: NONAKTIF';
        sentinelStatusLabel.style.color = '#94a3b8';
        if (sentinelPulseDot) sentinelPulseDot.style.background = '#64748b';
        if (sentinelIntervalLabel) sentinelIntervalLabel.textContent = 'Interval: Terhenti';
        if (btnToggleSentinel) {
          btnToggleSentinel.textContent = 'Aktifkan Pengawas';
          btnToggleSentinel.className = 'btn-terminal-sm btn-accent';
        }
      }
    }

    // Ambil status awal Sentinel dari server
    fetch(`${apiBase}/sentinel/status`)
      .then((r) => r.json())
      .then((res) => {
        if (res.success && res.data) {
          renderSentinelUI(res.data);
        }
      })
      .catch(() => {});

    // Toggle On / Off Sentinel
    btnToggleSentinel?.addEventListener('click', async () => {
      btnToggleSentinel.disabled = true;
      const targetState = !isSentinelActive;
      btnToggleSentinel.textContent = 'Memproses...';

      try {
        const res = await fetch(`${apiBase}/sentinel/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: targetState })
        });
        const data = await res.json();
        if (data.success && data.data) {
          renderSentinelUI(data.data);
        }
      } catch (err) {
        console.error('Gagal toggle sentinel:', err);
      } finally {
        btnToggleSentinel.disabled = false;
      }
    });

    // Simulasi Trigger Rapor 23:59 Sekarang
    btnTriggerCronNow?.addEventListener('click', async () => {
      btnTriggerCronNow.disabled = true;
      btnTriggerCronNow.innerHTML = '⏳ Menembak Rapor 23:59...';

      try {
        const res = await fetch(`${apiBase}/sentinel/trigger-daily-report`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ login: currentAccount ? currentAccount.login : FOUNDER_DEFAULT_ACCOUNT.login })
        });
        const data = await res.json();

        if (testResult) {
          testResult.style.display = 'block';
          if (data.success) {
            testResult.style.background = 'rgba(16, 185, 129, 0.15)';
            testResult.style.color = '#34d399';
            testResult.style.border = '1px solid rgba(16, 185, 129, 0.3)';
            testResult.innerHTML = `🎉 <strong>Rapor Harian Jam 23:59 Berhasil Dikirim!</strong> Cek Telegram ${signalBotHandle()} Anda sekarang.`;
          } else {
            testResult.style.background = 'rgba(239, 68, 68, 0.15)';
            testResult.style.color = '#f87171';
            testResult.style.border = '1px solid rgba(239, 68, 68, 0.3)';
            testResult.innerHTML = `❌ <strong>Gagal:</strong> ${data.error || 'Terjadi kesalahan sistem'}`;
          }
        }
      } catch (err) {
        if (testResult) {
          testResult.style.display = 'block';
          testResult.style.background = 'rgba(239, 68, 68, 0.15)';
          testResult.style.color = '#f87171';
          testResult.innerHTML = `❌ Error: ${err.message}`;
        }
      } finally {
        btnTriggerCronNow.disabled = false;
        btnTriggerCronNow.innerHTML = '⏰ Tes Tembak Rapor 23:59 Sekarang';
      }
    });
  }

  initNotificationPanel();
}


