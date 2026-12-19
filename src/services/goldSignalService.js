/**
 * ============================================================================
 * goldSignalService.js — Signal Gate Facade & Engine Guard Helpers (Phase 2)
 * ============================================================================
 * Phase 2 Clean Separation:
 *   • Telegram card / TP notification / closed-recipe leak checks now live in
 *     `src/services/signalPresentationService.js` (re-exported here for 100%
 *     backward compatibility).
 *   • Pure baseline alpha rules (`evaluateConfluence`, `snapTakeProfitToLiquidity`,
 *     `buildSignalPlan`, `evaluateRoomToRun`, `computeCurrencyStrengthMatrix`,
 *     `evaluateCurrencyBreadth`) delegate to the isolated zero-import strategy
 *     `src/strategies/baseline/regimeAdaptive2026.strategy.js` when invoked via
 *     this facade, preserving full backward compatibility for existing callers
 *     and `quantValidationSuite.js`.
 *   • Engine-level guards (`isSetupResolved`, `decideRelease`,
 *     `selectClusterWinners`, `evaluateNewsGuard`) remain strictly decoupled
 *     from strategy alpha.
 * ============================================================================
 */

import {
  getSymbolSpec,
  roundPrice,
  formatPrice,
  formatDistance,
  priceDiffToPips
} from '../config/symbolSpecs.js';
import baselineStrategy from '../strategies/baseline/regimeAdaptive2026.strategy.js';
import {
  RECIPE_TERMS,
  findRecipeLeak,
  formatSignalCard,
  formatTpHitNotification
} from './signalPresentationService.js';

export {
  RECIPE_TERMS,
  findRecipeLeak,
  formatSignalCard,
  formatTpHitNotification
};

export const REQUIRED_TIMEFRAMES = ['M15'];

/** Default R-multipliers (XAUUSD & high-beta runners). Pair spesifik memakai spec.tpMultipliers. */
export const TP_MULTIPLIERS = [0.8, 1.8, 3.0];

export function getSignalConfig() {
  const raw = Number(process.env.GOLD_SIGNAL_MIN_SCORE);
  return {
    minScore: Number(Number.isFinite(raw) && raw > 0 ? raw : 5)
  };
}

// ============================================================
// 1. GERBANG KONFLUENSI (DELEGATES TO ISOLATED BASELINE RULES)
// ============================================================

export function evaluateConfluence(analyses, options = {}) {
  const minScore = Number(options.minScore ?? getSignalConfig().minScore);
  const spec = options.symbol ? getSymbolSpec(options.symbol) : null;
  const list = Array.isArray(analyses) ? analyses : [];
  const byTf = new Map(list.map((a) => [a?.timeframe, a]));

  const preferredTf = spec?.signalTimeframe || 'M15';
  const requiredTfs = Array.isArray(options.requiredTimeframes) && options.requiredTimeframes.length
    ? options.requiredTimeframes
    : (byTf.has(preferredTf)
      ? [preferredTf]
      : (byTf.has('M15') ? ['M15'] : (byTf.has('H1') ? ['H1'] : (spec ? [preferredTf] : REQUIRED_TIMEFRAMES))));

  const missing = requiredTfs.filter((tf) => !byTf.has(tf));
  if (missing.length) {
    return {
      aligned: false,
      direction: null,
      reason: 'TIMEFRAME_HILANG',
      detail: `Timeframe belum dianalisa: ${missing.join(', ')}`,
      scores: {},
      minScore
    };
  }

  const broken = requiredTfs.filter((tf) => {
    const a = byTf.get(tf);
    return a?.error || !Number.isFinite(Number(a?.totalScore));
  });
  if (broken.length) {
    return {
      aligned: false,
      direction: null,
      reason: 'DATA_TIDAK_LENGKAP',
      detail:
        `Skor tidak terhitung di ${broken.join(', ')} — ` +
        broken.map((tf) => `${tf}: ${byTf.get(tf)?.error || 'skor kosong'}`).join('; '),
      scores: {},
      minScore
    };
  }

  // Single-TF fast path delegates directly to isolated baseline strategy rules
  if (requiredTfs.length === 1) {
    const primary = byTf.get(requiredTfs[0]);
    const pairParams = spec ? baselineStrategy.getPairStrategyParams(spec.symbol, spec) : null;
    return baselineStrategy.evaluateConfluenceRules(primary, spec, pairParams, {
      minScore,
      weekday: options.weekday,
      hourWib: options.hourWib
    });
  }

  // Multi-TF explicit requiredTimeframes support (preserved for callers passing custom requiredTimeframes)
  const scores = Object.fromEntries(
    requiredTfs.map((tf) => [tf, Number(byTf.get(tf).totalScore)])
  );
  const primary = byTf.get(requiredTfs[0]);
  const pairParams = spec ? baselineStrategy.getPairStrategyParams(spec.symbol, spec) : null;
  const primaryCheck = baselineStrategy.evaluateConfluenceRules(primary, spec, pairParams, {
    minScore,
    weekday: options.weekday,
    hourWib: options.hourWib
  });
  if (!primaryCheck.aligned) {
    return { ...primaryCheck, scores };
  }

  const dir = primaryCheck.direction;
  const values = Object.values(scores);
  const allMatch = dir === 'BUY'
    ? values.every((v) => v >= minScore)
    : values.every((v) => v <= -minScore);

  if (!allMatch) {
    const ringkasan = requiredTfs.map((tf) => `${tf} ${scores[tf] >= 0 ? '+' : ''}${scores[tf]}`).join(', ');
    return {
      aligned: false,
      direction: null,
      reason: 'BELUM_KONFIRM',
      detail: `Butuh ${requiredTfs.join('/')} searah >= ±${minScore}; sekarang ${ringkasan}`,
      scores,
      minScore
    };
  }

  return { ...primaryCheck, scores };
}

