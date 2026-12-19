import pino from 'pino';
import { getTraceContext } from '../middlewares/traceMiddleware.js';

// Konfigurasi Pino Logger
const isProduction = process.env.NODE_ENV === 'production';

// ============================================================
// SANITASI RAHASIA SEBELUM SAMPAI KE CLOUD LOGGING
// ============================================================
//
// Insiden 9 Des 2026: setiap kali sendMessage Telegram gagal, objek error
// axios dicetak utuh — termasuk `config.url` yang memuat token bot
// (`api.telegram.org/bot<token>/sendMessage`). Token TimmySignalsBot ikut
// tercatat di Cloud Logging pada 30 Nov, 2 Des, dan 9 Des.
//
// Redaksi path pino saja tidak cukup: rahasia juga bisa tersisip di dalam
// string (template literal, pesan error) atau di objek bersarang yang
// path-nya tidak bisa ditebak. Karena itu SETIAP argumen log melewati
// sanitizeForLog() di sini sebelum diteruskan ke pino.

const REDACTED = '[REDACTED]';

/** Pola rahasia di dalam string, diterapkan berurutan. */
const STRING_SECRET_PATTERNS = [
  // Token bot Telegram di URL API: .../bot123456:ABC.../sendMessage
  [/bot\d{6,}:[A-Za-z0-9_-]{30,}/g, 'bot<redacted>'],
  // Token bot Telegram telanjang: 123456:ABC...
  [/\b\d{6,}:[A-Za-z0-9_-]{30,}/g, '<redacted-bot-token>'],
  // Google API key
  [/AIza[0-9A-Za-z_-]{20,}/g, '<redacted-google-key>'],
  // Nilai query string sensitif (?key=..., &access_token=..., dst.)
  [/([?&](?:key|api_key|apikey|access_token|token|secret|password|client_secret)=)[^&\s"'#<>]+/gi, '$1<redacted>'],
  // Header Authorization
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<redacted>'],
  [/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1<redacted>'],
  // Header token kustom yang tertulis di string/JSON
  [/((?:x-bridge-token|x-cron-token|x-telegram-bot-api-secret-token|x-api-key|x-goog-api-key)["']?\s*[:=]\s*["']?)[^"',\s}]+/gi, '$1<redacted>']
];

/** Nama kunci objek yang nilainya selalu disensor utuh. */
const SENSITIVE_KEY_EXACT = /^(authorization|proxy-authorization|cookie|set-cookie|x-bridge-token|x-cron-token|x-telegram-bot-api-secret-token|x-api-key|x-goog-api-key|password|passwd|pwd|secret|token|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|private[-_]?key|client[-_]?secret|bot[-_]?token|hmac[-_]?secret|bridge[-_]?token|cron[-_]?token|webhook[-_]?secret)$/i;
/** Akhiran camelCase/snake_case yang menandakan rahasia (mis. botToken, MANUAL_HMAC_SECRET). */
const SENSITIVE_KEY_SUFFIX = /(token|secret|password|passwd|apikey|api_key|privatekey|private_key)$/i;

const MAX_DEPTH = 6;
const MAX_KEYS = 100;
const MAX_ARRAY_ITEMS = 100;
const MAX_STACK_LINES = 8;

function isSensitiveKey(key) {
  if (typeof key !== 'string' || !key) return false;
  return SENSITIVE_KEY_EXACT.test(key) || SENSITIVE_KEY_SUFFIX.test(key);
}

/**
 * Menyensor rahasia yang tersisip di dalam string.
 *
 * @param {string} str
 * @returns {string}
 */
export function redactSecretsInString(str) {
  if (typeof str !== 'string' || !str) return str;
  let out = str;
  for (const [pattern, replacement] of STRING_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function isAxiosErrorLike(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.isAxiosError === true) return true;
  return Boolean(value.config && (value.request || value.response) && typeof value.message === 'string');
}

function isAxiosResponseLike(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof value.status === 'number' &&
    value.config &&
    typeof value.config === 'object' &&
    'data' in value &&
    'headers' in value
  );
}

function isRequestLike(value) {
  if (!value || typeof value !== 'object') return false;
  const ctor = value.constructor?.name;
  if (ctor === 'ClientRequest' || ctor === 'XMLHttpRequest' || ctor === 'RedirectableRequest') return true;
  return '_header' in value || ('socket' in value && 'method' in value);
}

function redactStack(stack) {
  if (typeof stack !== 'string') return undefined;
  return redactSecretsInString(stack.split('\n').slice(0, MAX_STACK_LINES).join('\n'));
}

/** Bentuk ringkas error axios: tanpa headers, body request, maupun objek request/response. */
function compactAxiosError(err, depth, seen) {
  const response = err.response;
  const data = response?.data;
  let description;
  if (data && typeof data === 'object') {
    description = data.description ?? data.error ?? data.message;
    if (description && typeof description === 'object') {
      description = walk(description, depth + 1, seen);
    }
  } else if (typeof data === 'string') {
    description = data.slice(0, 500);
  }
  const out = {
    name: err.name || 'AxiosError',
    message: redactSecretsInString(String(err.message || '')),
    code: err.code ?? undefined,
    status: response?.status ?? err.status ?? undefined,
    description: typeof description === 'string' ? redactSecretsInString(description) : description,
    method: err.config?.method ? String(err.config.method).toUpperCase() : undefined,
    url: err.config?.url ? redactSecretsInString(String(err.config.url)) : undefined
  };
  for (const k of Object.keys(out)) {
    if (out[k] === undefined) delete out[k];
  }
  return out;
}

function compactError(err, depth, seen) {
  const out = {
    type: err.constructor?.name || err.name || 'Error',
    message: redactSecretsInString(String(err.message ?? '')),
    stack: redactStack(err.stack)
  };
  if (out.stack === undefined) delete out.stack;

  // Properti tambahan milik error (code, reason, detail, status, cause, ...)
  let count = 0;
  for (const key of Object.keys(err)) {
    if (key === 'message' || key === 'stack') continue;
    if (count >= 20) break;
    count += 1;
    out[key] = isSensitiveKey(key) ? REDACTED : walk(err[key], depth + 1, seen, key);
  }
  if (err.cause !== undefined && out.cause === undefined) {
    out.cause = walk(err.cause, depth + 1, seen, 'cause');
  }
  return out;
}

function walk(value, depth, seen, keyName = '') {
  if (value === null || value === undefined) return value;

  const t = typeof value;
  if (t === 'string') return redactSecretsInString(value);
  if (t === 'number' || t === 'boolean') return value;
  if (t === 'bigint') return value.toString();
  if (t === 'symbol') return value.toString();
  if (t === 'function') return `[Function ${value.name || 'anonymous'}]`;

  // Objek
  if (seen.has(value)) return '[Circular]';
  if (depth > MAX_DEPTH) return '[Truncated: depth]';

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return `[Binary ${value.byteLength} bytes]`;
  if (value instanceof URL) return redactSecretsInString(value.href);
  if (value instanceof Map) return { type: 'Map', size: value.size };
  if (value instanceof Set) return { type: 'Set', size: value.size };

  seen.add(value);
  try {
    if (isAxiosErrorLike(value)) return compactAxiosError(value, depth, seen);
    if (value instanceof Error) return compactError(value, depth, seen);
    if (isAxiosResponseLike(value)) {
      return {
        status: value.status,
        statusText: value.statusText ? redactSecretsInString(String(value.statusText)) : undefined,
        url: value.config?.url ? redactSecretsInString(String(value.config.url)) : undefined,
        data: walk(value.data, depth + 1, seen, 'data')
      };
    }
    if (keyName === 'request' && isRequestLike(value)) return '[Request omitted]';
    if (keyName === 'config' && typeof value.url === 'string' && 'headers' in value) {
      // Konfigurasi request axios lepas: cukup metode & URL tersensor.
      return {
        method: value.method ? String(value.method).toUpperCase() : undefined,
        url: redactSecretsInString(value.url)
      };
    }

    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => walk(item, depth + 1, seen));
      if (value.length > MAX_ARRAY_ITEMS) items.push(`… +${value.length - MAX_ARRAY_ITEMS} item`);
      return items;
    }

    const out = {};
    const keys = Object.keys(value);
    for (const key of keys.slice(0, MAX_KEYS)) {
      const v = value[key];
      if (isSensitiveKey(key) && v !== null && v !== undefined && typeof v !== 'boolean') {
        out[key] = REDACTED;
      } else {
        out[key] = walk(v, depth + 1, seen, key);
      }
    }
    if (keys.length > MAX_KEYS) out._truncatedKeys = keys.length - MAX_KEYS;
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Menyalin nilai apa pun menjadi bentuk yang aman dicatat ke log.
 *
 * - String: token bot, API key, header rahasia, dan query sensitif disensor.
 * - Error axios: diringkas menjadi { name, message, code, status, description, method, url }.
 *   `config.headers`, `config.data`, `request`, `response.config`, dan `response.request`
 *   tidak pernah ikut.
 * - Error biasa: { type, message, stack (8 baris pertama) } + properti tambahannya.
 * - Objek/array: ditelusuri sampai kedalaman 6, maks 100 kunci/item, aman dari referensi melingkar.
 *   Kunci bernama rahasia (token, secret, password, authorization, ...) disensor utuh.
 *
 * Fungsi murni: input tidak dimodifikasi.
 *
 * @param {*} value
 * @returns {*}
 */
export function sanitizeForLog(value) {
  return walk(value, 0, new WeakSet());
}

// ============================================================
// KONFIGURASI PINO
// ============================================================

function buildPinoConfig({ pretty = false, level } = {}) {
  const config = {
    level: level || process.env.LOG_LEVEL || 'info',

    // MASKING DATA SENSITIF (PII Redaction). Path err.* adalah lapis cadangan:
    // sanitizeForLog() seharusnya sudah membuangnya lebih dulu.
    redact: {
      paths: [
        'senderId', 'memberNumber', 'phone', 'noWa', 'password', 'token', 'req.body.sender', 'req.body.member',
        'err.config', 'err.request', 'err.response.config', 'err.response.request',
        'error.config', 'error.request'
      ],
      censor: REDACTED,
    },

    // Semua argumen sudah melewati sanitizeForLog() di pembungkus. Serializer
    // bawaan pino untuk `err` akan menimpa `type` menjadi "Object" pada objek
    // yang sudah disanitasi, jadi objek polos dibiarkan apa adanya; Error asli
    // (bila ada yang lolos dari pembungkus) tetap disanitasi di sini.
    serializers: {
      err: (v) => (v instanceof Error ? sanitizeForLog(v) : v),
      error: (v) => (v instanceof Error ? sanitizeForLog(v) : v),
    },

    formatters: {
      level: (label) => {
        return { level: label.toUpperCase() };
      },
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  // Gunakan pino-pretty saat development agar log mudah dibaca manusia
  if (pretty) {
    config.transport = {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:standard',
        ignore: 'pid,hostname'
      }
    };
  }
  return config;
}

function sanitizeArg(arg) {
  if (typeof arg === 'string') return redactSecretsInString(arg);
  if (arg !== null && typeof arg === 'object') return sanitizeForLog(arg);
  return arg;
}

function logWithContext(base, level, message, ...args) {
  let safeMessage = sanitizeArg(message);
  let safeArgs = args.map(sanitizeArg);

  // logger.error(err) — pertahankan bentuk lama pino: error di bawah kunci `err`
  // dan pesannya menjadi `msg` bila tidak ada teks lain.
  if (message instanceof Error) {
    if (!safeArgs.length) safeArgs = [safeMessage.message];
    safeMessage = { err: safeMessage };
  }

  const context = getTraceContext();

  if (context && Object.keys(context).length > 0) {
    // Jika argument pertama adalah string, sisipkan context sebagai object pertama
    if (typeof safeMessage === 'string') {
      base[level](context, safeMessage, ...safeArgs);
    }
    // Jika argument pertama adalah object/error, gabungkan dengan context
    else if (typeof safeMessage === 'object') {
      base[level]({ ...context, ...safeMessage }, ...safeArgs);
    }
    else {
      base[level](context, safeMessage, ...safeArgs);
    }
  } else {
    // Jika dipanggil di luar konteks request (misal saat boot)
    base[level](safeMessage, ...safeArgs);
  }
}

function wrapPino(base) {
  return {
    info: (...args) => logWithContext(base, 'info', ...args),
    warn: (...args) => logWithContext(base, 'warn', ...args),
    error: (...args) => logWithContext(base, 'error', ...args),
    debug: (...args) => logWithContext(base, 'debug', ...args),
    fatal: (...args) => logWithContext(base, 'fatal', ...args),
  };
}

const baseLogger = pino(buildPinoConfig({ pretty: !isProduction }));

/**
 * Membungkus Pino Logger agar otomatis menyisipkan
 * context (Trace ID, Sender ID) ke setiap baris log,
 * setelah seluruh argumen disanitasi dari rahasia.
 */
export const logger = wrapPino(baseLogger);

/**
 * Logger dengan pembungkus & sanitasi yang sama persis, tetapi menulis JSON ke
 * stream yang diberikan (tanpa pino-pretty). Dipakai uji untuk memeriksa
 * keluaran log yang sebenarnya.
 *
 * @param {import('stream').Writable} stream
 * @param {{ level?: string }} [options]
 */
export function createLoggerForStream(stream, options = {}) {
  const base = pino(buildPinoConfig({ pretty: false, level: options.level || 'debug' }), stream);
  return wrapPino(base);
}

export default logger;
