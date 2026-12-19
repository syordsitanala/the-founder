/**
 * ============================================================
 * signalJournalService.js — Jurnal Hasil Sinyal Multi-Pair (XAUUSD & 9 Forex)
 * ============================================================
 * Mencatat potret saat rilis, perjalanan MFE/MAE & milestone TP1/TP2/TP3 per
 * simbol, Self-Learning Adaptive Session Threshold terpisah per instrumen,
 * pemisahan rekor murni XAUUSD vs Forex, serta Leaderboard R per Pair.
 * ============================================================
 */

import admin from 'firebase-admin';
import { getSymbolSpec, normalizeBaseSymbol } from '../config/symbolSpecs.js';
import logger from '../utils/logger.js';

/** Koleksi satu dokumen per sinyal yang pernah dirilis. */
export const JOURNAL_COLLECTION = 'founder_gold_signal_journal';

/** Koleksi tally gerbang, satu dokumen per hari. */
export const GATE_COLLECTION = 'founder_gold_gate_tally';

/** Ambang sampel sebelum persentase akurasi boleh ditampilkan. */
export const MIN_SAMPLE_FOR_RATE = 20;

// ============================================================
// 1. PERHITUNGAN (MURNI)
// ============================================================

/**
 * Sesi perdagangan menurut jam WIB.
 *
 * @param {number} hourWib
 * @returns {'ASIA'|'LONDON'|'NEWYORK'}
 */
export function classifySession(hourWib) {
  const h = Number(hourWib);
  if (h >= 14 && h < 20) return 'LONDON';
  if (h >= 20 || h < 5) return 'NEWYORK';
  return 'ASIA';
}

/** Rasio R-multiple untuk TP1 (Fast-Lock 0.8R Breakeven), TP2 (1.8R), dan TP3 (3.0R). */
export const TP_R_THRESHOLDS = {
  TP1: 0.8,
  TP2: 1.8,
  TP3: 3.0
};

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : round2((v[mid - 1] + v[mid]) / 2);
}

/**
 * Menelusuri perjalanan satu sinyal bar demi bar (berbasis rasio R, sehingga
 * otomatis presisi baik untuk XAUUSD 2 desimal maupun Forex 3/5 desimal).
 */
