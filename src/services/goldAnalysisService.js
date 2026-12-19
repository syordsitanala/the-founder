/**
 * ============================================================
 * goldAnalysisService.js — Dual-Pillar XAUUSD Analysis Engine
 * ============================================================
 * Orkestrator dua pilar analisa emas:
 *
 *   1. TECHNICAL → OHLC broker → indikator deterministik → narasi AI
 *   2. DXY       → korelasi Dollar Index vs emas + grounding Google Search
 *   3. CONFLUENCE→ menggabungkan keduanya menjadi satu keputusan
 *
 * Pilar NEWS dicabut bersama seluruh produk berita. Kalender Forex Factory
 * tetap ditarik, tapi sekarang HANYA melayani gerbang pembeku sinyal di
 * sekitar rilis high-impact (lihat evaluateNewsGuard) — tidak lagi
 * dinarasikan model maupun ditampilkan ke pengguna.
 *
 * Pembagian tugas yang disengaja: ANGKA dihitung oleh kode (Node/MT5),
 * NARASI ditulis oleh model. Model tidak pernah diminta menebak harga.
 * ============================================================
 */

import axios from 'axios';
import { getSecrets } from '../config/appConfig.js';
import { getApiConfig, callVertexWithSearch } from './geminiService.js';
import { callDeepSeekApi } from './deepseekService.js';
import * as economicNewsService from './economicNewsService.js';
import { getCandles, getLiveQuote } from './mt5BridgeService.js';
import { analyzeTimeframe } from '../utils/technicalIndicators.js';
import prompts from './goldAnalysisPrompts.js';
import * as goldSignalService from './goldSignalService.js';
import { findRecipeLeak } from './signalPresentationService.js';
import { getActiveMt5Account, getGoldSymbol } from '../config/mt5Account.js';
import { getSymbolSpec, normalizeBaseSymbol, toBrokerSymbol, formatPrice } from '../config/symbolSpecs.js';
import logger from '../utils/logger.js';

/** Jumlah bar M15 yang ditarik (500 bar M15 = 125 jam = 1 minggu penuh trading + cukup untuk sintesis H1 internal). */
const BAR_COUNT = 500;

/** Timeframe default: Single-Fetch M15 Sniper Engine (hemat 67% panggilan ke MT5 Bridge). */
const DEFAULT_TIMEFRAMES = ['M15'];

/** Kandidat simbol Dollar Index di berbagai broker. */
const DXY_SYMBOL_CANDIDATES = (process.env.DXY_SYMBOL || 'USDX;DXY;USDIDX;DX')
  .split(';')
  .map((s) => s.trim())
  .filter(Boolean);

/** Cache hasil analisa (AI mahal + lambat). */
const analysisCache = new Map();
const CACHE_TTL_MS = Number(process.env.GOLD_ANALYSIS_CACHE_MS || 10 * 60 * 1000);

function getCached(key) {
  const hit = analysisCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  return null;
}

function setCached(key, value) {
  analysisCache.set(key, { value, at: Date.now() });
  return value;
}

// ============================================================
// PEMANGGILAN MODEL
// ============================================================

/**
 * Memanggil Gemini Pro di Vertex dengan Google Search grounding.
 * Dipakai untuk pilar DXY yang butuh data web terkini.
 *
 * @param {string} promptText
 * @param {string} systemInstruction
 * @param {Object} [options]
 * @returns {Promise<string>}
 */
function callGroundedModel(promptText, systemInstruction, options = {}) {
  const { modelId = 'gemini-3.1-pro-preview', temperature = 0.3, timeout = 120000 } = options;
  return callVertexWithSearch(promptText, systemInstruction, { modelId, temperature, timeout });
}

/**
 * Memanggil Gemini tanpa grounding (pilar Technical & Confluence —
 * seluruh datanya sudah ada di prompt, tidak perlu cari web).
 *
 * @param {string} promptText
 * @param {string} systemInstruction
 * @param {Object} [options]
 * @returns {Promise<string>}
 */
async function callReasoningModel(promptText, systemInstruction, options = {}) {
  const { modelId = 'gemini-3.1-pro-preview', temperature = 0.25, timeout = 120000 } = options;
  const { aiProvider } = getSecrets();

  if (aiProvider === 'deepseek') {
    return await callDeepSeekApi(promptText, systemInstruction, {
      modelId,
      temperature,
      timeout,
      throwOnError: true,
    });
  }

  const { apiUrl, headers } = await getApiConfig(modelId, false, 'vertex');

  const payload = {
    contents: [{ role: 'user', parts: [{ text: promptText }] }],
    systemInstruction: { parts: [{ text: systemInstruction }] },
    generationConfig: { temperature }
  };

  const response = await axios.post(apiUrl, payload, {
    headers,
    timeout,
    validateStatus: () => true
  });

  if (response.status !== 200) {
    throw new Error(`Vertex ${response.status}: ${JSON.stringify(response.data).substring(0, 200)}`);
  }

  const text = response.data?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join('\n');
  if (!text) {
    const reason = response.data?.candidates?.[0]?.finishReason || 'respons kosong';
    throw new Error(`Model tidak mengembalikan teks (${reason})`);
  }
  return text.trim();
}

