/**
 * ============================================================================
 * sandboxWorker.mjs — Isolated Worker Thread + Null-Prototype VM Realm (Phase 3)
 * ============================================================================
 * Spawned by `sandboxRunner.js` with `env: {}` and strict V8 `resourceLimits`.
 *
 * Defense-in-Depth Layers Inside Worker:
 *   1. `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`
 *      disables runtime eval / new Function / WebAssembly at the V8 engine level.
 *   2. Pure `instrumentSpecs` + `indicatorLibrary` are compiled & instantiated
 *      strictly INSIDE the isolated VM context -> ZERO host-realm closures leak.
 *   3. Dangerous globals (`Date`, `Intl`, `Function`, `eval`, `Proxy`, `Reflect`,
 *      `Symbol`, `WebAssembly`, `SharedArrayBuffer`, `Atomics`, etc.) are
 *      removed/locked before candidate code loads, while the pure toolkit keeps
 *      only its private closure reference for deterministic ISO timestamp math.
 *   4. Intrinsic prototypes (`Object.prototype`, `Array.prototype`, etc.) are
 *      frozen inside the VM to neutralize prototype-pollution attacks.
 *   5. Snapshots enter and intents exit strictly across a JSON string boundary.
 * ============================================================================
 */

import { parentPort, workerData } from 'node:worker_threads';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');

/**
 * Strips ESM import/export declarations from our controlled pure library files
 * using exact Acorn AST offsets so multi-line exports never leave broken syntax.
 */
function stripInternalLibraryEsm(code) {
  const ast = acorn.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    allowReturnOutsideFunction: false
  });
  const edits = [];
  for (const stmt of ast.body) {
    if (stmt.type === 'ImportDeclaration' || stmt.type === 'ExportDefaultDeclaration' || stmt.type === 'ExportAllDeclaration') {
      edits.push({ start: stmt.start, end: stmt.end, text: '' });
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration) {
        edits.push({ start: stmt.start, end: stmt.declaration.start, text: '' });
      } else {
        edits.push({ start: stmt.start, end: stmt.end, text: '' });
      }
    }
  }
  edits.sort((a, b) => b.start - a.start);
  let out = code;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

/**
 * Builds the in-realm pure indicator toolkit bootstrap script executed strictly
 * inside the isolated VM context (zero host-realm functions).
 */
function buildInRealmToolkitBootstrap() {
  const specsSrc = stripInternalLibraryEsm(
    fs.readFileSync(path.join(SRC_ROOT, 'config', 'instrumentSpecs.js'), 'utf8')
  );
  const indSrc = stripInternalLibraryEsm(
    fs.readFileSync(path.join(SRC_ROOT, 'indicators', 'indicatorLibrary.js'), 'utf8')
  );

  return `
    const __DEEP_FREEZE__ = (function () {
      const freeze = Object.freeze;
      const getOwnPropertyNames = Object.getOwnPropertyNames;
      const isFrozen = Object.isFrozen;
      return function deepFreeze(obj) {
        if (obj === null || typeof obj !== 'object') return obj;
        freeze(obj);
        const keys = getOwnPropertyNames(obj);
        for (let i = 0; i < keys.length; i++) {
          const val = obj[keys[i]];
          if (val !== null && typeof val === 'object' && !isFrozen(val)) {
            deepFreeze(val);
          }
        }
        return obj;
      };
    })();

    const __TOOLKIT__ = (function () {
      'use strict';
      const Date = globalThis.Date;
      const Intl = globalThis.Intl;
      ${specsSrc}
      ${indSrc}
      return createFrozenIndicatorToolkit();
    })();

    // Freeze built-in prototypes BEFORE removing global references to Function/etc.
    (function () {
      const intrinsics = [
        Object.prototype,
        Array.prototype,
        String.prototype,
        Number.prototype,
        Boolean.prototype,
        Function.prototype,
        Map.prototype,
        Set.prototype,
        Math
      ];
      for (let i = 0; i < intrinsics.length; i++) {
        try { Object.freeze(intrinsics[i]); } catch {}
      }

      const blocked = [
        'Date',
        'Intl',
        'Function',
        'eval',
        'Proxy',
        'Reflect',
        'Symbol',
        'WebAssembly',
        'SharedArrayBuffer',
        'Atomics',
        'FinalizationRegistry',
        'WeakRef'
      ];
      for (let i = 0; i < blocked.length; i++) {
        const k = blocked[i];
        try { delete globalThis[k]; } catch {}
        try {
          Object.defineProperty(globalThis, k, {
            value: undefined,
            writable: false,
            configurable: false
          });
        } catch {}
      }
    })();
  `;
}

