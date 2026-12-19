/**
 * ============================================================================
 * telemetryCollector.js — Blinded Telemetry Collector & Holdout Firewall (Phase 4A)
 * ============================================================================
 * Aggregates pre-holdout WFA performance telemetry (cluster breakdown, symbol
 * breakdown, outcome distribution SL / TP1_BEP / MID_RATCHET / TP2 / TP3,
 * real-tick broker spread drag, and opaque attempt history) into a compact,
 * LLM-ready critique payload.
 *
 * HARD ANTI-LEAKAGE FIREWALL (Guardrail #3 & Step 3.2):
 *   • Structurally strips ALL Holdout fields (`holdout`, `holdoutStartIso`,
 *     `holdoutExecuted`, `sealedAudit`, `_sealedAdminOnly`).
 *   • Filters out any trade or fold touching timestamps `>= holdoutStartIso`.
 *   • Strips wall-clock dates from the prompt payload so `assertNoHoldoutLeakage()`
 *     can recursively prove ZERO Holdout keys AND ZERO calendar dates >= holdoutStartIso
 *     exist anywhere in the serialized LLM prompt!
 * ============================================================================
 */

export const HOLDOUT_FORBIDDEN_KEY_SUBSTRINGS = Object.freeze([
  'holdout',
  'sealedaudit',
  '_sealedadminonly'
]);

const ISO_DATE_EXTRACT_REGEX = /\b(20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?![0-9])/g;

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

/**
 * Recursively asserts that ZERO Holdout keys, sealed audit objects, or
 * calendar dates >= `holdoutStartIso` exist anywhere inside `payload`.
 * Throws `HOLDOUT_LEAKAGE_DETECTED` immediately on any violation.
 */
export function assertNoHoldoutLeakage(payload, { holdoutStartIso = null } = {}) {
  const violations = [];
  const holdoutDateFloor = holdoutStartIso ? String(holdoutStartIso).slice(0, 10) : null;

  const visit = (node, nodePath) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (holdoutDateFloor) {
        ISO_DATE_EXTRACT_REGEX.lastIndex = 0;
        let match;
        while ((match = ISO_DATE_EXTRACT_REGEX.exec(node)) !== null) {
          if (match[1] >= holdoutDateFloor) {
            violations.push(`DATE_IN_HOLDOUT_WINDOW(${nodePath}: ${match[1]} >= ${holdoutDateFloor})`);
          }
        }
      }
      return;
    }
    if (typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        visit(node[i], `${nodePath}[${i}]`);
      }
      return;
    }
    for (const key of Object.keys(node)) {
      const lower = key.toLowerCase();
      if (HOLDOUT_FORBIDDEN_KEY_SUBSTRINGS.some((bad) => lower.includes(bad))) {
        violations.push(`FORBIDDEN_KEY(${nodePath ? `${nodePath}.` : ''}${key})`);
      }
      visit(node[key], nodePath ? `${nodePath}.${key}` : key);
    }
  };

  visit(payload, '');

  if (violations.length > 0) {
    const err = new Error(`HOLDOUT_LEAKAGE_DETECTED: ${violations.slice(0, 8).join('; ')}`);
    err.code = 'HOLDOUT_LEAKAGE_DETECTED';
    err.violations = violations;
    throw err;
  }

  return true;
}

/**
 * Computes trade outcome breakdown (`SL`, `TP1_BEP`, `MID_RATCHET_LOCK`,
 * `TP2_RATCHET_LOCK`, `TP3_FULL`, `KILLSWITCH_FLATTEN`) strictly from
 * pre-holdout OOS trades.
 */
