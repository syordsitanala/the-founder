/**
 * ============================================================================
 * sandboxRunner.js — Defense-in-Depth Worker Sandbox Orchestrator (Phase 3)
 * ============================================================================
 * Executes untrusted strategy candidates through a multi-layer zero-trust gate:
 *
 *   Layer 1: `astSecurityGate.js` (Acorn ESM ESTree verification)
 *   Layer 2: Dedicated `node:worker_threads` Worker with:
 *              • `env: {}` (zero host secrets / API keys in worker environment)
 *              • Strict `resourceLimits` (128 MB old gen, 32 MB young gen)
 *              • Hard `500ms` watchdog calling `worker.terminate()` on timeout
 *   Layer 3: Null-prototype `node:vm` context with `codeGeneration: { strings: false, wasm: false }`,
 *            in-realm pure indicator toolkit (zero host-realm closures), frozen
 *            prototypes, and JSON-serialized realm boundaries.
 *   Layer 4: Host-side `strategyContract.js` validation (`manifest` + every
 *            returned `StrategySignalIntent`).
 * ============================================================================
 */

import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyStrategySourceAst } from './astSecurityGate.js';
import { validateStrategyModule, validateSignalIntent } from '../strategies/contract/strategyContract.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_FILE_PATH = path.join(__dirname, 'sandboxWorker.mjs');

export const SANDBOX_DEFAULTS = Object.freeze({
  EVAL_TIMEOUT_MS: 500,
  LOAD_TIMEOUT_MS: 1000,
  MAX_OLD_GEN_MB: 128,
  MAX_YOUNG_GEN_MB: 32,
  CODE_RANGE_MB: 16
});

function buildSandboxError(code, message, details = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.details = details;
  return err;
}

/**
 * Validates candidate manifest on host side before allowing any evaluations.
 */
function validateLoadedManifest(manifest) {
  validateStrategyModule({
    manifest,
    evaluateSnapshot: function sandboxPlaceholder() { return []; }
  });
  return Object.freeze({
    ...manifest,
    supportedSymbols: Object.freeze([...(manifest.supportedSymbols || [])])
  });
}

/**
 * Spawns an isolated, reusable `Worker` sandbox session for a candidate strategy
 * so multi-hundred-bar WFA runs amortize worker startup while preserving strict
 * per-evaluation `500ms` hard termination and `128 MB` memory caps.
 *
 * @param {string} candidateSource - Raw ESM strategy source code
 * @param {Object} [options]
 * @param {number} [options.timeoutMs=500] - Hard per-evaluation timeout (ms)
 * @param {number} [options.loadTimeoutMs=1000] - Hard startup/load timeout (ms)
 * @param {boolean} [options.skipAstCheck=false] - ONLY for Layer-2 red-team unit testing
 * @returns {Promise<{
 *   manifest: Object,
 *   astReport: Object|null,
 *   evaluateSnapshot: (snapshot: Object, evalOpts?: Object) => Promise<ReadonlyArray<Object>>,
 *   close: () => Promise<void>,
 *   isClosed: () => boolean
 * }>}
 */