// ============================================================
// 2. PAIR-DNA PLAN + LIQUIDITY TP FRONT-RUNNING + ROOM-TO-RUN
// ============================================================

export function snapTakeProfitToLiquidity({ rawTpPrice, entry, risk, isBuy, minR, spec, m15 }) {
  const pairParams = spec ? baselineStrategy.getPairStrategyParams(spec.symbol, spec) : null;
  return baselineStrategy.snapTakeProfitToLiquidity({
    rawTpPrice,
    entry,
    risk,
    isBuy,
    minR,
    instrumentMeta: spec,
    pairParams: spec?.roundNumberStep !== undefined ? { ...pairParams, roundNumberStep: spec.roundNumberStep } : pairParams,
    analysis: m15
  });
}

export function buildSignalPlan({ analyses, direction, livePrice = null, symbol = 'XAUUSD', slAtrMultiplier = null }) {
  const spec = getSymbolSpec(symbol);
  const byTf = new Map((analyses || []).map((a) => [a?.timeframe, a]));
  const primary = byTf.get(spec.signalTimeframe) || byTf.get('H1') || byTf.get('M15') || (analyses || [])[0];
  if (!primary || primary.error) return null;

  const baseParams = baselineStrategy.getPairStrategyParams(spec.symbol, spec);
  const pairParams = {
    ...baseParams,
    ...(slAtrMultiplier != null ? { slAtrMultiplier } : {})
  };

  const rawPlan = baselineStrategy.buildPlanForInstrument({
    analysis: primary,
    direction,
    instrumentMeta: spec,
    pairParams,
    entryPriceOverride: livePrice
  });
  if (!rawPlan) return null;

  const risk = rawPlan.riskUsd;
  const trailStep = rawPlan.trailingStep;

  return {
    symbol: spec.symbol,
    cluster: spec.cluster,
    strategyArchetype: rawPlan.strategyArchetype,
    digits: spec.digits,
    direction: rawPlan.direction,
    entry: rawPlan.entry,
    stopLoss: rawPlan.stopLoss,
    riskUsd: risk,
    ...(spec.isForex ? { riskPips: priceDiffToPips(risk, spec.symbol) } : {}),
    riskLabel: formatDistance(risk, spec.symbol),
    takeProfits: rawPlan.takeProfits,
    breakeven: {
      triggerPrice: rawPlan.takeProfits[0].price,
      moveStopTo: rawPlan.entry
    },
    ratchetLock: {
      triggerPrice: rawPlan.takeProfits[1].price,
      moveStopTo: rawPlan.takeProfits[0].price
    },
    trailing: {
      startPrice: rawPlan.takeProfits[1].price,
      lockStopAt: rawPlan.takeProfits[0].price,
      stepUsd: trailStep,
      ...(spec.isForex ? { stepPips: priceDiffToPips(trailStep, spec.symbol) } : {}),
      stepLabel: formatDistance(trailStep, spec.symbol)
    },
    invalidation: rawPlan.stopLoss
  };
}

