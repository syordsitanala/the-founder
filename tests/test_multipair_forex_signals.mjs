/**
 * ============================================================
 * test_multipair_forex_signals.mjs
 * Uji Komprehensif Ekspansi Multi-Pair (XAUUSD + 9 Pair Forex)
 * ============================================================
 * Memverifikasi seluruh spesifikasi A s/d E secara deterministik:
 *   A. Registri Simbol, Sufiks Broker (.GK), Presisi 2/3/5 Desimal, Pips vs $,
 *      Kartu Sinyal Badge All-in-One (🟡 GOLD vs 💱 FOREX), & Notifikasi TP1/2/3
 *   B. Cluster Sniper Ketat (GOLD maks 1, USD_MAJORS maks 1/slot & 2 OPEN,
 *      JPY_CROSSES maks 1/slot & 2 OPEN; ranking |skor| -> RVOL -> Room-to-Run)
 *   C. Antrean Serial (Mutex) di mt5BridgeService agar panggilan serentak berbaris
 *   D. Jadwal Sesi Asia (06:00 WIB untuk Asia/JPY, 07:00 WIB + penalti +1 skor
 *      untuk Gold & Eropa), Kalibrasi ATR Forex, & Currency-Aware News Shield
 *   E. Pemisahan Self-Learning per Simbol, Recap Portofolio Terpadu (Sub-Rekor
 *      XAUUSD vs Forex + Leaderboard Pair), & Deteksi Multi-Pair di Admin QA
 * ============================================================
 */

import assert from 'node:assert/strict';

process.env.GOLD_SYMBOL = 'XAUUSD.GK';
process.env.GOLD_REPORT_START_HOUR = '7';
process.env.GOLD_REPORT_END_HOUR = '22';

const specs = await import('../src/config/symbolSpecs.js');
const ti = await import('../src/utils/technicalIndicators.js');
const signalService = await import('../src/services/goldSignalService.js');
const journalService = await import('../src/services/signalJournalService.js');
const recapService = await import('../src/services/signalRecapService.js');
const scheduler = await import('../src/services/goldReportScheduler.js');
const mq = await import('../src/services/marketQuestionService.js');
const bridge = await import('../src/services/mt5BridgeService.js');

let passed = 0;
function ok(label) {
  console.log(`  ✅ [PASS] ${label}`);
  passed++;
}

console.log('==============================================================');
console.log('🌍 UJI EKSPANSI MULTI-PAIR: XAUUSD + 9 FOREX MAJORS & CROSSES');
console.log('==============================================================\n');

