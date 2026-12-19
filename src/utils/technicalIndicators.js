/**
 * ============================================================================
 * technicalIndicators.js — Backward-Compatible Indicator & Analysis Wrapper
 * ============================================================================
 * Phase 2 Refactor:
 *   • Pure math primitives now live in `src/indicators/indicatorLibrary.js`.
 *   • Strategy detectors (`detectLondonJudaskiss`, `detectNyCashOrb`,
 *     `evaluateRegimePullback`, `analyzeInstrument`) now live isolated in
 *     `src/strategies/baseline/regimeAdaptive2026.strategy.js`.
 *   • This thin wrapper preserves 100% backward compatibility for Telegram
 *     `/analisa` cards, `quantValidationSuite.js`, and existing unit tests.
 * ============================================================================
 */

import { getSymbolSpec, normalizeBaseSymbol } from '../config/symbolSpecs.js';
import indicatorToolkit, {
  sma,
  ema,
  movingAverage,
  rsi,
  atr,
  adx,
  findSwings,
  fibonacciRetracement,
  detectCandlestickPatterns,
  detectOrderBlocks,
  detectRsiDivergence,
  synthesizeHtf,
  synthesizeHtfFromM15,
  detectMarketStructure,
  analyzeTickVolume,
  analyzeSessionAndExtension,
  calculateIntradayVwap,
  choppinessIndex,
  analyzeDailyRangeAndLiquidity,
  detectVolatilityShockwave
} from '../indicators/indicatorLibrary.js';
import baselineStrategy from '../strategies/baseline/regimeAdaptive2026.strategy.js';

export {
  sma,
  ema,
  movingAverage,
  rsi,
  atr,
  adx,
  findSwings,
  fibonacciRetracement,
  detectCandlestickPatterns,
  detectOrderBlocks,
  detectRsiDivergence,
  synthesizeHtf,
  synthesizeHtfFromM15,
  detectMarketStructure,
  analyzeTickVolume,
  analyzeSessionAndExtension,
  calculateIntradayVwap,
  choppinessIndex,
  analyzeDailyRangeAndLiquidity,
  detectVolatilityShockwave
};

export function scoreToSignal(total) {
  return baselineStrategy.scoreToSignal(total);
}

export function detectLondonJudaskiss(params = {}) {
  const baseSym = params.symbol ? normalizeBaseSymbol(params.symbol) : null;
  return baselineStrategy.detectLondonJudaskiss({
    ...params,
    symbol: baseSym,
    toolkit: indicatorToolkit
  });
}

export function detectNyCashOrb(params = {}) {
  const baseSym = params.symbol ? normalizeBaseSymbol(params.symbol) : null;
  return baselineStrategy.detectNyCashOrb({
    ...params,
    symbol: baseSym,
    toolkit: indicatorToolkit
  });
}

export function evaluateRegimePullback(params = {}) {
  return baselineStrategy.evaluateRegimePullback(params);
}

export function analyzeTimeframe(candles, options = {}) {
  const spec = options.symbol ? getSymbolSpec(options.symbol) : null;
  return baselineStrategy.analyzeInstrument(candles, spec, indicatorToolkit, {
    timeframe: options.timeframe || 'UNKNOWN',
    maType: options.maType || 'EMA',
    rsiPeriod: options.rsiPeriod ?? 8,
    adxPeriod: options.adxPeriod ?? 14,
    symbol: spec?.symbol || null,
    digits: options.digits ?? (spec ? spec.digits : 2)
  });
}

export default {
  sma,
  ema,
  movingAverage,
  rsi,
  atr,
  adx,
  findSwings,
  fibonacciRetracement,
  detectCandlestickPatterns,
  detectOrderBlocks,
  detectRsiDivergence,
  synthesizeHtf,
  synthesizeHtfFromM15,
  detectMarketStructure,
  analyzeTickVolume,
  analyzeSessionAndExtension,
  calculateIntradayVwap,
  choppinessIndex,
  analyzeDailyRangeAndLiquidity,
  detectVolatilityShockwave,
  detectLondonJudaskiss,
  detectNyCashOrb,
  evaluateRegimePullback,
  scoreToSignal,
  analyzeTimeframe
};