/**
 * Rewrites ESM top-level `export` statements in a candidate script into a
 * self-contained strict IIFE returning `{ manifest, evaluateSnapshot }` using
 * exact Acorn AST character ranges.
 */
function wrapCandidateEsmForVm(sourceCode) {
  const ast = acorn.parse(sourceCode, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    allowReturnOutsideFunction: false
  });

  const edits = [];
  const exportedMap = new Map(); // exportedName -> localName
  let hasDefaultExport = false;

  for (const stmt of ast.body) {
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration) {
        // Strip leading `export ` keyword up to declaration start
        edits.push({ start: stmt.start, end: stmt.declaration.start, text: '' });
        if (stmt.declaration.type === 'VariableDeclaration') {
          for (const d of stmt.declaration.declarations) {
            if (d.id?.type === 'Identifier') {
              exportedMap.set(d.id.name, d.id.name);
            }
          }
        } else if (stmt.declaration.id?.type === 'Identifier') {
          exportedMap.set(stmt.declaration.id.name, stmt.declaration.id.name);
        }
      } else {
        // `export { a, b as c };` -> remove statement, record mapping
        edits.push({ start: stmt.start, end: stmt.end, text: '' });
        for (const spec of stmt.specifiers || []) {
          if (spec.local?.name && spec.exported?.name) {
            exportedMap.set(spec.exported.name, spec.local.name);
          }
        }
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      hasDefaultExport = true;
      const decl = stmt.declaration;
      if (
        (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') &&
        decl.id?.name
      ) {
        edits.push({ start: stmt.start, end: decl.start, text: '' });
        edits.push({
          start: stmt.end,
          end: stmt.end,
          text: `\nconst __DEFAULT_EXPORT__ = ${decl.id.name};`
        });
      } else {
        edits.push({
          start: stmt.start,
          end: decl.start,
          text: 'const __DEFAULT_EXPORT__ = '
        });
      }
    }
  }

  // Apply edits from back to front so offsets stay exact
  edits.sort((a, b) => b.start - a.start);
  let body = sourceCode;
  for (const e of edits) {
    body = body.slice(0, e.start) + e.text + body.slice(e.end);
  }

  const manifestExpr = exportedMap.has('manifest')
    ? exportedMap.get('manifest')
    : (hasDefaultExport ? '(__DEFAULT_EXPORT__ && __DEFAULT_EXPORT__.manifest)' : 'undefined');
  const evalExpr = exportedMap.has('evaluateSnapshot')
    ? exportedMap.get('evaluateSnapshot')
    : (hasDefaultExport ? '(__DEFAULT_EXPORT__ && __DEFAULT_EXPORT__.evaluateSnapshot)' : 'undefined');

  return `
    const __CANDIDATE_MODULE__ = (function () {
      'use strict';
      ${body}
      const __m__ = ${manifestExpr};
      const __fn__ = ${evalExpr};
      return { manifest: __m__, evaluateSnapshot: __fn__ };
    })();
  `;
}