// ============================================================
// POIN A: SPESIFIKASI SIMBOL, PRESISI 2/3/5 DESIMAL, & KARTU PIPS
// ============================================================
console.log('🅰️  Poin A — Spesifikasi Simbol, Presisi Harga, & Kartu Pips');
{
  const monitored = specs.getMonitoredSymbolSpecs();
  assert.strictEqual(monitored.length, 11, 'Wajib memantau tepat 11 instrumen (XAUUSD + NAS100 + 9 Forex)');
  assert.deepStrictEqual(
    monitored.map((s) => s.symbol),
    ['XAUUSD', 'NAS100', 'GBPUSD', 'EURUSD', 'AUDUSD', 'NZDUSD', 'USDJPY', 'USDCHF', 'EURJPY', 'GBPJPY', 'AUDJPY']
  );

  // Normalisasi Nasdaq Rollover ('NQ20R.GK', 'nasdaq', 'us100') & format poin
  const nas = specs.getSymbolSpec('NQ20R.GK');
  assert.strictEqual(nas.symbol, 'NAS100');
  assert.strictEqual(nas.brokerSymbol, 'NQ20R.GK');
  assert.strictEqual(nas.digits, 2);
  assert.strictEqual(nas.cluster, 'INDICES');
  assert.strictEqual(nas.isForex, false, 'NAS100 bukan Forex sehingga diarahkan ke channel Gold & Nasdaq');
  assert.strictEqual(specs.formatDistance(142.5, 'NAS100'), '142.5 poin');

  // Normalisasi typo huruf kecil ('USDCHf') & pewarisan sufiks broker '.GK'
  const chf = specs.getSymbolSpec('USDCHf');
  assert.strictEqual(chf.symbol, 'USDCHF');
  assert.strictEqual(chf.brokerSymbol, 'USDCHF.GK');
  assert.strictEqual(chf.digits, 5);
  assert.strictEqual(chf.cluster, 'USD_MAJORS');

  const gj = specs.getSymbolSpec('GBPJPY');
  assert.strictEqual(gj.brokerSymbol, 'GBPJPY.GK');
  assert.strictEqual(gj.digits, 3);
  assert.strictEqual(gj.cluster, 'JPY_CROSSES');
  assert.strictEqual(specs.formatDistance(0.245, 'GBPJPY'), '24.5 pips');
  assert.strictEqual(specs.formatDistance(0.00185, 'EURUSD'), '18.5 pips');
  assert.strictEqual(specs.formatDistance(12.5, 'XAUUSD'), '$12.50');
  ok('Registri 10 simbol, normalisasi USDCHf -> USDCHF.GK, dan konversi pips/$ akurat');

  // Analisa indikator deterministik pada harga 5 desimal (EURUSD ~ 1.09500)
  const eurCandles = [];
  let p = 1.09000;
  for (let i = 0; i < 250; i++) {
    const open = p;
    const close = p + 0.00018 + (i % 2 === 0 ? 0.00005 : -0.00002);
    eurCandles.push({
      time: new Date(Date.UTC(2026, 10, 20, 0, i * 15)).toISOString(),
      open,
      high: Math.max(open, close) + 0.00025,
      low: Math.min(open, close) - 0.00020,
      close,
      volume: 1200 + (i % 5) * 100
    });
    p = close;
  }

  const eurAnalysis = ti.analyzeTimeframe(eurCandles, { timeframe: 'M15', symbol: 'EURUSD' });
  assert.ok(!eurAnalysis.error, 'Analisa EURUSD M15 selesai tanpa error');
  assert.ok(eurAnalysis.atr > 0 && eurAnalysis.atr < 0.01, `ATR EURUSD terjaga di 5 desimal (${eurAnalysis.atr})`);

  const eurPlan = signalService.buildSignalPlan({
    analyses: [eurAnalysis],
    direction: 'BUY',
    livePrice: eurAnalysis.lastPrice,
    symbol: 'EURUSD.GK'
  });
  assert.ok(eurPlan, 'Rencana sinyal EURUSD berhasil disusun (tidak terpotong jadi 0 oleh round2)');
  assert.strictEqual(eurPlan.symbol, 'EURUSD');
  assert.ok(eurPlan.riskPips > 0, `Risiko EURUSD terhitung dalam pips (${eurPlan.riskPips} pips)`);
  assert.ok(eurPlan.takeProfits[0].price > eurPlan.entry, 'TP1 EURUSD berada di atas Entry pada presisi 5 digit');

  const eurCard = signalService.formatSignalCard(eurPlan, {
    livePrice: eurPlan.entry,
    waktu: '15:00 WIB • 27/11/2026'
  });
  assert.ok(eurCard.includes('💱 FOREX • SINYAL BUY EURUSD'), 'Kartu Forex menampilkan badge 💱 FOREX');
  assert.ok(eurCard.includes('pips'), 'Kartu Forex menampilkan risiko & trailing dalam pips');
  assert.ok(!eurCard.includes('risiko $'), 'Kartu Forex tidak memakai simbol dolar');
  assert.deepStrictEqual(signalService.findRecipeLeak(eurCard), [], 'Kartu Forex 100% bersih dari kebocoran resep');

  const tp1Forex = signalService.formatTpHitNotification(eurPlan, 1);
  assert.ok(tp1Forex.includes('💱 <b>EURUSD</b>'), 'Auto-update TP1 Forex menyebut badge & nama pair');
  assert.ok(!tp1Forex.includes('$1.'), 'Auto-update TP1 Forex tidak menempelkan tanda $ pada kurs Forex');
  ok('Mesin indikator 5-digit, kartu sinyal pips, dan auto-update TP Forex presisi & bebas bocor resep');
}