/**
 * Pintu keluar `callReasoningModel` untuk pemanggil di luar berkas ini.
 *
 * Namanya sengaja `askWithNumbers`, bukan `callModel`: satu-satunya cara
 * sah memakai fungsi ini adalah menyertakan angka yang sudah terhitung di
 * dalam `promptText`. Model di sistem ini tidak pernah dimintai harga dari
 * ingatannya, dan nama fungsi yang netral akan mengundang pemakaian yang
 * justru melakukan itu.
 *
 * @param {string} promptText - Wajib sudah memuat seluruh angkanya
 * @param {string} systemInstruction
 * @param {Object} [options]
 * @returns {Promise<string>}
 */
export function askWithNumbers(promptText, systemInstruction, options = {}) {
  return callReasoningModel(promptText, systemInstruction, options);
}

// ============================================================
// PILAR 2 — TECHNICAL
// ============================================================

/**
 * Membuang bar terakhir — bar yang sedang berjalan.
 *
 * Bridge menarik candle dengan `copy_rates_from_pos(symbol, tf, 0, count)`,
 * dan posisi 0 adalah bar yang BELUM tutup. Untuk tampilan dan analisa
 * internal itu justru yang diinginkan: pembaca ingin melihat keadaan
 * sekarang.
 *
 * Untuk gerbang sinyal, tidak. Skor yang dihitung dari bar berjalan
 * bergoyang sepanjang bar itu hidup: pukul 20:07 sebuah timeframe bisa
 * menyentuh ambang, lalu bar ditutup di bawahnya pukul 20:15. Sinyalnya
 * sudah telanjur dikirim, dan aturan satu-sinyal-per-setup justru
 * mengunci setup itu sampai stop atau target tersentuh. Karena itu
 * keputusan rilis hanya boleh berdiri di atas bar yang sudah selesai.
 *
 * @param {Array<Object>} candles - Urut lama → baru
 * @param {boolean} enabled
 * @returns {Array<Object>}
 */
export function dropFormingBar(candles, enabled) {
  if (!enabled || candles.length <= 1) return candles;
  return candles.slice(0, -1);
}

/**
 * Analisa teknikal multi-timeframe XAUUSD.
 *
 * @param {Object} [options]
 * @param {string} [options.symbol]
 * @param {string[]} [options.timeframes]
 * @param {'EMA'|'SMA'} [options.maType]
 * @param {boolean} [options.withNarrative] - false = hanya angka, tanpa panggil AI
 * @param {boolean} [options.forceRefresh]
 * @param {boolean} [options.closedBarsOnly] - true = buang bar yang belum tutup
 * @returns {Promise<Object>}
 */
export async function runTechnicalAnalysis(options = {}) {
  const {
    symbol = getGoldSymbol(),
    timeframes: explicitTimeframes = null,
    maType = process.env.GOLD_MA_TYPE || 'EMA',
    withNarrative = true,
    forceRefresh = false,
    closedBarsOnly = false,
    prefetchedCandles = null
  } = options;

  const spec = getSymbolSpec(symbol);
  const timeframes = Array.isArray(explicitTimeframes) && explicitTimeframes.length
    ? explicitTimeframes
    : [spec.signalTimeframe || 'M15'];
  const brokerSymbol = toBrokerSymbol(symbol);
  const cacheKey = `technical|${spec.symbol}|${timeframes.join(',')}|${maType}|${withNarrative}|${closedBarsOnly}`;
  if (!forceRefresh && !prefetchedCandles) {
    const cached = getCached(cacheKey);
    if (cached) return cached;
  }

  const fetched = [];
  for (const tf of timeframes) {
    const prefetchTf = prefetchedCandles?.timeframe || (spec.signalTimeframe || 'M15');
    if (prefetchedCandles && prefetchTf === tf && Array.isArray(prefetchedCandles.candles)) {
      fetched.push({ timeframe: tf, ...prefetchedCandles });
      continue;
    }

    let data = null;
    let lastError = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        data = await getCandles(brokerSymbol, tf, BAR_COUNT, forceRefresh);
        break;
      } catch (err) {
        lastError = err;
        if (attempt === 1) {
          logger.warn(`[GoldAnalysis] Candle ${brokerSymbol} ${tf} gagal (percobaan 1): ${err.message} — mencoba ulang.`);
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    }

    if (data) {
      fetched.push({ timeframe: tf, ...data });
    } else {
      logger.warn(`[GoldAnalysis] Gagal menarik candle ${brokerSymbol} ${tf}: ${lastError?.message}`);
      fetched.push({ timeframe: tf, candles: [], source: 'UNAVAILABLE', error: lastError?.message });
    }
  }

  // 2. Hitung indikator secara deterministik sesuai digit & karakter volatilitas simbol
  const processedCandles = fetched.map((f) => ({
    ...f,
    effectiveCandles: f.candles.length ? dropFormingBar(f.candles, closedBarsOnly) : []
  }));

  const analyses = processedCandles.map((f) => {
    if (!f.effectiveCandles.length) {
      return { timeframe: f.timeframe, error: f.error || 'Data candle kosong', candleCount: 0 };
    }
    return analyzeTimeframe(f.effectiveCandles, {
      timeframe: f.timeframe,
      maType,
      symbol: spec.symbol
    });
  });

  // Sumber data paling pesimis menentukan label keseluruhan
  const sources = fetched.map((f) => f.source);
  const dataSource = sources.includes('UNAVAILABLE')
    ? 'UNAVAILABLE'
    : (sources.includes('SYNTHETIC_FALLBACK') ? 'SYNTHETIC_FALLBACK' : 'MT5_LIVE');

  let livePrice = null;
  if (closedBarsOnly) {
    // STRICT CAUSALITY (Phase 2): never leak un-dropped forming bar close into signal evaluation
    const primaryClosed = processedCandles.find((f) => f.effectiveCandles?.length);
    if (primaryClosed) {
      livePrice = Number(primaryClosed.effectiveCandles[primaryClosed.effectiveCandles.length - 1].close);
    }
  } else {
    // Interactive /analisa view: show live bid quote or forming bar close
    const primaryRaw = fetched.find((f) => f.source === 'MT5_LIVE' && f.candles?.length);
    if (primaryRaw && !spec.isGold) {
      livePrice = Number(primaryRaw.candles[primaryRaw.candles.length - 1].close);
    } else {
      try {
        const tick = await getLiveQuote(brokerSymbol);
        if (tick?.bid) livePrice = Number(tick.bid);
      } catch (e) { /* harga live opsional */ }
    }
  }

  const result = {
    pillar: 'TECHNICAL',
    symbol: spec.symbol,
    brokerSymbol,
    maType,
    dataSource,
    closedBarsOnly,
    livePrice,
    generatedAt: new Date().toISOString(),
    analyses,
    narrative: null,
    promptUsed: null
  };

  if (!withNarrative) return setCached(cacheKey, result);

  const promptText = prompts.buildTechnicalPrompt({ symbol, maType, analyses, dataSource, livePrice });
  result.promptUsed = promptText;

  try {
    result.narrative = await callReasoningModel(promptText, prompts.TECHNICAL_SYSTEM_INSTRUCTION);
  } catch (err) {
    logger.error(`[GoldAnalysis] Narasi teknikal gagal: ${err.message}`);
    result.narrativeError = err.message;
  }

  return setCached(cacheKey, result);
}

