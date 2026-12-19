/**
 * ============================================================================
 * llmStrategyGenerator.js — Zero-Trust LLM Critique & Staging Generator (Phase 4A)
 * ============================================================================
 * Generates candidate strategy modules from Holdout-blinded telemetry strictly
 * into the isolated staging folder (`src/strategies/staging/`).
 *
 * Non-Negotiable Phase 4A Guardrails Enforced:
 *   1. Holdout Blinding: Runs `assertNoHoldoutLeakage()` on both the telemetry
 *      object AND the rendered prompt text before calling any LLM provider.
 *   2. Explicit Locked SCALE_OUT_POLICY Awareness: System prompt explicitly
 *      documents `MFE_BE_PAD_TRIGGER_R = 1.00R` (+2 ticks) and
 *      `INDIVISIBLE_MID_RATCHET_TRIGGER_R = 1.30R` (+0.50R), warning that
 *      setting `tp1R > 1.00R` still triggers BE at 1.00R before TP1.
 *   3. Structural Sanity Bounds: Enforces `0.75 <= tp1R < tp2R < tp3R <= 5.0`
 *      and `1.2 <= slAtrMultiplier <= 3.5` (and `maxSlAtrMultiplier <= 4.0`)
 *      via Acorn AST inspection before writing any staged file.
 *   4. Focused Mutation Discipline: Requires 1 falsifiable hypothesis and
 *      1–2 `changedDimensions` per cycle.
 *   5. Isolated Staging Path: Writes ONLY inside `src/strategies/staging/`
 *      with strict path-traversal rejection; NEVER modifies `baseline/`.
 *   6. Bounded Self-Repair: Up to `maxRepairAttempts = 2` retries if AST or
 *      structural bounds fail (never fed Holdout failure reasons).
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';

import { HARD_RISK_CONSTITUTION } from '../core/riskKernel.js';
import { verifyStrategySourceAst, AST_GATE_LIMITS } from '../validation/astSecurityGate.js';
import { assertNoHoldoutLeakage } from './telemetryCollector.js';
import { MAX_MUTATION_DIMENSIONS } from './strategyRegistry.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../..');

export const STAGING_DIR = path.join(PROJECT_ROOT, 'src', 'strategies', 'staging');
export const BASELINE_DIR = path.join(PROJECT_ROOT, 'src', 'strategies', 'baseline');

export const STRUCTURAL_BOUNDS = Object.freeze({
  MIN_TP1_R: 0.75,
  MAX_TP3_R: 5.0,
  MIN_SL_ATR_MULT: 1.2,
  MAX_SL_ATR_MULT: 3.5,
  MAX_SL_ATR_CEILING: 4.0,
  RR_TOLERANCE: 0.01
});

export const MAX_SURGICAL_PATCH_HUNKS = 12;

export const STRUCTURAL_MUTATION_CLASSES = Object.freeze({
  regimeGate: 'Tighten CHOP ceiling (e.g. 38.2–48.0), require CHOP trend OR VOL_RATIO < 0.85 compression base, and filter ADX 20–25 whipsaw dead-zone inside evaluateConfluenceRules/evaluateSnapshot.',
  antiExhaustionBand: 'Prune borderline MARGIN_0 / SCORE_5 noise AND cap/penalize late-trend exhaustion (SCORE >= 9 / MARGIN >= 3 or excessive ATR distance from EMA20/EMA50) to target the MARGIN 1..2 pullback sweet spot.',
  frictionAndMacroGate: 'Enforce dynamic stopLossPips >= K * typicalSpreadPips (K in [12, 25]), structural class-level isForex confluence surcharge (+1 or +2) so only wide-SL high-confluence FX executes (NEVER hardcoded FX pair blacklists), AND dynamic D1/H4 macro trend alignment (htfAnchor.bias / htfAnchor.h4Bias / htfEma20 vs htfEma50 — never static symbol direction locks).',
  sessionVolatilityGate: 'Surgical UTC hour-of-day microstructure filtering (prioritize LDN_NY_OVERLAP 12–16 UTC, tighten thresholds during LONDON_OPEN whipsaw or narrow Monday open-gap hours — never raw mid-week/blanket weekday bans).',
  structuralSlTp: 'Widen or recalibrate structural ATR stop-loss and take-profit multipliers strictly inside contract bounds (1.2 <= slAtrMultiplier <= 3.5, 0.75 <= tp1R < tp2R < tp3R <= 5.0) to overcome Trive spread drag and TP1_BEP choke (accounting for locked 1.00R BE-pad at 1.00R and indivisible mid-ratchet at 1.30R -> +0.50R).',
  minLotRiskDiscipline: 'Class-aware dynamic broker 0.10 min-lot tail-risk gate inside evaluateSnapshotWithDiagnostics (right after buildPlanForInstrument) using ONLY available inst fields (isIndex, isGold, isForex, isJpyPair, pipSize, lastClosedPrice) + slDistance = Math.abs(plan.entry - plan.stopLoss): implied 0.10-lot USD risk = inst.isIndex ? slDistance * 2 : (inst.isGold ? slDistance * 10 : (inst.isJpyPair ? (slDistance / inst.pipSize) * (100 / inst.lastClosedPrice) : (slDistance / inst.pipSize))). CRITICAL EMPIRICAL RULE (BATCH #3): NEVER apply a flat $95–$100 cap across all symbols (XAUUSD avg SL is ~118 pips = $118 at 0.10 lot; a flat cap amputates Gold alpha and fills freed slots with losing FX!). Always differentiate by asset class: cap/disable inst.isIndex (e.g. <= $90 or skip isIndex), allow inst.isGold up to ~$155 implied risk, and gate inst.isForex via friction/confluence rather than hardcoded pair blacklists. NEVER emit volume or riskPercent overrides in returned intents!',
  archetypePruning: 'Disable or strictly gate negative-expectancy session archetypes (NY_CASH_ORB and LONDON_JUDASKISS — which forensics prove are negative-expectancy at full stride=1 and ~18R stride=2 phase artifacts) while preserving the positive-expectancy REGIME_CONFLUENCE alpha core.',
  volatilityShockCeiling: 'Strictly STATIONARY relative volatility-shock shield inside evaluateSnapshotWithDiagnostics (right after buildPlanForInstrument) preserving the parent REGIME_CONFLUENCE alpha core. FORBIDDEN: hardcoded nominal dollar, point, or pip stop ceilings (e.g. slDist > 20 or slPips > 150) — Gold appreciated +90% in 2024–2026 so nominal caps break stationarity! REQUIRED: scale-invariant relative ratios ONLY: (1) slPctOfPrice = Math.abs(plan.entry - plan.stopLoss) / Math.max(Math.abs(plan.entry), 1e-9) capped per asset class (e.g. inst.isGold ~0.0058–0.0068, inst.isIndex ~0.0050–0.0060, inst.isForex ~0.0045–0.0055), AND/OR (2) true ATR volatility-expansion ratio computed directly from inst.closedCandles (short 14-bar mean True Range / 100-bar baseline mean True Range > 1.20–1.45) and/or single-bar shock range ((lastBar.high - lastBar.low) / atr14 > 2.2–2.8 or analysis.sessionContext?.lastBarAtr > 2.2–2.8 or analysis.shockwave?.active).',
  adaptiveRegimeClassifier: 'Stateless micro-adaptive market regime switch inside evaluateSnapshotWithDiagnostics using the isolated VM toolkit primitives: `toolkit.classifyAdaptiveRegime(inst.closedCandles, opts)` -> `{ regime: "CLEAN_TREND" | "COMPRESSED_BREAKOUT" | "MEAN_REVERT_CHOP" | "VOLATILITY_SHOCK", er, volPercentile, varianceRatio, chop, volRatio, barShockRatio, recommendedPosture: "TREND_ACTIVE" | "BREAKOUT_SELECTIVE" | "STAND_DOWN" }`, plus `toolkit.computeKaufmanER(candles, 14)`, `toolkit.computeRollingPercentileRank(values, 100)`, and `toolkit.computeVarianceRatioRegime(candles, 4, 48)`. Use this to enforce automatic stateless STAND_DOWN during VOLATILITY_SHOCK or extreme MEAN_REVERT_CHOP (high volPercentile / low KaufmanER) while preserving the parent REGIME_CONFLUENCE alpha core.'
});

export const ALLOWED_MUTATION_DIMENSIONS = Object.freeze([
  // Phase 4C/4D/4G/4I Structural Mutation Classes (Primary — evaluateSnapshot / decision rules)
  'regimeGate',
  'antiExhaustionBand',
  'frictionAndMacroGate',
  'sessionVolatilityGate',
  'structuralSlTp',
  'minLotRiskDiscipline',
  'archetypePruning',
  'volatilityShockCeiling',
  'adaptiveRegimeClassifier',
  // Legacy / Fine-Tuning Dimensions
  'baseScorePenalty',
  'asiaScorePenalty',
  'minScoreOffset',
  'confluenceWeights',
  'pairUniverseFilter',
  'spreadToSlFilter',
  'slAtrMultiplier',
  'maxSlAtrMultiplier',
  'minSlPips',
  'tpMultipliers',
  'chopThreshold',
  'adxThreshold',
  'adrExhaustionRatio',
  'vwapBandFilter',
  'sessionFilter',
  'htfAlignmentFilter',
  'currencyStrengthBreadth',
  'entryArchetypeFilter'
]);

function readStaticNumericLiteral(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'number' && Number.isFinite(node.value)) {
    return node.value;
  }
  if (node.type === 'UnaryExpression' && node.operator === '-' && node.argument?.type === 'Literal' && typeof node.argument.value === 'number') {
    return -node.argument.value;
  }
  return null;
}

function getPropertyKeyName(prop) {
  if (!prop || prop.type !== 'Property') return null;
  if (!prop.computed && prop.key?.type === 'Identifier') return prop.key.name;
  if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value;
  return null;
}

/**
 * Statically validates structural R:R and ATR stop bounds across the candidate's
 * AST (`tpMultipliers`, `DEFAULT_TP_MULTIPLIERS`, `slAtrMultiplier`, `maxSlAtrMultiplier`).
 * Prevents the LLM from gaming degenerate micro-TP1 scalps or absurd R:R ratios.
 */