export function evaluateRoomToRun({ plan, analyses = [] }) {
  if (!plan || !Number.isFinite(Number(plan.entry))) {
    return {
      blocked: false,
      reason: 'NO_PLAN',
      detail: '',
      wall: null,
      roomToRunUsd: null,
      requiredTp1Usd: null
    };
  }

  const spec = getSymbolSpec(plan.symbol || 'XAUUSD');
  const byTf = new Map((analyses || []).map((a) => [a?.timeframe, a]));
  const m15 = byTf.get(spec.signalTimeframe) || byTf.get('H1') || byTf.get('M15') || (analyses || [])[0];
  if (!m15) {
    return {
      blocked: false,
      reason: 'NO_ANALYSIS',
      detail: '',
      wall: null,
      roomToRunUsd: null,
      requiredTp1Usd: null
    };
  }

  const res = baselineStrategy.evaluateRoomToRunForInstrument({
    plan,
    analysis: m15,
    instrumentMeta: spec
  });

  if (res.blocked && res.wall) {
    return {
      ...res,
      detail: `Ruang gerak menuju ${res.wall.type} (${formatPrice(res.wall.price, spec.symbol, { withCurrency: true })}, jarak ${formatDistance(res.wall.distance, spec.symbol)}) kurang dari jarak menuju TP1 (${formatDistance(res.requiredTp1Usd, spec.symbol)}) — tahan sinyal sampai tembok jebol`
    };
  }
  if (res.wall) {
    return {
      ...res,
      detail: `Ruang gerak bersih ${formatDistance(res.wall.distance, spec.symbol)} >= TP1 ${formatDistance(res.requiredTp1Usd, spec.symbol)}`
    };
  }
  return res;
}

// ============================================================
// 2c. CURRENCY STRENGTH & CORRELATION HEATMAP (DELEGATED)
// ============================================================

export function computeCurrencyStrengthMatrix(analysesBySymbol = {}) {
  const plainAnalyses = analysesBySymbol instanceof Map
    ? Object.fromEntries(analysesBySymbol.entries())
    : (analysesBySymbol || {});
  const instruments = {};
  for (const sym of Object.keys(plainAnalyses)) {
    instruments[sym] = getSymbolSpec(sym);
  }
  return baselineStrategy.computeCurrencyStrengthMatrix(plainAnalyses, instruments);
}

export function evaluateCurrencyBreadth({ symbol, direction, matrix, analysesBySymbol = {} }) {
  const spec = getSymbolSpec(symbol);
  const plainAnalyses = analysesBySymbol instanceof Map
    ? Object.fromEntries(analysesBySymbol.entries())
    : (analysesBySymbol || {});
  return baselineStrategy.evaluateCurrencyBreadthForInstrument({
    instrumentMeta: spec,
    direction,
    matrix,
    analysesBySymbol: plainAnalyses
  });
}

// ============================================================
// 3. ENGINE GUARDS: 1-SETUP-PER-SYMBOL, CLUSTER SNIPER, NEWS SHIELD
// ============================================================

