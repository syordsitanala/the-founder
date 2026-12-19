/**
 * ============================================================
 * authSessionService.js — Login Gate: kredensial & sesi cookie
 * ============================================================
 * Menyediakan:
 *  - Konfigurasi login gate dari environment variables
 *  - Verifikasi email+password (LOGIN_USERS)
 *  - Pembuatan & verifikasi session cookie bertanda tangan HMAC
 *  - Parser cookie ringan (tanpa dependency tambahan)
 * ============================================================
 */

import crypto from 'crypto';
import logger from '../utils/logger.js';

export const SESSION_COOKIE = 'gtv_session';
export const OAUTH_STATE_COOKIE = 'gtv_oauth_state';

// Kosong: situs publik The Founder tidak dikunci. Host yang ingin dikunci
// didaftarkan lewat LOGIN_GATE_HOSTS. API operator tetap dijaga apiAuth.js
// (requireDashboardAuth / requirePortalSession) dan token admin, di host mana pun.
const DEFAULT_GATE_HOSTS = [];

/** Path yang selalu boleh diakses tanpa login (integrasi mesin & aset publik). */
const ALWAYS_PUBLIC_PREFIXES = [
  '/login',
  '/auth',
  '/webhook',
  '/cron',
  '/healthz',
  '/public/voices',
  '/public/images',
  '/favicon.ico',
  '/robots.txt',
  '/.well-known'
];

// Pemisah koma ATAU titik koma (";" aman dipakai di dalam nilai --set-env-vars yang dipisah koma)
const splitList = (value = '') => value
  .split(/[,;]/)
  .map((item) => item.trim())
  .filter(Boolean);

const normalizeHost = (host = '') => String(host).trim().toLowerCase().split(':')[0];

const isTruthy = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
};

let cachedSecret = null;

/**
 * Secret untuk menandatangani cookie. Prioritas:
 * LOGIN_SESSION_SECRET → turunan dari token lain yang stabil → random per proses (dengan peringatan).
 */
function getSessionSecret() {
  if (cachedSecret) return cachedSecret;

  if (process.env.LOGIN_SESSION_SECRET?.trim()) {
    cachedSecret = process.env.LOGIN_SESSION_SECRET.trim();
    return cachedSecret;
  }

  const seed = [process.env.FOUNDER_ADMIN_TOKEN, process.env.CRON_AUTH_TOKEN]
    .filter(Boolean)
    .join('|');

  if (seed) {
    cachedSecret = crypto.createHash('sha256').update(`login-gate:${seed}`).digest('hex');
    logger.warn('⚠️ LOGIN_SESSION_SECRET belum diset — memakai secret turunan dari token lain. Set LOGIN_SESSION_SECRET untuk produksi.');
    return cachedSecret;
  }

  cachedSecret = crypto.randomBytes(32).toString('hex');
  logger.warn('⚠️ LOGIN_SESSION_SECRET belum diset — memakai secret acak. Sesi login akan hangus saat restart / antar instance.');
  return cachedSecret;
}

/**
 * Membaca konfigurasi login gate dari env (dievaluasi tiap panggilan agar mudah dites).
 */
