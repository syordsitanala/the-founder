/**
 * ============================================================
 * numberGuard.js — Pengecekan angka narasi AI
 * ============================================================
 * Prinsip "angka dari mesin, kalimat dari AI": setiap angka di narasi
 * harus berasal dari paket data yang dikirim ke model. Model boleh
 * membulatkan (3775.92 → 3776), tidak boleh menambah angka baru (3780
 * sebagai "level psikologis" yang tidak ada di data).
 *
 * Narasi yang memuat angka asing dibuang seluruhnya — pemanggil mengirim
 * kartu data saja. Lebih baik tanpa narasi daripada narasi dengan satu
 * level karangan yang terbaca sama meyakinkannya dengan yang benar.
 *
 * Murni, tanpa I/O.
 * ============================================================
 */

/** Bilangan bulat kecil tanpa desimal (hitungan: "2 rilis", "3 skenario") selalu boleh. */
const SMALL_INT_MAX = 12;

const TIME_RE = /\b(\d{1,2}):(\d{2})\b/g;
const NUMBER_RE = /[-−+]?\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|[-−+]?\d+(?:[.,]\d+)?/g;

/**
 * "3,775.92" → 3775.92 (2 desimal) · "3775,92" → 3775.92 · "3,775" → 3775
 * (pemisah ribuan: tepat tiga digit) · "0,25" → 0.25.
 *
 * @returns {{value: number, decimals: number}}
 */
export function parseLooseNumber(raw) {
  let s = String(raw).replace('−', '-').replace(/^\+/, '');
  const hasDot = s.includes('.');
  const hasComma = s.includes(',');
  let decimals = 0;

  if (hasDot && hasComma) {
    const decSep = s.lastIndexOf('.') > s.lastIndexOf(',') ? '.' : ',';
    const thouSep = decSep === '.' ? ',' : '.';
    decimals = s.length - s.lastIndexOf(decSep) - 1;
    s = s.split(thouSep).join('').replace(decSep, '.');
  } else if (hasComma || hasDot) {
    const sep = hasComma ? ',' : '.';
    const parts = s.split(sep);
    const intPart = parts[0].replace('-', '');
    const looksThousands = parts.length > 2
      || (parts.length === 2 && parts[1].length === 3 && intPart.length <= 3 && intPart !== '0');
    if (looksThousands) {
      s = parts.join('');
    } else {
      decimals = parts[1].length;
      s = parts.join('.');
    }
  }
  return { value: Number(s), decimals };
}

/**
 * Angka dalam teks bebas. Jam HH:MM tidak ikut (lihat extractTimes).
 *
 * @returns {Array<{raw: string, value: number, decimals: number}>}
 */
export function extractNumbers(text) {
  const withoutTimes = String(text || '').replace(TIME_RE, ' ');
  const out = [];
  for (const m of withoutTimes.matchAll(NUMBER_RE)) {
    const parsed = parseLooseNumber(m[0]);
    if (Number.isFinite(parsed.value)) out.push({ raw: m[0], ...parsed });
  }
  return out;
}

/** Jam HH:MM yang disebut teks, dinormalkan ke dua digit jam. */
export function extractTimes(text) {
  return [...String(text || '').matchAll(TIME_RE)].map((m) => `${m[1].padStart(2, '0')}:${m[2]}`);
}

/**
 * Semua angka & jam yang sah dari paket data (deep walk). String angka
 * ("4.25%", "01:45–02:45") ikut diurai.
 *
 * @returns {{numbers: number[], times: Set<string>}}
 */
export function collectAllowed(dataPack) {
  const numbers = new Set();
  const times = new Set();
  const seen = new WeakSet();

  const addNumber = (n) => {
    if (!Number.isFinite(n)) return;
    numbers.add(n);
    numbers.add(Math.abs(n));
  };

  const walk = (v, depth) => {
    if (v === null || v === undefined || depth > 8) return;
    if (typeof v === 'number') {
      addNumber(v);
      return;
    }
    if (typeof v === 'string') {
      for (const t of extractTimes(v)) times.add(t);
      for (const { value } of extractNumbers(v)) addNumber(value);
      return;
    }
    if (typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    const values = Array.isArray(v) ? v : Object.values(v);
    for (const x of values) walk(x, depth + 1);
  };

  walk(dataPack, 0);
  return { numbers: [...numbers], times };
}

/**
 * Salinan persis, atau pembulatan wajar ke jumlah desimal yang ditulis
 * model (3775.92 → 3776, 3.548 → 3.5), dari salah satu angka sah.
 */
function isAllowedNumber({ value, decimals }, allowedNumbers) {
  const abs = Math.abs(value);
  if (Number.isInteger(abs) && decimals === 0 && abs <= SMALL_INT_MAX) return true;
  const step = 10 ** -decimals;
  for (const a of allowedNumbers) {
    if (Math.abs(a - abs) < 1e-9) return true;
    const rounded = Math.round(a / step) * step;
    if (Math.abs(rounded - abs) < step / 2 && Math.abs(a - abs) <= step) return true;
  }
  return false;
}

/**
 * @param {string} narrative
 * @param {{numbers: number[], times: Set<string>}} allowed - hasil collectAllowed
 * @returns {{ok: boolean, unknownNumbers: string[], unknownTimes: string[]}}
 */
export function validateNarrativeNumbers(narrative, allowed) {
  const unknownNumbers = extractNumbers(narrative)
    .filter((num) => !isAllowedNumber(num, allowed.numbers))
    .map((num) => num.raw);
  const unknownTimes = extractTimes(narrative).filter((t) => !allowed.times.has(t));
  return { ok: unknownNumbers.length === 0 && unknownTimes.length === 0, unknownNumbers, unknownTimes };
}

/** Istilah resep yang tidak boleh sampai ke grup non-admin. */
export const RECIPE_TERMS = /\b(rsi|adx|ema\d*|sma\d*|ma\s?\d{2,3}|moving averages?|atr|vwap|fibonacci|fibo|order block|choppiness|skor|score|stochastic|macd|bollinger)\b/i;

export function containsRecipeTerms(text) {
  return RECIPE_TERMS.test(String(text || ''));
}

export default {
  parseLooseNumber,
  extractNumbers,
  extractTimes,
  collectAllowed,
  validateNarrativeNumbers,
  containsRecipeTerms,
  RECIPE_TERMS
};