export function computeOutcomeDistribution(trades = [], holdoutStartIso = null) {
  const byOutcome = {};
  let totalIncluded = 0;

  for (const t of trades || []) {
    if (!t || typeof t !== 'object') continue;
    if (holdoutStartIso) {
      if ((t.openedAt && t.openedAt >= holdoutStartIso) || (t.resolvedAt && t.resolvedAt >= holdoutStartIso)) {
        continue; // Hard firewall against any Holdout trade contamination
      }
    }
    const key = String(t.outcome || 'UNKNOWN');
    if (!byOutcome[key]) {
      byOutcome[key] = { count: 0, netR: 0, netUsd: 0 };
    }
    byOutcome[key].count++;
    byOutcome[key].netR += Number(t.realizedR || 0);
    byOutcome[key].netUsd += Number(t.netPnlUsd || 0);
    totalIncluded++;
  }

  const formatted = {};
  for (const [k, v] of Object.entries(byOutcome)) {
    formatted[k] = {
      count: v.count,
      sharePct: totalIncluded > 0 ? round2((v.count / totalIncluded) * 100) : 0,
      netR: round2(v.netR),
      avgR: v.count > 0 ? round2(v.netR / v.count) : 0,
      netUsd: round2(v.netUsd)
    };
  }
  return formatted;
}

/**
 * Sanitizes a Purged WFA report (and optional real-tick spread stats + registry history)
 * into a strictly Holdout-blinded telemetry bundle safe to pass to an LLM critique prompt.
 */
