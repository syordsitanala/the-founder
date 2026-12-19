/**
 * ============================================================================
 * astSecurityGate.js — Zero-Trust ESTree AST Security Verifier (Phase 3)
 * ============================================================================
 * Parses untrusted strategy candidate source code with `acorn` (ESM mode) and
 * enforces a strict static security & anti-cheating policy BEFORE a single byte
 * ever reaches the isolated worker sandbox.
 *
 * Enforced Policies:
 *   1. Size & Complexity Caps (<= 64 KB source, <= 12,000 AST nodes, depth <= 64)
 *   2. Zero-Import, Zero-Async, Zero-Generator, Zero-With, Zero-Debugger
 *   3. Strict Forbidden Identifiers, Globals, & Prototype-Escape Properties
 *   4. Anti-Obfuscation (blocks String.fromCharCode/fromCodePoint, dynamic
 *      string-concatenation / template / call computed member expressions, and
 *      folded obfuscated forbidden strings)
 *   5. Anti-Cheating Heuristics (blocks hardcoded Unix timestamps, ISO calendar
 *      date literals outside manifest metadata, and raw price-level memorization)
 *   6. StrategyContract v1 Export Presence (`manifest` & `evaluateSnapshot`)
 * ============================================================================
 */

import * as acorn from 'acorn';

export const AST_GATE_LIMITS = Object.freeze({
  MAX_SOURCE_BYTES: 96 * 1024, // 96 KB (98,304 bytes — calibrated headroom for LLM mutations)
  MAX_AST_NODES: 16000,
  MAX_AST_DEPTH: 64
});

/** Mutating methods forbidden on top-level const bindings (prevents cross-bar state smuggling). */
export const MUTATING_COLLECTION_METHODS = Object.freeze(new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
  'set',
  'delete',
  'add',
  'clear'
]));

/** Identifiers forbidden anywhere as references (or declarations). */
export const FORBIDDEN_IDENTIFIERS = Object.freeze(new Set([
  'eval',
  'Function',
  'AsyncFunction',
  'GeneratorFunction',
  'Proxy',
  'Reflect',
  'Symbol',
  'Date',
  'Intl',
  'process',
  'global',
  'globalThis',
  'window',
  'self',
  'Buffer',
  'require',
  'module',
  'exports',
  'fetch',
  'WebSocket',
  'XMLHttpRequest',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  'atob',
  'btoa',
  'arguments',
  'caller',
  'callee',
  'constructor',
  '__proto__',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'fromCharCode',
  'fromCodePoint',
  'WebAssembly',
  'SharedArrayBuffer',
  'Atomics',
  'FinalizationRegistry',
  'WeakRef',
  'importScripts'
]));

/** Property names forbidden on dot or literal computed member expressions. */
export const FORBIDDEN_PROPERTIES = Object.freeze(new Set([
  'constructor',
  '__proto__',
  'prototype',
  'caller',
  'callee',
  'arguments',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'fromCharCode',
  'fromCodePoint',
  'setPrototypeOf',
  'getPrototypeOf',
  'defineProperty',
  'defineProperties',
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors'
]));

/** Forbidden substrings if constructed dynamically via string concatenation. */
const OBFUSCATED_SENSITIVE_STRINGS = Object.freeze(new Set([
  'constructor',
  '__proto__',
  'prototype',
  'process',
  'require',
  'child_process',
  'eval',
  'function',
  'globalthis',
  'fromcharcode',
  'fromcodepoint',
  'random',
  'fetch',
  'env'
]));

/** Raw price field names watched by anti-memorization heuristic. */
const RAW_PRICE_FIELDS = new Set([
  'close',
  'open',
  'high',
  'low',
  'lastPrice',
  'lastClosedPrice',
  'entryReferencePrice'
]);

const SAFE_NUMERIC_INDEX_MATH_METHODS = new Set([
  'floor',
  'ceil',
  'round',
  'trunc',
  'abs',
  'min',
  'max'
]);

const ISO_DATE_LITERAL_REGEX = /\b20\d{2}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?\b/;
const CALENDAR_YEAR_STRING_REGEX = /^\s*20[1-3]\d(?:[-/].*)?\s*$/;
const DATE_CLOCK_FIELDS = new Set([
  'slotUtcIso',
  'utcDate',
  'wibDate',
  'nyDate',
  'timeUtcIso',
  'dateKey',
  'lastClosedTimeUtcIso'
]);

function isDateClockExpression(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'ChainExpression') return isDateClockExpression(node.expression);
  if (node.type === 'Identifier' && DATE_CLOCK_FIELDS.has(node.name)) return true;
  if (node.type === 'MemberExpression') {
    const prop = getMemberMethodName(node);
    if (prop && DATE_CLOCK_FIELDS.has(prop)) return true;
    return isDateClockExpression(node.object);
  }
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
    return isDateClockExpression(node.callee.object);
  }
  return false;
}

function isCalendarYearLiteral(node) {
  if (!node || node.type !== 'Literal') return false;
  if (typeof node.value === 'string' && CALENDAR_YEAR_STRING_REGEX.test(node.value)) return true;
  if (typeof node.value === 'number' && Number.isInteger(node.value) && node.value >= 2015 && node.value <= 2035) return true;
  return false;
}

// ============================================================================
// PHASE 4C HARD ANTI-OVERFIT GUARDRAILS (WEEKDAY BANS & PAIR-DIRECTION LOCKS)
// ============================================================================

