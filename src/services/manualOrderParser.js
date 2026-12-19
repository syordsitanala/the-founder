/**
 * ============================================================
 * manualOrderParser.js — Parser Perintah Order Manual (/o)
 * ============================================================
 * Murni (tanpa I/O). Menerjemahkan:
 *
 *   /o xau sell limit 3788 sl 3791 tp 3732
 *   /o xau 3788 sl 3791 tp 3732            (arah & tipe ditebak)
 *   /o xau sell now sl 3791 tp 3732 $50    (market, risiko $50)
 *   /o eu buy stop 1.1680 sl 1.1650 tp 1.1750 r0.5 gtc
 *   (reply /o ke teks sinyal / kartu sinyal bot)
 *
 * menjadi intent. Tipe LIMIT/STOP final ditentukan bridge dari harga
 * live; parser hanya menolak hal yang bisa dipastikan salah tanpa harga.
 * Ambigu = tolak dengan pesan jelas, tidak pernah menebak angka.
 * ============================================================
 */

import { normalizeBaseSymbol, detectSymbolInText } from '../config/instrumentSpecs.js';

export const ORDER_COMMANDS = Object.freeze(['/o', '/order']);
export const BOOK_COMMANDS = Object.freeze(['/orders', '/posisi', '/akun']);

const SYMBOL_TOKENS = Object.freeze({
  xau: 'XAUUSD', xauusd: 'XAUUSD', gold: 'XAUUSD', emas: 'XAUUSD',
  nas: 'NAS100', nas100: 'NAS100', nasdaq: 'NAS100', us100: 'NAS100', ustec: 'NAS100', nq: 'NAS100', nq100: 'NAS100', nq20r: 'NAS100',
  eurusd: 'EURUSD', eu: 'EURUSD', fiber: 'EURUSD',
  gbpusd: 'GBPUSD', gu: 'GBPUSD', cable: 'GBPUSD',
  audusd: 'AUDUSD', au: 'AUDUSD', aussie: 'AUDUSD',
  nzdusd: 'NZDUSD', nu: 'NZDUSD', kiwi: 'NZDUSD',
  usdjpy: 'USDJPY', uj: 'USDJPY',
  usdchf: 'USDCHF', uchf: 'USDCHF', swissy: 'USDCHF',
  eurjpy: 'EURJPY', ej: 'EURJPY',
  gbpjpy: 'GBPJPY', gj: 'GBPJPY', gopher: 'GBPJPY',
  audjpy: 'AUDJPY', aj: 'AUDJPY'
});

// Rentang harga masuk akal per simbol: dipakai HANYA untuk memutus angka
// ambigu seperti "3,788" (ribuan) vs "1,165" (desimal).
const PRICE_RANGES = Object.freeze({
  XAUUSD: [300, 50000],
  NAS100: [2000, 200000],
  JPY: [20, 500],
  DEFAULT: [0.1, 10]
});

function priceRange(symbol) {
  if (!symbol) return null;
  if (PRICE_RANGES[symbol]) return PRICE_RANGES[symbol];
  if (symbol.endsWith('JPY')) return PRICE_RANGES.JPY;
  return PRICE_RANGES.DEFAULT;
}

function inRange(value, range) {
  return range ? value >= range[0] && value <= range[1] : true;
}

/**
 * "3788" | "3,788.50" | "3.788,50" | "1,16500" | "3788,5" -> number.
 * Mengembalikan { value } atau { error }.
 */
export function parseNumberToken(raw, symbol = null) {
  const s = String(raw ?? '').trim().replace(/^[@=:]+/, '');
  if (!/^\d[\d.,]*$/.test(s)) return { error: `"${raw}" bukan angka` };
  const hasComma = s.includes(',');
  const hasDot = s.includes('.');
  let candidates;
  if (hasComma && hasDot) {
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    candidates = lastDot > lastComma
      ? [s.replace(/,/g, '')]
      : [s.replace(/\./g, '').replace(',', '.')];
  } else if (hasComma) {
    const parts = s.split(',');
    if (parts.length > 2) {
      candidates = [s.replace(/,/g, '')];
    } else if (parts[1].length === 3) {
      candidates = [parts.join(''), `${parts[0]}.${parts[1]}`];
    } else {
      candidates = [`${parts[0]}.${parts[1]}`];
    }
  } else if (hasDot) {
    const parts = s.split('.');
    candidates = parts.length > 2 ? [s.replace(/\./g, '')] : [s];
  } else {
    candidates = [s];
  }
  const values = [...new Set(candidates.map(Number).filter((v) => Number.isFinite(v) && v > 0))];
  if (!values.length) return { error: `"${raw}" bukan angka` };
  if (values.length === 1) return { value: values[0] };
  const range = priceRange(symbol);
  const fitting = values.filter((v) => inRange(v, range));
  if (fitting.length === 1) return { value: fitting[0] };
  return { error: `Angka "${raw}" ambigu (${values.join(' atau ')}). Tulis pakai titik desimal, mis. ${values[values.length - 1]}.` };
}

