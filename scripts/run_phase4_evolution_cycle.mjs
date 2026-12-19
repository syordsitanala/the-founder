/**
 * ============================================================================
 * run_phase4_evolution_cycle.mjs — Controlled Phase 4B LLM Evolution CLI Runner
 * ============================================================================
 * Orchestrates controlled, zero-trust LLM strategy mutation cycles against the
 * real 3-year TriveInvest MT5 dataset (`data/mt5_history_*.json`) and locked
 * baseline calibration (`data/baseline_3y_wfa_calibration.json`).
 *
 * Hard Guardrails Enforced:
 *   • Strict Holdout Blinding (`sanitizeReportForLlmCritique` + `assertNoHoldoutLeakage`)
 *     runs BEFORE every LLM call; `REJECTED_AT_SEALED_GATE` stays opaque.
 *   • Strict Stage 2 Absolute Floors short-circuit as `REJECTED_STAGE2_ABSOLUTE_FLOOR`
 *     with ZERO consumption of the rolling 30-day Holdout budget (`limit = 10`).
 *   • Isolated staging output ONLY under `src/strategies/staging/` (NEVER modifies baseline).
 *   • Maximum promotion state is `SHADOW` (ZERO automated LIVE promotion; ZERO MT5 orders).
 *   • Hard `--max-candidates` cap of `5` per CLI invocation (default `2`).
 *
 * Usage:
 *   node scripts/run_phase4_evolution_cycle.mjs --provider mock --max-candidates 1 --dry-run
 *   node scripts/run_phase4_evolution_cycle.mjs --provider deepseek --max-candidates 2 --dry-run
 *   node scripts/run_phase4_evolution_cycle.mjs --provider gemini --max-candidates 2 --dry-run
 * ============================================================================
 */

import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';

import {
  createStrategyRegistry,
  ensureBaselineShadowMirror,
  registerSeedCandidateIfAbsent,
  computeSourceSha256,
  BASELINE_MIRROR_KEY
} from '../src/evolution/strategyRegistry.js';
import {
  sanitizeReportForLlmCritique,
  buildBlindedForensicDigest,
  assertNoHoldoutLeakage
} from '../src/evolution/telemetryCollector.js';
import { FX_H1_ONLY_EXCLUDE_SYMBOLS } from '../src/utils/quantValidationSuite.js';
import {
  STAGING_DIR,
  generateStagedCandidate
} from '../src/evolution/llmStrategyGenerator.js';
import { validateAndStageCandidate } from '../src/evolution/candidateValidationOrchestrator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const HARD_MAX_CANDIDATES_PER_RUN = 5;
const DEFAULT_HTTP_TIMEOUT_MS = 120000;

/**
 * Forced Hypothesis Diversity Schedule (prevents LLM mode collapse onto repeated
 * single-dimension regimeGate tweaks across multi-candidate batches).
 */
export const DEFAULT_DIVERSITY_SCHEDULE = Object.freeze([
  Object.freeze({
    targetDimensions: Object.freeze(['frictionAndMacroGate']),
    directive: 'Enforce a dynamic Spread-to-SL floor (stopLossPips >= K * typicalSpreadPips, e.g. K=15..22), prune high-friction tight-SL setups, and tighten dynamic D1/H4 macro trend alignment (never static pair-direction locks).'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['regimeGate', 'frictionAndMacroGate']),
    directive: '2-dimension structural combo pairing a trend/compression regime gate (CHOP / VOL_RATIO / ADX whipsaw filter) with dynamic spread-to-SL friction discipline and macro HTF trend alignment.'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['frictionAndMacroGate', 'structuralSlTp']),
    directive: '2-dimension structural combo widening structural SL/TP multipliers strictly within contract bounds (1.2 <= slAtrMultiplier <= 3.5, 0.75 <= tp1R < tp2R < tp3R <= 5.0) paired with spread-to-SL filtering to overcome Trive spread drag and TP1_BEP choke (remember locked 1.00R BE-pad!).'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['sessionVolatilityGate', 'regimeGate']),
    directive: '2-dimension structural combo pairing surgical UTC hour-of-day session microstructure gating (e.g. prioritizing liquid overlap / filtering London Open whipsaw; never raw mid-week weekday bans) with CHOP/VOL/ADX trend regime filtering.'
  })
]);

export const DD_COMPRESSION_DIVERSITY_SCHEDULE = Object.freeze([
  Object.freeze({
    targetDimensions: Object.freeze(['minLotRiskDiscipline', 'archetypePruning']),
    directive: 'Preserve the parent strategy\'s winning UTC session surcharge & CHOP <= 48 core. (1) Disable or strictly gate negative-expectancy NY_CASH_ORB / LONDON_JUDASKISS archetypes, AND (2) add a dynamic 0.10 min-lot SL-width USD risk ceiling in evaluateSnapshotWithDiagnostics (right after buildPlanForInstrument) using ONLY available `inst` fields (`isIndex`, `isGold`, `isJpyPair`, `pipSize`, `lastClosedPrice`) + `slDistance = Math.abs(plan.entry - plan.stopLoss)`: implied 0.10-lot USD risk = `inst.isIndex ? slDistance * 2 : (inst.isGold ? slDistance * 10 : (inst.isJpyPair ? (slDistance / inst.pipSize) * (100 / inst.lastClosedPrice) : (slDistance / inst.pipSize)))`; reject entries when implied risk > $85..$110 (0.85%–1.10% on $10k) — NEVER emit volume/riskPercent overrides. Target: compress worstFoldMaxDrawdownPct <= 4.50% with 0 kill-switch halts.'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['frictionAndMacroGate', 'minLotRiskDiscipline']),
    directive: 'Preserve the parent strategy\'s winning UTC session surcharge & CHOP <= 48 core. Layer (1) dynamic stopLossPips >= 18 * typicalSpreadPips floor + strict non-contradictory D1/H4 HTF EMA trend alignment (never static pair-direction locks), paired with (2) dynamic broker 0.10 min-lot SL-width USD risk cap using `inst.isIndex ? slDist * 2 : (inst.isGold ? slDist * 10 : slPips)` <= $90..$110 (0.90%–1.10% on $10k) to eliminate NAS100/XAUUSD tail DD spikes and achieve >= 3/4 profitable folds.'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['antiExhaustionBand', 'regimeGate']),
    directive: 'Preserve the parent strategy\'s winning UTC session surcharge core. Layer (1) antiExhaustionBand pruning borderline MARGIN_0 noise AND capping late-trend MARGIN_3+ / SCORE >= 9 exhaustion (or excessive ATR stretch from EMA20/EMA50), paired with (2) tighter CHOP/VOL trend-compression regime filtering to eliminate whipsaw reversals in the losing folds and cut worstFoldMaxDrawdownPct <= 4.50%.'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['structuralSlTp', 'frictionAndMacroGate']),
    directive: 'Preserve the parent strategy\'s winning UTC session/regime core. Combine (1) tighter structural SL/TP R:R calibration strictly within contract bounds (1.2 <= slAtrMultiplier <= 3.5, 0.75 <= tp1R < tp2R < tp3R <= 5.0, accounting for locked 1.00R BE+2 pad and 1.30R->+0.50R mid-ratchet) with (2) dynamic spread-to-SL floor + HTF alignment engineered specifically to survive 2.0x friction stress and +/-1 score / bar-jitter perturbations across >= 3/4 folds with <= 4.50% DD.'
  })
]);