export function validateStrategyStructuralBounds(sourceCode) {
  const violations = [];
  if (typeof sourceCode !== 'string' || !sourceCode.trim()) {
    return { passed: false, violations: [{ code: 'EMPTY_SOURCE', message: 'Source code is empty' }] };
  }

  let ast;
  try {
    ast = acorn.parse(sourceCode, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: true,
      allowReturnOutsideFunction: false
    });
  } catch (err) {
    return {
      passed: false,
      violations: [{ code: 'SYNTAX_ERROR', message: err.message, line: err.loc?.line ?? null }]
    };
  }

  const checkTpArray = (arrNode, contextLabel) => {
    if (!arrNode || arrNode.type !== 'ArrayExpression') return;
    if (arrNode.elements.length !== 3) {
      violations.push({
        code: 'STRUCTURAL_BOUNDS_TP_COUNT',
        message: `${contextLabel} must contain exactly 3 numeric TP multipliers`,
        line: arrNode.loc?.start?.line ?? null
      });
      return;
    }
    const vals = arrNode.elements.map(readStaticNumericLiteral);
    if (vals.some((v) => v === null)) return; // Dynamic expressions checked at intent runtime
    const [tp1, tp2, tp3] = vals;
    if (
      !(tp1 >= STRUCTURAL_BOUNDS.MIN_TP1_R) ||
      !(tp1 < tp2 && tp2 < tp3) ||
      !(tp3 <= STRUCTURAL_BOUNDS.MAX_TP3_R)
    ) {
      violations.push({
        code: 'STRUCTURAL_BOUNDS_TP_RANGE',
        message: `${contextLabel} [${vals.join(', ')}] violates ${STRUCTURAL_BOUNDS.MIN_TP1_R} <= tp1R < tp2R < tp3R <= ${STRUCTURAL_BOUNDS.MAX_TP3_R}`,
        line: arrNode.loc?.start?.line ?? null
      });
    }
  };

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;

    // Check `DEFAULT_TP_MULTIPLIERS = Object.freeze([..])` or `[..]`
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.id.name === 'DEFAULT_TP_MULTIPLIERS') {
      const init = node.init;
      const arr = init?.type === 'CallExpression' ? init.arguments?.[0] : init;
      checkTpArray(arr, 'DEFAULT_TP_MULTIPLIERS');
    }

    // Check object literals containing `tpMultipliers`, `slAtrMultiplier`, `maxSlAtrMultiplier`
    if (node.type === 'ObjectExpression') {
      let slMult = null;
      let maxSlMult = null;
      let slLine = null;
      for (const prop of node.properties || []) {
        const key = getPropertyKeyName(prop);
        if (!key) continue;
        if (key === 'tpMultipliers') {
          const arr = prop.value?.type === 'CallExpression' ? prop.value.arguments?.[0] : prop.value;
          checkTpArray(arr, 'tpMultipliers');
        } else if (key === 'slAtrMultiplier') {
          const v = readStaticNumericLiteral(prop.value);
          if (v !== null) {
            slMult = v;
            slLine = prop.loc?.start?.line ?? null;
            if (v < STRUCTURAL_BOUNDS.MIN_SL_ATR_MULT || v > STRUCTURAL_BOUNDS.MAX_SL_ATR_MULT) {
              violations.push({
                code: 'STRUCTURAL_BOUNDS_SL_ATR',
                message: `slAtrMultiplier (${v}) violates [${STRUCTURAL_BOUNDS.MIN_SL_ATR_MULT}, ${STRUCTURAL_BOUNDS.MAX_SL_ATR_MULT}]`,
                line: slLine
              });
            }
          }
        } else if (key === 'maxSlAtrMultiplier') {
          const v = readStaticNumericLiteral(prop.value);
          if (v !== null) {
            maxSlMult = v;
            if (v > STRUCTURAL_BOUNDS.MAX_SL_ATR_CEILING || v < STRUCTURAL_BOUNDS.MIN_SL_ATR_MULT) {
              violations.push({
                code: 'STRUCTURAL_BOUNDS_MAX_SL_ATR',
                message: `maxSlAtrMultiplier (${v}) violates [${STRUCTURAL_BOUNDS.MIN_SL_ATR_MULT}, ${STRUCTURAL_BOUNDS.MAX_SL_ATR_CEILING}]`,
                line: prop.loc?.start?.line ?? null
              });
            }
          }
        }
      }
      if (slMult !== null && maxSlMult !== null && maxSlMult < slMult) {
        violations.push({
          code: 'STRUCTURAL_BOUNDS_SL_ORDER',
          message: `maxSlAtrMultiplier (${maxSlMult}) must be >= slAtrMultiplier (${slMult})`,
          line: slLine
        });
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item.type === 'string') visit(item);
        }
      } else if (child && typeof child.type === 'string') {
        visit(child);
      }
    }
  };

  visit(ast);

  return {
    passed: violations.length === 0,
    violations
  };
}

