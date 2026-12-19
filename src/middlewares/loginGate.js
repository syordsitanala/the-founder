/**
 * ============================================================
 * loginGate.js — Wajib login untuk host tertentu
 * ============================================================
 * Semua navigasi browser ke host yang di-gate (LOGIN_GATE_HOSTS;
 * default kosong, jadi situs publik The Founder tidak dikunci)
 * tanpa session cookie valid akan di-redirect ke /login?next=<url asal>.
 *
 * Path integrasi mesin (webhook, cron, healthz) dan aset
 * publik tidak pernah di-gate — lihat ALWAYS_PUBLIC_PREFIXES di
 * authSessionService.js. Tambahan pengecualian lewat
 * LOGIN_GATE_PUBLIC_PATHS (dipisah koma).
 *
 * Mode LOGIN_GATE_STRICT=true juga menolak request non-navigasi
 * (fetch/XHR/curl) dengan 401 JSON, kecuali path publik.
 * ============================================================
 */

import {
  getLoginGateConfig,
  getSessionFromRequest,
  isBrowserNavigation,
  isGatedHost,
  isPublicPath
} from '../services/authSessionService.js';
import logger from '../utils/logger.js';

let warnedNoCredential = false;

export function loginGate(req, res, next) {
  const config = getLoginGateConfig();
  if (!config.enabled) return next();
  if (!isGatedHost(req, config)) return next();

  const session = getSessionFromRequest(req);
  if (session) {
    req.user = { email: session.sub, via: session.via };
    res.locals.user = req.user;
    return next();
  }

  if (isPublicPath(req.path, config)) return next();

  if (!config.hasAnyCredential && !warnedNoCredential) {
    warnedNoCredential = true;
    logger.warn('⚠️ Login gate aktif tetapi belum ada kredensial (LOGIN_USERS / GOOGLE_OAUTH_* + LOGIN_ALLOWED_EMAILS). Semua halaman akan terkunci.');
  }

  if (isBrowserNavigation(req)) {
    const target = `/login?next=${encodeURIComponent(req.originalUrl || req.url || '/')}`;
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, target);
  }

  if (config.strict) {
    return res.status(401).json({ error: 'Unauthorized', message: 'Login required', login: '/login' });
  }

  return next();
}

export default loginGate;