export async function createSandboxSession(candidateSource, options = {}) {
  const {
    timeoutMs = SANDBOX_DEFAULTS.EVAL_TIMEOUT_MS,
    loadTimeoutMs = SANDBOX_DEFAULTS.LOAD_TIMEOUT_MS,
    maxOldGenerationSizeMb = SANDBOX_DEFAULTS.MAX_OLD_GEN_MB,
    maxYoungGenerationSizeMb = SANDBOX_DEFAULTS.MAX_YOUNG_GEN_MB,
    skipAstCheck = false
  } = options;

  let astReport = null;
  if (!skipAstCheck) {
    astReport = verifyStrategySourceAst(candidateSource);
    if (!astReport.passed) {
      const summary = astReport.violations.map((v) => `${v.code}${v.line ? `@L${v.line}` : ''}: ${v.message}`).join(' | ');
      throw buildSandboxError('AST_SECURITY_VIOLATION', summary, { violations: astReport.violations, stats: astReport.stats });
    }
  }

  const effectiveWorkerLoadTimeoutMs = options.loadTimeoutMs !== undefined
    ? loadTimeoutMs
    : Math.min(timeoutMs, loadTimeoutMs);

  const worker = new Worker(WORKER_FILE_PATH, {
    env: {}, // ZERO environment variables — strips all API keys, MT5 logins, tokens
    execArgv: [],
    resourceLimits: {
      maxOldGenerationSizeMb,
      maxYoungGenerationSizeMb,
      codeRangeSizeMb: SANDBOX_DEFAULTS.CODE_RANGE_MB
    },
    workerData: {
      candidateSource,
      loadTimeoutMs: effectiveWorkerLoadTimeoutMs
    }
  });

  let closed = false;
  let nextReqId = 1;
  let activePending = null; // { id, resolve, reject, timer }

  const forceTerminate = async (reasonCode, reasonMessage) => {
    if (closed) return;
    closed = true;
    const pending = activePending;
    activePending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(buildSandboxError(reasonCode, reasonMessage));
    }
    try {
      await worker.terminate();
    } catch { /* worker already terminated */ }
  };

  // Wait for Worker READY or INIT_ERROR with strict startup watchdog
  const manifest = await new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(initTimer);
      worker.off('message', onInitMsg);
      worker.off('error', onInitErr);
      worker.off('exit', onInitExit);
      fn(val);
    };

    const initTimer = setTimeout(() => {
      closed = true;
      worker.terminate().catch(() => {});
      done(reject, buildSandboxError('SANDBOX_LOAD_TIMEOUT', `Candidate failed to initialize within ${loadTimeoutMs}ms`));
    }, loadTimeoutMs);

    const onInitMsg = (msg) => {
      if (msg?.type === 'READY') {
        try {
          const parsed = JSON.parse(msg.manifestJson);
          const validated = validateLoadedManifest(parsed);
          done(resolve, validated);
        } catch (err) {
          closed = true;
          worker.terminate().catch(() => {});
          done(reject, buildSandboxError('STRATEGY_CONTRACT_INVALID', err.message));
        }
      } else if (msg?.type === 'INIT_ERROR') {
        closed = true;
        worker.terminate().catch(() => {});
        const isTimeout = /Script execution timed out/i.test(msg.error || '');
        done(reject, buildSandboxError(
          isTimeout ? 'SANDBOX_TIMEOUT' : 'SANDBOX_INIT_ERROR',
          msg.error || 'Unknown sandbox initialization failure'
        ));
      }
    };

    const onInitErr = (err) => {
      closed = true;
      worker.terminate().catch(() => {});
      const isOom = err?.code === 'ERR_WORKER_OUT_OF_MEMORY' || /heap out of memory|out of memory/i.test(err?.message || '');
      done(reject, buildSandboxError(
        isOom ? 'SANDBOX_OOM' : 'SANDBOX_WORKER_ERROR',
        err?.message || String(err)
      ));
    };

    const onInitExit = (code) => {
      closed = true;
      if (!settled) {
        done(reject, buildSandboxError('SANDBOX_WORKER_EXITED', `Worker exited unexpectedly during init (code ${code})`));
      }
    };

    worker.on('message', onInitMsg);
    worker.on('error', onInitErr);
    worker.on('exit', onInitExit);
  });

  // Persistent runtime handlers for EVAL messages & OOM/crash protection
  worker.on('message', (msg) => {
    if (!msg || msg.type !== 'RESULT') return;
    if (!activePending || activePending.id !== msg.id) return;
    const pending = activePending;
    activePending = null;
    clearTimeout(pending.timer);

    if (msg.ok) {
      pending.resolve(msg.intentsJson);
    } else {
      const isTimeout = /Script execution timed out/i.test(msg.error || '');
      const errCode = isTimeout
        ? 'SANDBOX_TIMEOUT'
        : (/STRATEGY_CONTRACT_VIOLATION/i.test(msg.error || '') ? 'STRATEGY_CONTRACT_VIOLATION' : 'SANDBOX_RUNTIME_ERROR');
      pending.reject(buildSandboxError(errCode, msg.error || 'Unknown runtime error'));
    }
  });

  worker.on('error', (err) => {
    const isOom = err?.code === 'ERR_WORKER_OUT_OF_MEMORY' || /heap out of memory|out of memory/i.test(err?.message || '');
    forceTerminate(isOom ? 'SANDBOX_OOM' : 'SANDBOX_WORKER_ERROR', err?.message || String(err));
  });

  worker.on('exit', (code) => {
    if (!closed) {
      forceTerminate('SANDBOX_WORKER_EXITED', `Worker exited unexpectedly (code ${code})`);
    }
  });

  /**
   * Evaluates a single frozen `PortfolioMarketSnapshot` inside the isolated worker
   * with a hard `500ms` watchdog that calls `worker.terminate()` on timeout.
   */
  async function evaluateSnapshot(snapshot, evalOpts = {}) {
    if (closed) {
      throw buildSandboxError('SANDBOX_CLOSED', 'Sandbox worker session is already closed or terminated');
    }
    if (activePending) {
      throw buildSandboxError('SANDBOX_CONCURRENT_CALL', 'Sandbox session only accepts serial evaluation calls');
    }
    if (!snapshot || typeof snapshot !== 'object') {
      throw buildSandboxError('INVALID_SNAPSHOT', 'snapshot must be a non-null object');
    }

    const effectiveTimeoutMs = Number(evalOpts.timeoutMs ?? timeoutMs);
    const snapshotJson = JSON.stringify(snapshot);
    const id = nextReqId++;

    const intentsJson = await new Promise((resolve, reject) => {
      // Host-side hard watchdog: terminates the worker OS thread immediately if candidate hangs
      const timer = setTimeout(() => {
        forceTerminate('SANDBOX_TIMEOUT', `Candidate evaluation exceeded hard ${effectiveTimeoutMs}ms watchdog and was terminated`);
      }, effectiveTimeoutMs);

      activePending = { id, resolve, reject, timer };
      worker.postMessage({
        id,
        type: 'EVAL',
        snapshotJson,
        timeoutMs: Math.max(50, effectiveTimeoutMs - 25)
      });
    });

    let rawIntents;
    try {
      rawIntents = JSON.parse(intentsJson);
    } catch (err) {
      throw buildSandboxError('STRATEGY_CONTRACT_VIOLATION', `Malformed JSON intents returned from sandbox: ${err.message}`);
    }

    if (!Array.isArray(rawIntents)) {
      throw buildSandboxError('STRATEGY_CONTRACT_VIOLATION', 'Candidate did not return an Array of intents');
    }

    const seenSymbols = new Set();
    const validated = [];
    for (const item of rawIntents) {
      let clean;
      try {
        clean = validateSignalIntent(item, snapshot, manifest);
      } catch (err) {
        throw buildSandboxError('STRATEGY_CONTRACT_VIOLATION', err.message);
      }
      if (seenSymbols.has(clean.symbol)) {
        throw buildSandboxError('STRATEGY_CONTRACT_VIOLATION', `Duplicate intent emitted for symbol "${clean.symbol}"`);
      }
      seenSymbols.add(clean.symbol);
      validated.push(clean);
    }

    return Object.freeze(validated);
  }

  async function close() {
    if (closed) return;
    closed = true;
    const pending = activePending;
    activePending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(buildSandboxError('SANDBOX_CLOSED', 'Sandbox session closed while evaluation was pending'));
    }
    try {
      worker.postMessage({ type: 'CLOSE' });
    } catch { /* ignore */ }
    try {
      await worker.terminate();
    } catch { /* ignore */ }
  }

  return Object.freeze({
    manifest,
    astReport,
    evaluateSnapshot,
    close,
    isClosed: () => closed
  });
}