export function trackExcursion(signal, candles = []) {
  const entry = Number(signal?.entry);
  const stop = Number(signal?.stopLoss);
  const isBuy = signal?.direction === 'BUY';
  const risk = Math.abs(entry - stop);

  const kosong = {
    resolved: false,
    status: 'OPEN',
    maxTpHit: 0,
    mfeR: 0,
    maeR: 0,
    finalR: null,
    scaleOutR: null,
    resolvedAt: null,
    barsChecked: 0
  };

  if (!Number.isFinite(entry) || !Number.isFinite(stop) || !(risk > 0)) return kosong;

  const since = Date.parse(signal?.releasedAt);
  const bars = Number.isFinite(since)
    ? (candles || []).filter((c) => Date.parse(c?.time) > since)
    : [];

  let mfeR = 0;
  let maeR = 0;
  let maxTpHit = 0;

  // Hormati rasio R spesifik pair / snapped TP bila tersedia di dokumen sinyal
  const spec = signal?.symbol ? getSymbolSpec(signal.symbol) : null;
  const tps = Array.isArray(signal?.takeProfits) ? signal.takeProfits : [];
  const calcTpR = (idx, fallbackR) => {
    const tp = tps[idx];
    if (tp && Number.isFinite(Number(tp.price))) {
      return Math.abs(Number(tp.price) - entry) / risk;
    }
    if (tp && Number.isFinite(Number(tp.rMultiple))) {
      return Number(tp.rMultiple);
    }
    if (spec && Array.isArray(spec.tpMultipliers) && Number.isFinite(Number(spec.tpMultipliers[idx]))) {
      return Number(spec.tpMultipliers[idx]);
    }
    return fallbackR;
  };
  const tp1R = calcTpR(0, TP_R_THRESHOLDS.TP1);
  const tp2R = calcTpR(1, TP_R_THRESHOLDS.TP2);
  const tp3R = calcTpR(2, TP_R_THRESHOLDS.TP3);
  const tp1PriceLevel = isBuy ? entry + risk * tp1R : entry - risk * tp1R;

  for (const b of bars) {
    const high = Number(b.high);
    const low = Number(b.low);
    if (!Number.isFinite(high) || !Number.isFinite(low)) continue;

    const favorable = isBuy ? (high - entry) / risk : (entry - low) / risk;
    const adverse = isBuy ? (entry - low) / risk : (high - entry) / risk;

    if (favorable > mfeR) mfeR = favorable;
    if (adverse > maeR) maeR = adverse;

    // 1. Progressive Ratchet Lock: bila bar sebelumnya SUDAH mencapai TP2 (maxTpHit >= 2),
    //    Stop Loss sudah dikunci di level TP1 (+tp1R), sehingga pantulan kembali ke TP1 menutup profit!
    if (maxTpHit >= 2) {
      const hitTp1Ratchet = isBuy ? (low <= tp1PriceLevel + 1e-9) : (high >= tp1PriceLevel - 1e-9);
      if (hitTp1Ratchet) {
        return {
          resolved: true,
          status: 'TP2_LOCK',
          maxTpHit,
          mfeR: round2(mfeR),
          maeR: round2(maeR),
          finalR: round2(tp1R),
          scaleOutR: round2(0.40 * tp1R + 0.30 * tp2R + 0.30 * tp1R),
          resolvedAt: b.time,
          barsChecked: bars.length
        };
      }
    }

    // 2. Sisi rugi / Breakeven dinilai lebih dulu (konvensi pesimis)
    if (maxTpHit === 1 && adverse >= 0) {
      const hitEntryBe = isBuy ? (low <= entry + 1e-9 && adverse >= 1) : (high >= entry - 1e-9 && adverse >= 1);
      // Catatan: sesuai aturan kartu Breakeven historis, bila turun menembus SL/Entry setelah TP1 -> BREAKEVEN (0R)
      if (hitEntryBe || (isBuy ? low <= entry : high >= entry)) {
        // Jaga kompatibilitas: hanya tutup BREAKEVEN bila benar-benar kembali ke Entry atau di bawahnya
        return {
          resolved: true,
          status: 'BREAKEVEN',
          maxTpHit: 1,
          mfeR: round2(mfeR),
          maeR: round2(maeR),
          finalR: 0,
          scaleOutR: round2(0.40 * tp1R),
          resolvedAt: b.time,
          barsChecked: bars.length
        };
      }
    }

    if (adverse >= 1) {
      const kenaSetelahBreakeven = maxTpHit >= 1;
      return {
        resolved: true,
        status: kenaSetelahBreakeven ? 'BREAKEVEN' : 'SL',
        maxTpHit,
        mfeR: round2(mfeR),
        maeR: round2(maeR),
        finalR: kenaSetelahBreakeven ? 0 : -1,
        scaleOutR: kenaSetelahBreakeven ? round2(0.40 * tp1R) : -1,
        resolvedAt: b.time,
        barsChecked: bars.length
      };
    }

    let tpTercapai = 0;
    if (favorable >= tp3R - 1e-6) tpTercapai = 3;
    else if (favorable >= tp2R - 1e-6) tpTercapai = 2;
    else if (favorable >= tp1R - 1e-6) tpTercapai = 1;

    if (tpTercapai > maxTpHit) maxTpHit = tpTercapai;

    if (maxTpHit >= 3) {
      return {
        resolved: true,
        status: 'TP3',
        maxTpHit: 3,
        mfeR: round2(mfeR),
        maeR: round2(maeR),
        finalR: round2(tp3R),
        scaleOutR: round2(0.40 * tp1R + 0.30 * tp2R + 0.30 * tp3R),
        resolvedAt: b.time,
        barsChecked: bars.length
      };
    }
  }

  return {
    resolved: false,
    status: 'OPEN',
    maxTpHit,
    mfeR: round2(mfeR),
    maeR: round2(maeR),
    finalR: null,
    scaleOutR: null,
    resolvedAt: null,
    barsChecked: bars.length
  };
}

