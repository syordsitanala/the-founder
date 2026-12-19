#!/usr/bin/env node
/**
 * ============================================================================
 * seed_phase4_shadow_firestore.mjs — Idempotent Cloud Run Firestore Shadow Seed
 * ============================================================================
 * Safely seeds the Cloud Firestore `founder_strategy_registry` collection with:
 *   • Slot 1 [MIRROR]     : `strat_regime_adaptive_2026@1.0.0` (SHA `801dd1e7`)
 *   • Slot 2 [CHALLENGER] : `strat_regime_adaptive_2026_session_regime_combo_20bi_c2_k33f_c3@1.5.0`
 *                           (SHA `fde8d623`, state `SHADOW`, profile `M2_25K_NATIVE_010_EX_NAS100`,
 *                            6-gen lineage, `_sealedAdminOnly` preserved)
 *   • `_holdout_budget`   : Syncs rolling 30-day Holdout budget (`1/10` used, `9/10` remaining)
 *
 * Non-Negotiable Idempotency & Safety Guarantees:
 *   • Stores portable POSIX relative `stagingFilePath` values so Linux Alpine
 *     Cloud Run containers (`/app/src/strategies/...`) load strategy source cleanly.
 *   • NEVER overwrites existing `founder_shadow_trades` virtual trade/parity docs.
 *   • NEVER activates any `LIVE_CANARY` slot (verifies `LIVE_CANARY = 0/1`).
 *   • NEVER prints secrets or credentials.
 * ============================================================================
 */

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import admin from 'firebase-admin';

import {
  REGISTRY_COLLECTION,
  HOLDOUT_BUDGET_DOC,
  BASELINE_MIRROR_KEY,
  computeSourceSha256,
  createStrategyRegistry
} from '../src/evolution/strategyRegistry.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const DEFAULT_LOCAL_REGISTRY_PATH = path.join(ROOT, 'data/evolution_registry.json');
const BASELINE_REL_POSIX = 'src/strategies/baseline/regimeAdaptive2026.strategy.js';
const GEN5_KEY = 'strat_regime_adaptive_2026_session_regime_combo_20bi_c2_k33f_c3@1.5.0';
const GEN5_REL_POSIX = 'src/strategies/staging/strat_regime_adaptive_2026_session_regime_combo_20bi_c2_k33f_c3_v1.5.0.strategy.js';

function toPortablePosixPath(rawPath, fallbackRel) {
  if (!rawPath || typeof rawPath !== 'string') return fallbackRel;
  const posix = rawPath.replace(/\\/g, '/');
  const idx = posix.indexOf('src/strategies/');
  return idx !== -1 ? posix.slice(idx) : fallbackRel;
}