// ============================================================
// SINYAL — GERBANG KONFLUENSI + SATU RENCANA
// ============================================================

/**
 * Menilai apakah ada sinyal yang layak dirilis, dan bila ya, menyusunnya.
 *
 * Alurnya sengaja berurutan dan berhenti di kesempatan pertama:
 *
 *   1. Hitung indikator ketiga timeframe (tanpa AI — ini matematika).
 *   2. Lewatkan gerbang: M15, H1, H4 harus konfirm ke arah yang sama.
 *   3. Bandingkan dengan setup terakhir — setup yang sama tidak dirilis ulang.
 *   4. Baru setelah semua itu lolos, panggil model untuk menulis kesimpulan.
 *
 * Urutan itu berarti pada jam-jam tanpa konfirmasi (mayoritas jam) TIDAK ADA
 * panggilan AI sama sekali. Gerbangnya menghemat biaya, bukan menambah.
 *
 * @param {Object} [options]
 * @param {string} [options.symbol]
 * @param {Object|null} [options.lastSignal] - Sinyal terakhir dari penyimpanan
 * @param {boolean} [options.withNarrative=true] - false = hanya rencana mesin
 * @param {boolean} [options.forceRefresh=true]
 * @returns {Promise<Object>}
 */
/**
 * Menghasilkan narasi kesimpulan 5 kalimat TheFounderAI (resep tertutup) untuk satu setup sinyal.
 * Dipisahkan agar penjadwal multi-pair bisa memilih pemenang klaster lebih dulu,
 * lalu HANYA memanggil AI untuk setup yang benar-benar disiarkan ke channel.
 */
export async function generateSignalNarrative({
  symbol,
  direction,
  analyses,
  plan,
  livePrice = null,
  dataSource = 'MT5_LIVE'
}) {
  try {
    const text = await callReasoningModel(
      prompts.buildSignalConclusionPrompt({
        symbol,
        direction,
        analyses,
        plan,
        livePrice,
        dataSource
      }),
      prompts.SIGNAL_SYSTEM_INSTRUCTION
    );

    const leak = findRecipeLeak(text);
    if (leak.length) {
      logger.warn(
        `[GoldSignal] Narasi ${symbol} dibuang: model menyebut dasar perhitungan (${leak.join(', ')}).`
      );
      return { narrative: null, narrativeDropped: leak, narrativeError: null };
    }
    return { narrative: text, narrativeDropped: null, narrativeError: null };
  } catch (err) {
    logger.error(`[GoldSignal] Kesimpulan AI ${symbol} gagal: ${err.message}`);
    return { narrative: null, narrativeDropped: null, narrativeError: err.message };
  }
}