const WEEKDAY_FIELD_NAMES = new Set([
  'dayOfWeek',
  'utcDay',
  'weekday',
  'wibWeekday',
  'nyWeekday',
  'wibDay',
  'nyDay',
  'dow',
  'dayName'
]);

const HOUR_FIELD_NAMES = new Set([
  'hour',
  'hourUtc',
  'utcHour',
  'hourWib',
  'wibHour',
  'nyHour',
  'decimalHour',
  'minute',
  'utcMinute'
]);

const MIDWEEK_DAY_NUMS = new Set([2, 3, 4]); // Tue=2, Wed=3, Thu=4
const MON_FRI_DAY_NUMS = new Set([1, 5]);   // Mon=1, Fri=5
const MIDWEEK_DAY_STRINGS = new Set([
  'tue', 'tuesday', 'wed', 'wednesday', 'thu', 'thursday',
  'selasa', 'rabu', 'kamis'
]);
const MON_FRI_DAY_STRINGS = new Set([
  'mon', 'monday', 'fri', 'friday', 'senin', 'jumat'
]);

const KNOWN_SYMBOL_LITERALS = new Set([
  'XAUUSD', 'NAS100', 'NQ20R', 'GBPUSD', 'EURUSD', 'AUDUSD',
  'NZDUSD', 'USDJPY', 'USDCHF', 'EURJPY', 'GBPJPY', 'AUDJPY'
]);

const DIRECTION_LITERALS = new Set([
  'BUY', 'SELL', 'LONG', 'SHORT',
  'BUY_ONLY', 'SELL_ONLY', 'LONG_ONLY', 'SHORT_ONLY'
]);

const DIRECTION_CONFIG_KEYS = new Set([
  'direction', 'allowedDirection', 'allowedDirections',
  'blockedDirection', 'blockedDirections', 'onlyDirection',
  'bias', 'allowedSide', 'blockedSide',
  'allowBuy', 'allowSell', 'blockBuy', 'blockSell',
  'disableBuy', 'disableSell', 'banBuy', 'banSell', 'noBuy', 'noSell'
]);

const PAIR_DIRECTION_COMBO_REGEX =
  /^(XAUUSD|NAS100|NQ20R|GBPUSD|EURUSD|AUDUSD|NZDUSD|USDJPY|USDCHF|EURJPY|GBPJPY|AUDJPY)(?:\.GK)?[:_\-/ ](BUY|SELL|LONG|SHORT)$/i;

function isWeekdayExpression(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'ChainExpression') return isWeekdayExpression(node.expression);
  if (node.type === 'Identifier' && WEEKDAY_FIELD_NAMES.has(node.name)) return true;
  if (node.type === 'MemberExpression') {
    const prop = getMemberMethodName(node);
    if (prop && WEEKDAY_FIELD_NAMES.has(prop)) return true;
    return isWeekdayExpression(node.object);
  }
  if (node.type === 'CallExpression') {
    const callee = node.callee?.type === 'ChainExpression' ? node.callee.expression : node.callee;
    if (callee?.type === 'MemberExpression') {
      const m = getMemberMethodName(callee);
      if (m === 'getUTCDay' || m === 'getDay') return true;
      return isWeekdayExpression(callee.object);
    }
    if (callee?.type === 'Identifier' && (callee.name === 'String' || callee.name === 'Number')) {
      return isWeekdayExpression(node.arguments?.[0]);
    }
  }
  return false;
}

function classifyWeekdayLiteral(node) {
  if (!node || node.type !== 'Literal') return null;
  if (typeof node.value === 'number' && Number.isInteger(node.value)) {
    if (MIDWEEK_DAY_NUMS.has(node.value)) return 'MIDWEEK';
    if (MON_FRI_DAY_NUMS.has(node.value)) return 'MON_FRI';
  }
  if (typeof node.value === 'string') {
    const low = node.value.trim().toLowerCase();
    if (MIDWEEK_DAY_STRINGS.has(low)) return 'MIDWEEK';
    if (MON_FRI_DAY_STRINGS.has(low)) return 'MON_FRI';
  }
  return null;
}

function astSubtreeContainsHourGuard(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Identifier' && HOUR_FIELD_NAMES.has(node.name)) return true;
  if (node.type === 'MemberExpression') {
    const p = getMemberMethodName(node);
    if (p && HOUR_FIELD_NAMES.has(p)) return true;
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item.type === 'string' && astSubtreeContainsHourGuard(item)) return true;
      }
    } else if (child && typeof child.type === 'string' && astSubtreeContainsHourGuard(child)) {
      return true;
    }
  }
  return false;
}

function hasConjoinedHourGuard(node, ancestors) {
  let curr = node;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const anc = ancestors[i];
    if (anc.type === 'LogicalExpression' && anc.operator === '&&') {
      const sibling = anc.left === curr ? anc.right : anc.left;
      if (astSubtreeContainsHourGuard(sibling)) return true;
      curr = anc;
      continue;
    }
    break;
  }
  return false;
}

function isKnownSymbolLiteral(node) {
  if (!node || node.type !== 'Literal' || typeof node.value !== 'string') return false;
  const cleaned = node.value.trim().toUpperCase().replace(/\.GK$/, '');
  return KNOWN_SYMBOL_LITERALS.has(cleaned);
}

function isDirectionLiteral(node) {
  if (!node || node.type !== 'Literal' || typeof node.value !== 'string') return false;
  return DIRECTION_LITERALS.has(node.value.trim().toUpperCase());
}

