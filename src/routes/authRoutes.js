/**
 * ============================================================
 * authRoutes.js — Endpoint login / logout untuk Login Gate
 * ============================================================
 *  POST /auth/login            → email + password (LOGIN_USERS)
 *  GET  /auth/google           → mulai Google OAuth (opsional)
 *  GET  /auth/google/callback  → selesaikan Google OAuth
 *  GET|POST /auth/logout       → hapus sesi → /login
 *  GET  /auth/me               → info sesi aktif
 *  GET  /auth/status           → fitur yang aktif (untuk UI login)
 * ============================================================
 */

import { Router } from 'express';
import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import {
  SESSION_COOKIE,
  OAUTH_STATE_COOKIE,
  cookieOptions,
  createSessionToken,
  getLoginGateConfig,
  getSessionFromRequest,
  isEmailAllowed,
  requestOrigin,
  sanitizeNextPath,
  parseCookies,
  verifyPasswordCredential
} from '../services/authSessionService.js';
import logger from '../utils/logger.js';

const router = Router();

// Rate limit sederhana per IP untuk percobaan login (anti brute-force ringan)
const attempts = new Map();
const MAX_ATTEMPTS = 8;
const WINDOW_MS = 10 * 60 * 1000;

function clientIp(req) {
  return (req.get('x-forwarded-for') || '').split(',')[0].trim() || req.ip || 'unknown';
}

function isThrottled(ip) {
  const rec = attempts.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.first > WINDOW_MS) { attempts.delete(ip); return false; }
  return rec.count >= MAX_ATTEMPTS;
}

function recordFailure(ip) {
  const rec = attempts.get(ip);
  if (!rec || Date.now() - rec.first > WINDOW_MS) attempts.set(ip, { first: Date.now(), count: 1 });
  else rec.count += 1;
}

function setSession(req, res, { email, via, remember }) {
  const config = getLoginGateConfig();
  const hours = remember ? config.rememberHours : config.sessionHours;
  const token = createSessionToken({ email, via, hours });
  res.cookie(SESSION_COOKIE, token, cookieOptions(req, { maxAgeMs: remember ? hours * 3600 * 1000 : undefined }));
}

function clearSession(req, res) {
  res.clearCookie(SESSION_COOKIE, cookieOptions(req));
}

// ------------------------------------------------------------
// Status fitur (dipakai UI login untuk menampilkan tombol Google)
// ------------------------------------------------------------
router.get('/status', (req, res) => {
  const config = getLoginGateConfig();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    enabled: config.enabled,
    passwordLogin: config.users.size > 0,
    googleLogin: config.googleLoginAvailable,
    configured: config.hasAnyCredential
  });
});

// ------------------------------------------------------------
// Email + password
// ------------------------------------------------------------
router.post('/login', (req, res) => {
  const config = getLoginGateConfig();
  const ip = clientIp(req);
  res.setHeader('Cache-Control', 'no-store');

  if (isThrottled(ip)) {
    return res.status(429).json({ error: 'Too Many Requests', message: 'Terlalu banyak percobaan. Coba lagi dalam 10 menit.' });
  }

  if (config.users.size === 0) {
    return res.status(503).json({ error: 'Not Configured', message: 'Login email/password belum dikonfigurasi (LOGIN_USERS).' });
  }

  const { email, password, remember, next: nextPath } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'Bad Request', message: 'Email dan password wajib diisi.' });
  }

  if (!verifyPasswordCredential(email, password, config)) {
    recordFailure(ip);
    logger.warn(`🔒 Login gagal untuk ${String(email).slice(0, 80)} dari ${ip}`);
    return res.status(401).json({ error: 'Unauthorized', message: 'Email atau password salah.' });
  }

  attempts.delete(ip);
  const normalizedEmail = String(email).trim().toLowerCase();
  setSession(req, res, { email: normalizedEmail, via: 'password', remember: Boolean(remember) });
  logger.info(`🔓 Login berhasil: ${normalizedEmail}`);
  res.json({ success: true, email: normalizedEmail, redirect: sanitizeNextPath(nextPath) });
});

// ------------------------------------------------------------
// Google OAuth (opsional — aktif jika GOOGLE_OAUTH_CLIENT_ID/SECRET ada)
// ------------------------------------------------------------
function oauthClient(req, config) {
  return new OAuth2Client({
    clientId: config.google.clientId,
    clientSecret: config.google.clientSecret,
    redirectUri: `${requestOrigin(req)}/auth/google/callback`
  });
}

router.get('/google', (req, res) => {
  const config = getLoginGateConfig();
  if (!config.googleLoginAvailable) {
    return res.redirect(302, '/login?error=google_unavailable');
  }

  const state = crypto.randomBytes(16).toString('hex');
  const nextPath = sanitizeNextPath(req.query.next);
  res.cookie(
    OAUTH_STATE_COOKIE,
    Buffer.from(JSON.stringify({ state, next: nextPath })).toString('base64url'),
    cookieOptions(req, { maxAgeMs: 10 * 60 * 1000 })
  );

  const url = oauthClient(req, config).generateAuthUrl({
    access_type: 'online',
    scope: ['openid', 'email', 'profile'],
    state,
    prompt: 'select_account'
  });
  res.redirect(302, url);
});

router.get('/google/callback', async (req, res) => {
  const config = getLoginGateConfig();
  res.clearCookie(OAUTH_STATE_COOKIE, cookieOptions(req));

  if (!config.googleLoginAvailable) return res.redirect(302, '/login?error=google_unavailable');
  if (req.query.error) return res.redirect(302, '/login?error=google_denied');

  let stored = null;
  try {
    stored = JSON.parse(Buffer.from(parseCookies(req)[OAUTH_STATE_COOKIE] || '', 'base64url').toString('utf8'));
  } catch {
    stored = null;
  }
  if (!stored?.state || stored.state !== req.query.state) {
    return res.redirect(302, '/login?error=google_state');
  }

  try {
    const client = oauthClient(req, config);
    const { tokens } = await client.getToken(String(req.query.code || ''));
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: config.google.clientId });
    const payload = ticket.getPayload() || {};
    const email = String(payload.email || '').toLowerCase();

    if (!email || payload.email_verified === false) {
      return res.redirect(302, '/login?error=google_unverified');
    }
    if (!isEmailAllowed(email, config)) {
      logger.warn(`🔒 Google login ditolak (tidak di whitelist): ${email}`);
      return res.redirect(302, '/login?error=google_forbidden');
    }

    setSession(req, res, { email, via: 'google', remember: true });
    logger.info(`🔓 Login Google berhasil: ${email}`);
    res.redirect(302, sanitizeNextPath(stored.next));
  } catch (err) {
    logger.error({ err }, 'Google OAuth callback gagal');
    res.redirect(302, '/login?error=google_failed');
  }
});

// ------------------------------------------------------------
// Sesi
// ------------------------------------------------------------
router.get('/me', (req, res) => {
  const session = getSessionFromRequest(req);
  res.setHeader('Cache-Control', 'no-store');
  if (!session) return res.status(401).json({ authenticated: false });
  res.json({ authenticated: true, email: session.sub, via: session.via, expiresAt: new Date(session.exp * 1000).toISOString() });
});

router.all('/logout', (req, res) => {
  clearSession(req, res);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'POST' && (req.get('accept') || '').includes('application/json')) {
    return res.json({ success: true });
  }
  res.redirect(302, '/login');
});

export default router;