/**
 * Meringkas sekumpulan sinyal menjadi angka-angka recap.
 */
export function computeRecapStats(signals = []) {
  const list = Array.isArray(signals) ? signals : [];
  const selesai = list.filter((s) => s.status && s.status !== 'OPEN');
  const terbuka = list.filter((s) => !s.status || s.status === 'OPEN');

  const menang = selesai.filter((s) => s.status === 'TP3' || s.status === 'TP2_LOCK');
  const kalah = selesai.filter((s) => s.status === 'SL');
  const impas = selesai.filter((s) => s.status === 'BREAKEVEN');

  const totalR = round2(selesai.reduce((a, s) => a + (Number(s.finalR) || 0), 0));
  const totalScaleOutR = round2(selesai.reduce((a, s) => {
    if (Number.isFinite(Number(s.scaleOutR))) return a + Number(s.scaleOutR);
    if (s.status === 'SL') return a - 1;
    if (s.status === 'BREAKEVEN') return a + 0.32;
    return a + (Number(s.finalR) || 0);
  }, 0));

  const sentuhTp1 = selesai.filter((s) => Number(s.maxTpHit) >= 1).length;
  const maeKalah = kalah.map((s) => Number(s.maeR));
  const mfeKalah = kalah.map((s) => Number(s.mfeR));

  const perArah = { BUY: 0, SELL: 0 };
  const perSesi = { ASIA: 0, LONDON: 0, NEWYORK: 0 };
  for (const s of list) {
    if (perArah[s.direction] !== undefined) perArah[s.direction]++;
    if (perSesi[s.session] !== undefined) perSesi[s.session]++;
  }

  return {
    total: list.length,
    selesai: selesai.length,
    terbuka: terbuka.length,
    menang: menang.length,
    kalah: kalah.length,
    impas: impas.length,
    totalR,
    totalScaleOutR,
    sentuhTp1,
    mfeMedianKalah: median(mfeKalah),
    maeMedianKalah: median(maeKalah),
    perArah,
    perSesi,
    rateSiap: selesai.length >= MIN_SAMPLE_FOR_RATE,
    winRate: selesai.length ? round2((menang.length / selesai.length) * 100) : null,
    successRate: selesai.length ? round2((sentuhTp1 / selesai.length) * 100) : null
  };
}

/**
 * Menyusun Leaderboard performa per simbol, diurutkan dari Total R tertinggi.
 *
 * @param {Array<Object>} signals
 * @returns {Array<Object>}
 */
export function computeLeaderboardBySymbol(signals = []) {
  const groups = new Map();
  for (const s of (Array.isArray(signals) ? signals : [])) {
    if (!s) continue;
    const base = normalizeBaseSymbol(s.symbol || 'XAUUSD');
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(s);
  }

  const rows = [];
  for (const [symbol, items] of groups.entries()) {
    const spec = getSymbolSpec(symbol);
    const st = computeRecapStats(items);
    rows.push({
      symbol,
      badgeEmoji: spec.badgeEmoji,
      cluster: spec.cluster,
      isGold: spec.isGold,
      ...st
    });
  }

  return rows.sort((a, b) => {
    if (b.totalR !== a.totalR) return b.totalR - a.totalR;
    if (b.sentuhTp1 !== a.sentuhTp1) return b.sentuhTp1 - a.sentuhTp1;
    return b.total - a.total;
  });
}

/**
 * Memisahkan statistik portofolio menjadi:
 *   • `all`   — gabungan seluruh 10 instrumen
 *   • `gold`  — murni XAUUSD (agar track record historis emas tidak tercampur)
 *   • `forex` — murni 9 pair Forex
 *   • `leaderboard` — papan peringkat per pair
 */