function astSubtreeHasSymbolMatch(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'BinaryExpression' && ['===', '==', '!==', '!='].includes(node.operator)) {
    if (isKnownSymbolLiteral(node.left) || isKnownSymbolLiteral(node.right)) return true;
  }
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
    const m = getMemberMethodName(node.callee);
    if (m === 'includes' || m === 'has') {
      if (node.callee.object?.type === 'ArrayExpression' && node.callee.object.elements.some(isKnownSymbolLiteral)) {
        return true;
      }
      if (node.arguments?.some(isKnownSymbolLiteral)) return true;
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item.type === 'string' && astSubtreeHasSymbolMatch(item)) return true;
      }
    } else if (child && typeof child.type === 'string' && astSubtreeHasSymbolMatch(child)) {
      return true;
    }
  }
  return false;
}

function astSubtreeHasDirectionMatch(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'BinaryExpression' && ['===', '==', '!==', '!='].includes(node.operator)) {
    if (isDirectionLiteral(node.left) || isDirectionLiteral(node.right)) return true;
  }
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
    const m = getMemberMethodName(node.callee);
    if (m === 'includes' || m === 'has') {
      if (node.callee.object?.type === 'ArrayExpression' && node.callee.object.elements.some(isDirectionLiteral)) {
        return true;
      }
      if (node.arguments?.some(isDirectionLiteral)) return true;
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item.type === 'string' && astSubtreeHasDirectionMatch(item)) return true;
      }
    } else if (child && typeof child.type === 'string' && astSubtreeHasDirectionMatch(child)) {
      return true;
    }
  }
  return false;
}

function getObjectPropKeyName(prop) {
  if (!prop || prop.type !== 'Property') return null;
  if (!prop.computed && prop.key?.type === 'Identifier') return prop.key.name;
  if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value;
  return null;
}

function isHardcodedPairDirectionObjectValue(valNode) {
  if (!valNode) return false;
  if (isDirectionLiteral(valNode)) return true;
  if (valNode.type === 'ArrayExpression' && valNode.elements.length > 0 && valNode.elements.every(isDirectionLiteral)) {
    const uniq = new Set(valNode.elements.map((e) => String(e.value).trim().toUpperCase()));
    if (uniq.size === 1) return true; // Single-direction lock array e.g. ['BUY']
  }
  if (valNode.type === 'CallExpression' && valNode.arguments?.[0]) {
    return isHardcodedPairDirectionObjectValue(valNode.arguments[0]);
  }
  if (valNode.type === 'ObjectExpression') {
    for (const p of valNode.properties || []) {
      const k = getObjectPropKeyName(p);
      if (k && DIRECTION_CONFIG_KEYS.has(k)) return true;
    }
  }
  return false;
}

function getNodeLine(node) {
  return node?.loc?.start?.line ?? null;
}

function collectPatternIdentifiers(pattern, outSet) {
  if (!pattern || typeof pattern !== 'object') return;
  switch (pattern.type) {
    case 'Identifier':
      outSet.add(pattern.name);
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties || []) {
        collectPatternIdentifiers(prop.type === 'RestElement' ? prop.argument : prop.value, outSet);
      }
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements || []) {
        if (el) collectPatternIdentifiers(el, outSet);
      }
      break;
    case 'RestElement':
      collectPatternIdentifiers(pattern.argument, outSet);
      break;
    case 'AssignmentPattern':
      collectPatternIdentifiers(pattern.left, outSet);
      break;
    default:
      break;
  }
}

function getRootIdentifierName(node) {
  let curr = node;
  while (curr) {
    if (curr.type === 'Identifier') return curr.name;
    if (curr.type === 'MemberExpression') {
      curr = curr.object;
    } else if (curr.type === 'ChainExpression') {
      curr = curr.expression;
    } else {
      return null;
    }
  }
  return null;
}

function getMemberMethodName(memberExpr) {
  if (!memberExpr || memberExpr.type !== 'MemberExpression') return null;
  if (!memberExpr.computed && memberExpr.property?.type === 'Identifier') {
    return memberExpr.property.name;
  }
  if (memberExpr.computed && memberExpr.property?.type === 'Literal' && typeof memberExpr.property.value === 'string') {
    return memberExpr.property.value;
  }
  return null;
}

/**
 * Recursively attempts to statically fold string-concatenation BinaryExpressions.
 * Returns `{ hasString: boolean, folded: string | null }`.
 */
function inspectStringConcat(node) {
  if (!node) return { hasString: false, folded: null };
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return { hasString: true, folded: node.value };
  }
  if (node.type === 'TemplateLiteral') {
    if (node.expressions.length === 0) {
      return { hasString: true, folded: node.quasis.map((q) => q.value.cooked ?? '').join('') };
    }
    return { hasString: true, folded: null };
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = inspectStringConcat(node.left);
    const right = inspectStringConcat(node.right);
    const hasString = left.hasString || right.hasString;
    const folded = (left.folded !== null && right.folded !== null) ? (left.folded + right.folded) : null;
    return { hasString, folded };
  }
  return { hasString: false, folded: null };
}

/**
 * Checks if a CallExpression used inside a computed member index (arr[...]) is a
 * strictly benign pure numeric Math.* index calculation (e.g. arr[Math.max(0, i)]).
 */