/**
 * Runtime R:R bounds validator for emitted `StrategySignalIntent` objects.
 */
export function validateEmittedIntentRrBounds(intent) {
  const rList = intent?.tpRMultiples;
  if (!Array.isArray(rList) || rList.length !== 3) {
    return { passed: false, reason: 'tpRMultiples must have 3 numeric R values' };
  }
  const [tp1, tp2, tp3] = rList.map(Number);
  const eps = STRUCTURAL_BOUNDS.RR_TOLERANCE;
  if (
    !Number.isFinite(tp1) || !Number.isFinite(tp2) || !Number.isFinite(tp3) ||
    tp1 < STRUCTURAL_BOUNDS.MIN_TP1_R - eps ||
    !(tp1 < tp2 && tp2 < tp3) ||
    tp3 > STRUCTURAL_BOUNDS.MAX_TP3_R + eps
  ) {
    return {
      passed: false,
      reason: `Emitted tpRMultiples [${rList.join(', ')}] violates ${STRUCTURAL_BOUNDS.MIN_TP1_R} <= tp1R < tp2R < tp3R <= ${STRUCTURAL_BOUNDS.MAX_TP3_R}`
    };
  }
  return { passed: true, reason: null };
}

/**
 * Builds the Zero-Trust Phase 4A System Prompt explicitly documenting:
 *   • Locked HARD_RISK_CONSTITUTION & SCALE_OUT_POLICY (`MFE_BE_PAD_TRIGGER_R = 1.00R`)
 *   • Structural sanity bounds on `tpMultipliers` and `slAtrMultiplier`
 *   • Focused Mutation Discipline (1 falsifiable hypothesis, 1–2 changed dimensions)
 *   • Zero-import pure ESM & anti-cheat rules (no calendar/epoch conditionals)
 */
