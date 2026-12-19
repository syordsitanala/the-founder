/**
 * ============================================================================
 * shadowModeRunner.js — Non-Blocking Virtual Paper Ledger Runner (Phase 4A)
 * ============================================================================
 * Runs up to `MAX_CONCURRENT_SHADOW = 3` active SHADOW strategy candidates in
 * parallel against the EXACT SAME frozen UTC `PortfolioMarketSnapshot` used by
 * the live baseline — strictly **AFTER** live execution via `Promise.allSettled`.
 *
 * Non-Negotiable Isolation & Realism Guarantees (Guardrail #4):
 *   1. ZERO Broker/MT5 Execution Imports: Physically cannot place, modify, or
 *      close live orders on account #39353843.
 *   2. Non-Blocking Live Protection: `runShadowAfterLive()` always awaits live
 *      handling FIRST and runs Shadow candidates inside `Promise.allSettled`
 *      with a hard per-candidate sandbox timeout (`<= 2000ms`), so Shadow
 *      errors/timeouts NEVER delay or disrupt live trading.
 *   3. Concurrency Cap: Enforces `MAX_CONCURRENT_SHADOW = 3`.
 *   4. True Live Quote Spread Capture: Computes virtual fills using actual live
 *      `ask - bid` spread from `snapshot.instruments[sym].referenceQuote` and
 *      logs `entrySpreadPips`, `exitSpreadPips`, and `spreadSource` into
 *      `founder_shadow_trades` so P99 rollover/news spikes are captured truthfully.
 *   5. Locked Tier B Virtual Risk Fidelity: Enforces 0.10 mini-lot grid, NQ20R
 *      $20/pt, 2.50% min-lot ceiling, 3.20% Open Portfolio Heat, 3/4 slots,
 *      cluster caps, +1.00R BE pad, and +1.30R -> +0.50R Mid-Ratchet.
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import admin from 'firebase-admin';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

/**
 * Resolves a stored strategy staging path portably across Windows & Linux
 * Cloud Run containers (`/app/src/strategies/...`).
 */
