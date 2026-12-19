/**
 * ============================================================================
 * strategyRegistry.js — Versioned Candidate Ledger & Holdout Budget Tracker (Phase 4A)
 * ============================================================================
 * Manages staged strategy candidate lifecycles with strict zero-trust invariants:
 *   1. Immutable SHA-256 fingerprint for every registered candidate source.
 *   2. Enforces Focused Mutation Discipline (1 falsifiable hypothesis, 1–2
 *      changed parameter/filter dimensions per cycle).
 *   3. Strictly FORBIDS automated promotion to `LIVE` in Phase 4A — maximum
 *      automated promotion target is `SHADOW` (paper virtual ledger).
 *   4. Caps concurrent active Shadow strategies (`MAX_CONCURRENT_SHADOW = 3`).
 *   5. Tracks monotonic `holdoutEvalCount` budget in rolling 30-day window to
 *      prevent repeated Holdout probing / implicit overfitting.
 *   6. Enforces Guardrail #3: Holdout rejections are stored with opaque LLM-safe
 *      status `REJECTED_AT_SEALED_GATE`; internal audit metrics remain under
 *      `_sealedAdminOnly` and are NEVER exposed by `getLlmVisibleHistory()`.
 * ============================================================================
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import admin from 'firebase-admin';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_BASELINE_STRATEGY_PATH = path.resolve(
  __dirname,
  '../strategies/baseline/regimeAdaptive2026.strategy.js'
);

export const REGISTRY_COLLECTION = 'founder_strategy_registry';
export const HOLDOUT_BUDGET_DOC = '_holdout_budget';
export const MAX_CONCURRENT_SHADOW = 3;
export const MAX_CONCURRENT_LIVE_CANARY = 1;
export const DEFAULT_HOLDOUT_BUDGET_LIMIT = 10;
export const DEFAULT_HOLDOUT_BUDGET_WINDOW_DAYS = 30;
export const MAX_MUTATION_DIMENSIONS = 2;
export const BASELINE_MIRROR_KEY = 'strat_regime_adaptive_2026@1.0.0';
export const PHASE5_APPROVAL_PROOF_TYPE = 'PHASE5_FOUNDER_MANUAL_APPROVAL';

export const STRATEGY_LIFECYCLE_STATES = Object.freeze([
  'STAGED',
  'SCREENING',
  'VALIDATED',
  'SHADOW',
  'LIVE_CANARY',
  'ROLLED_BACK',
  'QUARANTINED',
  'RETIRED',
  'REJECTED',
  'REJECTED_STAGE2_ABSOLUTE_FLOOR',
  'REJECTED_AT_SEALED_GATE'
]);

const VALID_STATE_SET = new Set(STRATEGY_LIFECYCLE_STATES);

export function computeSourceSha256(sourceCode) {
  return crypto.createHash('sha256').update(String(sourceCode || ''), 'utf8').digest('hex');
}

export function computePhase5ApprovalProofDigest({
  strategyId,
  sourceSha256,
  ticketSha256,
  approvalPhrase,
  approvedBy,
  approvedAtUtc
}) {
  const canonical = JSON.stringify({
    proofType: PHASE5_APPROVAL_PROOF_TYPE,
    strategyId: String(strategyId || ''),
    sourceSha256: String(sourceSha256 || ''),
    ticketSha256: String(ticketSha256 || ''),
    approvalPhrase: String(approvalPhrase || ''),
    approvedBy: String(approvedBy || ''),
    approvedAtUtc: String(approvedAtUtc || '')
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function makeStrategyKey(id, version) {
  return `${String(id).trim()}@${String(version).trim()}`;
}

function cloneJson(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

function createEmptyState() {
  return {
    schemaVersion: '1.0',
    strategies: {},
    holdoutBudget: {
      totalAllTime: 0,
      evalLog: [] // { atUtc, strategyKey, actor }
    }
  };
}

/**
 * Creates a Strategy Registry instance backed by:
 *   • `mode: 'memory'`    — fast deterministic in-memory store (unit tests)
 *   • `mode: 'file'`      — atomic local JSON ledger (`filePath`)
 *   • `mode: 'firestore'` — Cloud Firestore `founder_strategy_registry`
 */