export function getLoginGateConfig() {
  const users = new Map();
  for (const entry of (process.env.LOGIN_USERS || '').split(/[,;]/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    users.set(trimmed.slice(0, idx).trim().toLowerCase(), trimmed.slice(idx + 1));
  }

  const hosts = splitList(process.env.LOGIN_GATE_HOSTS || '').map(normalizeHost);
  const allowedEmails = splitList(process.env.LOGIN_ALLOWED_EMAILS || '').map((e) => e.toLowerCase());

  return {
    enabled: isTruthy(process.env.LOGIN_GATE_ENABLED, true),
    strict: isTruthy(process.env.LOGIN_GATE_STRICT, false),
    hosts: hosts.length ? hosts : DEFAULT_GATE_HOSTS,
    publicPrefixes: [...ALWAYS_PUBLIC_PREFIXES, ...splitList(process.env.LOGIN_GATE_PUBLIC_PATHS || '')],
    users,
    allowedEmails,
    sessionHours: Number(process.env.LOGIN_SESSION_HOURS) > 0 ? Number(process.env.LOGIN_SESSION_HOURS) : 12,
    rememberHours: Number(process.env.LOGIN_REMEMBER_HOURS) > 0 ? Number(process.env.LOGIN_REMEMBER_HOURS) : 24 * 30,
    google: {
      clientId: process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() || '',
      clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() || ''
    },
    get googleEnabled() {
      return Boolean(this.google.clientId && this.google.clientSecret);
    },
    /** Google aktif bila client ada dan minimal satu email diizinkan (LOGIN_ALLOWED_EMAILS atau LOGIN_USERS). */
    get googleLoginAvailable() {
      return this.googleEnabled && (this.allowedEmails.length > 0 || this.users.size > 0);
    },
    get hasAnyCredential() {
      return this.users.size > 0 || this.googleLoginAvailable;
    }
  };
}

/** Apakah host request termasuk yang diwajibkan login. */
export function isGatedHost(req, config = getLoginGateConfig()) {
  const forwarded = req.get('x-forwarded-host');
  const host = normalizeHost((forwarded ? forwarded.split(',')[0] : req.get('host')) || req.hostname || '');
  return config.hosts.includes(host);
}

/** Apakah path termasuk daftar publik. */
export function isPublicPath(pathname, config = getLoginGateConfig()) {
  return config.publicPrefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`) || (prefix.includes('.') && pathname === prefix));
}

/** Apakah request adalah navigasi browser (bukan fetch/XHR/aset). */
export function isBrowserNavigation(req) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  const dest = req.get('sec-fetch-dest');
  if (dest) return dest === 'document' || dest === 'iframe';
  const accept = req.get('accept') || '';
  return accept.includes('text/html');
}

const safeEqual = (a, b) => {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Verifikasi pasangan email+password terhadap LOGIN_USERS.
 * @returns {boolean}
 */
export function verifyPasswordCredential(email, password, config = getLoginGateConfig()) {
  const normalized = String(email || '').trim().toLowerCase();
  const expected = config.users.get(normalized);
  if (!expected) {
    safeEqual(String(password || ''), 'x'.repeat(String(password || '').length || 1));
    return false;
  }
  return safeEqual(expected, String(password || ''));
}

/**
 * Apakah email Google diizinkan: terdaftar di LOGIN_USERS, atau cocok
 * dengan LOGIN_ALLOWED_EMAILS (persis atau suffix @domain).
 */
export function isEmailAllowed(email, config = getLoginGateConfig()) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return false;
  if (config.users.has(normalized)) return true;
  return config.allowedEmails.some((rule) => (
    rule.startsWith('@') ? normalized.endsWith(rule) : normalized === rule
  ));
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sign = (payload) => crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');

/**
 * Membuat token sesi bertanda tangan.
 * @param {{ email: string, via: 'password'|'google', hours: number }} opts
 */
export function createSessionToken({ email, via, hours }) {
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({ sub: email, via, iat: now, exp: now + Math.round(hours * 3600) }));
  return `${payload}.${sign(payload)}`;
}

/**
 * Memverifikasi token sesi. Mengembalikan payload atau null.
 */
export function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!safeEqual(sign(payload), signature)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data?.sub || !data?.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

/** Parser cookie sederhana. */
export function parseCookies(req) {
  const header = req.get('cookie') || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      out[key] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

/** Mengambil sesi valid dari request, atau null. */
export function getSessionFromRequest(req) {
  return verifySessionToken(parseCookies(req)[SESSION_COOKIE]);
}

/** Apakah request datang lewat HTTPS (langsung atau di balik proxy Cloud Run). */
export function isSecureRequest(req) {
  const proto = (req.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  return req.secure || proto === 'https';
}

/** Opsi cookie standar. */
export function cookieOptions(req, { maxAgeMs } = {}) {
  const opts = {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureRequest(req),
    path: '/'
  };
  if (maxAgeMs) opts.maxAge = maxAgeMs;
  return opts;
}

/**
 * Membersihkan nilai `next` agar hanya path relatif same-origin.
 */
export function sanitizeNextPath(value, fallback = '/terminal') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) return fallback;
  if (/[\r\n]/.test(trimmed)) return fallback;
  if (trimmed === '/login' || trimmed.startsWith('/login/') || trimmed.startsWith('/login?') || trimmed.startsWith('/auth/')) return fallback;
  return trimmed;
}

/** URL absolut asal request (untuk redirect_uri OAuth). */
export function requestOrigin(req) {
  const forwarded = req.get('x-forwarded-host');
  const host = (forwarded ? forwarded.split(',')[0] : req.get('host')) || req.hostname;
  return `${isSecureRequest(req) ? 'https' : 'http'}://${host.trim()}`;
}