export async function runSignalAnalysis(options = {}) {
  const {
    symbol = getGoldSymbol(),
    maType = process.env.GOLD_MA_TYPE || 'EMA',
    lastSignal = null,
    withNarrative = true,
    forceRefresh = true,
    hourWib = null,
    weekday = null,
    prefetchedCandles = null,
    prefetchedShield = undefined
  } = options;

  const spec = getSymbolSpec(symbol);
  const signalTf = options.timeframe || spec.signalTimeframe || 'M15';

  const technical = await runTechnicalAnalysis({
    symbol: spec.brokerSymbol,
    timeframes: [signalTf],
    maType,
    withNarrative: false,
    forceRefresh,
    closedBarsOnly: true,
    prefetchedCandles: prefetchedCandles ? { timeframe: signalTf, ...prefetchedCandles } : null
  });

  // Pure Stateless Threshold (Phase 2 Live-vs-Backtest Parity):
  // Removed mid-evaluation Firestore `getAdaptiveThresholdForHour` lookup so
  // live execution and historical WFA produce identical signals on identical snapshots.
  const baseMinScore = goldSignalService.getSignalConfig().minScore;
  const pairBasePenalty = Number(spec.baseScorePenalty || 0);
  const effectiveHour = hourWib != null && Number.isFinite(Number(hourWib))
    ? Number(hourWib)
    : (new Date().getUTCHours() + 7) % 24;
  const isAsiaSession = effectiveHour >= 5 && effectiveHour < 14;
  const asiaBaselinePenalty = isAsiaSession ? (spec.asiaScorePenalty || 0) : 0;
  const effectiveMinScore = baseMinScore + pairBasePenalty + asiaBaselinePenalty;
  const sessionLabel = isAsiaSession
    ? 'ASIA'
    : (effectiveHour >= 14 && effectiveHour < 19 ? 'LONDON' : 'NEWYORK');

  const adaptiveThreshold = {
    session: sessionLabel,
    symbol: spec.symbol,
    baseMinScore: baseMinScore + pairBasePenalty,
    bonusScore: 0,
    asiaBaselinePenalty,
    effectiveMinScore,
    adapted: false,
    reason: 'STATELESS_PARITY_MODE'
  };

  const evaluation = goldSignalService.evaluateConfluence(technical.analyses, {
    minScore: effectiveMinScore,
    symbol: spec.symbol,
    hourWib: effectiveHour,
    weekday
  });

  const result = {
    pillar: 'SIGNAL',
    symbol: spec.symbol,
    brokerSymbol: spec.brokerSymbol,
    cluster: spec.cluster,
    generatedAt: new Date().toISOString(),
    dataSource: technical.dataSource,
    closedBarsOnly: technical.closedBarsOnly,
    livePrice: technical.livePrice,
    adaptiveThreshold: {
      ...adaptiveThreshold,
      asiaBaselinePenalty,
      effectiveMinScore
    },
    evaluation,
    analyses: technical.analyses,
    newsGuard: null,
    roomToRun: null,
    decision: null,
    plan: null,
    narrative: null
  };

  if (technical.dataSource !== 'MT5_LIVE') {
    result.decision = {
      release: false,
      reason: 'DATA_BUKAN_LIVE',
      detail: `Sumber harga ${technical.dataSource}, bukan MT5_LIVE.`
    };
    return result;
  }

  let resolutionCandles = [];
  if (lastSignal && evaluation.aligned) {
    if (Array.isArray(options.resolutionCandles) && options.resolutionCandles.length) {
      resolutionCandles = options.resolutionCandles;
    } else if (prefetchedCandles && Array.isArray(prefetchedCandles.candles)) {
      resolutionCandles = prefetchedCandles.candles;
    } else {
      try {
        const data = await getCandles(spec.brokerSymbol, signalTf, BAR_COUNT, false);
        resolutionCandles = data.candles || [];
      } catch (err) {
        logger.warn(`[GoldSignal] Candle ${signalTf} ${spec.symbol} untuk evaluasi setup lama gagal: ${err.message}`);
      }
    }
  }

  result.decision = goldSignalService.decideRelease(evaluation, lastSignal, resolutionCandles);
  if (!result.decision.release) return result;

  try {
    const shield = prefetchedShield !== undefined
      ? prefetchedShield
      : await economicNewsService.getVolatilityShieldStatus();
    const newsGuard = goldSignalService.evaluateNewsGuard(shield, spec.symbol);
    result.newsGuard = newsGuard.guard;

    if (newsGuard.reason === 'KALENDER_TIDAK_DIKETAHUI') {
      logger.warn(`[GoldSignal] ${newsGuard.detail}`);
    }

    if (newsGuard.block) {
      result.decision = { release: false, reason: newsGuard.reason, detail: newsGuard.detail };
      return result;
    }
  } catch (err) {
    logger.warn(`[GoldSignal] Status kalender gagal dibaca: ${err.message} — sinyal tetap dinilai tanpa penyaring berita.`);
    result.newsGuard = { shieldMode: 'UNKNOWN', calendarAvailable: false, error: err.message };
  }

  const plan = goldSignalService.buildSignalPlan({
    analyses: technical.analyses,
    direction: evaluation.direction,
    livePrice: technical.livePrice,
    symbol: spec.symbol
  });

  if (!plan) {
    result.decision = {
      release: false,
      reason: 'RENCANA_TIDAK_TERSUSUN',
      detail: 'Struktur H1 dan ATR tidak cukup untuk menempatkan stop loss.'
    };
    return result;
  }

  const roomGuard = goldSignalService.evaluateRoomToRun({
    plan,
    analyses: technical.analyses
  });
  result.roomToRun = roomGuard;
  if (roomGuard.blocked) {
    result.decision = {
      release: false,
      reason: roomGuard.reason,
      detail: roomGuard.detail
    };
    return result;
  }

  result.plan = plan;
  if (!withNarrative) return result;

  const nar = await generateSignalNarrative({
    symbol: spec.symbol,
    direction: evaluation.direction,
    analyses: technical.analyses,
    plan,
    livePrice: technical.livePrice,
    dataSource: technical.dataSource
  });
  if (nar.narrativeDropped) result.narrativeDropped = nar.narrativeDropped;
  if (nar.narrativeError) result.narrativeError = nar.narrativeError;
  result.narrative = nar.narrative;

  return result;
}