export function isSetupResolved(lastSignal, candles = [], options = {}) {
  if (!lastSignal) return { resolved: true, reason: 'TIDAK_ADA_SETUP', barsChecked: 0 };

  const since = Date.parse(lastSignal.releasedAt);
  if (!Number.isFinite(since)) {
    return { resolved: true, reason: 'WAKTU_RILIS_TIDAK_TERBACA', barsChecked: 0 };
  }

  const validCandles = (candles || []).filter((c) => Number.isFinite(Date.parse(c?.timeUtcIso || c?.time)));
  const bars = validCandles.filter((c) => Date.parse(c?.timeUtcIso || c?.time) > since);
  const isBuy = lastSignal.direction === 'BUY';
  const entry = Number(lastSignal.entry);
  const stop = Number(lastSignal.stopLoss);
  const tps = Array.isArray(lastSignal.takeProfits) ? lastSignal.takeProfits : [];
  const tp1 = Number(tps[0]?.price);
  const tp2 = Number(tps[1]?.price);
  const target = Number(tps[tps.length - 1]?.price);

  let maxTpHit = 0;

  for (const b of bars) {
    const high = Number(b.high);
    const low = Number(b.low);
    if (!Number.isFinite(high) || !Number.isFinite(low)) continue;
    const ts = b.timeUtcIso || b.time;

    // 1. Progressive Ratchet Lock: bila bar SEBELUMNYA sudah mencapai TP2,
    //    Stop Loss sudah dikunci di level TP1 -> pantulan kembali ke TP1 menyelesaikan setup.
    if (maxTpHit >= 2 && Number.isFinite(tp1)) {
      const hitTp2Lock = isBuy ? low <= tp1 + 1e-9 : high >= tp1 - 1e-9;
      if (hitTp2Lock) {
        return { resolved: true, reason: 'TP2_LOCK_TERSENTUH', at: ts, barsChecked: bars.length };
      }
    }

    // 2. Breakeven Lock: bila bar SEBELUMNYA sudah mencapai TP1,
    //    Stop Loss sudah digeser ke harga Entry -> pantulan kembali ke Entry menyelesaikan setup.
    if (maxTpHit === 1 && Number.isFinite(entry)) {
      const hitBe = isBuy ? low <= entry + 1e-9 : high >= entry - 1e-9;
      if (hitBe) {
        return { resolved: true, reason: 'BREAKEVEN_TERSENTUH', at: ts, barsChecked: bars.length };
      }
    }

    // 3. Stop Loss awal & Target akhir (TP3) — konvensi pesimis (SL dicek lebih dulu)
    if (isBuy) {
      if (Number.isFinite(stop) && low <= stop) {
        return { resolved: true, reason: 'STOP_TERSENTUH', at: ts, barsChecked: bars.length };
      }
      if (Number.isFinite(target) && high >= target) {
        return { resolved: true, reason: 'TARGET_TERCAPAI', at: ts, barsChecked: bars.length };
      }
      if (Number.isFinite(tp2) && high >= tp2 - 1e-9 && maxTpHit < 2) {
        maxTpHit = 2;
      } else if (Number.isFinite(tp1) && high >= tp1 - 1e-9 && maxTpHit < 1) {
        maxTpHit = 1;
      }
    } else {
      if (Number.isFinite(stop) && high >= stop) {
        return { resolved: true, reason: 'STOP_TERSENTUH', at: ts, barsChecked: bars.length };
      }
      if (Number.isFinite(target) && low <= target) {
        return { resolved: true, reason: 'TARGET_TERCAPAI', at: ts, barsChecked: bars.length };
      }
      if (Number.isFinite(tp2) && low <= tp2 + 1e-9 && maxTpHit < 2) {
        maxTpHit = 2;
      } else if (Number.isFinite(tp1) && low <= tp1 + 1e-9 && maxTpHit < 1) {
        maxTpHit = 1;
      }
    }
  }

  // 4. Stale-Window Reconciliation Guard:
  //    Bila seluruh window candle bergulir (>=100 bar) sudah >24 jam lebih baru dari waktu rilis
  //    (bar penutupan sudah keluar dari window) DAN jurnal tidak memiliki sinyal OPEN untuk simbol ini,
  //    tandai selesai agar simbol tidak terkunci permanen oleh dokumen sinyal lama.
  if (
    options.hasOpenJournalSignal === false &&
    validCandles.length >= 100 &&
    bars.length === validCandles.length
  ) {
    const earliestMs = Date.parse(validCandles[0]?.timeUtcIso || validCandles[0]?.time);
    if (Number.isFinite(earliestMs) && earliestMs > since + 24 * 60 * 60 * 1000) {
      return { resolved: true, reason: 'SETUP_KADALUARSA_WINDOW', barsChecked: bars.length };
    }
  }

  return { resolved: false, reason: 'MASIH_BERJALAN', barsChecked: bars.length };
}

