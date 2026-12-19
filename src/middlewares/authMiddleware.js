/**
 * ============================================================
 * authMiddleware.js — Centralized Authentication Middlewares
 * ============================================================
 */

import logger from '../utils/logger.js';


/**
 * Middleware untuk verifikasi internal endpoint menggunakan Token.
 * Dipakai oleh /cron dan /webhook/telegram/{status,register} agar tidak bisa
 * diakses publik. Token yang diterima: CRON_AUTH_TOKEN, FOUNDER_ADMIN_TOKEN,
 * MT5_BRIDGE_TOKEN.
 */
export function verifyInternalAuth(req, res, next) {
  const validTokens = [
    process.env.CRON_AUTH_TOKEN,
    process.env.FOUNDER_ADMIN_TOKEN,
    process.env.MT5_BRIDGE_TOKEN
  ]
    .map((t) => (t || '').trim())
    .filter(Boolean);

  if (validTokens.length === 0) {
    logger.warn('⚠️ Token auth tidak diset di server.');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  const rawHeader =
    req.headers['x-cron-token'] ||
    req.headers['x-internal-token'] ||
    req.headers['x-founder-admin-token'] ||
    req.headers['authorization'] ||
    req.query?.token ||
    '';

  const token = String(rawHeader).replace(/^Bearer\s+/i, '').trim();

  if (!token || !validTokens.includes(token)) {
    logger.warn(`⚠️ Unauthorized internal request blocked on ${req.path}`);
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
}