// ============================================================
// POIN B: CLUSTER SNIPER KETAT (ANTI-SPAM & DOUBLE EXPOSURE)
// ============================================================
console.log('\n🅱️  Poin B — Cluster Sniper Ketat (3 Klaster: GOLD, USD_MAJORS, JPY_CROSSES)');
{
  const makeCand = (symbol, score, rvol, roomUsd, reqTp1Usd) => ({
    symbol,
    evaluation: { aligned: true, direction: score > 0 ? 'BUY' : 'SELL', scores: { M15: score } },
    analyses: [{ timeframe: 'M15', totalScore: score, volumeAnalysis: { rvol } }],
    roomToRun: { roomToRunUsd: roomUsd, requiredTp1Usd: reqTp1Usd },
    plan: { symbol, direction: score > 0 ? 'BUY' : 'SELL', entry: 1.1, stopLoss: 1.09 },
    decision: { release: true, reason: 'SETUP_BARU' }
  });

  // Simulasi lonjakan pelemahan USD: 3 pair USD_MAJORS lolos serentak + 2 pair JPY_CROSSES + XAUUSD
  const candidates = [
    makeCand('EURUSD', 6, 1.3, 0.0030, 0.0015),
    makeCand('GBPUSD', 8, 1.9, 0.0045, 0.0018), // Terkuat di USD_MAJORS (skor 8)
    makeCand('AUDUSD', 7, 1.5, 0.0025, 0.0012),
    makeCand('EURJPY', -6, 1.4, 0.40, 0.20),
    makeCand('GBPJPY', -6, 2.1, 0.65, 0.25),    // Seri skor |-6|, menang di RVOL 2.1x!
    makeCand('XAUUSD', 7, 1.6, 20.0, 8.0)       // Satu-satunya di GOLD
  ];

  const sniper1 = signalService.selectClusterWinners(candidates, []);
  assert.deepStrictEqual(
    sniper1.winners.map((w) => w.symbol).sort(),
    ['GBPJPY', 'GBPUSD', 'XAUUSD'],
    'Masing-masing klaster hanya merilis 1 setup terkuat'
  );
  assert.strictEqual(sniper1.suppressed.length, 3, '3 pair seklaster lainnya ditahan');
  assert.ok(sniper1.suppressed.every((s) => s.reason === 'KALAH_RANKING_KLASTER'));
  ok('Intra-slot Cluster Sniper meranking |skor| -> RVOL -> Room-to-Run dan menahan 3 sinyal kembar');

  // Uji batas posisi OPEN aktif per klaster (USD_MAJORS sudah punya 2 OPEN -> blokir rilis USD ke-3!)
  const existingOpen = [
    { symbol: 'EURUSD', status: 'OPEN' },
    { symbol: 'NZDUSD', status: 'OPEN' }
  ];
  const sniper2 = signalService.selectClusterWinners(
    [makeCand('GBPUSD', 9, 2.2, 0.005, 0.002), makeCand('USDJPY', 6, 1.5, 0.4, 0.2)],
    existingOpen
  );
  assert.deepStrictEqual(sniper2.winners.map((w) => w.symbol), ['USDJPY'], 'USDJPY di klaster JPY_CROSSES tetap jalan');
  assert.strictEqual(sniper2.suppressed[0].candidate.symbol, 'GBPUSD');
  assert.strictEqual(sniper2.suppressed[0].reason, 'CLUSTER_MAX_OPEN');
  ok('Batas eksposur klaster menahan rilis baru saat USD_MAJORS sudah memiliki 2 setup OPEN');
}