export function buildStrategyEvolutionSystemPrompt() {
  const rc = HARD_RISK_CONSTITUTION;
  const sp = rc.SCALE_OUT_POLICY;
  return [
    'You are a Senior Quantitative Strategy Researcher operating inside a strictly sandboxed closed-loop trading architecture.',
    '',
    '## 1. IMMUTABLE ENGINE RISK CONSTITUTION (DO NOT TRY TO OVERRIDE)',
    `- Base Forex Risk: ${rc.BASE_FOREX_RISK_PCT}% | Min-Lot (0.10) Hard Risk Ceiling: ${rc.MIN_LOT_HARD_RISK_CEILING_PCT}% ($250 on $10k)`,
    `- Open Portfolio Heat Cap: ${rc.MAX_OPEN_PORTFOLIO_HEAT_PCT}% | Max Positions: ${rc.MAX_CONCURRENT_UNPROTECTED_POSITIONS} unprotected / ${rc.MAX_CONCURRENT_TOTAL_POSITIONS} total`,
    `- Daily Loss Cap: -${rc.DAILY_LOSS_CAP_PCT}% | HWM Kill-Switch: -${rc.HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT}% | LLM Rollback Ceiling: -${rc.LLM_CANDIDATE_ROLLBACK_DD_PCT}%`,
    '- Contract Multipliers: XAUUSD=100, NAS100 (NQ20R.GK)=$20/point, Forex=100,000; volumeMin=0.10, volumeStep=0.10.',
    '',
    '## 2. LOCKED SCALE_OUT_POLICY INTERACTION (CRITICAL — READ CAREFULLY)',
    `- TP1 partial close: ${sp.TP1_CLOSE_RATIO * 100}% (step-aware; 0.10 lot is indivisible)`,
    `- TP2 partial close: ${sp.TP2_CLOSE_REMAINING_RATIO * 100}% of remaining`,
    `- MFE_BE_PAD_TRIGGER_R: ${sp.MFE_BE_PAD_TRIGGER_R.toFixed(2)}R -> moves Stop Loss to Breakeven + ${sp.BE_PAD_TICKS} ticks automatically!`,
    `- INDIVISIBLE_MID_RATCHET_TRIGGER_R: ${sp.INDIVISIBLE_MID_RATCHET_TRIGGER_R.toFixed(2)}R -> locks +${sp.INDIVISIBLE_MID_RATCHET_LOCK_R.toFixed(2)}R on 0.10 lots!`,
    `- IMPORTANT INTERACTION: Because MFE_BE_PAD_TRIGGER_R is locked at ${sp.MFE_BE_PAD_TRIGGER_R.toFixed(2)}R in the immutable Risk Kernel, setting tp1R > 1.00R will STILL move Stop Loss to BE+${sp.BE_PAD_TICKS} ticks at 1.00R MFE BEFORE TP1 is hit. Do NOT attempt to bypass breakeven by pushing tp1R above 1.00R; instead improve TP1_BEP expectancy via entry selectivity, structural SL sizing, spread-to-SL filtering, or regime filters.`,
    '',
    '## 3. MANDATORY STRUCTURAL BOUNDS & FOCUSED MUTATION DISCIPLINE',
    `- tpMultipliers MUST strictly satisfy: ${STRUCTURAL_BOUNDS.MIN_TP1_R.toFixed(2)} <= tp1R < tp2R < tp3R <= ${STRUCTURAL_BOUNDS.MAX_TP3_R.toFixed(1)}`,
    `- slAtrMultiplier MUST strictly satisfy: ${STRUCTURAL_BOUNDS.MIN_SL_ATR_MULT.toFixed(1)} <= slAtrMultiplier <= ${STRUCTURAL_BOUNDS.MAX_SL_ATR_MULT.toFixed(1)}`,
    `- maxSlAtrMultiplier MUST strictly satisfy: slAtrMultiplier <= maxSlAtrMultiplier <= ${STRUCTURAL_BOUNDS.MAX_SL_ATR_CEILING.toFixed(1)}`,
    `- FOCUSED MUTATION RULE: Propose EXACTLY ONE focused, falsifiable hypothesis per cycle changing AT MOST 1–${MAX_MUTATION_DIMENSIONS} parameter/structural dimensions from the parent strategy.`,
    `- Allowed dimensions: ${ALLOWED_MUTATION_DIMENSIONS.join(', ')}`,
    '',
    '## 3B. UNLOCKED STRUCTURAL MUTATION CLASSES (HIGH-LEVERAGE — USE BLINDED FORENSICS)',
    'Scalar parameter tweaks alone cannot fix non-monotonic scoring, transitional-regime overtrading, or min-lot tail spikes. Prefer surgical structural logic patches inside `evaluateConfluenceRules`, `buildPlanForInstrument`, `PAIR_STRATEGY_PARAMS`, or `evaluateSnapshotWithDiagnostics` across 1–2 of these 7 structural classes:',
    `  1. \`regimeGate\`: ${STRUCTURAL_MUTATION_CLASSES.regimeGate}`,
    `  2. \`antiExhaustionBand\`: ${STRUCTURAL_MUTATION_CLASSES.antiExhaustionBand}`,
    `  3. \`frictionAndMacroGate\`: ${STRUCTURAL_MUTATION_CLASSES.frictionAndMacroGate}`,
    `  4. \`sessionVolatilityGate\`: ${STRUCTURAL_MUTATION_CLASSES.sessionVolatilityGate}`,
    `  5. \`structuralSlTp\`: ${STRUCTURAL_MUTATION_CLASSES.structuralSlTp}`,
    `  6. \`minLotRiskDiscipline\`: ${STRUCTURAL_MUTATION_CLASSES.minLotRiskDiscipline}`,
    `  7. \`archetypePruning\`: ${STRUCTURAL_MUTATION_CLASSES.archetypePruning}`,
    `  8. \`volatilityShockCeiling\`: ${STRUCTURAL_MUTATION_CLASSES.volatilityShockCeiling}`,
    `  9. \`adaptiveRegimeClassifier\`: ${STRUCTURAL_MUTATION_CLASSES.adaptiveRegimeClassifier}`,
    '- ANTI-VOLUME-COMPRESSION RULE: Simply slashing 60% of trades while degrading per-trade Expectancy or Profit Factor is penalized by the scoring engine. Your hypothesis MUST target improving **per-trade Expectancy (R/trade), Profit Factor (>= 1.15), Worst-Fold MaxDD (<= 4.50%), and Fold Consistency (>= 3/4 folds)** while maintaining >= 60 combined OOS trades and >= 10 trades per fold!',
    '- EMPIRICAL CLASS-AWARE MIN-LOT RULE (BATCH #3 LESSON): NEVER apply a flat $95–$100 min-lot USD cap across all symbols — XAUUSD averages ~118 pips SL ($118 at 0.10 lot) and carries the portfolio alpha, so a flat cap amputates Gold and floods freed slots with negative-expectancy FX. Always differentiate by instrument class (`inst.isIndex` vs `inst.isGold` vs `inst.isForex`) and use structural friction/score gates (`stopLossPips >= 18 * typicalSpreadPips`, `isForex` score surcharge) rather than hardcoded FX pair blacklists.',
    '- STRICT STATIONARITY RULE (PHASE 4G): When implementing `volatilityShockCeiling`, NEVER hardcode nominal dollar, point, or pip stop ceilings (e.g. `slDist > 20` or `slPips > 150`), because Gold rose +90.6% in 2024–2026 and nominal caps break in Holdout/Live. Use ONLY scale-invariant relative ratios (`slDistance / entryPrice`, short-vs-long ATR True-Range `volRatio`, and/or `barRange / atr`), and PRESERVE the parent strategy\'s proven `REGIME_CONFLUENCE` entry indicators, session surcharges, and anti-exhaustion logic.',
    '',
    '## 4. STRICT SECURITY, PURITY, & HARD ANTI-OVERFIT CONTRACT (AST GATE ENFORCED)',
    `- Pure synchronous ESM module ONLY, <= ${AST_GATE_LIMITS.MAX_SOURCE_BYTES} bytes, <= ${AST_GATE_LIMITS.MAX_AST_NODES} AST nodes, depth <= ${AST_GATE_LIMITS.MAX_AST_DEPTH}.`,
    '- ZERO imports/requires, ZERO async/await, ZERO Date/Math.random/process/fetch/eval/Function.',
    '- ZERO top-level mutable state (NO top-level `let`/`var`, NO mutating top-level `const` arrays/objects/Maps/Sets).',
    '- ZERO hardcoded Unix timestamps, ZERO ISO dates, ZERO calendar year/date conditionals (`utcDate`/`slotUtcIso` year filtering is forbidden), ZERO raw price-level memorization.',
    '- HARD ANTI-OVERFIT RULE #1 (`ANTI_OVERFIT_WEEKDAY_BAN`): NEVER blacklist mid-week days (Tue/Wed/Thu, e.g., `utcDay === 3`) or blanket full-day Monday/Friday exclusions. Only UTC hour-of-day session/rollover microstructure gates (or narrow Monday open-gap / Friday night hour-coupled shields) are permitted.',
    '- HARD ANTI-OVERFIT RULE #2 (`ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION`): NEVER hardcode directional bans tied to specific symbol names (e.g., `symbol === \'XAUUSD\' && dir === \'SELL\'` or `{ XAUUSD: \'BUY\' }` lookup maps). ALL directional filtering MUST be driven dynamically by market/HTF indicators (`htfAnchor.bias`, `htfAnchor.h4Bias`, `htfEma20 > htfEma50`, etc.).',
    '- MUST export `manifest` (with unique `id`, incremented semver `version`, `parentVersionId`, `supportedSymbols`, `warmupBars >= 30`, `createdBy`, `hypothesis`) and synchronous `evaluateSnapshot(snapshot, toolkit)`.',
    '',
    '## 5. REQUIRED OUTPUT FORMAT',
    'Return ONLY a valid JSON object (no surrounding markdown prose).',
    'You MAY return EITHER:',
    '  (A) Preferred for mutating the 61 KB parent baseline cleanly without truncation — Surgical Patches:',
    '      { "candidateId": "strat_...", "version": "1.1.0", "hypothesis": "...", "changedDimensions": ["dim1"], "mutationSummary": "...", "patches": [ { "target": "EXACT verbatim substring from parent source", "replacement": "mutated substring" } ] }',
    '  (B) OR a complete standalone zero-import pure ESM module (when concise):',
    '      { "candidateId": "strat_...", "version": "1.1.0", "hypothesis": "...", "changedDimensions": ["dim1"], "mutationSummary": "...", "candidateSource": "export const manifest = ...; export function evaluateSnapshot(snapshot, toolkit) { ... }" }',
    'When using Mode (A) patches, our host engine automatically updates manifest.id, manifest.version, manifest.parentVersionId, manifest.createdBy, and manifest.hypothesis in memory and writes the standalone file strictly into src/strategies/staging/ (parent baseline is NEVER modified).'
  ].join('\n');
}