export function decideRelease(evaluation, lastSignal, candles = [], options = {}) {
  if (!evaluation?.aligned) {
    return {
      release: false,
      reason: evaluation?.reason || 'TIDAK_DIEVALUASI',
      detail: evaluation?.detail || ''
    };
  }

  if (!lastSignal) {
    return { release: true, reason: 'SETUP_BARU', detail: evaluation.detail };
  }

  const resolved = isSetupResolved(lastSignal, candles, options);
  if (resolved.resolved) {
    return {
      release: true,
      reason: 'SETUP_SEBELUMNYA_SELESAI',
      detail: `${resolved.reason}${resolved.at ? ` pada ${resolved.at}` : ''}`
    };
  }

  const berbalik = lastSignal.direction !== evaluation.direction;
  return {
    release: false,
    reason: 'SETUP_MASIH_BERJALAN',
    detail:
      `${lastSignal.direction} sejak ${lastSignal.releasedAt} belum menyentuh stop ` +
      `maupun target (${resolved.barsChecked} candle diperiksa)` +
      (berbalik
        ? `; konfirmasi sekarang ${evaluation.direction}, ditahan sampai setup lama tutup`
        : '')
  };
}

export function selectClusterWinners(candidates = [], openSignals = [], clusterCapsOverride = null) {
  const activeCountByCluster = new Map();
  for (const sig of (openSignals || [])) {
    if (sig?.status && sig.status !== 'OPEN') continue;
    const sp = getSymbolSpec(sig?.symbol || 'XAUUSD');
    activeCountByCluster.set(sp.cluster, (activeCountByCluster.get(sp.cluster) || 0) + 1);
  }

  const grouped = new Map();
  for (const cand of (candidates || [])) {
    const sp = getSymbolSpec(cand?.symbol || 'XAUUSD');
    if (!grouped.has(sp.cluster)) grouped.set(sp.cluster, { spec: sp, items: [] });
    grouped.get(sp.cluster).items.push(cand);
  }

  const scoreOf = (c) => {
    const primary = (c.analyses || []).find((a) => a?.timeframe === 'H1' || a?.timeframe === 'M15') || (c.analyses || [])[0] || {};
    const firstEvalScore = Object.values(c.evaluation?.scores || {})[0];
    const absScore = Math.abs(Number(c.intent?.confidenceScore ?? c.confidenceScore ?? primary.totalScore ?? firstEvalScore ?? 0));
    const rvol = Number(c.intent?.rvol ?? c.rvol ?? primary.volumeAnalysis?.rvol ?? 0);
    const room = c.roomToRun;
    const roomRatio = Number.isFinite(Number(c.intent?.roomToRunRatio))
      ? Number(c.intent.roomToRunRatio)
      : (room?.roomToRunUsd == null
        ? 999
        : (Number(room.requiredTp1Usd) > 0 ? Number(room.roomToRunUsd) / Number(room.requiredTp1Usd) : 1));
    return { absScore, rvol, roomRatio };
  };

  const winners = [];
  const suppressed = [];

  for (const [cluster, { spec, items }] of grouped.entries()) {
    const cap = Number(clusterCapsOverride?.[cluster] ?? spec.maxClusterOpen ?? 1);
    const openInCluster = activeCountByCluster.get(cluster) || 0;
    if (openInCluster >= cap) {
      for (const item of items) {
        suppressed.push({
          candidate: item,
          reason: 'CLUSTER_MAX_OPEN',
          detail: `Klaster ${cluster} sudah memiliki ${openInCluster} setup OPEN berjalan (batas aman ${cap}).`
        });
      }
      continue;
    }

    const sorted = [...items].sort((a, b) => {
      const sa = scoreOf(a);
      const sb = scoreOf(b);
      if (sb.absScore !== sa.absScore) return sb.absScore - sa.absScore;
      if (sb.rvol !== sa.rvol) return sb.rvol - sa.rvol;
      return sb.roomRatio - sa.roomRatio;
    });

    const winner = sorted[0];
    winners.push(winner);

    const winMetrics = scoreOf(winner);
    for (let i = 1; i < sorted.length; i++) {
      const runnerUp = sorted[i];
      const runMetrics = scoreOf(runnerUp);
      suppressed.push({
        candidate: runnerUp,
        reason: 'KALAH_RANKING_KLASTER',
        detail: `Ditahan Cluster Sniper (${cluster}): kalah ranking dari ${winner.symbol} (skor ${winMetrics.absScore} vs ${runMetrics.absScore}, RVOL ${winMetrics.rvol}x vs ${runMetrics.rvol}x).`
      });
    }
  }

  return { winners, suppressed };
}

