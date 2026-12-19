/**
 * ============================================================
 * commandGuard.js — Penguraian perintah bot & batas frekuensi
 * ============================================================
 * 1. parseBotCommand: "/analisa@TimmySignalsBot gimana fomc" →
 *    { command: '/analisa', args: 'gimana fomc' }. Telegram menambahkan
 *    "@namabot" otomatis saat perintah dipilih dari menu di grup yang
 *    berisi lebih dari satu bot; tanpa normalisasi, pencocokan persis
 *    seperti `text === '/help'` diam-diam gagal.
 *    Perintah yang ditujukan ke bot LAIN ditandai agar diabaikan.
 *
 * 2. createRateLimiter: jendela geser di memori untuk perintah mahal
 *    (/analisa, /briefing) supaya satu grup tidak bisa memicu AI/TTS
 *    berulang-ulang. Per instance Cloud Run — cukup untuk mencegah spam,
 *    bukan untuk akuntansi biaya.
 * ============================================================
 */

const COMMAND_RE = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/;

/**
 * @param {string} text
 * @param {string} [botUsername] - username bot ini tanpa '@' ('' bila belum diketahui)
 * @returns {{isCommand: boolean, command: string|null, args: string, mention: string|null, addressedToOther: boolean}}
 */
export function parseBotCommand(text, botUsername = '') {
  const s = String(text || '').trim();
  const m = s.match(COMMAND_RE);
  if (!m) return { isCommand: false, command: null, args: '', mention: null, addressedToOther: false };
  const mention = m[2] || null;
  const me = String(botUsername || '').replace(/^@/, '').toLowerCase();
  const addressedToOther = Boolean(mention && me && mention.toLowerCase() !== me);
  return {
    isCommand: true,
    command: `/${m[1].toLowerCase()}`,
    args: (m[3] || '').trim(),
    mention,
    addressedToOther
  };
}

/** Teks perintah ternormalisasi: "/analisa args" tanpa "@namabot". */
export function normalizeCommandText(parsed, originalText) {
  if (!parsed?.isCommand) return String(originalText || '').trim();
  return parsed.args ? `${parsed.command} ${parsed.args}` : parsed.command;
}

export function createRateLimiter() {
  const hits = new Map();
  return {
    /**
     * @returns {{ok: boolean, retryInMs: number}}
     */
    take(key, limit, windowMs, nowMs = Date.now()) {
      const recent = (hits.get(key) || []).filter((t) => nowMs - t < windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return { ok: false, retryInMs: windowMs - (nowMs - recent[0]) };
      }
      recent.push(nowMs);
      hits.set(key, recent);
      if (hits.size > 2000) {
        const oldest = hits.keys().next().value;
        hits.delete(oldest);
      }
      return { ok: true, retryInMs: 0 };
    },
    reset() {
      hits.clear();
    }
  };
}

/** "2 menit" / "45 detik" */
export function describeWait(ms) {
  const sec = Math.max(1, Math.ceil(ms / 1000));
  return sec >= 60 ? `${Math.ceil(sec / 60)} menit` : `${sec} detik`;
}

export default { parseBotCommand, normalizeCommandText, createRateLimiter, describeWait };