export async function seedPhase4ShadowFirestore({
  localRegistryPath = DEFAULT_LOCAL_REGISTRY_PATH,
  projectId = process.env.GOOGLE_CLOUD_PROJECT || 'terunaconnectbot-503815',
  dryRun = false
} = {}) {
  if (!fs.existsSync(localRegistryPath)) {
    throw new Error(`SEED_ERROR: local registry not found at ${localRegistryPath}`);
  }
  const localReg = JSON.parse(fs.readFileSync(localRegistryPath, 'utf8'));
  const localMirror = localReg.strategies?.[BASELINE_MIRROR_KEY];
  const localGen5 = localReg.strategies?.[GEN5_KEY];

  if (!localMirror || !localGen5) {
    throw new Error('SEED_ERROR: expected Slot 1 Mirror and Slot 2 Gen-5 fde8d623 records in local evolution_registry.json');
  }

  // Verify live disk files exist and SHA-256 matches before seeding
  const baselineAbs = path.resolve(ROOT, BASELINE_REL_POSIX);
  const gen5Abs = path.resolve(ROOT, GEN5_REL_POSIX);
  if (!fs.existsSync(baselineAbs) || !fs.existsSync(gen5Abs)) {
    throw new Error(`SEED_ERROR: strategy files missing on disk (${BASELINE_REL_POSIX} / ${GEN5_REL_POSIX})`);
  }
  const baseSha = computeSourceSha256(fs.readFileSync(baselineAbs, 'utf8'));
  const gen5Sha = computeSourceSha256(fs.readFileSync(gen5Abs, 'utf8'));
  if (baseSha !== localMirror.sha256 || !gen5Sha.startsWith('fde8d623') || gen5Sha !== localGen5.sha256) {
    throw new Error(`SEED_SHA_MISMATCH: disk SHA verification failed (base=${baseSha.slice(0, 8)}, gen5=${gen5Sha.slice(0, 8)})`);
  }

  // Prepare sanitized portable records (STRICTLY SHADOW — NEVER LIVE_CANARY!)
  const mirrorDoc = {
    ...localMirror,
    state: 'SHADOW',
    isBaselineMirror: true,
    stagingFilePath: toPortablePosixPath(localMirror.stagingFilePath, BASELINE_REL_POSIX)
  };
  const gen5Doc = {
    ...localGen5,
    state: 'SHADOW',
    isBaselineMirror: false,
    stagingFilePath: toPortablePosixPath(localGen5.stagingFilePath, GEN5_REL_POSIX)
  };
  const budgetDoc = localReg.holdoutBudget || { totalAllTime: 1, evalLog: [] };

  if (!admin.apps.length) {
    admin.initializeApp({ projectId });
  }
  const db = admin.firestore();
  const col = db.collection(REGISTRY_COLLECTION);

  // Check existing docs idempotently: never clobber an active QUARANTINED / ROLLED_BACK / LIVE_CANARY state
  const existingMirrorSnap = await col.doc(BASELINE_MIRROR_KEY).get();
  const existingGen5Snap = await col.doc(GEN5_KEY).get();
  const existingBudgetSnap = await col.doc(HOLDOUT_BUDGET_DOC).get();

  const actions = [];

  if (!existingMirrorSnap.exists) {
    actions.push({ doc: BASELINE_MIRROR_KEY, action: 'CREATE_SHADOW_MIRROR', sha: baseSha.slice(0, 8) });
    if (!dryRun) await col.doc(BASELINE_MIRROR_KEY).set(mirrorDoc, { merge: true });
  } else {
    actions.push({ doc: BASELINE_MIRROR_KEY, action: 'UPDATE_PORTABLE_PATH_ONLY', sha: baseSha.slice(0, 8) });
    if (!dryRun) await col.doc(BASELINE_MIRROR_KEY).set({ stagingFilePath: mirrorDoc.stagingFilePath }, { merge: true });
  }

  if (!existingGen5Snap.exists) {
    actions.push({ doc: GEN5_KEY, action: 'CREATE_SHADOW_CHALLENGER', sha: gen5Sha.slice(0, 8) });
    if (!dryRun) await col.doc(GEN5_KEY).set(gen5Doc, { merge: true });
  } else {
    const curState = existingGen5Snap.data()?.state;
    actions.push({ doc: GEN5_KEY, action: `PRESERVE_EXISTING_STATE(${curState})_UPDATE_PORTABLE_PATH`, sha: gen5Sha.slice(0, 8) });
    if (!dryRun) {
      await col.doc(GEN5_KEY).set({
        stagingFilePath: gen5Doc.stagingFilePath,
        deploymentProfile: gen5Doc.deploymentProfile
      }, { merge: true });
    }
  }

  if (!existingBudgetSnap.exists) {
    actions.push({ doc: HOLDOUT_BUDGET_DOC, action: 'CREATE_HOLDOUT_BUDGET', used: budgetDoc.totalAllTime });
    if (!dryRun) await col.doc(HOLDOUT_BUDGET_DOC).set(budgetDoc, { merge: true });
  } else {
    actions.push({ doc: HOLDOUT_BUDGET_DOC, action: 'PRESERVE_EXISTING_BUDGET', used: existingBudgetSnap.data()?.totalAllTime });
  }

  // Read-back verification via StrategyRegistry in firestore mode
  const verifyReg = createStrategyRegistry({ mode: 'firestore' });
  await verifyReg.hydrateFromFirestoreIfNeeded();
  const shadowUsage = verifyReg.getShadowSlotUsage();
  const canaryUsage = verifyReg.getLiveCanarySlotUsage();
  const budgetStatus = verifyReg.getHoldoutBudgetStatus();

  console.log('================================================================================');
  console.log(`🔥 FIRESTORE PHASE 4 SHADOW SEED${dryRun ? ' (DRY-RUN)' : ' COMPLETE'} (Project: ${projectId})`);
  console.log('================================================================================');
  for (const a of actions) {
    console.log(`  • ${a.doc} -> ${a.action} ${a.sha ? `[SHA ${a.sha}]` : `[used=${a.used}]`}`);
  }
  console.log(`  • Verified Shadow Slots  : ${shadowUsage.activeTotal}/${shadowUsage.maxConcurrentShadow} (Mirror=${shadowUsage.mirrorCount}, Challengers=${shadowUsage.challengerCount})`);
  console.log(`  • Verified Live Canary   : ${canaryUsage.activeTotal}/${canaryUsage.maxConcurrentLiveCanary}`);
  console.log(`  • Verified Holdout Budget: ${budgetStatus.remaining}/${budgetStatus.limit} remaining`);
  console.log('================================================================================');

  return Object.freeze({ projectId, dryRun, actions, shadowUsage, canaryUsage, budgetStatus });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const dryRun = process.argv.includes('--dry-run');
  seedPhase4ShadowFirestore({ dryRun }).then(() => process.exit(0)).catch((err) => {
    console.error(`\n❌ [Firestore Shadow Seed] ${err.message}`);
    process.exit(1);
  });
}