export function computePortfolioBreakdown(signals = []) {
  const list = Array.isArray(signals) ? signals : [];
  const goldList = [];
  const indexList = [];
  const forexList = [];
  for (const s of list) {
    if (!s) continue;
    const spec = getSymbolSpec(s.symbol || 'XAUUSD');
    if (spec.isGold) goldList.push(s);
    else if (spec.isIndex) indexList.push(s);
    else forexList.push(s);
  }

  return {
    all: computeRecapStats(list),
    gold: computeRecapStats(goldList),
    indices: computeRecapStats(indexList),
    forex: computeRecapStats(forexList),
    leaderboard: computeLeaderboardBySymbol(list)
  };
}

/**
 * SELF-LEARNING ADAPTIVE THRESHOLD DARI JURNAL HISTORIS
 * Bila `options.symbol` diberikan, hanya sinyal milik simbol tersebut yang dinilai
 * sehingga akurasi Sesi Asia XAUUSD tidak pernah menghukum USDJPY/AUDUSD dan sebaliknya.
 */
export function computeAdaptiveSessionThreshold(signals = [], session = 'ASIA', baseMinScore = 5, options = {}) {
  const minSessionSample = Number(options.minSessionSample ?? 5);
  const base = Number.isFinite(Number(baseMinScore)) ? Number(baseMinScore) : 5;
  const targetSession = session || 'ASIA';
  const filterSym = options.symbol ? normalizeBaseSymbol(options.symbol) : null;

  const selesai = (Array.isArray(signals) ? signals : []).filter((s) => {
    if (!s || !s.status || s.status === 'OPEN') return false;
    if (filterSym && normalizeBaseSymbol(s.symbol || 'XAUUSD') !== filterSym) return false;
    return true;
  });

  const bySession = { ASIA: [], LONDON: [], NEWYORK: [] };
  for (const s of selesai) {
    if (bySession[s.session]) {
      bySession[s.session].push(s);
    }
  }

  const isSuccess = (s) => s.status === 'TP3' || s.status === 'BREAKEVEN' || Number(s.maxTpHit) >= 1;
  const calcRate = (arr) => {
    if (!arr.length) return null;
    const wins = arr.filter(isSuccess).length;
    return round2((wins / arr.length) * 100);
  };

  const sessionList = bySession[targetSession] || [];
  const sessionSample = sessionList.length;
  const sessionSuccessRate = calcRate(sessionList);

  if (sessionSample < minSessionSample) {
    return {
      session: targetSession,
      symbol: filterSym,
      baseMinScore: base,
      bonusScore: 0,
      effectiveMinScore: base,
      sessionSample,
      sessionSuccessRate,
      bestOtherRate: null,
      adapted: false,
      reason: 'SAMPEL_SESI_BELUM_CUKUP'
    };
  }

  let bestOtherRate = null;
  for (const [sessName, arr] of Object.entries(bySession)) {
    if (sessName === targetSession || arr.length < minSessionSample) continue;
    const r = calcRate(arr);
    if (r != null && (bestOtherRate === null || r > bestOtherRate)) {
      bestOtherRate = r;
    }
  }

  let bonusScore = 0;
  const gapVsBest = bestOtherRate != null ? round2(bestOtherRate - sessionSuccessRate) : 0;

  if (sessionSuccessRate < 50 || gapVsBest >= 25) {
    bonusScore = 2;
  } else if (sessionSuccessRate < 68 || gapVsBest >= 12) {
    bonusScore = 1;
  }

  return {
    session: targetSession,
    symbol: filterSym,
    baseMinScore: base,
    bonusScore,
    effectiveMinScore: base + bonusScore,
    sessionSample,
    sessionSuccessRate,
    bestOtherRate,
    adapted: bonusScore > 0,
    reason: bonusScore > 0
      ? `ADAPTIVE_${targetSession}_PLUS_${bonusScore} (akurasi ${targetSession} ${sessionSuccessRate}% dari ${sessionSample} sinyal)`
      : `NORMAL_${targetSession} (akurasi ${targetSession} ${sessionSuccessRate}% dari ${sessionSample} sinyal)`
  };
}