export function createStrategyRegistry({
  mode = 'memory',
  filePath = null,
  holdoutBudgetLimit = DEFAULT_HOLDOUT_BUDGET_LIMIT,
  holdoutBudgetWindowDays = DEFAULT_HOLDOUT_BUDGET_WINDOW_DAYS,
  maxConcurrentShadow = MAX_CONCURRENT_SHADOW,
  nowFn = () => new Date()
} = {}) {
  let state = createEmptyState();

  const loadFromFile = () => {
    if (mode !== 'file' || !filePath) return;
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      state = {
        schemaVersion: parsed.schemaVersion || '1.0',
        strategies: parsed.strategies || {},
        holdoutBudget: parsed.holdoutBudget || { totalAllTime: 0, evalLog: [] }
      };
    }
  };

  const persistToFile = () => {
    if (mode !== 'file' || !filePath) return;
    fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  };

  const getFirestoreDb = () => {
    if (mode !== 'firestore') return null;
    if (!admin.apps?.length) {
      throw new Error('STRATEGY_REGISTRY_ERROR: firebase-admin is not initialized for firestore mode');
    }
    return admin.firestore();
  };

  if (mode === 'file') {
    loadFromFile();
  }

  async function saveStrategyRecord(record) {
    state.strategies[record.strategyKey] = record;
    if (mode === 'file') {
      persistToFile();
    } else if (mode === 'firestore') {
      const db = getFirestoreDb();
      await db.collection(REGISTRY_COLLECTION).doc(record.strategyKey).set(record, { merge: true });
    }
  }

  async function saveBudgetState() {
    if (mode === 'file') {
      persistToFile();
    } else if (mode === 'firestore') {
      const db = getFirestoreDb();
      await db.collection(REGISTRY_COLLECTION).doc(HOLDOUT_BUDGET_DOC).set(state.holdoutBudget, { merge: true });
    }
  }

  async function hydrateFromFirestoreIfNeeded() {
    if (mode !== 'firestore') return;
    const db = getFirestoreDb();
    const snap = await db.collection(REGISTRY_COLLECTION).get();
    const next = createEmptyState();
    snap.forEach((doc) => {
      if (doc.id === HOLDOUT_BUDGET_DOC) {
        next.holdoutBudget = doc.data() || next.holdoutBudget;
      } else {
        next.strategies[doc.id] = doc.data();
      }
    });
    state = next;
  }

  /**
   * Registers a new staged candidate strategy into the ledger in state `STAGED`.
   * Enforces Focused Mutation Discipline (`1..2` changed dimensions + falsifiable hypothesis).
   */
  async function registerCandidate({
    id,
    version,
    parentVersionId = 'strat_regime_adaptive_2026@1.0.0',
    parentStrategyId = undefined,
    parentSha256 = null,
    generation = null,
    lineagePath = null,
    stagingFilePath = null,
    sourceCode,
    hypothesis,
    changedDimensions = [],
    mutationSummary = '',
    deploymentProfile = null,
    createdBy = 'LLM_CANDIDATE',
    role = 'CHALLENGER',
    isBaselineMirror = false
  }) {
    if (!id || !version) {
      throw new Error('REGISTRY_INVALID_CANDIDATE: id and version are required');
    }
    if (typeof sourceCode !== 'string' || !sourceCode.trim()) {
      throw new Error('REGISTRY_INVALID_CANDIDATE: sourceCode is required');
    }
    if (typeof hypothesis !== 'string' || hypothesis.trim().length < 10) {
      throw new Error('REGISTRY_INVALID_CANDIDATE: falsifiable hypothesis (>= 10 chars) is required');
    }
    const cleanDims = Array.isArray(changedDimensions)
      ? Array.from(new Set(changedDimensions.map((d) => String(d || '').trim()).filter(Boolean)))
      : [];
    if (!isBaselineMirror && (cleanDims.length < 1 || cleanDims.length > MAX_MUTATION_DIMENSIONS)) {
      throw new Error(
        `FOCUSED_MUTATION_VIOLATION: candidate must change 1..${MAX_MUTATION_DIMENSIONS} dimensions (got ${cleanDims.length}: [${cleanDims.join(', ')}])`
      );
    }

    const strategyKey = makeStrategyKey(id, version);
    const nowIso = nowFn().toISOString();
    const sha256 = computeSourceSha256(sourceCode);

    // Resolve Phase 4D lineage metadata (parentStrategyId, parentSha256, generation, lineagePath)
    const rawParent = parentStrategyId !== undefined ? parentStrategyId : parentVersionId;
    const resolvedParentId = isBaselineMirror
      ? null
      : (rawParent ? String(rawParent).trim() : BASELINE_MIRROR_KEY);
    const parentRec = resolvedParentId ? state.strategies[resolvedParentId] : null;
    const resolvedParentSha256 = isBaselineMirror
      ? null
      : (parentSha256 ? String(parentSha256).trim() : (parentRec?.sha256 || null));

    let resolvedGeneration;
    if (isBaselineMirror) {
      resolvedGeneration = 0;
    } else if (Number.isInteger(generation) && generation >= 0) {
      resolvedGeneration = generation;
    } else if (parentRec && Number.isInteger(parentRec.generation)) {
      resolvedGeneration = parentRec.generation + 1;
    } else if (resolvedParentId === BASELINE_MIRROR_KEY) {
      resolvedGeneration = 1;
    } else {
      resolvedGeneration = 1;
    }

    let resolvedLineagePath;
    if (Array.isArray(lineagePath) && lineagePath.length > 0) {
      resolvedLineagePath = lineagePath.map((k) => String(k).trim()).filter(Boolean);
      if (resolvedLineagePath[resolvedLineagePath.length - 1] !== strategyKey) {
        resolvedLineagePath.push(strategyKey);
      }
    } else if (isBaselineMirror) {
      resolvedLineagePath = [strategyKey];
    } else if (parentRec && Array.isArray(parentRec.lineagePath) && parentRec.lineagePath.length > 0) {
      resolvedLineagePath = [...parentRec.lineagePath, strategyKey];
    } else if (resolvedParentId && resolvedParentId !== BASELINE_MIRROR_KEY) {
      resolvedLineagePath = [BASELINE_MIRROR_KEY, resolvedParentId, strategyKey];
    } else {
      resolvedLineagePath = [BASELINE_MIRROR_KEY, strategyKey];
    }

    const record = {
      strategyKey,
      id: String(id).trim(),
      version: String(version).trim(),
      parentVersionId: resolvedParentId,
      parentStrategyId: resolvedParentId,
      parentSha256: resolvedParentSha256,
      generation: resolvedGeneration,
      lineagePath: resolvedLineagePath,
      createdBy: String(createdBy || 'LLM_CANDIDATE'),
      role: isBaselineMirror ? 'SHADOW_MIRROR' : String(role || 'CHALLENGER'),
      isBaselineMirror: Boolean(isBaselineMirror),
      stagingFilePath: stagingFilePath ? String(stagingFilePath) : null,
      sha256,
      sourceBytes: Buffer.byteLength(sourceCode, 'utf8'),
      hypothesis: hypothesis.trim(),
      changedDimensions: cleanDims,
      mutationSummary: String(mutationSummary || '').trim(),
      deploymentProfile: deploymentProfile ? cloneJson(deploymentProfile) : null,
      state: 'STAGED',
      opaqueStatusForLlm: 'STAGED',
      llmFeedbackSummary: null,
      screeningSummary: null,
      _sealedAdminOnly: null,
      createdAtUtc: nowIso,
      updatedAtUtc: nowIso,
      stateHistory: [
        { state: 'STAGED', atUtc: nowIso, note: isBaselineMirror ? 'Registered Baseline Shadow Mirror (read-only control)' : 'Registered in isolated staging ledger' }
      ]
    };

    await saveStrategyRecord(record);
    return cloneJson(record);
  }

  /**
   * Transitions a registered candidate to a validated Phase 4A lifecycle state.
   * Strictly FORBIDS any automated transition to `LIVE` or unapproved `LIVE_CANARY`.
   */
  async function transitionState(strategyKey, nextState, metadata = {}) {
    const upperNext = String(nextState || '').toUpperCase();
    if (upperNext === 'LIVE' || upperNext === 'LIVE_CANARY') {
      const err = new Error(
        'PHASE4_LIVE_PROMOTION_FORBIDDEN: Automated promotion to LIVE / LIVE_CANARY is forbidden in Phase 4 (requires explicit Phase 5 cryptographic Founder approval proof)'
      );
      err.code = 'PHASE4_LIVE_PROMOTION_FORBIDDEN';
      throw err;
    }
    if (!VALID_STATE_SET.has(nextState)) {
      throw new Error(`REGISTRY_INVALID_STATE: unsupported state "${nextState}"`);
    }

    const existing = state.strategies[strategyKey];
    if (!existing) {
      throw new Error(`REGISTRY_NOT_FOUND: strategy "${strategyKey}" not registered`);
    }

    const nowIso = nowFn().toISOString();

    // Enforce MAX_CONCURRENT_SHADOW = 3 cap when activating Shadow Mode
    if (nextState === 'SHADOW' && existing.state !== 'SHADOW') {
      const activeShadows = Object.values(state.strategies)
        .filter((r) => r.state === 'SHADOW')
        .sort((a, b) => (a.updatedAtUtc < b.updatedAtUtc ? -1 : 1));

      if (activeShadows.length >= maxConcurrentShadow) {
        if (metadata.evictOldestShadow) {
          // Never auto-evict the Baseline Shadow Mirror control slot
          const evictable = activeShadows.find((r) => !r.isBaselineMirror) || activeShadows[0];
          evictable.state = 'RETIRED';
          evictable.updatedAtUtc = nowIso;
          evictable.stateHistory.push({
            state: 'RETIRED',
            atUtc: nowIso,
            note: `Auto-retired to honor MAX_CONCURRENT_SHADOW=${maxConcurrentShadow} for ${strategyKey}`
          });
          await saveStrategyRecord(evictable);
        } else {
          const err = new Error(
            `SHADOW_CAPACITY_FULL: ${activeShadows.length}/${maxConcurrentShadow} active SHADOW strategies already running`
          );
          err.code = 'SHADOW_CAPACITY_FULL';
          throw err;
        }
      }
    }

    existing.state = nextState;
    existing.updatedAtUtc = nowIso;

    // Guardrail #3: Zero Feedback Leakage on Sealed Holdout Rejection!
    if (nextState === 'REJECTED_AT_SEALED_GATE') {
      existing.opaqueStatusForLlm = 'REJECTED_AT_SEALED_GATE';
      existing.llmFeedbackSummary = 'Candidate passed OOS screening but did not clear the sealed final promotion gate.';
      // Keep sealed audit details strictly segregated for admin digest only
      existing._sealedAdminOnly = metadata.sealedAudit ? cloneJson(metadata.sealedAudit) : null;
    } else if (nextState === 'SHADOW') {
      existing.opaqueStatusForLlm = 'PROMOTED_TO_SHADOW';
      existing.llmFeedbackSummary = 'Promoted to Shadow Mode (virtual paper ledger).';
      if (metadata.sealedAudit) {
        existing._sealedAdminOnly = cloneJson(metadata.sealedAudit);
      }
    } else {
      existing.opaqueStatusForLlm = nextState;
      if (metadata.llmFeedbackSummary !== undefined) {
        existing.llmFeedbackSummary = String(metadata.llmFeedbackSummary);
      }
    }

    if (metadata.screeningSummary) {
      existing.screeningSummary = cloneJson(metadata.screeningSummary);
    }
    if (metadata.deploymentProfile !== undefined) {
      existing.deploymentProfile = metadata.deploymentProfile ? cloneJson(metadata.deploymentProfile) : null;
    }

    existing.stateHistory.push({
      state: nextState,
      atUtc: nowIso,
      note: nextState === 'REJECTED_AT_SEALED_GATE'
        ? 'REJECTED_AT_SEALED_GATE'
        : String(metadata.note || '')
    });

    await saveStrategyRecord(existing);
    return cloneJson(existing);
  }

  /**
   * Computes current rolling-window Holdout evaluation budget status.
   */
  function getHoldoutBudgetStatus() {
    const nowMs = nowFn().getTime();
    const cutoffMs = nowMs - holdoutBudgetWindowDays * 86400 * 1000;
    const activeEntries = (state.holdoutBudget.evalLog || []).filter((e) => {
      const ts = Date.parse(e.atUtc);
      return Number.isFinite(ts) && ts >= cutoffMs;
    });
    return Object.freeze({
      usedInWindow: activeEntries.length,
      totalAllTime: Number(state.holdoutBudget.totalAllTime || 0),
      limit: holdoutBudgetLimit,
      remaining: Math.max(0, holdoutBudgetLimit - activeEntries.length),
      windowDays: holdoutBudgetWindowDays
    });
  }

  /**
   * Atomically consumes 1 Holdout evaluation token from the rolling 30-day budget.
   * Throws `HOLDOUT_BUDGET_EXHAUSTED` if the budget cap has been reached.
   */
  async function consumeHoldoutBudget({ strategyKey, actor = 'candidateValidationOrchestrator' } = {}) {
    const status = getHoldoutBudgetStatus();
    if (status.remaining <= 0) {
      const err = new Error(
        `HOLDOUT_BUDGET_EXHAUSTED: ${status.usedInWindow}/${status.limit} sealed Holdout evaluations used in the last ${status.windowDays} days`
      );
      err.code = 'HOLDOUT_BUDGET_EXHAUSTED';
      throw err;
    }
    const nowIso = nowFn().toISOString();
    state.holdoutBudget.totalAllTime = Number(state.holdoutBudget.totalAllTime || 0) + 1;
    state.holdoutBudget.evalLog.push({
      atUtc: nowIso,
      strategyKey: String(strategyKey || 'unknown'),
      actor: String(actor)
    });
    await saveBudgetState();
    return getHoldoutBudgetStatus();
  }

  function getStrategy(strategyKey) {
    return state.strategies[strategyKey] ? cloneJson(state.strategies[strategyKey]) : null;
  }

  /**
   * Idempotently backfills missing Phase 4D lineage fields on legacy pre-Phase-4D
   * registry records without mutating lifecycle state or `_sealedAdminOnly`.
   */
  async function backfillLineageMetadata(strategyKey, {
    parentStrategyId = undefined,
    parentSha256 = undefined,
    generation = undefined,
    lineagePath = undefined
  } = {}) {
    const existing = state.strategies[strategyKey];
    if (!existing) return null;
    let changed = false;

    if (existing.parentStrategyId === undefined && parentStrategyId !== undefined) {
      existing.parentStrategyId = parentStrategyId;
      changed = true;
    }
    if (existing.parentSha256 === undefined && parentSha256 !== undefined) {
      existing.parentSha256 = parentSha256;
      changed = true;
    }
    if (!Number.isInteger(existing.generation) && Number.isInteger(generation)) {
      existing.generation = generation;
      changed = true;
    }
    if ((!Array.isArray(existing.lineagePath) || existing.lineagePath.length === 0) && Array.isArray(lineagePath) && lineagePath.length > 0) {
      existing.lineagePath = lineagePath.map((k) => String(k).trim()).filter(Boolean);
      changed = true;
    }

    if (changed) {
      await saveStrategyRecord(existing);
    }
    return cloneJson(existing);
  }

  function listStrategies({ stateFilter = null } = {}) {
    const all = Object.values(state.strategies);
    const filtered = stateFilter ? all.filter((r) => r.state === stateFilter) : all;
    return filtered
      .sort((a, b) => (a.createdAtUtc < b.createdAtUtc ? -1 : 1))
      .map((r) => cloneJson(r));
  }

  /**
   * Phase 5 gated promotion: transitions `SHADOW -> LIVE_CANARY` ONLY when
   * accompanied by a cryptographically verified `phase5ApprovalProof` record.
   * Enforces `MAX_CONCURRENT_LIVE_CANARY = 1`.
   */
  async function activateLiveCanaryWithProof(strategyKey, { approvalRecord } = {}) {
    const existing = state.strategies[strategyKey];
    if (!existing) {
      const err = new Error(`REGISTRY_NOT_FOUND: strategy "${strategyKey}" not registered`);
      err.code = 'REGISTRY_NOT_FOUND';
      throw err;
    }
    if (existing.isBaselineMirror) {
      const err = new Error('PHASE5_CANARY_INVALID_TARGET: Baseline Shadow Mirror cannot be promoted as a LIVE_CANARY');
      err.code = 'PHASE5_CANARY_INVALID_TARGET';
      throw err;
    }
    if (existing.state !== 'SHADOW') {
      const err = new Error(`PHASE5_CANARY_REQUIRES_SHADOW: strategy "${strategyKey}" is in state "${existing.state}" (must be SHADOW)`);
      err.code = 'PHASE5_CANARY_REQUIRES_SHADOW';
      throw err;
    }

    const proof = approvalRecord?.phase5ApprovalProof || approvalRecord;
    if (!proof || typeof proof !== 'object' || proof.proofType !== PHASE5_APPROVAL_PROOF_TYPE) {
      const err = new Error('PHASE5_APPROVAL_PROOF_REQUIRED: valid Phase 5 Founder manual approval proof is mandatory for LIVE_CANARY');
      err.code = 'PHASE5_APPROVAL_PROOF_REQUIRED';
      throw err;
    }
    if (String(proof.strategyId || '') !== strategyKey) {
      const err = new Error(`PHASE5_PROOF_STRATEGY_MISMATCH: proof strategyId "${proof.strategyId}" !== "${strategyKey}"`);
      err.code = 'PHASE5_PROOF_STRATEGY_MISMATCH';
      throw err;
    }
    if (!proof.sourceSha256 || proof.sourceSha256 !== existing.sha256) {
      const err = new Error(`SOURCE_SHA256_MISMATCH: proof sourceSha256 does not match registry sha256 for "${strategyKey}"`);
      err.code = 'SOURCE_SHA256_MISMATCH';
      throw err;
    }
    const expectedPhrase = `APPROVE_LIVE_CANARY_${String(existing.sha256 || '').slice(0, 8)}`;
    if (proof.approvalPhrase !== expectedPhrase) {
      const err = new Error(`FOUNDER_APPROVAL_PHRASE_MISMATCH: expected "${expectedPhrase}"`);
      err.code = 'FOUNDER_APPROVAL_PHRASE_MISMATCH';
      throw err;
    }
    if (!proof.ticketSha256 || !proof.approvedBy || !proof.approvedAtUtc) {
      const err = new Error('PHASE5_APPROVAL_PROOF_INCOMPLETE: ticketSha256, approvedBy, and approvedAtUtc are required');
      err.code = 'PHASE5_APPROVAL_PROOF_INCOMPLETE';
      throw err;
    }
    const recomputedDigest = computePhase5ApprovalProofDigest({
      strategyId: strategyKey,
      sourceSha256: proof.sourceSha256,
      ticketSha256: proof.ticketSha256,
      approvalPhrase: proof.approvalPhrase,
      approvedBy: proof.approvedBy,
      approvedAtUtc: proof.approvedAtUtc
    });
    if (proof.proofDigestSha256 !== recomputedDigest) {
      const err = new Error('PHASE5_APPROVAL_PROOF_TAMPERED: proofDigestSha256 verification failed');
      err.code = 'PHASE5_APPROVAL_PROOF_TAMPERED';
      throw err;
    }

    const activeCanaries = Object.values(state.strategies).filter((r) => r.state === 'LIVE_CANARY');
    if (activeCanaries.length >= MAX_CONCURRENT_LIVE_CANARY) {
      const err = new Error(
        `LIVE_CANARY_CAPACITY_FULL: ${activeCanaries.length}/${MAX_CONCURRENT_LIVE_CANARY} active LIVE_CANARY already running (${activeCanaries[0].strategyKey})`
      );
      err.code = 'LIVE_CANARY_CAPACITY_FULL';
      throw err;
    }

    const nowIso = nowFn().toISOString();
    existing.state = 'LIVE_CANARY';
    existing.updatedAtUtc = nowIso;
    existing.opaqueStatusForLlm = 'LIVE_CANARY';
    existing.phase5Approval = cloneJson({
      proofType: PHASE5_APPROVAL_PROOF_TYPE,
      ticketSha256: proof.ticketSha256,
      sourceSha256: proof.sourceSha256,
      approvalPhrase: proof.approvalPhrase,
      approvedBy: proof.approvedBy,
      approvedAtUtc: proof.approvedAtUtc,
      proofDigestSha256: recomputedDigest,
      canaryConfig: approvalRecord?.canaryConfig || proof.canaryConfig || {}
    });
    existing.stateHistory.push({
      state: 'LIVE_CANARY',
      atUtc: nowIso,
      note: `Phase 5 manual Founder approval by ${proof.approvedBy} (ticket=${String(proof.ticketSha256).slice(0, 12)})`
    });
    await saveStrategyRecord(existing);
    return cloneJson(existing);
  }

  /**
   * Phase 5 atomic rollback: transitions `LIVE_CANARY -> ROLLED_BACK` with
   * reason & diagnostic metrics snapshot (never touches `_sealedAdminOnly`).
   */
  async function rollbackLiveCanary(strategyKey, { reason = 'MANUAL_ROLLBACK', metricsSnapshot = null, actor = 'PHASE5_WATCHDOG' } = {}) {
    const existing = state.strategies[strategyKey];
    if (!existing) {
      const err = new Error(`REGISTRY_NOT_FOUND: strategy "${strategyKey}" not registered`);
      err.code = 'REGISTRY_NOT_FOUND';
      throw err;
    }
    if (existing.state !== 'LIVE_CANARY' && existing.state !== 'ROLLED_BACK') {
      const err = new Error(`CANARY_NOT_ACTIVE: cannot roll back "${strategyKey}" from state "${existing.state}"`);
      err.code = 'CANARY_NOT_ACTIVE';
      throw err;
    }
    const nowIso = nowFn().toISOString();
    existing.state = 'ROLLED_BACK';
    existing.updatedAtUtc = nowIso;
    existing.opaqueStatusForLlm = 'ROLLED_BACK';
    existing.phase5Rollback = cloneJson({
      rolledBackAtUtc: nowIso,
      reason: String(reason || 'MANUAL_ROLLBACK'),
      actor: String(actor || 'PHASE5_WATCHDOG'),
      metricsSnapshot: metricsSnapshot || null
    });
    existing.stateHistory.push({
      state: 'ROLLED_BACK',
      atUtc: nowIso,
      note: `Phase 5 rollback by ${actor}: ${reason}`
    });
    await saveStrategyRecord(existing);
    return cloneJson(existing);
  }

  function getActiveLiveCanary() {
    const active = listStrategies({ stateFilter: 'LIVE_CANARY' });
    return active.length > 0 ? active[0] : null;
  }

  function getLiveCanarySlotUsage() {
    const active = listStrategies({ stateFilter: 'LIVE_CANARY' });
    return Object.freeze({
      activeTotal: active.length,
      maxConcurrentLiveCanary: MAX_CONCURRENT_LIVE_CANARY,
      remainingSlots: Math.max(0, MAX_CONCURRENT_LIVE_CANARY - active.length),
      activeStrategyKey: active[0]?.strategyKey || null
    });
  }

  function getActiveShadowStrategies() {
    // Keep Baseline Shadow Mirror first (Slot 1 of 3) followed by challengers
    return listStrategies({ stateFilter: 'SHADOW' })
      .sort((a, b) => (b.isBaselineMirror ? 1 : 0) - (a.isBaselineMirror ? 1 : 0))
      .slice(0, maxConcurrentShadow);
  }

  function getShadowSlotUsage() {
    const active = getActiveShadowStrategies();
    const mirrorCount = active.filter((r) => r.isBaselineMirror).length;
    const challengerCount = active.length - mirrorCount;
    return Object.freeze({
      activeTotal: active.length,
      maxConcurrentShadow,
      mirrorCount,
      challengerCount,
      remainingSlots: Math.max(0, maxConcurrentShadow - active.length)
    });
  }

  /**
   * Returns sanitized historical attempt summaries safe to inject into LLM critique prompts.
   * Hard Guarantee (Guardrail #3): NEVER returns `_sealedAdminOnly`, Holdout numbers,
   * or Holdout rejection reasons — sealed rejections appear strictly as opaque
   * `REJECTED_AT_SEALED_GATE`.
   */
  function getLlmVisibleHistory({ limit = 10 } = {}) {
    const rows = Object.values(state.strategies)
      .sort((a, b) => (a.updatedAtUtc > b.updatedAtUtc ? -1 : 1))
      .slice(0, Math.max(1, limit));

    return rows.map((r) => ({
      strategyKey: r.strategyKey,
      parentVersionId: r.parentVersionId,
      parentStrategyId: r.parentStrategyId ?? r.parentVersionId ?? null,
      generation: Number.isInteger(r.generation) ? r.generation : (r.isBaselineMirror ? 0 : 1),
      lineagePath: Array.isArray(r.lineagePath) ? r.lineagePath.slice() : null,
      hypothesis: r.hypothesis,
      changedDimensions: r.changedDimensions,
      mutationSummary: r.mutationSummary,
      status: r.opaqueStatusForLlm || r.state,
      feedback: r.state === 'REJECTED_AT_SEALED_GATE'
        ? 'REJECTED_AT_SEALED_GATE (no sealed-gate details available)'
        : (r.llmFeedbackSummary || null),
      oosScreeningMetrics: r.screeningSummary ? cloneJson(r.screeningSummary) : null
    }));
  }

  return Object.freeze({
    mode,
    filePath,
    hydrateFromFirestoreIfNeeded,
    registerCandidate,
    transitionState,
    activateLiveCanaryWithProof,
    rollbackLiveCanary,
    getHoldoutBudgetStatus,
    consumeHoldoutBudget,
    getStrategy,
    backfillLineageMetadata,
    listStrategies,
    getActiveShadowStrategies,
    getShadowSlotUsage,
    getActiveLiveCanary,
    getLiveCanarySlotUsage,
    getLlmVisibleHistory
  });
}