/**
 * Builds the Holdout-blinded user prompt containing parent strategy code,
 * sanitized pre-holdout WFA telemetry, and optional AST/bounds repair errors.
 */
export function buildStrategyEvolutionUserPrompt({
  parentStrategySource = null,
  parentSource = null,
  parentStrategyId = 'strat_regime_adaptive_2026@1.0.0',
  generation = 0,
  blindedTelemetry,
  blindedForensicDigest = null,
  parentForensicsDigest = null,
  forcedTargetDimensions = null,
  diversityDirective = null,
  holdoutStartIso = null,
  repairErrors = []
}) {
  const effectiveParentSource = parentSource ?? parentStrategySource ?? '';
  const effectiveDigest = parentForensicsDigest ?? blindedForensicDigest ?? null;
  const isDescendantParent = parentStrategyId && parentStrategyId !== 'strat_regime_adaptive_2026@1.0.0';

  // Double-check Holdout firewall BEFORE constructing prompt
  assertNoHoldoutLeakage(blindedTelemetry, { holdoutStartIso });
  if (effectiveDigest) {
    assertNoHoldoutLeakage(effectiveDigest, { holdoutStartIso });
  }

  const sections = [];

  if (isDescendantParent) {
    sections.push(
      `## MULTI-GENERATION LINEAGE CONTEXT (EVOLVING GENERATION ${generation} PARENT -> GENERATION ${generation + 1})`,
      `- Active Parent Strategy: \`${parentStrategyId}\` (Generation ${generation})`,
      '- CRITICAL: The parent source below ALREADY incorporates profitable structural breakthroughs. PRESERVE its winning logic and apply ONLY 1–2 focused surgical patches targeting its remaining DD / fold-consistency bottlenecks shown in the parent forensics digest below.',
      '- All Mode A `patches[].target` substrings MUST match the active parent source below verbatim.',
      ''
    );
  }

  if (Array.isArray(forcedTargetDimensions) && forcedTargetDimensions.length > 0) {
    sections.push(
      '## MANDATORY HYPOTHESIS DIVERSITY ASSIGNMENT FOR THIS CANDIDATE',
      `- You MUST set \`changedDimensions\` to EXACTLY: ${JSON.stringify(forcedTargetDimensions)}`,
      ...(diversityDirective ? [`- Required Structural Focus: ${diversityDirective}`] : []),
      '- Do NOT repeat a previously tested single-dimension tweak; implement concrete executable code mutations matching every assigned dimension above while strictly obeying all AST & anti-overfit guardrails.',
      ''
    );
  }

  if (effectiveDigest) {
    sections.push(
      isDescendantParent
        ? `## BLINDED 3-YEAR OOS PARENT FORENSIC ROOT-CAUSE DIGEST (${parentStrategyId} — PRE-HOLDOUT ONLY)`
        : '## BLINDED 3-YEAR OOS FORENSIC ROOT-CAUSE DIGEST (PRE-HOLDOUT ONLY)',
      JSON.stringify(effectiveDigest, null, 2),
      ''
    );
  }

  sections.push(
    '## BLINDED 4-FOLD PURGED OOS TELEMETRY & REAL-TICK SPREADS (BASELINE BENCHMARK + OPAQUE HISTORY)',
    JSON.stringify(blindedTelemetry, null, 2),
    '',
    `## PARENT STRATEGY SOURCE (${parentStrategyId})`,
    '```js',
    String(effectiveParentSource),
    '```'
  );

  if (repairErrors.length > 0) {
    sections.push(
      '',
      '## PREVIOUS DRAFT FAILED STATIC VERIFICATION — FIX THESE VIOLATIONS ONLY',
      ...repairErrors.map((e, i) => `${i + 1}. ${e}`)
    );
  }

  const promptText = sections.join('\n');

  // Final string-level firewall scan against Holdout date leaks
  assertNoHoldoutLeakage({ promptText }, { holdoutStartIso });

  return promptText;
}