/**
 * Candle M15 terbaru dari cache.
 *
 * Dipakai jurnal sinyal untuk memperbarui MFE/MAE setup yang masih
 * berjalan. Sengaja memanggil dengan `forceRefresh: false`: analisa
 * teknikal baru saja menarik timeframe yang sama beberapa detik lalu,
 * jadi ini hampir selalu kena cache dan tidak menambah beban terminal MT5
 * yang hanya punya satu koneksi.
 *
 * @param {string} [symbol]
 * @returns {Promise<Array<Object>>} Kosong bila gagal — jurnal tidak boleh
 *   menjatuhkan penjadwal hanya karena candle tidak terbaca.
 */
export async function getM15Candles(symbol = getGoldSymbol()) {
  try {
    const data = await getCandles(symbol, 'M15', BAR_COUNT, false);
    return data?.candles || [];
  } catch (err) {
    logger.warn(`[GoldAnalysis] Candle M15 untuk jurnal gagal: ${err.message}`);
    return [];
  }
}

// ============================================================
// PILAR 2 — KORELASI DXY
// ============================================================

/**
 * Koefisien korelasi Pearson dari dua deret angka.
 *
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number|null}
 */
export function pearson(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return null;

  const xs = a.slice(-n);
  const ys = b.slice(-n);
  const meanX = xs.reduce((s, v) => s + v, 0) / n;
  const meanY = ys.reduce((s, v) => s + v, 0) / n;

  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }

  const denom = Math.sqrt(dx2 * dy2);
  return denom === 0 ? null : num / denom;
}

/** Label kualitatif untuk koefisien korelasi. */
export function classifyCorrelation(r) {
  if (r == null) return 'TIDAK TERSEDIA';
  if (r <= -0.7) return 'NEGATIF KUAT';
  if (r <= -0.4) return 'NEGATIF MODERAT';
  if (r <= -0.2) return 'NEGATIF LEMAH';
  if (r < 0.2) return 'TIDAK ADA KORELASI (REGIME SHIFT)';
  return 'POSITIF (ANOMALI)';
}

/**
 * Bobot resmi ICE US Dollar Index. Tanda negatif untuk pair ber-quote USD
 * (EURUSD, GBPUSD) karena USD berada di sisi penyebut.
 */
const DXY_COMPONENTS = [
  { base: 'EURUSD', exponent: -0.576 },
  { base: 'USDJPY', exponent: 0.136 },
  { base: 'GBPUSD', exponent: -0.119 },
  { base: 'USDCAD', exponent: 0.091 },
  { base: 'USDSEK', exponent: 0.042 },
  { base: 'USDCHF', exponent: 0.036 }
];

/** Konstanta normalisasi ICE DXY. */
const DXY_CONSTANT = 50.14348112;

/** Cache nama simbol yang sudah terbukti ada di broker (atau terbukti tidak ada). */
const resolvedSymbolCache = new Map();

/**
 * Sufiks penamaan broker, disimpulkan dari simbol emas.
 * Contoh: 'XAUUSD.GK' → '.GK', sehingga EURUSD dicoba sebagai 'EURUSD.GK'.
 *
 * @returns {string}
 */
function brokerSymbolSuffix() {
  const gold = getGoldSymbol();
  const dot = gold.indexOf('.');
  return dot === -1 ? '' : gold.slice(dot);
}

/**
 * Menarik candle D1 untuk simbol pertama yang benar-benar ada di broker.
 * Bridge memalsukan data bila simbol tidak ada, jadi hanya `MT5_LIVE` diterima.
 *
 * @param {string[]} candidates
 * @returns {Promise<Object|null>}
 */
async function fetchFirstAvailableDaily(candidates) {
  for (const sym of candidates) {
    if (resolvedSymbolCache.get(sym) === false) continue;
    try {
      const data = await getCandles(sym, 'D1', 150);
      if (data.source === 'MT5_LIVE' && data.candles.length >= 30) {
        resolvedSymbolCache.set(sym, true);
        return { symbol: sym, ...data };
      }
      resolvedSymbolCache.set(sym, false);
    } catch (e) {
      resolvedSymbolCache.set(sym, false);
    }
  }
  return null;
}

/**
 * Mencari simbol Dollar Index jadi yang tersedia di broker (bila ada).
 *
 * @returns {Promise<Object|null>}
 */
async function fetchDxyDaily() {
  const suffix = brokerSymbolSuffix();
  const candidates = [];
  for (const sym of DXY_SYMBOL_CANDIDATES) {
    if (suffix) candidates.push(`${sym}${suffix}`);
    candidates.push(sym);
  }
  return fetchFirstAvailableDaily(candidates);
}

/**
 * Menyusun deret DXY sintetis dari pair forex milik broker sendiri.
 *
 * Keunggulan dibanding sumber luar: jam sesi, hari libur, dan stempel waktunya
 * identik dengan XAUUSD sehingga korelasinya tidak terdistorsi ketidaksejajaran.
 *
 * Bila ada komponen yang tidak tersedia, bobot sisanya dinormalisasi ulang.
 * Level absolutnya jadi tidak sebanding dengan DXY resmi, tetapi korelasi
 * dihitung dari RETURN harian — dan return tidak terpengaruh konstanta pengali
 * maupun penskalaan, sehingga koefisiennya tetap sahih.
 *
 * @returns {Promise<Object|null>}
 */