export function sanitizeReportForLlmCritique(report, options = {}) {
  const {
    holdoutStartIso: explicitHoldoutStart = null,
    realTickSpreadStats = {},
    llmVisibleHistory = [],
    topWorstSymbolsLimit = 6
  } = options;

  const holdoutStartIso = explicitHoldoutStart || report?.config?.holdoutStartIso || null;

  // 1. Pre-holdout OOS folds ONLY (strip any fold intersecting holdoutStartIso)
  const safeFolds = (report?.folds || [])
    .filter((f) => {
      if (!holdoutStartIso) return true;
      const oosEnd = f?.oosWindow?.end || '';
      const oosStart = f?.oosWindow?.start || '';
      return oosStart < holdoutStartIso && oosEnd < holdoutStartIso;
    })
    .map((f) => ({
      fold: f.fold,
      oosWindowStart: f.oosWindow?.start?.slice(0, 10) || null,
      oosWindowEnd: f.oosWindow?.end?.slice(0, 10) || null,
      oosBars: f.oosWindow?.bars || 0,
      oosTrades: Number(f.oosTrades || 0),
      oosNetR: round2(f.oosNetR),
      oosExpectancyR: round2(f.oosExpectancyR),
      oosProfitFactor: round2(f.oosProfitFactor),
      oosDisplaySharpeRatio: f.oosDisplaySharpeRatio ?? null,
      oosDisplaySortinoRatio: f.oosDisplaySortinoRatio ?? null,
      oosMaxDrawdownPct: round2(f.oosMaxDrawdownPct),
      oosTp1HitRatePct: round2(f.oosTp1HitRatePct),
      oosKillSwitchTripped: Boolean(f.oosKillSwitchTripped)
    }));

  // 2. Combined OOS metrics (without raw trade arrays containing any Holdout dates)
  const oos = report?.combinedOos || {};
  const outcomeDistribution = computeOutcomeDistribution(oos.trades || [], holdoutStartIso);

  const bySymbolSorted = Object.entries(oos.bySymbol || {})
    .map(([symbol, m]) => ({
      symbol,
      cluster: m.cluster,
      trades: Number(m.trades || 0),
      netR: round2(m.netR),
      expectancyR: round2(m.expectancyR),
      tp1HitRatePct: round2(m.tp1HitRatePct),
      winRatePct: round2(m.winRatePct),
      realTickMedianSpreadPips: realTickSpreadStats?.[symbol]?.medianSpreadPips ?? null,
      realTickP99SpreadPips: realTickSpreadStats?.[symbol]?.p99SpreadPips ?? null
    }))
    .sort((a, b) => a.netR - b.netR);

  // 3. Pre-holdout Full In-Sample summary (for IS-vs-OOS decay telemetry)
  const fullIs = report?.fullInSample
    ? {
      totalTrades: Number(report.fullInSample.totalTrades || 0),
      netR: round2(report.fullInSample.netR),
      expectancyR: round2(report.fullInSample.expectancyR),
      profitFactor: round2(report.fullInSample.profitFactor),
      displaySharpeRatio: report.fullInSample.displaySharpeRatio ?? null,
      maxDrawdownPct: round2(report.fullInSample.maxDrawdownPct),
      killSwitchTripped: Boolean(report.fullInSample.killSwitchTripped)
    }
    : null;

  // 4. Sealed OOS-only 2.0x friction stress & 4-fold perturbations
  const stress2x = report?.stress2x
    ? {
      scope: report.stress2x.scope || 'OOS_FOLDS_ONLY',
      totalTrades: Number(report.stress2x.totalTrades || 0),
      netR: round2(report.stress2x.netR),
      expectancyR: round2(report.stress2x.expectancyR),
      profitFactor: round2(report.stress2x.profitFactor),
      maxDrawdownPct: round2(report.stress2x.maxDrawdownPct),
      worstFoldMaxDrawdownPct: round2(report.stress2x.worstFoldMaxDrawdownPct ?? report.stress2x.maxDrawdownPct),
      killSwitchTrippedFolds: Number(report.stress2x.killSwitchTrippedFolds || 0),
      survived: Boolean(report.stress2x.survived)
    }
    : null;

  const perturbation = report?.perturbation
    ? {
      scope: report.perturbation.scope || 'OOS_FOLDS_ONLY',
      survivalCount: Number(report.perturbation.survivalCount || 0),
      totalRuns: Number(report.perturbation.totalRuns || 0),
      survivalPct: round2(report.perturbation.survivalPct),
      runs: (report.perturbation.runs || []).map((r) => ({
        scenario: r.scenario,
        totalTrades: Number(r.totalTrades || 0),
        netR: round2(r.netR),
        expectancyR: round2(r.expectancyR),
        profitFactor: round2(r.profitFactor),
        killSwitchTrippedFolds: Number(r.killSwitchTrippedFolds || 0),
        positive: Boolean(r.positive)
      }))
    }
    : null;

  // 5. Sanitize recent attempt history (strictly opaque for REJECTED_AT_SEALED_GATE)
  const sanitizedHistory = (llmVisibleHistory || []).map((h) => ({
    strategyKey: h.strategyKey,
    parentVersionId: h.parentVersionId,
    hypothesis: h.hypothesis,
    changedDimensions: h.changedDimensions,
    mutationSummary: h.mutationSummary,
    status: h.status === 'REJECTED_AT_SEALED_GATE' ? 'REJECTED_AT_SEALED_GATE' : h.status,
    feedback: h.status === 'REJECTED_AT_SEALED_GATE'
      ? 'REJECTED_AT_SEALED_GATE (no sealed-gate details available)'
      : h.feedback
  }));

  // NOTE: Intentionally omits current wall-clock timestamp & holdoutStartIso so the
  // recursive firewall can strictly prove ZERO dates >= holdoutStartIso exist!
  const sanitized = {
    strategy: {
      id: report?.strategy?.id || 'unknown',
      version: report?.strategy?.version || '0.0.0',
      hypothesis: report?.strategy?.hypothesis || ''
    },
    wfaConfig: {
      folds: Number(report?.config?.folds || safeFolds.length),
      embargoBars: Number(report?.config?.embargoBars || 160),
      warmupBars: Number(report?.config?.warmupBars || 220)
    },
    fullInSample: fullIs,
    folds: safeFolds,
    combinedOos: {
      totalTrades: Number(oos.totalTrades || 0),
      profitableFolds: report?.profitableFolds || '0/0',
      netR: round2(oos.netR),
      expectancyR: round2(oos.expectancyR),
      profitFactor: round2(oos.profitFactor),
      displaySharpeRatio: oos.displaySharpeRatio ?? oos.sharpeRatio ?? null,
      displaySortinoRatio: oos.displaySortinoRatio ?? oos.sortinoRatio ?? null,
      chainedMaxDrawdownPct: round2(oos.maxDrawdownPct),
      worstFoldMaxDrawdownPct: round2(report?.worstFoldMaxDrawdownPct ?? 0),
      tp1HitRatePct: round2(oos.tp1HitRatePct),
      positiveTradeRatePct: round2(oos.positiveTradeRatePct),
      maxLosingStreak: Number(oos.maxLosingStreak || 0),
      byCluster: oos.byCluster || {},
      outcomeDistribution,
      worstPerformingSymbols: bySymbolSorted.slice(0, topWorstSymbolsLimit),
      allSymbols: bySymbolSorted
    },
    stress2x,
    perturbation,
    recentAttemptHistory: sanitizedHistory
  };

  // Hard runtime firewall assertion before payload ever leaves telemetryCollector
  assertNoHoldoutLeakage(sanitized, { holdoutStartIso });

  return Object.freeze(sanitized);
}