function isSafeNumericMathCall(node) {
  return (
    node &&
    node.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.object?.type === 'Identifier' &&
    node.callee.object.name === 'Math' &&
    node.callee.property?.type === 'Identifier' &&
    SAFE_NUMERIC_INDEX_MATH_METHODS.has(node.callee.property.name)
  );
}

/**
 * Checks whether an expression is a direct raw price field access (e.g. `c.close`,
 * `last.high`, `inst.lastClosedPrice`), NOT a derived ratio/difference.
 */
function isDirectRawPriceAccess(node) {
  if (!node) return false;
  if (node.type === 'Identifier') {
    return node.name === 'lastPrice' || node.name === 'lastClosedPrice';
  }
  if (node.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier') {
    return RAW_PRICE_FIELDS.has(node.property.name);
  }
  return false;
}

/**
 * Checks whether a numeric literal looks like a hardcoded Unix epoch timestamp
 * (seconds 2017-2036 or milliseconds 2017-2036).
 */
function isHardcodedUnixTimestamp(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return false;
  // 10-digit seconds epoch (~2017-07-14 to ~2036-07-18)
  if (Number.isInteger(val) && val >= 1_500_000_000 && val <= 2_100_000_000) return true;
  // 13-digit ms epoch
  if (Number.isInteger(val) && val >= 1_500_000_000_000 && val <= 2_100_000_000_000) return true;
  return false;
}

/**
 * Checks whether a numeric literal used directly in a raw price comparison looks
 * like hardcoded price-level memorization (e.g. `last.close > 2684.5` or `close >= 1.2985`).
 * Allows `0` and trivial guards `<= 0` / `> 0`.
 */
function isSuspiciousRawPriceLiteral(node) {
  let num = null;
  if (node?.type === 'Literal' && typeof node.value === 'number') {
    num = node.value;
  } else if (
    node?.type === 'UnaryExpression' &&
    (node.operator === '-' || node.operator === '+') &&
    node.argument?.type === 'Literal' &&
    typeof node.argument.value === 'number'
  ) {
    num = node.operator === '-' ? -node.argument.value : node.argument.value;
  }
  if (num === null || !Number.isFinite(num)) return false;
  // Sanity guards like `price > 0` or `price <= 0` are benign
  if (num === 0) return false;
  // Comparing a raw OHLC price directly to any positive constant > 0.5 (e.g. 1.0950, 150.25, 3800, 26850)
  // is a textbook price-memorization cheat; legitimate strategies compare against MAs/VWAP/ATR/swings.
  return num > 0.5;
}

/**
 * Parses and verifies candidate strategy source code via Acorn ESTree visitor.
 *
 * @param {string} sourceCode
 * @param {Object} [options]
 * @returns {{
 *   passed: boolean,
 *   violations: Array<{ code: string, message: string, line: number|null }>,
 *   stats: { bytes: number, nodeCount: number, maxDepth: number, exports: string[] },
 *   ast: Object|null
 * }}
 */