async function buildSyntheticDxyDaily() {
  const suffix = brokerSymbolSuffix();

  const resolved = [];
  const missing = [];

  for (const comp of DXY_COMPONENTS) {
    const candidates = suffix ? [`${comp.base}${suffix}`, comp.base] : [comp.base];
    const data = await fetchFirstAvailableDaily(candidates);
    if (data) resolved.push({ ...comp, symbol: data.symbol, candles: data.candles });
    else missing.push(comp.base);
  }

  // Butuh minimal EUR + satu komponen lain agar indeksnya bermakna
  const hasEur = resolved.some((r) => r.base === 'EURUSD');
  if (resolved.length < 2 || !hasEur) return null;

  // Normalisasi ulang bobot bila ada komponen yang hilang
  const totalWeight = resolved.reduce((sum, r) => sum + Math.abs(r.exponent), 0);
  const scale = totalWeight > 0 ? 1 / totalWeight : 1;

  // Sejajarkan berdasarkan tanggal; hanya tanggal yang dimiliki SEMUA komponen
  const dayKey = (iso) => iso.slice(0, 10);
  const maps = resolved.map((r) => new Map(r.candles.map((c) => [dayKey(c.time), c.close])));

  const series = [];
  for (const [date, firstClose] of maps[0]) {
    const closes = [firstClose];
    let complete = true;
    for (let i = 1; i < maps.length; i++) {
      const v = maps[i].get(date);
      if (v == null || v <= 0) { complete = false; break; }
      closes.push(v);
    }
    if (!complete || firstClose <= 0) continue;

    let value = DXY_CONSTANT;
    for (let i = 0; i < resolved.length; i++) {
      value *= Math.pow(closes[i], resolved[i].exponent * scale);
    }
    series.push({ date, close: value });
  }

  if (series.length < 30) return null;
  series.sort((a, b) => (a.date < b.date ? -1 : 1));

  const isApproximate = missing.length > 0;
  return {
    symbol: isApproximate ? 'DXY (sintetis parsial)' : 'DXY (sintetis dari pair broker)',
    source: 'MT5_LIVE',
    synthetic: true,
    isApproximate,
    components: resolved.map((r) => ({ symbol: r.symbol, exponent: r.exponent })),
    missingComponents: missing,
    candles: series.map((s) => ({ time: `${s.date}T00:00:00.000Z`, close: s.close }))
  };
}

/**
 * Menghitung korelasi return harian DXY vs XAUUSD pada beberapa jendela waktu.
 *
 * @returns {Promise<Object|null>}
 */
export async function computeDxyGoldCorrelation() {
  // Utamakan simbol DXY jadi bila broker menyediakannya; kalau tidak,
  // susun sendiri dari pair forex broker agar sumbernya tetap satu feed.
  let dxy = await fetchDxyDaily();
  if (!dxy) {
    dxy = await buildSyntheticDxyDaily();
    if (dxy) {
      logger.info(
        `[GoldAnalysis] DXY disusun dari ${dxy.components.length} pair broker` +
        (dxy.isApproximate ? ` (tanpa ${dxy.missingComponents.join(', ')})` : '')
      );
    }
  }

  if (!dxy) {
    logger.warn('[GoldAnalysis] DXY tidak tersedia maupun tidak bisa disusun dari pair broker — korelasi dilewati.');
    return null;
  }

  let gold;
  try {
    gold = await getCandles(getGoldSymbol(), 'D1', 150);
  } catch (err) {
    logger.warn(`[GoldAnalysis] Gagal menarik XAUUSD D1: ${err.message}`);
    return null;
  }
  if (gold.source !== 'MT5_LIVE') return null;

  // Samakan tanggal supaya deret benar-benar sejajar
  const dayKey = (iso) => iso.slice(0, 10);
  const dxyMap = new Map(dxy.candles.map((c) => [dayKey(c.time), c.close]));
  const aligned = [];
  for (const c of gold.candles) {
    const d = dxyMap.get(dayKey(c.time));
    if (d != null) aligned.push({ gold: c.close, dxy: d });
  }
  if (aligned.length < 25) return null;

  // Korelasi dihitung dari RETURN harian, bukan level harga
  const goldReturns = [];
  const dxyReturns = [];
  for (let i = 1; i < aligned.length; i++) {
    goldReturns.push((aligned[i].gold - aligned[i - 1].gold) / aligned[i - 1].gold);
    dxyReturns.push((aligned[i].dxy - aligned[i - 1].dxy) / aligned[i - 1].dxy);
  }

  const windows = { '20D': 20, '50D': 50, '100D': 100 };
  const coefficients = {};
  for (const [label, size] of Object.entries(windows)) {
    if (goldReturns.length < size) {
      coefficients[label] = { value: null, classification: 'DATA TIDAK CUKUP' };
      continue;
    }
    const r = pearson(goldReturns.slice(-size), dxyReturns.slice(-size));
    coefficients[label] = {
      value: r == null ? null : Math.round(r * 1000) / 1000,
      classification: classifyCorrelation(r)
    };
  }

  // Sensitivitas: berapa % emas bergerak per 1% gerakan DXY (slope regresi)
  const window = Math.min(50, goldReturns.length);
  const gr = goldReturns.slice(-window);
  const dr = dxyReturns.slice(-window);
  const meanD = dr.reduce((s, v) => s + v, 0) / window;
  const meanG = gr.reduce((s, v) => s + v, 0) / window;
  let cov = 0;
  let varD = 0;
  for (let i = 0; i < window; i++) {
    cov += (dr[i] - meanD) * (gr[i] - meanG);
    varD += (dr[i] - meanD) ** 2;
  }
  const beta = varD === 0 ? null : cov / varD;

  return {
    dxySymbol: dxy.symbol,
    observations: aligned.length,
    lastDxyClose: Math.round(aligned[aligned.length - 1].dxy * 1000) / 1000,
    lastGoldClose: Math.round(aligned[aligned.length - 1].gold * 100) / 100,
    coefficients,
    beta50D: beta == null ? null : Math.round(beta * 100) / 100,
    betaKeterangan: beta == null
      ? 'TIDAK TERSEDIA'
      : `DXY bergerak +1% → emas secara historis bergerak ${(beta).toFixed(2)}%`,
    dxySumber: dxy.synthetic
      ? `Disusun dari ${dxy.components.length} pair broker (${dxy.components.map((c) => c.symbol).join(', ')})`
      : 'Simbol Dollar Index langsung dari broker',
    dxyKomponenHilang: dxy.missingComponents?.length ? dxy.missingComponents : null,
    catatan: [
      'Dihitung dari return harian (bukan level harga) atas candle D1 broker.',
      dxy.synthetic
        ? 'DXY disusun dari pair broker sendiri sehingga jam sesi dan hari liburnya sejajar persis dengan emas.'
        : null,
      dxy.isApproximate
        ? `Komponen ${dxy.missingComponents.join(', ')} tidak tersedia di broker; bobot sisanya dinormalisasi ulang. Level absolut indeks TIDAK sebanding dengan DXY resmi, tetapi koefisien korelasi tetap sahih karena dihitung dari return.`
        : null
    ].filter(Boolean).join(' ')
  };
}