/**
 * Phase 5 Exported Activation Wrapper: cryptographically validates Founder
 * approval proof and transitions `SHADOW -> LIVE_CANARY` (max 1 active).
 */
export async function activatePhase5CanaryWithFounderProof(registry, { strategyId, approvalRecord } = {}) {
  if (!registry || typeof registry.activateLiveCanaryWithProof !== 'function') {
    throw new Error('PHASE5_REGISTRY_ERROR: valid StrategyRegistry instance is required');
  }
  return await registry.activateLiveCanaryWithProof(strategyId, { approvalRecord });
}

/**
 * Phase 5 Exported Rollback Wrapper: atomically transitions `LIVE_CANARY -> ROLLED_BACK`.
 */
export async function rollbackPhase5Canary(registry, { strategyId, reason, metricsSnapshot = null, actor = 'PHASE5_WATCHDOG' } = {}) {
  if (!registry || typeof registry.rollbackLiveCanary !== 'function') {
    throw new Error('PHASE5_REGISTRY_ERROR: valid StrategyRegistry instance is required');
  }
  return await registry.rollbackLiveCanary(strategyId, { reason, metricsSnapshot, actor });
}

/**
 * Idempotent Phase 4B Bootstrap Helper:
 * Registers the locked human baseline (`strat_regime_adaptive_2026@1.0.0`) strictly
 * read-only into Slot 1 of `MAX_CONCURRENT_SHADOW = 3` as a `SHADOW_MIRROR` control,
 * leaving up to 2 slots for promoted LLM challengers and enabling continuous live-vs-shadow
 * realism drift measurement.
 */