export const GEN3_CLASS_AWARE_DD_SCHEDULE = Object.freeze([
  Object.freeze({
    targetDimensions: Object.freeze(['archetypePruning', 'minLotRiskDiscipline']),
    directive: 'Preserve the Gen-2 parent\'s winning UTC session surcharge, CHOP/VOL regime gate, and anti-exhaustion band. (1) archetypePruning: Disable NY_CASH_ORB and LONDON_JUDASKISS completely (keep ONLY the cross-stride REGIME_CONFLUENCE alpha core). (2) minLotRiskDiscipline: Add a CLASS-AWARE dynamic 0.10-lot implied SL USD risk cap inside evaluateSnapshotWithDiagnostics right after buildPlanForInstrument using ONLY `inst.isIndex`, `inst.isGold`, `inst.isJpyPair`, `inst.pipSize`, `inst.lastClosedPrice` and `slDist = Math.abs(plan.entry - plan.stopLoss)`: cap `inst.isIndex` (`NAS100`) strictly at <= $90 (0.90% on $10k) and allow `inst.isGold` (`XAUUSD`) up to <= $155 implied 0.10-lot risk (NEVER apply a flat $95-$100 cap to Gold!). Emit NO volume/riskPercent overrides.'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['archetypePruning', 'frictionAndMacroGate']),
    directive: 'Preserve the Gen-2 parent\'s winning session surcharge, CHOP/VOL regime gate, and anti-exhaustion core. (1) archetypePruning: Disable NY_CASH_ORB and LONDON_JUDASKISS completely (preserve REGIME_CONFLUENCE core). (2) frictionAndMacroGate: Enforce dynamic `stopLossPips >= 18 * typicalSpreadPips` floor inside buildPlanForInstrument (widening/rejecting friction-doomed tight stops) PLUS add a structural class-level `inst.isForex` score surcharge (`+1` or `+2` to `effectiveMinScore` when `inst.isForex`) so high-PF XAUUSD leads while only wide-SL, high-confluence FX setups execute. NEVER hardcode FX pair blacklists or static symbol-direction locks.'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['minLotRiskDiscipline', 'frictionAndMacroGate']),
    directive: 'Preserve the Gen-2 parent\'s winning session surcharge, CHOP/VOL regime gate, and anti-exhaustion core. (1) minLotRiskDiscipline: Disable `inst.isIndex` (skip entries when `inst.isIndex` is true via class-level min-lot DD risk protection since NAS100 drives 72.5% of trough DD with negative R), AND allow `inst.isGold` (`XAUUSD`) up to <= $155 implied 0.10-lot SL risk (`slDist * 10 <= 155`). NEVER apply a flat $95-$100 cap to Gold! (2) frictionAndMacroGate: Enforce dynamic `stopLossPips >= 18 * typicalSpreadPips` floor PLUS stricter `inst.isForex` confluence (`+1` or `+2` score surcharge for `inst.isForex` + non-contradictory D1/H4 HTF alignment; NEVER hardcoded FX pair blacklists or static symbol-direction locks).'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['archetypePruning', 'structuralSlTp']),
    directive: 'Preserve the Gen-2 parent\'s winning session surcharge, CHOP/VOL regime gate, and anti-exhaustion core. (1) archetypePruning: Disable NY_CASH_ORB and LONDON_JUDASKISS completely AND cap `inst.isIndex` implied 0.10-lot SL risk <= $90 (allowing `inst.isGold` up to <= $155). (2) structuralSlTp: Calibrate structural SL/TP multipliers cleanly inside contract bounds (`1.2 <= slAtrMultiplier <= 3.5`, `0.75 <= tp1R < tp2R < tp3R <= 5.0`) specifically accounting for locked `MFE_BE_PAD_TRIGGER_R = 1.00R` (+2 ticks) and `INDIVISIBLE_MID_RATCHET_TRIGGER_R = 1.30R -> +0.50R` (use <= 12 focused hunks, e.g. editing DEFAULT_TP_MULTIPLIERS / buildPlanForInstrument rather than duplicating 14 hunks). MUST report `changedDimensions: ["archetypePruning", "structuralSlTp"]` (2 dimensions).'
  })
]);

export const GEN4_SHOCK_SHIELD_SCHEDULE = Object.freeze([
  Object.freeze({
    targetDimensions: Object.freeze(['volatilityShockCeiling']),
    directive: 'PRESERVE Gen-3 C2\'s proven REGIME_CONFLUENCE alpha core completely (do NOT modify entry indicators, session surcharges, FX surcharge, or anti-exhaustion rules). Add a single surgical, strictly STATIONARY `slPctOfPrice` shock ceiling inside `evaluateSnapshotWithDiagnostics` right after `buildPlanForInstrument`: compute `slPctOfPrice = Math.abs(Number(plan.entry) - Number(plan.stopLoss)) / Math.max(Math.abs(Number(plan.entry)), 1e-9)` and reject entries exceeding asset-class relative bounds (`inst.isGold`: `0.0068` [0.68%], `inst.isIndex`: `0.0060` [0.60%], `inst.isForex`: `0.0055` [0.55%]) with reason `VOLATILITY_SHOCK_SL_PCT_CAP`. FORBIDDEN: any hardcoded nominal dollar/pip/point stop cap! Use 1–2 minimal surgical patches only.'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['volatilityShockCeiling']),
    directive: 'PRESERVE Gen-3 C2\'s proven REGIME_CONFLUENCE alpha core completely (do NOT modify entry indicators, session surcharges, FX surcharge, or anti-exhaustion rules). Add a strictly STATIONARY ATR volatility-expansion & single-bar shock shield inside `evaluateSnapshotWithDiagnostics` right after `buildPlanForInstrument` using `inst.closedCandles` (closed bars only): compute short 14-bar mean True Range vs 100-bar baseline mean True Range (`atrVolRatio = shortTr14 / baseTr100`) AND latest closed bar range / `shortTr14` (`barShockRatio`). Reject entries during sudden volatility-expansion shocks when `atrVolRatio > 1.35` OR `barShockRatio > 2.5` (or `analysis.shockwave?.active`) with reason `VOLATILITY_SHOCK_EXPANSION_GATE`. FORBIDDEN: any hardcoded nominal dollar/pip/point stop cap! Use 1–2 minimal surgical patches only.'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['volatilityShockCeiling', 'regimeGate']),
    directive: 'PRESERVE Gen-3 C2\'s proven REGIME_CONFLUENCE alpha core (do NOT rewrite entry indicators or FX/session surcharges). Layer a combined strictly STATIONARY shock shield inside `evaluateSnapshotWithDiagnostics` right after `buildPlanForInstrument`: (1) conservative relative `slPctOfPrice = Math.abs(plan.entry - plan.stopLoss) / Math.max(Math.abs(plan.entry), 1e-9)` cap (`inst.isGold`: `0.0072`, `inst.isIndex`: `0.0062`, `inst.isForex`: `0.0058`), AND (2) ATR volatility-expansion regime gate computing short 14-bar mean True Range / 100-bar baseline mean True Range from `inst.closedCandles` (`atrVolRatio > 1.38` OR latest closed bar range / `shortTr14 > 2.6`) with reason `VOLATILITY_SHOCK_REGIME_SHIELD`. FORBIDDEN: any hardcoded nominal dollar/pip/point stop cap! Keep surgical patches minimal (1–3 hunks).'
  })
]);

