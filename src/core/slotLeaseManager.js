/**
 * ============================================================================
 * slotLeaseManager.js — Transactional Firestore Slot Lease (Multi-Instance Safe)
 * ============================================================================
 * Eliminates the check-then-act race condition across Cloud Run (`min-instances=0`)
 * containers when `/cron/tick` is triggered concurrently:
 *   1. Atomically claims `{ slot, status: 'LEASED', leaseExpiresAt }` inside
 *      `db.runTransaction()` BEFORE any candle fetch or MT5 order execution.
 *   2. Rejects concurrent callers if the slot is already `'COMPLETED'` or holds
 *      an unexpired `'LEASED'` lock.
 *   3. Transitions to `'COMPLETED'` on success, or releases the lease on fatal
 *      failure so a retry within the slot window can recover cleanly.
 * ============================================================================
 */

import admin from 'firebase-admin';
import crypto from 'node:crypto';
import logger from '../utils/logger.js';

const DEFAULT_LEASE_TTL_MS = 120 * 1000; // 2 minutes max tick execution window
const memoryLeases = new Map(); // docKey -> { slot, status, ownerId, leaseExpiresAtMs }

function resolveDb(dbOverride = undefined) {
  if (dbOverride !== undefined) return dbOverride;
  try {
    return admin.apps && admin.apps.length > 0 ? admin.firestore() : null;
  } catch {
    return null;
  }
}

/**
 * Atomically acquires an exclusive execution lease for `slot`.
 */
export async function acquireSlotLease({
  collection = 'founder_gold_report_scheduler',
  docId = 'last_sent',
  slot,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
  nowMs = Date.now(),
  dbOverride = undefined
}) {
  if (!slot) return { acquired: false, reason: 'EMPTY_SLOT' };

  const ownerId = crypto.randomUUID();
  const expiresAtMs = nowMs + leaseTtlMs;
  const memKey = `${collection}/${docId}`;
  const db = resolveDb(dbOverride);

  // Pure in-memory atomic path when Firestore is unavailable (e.g., offline unit tests)
  if (!db || typeof db.runTransaction !== 'function') {
    const existing = memoryLeases.get(memKey);
    if (existing && existing.slot === slot) {
      if (existing.status === 'COMPLETED') {
        return { acquired: false, reason: 'ALREADY_COMPLETED', ownerId: null };
      }
      if (existing.status === 'LEASED' && existing.leaseExpiresAtMs > nowMs) {
        return { acquired: false, reason: 'LEASE_HELD_BY_PEER', ownerId: null };
      }
    }
    memoryLeases.set(memKey, {
      slot,
      status: 'LEASED',
      ownerId,
      leaseExpiresAtMs: expiresAtMs
    });
    return { acquired: true, reason: 'ACQUIRED_MEMORY', ownerId };
  }

  const ref = db.collection(collection).doc(docId);
  try {
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const data = snap.data() || {};
        if (data.slot === slot) {
          // Backward compatibility: legacy docs without `status` had already finished sending
          const effectiveStatus = data.status || 'COMPLETED';
          if (effectiveStatus === 'COMPLETED') {
            return { acquired: false, reason: 'ALREADY_COMPLETED' };
          }
          const expMs = Number(data.leaseExpiresAtMs || 0);
          if (effectiveStatus === 'LEASED' && expMs > nowMs) {
            return { acquired: false, reason: 'LEASE_HELD_BY_PEER' };
          }
        }
      }

      tx.set(ref, {
        slot,
        status: 'LEASED',
        ownerId,
        leasedAt: new Date(nowMs).toISOString(),
        leaseExpiresAtMs: expiresAtMs
      }, { merge: true });

      return { acquired: true, reason: 'ACQUIRED_TRANSACTION' };
    });

    if (outcome.acquired) {
      memoryLeases.set(memKey, {
        slot,
        status: 'LEASED',
        ownerId,
        leaseExpiresAtMs: expiresAtMs
      });
      return { acquired: true, reason: outcome.reason, ownerId };
    }
    return { acquired: false, reason: outcome.reason, ownerId: null };
  } catch (err) {
    logger.warn(`[SlotLease] Transaction failed for ${memKey} (${slot}): ${err.message}`);
    return { acquired: false, reason: 'TRANSACTION_ERROR', error: err.message, ownerId: null };
  }
}

/**
 * Marks a leased slot as permanently COMPLETED.
 */
export async function completeSlotLease({
  collection = 'founder_gold_report_scheduler',
  docId = 'last_sent',
  slot,
  ownerId,
  mode = 'SIGNAL',
  dbOverride = undefined
}) {
  const memKey = `${collection}/${docId}`;
  memoryLeases.set(memKey, {
    slot,
    status: 'COMPLETED',
    ownerId,
    leaseExpiresAtMs: 0
  });

  const db = resolveDb(dbOverride);
  if (!db) return true;

  try {
    await db.collection(collection).doc(docId).set({
      slot,
      status: 'COMPLETED',
      ownerId: ownerId || null,
      mode,
      sentAt: new Date().toISOString(),
      leaseExpiresAtMs: 0
    }, { merge: true });
    return true;
  } catch (err) {
    logger.warn(`[SlotLease] Failed completing slot ${slot}: ${err.message}`);
    return false;
  }
}

/**
 * Releases an uncompleted slot lease on error so the next retry can re-attempt cleanly.
 */
export async function releaseSlotLease({
  collection = 'founder_gold_report_scheduler',
  docId = 'last_sent',
  slot,
  ownerId,
  dbOverride = undefined
}) {
  const memKey = `${collection}/${docId}`;
  const cur = memoryLeases.get(memKey);
  if (cur && cur.slot === slot && (!ownerId || cur.ownerId === ownerId) && cur.status === 'LEASED') {
    memoryLeases.delete(memKey);
  }

  const db = resolveDb(dbOverride);
  if (!db || typeof db.runTransaction !== 'function') return true;

  const ref = db.collection(collection).doc(docId);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const d = snap.data() || {};
      if (d.slot === slot && d.status === 'LEASED' && (!ownerId || d.ownerId === ownerId)) {
        tx.set(ref, {
          slot: `${slot}__aborted`,
          status: 'RELEASED',
          releasedAt: new Date().toISOString(),
          leaseExpiresAtMs: 0
        }, { merge: true });
      }
    });
    return true;
  } catch (err) {
    logger.warn(`[SlotLease] Failed releasing slot ${slot}: ${err.message}`);
    return false;
  }
}

export function __clearMemoryLeasesForTests() {
  memoryLeases.clear();
}

export default {
  acquireSlotLease,
  completeSlotLease,
  releaseSlotLease,
  __clearMemoryLeasesForTests
};