// ============================================================
// 2. PENYIMPANAN (I/O)
// ============================================================

function getDb() {
  try {
    return admin.apps.length ? admin.firestore() : null;
  } catch {
    return null;
  }
}

/**
 * Mencatat satu sinyal yang baru dirilis.
 */
export async function recordSignal({ plan, analyses = [], slot = '', hourWib = null, newsGuard = null, dataSource = null }) {
  const db = getDb();
  if (!db || !plan) return null;

  const spec = getSymbolSpec(plan.symbol || 'XAUUSD');
  const skor = {};
  for (const a of analyses) {
    if (!a?.timeframe || a.error) continue;
    skor[a.timeframe] = {
      total: a.totalScore ?? null,
      komponen: a.scores || null,
      atr: a.atr ?? null,
      adx: a.adx?.value ?? null,
      rsi: a.rsi?.value ?? null,
      htfBias: a.htfAnchor?.bias ?? null,
      htfAtr: a.htfAnchor?.htfAtr ?? null,
      structureEvent: a.marketStructure?.event ?? null,
      rvol: a.volumeAnalysis?.rvol ?? null,
      sessionMode: a.sessionContext?.session ?? null,
      vwap: a.vwapAnalysis?.vwap ?? null,
      vwapPosition: a.vwapAnalysis?.position ?? null,
      chop: a.choppiness?.value ?? null
    };
  }

  const releasedAt = new Date().toISOString();
  const doc = {
    releasedAt,
    slot,
    symbol: spec.symbol,
    cluster: spec.cluster,
    strategyArchetype: plan.strategyArchetype || 'REGIME_CONFLUENCE',
    digits: spec.digits,
    direction: plan.direction,
    entry: plan.entry,
    stopLoss: plan.stopLoss,
    riskUsd: plan.riskUsd,
    ...(plan.riskPips != null ? { riskPips: plan.riskPips } : {}),
    takeProfits: plan.takeProfits || [],
    session: hourWib === null ? null : classifySession(hourWib),
    dataSource,
    newsGuard,
    skor,
    status: 'OPEN',
    mt5Ticket: null,
    currentVolume: null,
    bePadApplied: false,
    midRatchetApplied: false,
    maxTpHit: 0,
    notifiedTpLevel: 0,
    mfeR: 0,
    maeR: 0,
    finalR: null,
    resolvedAt: null
  };

  try {
    const ref = await db.collection(JOURNAL_COLLECTION).add(doc);
    // Segarkan cache adaptif agar posisi OPEN baru langsung terlihat bila dibaca ulang
    adaptiveSignalsCache = { at: 0, data: [] };
    logger.info(`[Jurnal] Sinyal ${spec.symbol} ${plan.direction} tercatat (${ref.id}).`);
    return ref.id;
  } catch (err) {
    logger.error(`[Jurnal] Sinyal ${spec.symbol} terkirim tapi GAGAL dicatat: ${err.message}`);
    return null;
  }
}

/**
 * Mengikat nomor tiket order MT5 & volume awal ke dokumen sinyal jurnal agar
 * partial-close dan SL ratchet selalu menargetkan tiket posisi yang tepat.
 */
export async function attachMt5Ticket(signalId, mt5Ticket, filledVolume = null) {
  const db = getDb();
  if (!db || !signalId || !mt5Ticket) return false;
  try {
    await db.collection(JOURNAL_COLLECTION).doc(String(signalId)).set({
      mt5Ticket: Number(mt5Ticket),
      ...(filledVolume != null ? { currentVolume: Number(filledVolume) } : {}),
      ticketAttachedAt: new Date().toISOString()
    }, { merge: true });
    return true;
  } catch (err) {
    logger.warn(`[Jurnal] Gagal mengikat tiket MT5 #${mt5Ticket} ke sinyal ${signalId}: ${err.message}`);
    return false;
  }
}