export const GEN5_AE75_CLOSURE_SCHEDULE = Object.freeze([
  Object.freeze({
    targetDimensions: Object.freeze(['adaptiveRegimeClassifier']),
    directive: 'PRESERVE parent ae75eaa7\'s proven REGIME_CONFLUENCE alpha core and existing `VOLATILITY_SHOCK_SL_PCT_CAP` completely (do NOT alter entry indicators, FX surcharge, session surcharge, or SL/TP geometry). Empirical blinded OOS forensics on ae75eaa7 prove ALL alpha comes from expanding/trending volatility (`CLEAN_TREND`: 128 trades, +25.29R, PF 1.50; `VOLATILITY_SHOCK`: 38 trades, +14.53R, PF 2.17, 1.78% DD), while ALL drawdown (`FULL_IS` 2024-05-17 killswitch breach AND Fold-4 5.34% trough cluster!) comes from dead-volatility `COMPRESSED_BREAKOUT` (102 trades, -9.89R, PF 0.81, 7.34% DD, volPercentile 0.5–22.5!) and `MEAN_REVERT_CHOP` (9 trades, -2.08R, PF 0.50). Add a single stateless micro-adaptive regime gate inside `evaluateSnapshotWithDiagnostics` right after `buildPlanForInstrument` calling `toolkit.classifyAdaptiveRegime(inst.closedCandles)`: reject entries when `adaptive.regime === \'MEAN_REVERT_CHOP\'` OR (`adaptive.regime === \'COMPRESSED_BREAKOUT\'` && `(adaptive.volPercentile === null || adaptive.volPercentile <= 28 || (adaptive.volRatio !== null && adaptive.volRatio < 0.82))`) with reason `ADAPTIVE_DEAD_VOL_OR_CHOP_STAND_DOWN`. IMPORTANT: Do NOT block `CLEAN_TREND` or `VOLATILITY_SHOCK`! Use 1–2 minimal surgical hunks; zero nominal dollar/pip caps, zero weekday bans, zero symbol-direction locks.'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['volatilityShockCeiling']),
    directive: 'PRESERVE parent ae75eaa7\'s proven REGIME_CONFLUENCE alpha core completely. Empirical blinded forensics show ae75eaa7\'s `FULL_IS` breach and Fold-4 `5.34%` cluster are driven by BOTH dead low-volatility whipsaw compression (`volRatio < 0.82`) AND occasional wide-SL spikes (`slPctOfPrice > 0.0058` on Gold). Inside `evaluateSnapshotWithDiagnostics` right after `buildPlanForInstrument`, upgrade the strictly STATIONARY volatility envelope (`VOLATILITY_SHOCK_SL_PCT_CAP`): (1) slightly tighten the upper relative stop ceiling to `(inst.isGold ? 0.0060 : (inst.isIndex ? 0.0055 : (inst.isForex ? 0.0050 : 0.0068)))`, AND (2) compute stateless trailing short-14 vs baseline-100 True Range expansion ratio (`atrVolRatio`) from `inst.closedCandles` and reject dead-volatility compression entries where `atrVolRatio < 0.82` with reason `VOLATILITY_ENVELOPE_OUT_OF_BAND`. Preserve expanding-volatility trend entries (`atrVolRatio >= 0.82`)! Use 1–2 surgical hunks; zero nominal dollar/pip caps.'
  }),
  Object.freeze({
    targetDimensions: Object.freeze(['adaptiveRegimeClassifier', 'volatilityShockCeiling']),
    directive: 'PRESERVE parent ae75eaa7\'s proven REGIME_CONFLUENCE alpha core completely. Empirical blinded forensics prove `CLEAN_TREND` (+25.29R, PF 1.50) and `VOLATILITY_SHOCK` (+14.53R, PF 2.17) carry all alpha while `COMPRESSED_BREAKOUT` (-9.89R, 7.34% DD) and `MEAN_REVERT_CHOP` (-2.08R) drive both the `FULL_IS` 2024-05-17 killswitch breach and the Fold-4 5.34% trough cluster. Inside `evaluateSnapshotWithDiagnostics` right after `buildPlanForInstrument`, apply a focused 2-dimension stationary closure: (1) tighten the stationary `slPctOfPrice` cap slightly to `(inst.isGold ? 0.0061 : (inst.isIndex ? 0.0056 : (inst.isForex ? 0.0052 : 0.0070)))`, AND (2) call `toolkit.classifyAdaptiveRegime(inst.closedCandles)` and reject entries when `adaptive.regime === \'MEAN_REVERT_CHOP\'` OR `adaptive.regime === \'COMPRESSED_BREAKOUT\'` (preserving `CLEAN_TREND` and `VOLATILITY_SHOCK`, while keeping >= 150 OOS trades!) with reason `ADAPTIVE_REGIME_COMPRESSION_CHOP_BLOCK`. Keep to 1–2 minimal surgical hunks; zero nominal dollar/pip caps, zero weekday bans, zero symbol-direction locks.'
  })
]);

