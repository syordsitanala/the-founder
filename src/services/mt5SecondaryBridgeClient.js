/**
 * ============================================================
 * mt5SecondaryBridgeClient.js — Klien HTTP Bridge Akun Kedua
 * ============================================================
 * Sengaja terpisah dari mt5BridgeService.js (akun utama): URL, token,
 * antrean, dan cache sendiri. Panggilan ke akun kedua tidak bisa
 * mengantre di belakang — atau mengotori cache — akun utama.
 *
 * Setiap jawaban /api/mt5/live diperiksa nomor akunnya. Bila bridge ini
 * ternyata melayani akun lain, klien menolak memakainya: lebih baik gagal
 * keras daripada mengeksekusi di akun yang salah.
 *
 * Rute order manual ditandatangani HMAC-SHA256 (lihat
 * scripts/mt5_bridge_server.py: compute_manual_signature).
 * ============================================================
 */

import axios from 'axios';
import crypto from 'node:crypto';
import logger from '../utils/logger.js';

const LIVE_TIMEOUT_MS = Number(process.env.MT5_BRIDGE_TIMEOUT_MS || 45000);
const LIVE_CACHE_MS = 2000;

export class SecondaryBridgeError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * Harus identik dengan compute_manual_signature() di mt5_bridge_server.py.
 */