function initIsolatedContext(candidateSource, loadTimeoutMs) {
  const ctx = vm.createContext(Object.create(null), {
    name: 'teruna-strategy-sandbox',
    codeGeneration: {
      strings: false,
      wasm: false
    }
  });

  // 1. Instantiate pure indicator toolkit strictly inside the VM realm
  const toolkitScript = new vm.Script(buildInRealmToolkitBootstrap(), {
    filename: 'in-realm-indicator-toolkit.js'
  });
  toolkitScript.runInContext(ctx, { timeout: 2000 });

  // 2. Compile and load candidate inside the hardened VM realm
  const wrappedCandidate = wrapCandidateEsmForVm(candidateSource);
  const candidateScript = new vm.Script(wrappedCandidate, {
    filename: 'candidate.strategy.js'
  });
  candidateScript.runInContext(ctx, { timeout: loadTimeoutMs });

  // 3. Extract & validate manifest + function type across JSON boundary
  const metaScript = new vm.Script(
    `
      (function () {
        'use strict';
        if (!__CANDIDATE_MODULE__ || typeof __CANDIDATE_MODULE__ !== 'object') {
          throw new Error('SANDBOX_LOAD_ERROR: candidate module failed to initialize');
        }
        const m = __CANDIDATE_MODULE__.manifest;
        const fn = __CANDIDATE_MODULE__.evaluateSnapshot;
        if (!m || typeof m !== 'object') {
          throw new Error('STRATEGY_CONTRACT_INVALID: manifest object is required');
        }
        if (typeof fn !== 'function') {
          throw new Error('STRATEGY_CONTRACT_INVALID: evaluateSnapshot function is required');
        }
        return JSON.stringify(m);
      })()
    `,
    { filename: 'extract-manifest.js' }
  );
  const manifestJson = metaScript.runInContext(ctx, { timeout: loadTimeoutMs });

  // 4. Precompile evaluation harness script (strict JSON boundary in & out)
  const evalScript = new vm.Script(
    `
      (function () {
        'use strict';
        const rawSnap = __RAW_SNAPSHOT_JSON__;
        __RAW_SNAPSHOT_JSON__ = '';
        const snap = JSON.parse(rawSnap);
        __DEEP_FREEZE__(snap);
        const res = __CANDIDATE_MODULE__.evaluateSnapshot(snap, __TOOLKIT__);
        if (res && typeof res.then === 'function') {
          throw new Error('STRATEGY_CONTRACT_VIOLATION: evaluateSnapshot returned a Promise');
        }
        if (!Array.isArray(res)) {
          throw new Error('STRATEGY_CONTRACT_VIOLATION: evaluateSnapshot must return an Array');
        }
        return JSON.stringify(res);
      })()
    `,
    { filename: 'eval-snapshot.js' }
  );

  return { ctx, evalScript, manifestJson };
}

// ============================================================================
// WORKER LIFECYCLE & MESSAGE LOOP
// ============================================================================

let sandboxState = null;

try {
  const { candidateSource, loadTimeoutMs = 500 } = workerData || {};
  sandboxState = initIsolatedContext(candidateSource, loadTimeoutMs);
  parentPort.postMessage({
    type: 'READY',
    manifestJson: sandboxState.manifestJson
  });
} catch (err) {
  parentPort.postMessage({
    type: 'INIT_ERROR',
    error: err?.message || String(err),
    name: err?.name || 'Error'
  });
  parentPort.close();
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'CLOSE') {
    process.exit(0);
  }
  if (msg.type !== 'EVAL') return;

  const { id, snapshotJson, timeoutMs = 500 } = msg;
  try {
    sandboxState.ctx.__RAW_SNAPSHOT_JSON__ = snapshotJson;
    const intentsJson = sandboxState.evalScript.runInContext(sandboxState.ctx, {
      timeout: timeoutMs
    });
    parentPort.postMessage({
      id,
      type: 'RESULT',
      ok: true,
      intentsJson
    });
  } catch (err) {
    parentPort.postMessage({
      id,
      type: 'RESULT',
      ok: false,
      error: err?.message || String(err),
      name: err?.name || 'Error',
      code: err?.code || null
    });
  }
});