/**
 * Applies exact verbatim surgical patches to a copy of `parentStrategySource`
 * in memory (NEVER mutating the locked parent baseline file!) and updates
 * `manifest` identity fields (`id`, `version`, `parentVersionId`, `createdBy`, `hypothesis`).
 */
export function applySurgicalPatchesToParent({
  parentStrategySource,
  patches = [],
  candidateId,
  version,
  parentVersionId,
  hypothesis,
  createdBy = 'LLM_CANDIDATE'
}) {
  if (typeof parentStrategySource !== 'string' || !parentStrategySource.trim()) {
    throw new Error('PATCH_APPLY_ERROR: parentStrategySource is required for patch mode');
  }
  if (!Array.isArray(patches) || patches.length === 0) {
    throw new Error('PATCH_APPLY_ERROR: patches array must contain at least 1 { target, replacement } entry');
  }
  if (patches.length > MAX_SURGICAL_PATCH_HUNKS) {
    throw new Error(`PATCH_APPLY_ERROR: too many surgical patches (${patches.length} > ${MAX_SURGICAL_PATCH_HUNKS}) — keep mutation focused`);
  }

  let mutated = parentStrategySource;
  for (let i = 0; i < patches.length; i++) {
    const p = patches[i];
    if (!p || typeof p.target !== 'string' || !p.target.length || typeof p.replacement !== 'string') {
      throw new Error(`PATCH_APPLY_ERROR: patch[${i}] must have non-empty string target and string replacement`);
    }
    const idx = mutated.indexOf(p.target);
    if (idx === -1) {
      throw new Error(`PATCH_TARGET_NOT_FOUND: patch[${i}] target substring did not match parent source verbatim`);
    }
    mutated = mutated.slice(0, idx) + p.replacement + mutated.slice(idx + p.target.length);
  }

  // Update manifest metadata cleanly inside the mutated staging copy (escaped-quote safe)
  const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, ' ');
  mutated = mutated
    .replace(/(id:\s*)'(?:\\.|[^'\\])*'/, `$1'${esc(candidateId)}'`)
    .replace(/(version:\s*)'(?:\\.|[^'\\])*'/, `$1'${esc(version)}'`)
    .replace(/(parentVersionId:\s*)(?:null|'(?:\\.|[^'\\])*')/, `$1'${esc(parentVersionId)}'`)
    .replace(/(createdBy:\s*)'(?:\\.|[^'\\])*'/, `$1'${esc(createdBy)}'`)
    .replace(/(hypothesis:\s*)'(?:\\.|[^'\\])*'/, `$1'${esc(hypothesis)}'`);

  return mutated;
}