export async function ensureBaselineShadowMirror(registry, options = {}) {
  if (!registry) {
    throw new Error('BASELINE_MIRROR_ERROR: registry is required');
  }
  const baselinePath = options.baselinePath || DEFAULT_BASELINE_STRATEGY_PATH;
  const existing = registry.getStrategy(BASELINE_MIRROR_KEY);
  if (existing && existing.state === 'SHADOW' && existing.isBaselineMirror) {
    if (typeof registry.backfillLineageMetadata === 'function') {
      return await registry.backfillLineageMetadata(BASELINE_MIRROR_KEY, {
        parentStrategyId: null,
        parentSha256: null,
        generation: 0,
        lineagePath: [BASELINE_MIRROR_KEY]
      });
    }
    return existing;
  }

  const sourceCode = options.sourceCode || fs.readFileSync(baselinePath, 'utf8');
  if (!existing) {
    await registry.registerCandidate({
      id: 'strat_regime_adaptive_2026',
      version: '1.0.0',
      parentVersionId: null,
      stagingFilePath: baselinePath,
      sourceCode,
      hypothesis: 'Read-only Shadow Mirror of locked live baseline to measure live-vs-shadow execution & spread parity.',
      changedDimensions: [],
      mutationSummary: 'CONTROL_BASELINE_SHADOW_MIRROR',
      createdBy: 'HUMAN_BASELINE',
      role: 'SHADOW_MIRROR',
      isBaselineMirror: true
    });
  }

  return await registry.transitionState(BASELINE_MIRROR_KEY, 'SHADOW', {
    evictOldestShadow: Boolean(options.evictIfFull),
    note: 'Activated read-only Baseline Shadow Mirror in Slot 1 of 3'
  });
}

