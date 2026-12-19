/**
 * ============================================================
 * marketQuestionService.js — Tanya-Jawab Pasar Multi-Pair untuk Grup Admin
 * ============================================================
 * Mendukung penuh XAUUSD + 9 Pair Forex (GBPUSD, EURUSD, AUDUSD, NZDUSD,
 * USDJPY, USDCHF, EURJPY, GBPJPY, AUDJPY). Bila admin tidak menyebut
 * nama pair, default tetap mengarah ke XAUUSD.
 * ============================================================
 */

import goldAnalysisService from './goldAnalysisService.js';
import prompts from './goldAnalysisPrompts.js';
import { analyzeTimeframe } from '../utils/technicalIndicators.js';
import { getCandles, getLiveQuote } from './mt5BridgeService.js';
import {
  detectSymbolInText,
  getSymbolSpec,
  normalizeBaseSymbol,
  toBrokerSymbol
} from '../config/symbolSpecs.js';
import logger from '../utils/logger.js';

const BAR_COUNT = { M15: 400, H1: 400, H4: 400, D1: 400, W1: 300 };

/** Timeframe yang dikenali dari kata dalam pertanyaan. Urutan = prioritas. */
const KATA_TIMEFRAME = [
  { tf: 'W1', kata: /\b(w1|mingguan|minggu(an)?|weekly|pekanan|sepekan)\b/i },
  { tf: 'D1', kata: /\b(d1|harian|daily|per\s*hari)\b/i },
  { tf: 'H4', kata: /\b(h4|4\s*jam|empat\s*jam)\b/i },
  { tf: 'H1', kata: /\b(h1|1\s*jam|per\s*jam|satu\s*jam|hourly)\b/i },
  { tf: 'M15', kata: /\b(m15|15\s*menit|lima\s*belas\s*menit)\b/i }
];

/** Kata pasar + kode eksplisit 10 instrumen (tanpa singkatan 2 huruf seperti 'au' agar obrolan santai tidak dibajak). */
const KATA_PASAR = /\b(tren|trend|arah|bias|level|support|suport|resisten(si)?|resistance|analisa|analisis|harga|emas|gold|xauusd|nasdaq|nas100|us100|ustec|nq20r|nq100|indeks|gbpusd|eurusd|audusd|nzdusd|usdjpy|usdchf|eurjpy|gbpjpy|audjpy|entry|target|overbought|oversold|momentum|volatil\w*)\b/i;

const TIMEFRAME_DEFAULT = 'H4';

// ============================================================
// 1. PENGENALAN NIAT (MURNI)
// ============================================================

export function detectTimeframe(text) {
  const s = String(text || '');
  for (const { tf, kata } of KATA_TIMEFRAME) {
    if (kata.test(s)) return tf;
  }
  return null;
}

/**
 * Mendeteksi simbol yang ditanyakan admin (termasuk singkatan trader seperti 'gj', 'eu', 'gu', 'uj').
 *
 * @param {string} text
 * @returns {string|null} Kode kanonik ('GBPJPY', 'EURUSD', 'XAUUSD', ...) atau null bila tidak disebut
 */
export function detectSymbol(text) {
  return detectSymbolInText(text);
}

export function isMarketQuestion(text) {
  const s = String(text || '').trim();
  if (!s || s.startsWith('/')) return false;
  if (s.length < 4) return false;
  return KATA_PASAR.test(s) || detectTimeframe(s) !== null;
}