/**
 * Analisa korelasi DXY ↔ ekonomi AS ↔ emas.
 *
 * @param {Object} [options]
 * @param {boolean} [options.forceRefresh]
 * @returns {Promise<Object>}
 */
export async function runDxyAnalysis(options = {}) {
  const { forceRefresh = false } = options;
  const cacheKey = 'dxy';
  if (!forceRefresh) {
    const cached = getCached(cacheKey);
    if (cached) return cached;
  }

  const correlation = await computeDxyGoldCorrelation();

  let goldPrice = null;
  try {
    const tick = await getLiveQuote();
    if (tick?.bid) goldPrice = Number(tick.bid).toFixed(2);
  } catch (e) { /* opsional */ }

  // Konteks teknikal M15 (dengan HTF Anchor internal) membantu model menilai korelasi tanpa perlu tarik candle baru
  let goldTechnical = null;
  try {
    const tech = await runTechnicalAnalysis({ timeframes: ['M15'], withNarrative: false });
    goldTechnical = tech.analyses[0];
  } catch (e) { /* opsional */ }

  const promptText = prompts.buildDxyPrompt({ goldPrice, correlation, goldTechnical });

  const result = {
    pillar: 'DXY',
    generatedAt: new Date().toISOString(),
    correlation,
    goldPrice,
    narrative: null,
    promptUsed: promptText
  };

  try {
    result.narrative = await callGroundedModel(promptText, prompts.DXY_SYSTEM_INSTRUCTION);
  } catch (err) {
    logger.error(`[GoldAnalysis] Narasi DXY gagal: ${err.message}`);
    result.narrativeError = err.message;
  }

  return setCached(cacheKey, result);
}

// ============================================================
// KONFLUENSI DUA PILAR
// ============================================================

/**
 * Menjalankan kedua pilar lalu menggabungkannya menjadi satu keputusan.
 *
 * @param {Object} [options]
 * @param {boolean} [options.forceRefresh]
 * @returns {Promise<Object>}
 */
export async function runFullConfluence(options = {}) {
  const { forceRefresh = false } = options;

  const [technical, dxy] = await Promise.all([
    runTechnicalAnalysis({ forceRefresh }).catch((e) => ({ pillar: 'TECHNICAL', narrativeError: e.message })),
    runDxyAnalysis({ forceRefresh }).catch((e) => ({ pillar: 'DXY', narrativeError: e.message }))
  ]);

  const promptText = prompts.buildConfluencePrompt({
    technicalReport: technical.narrative,
    dxyReport: dxy.narrative
  });

  const result = {
    pillar: 'CONFLUENCE',
    generatedAt: new Date().toISOString(),
    pillars: { technical, dxy },
    verdict: null
  };

  try {
    result.verdict = await callReasoningModel(promptText, prompts.CONFLUENCE_SYSTEM_INSTRUCTION, { temperature: 0.2 });
  } catch (err) {
    logger.error(`[GoldAnalysis] Konfluensi gagal: ${err.message}`);
    result.verdictError = err.message;
  }

  return result;
}

// ============================================================
// FORMATTER TELEGRAM
// ============================================================