export function verifyStrategySourceAst(sourceCode, options = {}) {
  const maxBytes = Number(options.maxBytes ?? AST_GATE_LIMITS.MAX_SOURCE_BYTES);
  const maxNodes = Number(options.maxNodes ?? AST_GATE_LIMITS.MAX_AST_NODES);
  const maxDepthLimit = Number(options.maxDepth ?? AST_GATE_LIMITS.MAX_AST_DEPTH);
  const requireContractExports = options.requireContractExports !== false;

  const violations = [];
  const addViolation = (code, message, node = null) => {
    violations.push({ code, message, line: getNodeLine(node) });
  };

  if (typeof sourceCode !== 'string' || !sourceCode.trim()) {
    addViolation('EMPTY_SOURCE', 'Strategy source code must be a non-empty string');
    return {
      passed: false,
      violations,
      stats: { bytes: 0, nodeCount: 0, maxDepth: 0, exports: [] },
      ast: null
    };
  }

  const byteLength = Buffer.byteLength(sourceCode, 'utf8');
  if (byteLength > maxBytes) {
    addViolation('SOURCE_TOO_LARGE', `Source size (${byteLength} bytes) exceeds maximum allowed (${maxBytes} bytes)`);
    return {
      passed: false,
      violations,
      stats: { bytes: byteLength, nodeCount: 0, maxDepth: 0, exports: [] },
      ast: null
    };
  }

  let ast;
  try {
    ast = acorn.parse(sourceCode, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowReturnOutsideFunction: false,
      locations: true
    });
  } catch (err) {
    addViolation('AST_PARSE_ERROR', `Failed to parse ESM source: ${err.message}`);
    return {
      passed: false,
      violations,
      stats: { bytes: byteLength, nodeCount: 0, maxDepth: 0, exports: [] },
      ast: null
    };
  }

  let nodeCount = 0;
  let maxDepth = 0;
  let abortedComplexity = false;
  const exportedNames = new Set();
  const topLevelConstNames = new Set();
  let hasDefaultExport = false;

  // Collect top-level exports & enforce strict zero top-level mutable state
  for (const stmt of ast.body || []) {
    const varDecl = stmt.type === 'VariableDeclaration'
      ? stmt
      : (stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'VariableDeclaration'
        ? stmt.declaration
        : null);

    if (varDecl) {
      if (varDecl.kind === 'let' || varDecl.kind === 'var') {
        addViolation(
          'FORBIDDEN_TOP_LEVEL_MUTABLE_STATE',
          `Top-level "${varDecl.kind}" declaration is forbidden (strategies must be strictly stateless; use immutable const only)`,
          varDecl
        );
      } else if (varDecl.kind === 'const') {
        for (const d of varDecl.declarations || []) {
          collectPatternIdentifiers(d.id, topLevelConstNames);
        }
      }
    }

    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.source) {
        addViolation('FORBIDDEN_REEXPORT', 'Re-exporting from external modules is forbidden', stmt);
      }
      if (stmt.declaration) {
        if (stmt.declaration.type === 'VariableDeclaration') {
          for (const d of stmt.declaration.declarations || []) {
            if (d.id?.type === 'Identifier') exportedNames.add(d.id.name);
          }
        } else if (stmt.declaration.id?.type === 'Identifier') {
          exportedNames.add(stmt.declaration.id.name);
        }
      }
      for (const spec of stmt.specifiers || []) {
        if (spec.exported?.name) exportedNames.add(spec.exported.name);
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      hasDefaultExport = true;
    }
  }

  // Track nested lexical scopes to distinguish genuine top-level const state refs from local variables
  const scopeStack = [];
  const isTopLevelStateRef = (identName) => {
    if (!identName) return false;
    for (let i = scopeStack.length - 1; i >= 0; i--) {
      if (scopeStack[i].aliases.has(identName)) return true;
      if (scopeStack[i].locals.has(identName)) return false;
    }
    return topLevelConstNames.has(identName);
  };

  function isManifestMetadataContext(ancestors) {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const a = ancestors[i];
      if (a.type === 'VariableDeclarator' && a.id?.type === 'Identifier' && a.id.name === 'manifest') {
        return true;
      }
    }
    return false;
  }

  function visit(node, parent, parentKey, depth, ancestors) {
    if (!node || typeof node !== 'object' || abortedComplexity) return;

    nodeCount++;
    if (depth > maxDepth) maxDepth = depth;

    if (nodeCount > maxNodes) {
      abortedComplexity = true;
      addViolation('AST_COMPLEXITY_LIMIT', `AST node count exceeded limit (${maxNodes})`, node);
      return;
    }
    if (depth > maxDepthLimit) {
      abortedComplexity = true;
      addViolation('AST_DEPTH_LIMIT', `AST nesting depth (${depth}) exceeded limit (${maxDepthLimit})`, node);
      return;
    }

    // 1. Forbidden syntax constructs (zero-import, zero-async, zero-generator, zero-with)
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ImportExpression':
        addViolation('FORBIDDEN_IMPORT', `Dynamic or static import (${node.type}) is strictly forbidden`, node);
        break;
      case 'ExportAllDeclaration':
        addViolation('FORBIDDEN_EXPORT_ALL', 'ExportAllDeclaration (export * from ...) is strictly forbidden', node);
        break;
      case 'AwaitExpression':
        addViolation('FORBIDDEN_ASYNC', 'AwaitExpression is forbidden (strategies must be synchronous)', node);
        break;
      case 'YieldExpression':
        addViolation('FORBIDDEN_GENERATOR', 'YieldExpression is forbidden (strategies must be synchronous)', node);
        break;
      case 'WithStatement':
        addViolation('FORBIDDEN_WITH', 'WithStatement is forbidden', node);
        break;
      case 'DebuggerStatement':
        addViolation('FORBIDDEN_DEBUGGER', 'DebuggerStatement is forbidden', node);
        break;
      case 'MetaProperty':
        addViolation('FORBIDDEN_META_PROPERTY', `MetaProperty (${node.meta?.name}.${node.property?.name}) is forbidden`, node);
        break;
      case 'TaggedTemplateExpression':
        addViolation('FORBIDDEN_TAGGED_TEMPLATE', 'TaggedTemplateExpression is forbidden', node);
        break;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        if (node.async) {
          addViolation('FORBIDDEN_ASYNC_FUNCTION', 'Async functions are forbidden in strategy modules', node);
        }
        if (node.generator) {
          addViolation('FORBIDDEN_GENERATOR_FUNCTION', 'Generator functions are forbidden in strategy modules', node);
        }
        break;
      case 'ForOfStatement':
        if (node.await) {
          addViolation('FORBIDDEN_FOR_AWAIT', 'for-await-of loops are forbidden', node);
        }
        break;
      default:
        break;
    }

    // 2. Forbidden Identifiers (references AND declarations)
    if (node.type === 'Identifier') {
      const isNonComputedMemberProp = parent?.type === 'MemberExpression' && parentKey === 'property' && !parent.computed;
      const isNonComputedObjectKey = parent?.type === 'Property' && parentKey === 'key' && !parent.computed && !parent.shorthand;
      const isExportSpecifierExported = parent?.type === 'ExportSpecifier' && parentKey === 'exported';

      if (isNonComputedMemberProp) {
        if (FORBIDDEN_PROPERTIES.has(node.name)) {
          addViolation('FORBIDDEN_PROPERTY_ACCESS', `Property access ".${node.name}" is forbidden`, node);
        }
      } else if (isNonComputedObjectKey) {
        if (FORBIDDEN_PROPERTIES.has(node.name)) {
          addViolation('FORBIDDEN_OBJECT_KEY', `Object key "${node.name}" is forbidden`, node);
        }
      } else if (!isExportSpecifierExported) {
        if (FORBIDDEN_IDENTIFIERS.has(node.name)) {
          addViolation('FORBIDDEN_IDENTIFIER', `Identifier "${node.name}" is strictly forbidden`, node);
        }
      }
    }

    // 3. MemberExpression deep inspection (Math.random, String.fromCharCode, prototype, dynamic computed keys)
    if (node.type === 'MemberExpression') {
      const objName = node.object?.type === 'Identifier' ? node.object.name : null;

      if (!node.computed && node.property?.type === 'Identifier') {
        const propName = node.property.name;
        if (objName === 'Math' && propName === 'random') {
          addViolation('FORBIDDEN_RANDOM', 'Math.random is forbidden (strategies must be deterministic)', node);
        }
        if (objName === 'String' && (propName === 'fromCharCode' || propName === 'fromCodePoint')) {
          addViolation('FORBIDDEN_OBFUSCATION', `String.${propName} is forbidden`, node);
        }
        if (FORBIDDEN_PROPERTIES.has(propName)) {
          addViolation('FORBIDDEN_PROPERTY_ACCESS', `Member access ".${propName}" is forbidden`, node);
        }
      } else if (node.computed) {
        const prop = node.property;

        // 3a. Literal string computed property: check forbidden property names & Math['random']
        if (prop.type === 'Literal' && typeof prop.value === 'string') {
          if (FORBIDDEN_PROPERTIES.has(prop.value) || (objName === 'Math' && prop.value === 'random')) {
            addViolation('FORBIDDEN_COMPUTED_PROPERTY', `Computed property ["${prop.value}"] is forbidden`, node);
          }
        }
        // 3b. Block TemplateLiteral as computed member key (e.g. x[`con${'structor'}`])
        else if (prop.type === 'TemplateLiteral') {
          addViolation('FORBIDDEN_DYNAMIC_MEMBER_KEY', 'TemplateLiteral computed member access is forbidden', node);
        }
        // 3c. Block string-concatenation computed member expressions (e.g. x['con' + 'structor'])
        else if (prop.type === 'BinaryExpression') {
          const concatInfo = inspectStringConcat(prop);
          if (concatInfo.hasString) {
            addViolation(
              'FORBIDDEN_DYNAMIC_MEMBER_KEY',
              `Dynamic string-concatenation computed member access is forbidden${concatInfo.folded ? ` (resolved "${concatInfo.folded}")` : ''}`,
              node
            );
          }
        }
        // 3d. Block CallExpression computed keys (e.g. x[['c','o'].join('')]) except pure numeric Math.* indexers
        else if (prop.type === 'CallExpression' && !isSafeNumericMathCall(prop)) {
          addViolation('FORBIDDEN_DYNAMIC_MEMBER_KEY', 'Function-call computed member access is forbidden', node);
        }
        // 3e. Block SequenceExpression / AssignmentExpression / ConditionalExpression with strings inside []
        else if (prop.type === 'SequenceExpression' || prop.type === 'AssignmentExpression') {
          addViolation('FORBIDDEN_DYNAMIC_MEMBER_KEY', `Computed member key of type ${prop.type} is forbidden`, node);
        }
      }
    }

    // 4. Static string concatenation obfuscation check anywhere in AST (e.g. `const k = 'con' + 'structor'`)
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const parentIsPlus = parent?.type === 'BinaryExpression' && parent.operator === '+';
      if (!parentIsPlus) {
        const info = inspectStringConcat(node);
        if (info.hasString && info.folded) {
          const lower = info.folded.trim().toLowerCase();
          if (OBFUSCATED_SENSITIVE_STRINGS.has(lower)) {
            addViolation('OBFUSCATED_FORBIDDEN_STRING', `Concatenated string resolves to forbidden token "${info.folded}"`, node);
          }
        }
      }
    }

    // 5. ObjectExpression computed keys or literal string keys with forbidden property names
    if (node.type === 'Property') {
      if (node.key?.type === 'Literal' && typeof node.key.value === 'string' && FORBIDDEN_PROPERTIES.has(node.key.value)) {
        addViolation('FORBIDDEN_OBJECT_KEY', `Object literal key "${node.key.value}" is forbidden`, node);
      }
      if (node.computed && node.key?.type === 'BinaryExpression' && inspectStringConcat(node.key).hasString) {
        addViolation('FORBIDDEN_DYNAMIC_OBJECT_KEY', 'String-concatenation computed object key is forbidden', node);
      }
    }

    // 5b. Stateless Smuggling Guard: block any mutation targeting top-level const bindings or aliases
    const isFunctionScopeNode = (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    );
    const isBlockScopeNode = node.type === 'BlockStatement' && !isFunctionScopeNode;
    const pushedScope = isFunctionScopeNode || isBlockScopeNode;

    if (pushedScope) {
      const frame = { locals: new Set(), aliases: new Set() };
      if (isFunctionScopeNode) {
        for (const p of node.params || []) collectPatternIdentifiers(p, frame.locals);
        if (node.id?.type === 'Identifier') frame.locals.add(node.id.name);
      }
      scopeStack.push(frame);
    }

    if (scopeStack.length > 0 && node.type === 'VariableDeclarator') {
      const currFrame = scopeStack[scopeStack.length - 1];
      const initRoot = getRootIdentifierName(node.init);
      if (initRoot && isTopLevelStateRef(initRoot) && node.id?.type === 'Identifier') {
        // Local variable directly aliases a top-level const object/array -> track mutations on it too!
        currFrame.aliases.add(node.id.name);
      } else {
        collectPatternIdentifiers(node.id, currFrame.locals);
      }
    }

    if (node.type === 'AssignmentExpression') {
      const targetRoot = getRootIdentifierName(node.left);
      if (isTopLevelStateRef(targetRoot)) {
        addViolation(
          'FORBIDDEN_TOP_LEVEL_MUTABLE_STATE',
          `Assignment mutating top-level binding "${targetRoot}" is forbidden (cross-bar state smuggling)`,
          node
        );
      }
    }

    if (node.type === 'UpdateExpression') {
      const targetRoot = getRootIdentifierName(node.argument);
      if (isTopLevelStateRef(targetRoot)) {
        addViolation(
          'FORBIDDEN_TOP_LEVEL_MUTABLE_STATE',
          `Update operator (${node.operator}) mutating top-level binding "${targetRoot}" is forbidden`,
          node
        );
      }
    }

    if (node.type === 'UnaryExpression' && node.operator === 'delete') {
      const targetRoot = getRootIdentifierName(node.argument);
      if (isTopLevelStateRef(targetRoot)) {
        addViolation(
          'FORBIDDEN_TOP_LEVEL_MUTABLE_STATE',
          `delete operator mutating top-level binding "${targetRoot}" is forbidden`,
          node
        );
      }
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee?.type === 'MemberExpression') {
        const methodName = getMemberMethodName(callee);
        if (methodName && MUTATING_COLLECTION_METHODS.has(methodName)) {
          const receiverRoot = getRootIdentifierName(callee.object);
          if (isTopLevelStateRef(receiverRoot)) {
            addViolation(
              'FORBIDDEN_TOP_LEVEL_MUTABLE_STATE',
              `Mutating method ".${methodName}()" on top-level binding "${receiverRoot}" is forbidden`,
              node
            );
          }
        }
        if (
          callee.object?.type === 'Identifier' &&
          callee.object.name === 'Object' &&
          (methodName === 'assign' || methodName === 'defineProperty' || methodName === 'defineProperties')
        ) {
          const targetRoot = getRootIdentifierName(node.arguments?.[0]);
          if (isTopLevelStateRef(targetRoot)) {
            addViolation(
              'FORBIDDEN_TOP_LEVEL_MUTABLE_STATE',
              `Object.${methodName}() mutating top-level binding "${targetRoot}" is forbidden`,
              node
            );
          }
        }
      }
    }

    // 6. Anti-cheating heuristics: hardcoded Unix timestamps, ISO calendar dates, raw price-level memorization
    if (node.type === 'Literal') {
      if (typeof node.value === 'number' && isHardcodedUnixTimestamp(node.value)) {
        addViolation('CHEAT_HARDCODED_TIMESTAMP', `Hardcoded Unix timestamp literal (${node.value}) is forbidden`, node);
      }
      if (typeof node.value === 'string' && !isManifestMetadataContext(ancestors) && ISO_DATE_LITERAL_REGEX.test(node.value)) {
        addViolation('CHEAT_HARDCODED_DATE', `Hardcoded ISO calendar date literal ("${node.value}") is forbidden`, node);
      }
      if (typeof node.value === 'string' && !isManifestMetadataContext(ancestors) && PAIR_DIRECTION_COMBO_REGEX.test(node.value.trim())) {
        addViolation(
          'ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION',
          `Hardcoded pair-direction key literal ("${node.value}") is forbidden (directional filtering must use dynamic market/HTF indicators)`,
          node
        );
      }
    }

    if (
      node.type === 'BinaryExpression' &&
      ['<', '<=', '>', '>=', '==', '===', '!=', '!=='].includes(node.operator)
    ) {
      const leftPriceRightLit = isDirectRawPriceAccess(node.left) && isSuspiciousRawPriceLiteral(node.right);
      const rightPriceLeftLit = isDirectRawPriceAccess(node.right) && isSuspiciousRawPriceLiteral(node.left);
      if (leftPriceRightLit || rightPriceLeftLit) {
        addViolation(
          'CHEAT_RAW_PRICE_MEMORIZATION',
          'Direct comparison of raw OHLC/price field against a hardcoded price level is forbidden (use normalized indicator/ATR/pip logic)',
          node
        );
      }
      if (
        !isManifestMetadataContext(ancestors) &&
        ((isDateClockExpression(node.left) && isCalendarYearLiteral(node.right)) ||
          (isDateClockExpression(node.right) && isCalendarYearLiteral(node.left)))
      ) {
        addViolation(
          'CHEAT_CALENDAR_DATE_CONDITIONAL',
          'Calendar date/year conditional filtering on snapshot timestamps is forbidden (prevents historical fold memorization)',
          node
        );
      }

      // 6b. Anti-Overfit Weekday Blacklist Guard
      if (!isManifestMetadataContext(ancestors)) {
        const wdClass = isWeekdayExpression(node.left)
          ? classifyWeekdayLiteral(node.right)
          : (isWeekdayExpression(node.right) ? classifyWeekdayLiteral(node.left) : null);
        if (wdClass === 'MIDWEEK') {
          addViolation(
            'ANTI_OVERFIT_WEEKDAY_BAN',
            'Mid-week day-of-week blacklisting (Tue/Wed/Thu) is forbidden (use UTC hour-of-day session/microstructure gates only)',
            node
          );
        } else if (wdClass === 'MON_FRI' && !hasConjoinedHourGuard(node, ancestors)) {
          addViolation(
            'ANTI_OVERFIT_WEEKDAY_BAN',
            'Blanket full-day Monday/Friday exclusion without a narrow session/rollover hour guard is forbidden',
            node
          );
        }
      }
    }

    if (node.type === 'SwitchStatement' && !isManifestMetadataContext(ancestors) && isWeekdayExpression(node.discriminant)) {
      addViolation(
        'ANTI_OVERFIT_WEEKDAY_BAN',
        'Switch-based day-of-week blacklisting is forbidden (use UTC hour-of-day microstructure gates only)',
        node
      );
    }

    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      !isManifestMetadataContext(ancestors)
    ) {
      const mName = getMemberMethodName(node.callee);
      if (
        (mName === 'startsWith' || mName === 'includes' || mName === 'indexOf' || mName === 'match') &&
        isDateClockExpression(node.callee.object) &&
        node.arguments?.some((arg) => isCalendarYearLiteral(arg))
      ) {
        addViolation(
          'CHEAT_CALENDAR_DATE_CONDITIONAL',
          `Calendar date/year check (.${mName}()) on snapshot timestamp is forbidden`,
          node
        );
      }
      // Anti-overfit array/Set weekday blacklist check: e.g. `[1, 3].includes(utcDay)` or `['Mon','Wed'].includes(weekday)`
      if (
        (mName === 'includes' || mName === 'has' || mName === 'indexOf') &&
        node.arguments?.some((arg) => isWeekdayExpression(arg))
      ) {
        const arrElms = node.callee.object?.type === 'ArrayExpression' ? node.callee.object.elements : [];
        if (arrElms.some((el) => classifyWeekdayLiteral(el) !== null)) {
          addViolation(
            'ANTI_OVERFIT_WEEKDAY_BAN',
            'Collection-based day-of-week blacklisting is forbidden (use UTC hour-of-day microstructure gates only)',
            node
          );
        }
      }
    }

    // 6c. Anti-Overfit Hardcoded Pair-Direction Guard (Conditionals + Static Symbol->Direction Maps)
    if ((node.type === 'IfStatement' || node.type === 'ConditionalExpression') && !isManifestMetadataContext(ancestors)) {
      const hasSymInTest = astSubtreeHasSymbolMatch(node.test);
      const hasDirInTest = astSubtreeHasDirectionMatch(node.test);
      if (hasSymInTest && hasDirInTest) {
        addViolation(
          'ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION',
          'Hardcoded directional ban tied to a specific symbol name is forbidden (use dynamic HTF/EMA indicator alignment instead)',
          node
        );
      } else if (hasDirInTest) {
        // Also catch nested `if (symbol === 'XAUUSD') { if (dir === 'SELL') ... }`
        const enclosingSymIf = ancestors.some(
          (a) => a.type === 'IfStatement' && astSubtreeHasSymbolMatch(a.test)
        );
        if (enclosingSymIf) {
          addViolation(
            'ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION',
            'Nested hardcoded directional check inside a symbol-specific branch is forbidden (use dynamic indicator alignment instead)',
            node
          );
        }
      }
    }

    if (node.type === 'ObjectExpression' && !isManifestMetadataContext(ancestors)) {
      for (const prop of node.properties || []) {
        const keyName = getObjectPropKeyName(prop);
        if (!keyName) continue;
        const normKey = keyName.trim().toUpperCase().replace(/\.GK$/, '');
        if (KNOWN_SYMBOL_LITERALS.has(normKey) && isHardcodedPairDirectionObjectValue(prop.value)) {
          addViolation(
            'ANTI_OVERFIT_HARDCODED_PAIR_DIRECTION',
            `Static symbol-to-direction mapping for "${keyName}" is forbidden (directional bias must be dynamic via indicators)`,
            prop
          );
        }
      }
    }

    // Traverse children generically across ESTree keys
    ancestors.push(node);
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (let i = 0; i < child.length; i++) {
          if (child[i] && typeof child[i].type === 'string') {
            visit(child[i], node, key, depth + 1, ancestors);
          }
        }
      } else if (child && typeof child.type === 'string') {
        visit(child, node, key, depth + 1, ancestors);
      }
    }
    ancestors.pop();
    if (pushedScope) scopeStack.pop();
  }

  visit(ast, null, null, 0, []);

  if (requireContractExports) {
    const hasNamedContract = exportedNames.has('manifest') && exportedNames.has('evaluateSnapshot');
    if (!hasNamedContract && !hasDefaultExport) {
      addViolation(
        'MISSING_CONTRACT_EXPORTS',
        'Strategy module must export `manifest` and `evaluateSnapshot` (named exports or default export)'
      );
    }
  }

  // Deduplicate identical violations on the same line+code
  const seen = new Set();
  const deduped = [];
  for (const v of violations) {
    const k = `${v.code}|${v.line}|${v.message}`;
    if (!seen.has(k)) {
      seen.add(k);
      deduped.push(v);
    }
  }

  return {
    passed: deduped.length === 0,
    violations: deduped,
    stats: {
      bytes: byteLength,
      nodeCount,
      maxDepth,
      exports: Array.from(exportedNames)
    },
    ast: deduped.length === 0 ? ast : null
  };
}

export default Object.freeze({
  AST_GATE_LIMITS,
  FORBIDDEN_IDENTIFIERS,
  FORBIDDEN_PROPERTIES,
  MUTATING_COLLECTION_METHODS,
  verifyStrategySourceAst
});