/**
 * Runtime stateless-determinism verification on a live Worker session:
 * evaluates `snapshotA -> snapshotB -> snapshotA` sequentially on the SAME
 * worker session and asserts `JSON.stringify(resA1) === JSON.stringify(resA2)`.
 *
 * Catches any sneaky cross-bar mutable state smuggling that bypassed static analysis.
 */
export async function verifyStatelessDeterminism(session, snapshotA, snapshotB, evalOpts = {}) {
  if (!session || typeof session.evaluateSnapshot !== 'function') {
    throw buildSandboxError('INVALID_SANDBOX_SESSION', 'verifyStatelessDeterminism requires an active sandbox session');
  }
  if (!snapshotA || !snapshotB) {
    throw buildSandboxError('INVALID_SNAPSHOT', 'verifyStatelessDeterminism requires two snapshots (snapshotA, snapshotB)');
  }

  const resA1 = await session.evaluateSnapshot(snapshotA, evalOpts);
  const resB = await session.evaluateSnapshot(snapshotB, evalOpts);
  const resA2 = await session.evaluateSnapshot(snapshotA, evalOpts);

  const jsonA1 = JSON.stringify(resA1);
  const jsonA2 = JSON.stringify(resA2);

  if (jsonA1 !== jsonA2) {
    throw buildSandboxError(
      'NON_DETERMINISTIC_STATE',
      'Strategy output diverged across A -> B -> A replay on the same worker session (mutable cross-bar state detected)',
      { resA1, resA2 }
    );
  }

  return Object.freeze({
    deterministic: true,
    intentsA: resA1,
    intentsB: resB
  });
}

/**
 * Convenience one-shot helper: validates AST, spawns isolated Worker, evaluates
 * a single snapshot, validates returned intents, and terminates the Worker.
 */
export async function runCandidateInSandbox(candidateSource, snapshot, options = {}) {
  const session = await createSandboxSession(candidateSource, options);
  try {
    const intents = await session.evaluateSnapshot(snapshot, options);
    return {
      ok: true,
      manifest: session.manifest,
      astReport: session.astReport,
      intents
    };
  } finally {
    await session.close();
  }
}

export default Object.freeze({
  SANDBOX_DEFAULTS,
  createSandboxSession,
  verifyStatelessDeterminism,
  runCandidateInSandbox
});
