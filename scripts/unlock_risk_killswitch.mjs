/**
 * ============================================================================
 * unlock_risk_killswitch.mjs — Manual Operator CLI Unlock for Master Kill-Switch
 * ============================================================================
 * The ONLY sanctioned way to clear an active HWM Drawdown / Emergency Margin
 * Kill-Switch in Firestore (`founder_risk_killswitch/master`).
 *
 * Usage (requires explicit human confirmation flags):
 *   node --env-file=.env scripts/unlock_risk_killswitch.mjs --confirm-unlock --reason "Reviewed drawdown & reset baseline HWM" [--reset-hwm 10000]
 * ============================================================================
 */

import fs from 'node:fs';
import admin from 'firebase-admin';
import { KILLSWITCH_COLLECTION, KILLSWITCH_MASTER_DOC, HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';

const args = process.argv.slice(2);
const confirmed = args.includes('--confirm-unlock');
const reasonIdx = args.indexOf('--reason');
const reason = reasonIdx !== -1 ? String(args[reasonIdx + 1] || '').trim() : '';
const hwmIdx = args.indexOf('--reset-hwm');
const resetHwm = hwmIdx !== -1 ? Number(args[hwmIdx + 1]) : null;

if (!confirmed || reason.length < 8) {
  console.error(
    '❌ ABORTED: Manual CLI unlock requires both `--confirm-unlock` and `--reason "<min 8 chars>"`.\n' +
    'Example:\n' +
    '  node --env-file=.env scripts/unlock_risk_killswitch.mjs --confirm-unlock --reason "Verified account equity after audit"'
  );
  process.exit(1);
}

if (!admin.apps.length) {
  const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || './serviceAccountKey.json';
  if (fs.existsSync(credPath)) {
    const sa = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    admin.initializeApp({
      credential: admin.credential.cert(sa),
      projectId: process.env.GOOGLE_CLOUD_PROJECT || sa.project_id
    });
  } else {
    admin.initializeApp({ projectId: process.env.GOOGLE_CLOUD_PROJECT });
  }
}

const db = admin.firestore();
const ref = db.collection(KILLSWITCH_COLLECTION).doc(KILLSWITCH_MASTER_DOC);
const snap = await ref.get();
const prev = snap.exists ? snap.data() : {};

const nextHwm = Number.isFinite(resetHwm) && resetHwm > 0
  ? Math.max(HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD, resetHwm)
  : Math.max(HARD_RISK_CONSTITUTION.BASE_CAPITAL_USD, Number(prev?.highWaterMarkUsd || 0));

await ref.set({
  locked: false,
  unlockedAt: new Date().toISOString(),
  unlockReason: reason,
  previousLockedReason: prev?.lockedReason || null,
  highWaterMarkUsd: nextHwm,
  manualCliUnlockRequired: false
}, { merge: true });

console.log(`✅ Master Risk Kill-Switch unlocked via operator CLI (HWM set to $${nextHwm.toFixed(2)}).`);
process.exit(0);