function extractActiveDangerItems(shield) {
  if (Array.isArray(shield?.activeDangerEvents) && shield.activeDangerEvents.length) {
    return shield.activeDangerEvents.map((e) => ({
      currency: String(e.currency || 'USD').trim().toUpperCase(),
      label: e.label || `[${e.currency || 'USD'}] ${e.event || 'Agenda High-Impact'}`
    }));
  }
  if (shield?.activeDangerEvent) {
    const raw = String(shield.activeDangerEvent).trim();
    const m = raw.match(/^\[([A-Z]{2,4})\]\s*(.*)$/i);
    if (m) {
      return [{ currency: m[1].toUpperCase(), label: raw }];
    }
    return [{ currency: 'USD', label: raw }];
  }
  return [{ currency: 'USD', label: 'agenda tidak disebut' }];
}

export function evaluateNewsGuard(shield, symbol = 'XAUUSD') {
  if (!shield) {
    return {
      block: false,
      reason: 'KALENDER_TIDAK_DIKETAHUI',
      detail: 'Status kalender tidak tersedia.',
      guard: { shieldMode: 'UNKNOWN', calendarAvailable: false }
    };
  }

  const spec = getSymbolSpec(symbol);
  const guard = {
    shieldMode: shield.shieldMode || 'UNKNOWN',
    calendarAvailable: shield.calendarAvailable !== false,
    activeDangerEvent: shield.activeDangerEvent || null,
    nextMajorEvent: shield.nextMajorEvent || null
  };

  if (shield.shieldMode === 'PROTECTION_ACTIVE') {
    const activeItems = extractActiveDangerItems(shield);
    const matching = activeItems.filter((item) => (
      item.currency === 'USD' ||
      item.currency === 'ALL' ||
      item.currency === spec.baseCurrency ||
      item.currency === spec.quoteCurrency
    ));

    if (matching.length > 0) {
      const labels = matching.map((x) => x.label).join('; ');
      return {
        block: true,
        reason: 'FREEZE_BERITA',
        detail: `Rilis berita high-impact dalam jendela ±15 menit: ${labels}.`,
        guard
      };
    }

    return {
      block: false,
      reason: 'BERITA_AMAN',
      detail: `Berita aktif (${activeItems.map((x) => x.label).join('; ')}) tidak berdampak langsung pada ${spec.symbol}.`,
      guard: { ...guard, skippedUnrelatedNews: true }
    };
  }

  if (!guard.calendarAvailable) {
    return {
      block: false,
      reason: 'KALENDER_TIDAK_DIKETAHUI',
      detail: `Kalender tidak terbaca (${shield.feedError || 'sebab tidak diketahui'}); sinyal dinilai tanpa penyaring berita.`,
      guard
    };
  }

  return { block: false, reason: 'BERITA_AMAN', detail: '', guard };
}

export default {
  REQUIRED_TIMEFRAMES,
  TP_MULTIPLIERS,
  RECIPE_TERMS,
  getSignalConfig,
  evaluateConfluence,
  snapTakeProfitToLiquidity,
  buildSignalPlan,
  evaluateRoomToRun,
  computeCurrencyStrengthMatrix,
  evaluateCurrencyBreadth,
  isSetupResolved,
  decideRelease,
  selectClusterWinners,
  evaluateNewsGuard,
  findRecipeLeak,
  formatSignalCard,
  formatTpHitNotification
};