export function isAdminGroup(chatId) {
  if (chatId === null || chatId === undefined) return false;
  return String(process.env.FOUNDER_ADMIN_CHAT_ID || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(String(chatId));
}

export function labelTimeframe(tf) {
  return {
    M15: '15 menit', H1: '1 jam', H4: '4 jam', D1: 'harian', W1: 'mingguan'
  }[tf] || tf;
}

// ============================================================
// 2. PENYUSUN JAWABAN (I/O)
// ============================================================

export function formatMarketCard({ symbol = 'XAUUSD', timeframe, analysis, livePrice, dataSource }) {
  const spec = getSymbolSpec(symbol);
  const a = analysis || {};
  const ma = a.movingAverages || {};
  const lv = a.levels || {};
  const n = (v, d = spec.digits) => (v === null || v === undefined ? '—' : Number(v).toFixed(d));

  const peringatan = dataSource === 'MT5_LIVE'
    ? ''
    : `\n🚨 <b>SUMBER BUKAN FEED LIVE</b> (<code>${dataSource}</code>) — angka di bawah tidak boleh dipakai eksekusi.\n`;

  const resistances = [...(lv.resistances || [])].sort((x, y) => x - y).map((p) => n(p)).join(' · ') || '—';
  const supports = [...(lv.supports || [])].sort((x, y) => y - x).map((p) => n(p)).join(' · ') || '—';
  const titlePrefix = spec.isForex ? `${spec.badgeEmoji} ` : '';

  return `
📐 <b>${titlePrefix}${spec.symbol} • ${timeframe} (${labelTimeframe(timeframe)})</b>
<i>${a.candleCount || 0} bar · bar terakhir ${a.lastCandleTime || '—'}</i>${peringatan}
━━━━━━━━━━━━━━━━━━━━
💰 Penutupan <code>${n(a.lastPrice)}</code>${livePrice ? ` · tick live <code>${n(livePrice)}</code>` : ''}

📊 <b>Tren</b>
Susunan MA: <code>${ma.stack || 'N/A'}</code>
MA50 <code>${n(ma.ma50)}</code> (${ma.slope50 || 'N/A'}) · MA200 <code>${n(ma.ma200)}</code> (${ma.slope200 || 'N/A'})
Harga ${ma.priceVsMa200 || 'N/A'} MA200
ADX <code>${n(a.adx?.value, 1)}</code> — ${a.adx?.regime || 'N/A'}
RSI <code>${n(a.rsi?.value, 1)}</code> — ${a.rsi?.zone || 'N/A'}, ${a.rsi?.momentum || 'N/A'}

🎯 <b>Level</b>
Resistance: <code>${resistances}</code>
Support: <code>${supports}</code>
ATR ${timeframe}: <code>${n(a.atr)}</code> <i>(kisaran gerak rata-rata per bar)</i>

⚙️ Skor mesin: <b>${a.totalScore >= 0 ? '+' : ''}${a.totalScore ?? '—'}</b> → <b>${a.signal || 'N/A'}</b>
━━━━━━━━━━━━━━━━━━━━
<i>Internal admin — memuat dasar perhitungan. Jangan diteruskan ke channel investor.</i>
`.trim();
}

export async function answerMarketQuestion(question, options = {}) {
  const timeframe = options.timeframe || detectTimeframe(question) || TIMEFRAME_DEFAULT;
  const baseSymbol = normalizeBaseSymbol(options.symbol || detectSymbol(question) || 'XAUUSD');
  const brokerSymbol = toBrokerSymbol(baseSymbol);
  const { withNarrative = true } = options;

  let data;
  try {
    data = await getCandles(brokerSymbol, timeframe, BAR_COUNT[timeframe] || 400, false);
  } catch (err) {
    return {
      ok: false,
      symbol: baseSymbol,
      timeframe,
      error: `Candle ${baseSymbol} ${timeframe} tidak terbaca dari jembatan MT5: ${err.message}`
    };
  }

  const candles = data?.candles || [];
  if (candles.length < 30) {
    return {
      ok: false,
      symbol: baseSymbol,
      timeframe,
      error: `Broker hanya memulangkan ${candles.length} bar ${timeframe} untuk ${baseSymbol}; minimal 30 untuk dianalisa.`
    };
  }

  const analysis = analyzeTimeframe(candles, {
    timeframe,
    maType: process.env.GOLD_MA_TYPE || 'EMA',
    symbol: baseSymbol
  });

  if (analysis.error) {
    return { ok: false, symbol: baseSymbol, timeframe, error: analysis.error };
  }

  let livePrice = null;
  if (data.source === 'MT5_LIVE' && candles.length) {
    const spec = getSymbolSpec(baseSymbol);
    if (spec.isForex) {
      livePrice = Number(candles[candles.length - 1].close);
    } else {
      try {
        const tick = await getLiveQuote(brokerSymbol);
        if (tick?.bid) livePrice = Number(tick.bid);
      } catch { /* tick live opsional */ }
    }
  }

  const dataSource = data.source || 'UNKNOWN';
  const card = formatMarketCard({ symbol: baseSymbol, timeframe, analysis, livePrice, dataSource });

  if (!withNarrative) return { ok: true, symbol: baseSymbol, timeframe, card, narrative: null };

  let narrative = null;
  try {
    narrative = await goldAnalysisService.askWithNumbers(
      prompts.buildMarketQaPrompt({
        question,
        symbol: baseSymbol,
        timeframe,
        analysis,
        livePrice,
        dataSource
      }),
      prompts.MARKET_QA_SYSTEM_INSTRUCTION
    );
  } catch (err) {
    logger.warn(`[MarketQA] Narasi ${baseSymbol} ${timeframe} gagal: ${err.message}`);
  }

  return { ok: true, symbol: baseSymbol, timeframe, card, narrative };
}

export default {
  detectTimeframe,
  detectSymbol,
  isMarketQuestion,
  isAdminGroup,
  labelTimeframe,
  formatMarketCard,
  answerMarketQuestion
};