export function computeManualSignature(secret, { timestamp, nonce, method, path, body }) {
  const bodyHash = crypto.createHash('sha256').update(body || '', 'utf8').digest('hex');
  const message = [String(timestamp), String(nonce), String(method).toUpperCase(), String(path), bodyHash].join('\n');
  return crypto.createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

function describeAxiosError(err) {
  const status = err?.response?.status ?? null;
  const detail = err?.response?.data?.detail;
  const reason = (detail && typeof detail === 'object' && detail.reason) || err?.code || 'BRIDGE_ERROR';
  const timedOut = err?.code === 'ECONNABORTED' || /timeout/i.test(String(err?.message || ''));
  return {
    httpStatus: status,
    reason: timedOut ? 'TIMEOUT' : reason,
    detail: typeof detail === 'string' ? detail : (err?.message || 'Bridge tidak menjawab')
  };
}

/**
 * @param {ReturnType<import('../config/mt5Accounts.js').getSecondaryAccountConfig>} cfg
 * @param {{ http?: { get: Function, post: Function }, now?: () => number, randomNonce?: () => string }} [deps]
 */
export function createSecondaryBridgeClient(cfg, deps = {}) {
  const http = deps.http || axios;
  const now = deps.now || (() => Date.now());
  const randomNonce = deps.randomNonce || (() => crypto.randomBytes(12).toString('hex'));

  let queue = Promise.resolve();
  const enqueue = (fn) => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  let liveCache = null;
  let liveFetchedAt = 0;

  const baseHeaders = () => ({ 'X-Bridge-Token': cfg.bridgeToken });

  function assertConfigured() {
    if (!cfg?.isConfigured) {
      throw new SecondaryBridgeError('ACC2_NOT_CONFIGURED', `Akun kedua belum dikonfigurasi: ${(cfg?.problems || []).join('; ')}`);
    }
  }

  async function getLive({ force = false } = {}) {
    assertConfigured();
    if (!force && liveCache && now() - liveFetchedAt < LIVE_CACHE_MS) return liveCache;
    const started = now();
    let res;
    try {
      res = await enqueue(() => http.get(`${cfg.bridgeUrl}/api/mt5/live`, {
        timeout: LIVE_TIMEOUT_MS,
        headers: baseHeaders()
      }));
    } catch (err) {
      const d = describeAxiosError(err);
      throw new SecondaryBridgeError(d.reason, `Bridge akun ${cfg.label} gagal: ${d.detail}`, d);
    }
    const data = res?.data;
    if (!data?.success || !data.account) {
      throw new SecondaryBridgeError('BRIDGE_NO_ACCOUNT', `Bridge akun ${cfg.label} menjawab tanpa data akun: ${data?.error || 'kosong'}`);
    }
    if (String(data.account.login) !== String(cfg.login)) {
      throw new SecondaryBridgeError(
        'ACCOUNT_MISMATCH',
        `Bridge ${cfg.bridgeUrl} melayani akun #${data.account.login}, bukan ${cfg.label}. Semua aksi akun kedua dihentikan.`
      );
    }
    liveCache = {
      ...data,
      positions: Array.isArray(data.positions) ? data.positions : [],
      pendingOrders: Array.isArray(data.pendingOrders) ? data.pendingOrders : [],
      deals: Array.isArray(data.deals) ? data.deals : [],
      fetchedAt: new Date(now()).toISOString(),
      latencyMs: now() - started
    };
    liveFetchedAt = now();
    return liveCache;
  }

  async function postPlain(path, payload, timeout) {
    assertConfigured();
    try {
      const res = await enqueue(() => http.post(`${cfg.bridgeUrl}${path}`, payload, {
        timeout,
        headers: baseHeaders()
      }));
      return res?.data ?? { success: false, reason: 'EMPTY_RESPONSE' };
    } catch (err) {
      const d = describeAxiosError(err);
      logger.warn({ path, reason: d.reason, status: d.httpStatus }, `[Acc2Bridge] ${path} gagal`);
      return { success: false, executed: false, ...d };
    }
  }

  async function postSigned(path, payload, timeout) {
    assertConfigured();
    if (!cfg.manualHmacSecret) {
      return { success: false, reason: 'MANUAL_HMAC_SECRET_MISSING', detail: 'MT5_ACC2_MANUAL_HMAC_SECRET belum diset.' };
    }
    const body = JSON.stringify(payload);
    const timestamp = String(now());
    const nonce = randomNonce();
    const signature = computeManualSignature(cfg.manualHmacSecret, { timestamp, nonce, method: 'POST', path, body });
    try {
      const res = await enqueue(() => http.post(`${cfg.bridgeUrl}${path}`, body, {
        timeout,
        headers: {
          ...baseHeaders(),
          'Content-Type': 'application/json',
          'X-Manual-Timestamp': timestamp,
          'X-Manual-Nonce': nonce,
          'X-Manual-Signature': signature
        },
        // Byte yang ditandatangani harus persis byte yang dikirim.
        transformRequest: [(data) => data]
      }));
      return res?.data ?? { success: false, reason: 'EMPTY_RESPONSE' };
    } catch (err) {
      const d = describeAxiosError(err);
      logger.warn({ path, reason: d.reason, status: d.httpStatus }, `[Acc2Bridge] ${path} gagal`);
      return { success: false, ...d };
    }
  }

  return {
    config: cfg,
    getLive,
    getCachedLive: () => liveCache,
    executeSignal: (payload) => postPlain('/api/mt5/execute-signal', payload, 25000),
    manageMilestone: (payload) => postPlain('/api/mt5/manage-milestone', payload, 20000),
    protectWeekend: (payload) => postPlain('/api/mt5/protect-weekend', payload, 25000),
    emergencyClose: (payload) => postPlain('/api/mt5/emergency-close', payload, 30000),
    manualPreview: (payload) => postSigned('/api/mt5/manual/preview', payload, 20000),
    manualCommit: (payload) => postSigned('/api/mt5/manual/commit', payload, 25000),
    manualStatus: (payload) => postSigned('/api/mt5/manual/status', payload, 15000),
    manualCancel: (payload) => postSigned('/api/mt5/manual/cancel', payload, 15000)
  };
}

let shared = null;
let sharedKey = '';

/**
 * Satu klien per konfigurasi, supaya antrean & cache dipakai bersama
 * oleh tick cron, eksekusi AI, dan alur order manual.
 */
export function getSharedSecondaryClient(cfg) {
  const key = `${cfg?.bridgeUrl}|${cfg?.login}|${String(cfg?.bridgeToken || '').slice(0, 8)}|${String(cfg?.manualHmacSecret || '').slice(0, 8)}`;
  if (!shared || sharedKey !== key) {
    shared = createSecondaryBridgeClient(cfg);
    sharedKey = key;
  }
  return shared;
}

export default { createSecondaryBridgeClient, getSharedSecondaryClient, computeManualSignature, SecondaryBridgeError };