export function extractStrategyManifestMeta(sourceCode, fallbackId = 'strat_custom_parent', fallbackVer = '1.0.0') {
  const idMatch = String(sourceCode || '').match(/id\s*:\s*'((?:\\.|[^'\\])*)'/);
  const verMatch = String(sourceCode || '').match(/version\s*:\s*'((?:\\.|[^'\\])*)'/);
  const hypMatch = String(sourceCode || '').match(/hypothesis\s*:\s*'((?:\\.|[^'\\])*)'/);
  const id = idMatch ? idMatch[1].replace(/\\'/g, "'").trim() : fallbackId;
  const version = verMatch ? verMatch[1].replace(/\\'/g, "'").trim() : fallbackVer;
  return {
    id,
    version,
    strategyKey: `${id}@${version}`,
    hypothesis: hypMatch ? hypMatch[1].replace(/\\'/g, "'").trim() : ''
  };
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const getVal = (flag, fallback = null) => {
    const idx = argv.indexOf(flag);
    return idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith('--')
      ? argv[idx + 1]
      : fallback;
  };
  const hasFlag = (flag) => argv.includes(flag);

  const rawMax = Number(getVal('--max-candidates', '2'));
  const maxCandidates = Number.isFinite(rawMax) && rawMax >= 1
    ? Math.min(HARD_MAX_CANDIDATES_PER_RUN, Math.floor(rawMax))
    : 2;

  const fxH1Only = hasFlag('--fx-h1-only');
  const explicitCalPath = getVal('--baseline-calibration', null);
  const explicitForensicsPath = getVal('--parent-forensics', null) || getVal('--forensics', null);
  const parentStrategyPath = getVal('--parent-strategy', null);
  const hasMixedArtifacts = !fxH1Only && fs.existsSync(path.join(ROOT, 'data/baseline_3y_mixed_calibration.json'));

  return {
    provider: (getVal('--provider', 'auto') || 'auto').toLowerCase(),
    maxCandidates,
    registryMode: (getVal('--registry-mode', 'file') || 'file').toLowerCase(),
    registryPath: getVal('--registry-path', 'data/evolution_registry.json'),
    baselineCalibrationPath: explicitCalPath || (
      fxH1Only
        ? 'data/baseline_3y_fx_h1_calibration.json'
        : (hasMixedArtifacts ? 'data/baseline_3y_mixed_calibration.json' : 'data/baseline_3y_wfa_calibration.json')
    ),
    forensicsPath: explicitForensicsPath || (
      fxH1Only
        ? 'data/baseline_3y_fx_h1_forensics_blinded.json'
        : (hasMixedArtifacts ? 'data/baseline_3y_mixed_forensics_blinded.json' : 'data/baseline_3y_forensics_blinded.json')
    ),
    parentStrategyPath,
    parentForensicsPath: getVal('--parent-forensics', null),
    datasetPath: getVal('--dataset', null),
    stagingDir: getVal('--staging-dir', null),
    fxH1Only,
    forceDiversity: hasFlag('--no-diversity') ? false : (hasFlag('--force-diversity') ? true : null),
    diversityMode: getVal('--diversity-mode', parentStrategyPath ? 'dd-compression' : 'default'),
    noTelegram: hasFlag('--no-telegram'),
    stageOnly: hasFlag('--stage-only'),
    dryRun: hasFlag('--dry-run'),
    screeningStride: Math.max(1, Number(getVal('--screening-stride', '2')) || 2),
    workerConcurrency: Math.min(4, Math.max(2, os.cpus().length - 1))
  };
}

export function autoResolveLatestDatasetPath(rootDir = ROOT, { fxH1Only = false } = {}) {
  const dataDir = path.join(rootDir, 'data');
  if (!fs.existsSync(dataDir)) return null;
  const mixedPath = path.join(dataDir, 'mt5_history_3y_mixed.json');
  if (!fxH1Only && fs.existsSync(mixedPath)) {
    return mixedPath;
  }
  const candidates = fs.readdirSync(dataDir)
    .filter((f) => /^mt5_history_.*\.json$/i.test(f))
    .map((f) => {
      const full = path.join(dataDir, f);
      return { full, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.length ? candidates[0].full : null;
}

export function resolveProviderConfig(requestedProvider = 'auto') {
  const deepseekKey = (process.env.DEEPSEEK_API_KEY || process.env.DEEPSEEK_AUTH_KEY || '').trim();
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (requestedProvider === 'mock') {
    return { provider: 'mock', model: 'deterministic-mock-v1', apiKey: null };
  }

  if (requestedProvider === 'deepseek') {
    if (!deepseekKey) {
      throw new Error('MISSING_PROVIDER_KEY: DEEPSEEK_API_KEY is not set in .env (use --provider mock for offline runs)');
    }
    const baseUrl = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
    const model = (process.env.DEEPSEEK_MODEL || 'deepseek-chat').trim();
    return { provider: 'deepseek', model, apiKey: deepseekKey, baseUrl };
  }

  if (requestedProvider === 'gemini') {
    if (!geminiKey) {
      throw new Error('MISSING_PROVIDER_KEY: GEMINI_API_KEY is not set in .env (use --provider mock for offline runs)');
    }
    const model = (process.env.GEMINI_EVOLUTION_MODEL || 'gemini-2.5-flash').trim();
    return { provider: 'gemini', model, apiKey: geminiKey };
  }

  // Auto-detect configured provider (prefer DeepSeek if configured, else Gemini)
  if (deepseekKey) {
    const baseUrl = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
    const model = (process.env.DEEPSEEK_MODEL || 'deepseek-chat').trim();
    return { provider: 'deepseek', model, apiKey: deepseekKey, baseUrl };
  }
  if (geminiKey) {
    const model = (process.env.GEMINI_EVOLUTION_MODEL || 'gemini-2.5-flash').trim();
    return { provider: 'gemini', model, apiKey: geminiKey };
  }

  throw new Error(
    'MISSING_PROVIDER_KEY: Neither DEEPSEEK_API_KEY nor GEMINI_API_KEY is configured in environment. ' +
    'Set one in .env or pass --provider mock for offline verification.'
  );
}

/**
 * Builds the concrete LLM client adapter (`mock`, `deepseek`, or `gemini`)
 * with explicit HTTP timeouts and token/latency telemetry tracking.
 */
export function createEvolutionLlmAdapter(providerConfig, { candidateIndex = 1, telemetrySink = null, parentStrategySource = '' } = {}) {
  const { provider, model, apiKey, baseUrl } = providerConfig;

  if (provider === 'mock') {
    return async ({ attempt }) => {
      const t0 = Date.now();
      const suffix = `${Date.now().toString(36)}_${candidateIndex}`;
      const chop48Target = `  if (!hasSessionArchetypeTrigger && (analysis.choppiness?.isChoppy || Number(analysis.choppiness?.value) > 48.0)) {`;
      const chop61Target = `  if (!hasSessionArchetypeTrigger && (analysis.choppiness?.isChoppy || Number(analysis.choppiness?.value) > 61.8)) {`;
      const planGuardTarget = `    if (!plan) {\n      diagnosticsBySymbol[sym] = {\n        symbol: sym,`;
      const hasChop48 = parentStrategySource && parentStrategySource.includes(chop48Target);
      const hasChop61 = parentStrategySource && parentStrategySource.includes(chop61Target);

      let payload;
      if (hasChop48 || hasChop61) {
        const chopPatch = hasChop48
          ? {
            target: chop48Target,
            replacement: `  if (!hasSessionArchetypeTrigger && (analysis.choppiness?.isChoppy || Number(analysis.choppiness?.value) > 42.0)) {`
          }
          : {
            target: chop61Target,
            replacement: `  if (!hasSessionArchetypeTrigger && (analysis.choppiness?.isChoppy || Number(analysis.choppiness?.value) > 44.0)) {`
          };
        payload = {
          candidateId: `strat_mock_structural_${suffix}`,
          version: `1.2.${candidateIndex}`,
          hypothesis: 'Tighten CHOP trend regime gate and prune borderline/exhausted score extremes to compress worst-fold drawdown.',
          changedDimensions: ['regimeGate', 'antiExhaustionBand'],
          mutationSummary: 'Tightened CHOP ceiling inside evaluateConfluenceRules and pruned exhausted score >= 9 entries.',
          patches: [
            chopPatch,
            {
              target: `  const buyThreshold = (htfBias === 'BEARISH' && htfStrong && !hasSweep) ? minScore + 2 : minScore;\n  const sellThreshold = (htfBias === 'BULLISH' && htfStrong && !hasSweep) ? minScore + 2 : minScore;`,
              replacement: `  const buyThreshold = ((htfBias === 'BEARISH' && htfStrong && !hasSweep) ? minScore + 2 : minScore) + 1;\n  const sellThreshold = ((htfBias === 'BULLISH' && htfStrong && !hasSweep) ? minScore + 2 : minScore) + 1;\n  if (!hasSessionArchetypeTrigger && Math.abs(totalScore) >= 9) {\n    return { aligned: false, direction: null, reason: 'EXHAUSTION_BAND_CAP', detail: 'Pruned exhausted score >= 9', scores, minScore };\n  }`
            }
          ]
        };
      } else {
        payload = {
          candidateId: `strat_mock_gen3_class_dd_${suffix}`,
          version: `1.3.${candidateIndex}`,
          hypothesis: 'Disable negative-expectancy session archetypes and enforce class-aware 0.10-lot SL risk cap (isIndex <= $90, isGold <= $155) to compress worst-fold DD without amputating Gold.',
          changedDimensions: ['archetypePruning', 'minLotRiskDiscipline'],
          mutationSummary: 'Pruned NY_CASH_ORB/LONDON_JUDASKISS and capped isIndex <= $90 / isGold <= $155 implied 0.10-lot SL risk.',
          patches: [
            {
              target: planGuardTarget,
              replacement: `    const slDistGen3 = plan ? Math.abs(Number(plan.entry) - Number(plan.stopLoss)) : 0;\n    const isPrunedArchGen3 = plan && (plan.strategyArchetype === 'NY_CASH_ORB' || plan.strategyArchetype === 'LONDON_JUDASKISS');\n    const isMinLotCapBreachGen3 = plan && ((inst.isIndex && slDistGen3 * 2 > 90) || (inst.isGold && slDistGen3 * 10 > 155));\n    if (!plan || isPrunedArchGen3 || isMinLotCapBreachGen3) {\n      diagnosticsBySymbol[sym] = {\n        symbol: sym,`
            }
          ]
        };
      }
      if (telemetrySink) {
        telemetrySink.push({
          provider: 'mock',
          model,
          attempt,
          elapsedMs: Date.now() - t0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          estCostUsd: 0
        });
      }
      return JSON.stringify(payload);
    };
  }

  if (provider === 'deepseek') {
    return async ({ systemPrompt, userPrompt, attempt }) => {
      const t0 = Date.now();
      const endpointUrl = `${baseUrl}/chat/completions`;
      const body = {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        max_tokens: 4096,
        stream: false
      };
      if (model !== 'deepseek-reasoner') {
        body.temperature = 0.35;
        body.response_format = { type: 'json_object' };
      }

      const response = await axios.post(endpointUrl, body, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        timeout: DEFAULT_HTTP_TIMEOUT_MS,
        validateStatus: () => true
      });
      const elapsedMs = Date.now() - t0;

      if (response.status !== 200) {
        const detail = typeof response.data === 'object'
          ? (response.data?.error?.message || JSON.stringify(response.data).slice(0, 250))
          : String(response.data).slice(0, 250);
        throw new Error(`DEEPSEEK_HTTP_${response.status}: ${detail}`);
      }

      const content = response.data?.choices?.[0]?.message?.content || '';
      const usage = response.data?.usage || {};
      const promptTokens = Number(usage.prompt_tokens || 0);
      const completionTokens = Number(usage.completion_tokens || 0);
      const cacheHitTokens = Number(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0);
      const cacheMissTokens = Math.max(0, promptTokens - cacheHitTokens);
      // DeepSeek V3 approximate pricing ($0.27/1M miss, $0.07/1M hit, $1.10/1M output)
      const estCostUsd = Math.round(((cacheMissTokens * 0.27 + cacheHitTokens * 0.07 + completionTokens * 1.10) / 1e6) * 100000) / 100000;

      if (telemetrySink) {
        telemetrySink.push({
          provider: 'deepseek',
          model,
          attempt,
          elapsedMs,
          promptTokens,
          completionTokens,
          cacheHitTokens,
          totalTokens: Number(usage.total_tokens || (promptTokens + completionTokens)),
          estCostUsd
        });
      }
      return content;
    };
  }

  if (provider === 'gemini') {
    return async ({ systemPrompt, userPrompt, attempt }) => {
      const t0 = Date.now();
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const body = {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.35,
          maxOutputTokens: 4096,
          responseMimeType: 'application/json'
        }
      };

      const response = await axios.post(apiUrl, body, {
        headers: { 'Content-Type': 'application/json' },
        timeout: DEFAULT_HTTP_TIMEOUT_MS,
        validateStatus: () => true
      });
      const elapsedMs = Date.now() - t0;

      if (response.status !== 200) {
        const detail = JSON.stringify(response.data).slice(0, 250);
        throw new Error(`GEMINI_HTTP_${response.status}: ${detail}`);
      }

      const text = response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const meta = response.data?.usageMetadata || {};
      const promptTokens = Number(meta.promptTokenCount || 0);
      const completionTokens = Number(meta.candidatesTokenCount || 0);
      if (telemetrySink) {
        telemetrySink.push({
          provider: 'gemini',
          model,
          attempt,
          elapsedMs,
          promptTokens,
          completionTokens,
          totalTokens: Number(meta.totalTokenCount || (promptTokens + completionTokens)),
          estCostUsd: null
        });
      }
      return text;
    };
  }

  throw new Error(`UNSUPPORTED_PROVIDER: ${provider}`);
}

/**
 * Executes a full controlled Phase 4B Evolution Cycle programmatically or via CLI.
 */
export async function runEvolutionCycle(cliOpts = {}) {
  const fxH1OnlyFlag = Boolean(cliOpts.fxH1Only);
  const hasMixedDefault = !fxH1OnlyFlag && fs.existsSync(path.join(ROOT, 'data/baseline_3y_mixed_calibration.json'));
  const cfg = {
    provider: 'auto',
    maxCandidates: 2,
    registryMode: 'file',
    registryPath: 'data/evolution_registry.json',
    baselineCalibrationPath: fxH1OnlyFlag
      ? 'data/baseline_3y_fx_h1_calibration.json'
      : (hasMixedDefault ? 'data/baseline_3y_mixed_calibration.json' : 'data/baseline_3y_wfa_calibration.json'),
    forensicsPath: fxH1OnlyFlag
      ? 'data/baseline_3y_fx_h1_forensics_blinded.json'
      : (hasMixedDefault ? 'data/baseline_3y_mixed_forensics_blinded.json' : 'data/baseline_3y_forensics_blinded.json'),
    parentStrategyPath: null,
    parentForensicsPath: null,
    datasetPath: null,
    stagingDir: null,
    fxH1Only: false,
    forceDiversity: null,
    diversityMode: cliOpts.parentStrategyPath ? 'dd-compression' : 'default',
    noTelegram: false,
    stageOnly: false,
    dryRun: false,
    screeningStride: 2,
    workerConcurrency: Math.min(4, Math.max(2, os.cpus().length - 1)),
    silent: false,
    ...cliOpts
  };
  cfg.maxCandidates = Math.max(1, Math.min(HARD_MAX_CANDIDATES_PER_RUN, Math.floor(Number(cfg.maxCandidates) || 2)));

  const log = (...a) => { if (!cfg.silent) console.log(...a); };

  // 1. Resolve provider (fail fast if live keys missing unless --provider mock)
  const providerConfig = resolveProviderConfig(cfg.provider);

  // 2. Resolve & load baseline calibration + active parent strategy + blinded forensics + 3-year dataset
  const baselineCalAbs = path.resolve(ROOT, cfg.baselineCalibrationPath);
  if (!fs.existsSync(baselineCalAbs)) {
    throw new Error(`BASELINE_CALIBRATION_NOT_FOUND: ${baselineCalAbs}`);
  }
  const baselineArtifact = JSON.parse(fs.readFileSync(baselineCalAbs, 'utf8'));
  const baselineReport = baselineArtifact.baselineReport;
  const holdoutStartIso = baselineReport?.config?.holdoutStartIso || null;

  const parentBaselinePath = path.join(ROOT, 'src/strategies/baseline/regimeAdaptive2026.strategy.js');
  const activeParentAbs = cfg.parentStrategyPath
    ? path.resolve(ROOT, cfg.parentStrategyPath)
    : parentBaselinePath;
  if (!fs.existsSync(activeParentAbs)) {
    throw new Error(`PARENT_STRATEGY_NOT_FOUND: ${activeParentAbs}`);
  }
  const isCustomParent = path.resolve(activeParentAbs) !== path.resolve(parentBaselinePath);
  const parentStrategySource = fs.readFileSync(activeParentAbs, 'utf8');
  const parentSha256 = computeSourceSha256(parentStrategySource);
  const parentMeta = isCustomParent
    ? extractStrategyManifestMeta(parentStrategySource)
    : { id: 'strat_regime_adaptive_2026', version: '1.0.0', strategyKey: BASELINE_MIRROR_KEY, hypothesis: '' };

  let blindedForensicDigest = null;
  let forensicsLoadedPath = null;
  const effectiveForensicsRel = cfg.parentForensicsPath || cfg.forensicsPath;
  if (effectiveForensicsRel) {
    const candidateForensicsAbs = path.resolve(ROOT, effectiveForensicsRel);
    const fallbackForensicsAbs = path.resolve(ROOT, 'data/baseline_3y_forensics_blinded.json');
    const resolvedForensics = fs.existsSync(candidateForensicsAbs)
      ? candidateForensicsAbs
      : (fs.existsSync(fallbackForensicsAbs) ? fallbackForensicsAbs : null);
    if (resolvedForensics) {
      const rawForensics = JSON.parse(fs.readFileSync(resolvedForensics, 'utf8'));
      blindedForensicDigest = buildBlindedForensicDigest(rawForensics, { holdoutStartIso });
      assertNoHoldoutLeakage(blindedForensicDigest, { holdoutStartIso });
      forensicsLoadedPath = resolvedForensics;
    }
  }

  const datasetAbs = cfg.datasetPath
    ? path.resolve(ROOT, cfg.datasetPath)
    : autoResolveLatestDatasetPath(ROOT, { fxH1Only: cfg.fxH1Only });
  if (!datasetAbs || !fs.existsSync(datasetAbs)) {
    throw new Error('DATASET_NOT_FOUND: pass --dataset <path> or export data/mt5_history_3y_h1.json first');
  }
  const rawDataset = JSON.parse(fs.readFileSync(datasetAbs, 'utf8'));

  // 3. Initialize Strategy Registry (never write live Firestore in --dry-run mode!)
  const effectiveRegistryMode = (cfg.dryRun && cfg.registryMode === 'firestore') ? 'memory' : cfg.registryMode;
  const registryFileAbs = path.resolve(ROOT, cfg.registryPath);
  const registry = createStrategyRegistry({
    mode: effectiveRegistryMode,
    filePath: effectiveRegistryMode === 'file' ? registryFileAbs : null
  });
  if (effectiveRegistryMode === 'firestore') {
    await registry.hydrateFromFirestoreIfNeeded();
  }
  // Ensure read-only Baseline Shadow Mirror occupies Slot 1 of 3 (Generation 0)
  await ensureBaselineShadowMirror(registry, { baselinePath: parentBaselinePath });

  // Ensure custom parent strategy is registered as an ancestor in the lineage ledger
  // Match existing registry record by exact SHA-256 first (handles nonce-renamed staging files cleanly)
  let parentGeneration = 0;
  let parentStrategyId = BASELINE_MIRROR_KEY;
  if (isCustomParent) {
    const shaMatchedParent = registry.listStrategies().find((r) => r.sha256 === parentSha256);
    const resolvedSeedKey = shaMatchedParent ? shaMatchedParent.strategyKey : parentMeta.strategyKey;
    const seededParent = await registerSeedCandidateIfAbsent(registry, {
      strategyId: resolvedSeedKey,
      sourcePath: activeParentAbs,
      sourceCode: parentStrategySource,
      sha256: parentSha256,
      status: 'REJECTED_STAGE2_ABSOLUTE_FLOOR',
      changedDimensions: ['sessionVolatilityGate', 'regimeGate'],
      hypothesis: parentMeta.hypothesis || `Seeded parent ancestor ${resolvedSeedKey} for multi-generation evolution.`,
      parentStrategyId: BASELINE_MIRROR_KEY,
      createdBy: 'LLM_SEED'
    });
    parentStrategyId = seededParent.strategyKey;
    parentGeneration = Number.isInteger(seededParent.generation) ? seededParent.generation : 1;
  }

  const stagingDirAbs = cfg.stagingDir ? path.resolve(ROOT, cfg.stagingDir) : STAGING_DIR;

  log('================================================================================');
  log('🧬 PHASE 4D MULTI-GENERATION STRUCTURAL EVOLUTION CYCLE (ZERO-TRUST • BLINDED)');
  log('================================================================================');
  log(`🤖 Provider     : ${providerConfig.provider} (${providerConfig.model}) | Dry-Run: ${cfg.dryRun}`);
  log(`🧬 Parent       : ${parentStrategyId} (Gen ${parentGeneration}, SHA256 ${parentSha256.slice(0, 12)}..., ${path.relative(ROOT, activeParentAbs)})`);
  log(`📂 Dataset      : ${path.relative(ROOT, datasetAbs)} (${rawDataset.timeframe || 'H1'}, ${Object.keys(rawDataset.candlesBySymbol || {}).length} raw symbols) | Universe: ${cfg.fxH1Only ? 'FX-H1-ONLY (9 pairs; XAUUSD & NAS100 excluded)' : 'FULL / MIXED'}`);
  log(`📊 Baseline Cal : ${path.relative(ROOT, baselineCalAbs)} (OOS PF ${baselineReport.combinedOos?.profitFactor}, NetR ${baselineReport.combinedOos?.netR}R)`);
  log(`🔬 Forensics    : ${forensicsLoadedPath ? `${path.relative(ROOT, forensicsLoadedPath)} (Blinded Digest INJECTED, Holdout Firewall PASS)` : 'none'}`);
  log(`📚 Registry     : mode=${effectiveRegistryMode}${effectiveRegistryMode === 'file' ? ` (${path.relative(ROOT, registryFileAbs)})` : ''}`);
  log(`🎯 Budget/Slots : Holdout ${registry.getHoldoutBudgetStatus().remaining}/${registry.getHoldoutBudgetStatus().limit} remaining | Shadow slots ${registry.getShadowSlotUsage().activeTotal}/${registry.getShadowSlotUsage().maxConcurrentShadow} (Mirror=${registry.getShadowSlotUsage().mirrorCount})`);
  log(`🔢 Candidates   : up to ${cfg.maxCandidates} (hard cap ${HARD_MAX_CANDIDATES_PER_RUN}) | DiversityMode: ${cfg.diversityMode}\n`);

  const wfaOptions = {
    folds: 4,
    embargoBars: 160,
    holdoutRatio: 0.20,
    warmupBars: 220,
    alreadyUtc: false,
    enforceTradingHours: true,
    workerConcurrency: cfg.workerConcurrency,
    sandboxTimeoutMs: 500,
    ...(cfg.fxH1Only ? { fxH1Only: true, excludeSymbols: FX_H1_ONLY_EXCLUDE_SYMBOLS } : {})
  };

  const results = [];

  for (let i = 1; i <= cfg.maxCandidates; i++) {
    log(`────────────────────────── Candidate #${i} / ${cfg.maxCandidates} ──────────────────────────`);
    const llmCalls = [];

    // 1. Build strictly blinded telemetry + opaque history & enforce Holdout Firewall BEFORE LLM call
    const llmVisibleHistory = registry.getLlmVisibleHistory({ limit: 8 });
    const blindedTelemetry = sanitizeReportForLlmCritique(baselineReport, {
      holdoutStartIso,
      realTickSpreadStats: rawDataset.realTickSpreadStats || baselineArtifact.realTickSpreadStats || {},
      llmVisibleHistory
    });
    assertNoHoldoutLeakage(blindedTelemetry, { holdoutStartIso });

    // 2. Invoke LLM provider adapter with bounded self-repair (maxRepairAttempts = 2)
    //    Enable forced hypothesis diversity on multi-candidate live LLM batches!
    const useForcedDiversity = cfg.forceDiversity !== null && cfg.forceDiversity !== undefined
      ? Boolean(cfg.forceDiversity)
      : (providerConfig.provider !== 'mock' && cfg.maxCandidates >= 2);
    const activeSchedule = cfg.diversityMode === 'gen5-ae75-closure'
      ? GEN5_AE75_CLOSURE_SCHEDULE
      : (cfg.diversityMode === 'gen4-shock-shield'
        ? GEN4_SHOCK_SHIELD_SCHEDULE
        : (cfg.diversityMode === 'gen3-dd-compression'
          ? GEN3_CLASS_AWARE_DD_SCHEDULE
          : (cfg.diversityMode === 'dd-compression'
            ? DD_COMPRESSION_DIVERSITY_SCHEDULE
            : DEFAULT_DIVERSITY_SCHEDULE)));
    const diversitySlot = useForcedDiversity
      ? activeSchedule[(i - 1) % activeSchedule.length]
      : null;

    if (diversitySlot) {
      log(`🎯 Diversity    : Forced targetDimensions=${JSON.stringify(diversitySlot.targetDimensions)}`);
    }

    const llmClient = createEvolutionLlmAdapter(providerConfig, {
      candidateIndex: i,
      telemetrySink: llmCalls,
      parentStrategySource
    });

    let generated;
    try {
      generated = await generateStagedCandidate({
        llmClient,
        parentSource: parentStrategySource,
        parentStrategyId,
        generation: parentGeneration,
        blindedTelemetry,
        parentForensicsDigest: blindedForensicDigest,
        forcedTargetDimensions: diversitySlot ? diversitySlot.targetDimensions : null,
        diversityDirective: diversitySlot ? diversitySlot.directive : null,
        holdoutStartIso,
        stagingDir: stagingDirAbs,
        maxRepairAttempts: 2
      });
    } catch (genErr) {
      log(`❌ Generation failed: ${genErr.message}`);
      results.push({
        index: i,
        generated: false,
        error: genErr.message,
        llmCalls
      });
      continue;
    }

    // Ensure unique candidateId@version so consecutive LLM drafts never overwrite prior staged files/records
    let uniqueCandidateId = generated.candidateId;
    let uniqueVersion = generated.version;
    let uniqueStagingPath = generated.stagingFilePath;
    if (registry.getStrategy(`${uniqueCandidateId}@${uniqueVersion}`)) {
      const nonce = `${Date.now().toString(36).slice(-4)}_c${i}`;
      uniqueCandidateId = `${generated.candidateId}_${nonce}`;
      const newPath = path.join(path.dirname(generated.stagingFilePath), `${uniqueCandidateId}_v${uniqueVersion}.strategy.js`);
      fs.renameSync(generated.stagingFilePath, newPath);
      uniqueStagingPath = newPath;
    }

    const sha256 = computeSourceSha256(generated.candidateSource);
    const totalTokens = llmCalls.reduce((s, c) => s + (c.totalTokens || 0), 0);
    const totalLlmMs = llmCalls.reduce((s, c) => s + (c.elapsedMs || 0), 0);
    const totalEstCostUsd = Math.round(llmCalls.reduce((s, c) => s + (c.estCostUsd || 0), 0) * 100000) / 100000;

    log(`📝 Candidate    : ${uniqueCandidateId}@${uniqueVersion} (SHA256: ${sha256.slice(0, 12)}...)`);
    log(`💡 Hypothesis   : ${generated.hypothesis}`);
    log(`🔧 Dimensions   : [${generated.changedDimensions.join(', ')}]`);
    log(`🧪 Mutation     : ${generated.mutationSummary}`);
    log(`📁 Staged File  : ${path.relative(ROOT, uniqueStagingPath)}`);
    log(`🔐 AST & Repair : PASS (${generated.astStats?.bytes} bytes, ${generated.astStats?.nodeCount} nodes, depth ${generated.astStats?.maxDepth}) | Attempts=${generated.attempts} | LLM ${totalLlmMs}ms (${totalTokens} tok, ~$${totalEstCostUsd})`);

    // Optional --stage-only mode: register validated Gen-4 candidate with full lineage
    // without running default $10k/0.10 Stage-1 screening (for dual-scenario stride=1 gates)
    if (cfg.stageOnly) {
      const stagedRec = await registry.registerCandidate({
        id: uniqueCandidateId,
        version: uniqueVersion,
        parentVersionId: parentStrategyId,
        parentStrategyId,
        parentSha256,
        generation: parentGeneration + 1,
        stagingFilePath: uniqueStagingPath,
        sourceCode: generated.candidateSource,
        hypothesis: generated.hypothesis,
        changedDimensions: generated.changedDimensions,
        mutationSummary: generated.mutationSummary,
        createdBy: `LLM_${providerConfig.provider.toUpperCase()}`
      });
      log(`📦 Stage-Only   : Registered ${stagedRec.strategyKey} (Gen ${stagedRec.generation}) | Lineage=${stagedRec.lineagePath.join(' -> ')}`);
      results.push({
        index: i,
        generated: true,
        strategyKey: stagedRec.strategyKey,
        parentStrategyId: stagedRec.parentStrategyId,
        parentSha256: stagedRec.parentSha256,
        generation: stagedRec.generation,
        lineagePath: stagedRec.lineagePath,
        sha256,
        hypothesis: generated.hypothesis,
        changedDimensions: generated.changedDimensions,
        mutationSummary: generated.mutationSummary,
        stagingFilePath: uniqueStagingPath,
        attempts: generated.attempts,
        llmCalls,
        validationSeconds: 0,
        stageReached: 'STAGE_0_STAGED',
        finalState: 'STAGED',
        holdoutEvaluated: false,
        holdoutBudgetRemaining: registry.getHoldoutBudgetStatus().remaining,
        stage1Oos: null,
        stage2Oos: null,
        reasons: [],
        telegramDigest: null
      });
      continue;
    }

    // 3. Run 3-Stage Funnel (Stage 1 stride=2 -> Stage 2 stride=1 + Absolute Floors -> Stage 3 Sealed Holdout)
    const tVal0 = Date.now();
    const outcome = await validateAndStageCandidate({
      candidateId: uniqueCandidateId,
      version: uniqueVersion,
      parentVersionId: parentStrategyId,
      parentStrategyId,
      parentSha256,
      generation: parentGeneration + 1,
      stagingFilePath: uniqueStagingPath,
      candidateSource: generated.candidateSource,
      hypothesis: generated.hypothesis,
      changedDimensions: generated.changedDimensions,
      mutationSummary: generated.mutationSummary,
      createdBy: `LLM_${providerConfig.provider.toUpperCase()}`,
      baselineReport,
      candlesBySymbol: rawDataset,
      realTickSpreadStats: rawDataset.realTickSpreadStats || {},
      registry,
      wfaOptions,
      screeningStride: cfg.screeningStride
    });
    const valSec = Math.round(((Date.now() - tVal0) / 1000) * 100) / 100;
    const budgetNow = registry.getHoldoutBudgetStatus();

    const s1Oos = outcome.stage1Judge?.comparison?.oos?.candidate || null;
    const s1Deltas = outcome.stage1Judge?.comparison?.oos?.deltas || null;
    const s2Oos = outcome.stage2Judge?.comparison?.oos?.candidate || null;
    const s2Deltas = outcome.stage2Judge?.comparison?.oos?.deltas || null;
    log(`⏱️  Validation   : ${valSec}s | Stage Reached: ${outcome.stageReached} | Final State: ${outcome.finalState}`);
    if (s1Oos) {
      log(`   • Stage 1 (stride=${cfg.screeningStride}) OOS: ${s1Oos.totalTrades} trades | ExpR ${s1Oos.expectancyR}R | NetR ${s1Oos.netR}R | PF ${s1Oos.profitFactor} | MaxDD ${s1Oos.maxDrawdownPct}% | Score ${s1Oos.riskAdjustedScore} (Δ${s1Deltas?.riskAdjustedScore ?? '?'}) | Verdict=${outcome.stage1Judge.verdict}`);
    }
    if (outcome.stage2Judge && outcome.stage2Judge !== outcome.stage1Judge && s2Oos) {
      log(`   • Stage 2 (stride=1) OOS: ${s2Oos.totalTrades} trades | ExpR ${s2Oos.expectancyR}R | NetR ${s2Oos.netR}R | PF ${s2Oos.profitFactor} | MaxDD ${s2Oos.maxDrawdownPct}% | Score ${s2Oos.riskAdjustedScore} (Δ${s2Deltas?.riskAdjustedScore ?? '?'}) | Verdict=${outcome.stage2Judge.verdict}`);
    }
    if (outcome.reasons?.length) {
      log(`   • Rejection Reasons: ${outcome.reasons.slice(0, 4).join(' | ')}`);
    }
    log(`   • Holdout Evaluated: ${outcome.holdoutEvaluated} | Holdout Budget Remaining: ${budgetNow.remaining}/${budgetNow.limit}`);

    if (outcome.telegramDigest && !cfg.noTelegram) {
      log('\n📨 [DRY-RUN / ADMIN TELEGRAM DIGEST PREVIEW]:');
      log(outcome.telegramDigest);
    }

    const regEntry = registry.getStrategy(outcome.strategyKey);
    results.push({
      index: i,
      generated: true,
      strategyKey: outcome.strategyKey,
      parentStrategyId: regEntry?.parentStrategyId ?? parentStrategyId,
      parentSha256: regEntry?.parentSha256 ?? parentSha256,
      generation: regEntry?.generation ?? (parentGeneration + 1),
      lineagePath: regEntry?.lineagePath || null,
      sha256,
      hypothesis: generated.hypothesis,
      changedDimensions: generated.changedDimensions,
      mutationSummary: generated.mutationSummary,
      stagingFilePath: uniqueStagingPath,
      attempts: generated.attempts,
      llmCalls,
      validationSeconds: valSec,
      stageReached: outcome.stageReached,
      finalState: outcome.finalState,
      holdoutEvaluated: outcome.holdoutEvaluated,
      holdoutBudgetRemaining: budgetNow.remaining,
      stage1Oos: s1Oos,
      stage2Oos: s2Oos,
      reasons: outcome.reasons || [],
      telegramDigest: outcome.telegramDigest || null
    });
  }

  const finalBudget = registry.getHoldoutBudgetStatus();
  const finalSlots = registry.getShadowSlotUsage();
  log('\n================================================================================');
  log(`🏁 EVOLUTION CYCLE COMPLETE | Evaluated=${results.length} | Holdout Budget=${finalBudget.remaining}/${finalBudget.limit} | Active Shadow=${finalSlots.activeTotal}/${finalSlots.maxConcurrentShadow}`);
  log('================================================================================');

  return Object.freeze({
    provider: providerConfig.provider,
    model: providerConfig.model,
    dryRun: cfg.dryRun,
    registryMode: effectiveRegistryMode,
    datasetPath: datasetAbs,
    parentStrategyId,
    parentSha256,
    parentGeneration,
    holdoutBudget: finalBudget,
    shadowSlots: finalSlots,
    results
  });
}

// Run directly when invoked from CLI
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  runEvolutionCycle(args).catch((err) => {
    console.error(`\n❌ [Phase4B Evolution CLI] ${err.message}`);
    process.exit(1);
  });
}