function compactBucket(b) {
  if (!b || typeof b !== 'object') return null;
  return {
    trades: Number(b.trades || 0),
    winRatePct: round2(b.winRatePct),
    grossR: round2(b.grossR),
    netR: round2(b.netR),
    expectancyR: Number.isFinite(Number(b.expectancyR)) ? Math.round(Number(b.expectancyR) * 1000) / 1000 : 0,
    pf: round2(b.profitFactor)
  };
}

/**
 * Builds a concise, token-efficient, strictly Pre-Holdout OOS forensic root-cause
 * digest from a blinded forensic artifact (`data/baseline_3y_*_forensics_blinded.json`)
 * for injection into `llmStrategyGenerator.js`.
 *
 * Includes all 5 structural diagnostic axes:
 *   1. Gross R vs. Net R & exact friction drag share (spread, commission, slippage, swap)
 *   2. Top 3 worst & best pairs with friction R and avg SL-to-spread ratio
 *   3. Regime buckets (CHOP, Volatility compression/expansion, ADX whipsaw vs trend)
 *   4. Score & Margin-Above-Floor monotonicity (noise vs sweet spot vs late exhaustion)
 *   5. Session breakdown (ASIA, LONDON_OPEN, LDN_NY_OVERLAP)
 *
 * Intentionally omits raw Mon-Fri weekday PnL tables to avoid tempting weekday overfits,
 * and enforces `assertNoHoldoutLeakage()` before returning.
 */