/**
 * Idempotent Phase 4D Lineage Seed Helper:
 * Registers an earlier dry-run discovery (e.g., Candidate #4) as a Generation-1
 * ancestor in `data/evolution_registry.json` if absent so Generation-2 descendants
 * inherit complete `parentStrategyId`, `parentSha256`, `generation`, and `lineagePath`.
 * Strictly forbids `LIVE` status.
 */
export async function registerSeedCandidateIfAbsent(registry, {
  strategyId,
  sourcePath = null,
  sourceCode = null,
  sha256 = null,
  status = 'REJECTED_STAGE2_ABSOLUTE_FLOOR',
  changedDimensions = ['sessionVolatilityGate', 'regimeGate'],
  hypothesis = 'Seeded ancestor candidate for multi-generation Phase 4D lineage tracking.',
  mutationSummary = '',
  metricsSummary = null,
  parentStrategyId = BASELINE_MIRROR_KEY,
  parentSha256 = null,
  generation = null,
  createdBy = 'LLM_SEED'
} = {}) {
  if (!registry) {
    throw new Error('SEED_CANDIDATE_ERROR: registry is required');
  }
  if (!strategyId || typeof strategyId !== 'string') {
    throw new Error('SEED_CANDIDATE_ERROR: strategyId ("id@version") is required');
  }
  if (String(status || '').toUpperCase() === 'LIVE') {
    const err = new Error('PHASE4_LIVE_PROMOTION_FORBIDDEN: Seed candidates may never be registered as LIVE');
    err.code = 'PHASE4_LIVE_PROMOTION_FORBIDDEN';
    throw err;
  }

  const existing = registry.getStrategy(strategyId);
  if (existing) {
    if (typeof registry.backfillLineageMetadata === 'function') {
      const parentRec = parentStrategyId ? registry.getStrategy(parentStrategyId) : null;
      const resolvedParentSha = parentSha256 || parentRec?.sha256 || null;
      const resolvedGen = Number.isInteger(generation)
        ? generation
        : (parentRec && Number.isInteger(parentRec.generation) ? parentRec.generation + 1 : 1);
      const resolvedPath = parentRec && Array.isArray(parentRec.lineagePath) && parentRec.lineagePath.length > 0
        ? [...parentRec.lineagePath, strategyId]
        : (parentStrategyId ? [parentStrategyId, strategyId] : [strategyId]);
      return await registry.backfillLineageMetadata(strategyId, {
        parentStrategyId: parentStrategyId || null,
        parentSha256: resolvedParentSha,
        generation: resolvedGen,
        lineagePath: resolvedPath
      });
    }
    return existing;
  }

  const atIdx = strategyId.lastIndexOf('@');
  const id = atIdx > 0 ? strategyId.slice(0, atIdx) : strategyId;
  const version = atIdx > 0 ? strategyId.slice(atIdx + 1) : '1.0.0';
  const resolvedSource = sourceCode || (sourcePath && fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath, 'utf8') : null);
  if (!resolvedSource) {
    throw new Error(`SEED_CANDIDATE_ERROR: sourceCode or readable sourcePath is required for ${strategyId}`);
  }
  const actualSha = computeSourceSha256(resolvedSource);
  if (sha256 && sha256 !== actualSha) {
    throw new Error(`SEED_CANDIDATE_SHA_MISMATCH: expected ${sha256}, computed ${actualSha} for ${strategyId}`);
  }

  const regRec = await registry.registerCandidate({
    id,
    version,
    parentVersionId: parentStrategyId,
    parentStrategyId,
    parentSha256,
    generation,
    stagingFilePath: sourcePath,
    sourceCode: resolvedSource,
    hypothesis,
    changedDimensions,
    mutationSummary,
    createdBy
  });

  if (status && status !== 'STAGED') {
    return await registry.transitionState(regRec.strategyKey, status, {
      screeningSummary: metricsSummary || undefined,
      llmFeedbackSummary: `Seeded ancestor (${status}) for multi-generation evolution`,
      note: `Seeded via registerSeedCandidateIfAbsent (${status})`
    });
  }
  return regRec;
}

export default Object.freeze({
  REGISTRY_COLLECTION,
  HOLDOUT_BUDGET_DOC,
  MAX_CONCURRENT_SHADOW,
  MAX_CONCURRENT_LIVE_CANARY,
  DEFAULT_HOLDOUT_BUDGET_LIMIT,
  DEFAULT_HOLDOUT_BUDGET_WINDOW_DAYS,
  MAX_MUTATION_DIMENSIONS,
  BASELINE_MIRROR_KEY,
  PHASE5_APPROVAL_PROOF_TYPE,
  STRATEGY_LIFECYCLE_STATES,
  computeSourceSha256,
  computePhase5ApprovalProofDigest,
  createStrategyRegistry,
  ensureBaselineShadowMirror,
  registerSeedCandidateIfAbsent,
  activatePhase5CanaryWithFounderProof,
  rollbackPhase5Canary
});