// ============================================================
// POIN C: SERIAL REQUEST QUEUE (MUTEX) DI MT5 BRIDGE SERVICE
// ============================================================
console.log('\n🅲  Poin C — Serial Request Queue (Mutex) MT5 Bridge');
{
  const order = [];
  const p1 = bridge.enqueueBridgeCall(async () => {
    order.push('start-1');
    await new Promise((r) => setTimeout(r, 30));
    order.push('end-1');
    return 'A';
  });
  const p2 = bridge.enqueueBridgeCall(async () => {
    order.push('start-2');
    await new Promise((r) => setTimeout(r, 10));
    order.push('end-2');
    return 'B';
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.strictEqual(r1, 'A');
  assert.strictEqual(r2, 'B');
  assert.deepStrictEqual(order, ['start-1', 'end-1', 'start-2', 'end-2'], 'Panggilan ke bridge berbaris satu per satu tanpa tumpang tindih');
  ok('enqueueBridgeCall menjamin tidak ada dua koneksi MT5 berjalan bersamaan');
}

// ============================================================
// POIN D: JADWAL SESI ASIA (06:00 vs 07:00 WIB) & NEWS SHIELD MATA UANG
// ============================================================
console.log('\n🅳  Poin D — Jadwal Sesi Asia & Currency-Aware News Shield');
{
  const cfg = scheduler.getScheduleConfig();
  assert.strictEqual(cfg.startHour, 6, 'Jendela scheduler maju ke 06:00 WIB untuk melayani pair Asia/JPY');

  const jam6 = scheduler.getEligibleSpecsForHour(6, cfg).map((s) => s.symbol);
  assert.deepStrictEqual(
    jam6,
    ['AUDUSD', 'NZDUSD', 'USDJPY', 'EURJPY', 'GBPJPY', 'AUDJPY'],
    'Jam 06:00 WIB hanya mengevaluasi 6 pair Asia/JPY'
  );

  const jam7 = scheduler.getEligibleSpecsForHour(7, cfg).map((s) => s.symbol);
  assert.strictEqual(jam7.length, 11, 'Mulai jam 07:00 WIB seluruh 11 instrumen aktif dievaluasi');
  ok('Pemisahan jam mulai 06:00 WIB (Asia/JPY) vs 07:00 WIB (Gold, Nasdaq, & Eropa) berjalan akurat');

  // Currency-Aware News Shield:
  // 1) Berita Red Folder AUD -> bekukan AUDUSD & AUDJPY, bebaskan EURUSD, GBPJPY, dan XAUUSD!
  const audShield = {
    calendarAvailable: true,
    shieldMode: 'PROTECTION_ACTIVE',
    isSafeForTrading: false,
    activeDangerEvent: '[AUD] RBA Rate Statement',
    activeDangerEvents: [{ currency: 'AUD', event: 'RBA Rate Statement', label: '[AUD] RBA Rate Statement' }]
  };
  assert.strictEqual(signalService.evaluateNewsGuard(audShield, 'AUDUSD').block, true);
  assert.strictEqual(signalService.evaluateNewsGuard(audShield, 'AUDJPY').block, true);
  assert.strictEqual(signalService.evaluateNewsGuard(audShield, 'EURUSD').block, false);
  assert.strictEqual(signalService.evaluateNewsGuard(audShield, 'GBPJPY').block, false);
  assert.strictEqual(signalService.evaluateNewsGuard(audShield, 'XAUUSD').block, false);

  // 2) Berita Red Folder USD -> bekukan SEMUA 10 instrumen (termasuk EURJPY, GBPJPY, AUDJPY)!
  const usdShield = {
    calendarAvailable: true,
    shieldMode: 'PROTECTION_ACTIVE',
    isSafeForTrading: false,
    activeDangerEvent: '[USD] Core CPI m/m',
    activeDangerEvents: [{ currency: 'USD', event: 'Core CPI m/m', label: '[USD] Core CPI m/m' }]
  };
  for (const s of specs.getMonitoredSymbolSpecs()) {
    assert.strictEqual(
      signalService.evaluateNewsGuard(usdShield, s.symbol).block,
      true,
      `Berita USD wajib membekukan ${s.symbol}`
    );
  }
  ok('Currency-Aware News Shield: berita non-USD spesifik mata uang, berita USD membekukan ke-10 instrumen');
}

// ============================================================
// POIN E: SELF-LEARNING PER SIMBOL, RECAP PORTOFOLIO, & ADMIN QA MULTI-PAIR
// ============================================================
console.log('\n🅴  Poin E — Jurnal Per Simbol, Recap Portofolio, & Tanya-Jawab Multi-Pair');
{
  // Riwayat XAUUSD di sesi ASIA buruk (0 menang dari 6), tapi USDJPY belum punya kekalahan di ASIA
  const mixedHistory = [
    ...Array.from({ length: 6 }, () => ({ symbol: 'XAUUSD', status: 'SL', maxTpHit: 0, session: 'ASIA', finalR: -1 })),
    { symbol: 'GBPJPY', status: 'TP3', maxTpHit: 3, session: 'LONDON', finalR: 3 },
    { symbol: 'GBPJPY', status: 'TP3', maxTpHit: 3, session: 'NEWYORK', finalR: 3 },
    { symbol: 'EURUSD', status: 'BREAKEVEN', maxTpHit: 1, session: 'LONDON', finalR: 0 }
  ];

  const goldAsia = journalService.computeAdaptiveSessionThreshold(mixedHistory, 'ASIA', 5, { symbol: 'XAUUSD' });
  const ujAsia = journalService.computeAdaptiveSessionThreshold(mixedHistory, 'ASIA', 5, { symbol: 'USDJPY' });
  assert.strictEqual(goldAsia.effectiveMinScore, 7, 'XAUUSD diperketat +2 di sesi ASIA karena rekornya buruk');
  assert.strictEqual(ujAsia.effectiveMinScore, 5, 'USDJPY TIDAK ikut dihukum oleh rekor ASIA milik XAUUSD');
  ok('Self-Learning Session Threshold terisolasi per simbol');

  // Breakdown Portofolio & Leaderboard di Recap Mingguan
  const breakdown = journalService.computePortfolioBreakdown(mixedHistory);
  assert.strictEqual(breakdown.gold.totalR, -6);
  assert.strictEqual(breakdown.forex.totalR, 6);
  assert.strictEqual(breakdown.leaderboard[0].symbol, 'GBPJPY', 'GBPJPY (+6.0R) memimpin puncak Leaderboard');

  const weeklyText = recapService.formatWeeklyRecap({
    periode: '20 – 26 November 2026',
    stats: breakdown.all,
    kumulatif: breakdown.all,
    gate: { evaluasi: 680, rilis: 9, alasan: { KALAH_RANKING_KLASTER: 14, CLUSTER_MAX_OPEN: 5 } },
    allSignals: mixedHistory
  });
  assert.ok(weeklyText.includes('Sub-Rekor Segmen Instrumen'), 'Recap menampilkan pemisahan XAUUSD vs Forex');
  assert.ok(weeklyText.includes('🥇 <b>GBPJPY</b>: <b>+6.0R</b>'), 'Recap menampilkan Leaderboard R per Pair');
  assert.ok(weeklyText.includes('Cluster Sniper'), 'Recap menampilkan tally penahanan Cluster Sniper');
  ok('Recap Mingguan menampilkan Total R, Sub-Rekor XAUUSD vs Forex, dan Leaderboard Pair');

  // Tanya-jawab Admin Multi-Pair
  assert.strictEqual(mq.isMarketQuestion('gimana arah gbpjpy sekarang?'), true);
  assert.strictEqual(mq.detectSymbol('gimana arah gbpjpy sekarang?'), 'GBPJPY');
  assert.strictEqual(mq.isMarketQuestion('level support gj h1 di berapa'), true);
  assert.strictEqual(mq.detectSymbol('level support gj h1 di berapa'), 'GBPJPY');
  assert.strictEqual(mq.detectTimeframe('level support gj h1 di berapa'), 'H1');
  assert.strictEqual(mq.isMarketQuestion('au ah gelap'), false, 'Singkatan 2 huruf tanpa konteks pasar tidak membajak obrolan biasa');
  ok('Deteksi simbol multi-pair di grup Admin akurat dan aman dari false-positive obrolan santai');
}

// ============================================================
// POIN F: UJI 4 UPGRADE REGIME-ADAPTIVE 2026 & QUANT VALIDATION SUITE
// ============================================================
console.log('\n🅵  Poin F — 4 Upgrade Regime-Adaptive 2026 & Quant Validation Suite');
{
  const quantSuite = (await import('../src/utils/quantValidationSuite.js')).default;

  // 1. TP Snapping (Front-Running angka psikologis bulat 1.10000 di EURUSD)
  const snapped = signalService.snapTakeProfitToLiquidity({
    rawTpPrice: 1.10018, // melewati tipis 1.10000 sejauh 1.8 pips
    entry: 1.09750,
    risk: 0.00150,       // 15 pips
    isBuy: true,
    minR: 1.2,
    spec: specs.getSymbolSpec('EURUSD'),
    m15: { levels: { resistances: [1.10005] }, adrAnalysis: { pdh: 1.10010 } }
  });
  assert.ok(snapped < 1.10000, `TP2 EURUSD di-snap ke depan tembok bulat 1.10000 (dapat ${snapped})`);
  ok(`Liquidity TP Front-Running menarik TP dari 1.10018 ke ${snapped} tepat di depan tembok 1.10000`);

  // 2. BoJ Shockwave Cooldown menahan pair JPY saat ada candle whipsaw intervensi (>3.2x ATR dgn ekor panjang)
  const shockGuard = signalService.evaluateConfluence([{
    timeframe: 'M15',
    totalScore: 8,
    shockwave: { active: true, maxBarAtr: 4.3, whipsawDetected: true, detail: 'Guncangan 4.3x ATR' }
  }], { symbol: 'USDJPY' });
  assert.strictEqual(shockGuard.aligned, false);
  assert.strictEqual(shockGuard.reason, 'BOJ_SHOCKWAVE_COOLDOWN');
  ok('BoJ Shockwave Filter menahan sinyal USDJPY saat terdeteksi guncangan whipsaw intervensi');

  // 3. ADR Fuel Gauge menahan USD Major saat bensin harian sudah >= 95% habis di pucuk hari
  const adrGuard = signalService.evaluateConfluence([{
    timeframe: 'M15',
    totalScore: 7,
    lastPrice: 1.09950,
    adrAnalysis: { adr: 0.00650, todayRange: 0.00630, usedRatio: 0.97, todayHigh: 1.09960, todayLow: 1.09330 }
  }], { symbol: 'EURUSD' });
  assert.strictEqual(adrGuard.aligned, false);
  assert.strictEqual(adrGuard.reason, 'ADR_EXHAUSTED');
  ok('ADR Fuel Gauge menahan sinyal BUY EURUSD di pucuk harian saat ADR sudah terpakai 97%');

  // 4. Currency Strength Matrix menolak tarik-tambang & anomali cermin EURUSD <-> USDCHF
  const matrixMock = signalService.computeCurrencyStrengthMatrix({
    EURUSD: { totalScore: 7, htfAnchor: { bias: 'BULLISH' } },
    USDCHF: { totalScore: 6, htfAnchor: { bias: 'BULLISH' } }, // Anomali! Ikut naik tajam
    GBPUSD: { totalScore: -6, htfAnchor: { bias: 'BEARISH' } },
    USDJPY: { totalScore: -6, htfAnchor: { bias: 'BEARISH' } },
    EURJPY: { totalScore: -5, htfAnchor: { bias: 'BEARISH' } },
    GBPJPY: { totalScore: 6, htfAnchor: { bias: 'BULLISH' } },
    AUDJPY: { totalScore: -5, htfAnchor: { bias: 'BEARISH' } }
  });
  const mirrorCheck = signalService.evaluateCurrencyBreadth({
    symbol: 'EURUSD',
    direction: 'BUY',
    matrix: matrixMock,
    analysesBySymbol: { USDCHF: { totalScore: 6 } }
  });
  assert.strictEqual(mirrorCheck.allowed, false);
  assert.strictEqual(mirrorCheck.reason, 'MIRROR_PAIR_DIVERGENCE');

  const jpyCheck = signalService.evaluateCurrencyBreadth({
    symbol: 'GBPJPY',
    direction: 'BUY',
    matrix: matrixMock
  });
  assert.strictEqual(jpyCheck.allowed, false, 'GBPJPY BUY ditolak saat 3/4 pair JPY justru bearish (Yen menguat)');
  ok('Currency Strength Heatmap menolak sinyal tarik-tambang JPY & anomali cermin EURUSD/USDCHF');

  // 5. Monte Carlo deterministik menghasilkan metrik risiko lengkap
  const mc = quantSuite.runMonteCarloSimulation(
    [{ realizedR: 1.4 }, { realizedR: -1.05 }, { realizedR: 0.4 }, { realizedR: 2.1 }, { realizedR: -1.05 }, { realizedR: 0.9 }],
    { iterations: 500, horizonTrades: 50 }
  );
  assert.strictEqual(mc.valid, true);
  assert.ok(Number.isFinite(mc.worst95PctMaxDdPct) && mc.worst95PctMaxDdPct > 0);
  ok(`Monte Carlo Engine valid (Worst 95% DD: ${mc.worst95PctMaxDdPct}%, Losing Streak 95%: ${mc.worst95PctLosingStreak}x)`);
}

// ============================================================
// POIN G: UJI ARSITEKTUR DUAL-GEAR HYBRID (XAUUSD M15 + 9 FOREX H1)
// ============================================================
console.log('\n🅶  Poin G — Dual-Gear Hybrid Engine (Gold M15 tiap 15m + 9 Forex H1 SL 1.8x ATR tiap jam :00)');
{
  const cfg = scheduler.getScheduleConfig();

  // 1. Verifikasi spesifikasi Gear & pemisahan channel Gold+Nasdaq vs Forex
  process.env.GOLD_REPORT_CHAT_ID = '-1004442843454';
  process.env.FOREX_REPORT_CHAT_ID = '-5294356098';
  const splitCfg = scheduler.getScheduleConfig();
  assert.deepStrictEqual(splitCfg.chatIds, ['-1004442843454'], 'Gold & Nasdaq masuk ke channel -1004442843454');
  assert.deepStrictEqual(splitCfg.forexChatIds, ['-5294356098'], '9 Pair Forex terpisah ke channel -5294356098');

  assert.strictEqual(specs.getSymbolSpec('XAUUSD').signalTimeframe, 'M15');
  assert.strictEqual(specs.getSymbolSpec('NAS100').signalTimeframe, 'M15');
  for (const fx of specs.DEFAULT_FOREX_SYMBOLS) {
    const sp = specs.getSymbolSpec(fx);
    assert.strictEqual(sp.signalTimeframe, 'H1', `${fx} wajib dikunci ke timeframe H1`);
    assert.ok(sp.slAtrMultiplier >= 1.8 && sp.slAtrMultiplier <= 2.2, `${fx} wajib memakai SL adaptif H1 (1.8x-2.1x ATR)`);
  }
  ok('Gold & Nasdaq terkunci di Gear 1 (M15 -> Grup #1) dan 9 Forex di Gear 2 (H1 -> Grup #2)');

  // 2. Verifikasi penjadwalan slot Dual-Gear 11 Instrumen:
  //    - 06:00 WIB (:00): 6 pair Asia/JPY H1 aktif
  //    - 06:15 WIB (:15): 0 rilis baru (Gold & Nasdaq mulai 07:00, Forex H1 tunggu jam bulat)
  //    - 08:00 WIB (:00): 11 instrumen penuh (XAUUSD M15 + NAS100 M15 + 9 Forex H1)
  //    - 08:15, 08:30, 08:45 WIB: XAUUSD & NAS100 (Gear 1 M15) dievaluasi tiap 15 menit!
  const due0600 = scheduler.getSpecsDueForSlot({ hour: 6, minute: 1 }, cfg).map((s) => s.symbol);
  assert.deepStrictEqual(due0600, ['AUDUSD', 'NZDUSD', 'USDJPY', 'EURJPY', 'GBPJPY', 'AUDJPY']);

  const due0615 = scheduler.getSpecsDueForSlot({ hour: 6, minute: 16 }, cfg).map((s) => s.symbol);
  assert.deepStrictEqual(due0615, [], 'Pukul 06:15 WIB tidak menarik 9 Forex H1 berulang kali');

  const due0800 = scheduler.getSpecsDueForSlot({ hour: 8, minute: 2 }, cfg).map((s) => s.symbol);
  assert.strictEqual(due0800.length, 11, 'Pukul 08:00 WIB (pergantian jam) mengevaluasi ke-11 instrumen');

  const due0815 = scheduler.getSpecsDueForSlot({ hour: 8, minute: 15 }, cfg).map((s) => s.symbol);
  assert.deepStrictEqual(due0815, ['XAUUSD', 'NAS100'], 'Pukul 08:15 WIB mengevaluasi Gear 1 (XAUUSD & NAS100 M15)');
  const due0830 = scheduler.getSpecsDueForSlot({ hour: 8, minute: 31 }, cfg).map((s) => s.symbol);
  assert.deepStrictEqual(due0830, ['XAUUSD', 'NAS100'], 'Pukul 08:30 WIB mengevaluasi Gear 1 (XAUUSD & NAS100 M15)');
  const due0845 = scheduler.getSpecsDueForSlot({ hour: 8, minute: 45 }, cfg).map((s) => s.symbol);
  assert.deepStrictEqual(due0845, ['XAUUSD', 'NAS100'], 'Pukul 08:45 WIB mengevaluasi Gear 1 (XAUUSD & NAS100 M15)');
  ok('Jadwal Dual-Gear memisahkan ritme Gold & Nasdaq M15 (:00/:15/:30/:45) vs 9 Forex H1 (:00) dengan presisi');

  // 3. Verifikasi analyzeTimeframe & evaluateConfluence berjalan native pada candle H1 (dengan jangkar H4 + ADR + Shockwave)
  const gjH1Candles = [];
  let gjPrice = 195.000;
  for (let i = 0; i < 260; i++) {
    const open = gjPrice;
    const step = 0.085 + (i % 3 === 0 ? 0.030 : -0.015);
    const close = open + step;
    gjH1Candles.push({
      time: new Date(Date.UTC(2026, 10, 1, 0, 0) + i * 3600000).toISOString(),
      open,
      high: Math.max(open, close) + 0.120,
      low: Math.min(open, close) - 0.090,
      close,
      volume: 2400 + (i % 6) * 200
    });
    gjPrice = close;
  }

  const gjH1 = ti.analyzeTimeframe(gjH1Candles, { timeframe: 'H1', symbol: 'GBPJPY' });
  assert.strictEqual(gjH1.timeframe, 'H1');
  assert.ok(gjH1.htfAnchor && gjH1.htfAnchor.barsCount >= 50 && gjH1.htfAnchor.h4BarsCount >= 10, 'Analisa H1 GBPJPY menyintesis jangkar H4 + makro D1');
  assert.ok(gjH1.adrAnalysis && gjH1.adrAnalysis.adr > 0, 'Analisa H1 GBPJPY menghitung ADR Fuel Gauge harian');
  assert.ok(gjH1.shockwave && typeof gjH1.shockwave.active === 'boolean', 'Analisa H1 GBPJPY mengaktifkan detektor Shockwave BoJ');

  const gjEval = signalService.evaluateConfluence([gjH1], { symbol: 'GBPJPY', minScore: 5 });
  assert.ok(gjEval.scores.H1 !== undefined, 'evaluateConfluence menilai skor H1 secara native untuk GBPJPY');
  assert.notStrictEqual(gjEval.reason, 'TIMEFRAME_HILANG', 'evaluateConfluence tidak menolak analisa H1 pada Forex');
  ok(`Mesin indikator & gerbang konfluensi H1 GBPJPY berjalan native (H1 skor: ${gjH1.totalScore}, H4 bars: ${gjH1.htfAnchor.barsCount}, D1 bars: ${gjH1.htfAnchor.h4BarsCount}, ADR: ${gjH1.adrAnalysis.adr})`);
}

console.log('\n==============================================================');
console.log(`🎉 SELURUH ${passed} PENGUJIAN MULTI-PAIR & DUAL-GEAR LULUS SEMPURNA!`);
console.log('==============================================================');