export function buildBlindedForensicDigest(forensicsArtifact, { holdoutStartIso = null } = {}) {
  if (!forensicsArtifact || typeof forensicsArtifact !== 'object') {
    return null;
  }

  // Support Phase 4I Residual Forensics artifacts (e.g. ae75_m2_exnas_residual_forensics_blinded.json)
  if (forensicsArtifact.schema === 'PHASE4I_RESIDUAL_FORENSICS') {
    const residualDigest = {
      schema: 'PHASE4I_RESIDUAL_FORENSICS',
      blindedScope: forensicsArtifact.blindedScope || { evaluationStride: 1, trailingReserveExcluded: true },
      candidate: forensicsArtifact.candidate || null,
      scenario: forensicsArtifact.scenario || null,
      oosSummary: forensicsArtifact.oosSummary || null,
      fullIsViolations: forensicsArtifact.fullIsViolations || [],
      fold4TroughCluster: forensicsArtifact.fold4TroughCluster || null,
      regimeAttribution: forensicsArtifact.regimeAttribution || null
    };
    assertNoHoldoutLeakage(residualDigest, { holdoutStartIso });
    return Object.freeze(residualDigest);
  }

  // Support Phase 4F/4G Multi-Scenario stride=1 Blinded Audit artifacts cleanly
  if (Array.isArray(forensicsArtifact.scenarios) && forensicsArtifact.scenarios.length > 0 && !forensicsArtifact.dimension2_grossVsNetDecomposition) {
    const scenariosCompact = forensicsArtifact.scenarios.map((sc) => ({
      id: sc.id,
      label: sc.label,
      initialEquityUsd: sc.initialEquityUsd,
      excludeSymbols: sc.excludeSymbols || [],
      candidateOos: sc.candidateOos || null,
      perFold: Array.isArray(sc.perFold)
        ? sc.perFold.map((f) => ({
          fold: f.fold,
          trades: f.trades,
          netR: f.netR,
          pf: f.profitFactor,
          actualDdPct: f.maxDrawdownPct,
          fixed060DdPct: f.fixed060MaxDrawdownPct ?? null,
          ks: Boolean(f.killSwitchTripped),
          minLotRej: Number(f.rejectedByTierB?.MIN_LOT_CEILING_BREACH || 0)
        }))
        : [],
      dualDrawdown: sc.attribution?.dualDrawdown
        ? {
          actualChainedMaxDdPct: sc.attribution.dualDrawdown.actualChainedMaxDdPct,
          actualWorstFoldMaxDdPct: sc.attribution.dualDrawdown.actualWorstFoldMaxDdPct,
          fixed060ChainedMaxDdPct: sc.attribution.dualDrawdown.fixed060ChainedMaxDdPct,
          fixed060WorstFoldMaxDdPct: sc.attribution.dualDrawdown.fixed060WorstFoldMaxDdPct,
          minLotDdAmplificationRatio: sc.attribution.dualDrawdown.minLotDdAmplificationRatio,
          troughContribBySym: sc.attribution.dualDrawdown.troughContribBySym
        }
        : null,
      stress2x: sc.stress2x || null,
      perturbation: sc.perturbation
        ? {
          survivalCount: sc.perturbation.survivalCount,
          totalRuns: sc.perturbation.totalRuns,
          runs: (sc.perturbation.runs || []).map((r) => ({
            scenario: r.scenario,
            netR: r.netR,
            pf: r.profitFactor,
            ksFolds: r.killSwitchTrippedFolds,
            positive: r.positive
          }))
        }
        : null,
      topSymbols: Array.isArray(sc.attribution?.bySymbol)
        ? sc.attribution.bySymbol.slice(0, 5).map((r) => ({
          symbol: r.symbol,
          trades: r.trades,
          netR: r.netR,
          pf: r.profitFactor,
          avgRiskPct: r.avgActualRiskPct,
          maxRiskPct: r.maxActualRiskPct,
          troughUsd: r.troughContribUsd
        }))
        : []
    }));

    const multiDigest = {
      schema: 'MULTI_SCENARIO_STRIDE1_BLINDED_AUDIT',
      blindedScope: forensicsArtifact.blindedScope || { evaluationStride: 1, folds: 4, trailingReserveExcluded: true },
      parentCandidate: {
        strategyKey: forensicsArtifact.candidate?.strategyKey || 'unknown',
        generation: forensicsArtifact.candidate?.generation ?? null
      },
      scenarios: scenariosCompact
    };
    assertNoHoldoutLeakage(multiDigest, { holdoutStartIso });
    return Object.freeze(multiDigest);
  }

  const scope = forensicsArtifact.blindedScope || {};
  const dim1 = forensicsArtifact.dimension1_dataAndTimeframeIntegrity || {};
  const dim2S1 = forensicsArtifact.dimension2_grossVsNetDecomposition?.stride1FullResolution || {};
  const dim2S2 = forensicsArtifact.dimension2_grossVsNetDecomposition?.stride2CalibrationReference || {};
  const dim3S1 = forensicsArtifact.dimension3_perPairAndMinLotSizing?.stride1 || {};
  const dim4S1 = forensicsArtifact.dimension4_regimeAndDirectionSymmetry?.stride1 || {};
  const dim5S1 = forensicsArtifact.dimension5_sessionAndDayOfWeek?.stride1 || {};
  const dim7S1 = forensicsArtifact.dimension7_signalScoreMonotonicity?.stride1 || {};

  const s1Base = dim2S1.baselineSummary || {};
  const s1Zero = dim2S1.zeroFrictionSummary || {};
  const s1Anal = dim2S1.analyticalPerTradeDecomposition || {};
  const s2Base = dim2S2.baselineSummary || {};
  const s2Zero = dim2S2.zeroFrictionSummary || {};

  const symIntegrity = dim1.perSymbolIntegrity || {};
  const pairRows = Array.isArray(dim3S1.bySymbol) ? dim3S1.bySymbol : [];
  const formatPairRow = (r) => {
    const medSpread = Number(symIntegrity?.[r.symbol]?.realTickMedianSpreadPips || 0);
    const avgSlPips = Number(r.avgSlPips || 0);
    const avgSlToSpreadRatio = medSpread > 0 ? round2(avgSlPips / medSpread) : null;
    return {
      symbol: r.symbol,
      trades: Number(r.trades || 0),
      grossR: round2(r.grossR),
      netR: round2(r.netR),
      frictionR: round2(r.frictionR),
      pf: round2(r.profitFactor),
      avgSlPips: round2(avgSlPips),
      medianSpreadPips: medSpread || null,
      avgSlToSpreadRatio,
      forcedMinLotPct: round2(r.forcedMinLotPct),
      avgActualRiskPct: r.avgActualRiskPct !== undefined ? round2(r.avgActualRiskPct) : null,
      maxActualRiskPct: r.maxActualRiskPct !== undefined ? round2(r.maxActualRiskPct) : null
    };
  };

  const sortedByNetR = pairRows.slice().sort((a, b) => Number(a.netR || 0) - Number(b.netR || 0));
  const worst3Pairs = sortedByNetR.slice(0, 3).map(formatPairRow);
  const best3Pairs = sortedByNetR.slice(-3).reverse().map(formatPairRow);

  const chopSrc = dim4S1.byChopRegime || {};
  const volSrc = dim4S1.byVolRegime || {};
  const adxSrc = dim4S1.byAdxRegime || {};
  const archSrc = dim4S1.byArchetype || {};
  const sessSrc = dim5S1.bySession || {};
  const minLotSummary = dim3S1.portfolioMinLotSummary || null;
  const ddAttr = minLotSummary?.drawdownAttribution || null;
  const perFoldS1 = Array.isArray(dim2S1.perFold)
    ? dim2S1.perFold.map((f) => ({
      fold: Number(f.fold || 0),
      trades: Number(f.trades || 0),
      netR: round2(f.netR),
      expectancyR: Number.isFinite(Number(f.expectancyR)) ? Math.round(Number(f.expectancyR) * 1000) / 1000 : 0,
      pf: round2(f.profitFactor),
      maxDrawdownPct: round2(f.maxDrawdownPct),
      killSwitchTripped: Boolean(f.killSwitchTripped)
    }))
    : null;

  const archetypeBreakdown = {};
  for (const [k, v] of Object.entries(archSrc)) {
    archetypeBreakdown[k] = compactBucket(v);
  }

  const minLotDrawdownAttribution = minLotSummary
    ? {
      forcedMinLotPct: round2(minLotSummary.forcedMinLotPct),
      avgActualRiskPctForced: round2(minLotSummary.avgActualRiskPctForced),
      targetRiskPct: round2(minLotSummary.targetRiskPct),
      actualMaxDdPct: ddAttr ? round2(ddAttr.actualMaxDdPct) : null,
      actualWorstFoldMaxDdPct: ddAttr?.actualWorstFoldMaxDdPct !== undefined ? round2(ddAttr.actualWorstFoldMaxDdPct) : null,
      fixed060PctRiskMaxDdPct: ddAttr ? round2(ddAttr.fixed060PctRiskMaxDdPct) : null,
      fixed060PctRiskWorstFoldMaxDdPct: ddAttr?.fixed060PctRiskWorstFoldMaxDdPct !== undefined ? round2(ddAttr.fixed060PctRiskWorstFoldMaxDdPct) : null,
      minLotDdAmplificationRatio: ddAttr ? round2(ddAttr.minLotDdAmplificationRatio) : null,
      forcedMinLotTroughUsd: ddAttr?.troughContribByMinLot ? round2(ddAttr.troughContribByMinLot.forcedMinLotUsd) : null,
      normalLotTroughUsd: ddAttr?.troughContribByMinLot ? round2(ddAttr.troughContribByMinLot.normalLotUsd) : null,
      troughContribBySym: ddAttr?.troughContribBySym || null
    }
    : null;

  const scoreBuckets = {};
  for (const row of dim7S1.byConfidenceScore || []) {
    scoreBuckets[row.bucket] = compactBucket(row);
  }
  const marginAboveFloor = {};
  for (const row of dim7S1.byScoreMarginAboveFloor || []) {
    marginAboveFloor[row.bucket] = compactBucket(row);
  }

  const digest = {
    oosScope: {
      oosFolds: Number(scope.oosFolds || 4),
      oosSpanStartDate: scope.oosSpanStartDate || null,
      oosSpanEndDate: scope.oosSpanEndDate || null,
      oosTotalBars: Number(scope.oosTotalBars || 0),
      activeSymbolsCount: pairRows.length
    },
    alphaVsFriction: {
      stride1: {
        trades: Number(s1Base.trades || 0),
        grossR: round2(s1Base.grossR),
        netR: round2(s1Base.netR),
        totalFrictionR: round2(s1Anal.totalFrictionDrag?.r ?? s1Base.frictionR),
        profitFactor: round2(s1Base.profitFactor),
        maxDrawdownPct: round2(s1Base.maxDrawdownPct),
        zeroFrictionNetR: round2(s1Zero.netR),
        zeroFrictionPf: round2(s1Zero.profitFactor),
        frictionShareOfLossPct: round2(s1Anal.frictionShareOfTotalLossPct),
        dragBreakdownR: {
          spread: round2(s1Anal.spreadDrag?.r),
          commission: round2(s1Anal.commissionDrag?.r),
          slippage: round2(s1Anal.slippageDrag?.r),
          swap: round2(s1Anal.swapDrag?.r)
        }
      },
      stride2: {
        trades: Number(s2Base.trades || 0),
        grossR: round2(s2Base.grossR),
        netR: round2(s2Base.netR),
        profitFactor: round2(s2Base.profitFactor),
        maxDrawdownPct: round2(s2Base.maxDrawdownPct),
        zeroFrictionNetR: round2(s2Zero.netR)
      }
    },
    pairAttribution: {
      worst3Pairs,
      best3Pairs
    },
    ...(perFoldS1 ? { perFoldSummary: perFoldS1 } : {}),
    ...(Object.keys(archetypeBreakdown).length ? { archetypeBreakdown } : {}),
    ...(minLotDrawdownAttribution ? { minLotDrawdownAttribution } : {}),
    regimeBuckets: {
      chop: {
        CHOP_LT_38_TRENDING: compactBucket(chopSrc.CHOP_LT_38_TRENDING),
        CHOP_38_55_TRANSITION: compactBucket(chopSrc.CHOP_38_55_TRANSITION),
        CHOP_GT_55_CHOPPY: compactBucket(chopSrc.CHOP_GT_55_CHOPPY)
      },
      volatility: {
        VOL_COMPRESSED_LT_0_85X: compactBucket(volSrc['VOL_COMPRESSED_LT_0.85X']),
        VOL_NORMAL_0_85_1_20X: compactBucket(volSrc['VOL_NORMAL_0.85_1.20X']),
        VOL_EXPANDED_GT_1_20X: compactBucket(volSrc['VOL_EXPANDED_GT_1.20X'])
      },
      adx: {
        ADX_LT_20_NO_TREND: compactBucket(adxSrc.ADX_LT_20_NO_TREND),
        ADX_20_25_EMERGING: compactBucket(adxSrc.ADX_20_25_EMERGING),
        ADX_25_35_TREND: compactBucket(adxSrc.ADX_25_35_TREND),
        ADX_GTE_35_STRONG_TREND: compactBucket(adxSrc.ADX_GTE_35_STRONG_TREND)
      }
    },
    scoreAndMarginMonotonicity: {
      verdict: dim7S1.monotonicityVerdict || 'UNKNOWN',
      pearsonR: dim7S1.scoreVsExpectancyPearsonR ?? null,
      scoreBuckets,
      marginAboveFloor
    },
    sessionBreakdown: {
      ASIA_00_06_UTC: compactBucket(sessSrc.ASIA_00_06_UTC),
      LONDON_OPEN_07_11_UTC: compactBucket(sessSrc.LONDON_OPEN_07_11_UTC),
      LDN_NY_OVERLAP_12_16_UTC: compactBucket(sessSrc.LDN_NY_OVERLAP_12_16_UTC)
    }
  };

  assertNoHoldoutLeakage(digest, { holdoutStartIso });
  return Object.freeze(digest);
}

export default Object.freeze({
  HOLDOUT_FORBIDDEN_KEY_SUBSTRINGS,
  assertNoHoldoutLeakage,
  computeOutcomeDistribution,
  sanitizeReportForLlmCritique,
  buildBlindedForensicDigest
});
