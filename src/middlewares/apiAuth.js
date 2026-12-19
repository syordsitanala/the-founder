/**
 * ============================================================
 * apiAuth.js — Penjaga endpoint data akun & telemetri broker
 * ============================================================
 * Dibuat setelah ditemukan bahwa endpoint saldo bisa dipanggil
 * siapa pun tanpa kredensial. Penyebabnya: `loginGate` hanya
 * aktif untuk host di LOGIN_GATE_HOSTS (dulu default
 * ai.syordsitanala.com, kini kosong), sehingga URL Cloud Run `*.run.app`
 * melewatinya sepenuhnya, dan dalam mode non-strict request
 * non-navigasi (fetch/curl) juga diloloskan.
 *
 * Middleware di sini sengaja TIDAK bergantung pada host, jadi
 * tidak ada lagi pintu belakang lewat URL alternatif.
 *
 * Dua penjaga, dua audiens:
 *   - requireDashboardAuth : operator (sesi login-gate ATAU token admin)
 *   - requirePortalSession : investor (cookie sesi portal, terikat ke login)
 * ============================================================
 */

import crypto from 'crypto';
import {
  createSessionToken,
  getSessionFromRequest,
  parseCookies,
  verifySessionToken
} from '../services/authSessionService.js';
import logger from '../utils/logger.js';

export const PORTAL_COOKIE = 'gt_portal_session';

/** Berapa lama sesi portal investor berlaku. */
const PORTAL_SESSION_HOURS = Number(process.env.PORTAL_SESSION_HOURS) > 0
  ? Number(process.env.PORTAL_SESSION_HOURS)
  : 12;

/** Banding konstan-waktu; panjang berbeda tetap dibandingkan agar tidak bocor. */
export function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''));
  const bufB = Buffer.from(String(b ?? ''));
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function suppliedAdminToken(req) {
  return req.get('x-founder-admin-token')
    || req.get('authorization')?.replace(/^Bearer\s+/i, '')
    || '';
}

/**
 * Operator: boleh lewat bila punya sesi login-gate yang sah, atau membawa
 * FOUNDER_ADMIN_TOKEN (untuk pemanggil mesin / skrip uji).
 */
export function requireDashboardAuth(req, res, next) {
  const session = getSessionFromRequest(req);
  if (session) {
    req.user = { email: session.sub, via: session.via };
    return next();
  }

  const expected = process.env.FOUNDER_ADMIN_TOKEN;
  const supplied = suppliedAdminToken(req);
  if (expected && supplied && safeEqual(expected, supplied)) {
    req.user = { email: 'admin-token', via: 'token' };
    return next();
  }

  return res.status(401).json({
    success: false,
    error: 'Autentikasi diperlukan',
    message: 'Login lebih dulu, atau kirim header x-founder-admin-token.'
  });
}

/** Membuat token sesi portal untuk satu nomor login investor. */
export function createPortalSessionToken(login) {
  return createSessionToken({
    email: String(login),
    via: 'portal',
    hours: PORTAL_SESSION_HOURS
  });
}

/** Memasang cookie sesi portal pada response. */
export function setPortalSessionCookie(res, login) {
  const token = createPortalSessionToken(login);
  const parts = [
    `${PORTAL_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.round(PORTAL_SESSION_HOURS * 3600)}`
  ];
  // Cloud Run selalu HTTPS; di localhost cookie Secure tidak akan terkirim.
  if (process.env.NODE_ENV === 'production') parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

/**
 * Investor: wajib punya cookie sesi portal, DAN nomor login di URL harus sama
 * dengan yang ada di sesi. Tanpa pengecekan kedua ini, siapa pun yang sudah
 * login ke akunnya sendiri bisa membaca akun orang lain hanya dengan mengganti
 * angka di URL.
 */
export function requirePortalSession(req, res, next) {
  const cookies = parseCookies(req);
  const payload = verifySessionToken(cookies[PORTAL_COOKIE]);

  if (!payload || payload.via !== 'portal') {
    return res.status(401).json({
      success: false,
      error: 'Sesi portal tidak ditemukan atau sudah kedaluwarsa. Silakan login ulang.'
    });
  }

  const requested = String(req.params.login || '').trim();
  if (requested && requested !== String(payload.sub)) {
    logger.warn(
      { sessionLogin: payload.sub, requested },
      '[PortalAuth] Sesi mencoba mengakses akun milik login lain'
    );
    return res.status(403).json({
      success: false,
      error: 'Sesi ini tidak berhak membaca akun tersebut.'
    });
  }

  req.portalLogin = String(payload.sub);
  return next();
}

export default {
  requireDashboardAuth,
  requirePortalSession,
  setPortalSessionCookie,
  createPortalSessionToken,
  PORTAL_COOKIE
};