/**
 * Parses a structured JSON response from an LLM (tolerant of ```json fences).
 * Supports both full `candidateSource` mode AND surgical `patches[]` mode.
 */
export function parseLlmCandidateResponse(rawResponse) {
  if (
    rawResponse &&
    typeof rawResponse === 'object' &&
    (typeof rawResponse.candidateSource === 'string' || Array.isArray(rawResponse.patches))
  ) {
    return rawResponse;
  }
  const text = String(rawResponse || '').trim();
  if (!text) {
    throw new Error('LLM_RESPONSE_EMPTY: provider returned empty response');
  }

  // Strip optional ```json ... ``` wrapper
  let jsonStr = text;
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    jsonStr = fenceMatch[1].trim();
  } else {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      jsonStr = text.slice(firstBrace, lastBrace + 1);
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (err) {
    throw new Error(`LLM_RESPONSE_INVALID_JSON: ${err.message}`);
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (typeof parsed.candidateSource !== 'string' && !Array.isArray(parsed.patches))
  ) {
    throw new Error('LLM_RESPONSE_SCHEMA_ERROR: missing candidateSource string or patches[] array');
  }
  return parsed;
}

/**
 * Safely writes candidate source code strictly inside `stagingDir` (default
 * `src/strategies/staging/`). Rejects any path traversal or baseline overwrite.
 */
export function writeStagedCandidateFile({
  candidateId,
  version,
  candidateSource,
  stagingDir = STAGING_DIR
}) {
  const safeId = String(candidateId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeVer = String(version || '0.0.0').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safeId || safeId.length < 3) {
    throw new Error('STAGING_WRITE_ERROR: invalid candidateId');
  }
  const fileName = `${safeId}_v${safeVer}.strategy.js`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,110}\.strategy\.js$/.test(fileName)) {
    throw new Error(`STAGING_WRITE_ERROR: unsafe filename "${fileName}"`);
  }

  const resolvedStagingDir = path.resolve(stagingDir);
  let targetPath = path.resolve(resolvedStagingDir, fileName);
  const resolvedBaselineDir = path.resolve(BASELINE_DIR);

  // Hard path confinement: target MUST reside strictly inside stagingDir and NEVER baselineDir
  if (!targetPath.startsWith(resolvedStagingDir + path.sep)) {
    const err = new Error(`STAGING_PATH_TRAVERSAL_BLOCKED: "${targetPath}" escapes "${resolvedStagingDir}"`);
    err.code = 'STAGING_PATH_TRAVERSAL_BLOCKED';
    throw err;
  }
  if (targetPath.startsWith(resolvedBaselineDir + path.sep) || targetPath === resolvedBaselineDir) {
    const err = new Error('BASELINE_OVERWRITE_FORBIDDEN: staged candidates may never write into baseline/');
    err.code = 'BASELINE_OVERWRITE_FORBIDDEN';
    throw err;
  }

  fs.mkdirSync(resolvedStagingDir, { recursive: true });
  // Prevent silent overwrite when consecutive LLM candidates collide on the same candidateId@version
  if (fs.existsSync(targetPath) && fs.readFileSync(targetPath, 'utf8') !== candidateSource) {
    let suffixIdx = 2;
    let altPath = path.resolve(resolvedStagingDir, `${safeId}_s${suffixIdx}_v${safeVer}.strategy.js`);
    while (fs.existsSync(altPath) && fs.readFileSync(altPath, 'utf8') !== candidateSource && suffixIdx < 99) {
      suffixIdx++;
      altPath = path.resolve(resolvedStagingDir, `${safeId}_s${suffixIdx}_v${safeVer}.strategy.js`);
    }
    targetPath = altPath;
  }
  fs.writeFileSync(targetPath, candidateSource, 'utf8');
  return targetPath;
}

/**
 * Runs a complete Zero-Trust LLM Candidate Generation cycle with:
 *   • Holdout-blinding firewall verification
 *   • Focused mutation validation (1 falsifiable hypothesis, 1–2 dimensions)
 *   • Layer 1 AST Security Gate + Structural Bounds validation
 *   • Up to `maxRepairAttempts` bounded self-repair retries
 *   • Isolated write to `src/strategies/staging/<id>_v<ver>.strategy.js`
 */