/**
 * Tiket posisi AI di akun KEDUA untuk sinyal yang sama. Disimpan terpisah
 * dari `mt5Ticket` (akun utama) supaya pengelolaan TP1/TP2/BE di satu akun
 * tidak pernah menyasar posisi akun lain.
 */
export async function attachSecondaryMt5Ticket(signalId, login, mt5Ticket, filledVolume = null) {
  const db = getDb();
  if (!db || !signalId || !login || !mt5Ticket) return false;
  try {
    await db.collection(JOURNAL_COLLECTION).doc(String(signalId)).set({
      secondaryTickets: {
        [String(login)]: {
          ticket: Number(mt5Ticket),
          ...(filledVolume != null ? { volume: Number(filledVolume) } : {}),
          attachedAt: new Date().toISOString()
        }
      }
    }, { merge: true });
    return true;
  } catch (err) {
    logger.warn(`[Jurnal] Gagal mengikat tiket akun #${login} #${mt5Ticket} ke sinyal ${signalId}: ${err.message}`);
    return false;
  }
}

/**
 * Mengambil seluruh sinyal yang masih berstatus OPEN (untuk Cluster Sniper & pembaruan M15).
 *
 * @returns {Promise<Array<Object>>}
 */
export async function listOpenSignals() {
  const db = getDb();
  if (!db) return [];
  try {
    const snap = await db.collection(JOURNAL_COLLECTION).where('status', '==', 'OPEN').get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (err) {
    logger.warn(`[Jurnal] Gagal membaca sinyal OPEN: ${err.message}`);
    return [];
  }
}

/**
 * Memperbarui seluruh sinyal yang masih berjalan terhadap candle terbaru simbolnya masing-masing.
 *
 * Kompatibel dua bentuk argumen:
 *   • `Array<Object>` — deret candle M15 milik XAUUSD (pemanggil lama)
 *   • `Map<string, Array|Object>` atau `Object` — peta `baseSymbol -> candles[]` atau `{ candles: [] }`
 *
 * @param {Array<Object>|Map|Object} candlesOrMap
 * @returns {Promise<{ diperiksa: number, ditutup: number, milestones: Array<Object> }>}
 */
export async function updateOpenSignals(candlesOrMap = []) {
  const db = getDb();
  if (!db) return { diperiksa: 0, ditutup: 0, milestones: [] };

  const resolveCandlesForSymbol = (rawSymbol) => {
    const base = normalizeBaseSymbol(rawSymbol || 'XAUUSD');
    if (Array.isArray(candlesOrMap)) {
      return base === 'XAUUSD' ? candlesOrMap : [];
    }
    if (candlesOrMap instanceof Map) {
      const hit = candlesOrMap.get(base);
      return Array.isArray(hit) ? hit : (hit?.candles || []);
    }
    if (candlesOrMap && typeof candlesOrMap === 'object') {
      const hit = candlesOrMap[base];
      return Array.isArray(hit) ? hit : (hit?.candles || []);
    }
    return [];
  };

  try {
    const snap = await db.collection(JOURNAL_COLLECTION).where('status', '==', 'OPEN').get();
    if (snap.empty) return { diperiksa: 0, ditutup: 0, milestones: [], engineMilestones: [] };

    let diperiksa = 0;
    let ditutup = 0;
    const milestones = [];
    const engineMilestones = [];
    const batch = db.batch();
    let hasUpdates = false;

    for (const d of snap.docs) {
      const signal = { id: d.id, ...d.data() };
      const symCandles = resolveCandlesForSymbol(signal.symbol || 'XAUUSD');
      if (!symCandles.length) continue;

      diperiksa++;
      hasUpdates = true;
      const prevNotified = Number(signal.notifiedTpLevel ?? signal.maxTpHit ?? 0);
      const hasil = trackExcursion(signal, symCandles);
      const newNotified = Math.max(prevNotified, Number(hasil.maxTpHit || 0));

      if (hasil.maxTpHit > prevNotified) {
        milestones.push({
          signalId: d.id,
          signal: { ...signal, mfeR: hasil.mfeR },
          previousTp: prevNotified,
          tpLevel: hasil.maxTpHit,
          excursion: hasil
        });
      }

      // Edge-Case #1 & #2: Internal MT5 engine ratchets between TP1 (0.8R) and TP2 (1.8R)
      let bePadApplied = Boolean(signal.bePadApplied);
      let midRatchetApplied = Boolean(signal.midRatchetApplied);
      if (!hasil.resolved && hasil.maxTpHit === 1) {
        if (!bePadApplied && Number(hasil.mfeR) >= 1.00) {
          bePadApplied = true;
          engineMilestones.push({
            signalId: d.id,
            signal: { ...signal, mfeR: hasil.mfeR },
            tpLevel: 'BE_PAD_1R',
            mfeR: hasil.mfeR
          });
        }
        if (!midRatchetApplied && Number(hasil.mfeR) >= 1.30) {
          midRatchetApplied = true;
          engineMilestones.push({
            signalId: d.id,
            signal: { ...signal, mfeR: hasil.mfeR },
            tpLevel: 1.5,
            mfeR: hasil.mfeR
          });
        }
      }

      batch.update(d.ref, {
        status: hasil.status,
        maxTpHit: hasil.maxTpHit,
        notifiedTpLevel: newNotified,
        bePadApplied,
        midRatchetApplied,
        mfeR: hasil.mfeR,
        maeR: hasil.maeR,
        finalR: hasil.finalR,
        resolvedAt: hasil.resolvedAt
      });

      if (hasil.resolved) {
        ditutup++;
        logger.info(
          `[Jurnal] Sinyal ${normalizeBaseSymbol(signal.symbol || 'XAUUSD')} ${signal.direction} ${d.id} ditutup: ${hasil.status} ` +
          `(${hasil.finalR >= 0 ? '+' : ''}${hasil.finalR}R, MFE ${hasil.mfeR}R, MAE ${hasil.maeR}R).`
        );
      }
    }

    if (hasUpdates) {
      await batch.commit();
      if (ditutup > 0) adaptiveSignalsCache = { at: 0, data: [] };
    }
    return { diperiksa, ditutup, milestones, engineMilestones };
  } catch (err) {
    logger.warn(`[Jurnal] Pembaruan sinyal berjalan gagal: ${err.message}`);
    return { diperiksa: 0, ditutup: 0, milestones: [], engineMilestones: [] };
  }
}

export async function listSignalsBetween(fromIso, toIso) {
  const db = getDb();
  if (!db) return [];

  try {
    const snap = await db.collection(JOURNAL_COLLECTION)
      .where('releasedAt', '>=', fromIso)
      .where('releasedAt', '<', toIso)
      .orderBy('releasedAt', 'asc')
      .get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (err) {
    logger.warn(`[Jurnal] Pembacaan rentang ${fromIso}..${toIso} gagal: ${err.message}`);
    return [];
  }
}

export async function listAllSignals() {
  const db = getDb();
  if (!db) return [];

  try {
    const snap = await db.collection(JOURNAL_COLLECTION).orderBy('releasedAt', 'asc').get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (err) {
    logger.warn(`[Jurnal] Pembacaan seluruh sinyal gagal: ${err.message}`);
    return [];
  }
}

/**
 * Mencatat hasil satu evaluasi gerbang (mendukung breakdown per simbol opsional).
 */
export async function recordGateOutcome(dateKey, reason, released, symbol = null) {
  const db = getDb();
  if (!db || !dateKey) return;

  const bersih = String(reason || 'TIDAK_DIKETAHUI').replace(/[^A-Z_]/gi, '_').toUpperCase();
  const baseSym = symbol ? normalizeBaseSymbol(symbol) : null;

  try {
    const payload = {
      date: dateKey,
      evaluasi: admin.firestore.FieldValue.increment(1),
      rilis: admin.firestore.FieldValue.increment(released ? 1 : 0),
      alasan: { [bersih]: admin.firestore.FieldValue.increment(1) }
    };
    if (baseSym && released) {
      payload.rilisPerSimbol = { [baseSym]: admin.firestore.FieldValue.increment(1) };
    }
    await db.collection(GATE_COLLECTION).doc(dateKey).set(payload, { merge: true });
  } catch (err) {
    logger.warn(`[Jurnal] Tally gerbang ${dateKey} gagal: ${err.message}`);
  }
}

export async function readGateTally(dateKeys = []) {
  const db = getDb();
  const kosong = { evaluasi: 0, rilis: 0, alasan: {}, rilisPerSimbol: {} };
  if (!db || !dateKeys.length) return kosong;

  try {
    const refs = dateKeys.map((k) => db.collection(GATE_COLLECTION).doc(k));
    const docs = await db.getAll(...refs);

    const hasil = { evaluasi: 0, rilis: 0, alasan: {}, rilisPerSimbol: {} };
    for (const d of docs) {
      if (!d.exists) continue;
      const data = d.data() || {};
      hasil.evaluasi += Number(data.evaluasi) || 0;
      hasil.rilis += Number(data.rilis) || 0;
      for (const [k, v] of Object.entries(data.alasan || {})) {
        hasil.alasan[k] = (hasil.alasan[k] || 0) + (Number(v) || 0);
      }
      for (const [k, v] of Object.entries(data.rilisPerSimbol || {})) {
        hasil.rilisPerSimbol[k] = (hasil.rilisPerSimbol[k] || 0) + (Number(v) || 0);
      }
    }
    return hasil;
  } catch (err) {
    logger.warn(`[Jurnal] Pembacaan tally gerbang gagal: ${err.message}`);
    return kosong;
  }
}

let adaptiveSignalsCache = { at: 0, data: [] };
const ADAPTIVE_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Menghitung ambang skor adaptif berdasarkan jam WIB dan riwayat jurnal per simbol.
 *
 * @param {number|null} [hourWib]
 * @param {number} [baseMinScore=5]
 * @param {string|null} [symbol=null]
 * @returns {Promise<Object>}
 */
export async function getAdaptiveThresholdForHour(hourWib = null, baseMinScore = 5, symbol = null) {
  const effectiveHour = hourWib != null && Number.isFinite(Number(hourWib))
    ? Number(hourWib)
    : (new Date().getUTCHours() + 7) % 24;
  const session = classifySession(effectiveHour);

  try {
    const now = Date.now();
    if (!adaptiveSignalsCache.data.length || now - adaptiveSignalsCache.at > ADAPTIVE_CACHE_TTL_MS) {
      const all = await listAllSignals();
      adaptiveSignalsCache = { at: now, data: all };
    }
    return computeAdaptiveSessionThreshold(adaptiveSignalsCache.data, session, baseMinScore, { symbol });
  } catch (err) {
    logger.warn(`[Jurnal] Evaluasi adaptive threshold gagal: ${err.message}`);
    return computeAdaptiveSessionThreshold([], session, baseMinScore, { symbol });
  }
}

export default {
  JOURNAL_COLLECTION,
  GATE_COLLECTION,
  MIN_SAMPLE_FOR_RATE,
  TP_R_THRESHOLDS,
  classifySession,
  trackExcursion,
  computeRecapStats,
  computeLeaderboardBySymbol,
  computePortfolioBreakdown,
  computeAdaptiveSessionThreshold,
  getAdaptiveThresholdForHour,
  recordSignal,
  attachMt5Ticket,
  attachSecondaryMt5Ticket,
  listOpenSignals,
  updateOpenSignals,
  listSignalsBetween,
  listAllSignals,
  recordGateOutcome,
  readGateTally
};