/** Escape karakter yang bisa merusak parse_mode HTML Telegram. */
function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Kartu ringkas hasil teknikal — angka murni dari mesin, aman di-render HTML.
 *
 * @param {Object} technical - Hasil runTechnicalAnalysis()
 * @returns {string}
 */
export function formatTechnicalCard(technical) {
  const spec = getSymbolSpec(technical?.symbol || 'XAUUSD');
  const pMoney = (v) => formatPrice(v, spec.symbol, { withCurrency: true });
  const rows = technical.analyses.map((a) => {
    if (a.error) {
      return `<b>${a.timeframe}</b> — ⚠️ ${escapeHtml(a.error)}`;
    }
    const emoji = a.signal.includes('BUY') ? '🟢' : a.signal.includes('SELL') ? '🔴' : '⚪';
    const htfLabel = a.timeframe === 'H1' ? 'H1/H4 Anchor' : 'H1 Sintetis';
    const htfLine = a.htfAnchor
      ? `\n   • HTF Anchor (${htfLabel}): <b>${a.htfAnchor.bias}</b>${a.htfAnchor.h4Bias && a.htfAnchor.h4Bias !== 'NEUTRAL' ? ` / H4 <b>${a.htfAnchor.h4Bias}</b>` : ''} (ATR: ${a.htfAnchor.htfAtr != null ? pMoney(a.htfAnchor.htfAtr) : 'N/A'} | ADX: ${a.htfAnchor.htfAdx ?? 'N/A'})`
      : '';
    const structLine = a.marketStructure?.event
      ? `\n   • Struktur SMC: <b>${a.marketStructure.event}</b> (${a.marketStructure.detail})`
      : '';
    const volLine = a.volumeAnalysis?.rvol
      ? `\n   • Tick Volume: RVOL <code>${a.volumeAnalysis.rvol}x</code> (${a.volumeAnalysis.regime}) • Sesi: ${a.sessionContext?.session || 'N/A'}`
      : '';
    return `${emoji} <b>${a.timeframe}</b> — <b>${a.signal}</b> (skor ${a.totalScore >= 0 ? '+' : ''}${a.totalScore})
   • MA: ${a.movingAverages.stack} | harga ${a.movingAverages.priceVsMa200} MA200
   • RSI(8): <code>${a.rsi.value ?? 'N/A'}</code> ${a.rsi.zone} • ADX: <code>${a.adx.value ?? 'N/A'}</code> ${a.adx.regime}
   • Fib: retrace ${a.fibonacci?.retracedPct ?? 'N/A'}%${a.fibonacci?.inGoldenPocket ? ' 🎯 golden pocket' : ''}
   • Pola: ${a.candlestickPatterns[0]?.name || 'tidak ada pola signifikan'}${htfLine}${structLine}${volLine}${a.plan ? `
   • Plan: ${a.plan.direction} @ <code>${formatPrice(a.plan.entry, spec.symbol)}</code> | SL <code>${formatPrice(a.plan.stopLoss, spec.symbol)}</code> | TP1 <code>${formatPrice(a.plan.takeProfits[0].price, spec.symbol)}</code>` : ''}`;
  }).join('\n\n');

  const sourceWarning = technical.dataSource === 'MT5_LIVE'
    ? `🟢 Harga broker live (${getActiveMt5Account().server})`
    : `🚨 <b>DATA TIDAK LIVE (${technical.dataSource})</b> — terminal MT5 offline, angka bersifat simulasi. Jangan dipakai untuk eksekusi.`;

  const tfTitle = (technical.analyses || []).map((a) => a.timeframe).join('/') || spec.signalTimeframe || 'M15';
  return `
📊 <b>ANALISA TEKNIKAL • ${spec.badgeEmoji} ${spec.symbol}</b>
<i>${tfTitle} Institutional Sniper (+ Internal HTF Anchor & SMC) • MA ${technical.maType}</i>
━━━━━━━━━━━━━━━━━━━━
${sourceWarning}
${technical.livePrice ? `💰 <b>Harga live:</b> ${pMoney(technical.livePrice)}` : ''}
━━━━━━━━━━━━━━━━━━━━

${rows}

━━━━━━━━━━━━━━━━━━━━
<i>Indikator: Candlestick • MA 50/100/200 • RSI 8 • ADX • Fib • OB • Liquidity Sweep/BOS • RVOL • HTF Anchor</i>
`.trim();
}

/**
 * Memecah teks panjang menjadi potongan aman untuk Telegram (limit 4096).
 *
 * @param {string} text
 * @param {number} [limit=3800]
 * @returns {string[]}
 */
export function chunkText(text, limit = 3800) {
  const chunks = [];
  let remaining = String(text || '').trim();

  while (remaining.length > limit) {
    // Potong di batas paragraf/baris terdekat agar tabel tidak terbelah di tengah
    let cut = remaining.lastIndexOf('\n\n', limit);
    if (cut < limit * 0.5) cut = remaining.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = limit;

    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

export default {
  runTechnicalAnalysis,
  runSignalAnalysis,
  generateSignalNarrative,
  dropFormingBar,
  getM15Candles,
  askWithNumbers,
  runDxyAnalysis,
  runFullConfluence,
  computeDxyGoldCorrelation,
  pearson,
  classifyCorrelation,
  formatTechnicalCard,
  chunkText
};