export async function generateStagedCandidate({
  llmClient,
  parentStrategySource = null,
  parentSource = null,
  parentVersionId = 'strat_regime_adaptive_2026@1.0.0',
  parentStrategyId = undefined,
  generation = 0,
  blindedTelemetry,
  blindedForensicDigest = null,
  parentForensicsDigest = null,
  forcedTargetDimensions = null,
  diversityDirective = null,
  holdoutStartIso = null,
  stagingDir = STAGING_DIR,
  maxRepairAttempts = 2
}) {
  if (typeof llmClient !== 'function') {
    throw new Error('LLM_GENERATOR_ERROR: llmClient({ systemPrompt, userPrompt, attempt }) function is required');
  }

  const effectiveParentSource = parentSource ?? parentStrategySource;
  const effectiveParentId = parentStrategyId !== undefined ? parentStrategyId : parentVersionId;
  const effectiveDigest = parentForensicsDigest ?? blindedForensicDigest ?? null;

  const systemPrompt = buildStrategyEvolutionSystemPrompt();
  let repairErrors = [];
  let attempts = 0;

  while (attempts <= maxRepairAttempts) {
    attempts++;
    const userPrompt = buildStrategyEvolutionUserPrompt({
      parentSource: effectiveParentSource,
      parentStrategyId: effectiveParentId,
      generation,
      blindedTelemetry,
      parentForensicsDigest: effectiveDigest,
      forcedTargetDimensions,
      diversityDirective,
      holdoutStartIso,
      repairErrors
    });

    const raw = await llmClient({ systemPrompt, userPrompt, attempt: attempts });
    let parsed;
    try {
      parsed = parseLlmCandidateResponse(raw);
    } catch (parseErr) {
      repairErrors = [parseErr.message];
      continue;
    }

    const errors = [];

    // 1. Focused Mutation Discipline (1 falsifiable hypothesis, 1..2 dimensions)
    const rawCandidateId = String(parsed.candidateId || 'strat_llm_candidate').trim();
    const candidateId = rawCandidateId.replace(/@[0-9A-Za-z._-]+$/, '').trim() || 'strat_llm_candidate';
    const version = String(parsed.version || '1.0.1').trim();
    const hypothesis = String(parsed.hypothesis || '').trim();
    if (hypothesis.length < 15) {
      errors.push('FOCUSED_MUTATION_VIOLATION: hypothesis must be a clear falsifiable sentence (>= 15 chars)');
    }
    const changedDimensions = Array.isArray(parsed.changedDimensions)
      ? Array.from(new Set(parsed.changedDimensions.map((d) => String(d || '').trim()).filter(Boolean)))
      : [];
    if (changedDimensions.length < 1 || changedDimensions.length > MAX_MUTATION_DIMENSIONS) {
      errors.push(`FOCUSED_MUTATION_VIOLATION: changedDimensions must list 1..${MAX_MUTATION_DIMENSIONS} dimensions (got ${changedDimensions.length})`);
    }
    if (Array.isArray(forcedTargetDimensions) && forcedTargetDimensions.length > 0) {
      const missingForced = forcedTargetDimensions.filter((d) => !changedDimensions.includes(d));
      if (missingForced.length > 0) {
        errors.push(`DIVERSITY_ASSIGNMENT_VIOLATION: changedDimensions MUST include assigned dimensions ${JSON.stringify(forcedTargetDimensions)} (missing: ${missingForced.join(', ')})`);
      }
    }

    // Resolve full candidateSource (direct string OR surgical patches applied to active parent copy)
    let resolvedSource = typeof parsed.candidateSource === 'string' ? parsed.candidateSource : null;
    if (!resolvedSource && Array.isArray(parsed.patches)) {
      try {
        resolvedSource = applySurgicalPatchesToParent({
          parentStrategySource: effectiveParentSource,
          patches: parsed.patches,
          candidateId,
          version,
          parentVersionId: effectiveParentId,
          hypothesis
        });
      } catch (patchErr) {
        errors.push(patchErr.message);
      }
    }

    // 2. AST Security Gate (96KB / 16,000 nodes / stateless / anti-cheat / calendar-date conditional block)
    let astCheck = { passed: false, violations: [], stats: null };
    if (resolvedSource) {
      astCheck = verifyStrategySourceAst(resolvedSource);
      if (!astCheck.passed) {
        for (const v of astCheck.violations.slice(0, 6)) {
          errors.push(`AST_SECURITY_VIOLATION [${v.code}] (line ${v.line ?? '?'}): ${v.message}`);
        }
      }

      // 3. Structural R:R & SL ATR Sanity Bounds
      const boundsCheck = validateStrategyStructuralBounds(resolvedSource);
      if (!boundsCheck.passed) {
        for (const v of boundsCheck.violations.slice(0, 6)) {
          errors.push(`STRUCTURAL_BOUNDS_VIOLATION [${v.code}] (line ${v.line ?? '?'}): ${v.message}`);
        }
      }
    }

    if (errors.length === 0 && resolvedSource) {
      const stagingFilePath = writeStagedCandidateFile({
        candidateId,
        version,
        candidateSource: resolvedSource,
        stagingDir
      });

      return Object.freeze({
        ok: true,
        attempts,
        candidateId,
        version,
        parentVersionId: effectiveParentId,
        parentStrategyId: effectiveParentId,
        generation: Number.isInteger(generation) ? generation + 1 : 1,
        hypothesis,
        changedDimensions,
        mutationSummary: String(parsed.mutationSummary || '').trim(),
        stagingFilePath,
        candidateSource: resolvedSource,
        astStats: astCheck.stats
      });
    }

    repairErrors = errors;
  }

  const err = new Error(
    `CANDIDATE_GENERATION_FAILED after ${attempts} attempts: ${repairErrors.join(' | ')}`
  );
  err.code = 'CANDIDATE_GENERATION_FAILED';
  err.errors = repairErrors;
  err.attempts = attempts;
  throw err;
}

export default Object.freeze({
  STAGING_DIR,
  BASELINE_DIR,
  STRUCTURAL_BOUNDS,
  MAX_SURGICAL_PATCH_HUNKS,
  STRUCTURAL_MUTATION_CLASSES,
  ALLOWED_MUTATION_DIMENSIONS,
  validateStrategyStructuralBounds,
  validateEmittedIntentRrBounds,
  buildStrategyEvolutionSystemPrompt,
  buildStrategyEvolutionUserPrompt,
  applySurgicalPatchesToParent,
  parseLlmCandidateResponse,
  writeStagedCandidateFile,
  generateStagedCandidate
});