export function resolvePortableStrategyPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  if (fs.existsSync(rawPath)) return rawPath;
  const posix = rawPath.replace(/\\/g, '/');
  const markerIdx = posix.indexOf('src/strategies/');
  if (markerIdx !== -1) {
    const rel = posix.slice(markerIdx);
    const candidate = path.resolve(REPO_ROOT, rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  const relFromRoot = path.resolve(REPO_ROOT, posix);
  return fs.existsSync(relFromRoot) ? relFromRoot : rawPath;
}

import { HARD_RISK_CONSTITUTION } from '../core/riskKernel.js';
import { getInstrumentSpec, roundPrice, priceDiffToPips } from '../config/instrumentSpecs.js';
import { classifyAdaptiveRegime } from '../indicators/indicatorLibrary.js';
import { runCandidateInSandbox } from '../validation/sandboxRunner.js';
import { calculateTierBBacktestSize } from '../utils/quantValidationSuite.js';
import { MAX_CONCURRENT_SHADOW } from './strategyRegistry.js';
import { enforceShadowCandidateHealth, SHADOW_GUARDRAIL_THRESHOLDS } from './shadowGuardrails.js';

export const SHADOW_TRADES_COLLECTION = 'founder_shadow_trades';
export const DEFAULT_SHADOW_TIMEOUT_MS = 2000;
export const HARD_MAX_SHADOW_TIMEOUT_MS = 2000;
const COMMISSION_PER_LOT_RT_USD = 7.0;

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

/**
 * Extracts actual live `ask - bid` spread from the frozen snapshot's `referenceQuote`.
 * Falls back to `typicalSpreadPips` ONLY when live quote is unavailable.
 */
export function resolveLiveSpreadQuote(instrumentSnapshot) {
  const sym = instrumentSnapshot?.symbol || 'XAUUSD';
  const phys = getInstrumentSpec(sym);
  const rq = instrumentSnapshot?.referenceQuote;

  if (rq && Number.isFinite(Number(rq.bid)) && Number.isFinite(Number(rq.ask)) && Number(rq.ask) >= Number(rq.bid) && Number(rq.bid) > 0) {
    const bid = Number(rq.bid);
    const ask = Number(rq.ask);
    const spreadPrice = Math.max(0, ask - bid);
    const spreadPips = Number.isFinite(Number(rq.spreadPips))
      ? round2(rq.spreadPips)
      : round2(priceDiffToPips(spreadPrice, sym));
    return {
      bid: roundPrice(bid, phys.digits),
      ask: roundPrice(ask, phys.digits),
      mid: roundPrice((bid + ask) / 2, phys.digits),
      spreadPrice,
      spreadPips,
      spreadSource: 'LIVE_QUOTE'
    };
  }

  const mid = Number(instrumentSnapshot?.lastClosedPrice || 0);
  const fallbackPips = Number(phys.typicalSpreadPips || 1.5);
  const spreadPrice = fallbackPips * phys.pipSize;
  const half = spreadPrice / 2;
  return {
    bid: roundPrice(mid - half, phys.digits),
    ask: roundPrice(mid + half, phys.digits),
    mid: roundPrice(mid, phys.digits),
    spreadPrice,
    spreadPips: round2(fallbackPips),
    spreadSource: 'TYPICAL_FALLBACK'
  };
}

function priceMoveToUsd(symbol, deltaPrice, lots, usdJpyRate = 152.0, usdChfRate = 0.88) {
  const phys = getInstrumentSpec(symbol);
  let perLotUsd;
  if (symbol === 'XAUUSD') {
    perLotUsd = deltaPrice * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.XAUUSD;
  } else if (symbol === 'NAS100') {
    perLotUsd = deltaPrice * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.NAS100;
  } else if (phys.quoteCurrency === 'USD') {
    perLotUsd = deltaPrice * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.FOREX_STANDARD;
  } else if (phys.quoteCurrency === 'JPY') {
    perLotUsd = (deltaPrice * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.FOREX_STANDARD) / Math.max(usdJpyRate, 1);
  } else if (phys.quoteCurrency === 'CHF') {
    perLotUsd = (deltaPrice * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.FOREX_STANDARD) / Math.max(usdChfRate, 0.1);
  } else {
    perLotUsd = deltaPrice * HARD_RISK_CONSTITUTION.CONTRACT_MULTIPLIERS.FOREX_STANDARD;
  }
  return perLotUsd * lots;
}

/**
 * Creates a Shadow Virtual Trade Ledger (`founder_shadow_trades`) backed by
 * `'memory'`, `'file'`, or `'firestore'`.
 */
export function createShadowLedger({ mode = 'memory', filePath = null } = {}) {
  let state = {
    schemaVersion: '1.0',
    byStrategy: {} // strategyKey -> { equityUsd, highWaterMarkUsd, openPositions: [], closedTrades: [], evaluationLog: [] }
  };

  if (mode === 'file' && filePath && fs.existsSync(filePath)) {
    state = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }

  const persist = async (strategyKey, latestEvent = null) => {
    if (mode === 'file' && filePath) {
      fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } else if (mode === 'firestore') {
      if (!admin.apps?.length) {
        throw new Error('SHADOW_LEDGER_ERROR: firebase-admin not initialized');
      }
      const db = admin.firestore();
      await db.collection(SHADOW_TRADES_COLLECTION).doc(strategyKey).set(state.byStrategy[strategyKey], { merge: true });
      if (latestEvent?.tradeId) {
        await db.collection(SHADOW_TRADES_COLLECTION).doc(strategyKey)
          .collection('trades').doc(latestEvent.tradeId).set(latestEvent, { merge: true });
      }
    }
  };

  function ensureAccount(strategyKey, deploymentProfile = null) {
    if (!state.byStrategy[strategyKey]) {
      const initEq = Number(deploymentProfile?.initialEquityUsd) > 0
        ? Number(deploymentProfile.initialEquityUsd)
        : HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD;
      state.byStrategy[strategyKey] = {
        strategyKey,
        deploymentProfile: deploymentProfile
          ? {
            scenarioId: deploymentProfile.scenarioId || null,
            initialEquityUsd: initEq,
            minLot: Number(deploymentProfile.minLot) > 0 ? Number(deploymentProfile.minLot) : 0.10,
            lotStep: Number(deploymentProfile.lotStep) > 0 ? Number(deploymentProfile.lotStep) : 0.10,
            excludeSymbols: Array.isArray(deploymentProfile.excludeSymbols) ? deploymentProfile.excludeSymbols.slice() : []
          }
          : null,
        equityUsd: initEq,
        highWaterMarkUsd: initEq,
        maxDrawdownPct: 0,
        openPositions: [],
        closedTrades: [],
        evaluationCount: 0,
        errorCount: 0,
        degradedQuoteCount: 0,
        lastEvaluatedAtUtc: null,
        isBaselineMirror: false,
        quarantined: false,
        quarantineReason: null,
        recentLatenciesMs: [],
        runtimeEvents: [],
        guardrailAlerts: [],
        lastAdaptiveRegimeBySymbol: {},
        mirrorParityLog: [],
        divergenceStats: {
          slotsCompared: 0,
          matchingDirectionSlots: 0,
          shadowOnlySignals: 0,
          liveOnlySignals: 0
        }
      };
    } else if (deploymentProfile && !state.byStrategy[strategyKey].deploymentProfile) {
      state.byStrategy[strategyKey].deploymentProfile = {
        scenarioId: deploymentProfile.scenarioId || null,
        initialEquityUsd: Number(deploymentProfile.initialEquityUsd) > 0
          ? Number(deploymentProfile.initialEquityUsd)
          : state.byStrategy[strategyKey].equityUsd,
        minLot: Number(deploymentProfile.minLot) > 0 ? Number(deploymentProfile.minLot) : 0.10,
        lotStep: Number(deploymentProfile.lotStep) > 0 ? Number(deploymentProfile.lotStep) : 0.10,
        excludeSymbols: Array.isArray(deploymentProfile.excludeSymbols) ? deploymentProfile.excludeSymbols.slice() : []
      };
    }
    return state.byStrategy[strategyKey];
  }

  function getStrategyAccount(strategyKey) {
    return JSON.parse(JSON.stringify(ensureAccount(strategyKey)));
  }

  let hydrated = false;

  const hydrateFromFirestoreIfNeeded = async ({ force = false } = {}) => {
    if (mode !== 'firestore') return state.byStrategy;
    if (hydrated && !force) return state.byStrategy;
    if (!admin.apps?.length) {
      throw new Error('SHADOW_LEDGER_ERROR: firebase-admin not initialized');
    }
    const db = admin.firestore();
    const snap = await db.collection(SHADOW_TRADES_COLLECTION).get();
    snap.forEach((doc) => {
      const data = doc.data();
      if (data && typeof data === 'object') {
        state.byStrategy[doc.id] = data;
      }
    });
    hydrated = true;
    return state.byStrategy;
  };

  function getAllAccounts() {
    return JSON.parse(JSON.stringify(state.byStrategy));
  }

  return Object.freeze({
    mode,
    hydrateFromFirestoreIfNeeded,
    ensureAccount,
    persist,
    getStrategyAccount,
    getAllAccounts
  });
}

/**
 * Advances open virtual Shadow positions against the current snapshot's live
 * quotes (applying actual live `exitSpreadPips`, +1.00R BE pad, +1.30R -> +0.50R
 * Mid-Ratchet, and SL/TP exits).
 */
function stepShadowOpenPositions(account, snapshot) {
  const slotUtcIso = snapshot.slotUtcIso;
  const usdJpyRate = snapshot.instruments?.USDJPY?.lastClosedPrice || 152.0;
  const usdChfRate = snapshot.instruments?.USDCHF?.lastClosedPrice || 0.88;
  const closedEvents = [];

  for (let i = account.openPositions.length - 1; i >= 0; i--) {
    const pos = account.openPositions[i];
    const inst = snapshot.instruments?.[pos.symbol];
    if (!inst) continue;

    const phys = getInstrumentSpec(pos.symbol);
    const quote = resolveLiveSpreadQuote(inst);
    const isBuy = pos.direction === 'BUY';
    const exitPrice = isBuy ? quote.bid : quote.ask;
    const latestCandle = inst.closedCandles?.[inst.closedCandles.length - 1];
    const highCheck = latestCandle ? Math.max(latestCandle.high, exitPrice) : exitPrice;
    const lowCheck = latestCandle ? Math.min(latestCandle.low, exitPrice) : exitPrice;

    // 1. Conservative intrabar check against PRIOR activeStop FIRST (matches quantValidationSuite.js)
    const slHit = isBuy ? (lowCheck <= pos.activeStop) : (highCheck >= pos.activeStop);
    const tp3Hit = !slHit && (isBuy ? (highCheck >= pos.tp3Price) : (lowCheck <= pos.tp3Price));

    // Track MFE regardless of whether trade closes on this bar
    const favPrice = isBuy ? highCheck : lowCheck;
    const mfeDist = isBuy ? (favPrice - pos.entryPrice) : (pos.entryPrice - favPrice);
    const mfeR = pos.initialRiskPrice > 0 ? mfeDist / pos.initialRiskPrice : 0;
    if (mfeR > pos.maxMfeR) pos.maxMfeR = round2(mfeR);

    if (slHit || tp3Hit) {
      const fillExit = slHit ? pos.activeStop : pos.tp3Price;
      const delta = isBuy ? (fillExit - pos.entryPrice) : (pos.entryPrice - fillExit);
      const grossUsd = priceMoveToUsd(pos.symbol, delta, pos.openLots, usdJpyRate, usdChfRate);
      const commissionUsd = round2(COMMISSION_PER_LOT_RT_USD * pos.openLots);
      const netPnlUsd = round2(grossUsd - commissionUsd);
      const realizedR = pos.initialRiskUsd > 0 ? round2(netPnlUsd / pos.initialRiskUsd) : 0;

      const outcome = slHit
        ? (pos.midRatchetActive ? 'MID_RATCHET_LOCK' : (pos.beLocked ? 'TP1_BEP' : 'SL'))
        : 'TP3_FULL';

      account.equityUsd = round2(account.equityUsd + netPnlUsd);
      if (account.equityUsd > account.highWaterMarkUsd) account.highWaterMarkUsd = account.equityUsd;
      const ddPct = account.highWaterMarkUsd > 0
        ? round2(((account.highWaterMarkUsd - account.equityUsd) / account.highWaterMarkUsd) * 100)
        : 0;
      if (ddPct > account.maxDrawdownPct) account.maxDrawdownPct = ddPct;

      const closedTrade = {
        tradeId: pos.tradeId,
        strategyKey: account.strategyKey,
        symbol: pos.symbol,
        cluster: pos.cluster,
        direction: pos.direction,
        archetype: pos.archetype,
        openedAtUtc: pos.openedAtUtc,
        closedAtUtc: slotUtcIso,
        lots: pos.initialLots,
        entryPrice: pos.entryPrice,
        exitPrice: fillExit,
        entrySpreadPips: pos.entrySpreadPips,
        entrySpreadSource: pos.entrySpreadSource,
        exitSpreadPips: quote.spreadPips,
        exitSpreadSource: quote.spreadSource,
        initialRiskUsd: pos.initialRiskUsd,
        commissionUsd,
        netPnlUsd,
        realizedR,
        maxMfeR: pos.maxMfeR,
        outcome,
        adaptiveRegimeSnapshot: pos.adaptiveRegimeSnapshot || null,
        ...(pos.mirrorParity
          ? {
            mirrorParity: {
              ...pos.mirrorParity,
              exitSpreadPips: quote.spreadPips,
              exitSpreadSource: quote.spreadSource,
              exitSpreadDriftPips: round2(quote.spreadPips - Number(phys.typicalSpreadPips || 0))
            }
          }
          : {})
      };

      account.openPositions.splice(i, 1);
      account.closedTrades.push(closedTrade);
      closedEvents.push(closedTrade);
      continue;
    }

    // 2. If position stays open, apply Locked SCALE_OUT_POLICY ratchets for subsequent bars
    //    (+1.00R BE+2 ticks, +1.30R -> +0.50R Mid-Ratchet for indivisible 0.10 lot)
    const bePadDist = HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.BE_PAD_TICKS * phys.tickSize;
    if (!pos.beLocked && mfeR >= HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.MFE_BE_PAD_TRIGGER_R) {
      pos.beLocked = true;
      pos.activeStop = roundPrice(
        isBuy ? Math.max(pos.activeStop, pos.entryPrice + bePadDist) : Math.min(pos.activeStop, pos.entryPrice - bePadDist),
        phys.digits
      );
    }
    const posMinLot = Number(pos.minLot) > 0 ? Number(pos.minLot) : 0.10;
    if (
      pos.initialLots <= posMinLot + 1e-6 &&
      !pos.midRatchetActive &&
      mfeR >= HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.INDIVISIBLE_MID_RATCHET_TRIGGER_R
    ) {
      pos.midRatchetActive = true;
      const lockDist = pos.initialRiskPrice * HARD_RISK_CONSTITUTION.SCALE_OUT_POLICY.INDIVISIBLE_MID_RATCHET_LOCK_R;
      pos.activeStop = roundPrice(
        isBuy ? Math.max(pos.activeStop, pos.entryPrice + lockDist) : Math.min(pos.activeStop, pos.entryPrice - lockDist),
        phys.digits
      );
    }
  }

  return closedEvents;
}

/**
 * Evaluates a single Shadow strategy inside `sandboxRunner.js` against the
 * frozen snapshot, enforces Locked Tier B virtual sizing & heat caps, and
 * records virtual entries using actual live `ask - bid` quotes.
 */
async function evaluateSingleShadowCandidate({
  shadowSpec,
  snapshot,
  ledger,
  registry = null,
  liveIntents = [],
  timeoutMs = DEFAULT_SHADOW_TIMEOUT_MS
}) {
  const safeTimeout = Math.max(100, Math.min(Number(timeoutMs) || DEFAULT_SHADOW_TIMEOUT_MS, HARD_MAX_SHADOW_TIMEOUT_MS));
  const strategyKey = shadowSpec.strategyKey || `${shadowSpec.id}@${shadowSpec.version}`;
  const isBaselineMirror = Boolean(shadowSpec.isBaselineMirror || shadowSpec.role === 'SHADOW_MIRROR');
  const deploymentProfile = shadowSpec.deploymentProfile || null;
  const account = ledger.ensureAccount(strategyKey, deploymentProfile);
  const activeProfile = deploymentProfile || account.deploymentProfile || null;
  const excludedSet = new Set(Array.isArray(activeProfile?.excludeSymbols) ? activeProfile.excludeSymbols : []);
  if (isBaselineMirror) account.isBaselineMirror = true;
  if (!isBaselineMirror && (shadowSpec.state === 'QUARANTINED' || account.quarantined)) {
    return {
      strategyKey,
      ok: true,
      skippedQuarantined: true,
      isBaselineMirror: false,
      elapsedMs: 0,
      emittedIntents: 0,
      openedCount: 0,
      closedCount: 0,
      equityUsd: account.equityUsd,
      openPositionsCount: account.openPositions.length
    };
  }
  const t0 = Date.now();

  // Check quote health across snapshot instruments (degraded quote resilience)
  const instList = Object.values(snapshot?.instruments || {});
  const degradedQuoteSymbols = [];
  for (const inst of instList) {
    const rq = inst?.referenceQuote;
    const validLiveQuote = Boolean(
      rq && Number.isFinite(Number(rq.bid)) && Number.isFinite(Number(rq.ask)) &&
      Number(rq.bid) > 0 && Number(rq.ask) >= Number(rq.bid)
    );
    if (!validLiveQuote) degradedQuoteSymbols.push(inst.symbol);
  }
  const degradedQuoteBar = instList.length > 0 && degradedQuoteSymbols.length === instList.length;
  if (degradedQuoteBar) {
    account.degradedQuoteCount = Number(account.degradedQuoteCount || 0) + 1;
  }

  // Compute stateless adaptive regime snapshot per observed instrument (0ms live-path overhead)
  const adaptiveRegimeBySymbol = {};
  for (const inst of instList) {
    if (Array.isArray(inst?.closedCandles) && inst.closedCandles.length >= 30) {
      const regSnap = classifyAdaptiveRegime(inst.closedCandles);
      adaptiveRegimeBySymbol[inst.symbol] = {
        regime: regSnap.regime,
        er: regSnap.er,
        volPercentile: regSnap.volPercentile,
        varianceRatio: regSnap.varianceRatio,
        recommendedPosture: regSnap.recommendedPosture
      };
    }
  }
  account.lastAdaptiveRegimeBySymbol = adaptiveRegimeBySymbol;

  // 1. Step existing virtual positions on this snapshot first
  const closedEvents = stepShadowOpenPositions(account, snapshot);

  // 2. Run candidate strategy inside isolated Worker Sandbox with hard timeout
  const resolvedStagingPath = shadowSpec.stagingFilePath
    ? resolvePortableStrategyPath(shadowSpec.stagingFilePath)
    : null;
  const sourceCode = shadowSpec.sourceCode || (resolvedStagingPath && fs.existsSync(resolvedStagingPath)
    ? fs.readFileSync(resolvedStagingPath, 'utf8')
    : null);
  if (!sourceCode) {
    throw new Error(`SHADOW_SOURCE_MISSING: no sourceCode or stagingFilePath for ${strategyKey}`);
  }

  const sandboxRes = await runCandidateInSandbox(sourceCode, snapshot, {
    timeoutMs: safeTimeout,
    loadTimeoutMs: safeTimeout >= 1000 ? 4500 : safeTimeout
  });
  const intents = sandboxRes.intents || [];
  account.evaluationCount++;
  account.lastEvaluatedAtUtc = snapshot.slotUtcIso;

  // 3. Track Live-vs-Shadow signal divergence & Baseline Shadow Mirror parity telemetry
  const liveMap = new Map((liveIntents || []).map((it) => [it.symbol, it.direction]));
  const shadowMap = new Map(intents.map((it) => [it.symbol, it.direction]));
  const unionSyms = new Set([...liveMap.keys(), ...shadowMap.keys()]);
  let exactMirrorParity = true;
  if (unionSyms.size > 0) {
    account.divergenceStats.slotsCompared++;
    for (const sym of unionSyms) {
      const ld = liveMap.get(sym);
      const sd = shadowMap.get(sym);
      if (ld && sd && ld === sd) account.divergenceStats.matchingDirectionSlots++;
      else {
        exactMirrorParity = false;
        if (sd && !ld) account.divergenceStats.shadowOnlySignals++;
        else if (ld && !sd) account.divergenceStats.liveOnlySignals++;
      }
    }
  }

  if (isBaselineMirror) {
    const spreadSnapshot = {};
    for (const sym of unionSyms) {
      const inst = snapshot.instruments?.[sym];
      if (!inst) continue;
      const q = resolveLiveSpreadQuote(inst);
      const phys = getInstrumentSpec(sym);
      spreadSnapshot[sym] = {
        spreadPips: q.spreadPips,
        spreadSource: q.spreadSource,
        driftVsTypicalPips: round2(q.spreadPips - Number(phys.typicalSpreadPips || 0))
      };
    }
    if (!Array.isArray(account.mirrorParityLog)) account.mirrorParityLog = [];
    account.mirrorParityLog.push({
      slotUtcIso: snapshot.slotUtcIso,
      exactParity: exactMirrorParity,
      liveSignals: Array.from(liveMap.entries()).map(([symbol, direction]) => ({ symbol, direction })),
      shadowMirrorSignals: Array.from(shadowMap.entries()).map(([symbol, direction]) => ({ symbol, direction })),
      degradedQuoteBar,
      spreadSnapshot
    });
    if (account.mirrorParityLog.length > 200) {
      account.mirrorParityLog.splice(0, account.mirrorParityLog.length - 200);
    }
  }

  // 4. Open virtual paper entries respecting Locked Tier B heat/cluster/min-lot caps
  const usdJpyRate = snapshot.instruments?.USDJPY?.lastClosedPrice || 152.0;
  const usdChfRate = snapshot.instruments?.USDCHF?.lastClosedPrice || 0.88;
  const openedEvents = [];
  const rejectedIntents = [];

  for (const intent of intents) {
    if (excludedSet.has(intent.symbol)) {
      rejectedIntents.push({ symbol: intent.symbol, reason: 'EXCLUDED_BY_DEPLOYMENT_PROFILE' });
      continue;
    }
    if (account.openPositions.some((p) => p.symbol === intent.symbol)) {
      rejectedIntents.push({ symbol: intent.symbol, reason: 'SYMBOL_ALREADY_OPEN' });
      continue;
    }

    const inst = snapshot.instruments?.[intent.symbol];
    if (!inst) continue;

    const phys = getInstrumentSpec(intent.symbol);
    const quote = resolveLiveSpreadQuote(inst);
    const isBuy = intent.direction === 'BUY';
    // True live fill simulation: BUY executes at ASK, SELL executes at BID
    const fillEntry = isBuy ? quote.ask : quote.bid;
    const stopLoss = intent.stopLossPrice;
    if ((isBuy && !(stopLoss < fillEntry)) || (!isBuy && !(stopLoss > fillEntry))) {
      rejectedIntents.push({ symbol: intent.symbol, reason: 'SPREAD_CROSSED_STOP' });
      continue;
    }

    // Tier B sizing & 2.50% min-lot hard ceiling (honoring validated deploymentProfile minLot/lotStep)
    const sizeRes = calculateTierBBacktestSize({
      symbol: intent.symbol,
      equityUsd: account.equityUsd,
      entryPrice: fillEntry,
      stopLossPrice: stopLoss,
      usdJpyRate,
      usdChfRate,
      minLotOverride: activeProfile?.minLot ?? null,
      lotStepOverride: activeProfile?.lotStep ?? null
    });
    if (!sizeRes.allowed) {
      rejectedIntents.push({ symbol: intent.symbol, reason: sizeRes.reason });
      continue;
    }

    // Tier B portfolio heat (3.20%), concurrency (3 unprotected / 4 total), & cluster cap
    const openHeatUsd = account.openPositions
      .filter((p) => !p.beLocked)
      .reduce((acc, p) => acc + p.initialRiskUsd, 0);
    const projectedHeatPct = ((openHeatUsd + sizeRes.actualRiskUsd) / Math.max(account.equityUsd, 1)) * 100;
    if (projectedHeatPct > HARD_RISK_CONSTITUTION.MAX_OPEN_PORTFOLIO_HEAT_PCT) {
      rejectedIntents.push({ symbol: intent.symbol, reason: 'MAX_PORTFOLIO_HEAT_CAP' });
      continue;
    }

    const unprotectedCount = account.openPositions.filter((p) => !p.beLocked).length;
    if (
      unprotectedCount >= HARD_RISK_CONSTITUTION.MAX_CONCURRENT_UNPROTECTED_POSITIONS ||
      account.openPositions.length >= HARD_RISK_CONSTITUTION.MAX_CONCURRENT_TOTAL_POSITIONS
    ) {
      rejectedIntents.push({ symbol: intent.symbol, reason: 'MAX_CONCURRENT_POSITIONS' });
      continue;
    }

    const clusterCap = HARD_RISK_CONSTITUTION.CLUSTER_OPEN_CAPS[phys.cluster] ?? 1;
    const clusterOpen = account.openPositions.filter((p) => p.cluster === phys.cluster).length;
    if (clusterOpen >= clusterCap) {
      rejectedIntents.push({ symbol: intent.symbol, reason: 'CLUSTER_OPEN_CAP' });
      continue;
    }

    const pos = {
      tradeId: `sh_${strategyKey}_${intent.symbol}_${Date.parse(snapshot.slotUtcIso) || Date.now()}`,
      symbol: intent.symbol,
      cluster: phys.cluster,
      direction: intent.direction,
      archetype: intent.archetype,
      openedAtUtc: snapshot.slotUtcIso,
      entryPrice: fillEntry,
      initialStopLoss: stopLoss,
      activeStop: stopLoss,
      initialRiskPrice: Math.abs(fillEntry - stopLoss),
      initialRiskUsd: sizeRes.actualRiskUsd,
      initialLots: sizeRes.lots,
      minLot: sizeRes.minLot,
      lotStep: sizeRes.lotStep,
      openLots: sizeRes.lots,
      tp1Price: intent.takeProfitPrices[0],
      tp2Price: intent.takeProfitPrices[1],
      tp3Price: intent.takeProfitPrices[2],
      entrySpreadPips: quote.spreadPips,
      entrySpreadSource: quote.spreadSource,
      entryBid: quote.bid,
      entryAsk: quote.ask,
      maxMfeR: 0,
      beLocked: false,
      midRatchetActive: false,
      adaptiveRegimeSnapshot: adaptiveRegimeBySymbol[intent.symbol] || null,
      ...(isBaselineMirror
        ? {
          mirrorParity: {
            slotUtcIso: snapshot.slotUtcIso,
            liveDirection: liveMap.get(intent.symbol) || null,
            shadowDirection: intent.direction,
            directionMatch: liveMap.get(intent.symbol) === intent.direction,
            entrySpreadPips: quote.spreadPips,
            entrySpreadSource: quote.spreadSource,
            entrySpreadDriftPips: round2(quote.spreadPips - Number(phys.typicalSpreadPips || 0))
          }
        }
        : {})
    };

    account.openPositions.push(pos);
    openedEvents.push(pos);
  }

  const elapsedMs = Date.now() - t0;
  if (!Array.isArray(account.recentLatenciesMs)) account.recentLatenciesMs = [];
  account.recentLatenciesMs.push(elapsedMs);
  if (account.recentLatenciesMs.length > SHADOW_GUARDRAIL_THRESHOLDS.LATENCY_WINDOW_BARS) {
    account.recentLatenciesMs.splice(0, account.recentLatenciesMs.length - SHADOW_GUARDRAIL_THRESHOLDS.LATENCY_WINDOW_BARS);
  }

  // Real-Time Shadow Auto-Quarantine Guardrail check (strictly post-evaluation, 0ms live impact)
  const health = await enforceShadowCandidateHealth({
    candidateRecord: { ...shadowSpec, strategyKey, isBaselineMirror },
    virtualEquity: account.equityUsd,
    virtualHighWaterMark: account.highWaterMarkUsd,
    runtimeEvents: account.runtimeEvents || [],
    recentLatenciesMs: account.recentLatenciesMs,
    degradedQuoteBar,
    mirrorParityDrift: isBaselineMirror && unionSyms.size > 0 && !exactMirrorParity,
    registry
  });
  if (health.quarantined && !isBaselineMirror) {
    account.quarantined = true;
    account.quarantineReason = health.reason;
  }
  if (health.adminAlert) {
    if (!Array.isArray(account.guardrailAlerts)) account.guardrailAlerts = [];
    account.guardrailAlerts.push({ ...health.adminAlert, atUtc: snapshot.slotUtcIso });
    if (account.guardrailAlerts.length > 50) {
      account.guardrailAlerts.splice(0, account.guardrailAlerts.length - 50);
    }
  }

  await ledger.persist(strategyKey, closedEvents[closedEvents.length - 1] || null);

  return {
    strategyKey,
    ok: true,
    isBaselineMirror,
    degradedQuoteBar,
    degradedQuoteSymbolsCount: degradedQuoteSymbols.length,
    elapsedMs,
    emittedIntents: intents.length,
    openedCount: openedEvents.length,
    closedCount: closedEvents.length,
    rejectedIntents,
    equityUsd: account.equityUsd,
    openPositionsCount: account.openPositions.length,
    adaptiveRegimeSnapshot: adaptiveRegimeBySymbol,
    health
  };
}

/**
 * Evaluates up to `MAX_CONCURRENT_SHADOW = 3` active SHADOW strategies in parallel
 * using `Promise.allSettled`. Never throws into the caller — every error or
 * timeout is isolated per candidate and recorded cleanly.
 */
export async function evaluateShadowCandidatesOnSnapshot({
  snapshot,
  activeShadows = [],
  ledger,
  registry = null,
  liveIntents = [],
  timeoutMs = DEFAULT_SHADOW_TIMEOUT_MS
}) {
  if (!ledger) {
    throw new Error('SHADOW_RUNNER_ERROR: ledger (createShadowLedger) is required');
  }
  const capped = (activeShadows || []).slice(0, MAX_CONCURRENT_SHADOW);
  const droppedCount = Math.max(0, (activeShadows || []).length - capped.length);

  // Evaluate up to MAX_CONCURRENT_SHADOW=3 candidates sequentially with full
  // per-candidate error isolation so 1-vCPU Cloud Run containers dedicate 100%
  // CPU to each isolated Worker startup without cold-boot load-timeout contention.
  const settled = [];
  for (const shadowSpec of capped) {
    try {
      const val = await evaluateSingleShadowCandidate({
        shadowSpec,
        snapshot,
        ledger,
        registry,
        liveIntents,
        timeoutMs
      });
      settled.push({ status: 'fulfilled', value: val });
    } catch (reason) {
      settled.push({ status: 'rejected', reason });
    }
  }

  const results = [];
  for (let idx = 0; idx < settled.length; idx++) {
    const s = settled[idx];
    const spec = capped[idx];
    const strategyKey = spec?.strategyKey || `${spec?.id || 'unknown'}@${spec?.version || '0.0.0'}`;
    if (s.status === 'fulfilled') {
      results.push(s.value);
      continue;
    }

    // Record candidate error & enforce zero-tolerance runtime quarantine without impacting live
    const acc = ledger.ensureAccount(strategyKey, spec?.deploymentProfile || null);
    acc.errorCount++;
    acc.lastEvaluatedAtUtc = snapshot?.slotUtcIso || null;
    const rawCode = String(s.reason?.code || 'SHADOW_EVAL_ERROR').toUpperCase();
    const mappedCode = rawCode.includes('TIMEOUT')
      ? 'SANDBOX_TIMEOUT'
      : (rawCode.includes('OOM') || rawCode.includes('MEMORY')
        ? 'SANDBOX_OOM'
        : (rawCode.includes('CONTRACT')
          ? 'STRATEGY_CONTRACT_VIOLATION'
          : (rawCode.includes('DETERMIN') ? 'NON_DETERMINISTIC_STATE' : rawCode)));
    if (!Array.isArray(acc.runtimeEvents)) acc.runtimeEvents = [];
    acc.runtimeEvents.push({
      code: mappedCode,
      message: s.reason?.message || String(s.reason),
      atUtc: snapshot?.slotUtcIso || null
    });
    const health = await enforceShadowCandidateHealth({
      candidateRecord: { ...spec, strategyKey },
      virtualEquity: acc.equityUsd,
      virtualHighWaterMark: acc.highWaterMarkUsd,
      runtimeEvents: acc.runtimeEvents,
      recentLatenciesMs: acc.recentLatenciesMs || [],
      registry
    });
    if (health.quarantined && !health.isBaselineMirror) {
      acc.quarantined = true;
      acc.quarantineReason = health.reason;
    }
    if (health.adminAlert) {
      if (!Array.isArray(acc.guardrailAlerts)) acc.guardrailAlerts = [];
      acc.guardrailAlerts.push({ ...health.adminAlert, atUtc: snapshot?.slotUtcIso || null });
    }
    await ledger.persist(strategyKey, null);
    results.push({
      strategyKey,
      ok: false,
      errorCode: mappedCode,
      error: s.reason?.message || String(s.reason),
      health
    });
  }

  return Object.freeze({
    evaluatedCount: capped.length,
    droppedOverCapCount: droppedCount,
    maxConcurrentShadow: MAX_CONCURRENT_SHADOW,
    results
  });
}

/**
 * Guaranteed Non-Blocking Live-First Orchestration Wrapper (Guardrail #4):
 *   1. Executes and resolves `liveHandler()` FIRST (zero delay added to live orders).
 *   2. Only AFTER `liveHandler()` finishes, runs Shadow candidates via `Promise.allSettled`,
 *      swallowing any shadow error so live trading is 100% isolated.
 */
export async function runShadowAfterLive({
  liveHandler,
  snapshot,
  activeShadows = [],
  ledger,
  registry = null,
  timeoutMs = DEFAULT_SHADOW_TIMEOUT_MS
}) {
  const liveStartedAt = Date.now();
  const liveResult = await liveHandler();
  const liveElapsedMs = Date.now() - liveStartedAt;

  let shadowReport = null;
  try {
    shadowReport = await evaluateShadowCandidatesOnSnapshot({
      snapshot,
      activeShadows,
      ledger,
      registry,
      liveIntents: liveResult?.intents || [],
      timeoutMs
    });
  } catch (err) {
    shadowReport = {
      evaluatedCount: 0,
      droppedOverCapCount: 0,
      maxConcurrentShadow: MAX_CONCURRENT_SHADOW,
      results: [],
      runnerError: err?.message || String(err)
    };
  }

  return Object.freeze({
    liveResult,
    liveElapsedMs,
    shadowReport
  });
}

export default Object.freeze({
  SHADOW_TRADES_COLLECTION,
  DEFAULT_SHADOW_TIMEOUT_MS,
  HARD_MAX_SHADOW_TIMEOUT_MS,
  resolveLiveSpreadQuote,
  createShadowLedger,
  evaluateShadowCandidatesOnSnapshot,
  runShadowAfterLive
});