/**
 * Memisahkan perintah dari teks. `/o@BotLain` diabaikan (milik bot lain).
 *
 * @returns {{ command: string|null, args: string }}
 */
export function extractCommand(text, botUsername = '') {
  const m = String(text || '').trim().match(/^\/([a-z]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!m) return { command: null, args: '' };
  const command = `/${m[1].toLowerCase()}`;
  if (m[2] && botUsername && m[2].toLowerCase() !== String(botUsername).toLowerCase()) {
    return { command: null, args: '' };
  }
  return { command, args: (m[3] || '').trim() };
}

function tokenize(args) {
  return String(args || '')
    .replace(/[–—]/g, '-')
    // frasa dua kata: "stop loss" bukan order STOP, "take profit" = tp
    .replace(/\bstop[\s_-]*loss\b/gi, 'sl')
    .replace(/\btake[\s_-]*profit\b/gi, 'tp')
    .replace(/\bentry[\s_-]*price\b/gi, 'entry')
    .replace(/([a-z])[:=](?=\d)/gi, '$1 ')
    .replace(/(^|\s)@(?=\d)/g, '$1@ ')
    .split(/[\s;|]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

const SIDE_WORDS = { buy: 'BUY', long: 'BUY', beli: 'BUY', sell: 'SELL', short: 'SELL', jual: 'SELL' };
const KIND_WORDS = {
  limit: 'LIMIT', lmt: 'LIMIT',
  stop: 'STOP', stp: 'STOP',
  market: 'MARKET', mkt: 'MARKET', now: 'MARKET', instant: 'MARKET', sekarang: 'MARKET'
};

function emptyFields(symbolHint = null) {
  return {
    symbol: symbolHint,
    side: null,
    kind: null,
    entry: null,
    sl: null,
    tps: [],
    riskPct: null,
    riskUsd: null,
    lot: null,
    expiry: null
  };
}

/**
 * Inti parser token (dipakai /o, reply /o, dan reply-edit).
 */
function parseTokens(args, opts = {}) {
  const tokens = tokenize(args);
  const out = emptyFields(opts.symbolHint || null);
  const errors = [];
  const numberAt = (i, label, { allowPercent = false } = {}) => {
    let tok = tokens[i];
    if (tok === undefined) {
      errors.push(`Angka untuk ${label} tidak ada.`);
      return null;
    }
    if (allowPercent && tok.endsWith('%')) tok = tok.slice(0, -1);
    const r = parseNumberToken(tok, allowPercent ? null : out.symbol);
    if (r.error) {
      errors.push(`${label}: ${r.error}`);
      return null;
    }
    return r.value;
  };

  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    const t = raw.toLowerCase();

    // simbol (token pertama yang cocok, boleh berakhiran broker .gk / .m)
    const symKey = t.replace(/\.[a-z0-9]+$/, '').replace('/', '');
    if (!out.symbol && SYMBOL_TOKENS[symKey]) {
      out.symbol = SYMBOL_TOKENS[symKey];
      continue;
    }

    // gabungan arah+tipe: buylimit, sell_stop, buy-limit
    const combo = t.match(/^(buy|sell)[_-]?(limit|stop)$/);
    if (combo) {
      out.side = SIDE_WORDS[combo[1]];
      out.kind = KIND_WORDS[combo[2]];
      continue;
    }
    if (SIDE_WORDS[t]) {
      if (out.side && out.side !== SIDE_WORDS[t]) errors.push('Arah order ganda (buy dan sell).');
      out.side = SIDE_WORDS[t];
      continue;
    }
    if (KIND_WORDS[t]) {
      out.kind = KIND_WORDS[t];
      continue;
    }

    // label + angka (sl 3791 | sl3791 | tp2 3732 | e 3788 | @ 3788 | risk 0.5%)
    const labelled = t.match(/^(sl|stoploss|tp\d?|takeprofit|target|e|entry|at|@|price|lot|lots|vol|r|risk)(\d[\d.,]*)?$/);
    if (labelled) {
      const label = labelled[1];
      const isRisk = label === 'r' || label === 'risk';
      let value = null;
      if (labelled[2] !== undefined) {
        const r = parseNumberToken(labelled[2], isRisk ? null : out.symbol);
        if (r.error) errors.push(`${label}: ${r.error}`); else value = r.value;
      } else {
        value = numberAt(++i, label, { allowPercent: isRisk });
      }
      if (value === null) continue;
      if (label === 'sl' || label === 'stoploss') out.sl = value;
      else if (/^tp\d?$/.test(label) || label === 'takeprofit' || label === 'target') out.tps.push(value);
      else if (['e', 'entry', 'at', '@', 'price'].includes(label)) out.entry = value;
      else if (['lot', 'lots', 'vol'].includes(label)) out.lot = value;
      else if (isRisk) out.riskPct = value;
      continue;
    }

    // r0.5 | r0.5% | 0.5%
    const rPct = t.match(/^r?(\d+(?:[.,]\d+)?)%$/) || t.match(/^r(\d+(?:[.,]\d+)?)$/);
    if (rPct) {
      out.riskPct = Number(rPct[1].replace(',', '.'));
      continue;
    }
    // $50 | usd50
    const usd = t.match(/^(?:\$|usd)(\d+(?:[.,]\d+)?)$/);
    if (usd) {
      out.riskUsd = Number(usd[1].replace(',', '.'));
      continue;
    }
    if (t === '$' || t === 'usd') {
      const v = numberAt(++i, 'risiko $');
      if (v !== null) out.riskUsd = v;
      continue;
    }
    // 0.2lot | 0.2lots
    const lotInline = t.match(/^(\d+(?:[.,]\d+)?)lots?$/);
    if (lotInline) {
      out.lot = Number(lotInline[1].replace(',', '.'));
      continue;
    }
    // masa berlaku
    if (t === 'exp' || t === 'expiry') {
      const nxt = String(tokens[++i] || '').toLowerCase();
      if (nxt === 'gtc') out.expiry = 'GTC';
      else if (['day', 'today', 'hari', 'harian'].includes(nxt)) out.expiry = 'DAY';
      else errors.push(`exp harus "day" atau "gtc", dapat "${nxt || '(kosong)'}".`);
      continue;
    }
    if (t === 'gtc') { out.expiry = 'GTC'; continue; }
    if (['day', 'today', 'harian'].includes(t)) { out.expiry = 'DAY'; continue; }

    // angka telanjang pertama = entry
    if (/^\d[\d.,]*$/.test(t)) {
      if (out.entry === null) {
        const r = parseNumberToken(t, out.symbol);
        if (r.error) errors.push(`entry: ${r.error}`); else out.entry = r.value;
        continue;
      }
      errors.push(`Angka "${raw}" tidak jelas milik apa. Beri label: sl / tp / entry / lot.`);
      continue;
    }

    errors.push(`Kata "${raw}" tidak dikenal.`);
  }

  return { fields: out, errors };
}

function pickTakeProfit(tps, entry) {
  if (!tps.length) return null;
  if (entry === null || entry === undefined) return tps[tps.length - 1];
  return tps.reduce((best, tp) => (Math.abs(tp - entry) > Math.abs(best - entry) ? tp : best), tps[0]);
}

function finalize(fields, errors) {
  const f = { ...fields };
  if (f.kind === 'MARKET' && f.entry !== null) {
    errors.push('Order market tidak memakai harga entry. Hapus angka entry, atau pakai limit/stop.');
  }
  if (!f.symbol) errors.push('Simbol tidak ada. Contoh: /o xau sell limit 3788 sl 3791 tp 3732');
  if (f.sl === null) errors.push('Stop Loss (sl) wajib diisi.');
  if (f.kind !== 'MARKET' && f.entry === null) errors.push('Harga entry tidak ada. Tulis angkanya, atau "now" untuk market.');
  if (f.riskPct !== null && f.riskUsd !== null) errors.push('Pilih salah satu: risiko % atau risiko $.');
  if (f.riskPct !== null && !(f.riskPct > 0)) errors.push('Risiko % harus lebih dari 0.');
  if (f.lot !== null && !(f.lot > 0)) errors.push('Lot harus lebih dari 0.');

  const tp = pickTakeProfit(f.tps, f.entry);
  const ref = f.kind === 'MARKET' ? null : f.entry;
  if (ref !== null && f.sl !== null) {
    const slSide = f.sl < ref ? 'BUY' : (f.sl > ref ? 'SELL' : null);
    if (slSide === null) errors.push('SL sama dengan entry.');
    if (f.side && slSide && f.side !== slSide) {
      errors.push(`${f.side}: SL ${f.sl} ada di sisi yang salah terhadap entry ${ref}.`);
    }
    if (tp !== null && slSide) {
      const tpOk = slSide === 'BUY' ? tp > ref : tp < ref;
      if (!tpOk) errors.push(`TP ${tp} dan SL ${f.sl} ada di sisi yang sama terhadap entry ${ref}.`);
    }
    if (!f.side && slSide) f.side = slSide;
  } else if (!f.side && tp !== null && f.sl !== null) {
    f.side = tp > f.sl ? 'BUY' : 'SELL';
  }
  if (f.kind === 'MARKET' && !f.side) errors.push('Order market butuh arah: buy atau sell.');
  if (f.kind === 'MARKET' && f.side && tp !== null && f.sl !== null) {
    const tpOk = f.side === 'BUY' ? tp > f.sl : tp < f.sl;
    if (!tpOk) errors.push(`${f.side}: TP ${tp} dan SL ${f.sl} terbalik.`);
  }

  return {
    ok: errors.length === 0,
    errors,
    intent: {
      symbol: f.symbol ? normalizeBaseSymbol(f.symbol) : null,
      side: f.side,
      kind: f.kind,
      entry: f.kind === 'MARKET' ? null : f.entry,
      sl: f.sl,
      tp,
      tpCandidates: f.tps,
      riskPct: f.riskPct,
      riskUsd: f.riskUsd,
      lot: f.lot,
      expiry: f.expiry || 'DAY'
    }
  };
}

/** Argumen setelah /o. */
export function parseOrderCommand(args) {
  const { fields, errors } = parseTokens(args);
  return finalize(fields, errors);
}

function signalFields(text) {
  const src = String(text || '');
  const errors = [];
  const base = detectSymbolInText(src);
  const symbol = base ? normalizeBaseSymbol(base) : null;
  const grab = (re) => {
    const m = src.match(re);
    if (!m) return null;
    const r = parseNumberToken(m[1], symbol);
    if (r.error) {
      errors.push(r.error);
      return null;
    }
    return r.value;
  };

  // Hanya spasi/tab di antara arah dan tipe: "SELL" di akhir baris lalu
  // "Stop Loss" di baris berikutnya bukan SELL STOP.
  const dirKind = src.match(/\b(buy|sell)\b(?:[ \t]*[-_]?[ \t]*(limit|stop)\b(?![ \t]*loss))?/i);
  const side = dirKind ? dirKind[1].toUpperCase() : null;
  const kind = dirKind && dirKind[2] ? dirKind[2].toUpperCase() : null;
  const entry = grab(/\b(?:entry(?:\s*price)?|open\s*price)\b[^0-9\n]{0,24}?(\d[\d.,]*)/i) ?? grab(/@\s*(\d[\d.,]*)/);
  const sl = grab(/(?:\bsl\b|stop\s*loss)(?:\s*\(sl\))?\s*[:=]?\s*(\d[\d.,]*)/i);
  const tps = [];
  const tpRe = /(?:\btp\s*\d?\b|take\s*profit(?:\s*\d)?)(?:\s*\(tp\s*\d?\))?\s*[:=]?\s*(\d[\d.,]*)/gi;
  let m;
  while ((m = tpRe.exec(src)) !== null) {
    const r = parseNumberToken(m[1], symbol);
    if (!r.error) tps.push(r.value);
  }
  return {
    fields: { ...emptyFields(symbol), side, kind, entry, sl, tps },
    errors
  };
}

/**
 * Teks sinyal bebas. Label dicari di seluruh teks, jadi format tempel
 * ("Entry Price: 3788", "Stop Loss (SL): 3791") maupun kartu sinyal bot
 * ("📍 Entry 3788.04", "🎯 TP3 ...") sama-sama terbaca. Market tidak pernah
 * ditebak dari teks bebas: user menulis "/o now" bila mau market.
 */
export function parseSignalText(text) {
  const { fields, errors } = signalFields(text);
  return finalize(fields, errors);
}

/**
 * Reply "/o [opsi]" ke pesan sinyal: angka dari pesan, opsi dari argumen
 * (opsi menang). Contoh: reply "/o now r0.5" ke kartu sinyal.
 */
export function parseReplyOrder(replyText, args = '') {
  const base = signalFields(replyText);
  const over = parseTokens(args, { symbolHint: base.fields.symbol });
  const merged = { ...base.fields };
  for (const [k, v] of Object.entries(over.fields)) {
    if (k === 'tps') continue;
    if (v !== null && v !== undefined) merged[k] = v;
  }
  if (over.fields.tps.length) merged.tps = over.fields.tps;
  if (merged.kind === 'MARKET') merged.entry = null;
  return finalize(merged, [...base.errors, ...over.errors]);
}

/**
 * Validasi ulang intent tersimpan setelah disunting (field datar, tp tunggal).
 */
export function revalidateIntent(intent) {
  return finalize({
    symbol: intent.symbol || null,
    side: intent.side || null,
    kind: intent.kind || null,
    entry: intent.kind === 'MARKET' ? null : (intent.entry ?? null),
    sl: intent.sl ?? null,
    tps: intent.tp !== null && intent.tp !== undefined ? [intent.tp] : [],
    riskPct: intent.riskPct ?? null,
    riskUsd: intent.riskUsd ?? null,
    lot: intent.lot ?? null,
    expiry: intent.expiry || null
  }, []);
}

/**
 * Argumen pendek untuk menyunting kartu lewat reply: "sl 3792", "lot 0.2",
 * "risk 0.5", "now", "gtc". Hanya field yang disebut yang berubah.
 */
export function parseEditCommand(text, symbolHint = null) {
  const { fields, errors } = parseTokens(text, { symbolHint });
  const patch = {};
  if (fields.sl !== null) patch.sl = fields.sl;
  if (fields.tps.length) patch.tp = fields.tps[fields.tps.length - 1];
  if (fields.entry !== null) patch.entry = fields.entry;
  if (fields.lot !== null) patch.lot = fields.lot;
  if (fields.riskPct !== null) { patch.riskPct = fields.riskPct; patch.riskUsd = null; patch.lot = null; }
  if (fields.riskUsd !== null) { patch.riskUsd = fields.riskUsd; patch.riskPct = null; patch.lot = null; }
  if (fields.lot !== null) patch.lot = fields.lot;
  if (fields.expiry) patch.expiry = fields.expiry;
  if (fields.kind) patch.kind = fields.kind;
  if (fields.side) patch.side = fields.side;
  if (fields.symbol && fields.symbol !== symbolHint) errors.push('Simbol tidak bisa diganti lewat edit. Kirim /o baru.');
  if (!Object.keys(patch).length && !errors.length) {
    errors.push('Tidak ada yang diubah. Contoh: sl 3792 · tp 3730 · lot 0.2 · risk 0.5 · now');
  }
  return { ok: errors.length === 0, errors, patch };
}

const CARD_ID_RE = /\bID\s*[:#]?\s*([a-z0-9]{10})\b/i;

/** ID intent tercetak di kartu ("ID: k3x9p2q7ab"). */
export function extractCardId(text) {
  const m = String(text || '').match(CARD_ID_RE);
  return m ? m[1] : null;
}

export const ORDER_USAGE = [
  'Format order manual:',
  '/o xau sell limit 3788 sl 3791 tp 3732',
  '/o xau 3788 sl 3791 tp 3732   (arah & tipe ditebak)',
  '/o xau sell now sl 3791 tp 3732   (market)',
  'opsi: r0.5 · $50 · lot 0.2 · gtc',
  'atau reply /o ke pesan sinyal.',
  'Tutorial lengkap: ketik /o saja.'
].join('\n');

export default {
  ORDER_COMMANDS,
  BOOK_COMMANDS,
  ORDER_USAGE,
  extractCommand,
  parseNumberToken,
  parseOrderCommand,
  parseSignalText,
  parseReplyOrder,
  revalidateIntent,
  parseEditCommand,
  extractCardId
};
