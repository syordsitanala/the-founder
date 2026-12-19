/**
 * ============================================================
 * manualOrderCard.js — Tampilan Kartu Order Manual (Telegram HTML)
 * ============================================================
 * Murni: menerima hasil preview/commit dari bridge, mengembalikan
 * { text, replyMarkup }. Semua teks dinamis di-escape karena pesan
 * blokir dari broker bisa memuat "<" atau "&".
 *
 * callback_data (maks 64 byte):
 *   mo|<id>|go        kirim
 *   mo|<id>|ga        kirim + saya paham peringatannya
 *   mo|<id>|lot|0.2   ganti lot
 *   mo|<id>|exp|GTC   ganti masa berlaku
 *   mo|<id>|rf        hitung ulang dengan harga terbaru
 *   mo|<id>|cx        batalkan kartu
 *   mo|<id>|del       batalkan pending di broker
 *   mo|<id>|st        cek status
 *   mx|<ticket>       batalkan pending manual dari daftar /orders
 *   mb|rf             segarkan daftar /orders
 * ============================================================
 */

export const MANUAL_MAGIC = 20261209;
export const AI_MAGIC = 20261130;

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function digitsOf(preview) {
  return Number.isInteger(preview?.symbol?.digits) ? preview.symbol.digits : 2;
}

export function fmtPrice(v, digits = 2) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(digits) : '—';
}

export function fmtUsd(v, { sign = false } = {}) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? '-' : (sign && n > 0 ? '+' : '')}$${abs}`;
}

function fmtPct(v, d = 2) {
  const n = Number(v);
  return Number.isFinite(n) ? `${n.toFixed(d)}%` : '—';
}

function fmtLot(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(2) : '—';
}

function signed(n, digits) {
  return `${n >= 0 ? '+' : '-'}${Math.abs(n).toFixed(digits)}`;
}

function pad(label, width = 7) {
  return label.padEnd(width, ' ');
}

export function orderTitle(order) {
  const kind = order?.kind === 'MARKET' ? '' : ` ${order?.kind || ''}`;
  return `${order?.side || '?'}${kind}`.trim();
}

function expiryLabel(expiry) {
  if (expiry === 'GTC') return 'sampai dibatalkan (GTC)';
  if (expiry === 'DAY') return 'hari ini (habis saat rollover broker)';
  return 'langsung (market)';
}

/**
 * Kartu konfirmasi dari hasil preview bridge.
 *
 * @param {object} p
 * @param {string} p.id          ID intent (10 karakter)
 * @param {object} p.preview     jawaban /api/mt5/manual/preview
 * @param {object} p.intent      intent tersimpan (untuk mode lot/expiry yang dipilih)
 * @param {boolean} p.dryRun
 * @param {number} p.validSeconds
 */
export function buildPreviewCard({ id, preview, intent, dryRun = true, validSeconds = 90, accountLabel = '' }) {
  const d = digitsOf(preview);
  const order = preview?.order || {};
  const risk = preview?.risk || {};
  const market = preview?.market || {};
  const exposure = preview?.exposure || {};
  const daily = preview?.daily || {};
  const account = preview?.account || {};
  const blocks = Array.isArray(preview?.blocks) ? preview.blocks : [];
  const warnings = Array.isArray(preview?.warnings) ? preview.warnings : [];
  const symbolName = preview?.symbol?.name || intent?.symbol || '?';
  const emoji = order.side === 'BUY' ? '🟢' : (order.side === 'SELL' ? '🔴' : '⚪');

  const lines = [];
  lines.push(`${emoji} <b>${esc(orderTitle(order))} · ${esc(symbolName)}</b>${dryRun ? '  🧪 <i>DRY-RUN</i>' : ''}`);
  const acctLine = [account.login ? `#${account.login}` : accountLabel, account.server].filter(Boolean).join(' · ');
  if (acctLine) lines.push(`<i>${esc(acctLine)}</i>`);

  if (order.side && order.entryRef !== undefined) {
    const entryRef = Number(order.entryRef);
    const sideRef = order.side === 'BUY' ? Number(market.ask) : Number(market.bid);
    const pre = [];
    if (order.kind === 'MARKET') {
      pre.push(`${pad('Entry')} ${fmtPrice(entryRef, d)}   market (${order.side === 'BUY' ? 'Ask' : 'Bid'} sekarang)`);
    } else {
      pre.push(`${pad('Entry')} ${fmtPrice(entryRef, d)}   ${signed(entryRef - sideRef, d)} dari ${order.side === 'BUY' ? 'Ask' : 'Bid'}`);
    }
    const slDist = Number(risk.slDistance);
    pre.push(`${pad('SL')} ${fmtPrice(order.sl, d)}   ${Number.isFinite(slDist) ? slDist.toFixed(d) : '—'} (${fmtPct(risk.slPctOfPrice)})`);
    if (order.tp !== null && order.tp !== undefined) {
      pre.push(`${pad('TP')} ${fmtPrice(order.tp, d)}   ${Number(risk.tpDistance).toFixed(d)}`);
      pre.push(`${pad('R:R')} 1 : ${Number(risk.rr).toFixed(1)}`);
    } else {
      pre.push(`${pad('TP')} —        (tanpa TP)`);
    }
    pre.push('');
    pre.push(`${pad('Lot')} ${fmtLot(risk.volume)}      (min ${fmtLot(preview?.symbol?.volumeMin)} · step ${fmtLot(preview?.symbol?.volumeStep)})`);
    pre.push(`${pad('Risiko')} ${fmtUsd(risk.riskUsd)}   ${fmtPct(risk.riskPct)} ekuitas`);
    pre.push(`${pad('Target')} ${fmtPct(risk.targetPct)} = ${fmtUsd(risk.equityRefUsd * risk.targetPct / 100)} → ${Number(risk.rawLot).toFixed(3)} lot ↓`);
    if (risk.rewardUsd !== null && risk.rewardUsd !== undefined) {
      pre.push(`${pad('Profit')} ${fmtUsd(risk.rewardUsd)}  ${fmtPct(risk.rewardPct)}`);
    }
    if (preview?.margin?.requiredUsd !== null && preview?.margin?.requiredUsd !== undefined) {
      pre.push(`${pad('Margin')} ${fmtUsd(preview.margin.requiredUsd)}  free ${fmtUsd(preview.margin.freeMarginUsd)}`);
    }
    pre.push('');
    pre.push(`${pad('Pasar')} ${fmtPrice(market.bid, d)} / ${fmtPrice(market.ask, d)} · spread ${Number(market.spread).toFixed(d)}`);
    pre.push(`${pad('Heat')} ${fmtPct(exposure.heatBeforePct)} → ${fmtPct(exposure.heatAfterPct)}  (maks ${fmtPct(exposure.heatCapPct)})`);
    if (exposure.usdDirection === 'LONG_USD' || exposure.usdDirection === 'SHORT_USD') {
      const cnt = Number(exposure.usdDirectionCount || 0);
      pre.push(`${pad('USD')} searah ${cnt} → ${cnt + 1}  (maks ${exposure.usdDirectionCap})`);
    }
    pre.push(`${pad('Harian')} ${fmtPct(daily.netPct)}  (batas -${fmtPct(daily.capPct)})`);
    pre.push(`${pad('Berlaku')} ${expiryLabel(order.expiry)}`);
    lines.push(`<pre>${esc(pre.join('\n'))}</pre>`);
  }

  for (const w of warnings) {
    lines.push(`⚠️ ${esc(w.detail)}`);
  }
  for (const b of blocks) {
    lines.push(`⛔ <b>${esc(b.code)}</b>: ${esc(b.detail)}`);
  }

  lines.push('');
  lines.push(`<code>ID: ${esc(id)}</code> · berlaku ${validSeconds} dtk · hanya pembuat`);
  lines.push('<i>Balas pesan ini untuk ubah: sl 3792 · tp 3730 · entry 3789 · lot 0.2 · risk 0.5 · now · gtc</i>');

  const keyboard = [];
  const ok = Boolean(preview?.ok) && blocks.length === 0;
  if (ok) {
    const lotRow = (preview.lotOptions || []).map((o) => ({
      text: `${fmtLot(o.volume)} · ${fmtUsd(o.riskUsd)}${o.selected ? ' ✓' : ''}`,
      callback_data: `mo|${id}|lot|${o.volume}`
    }));
    if (lotRow.length > 1) keyboard.push(lotRow);
    if (order.kind && order.kind !== 'MARKET') {
      keyboard.push([
        { text: `Hari ini${order.expiry === 'DAY' ? ' ✓' : ''}`, callback_data: `mo|${id}|exp|DAY` },
        { text: `GTC${order.expiry === 'GTC' ? ' ✓' : ''}`, callback_data: `mo|${id}|exp|GTC` }
      ]);
    }
    const needsAck = Boolean(preview?.needsAck);
    const sendText = dryRun
      ? (needsAck ? '🧪 KIRIM DRY-RUN (paham risikonya)' : '🧪 KIRIM DRY-RUN')
      : (needsAck ? '⚠️ KIRIM (saya paham risikonya)' : '✅ KIRIM');
    keyboard.push([{ text: sendText, callback_data: `mo|${id}|${needsAck ? 'ga' : 'go'}` }]);
    keyboard.push([
      { text: '🔄 Harga terbaru', callback_data: `mo|${id}|rf` },
      { text: '✖ Batal', callback_data: `mo|${id}|cx` }
    ]);
  } else {
    keyboard.push([
      { text: '🔄 Hitung ulang', callback_data: `mo|${id}|rf` },
      { text: '✖ Tutup', callback_data: `mo|${id}|cx` }
    ]);
  }

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } };
}

/** Kartu setelah tombol Kirim (atau status berikutnya). */
export function buildResultCard({ id, status, intentDoc = {}, result = {}, actorName = '', dryRun = false }) {
  const order = result?.order || intentDoc?.preview?.order || {};
  const risk = result?.risk || intentDoc?.preview?.risk || {};
  const d = Number.isInteger(intentDoc?.preview?.symbol?.digits) ? intentDoc.preview.symbol.digits : 2;
  const title = `${esc(orderTitle(order))} ${esc(order.symbol || intentDoc?.intent?.symbol || '')}`;
  const ticket = result?.ticket ?? intentDoc?.ticket ?? null;
  const detailLine = `${fmtLot(order.volume ?? risk.volume)} lot @ ${fmtPrice(result?.filledPrice ?? order.entryRef, d)} · SL ${fmtPrice(order.sl, d)} · TP ${order.tp ? fmtPrice(order.tp, d) : '—'}`;
  const riskLine = `Risiko ${fmtUsd(risk.riskUsd)} (${fmtPct(risk.riskPct)})`;
  const lines = [];
  const keyboard = [];

  switch (status) {
    case 'DRY_RUN_DONE':
      lines.push(`🧪 <b>DRY-RUN · ${title}</b>`);
      lines.push('Order <b>TIDAK</b> dikirim ke MT5 (MT5_ACC2_MANUAL_DRY_RUN aktif).');
      lines.push(`Yang akan dikirim: ${esc(detailLine)}`);
      lines.push(esc(riskLine));
      break;
    case 'PLACED':
      lines.push(`✅ <b>PENDING TERPASANG · ${title}</b>`);
      lines.push(`Ticket <code>#${esc(ticket)}</code> · ${esc(detailLine)}`);
      lines.push(`${esc(riskLine)} · berlaku ${esc(expiryLabel(order.expiry))}`);
      keyboard.push([
        { text: '🗑 Batalkan pending', callback_data: `mo|${id}|del` },
        { text: '🔄 Status', callback_data: `mo|${id}|st` }
      ]);
      break;
    case 'FILLED':
      lines.push(`✅ <b>TERISI · ${title}</b>`);
      lines.push(`Posisi <code>#${esc(ticket)}</code> · ${esc(detailLine)}`);
      lines.push(esc(riskLine));
      keyboard.push([{ text: '🔄 Status', callback_data: `mo|${id}|st` }]);
      break;
    case 'CLOSED':
      lines.push(`🏁 <b>SELESAI · ${title}</b>`);
      lines.push(`Posisi <code>#${esc(ticket)}</code> sudah tertutup${result?.netProfit !== undefined ? ` · hasil ${fmtUsd(result.netProfit, { sign: true })}` : ''}.`);
      break;
    case 'REJECTED':
      lines.push(`❌ <b>DITOLAK BROKER · ${title}</b>`);
      lines.push(`${esc(result?.retcodeName || result?.reason || 'ERROR')}${result?.retcode ? ` (${esc(result.retcode)})` : ''}: ${esc(result?.retcodeText || result?.detail || result?.brokerComment || '')}`);
      lines.push('<i>Tidak ada order yang terpasang. Kirim /o baru bila ingin mencoba lagi.</i>');
      break;
    case 'NOT_SENT': {
      lines.push(`⛔ <b>TIDAK DIKIRIM · ${title}</b>`);
      const reasons = Array.isArray(result?.blocks) && result.blocks.length
        ? result.blocks.map((b) => `• ${esc(b.code)}: ${esc(b.detail)}`)
        : [`• ${esc(result?.reason || 'ERROR')}: ${esc(result?.detail || '')}`];
      lines.push(...reasons);
      lines.push('<i>Order tidak sampai ke broker. Kirim /o baru setelah kondisinya berubah.</i>');
      break;
    }
    case 'UNKNOWN':
      lines.push(`⚠️ <b>STATUS BELUM PASTI · ${title}</b>`);
      lines.push('Jawaban broker tidak sampai. Order TIDAK dikirim ulang otomatis.');
      lines.push('<i>Tekan Status untuk mengecek langsung ke MT5.</i>');
      keyboard.push([{ text: '🔄 Status', callback_data: `mo|${id}|st` }]);
      break;
    case 'CANCELLED_CARD':
      lines.push(`✖ <b>Dibatalkan</b>${actorName ? ` oleh ${esc(actorName)}` : ''} · ${title}`);
      break;
    case 'EXPIRED':
      lines.push(`⌛ <b>Kartu kedaluwarsa</b> · ${title}`);
      lines.push('<i>Harga sudah berubah sejak kartu dibuat. Kirim /o lagi.</i>');
      break;
    case 'CANCELLED':
      lines.push(`🗑 <b>Pending dibatalkan</b> · ${title}`);
      if (ticket) lines.push(`Ticket <code>#${esc(ticket)}</code>`);
      break;
    case 'PENDING_GONE':
      lines.push(`⌛ <b>Pending tidak aktif lagi</b> · ${title}`);
      lines.push(`Status MT5: ${esc(result?.state || 'tidak diketahui')}.`);
      break;
    default:
      lines.push(`ℹ️ ${esc(status)} · ${title}`);
  }
  if (dryRun && status !== 'DRY_RUN_DONE') lines.push('<i>(mode dry-run)</i>');
  lines.push(`<code>ID: ${esc(id)}</code>`);
  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } };
}

function magicTag(magic) {
  if (Number(magic) === MANUAL_MAGIC) return 'MANUAL';
  if (Number(magic) === AI_MAGIC) return 'AI';
  return 'LAIN';
}

const PENDING_TYPE_NAMES = { 2: 'BUY LIMIT', 3: 'SELL LIMIT', 4: 'BUY STOP', 5: 'SELL STOP', 6: 'BUY STOP LIMIT', 7: 'SELL STOP LIMIT' };

/** Daftar /orders untuk akun kedua. */
export function buildBookCard({ live, killSwitch = null, accountLabel = '' }) {
  const acc = live?.account || {};
  const positions = Array.isArray(live?.positions) ? live.positions : [];
  const pending = Array.isArray(live?.pendingOrders) ? live.pendingOrders : [];
  const lines = [];
  lines.push(`📒 <b>AKUN ${esc(acc.login ? `#${acc.login}` : accountLabel)}</b> · <i>${esc(acc.server || '')}</i>`);
  lines.push(`Balance ${fmtUsd(acc.balance)} · Equity ${fmtUsd(acc.equity)} · Floating ${fmtUsd(Number(acc.equity) - Number(acc.balance), { sign: true })}`);
  if (killSwitch?.locked) {
    lines.push(`🛑 <b>Kill-switch akun ini TERKUNCI</b>: ${esc(killSwitch.lockedReason || '-')}`);
  }
  lines.push('');
  lines.push(`<b>Posisi terbuka (${positions.length})</b>`);
  if (!positions.length) lines.push('<i>tidak ada</i>');
  for (const p of positions) {
    lines.push(`• [${magicTag(p.magic)}] ${esc(p.type)} ${esc(p.symbol)} ${fmtLot(p.volume)} @ ${esc(p.openPrice)} · SL ${esc(p.sl || '—')} · TP ${esc(p.tp || '—')} · ${fmtUsd(p.profit, { sign: true })}`);
  }
  lines.push('');
  lines.push(`<b>Pending (${pending.length})</b>`);
  if (!pending.length) lines.push('<i>tidak ada</i>');
  const keyboard = [];
  for (const o of pending) {
    lines.push(`• [${magicTag(o.magic)}] ${esc(PENDING_TYPE_NAMES[o.type] || `TYPE ${o.type}`)} ${esc(o.symbol)} ${fmtLot(o.volume)} @ ${esc(o.openPrice)} · SL ${esc(o.sl || '—')} · TP ${esc(o.tp || '—')} · #${esc(o.ticket)}`);
    if (Number(o.magic) === MANUAL_MAGIC) {
      keyboard.push([{ text: `🗑 Batalkan #${o.ticket}`, callback_data: `mx|${o.ticket}` }]);
    }
  }
  keyboard.push([{ text: '🔄 Segarkan', callback_data: 'mb|rf' }]);
  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } };
}

// ============================================================
// Tutorial /o (dikirim saat /o diketik tanpa argumen)
// ============================================================

/**
 * Contoh XAUUSD yang sah di harga `base` (bulat): limit 20 poin dari harga,
 * stop 15 poin, SL 5 poin (± $50 per 0.10 lot), TP 30 poin.
 */
export function tutorialExamples(base) {
  return {
    sellLimit: { e: base + 20, sl: base + 25, tp: base - 10 },
    buyLimit: { e: base - 20, sl: base - 25, tp: base + 10 },
    buyStop: { e: base + 15, sl: base + 10, tp: base + 45 },
    sellStop: { e: base - 15, sl: base - 10, tp: base - 45 },
    buyNow: { sl: base - 5, tp: base + 25 }
  };
}

/**
 * Tutorial open posisi lewat /o.
 *
 * Contoh dihitung dari harga XAUUSD live bila tersedia, jadi bisa langsung
 * disalin (ketuk teks kode) dan sah saat itu juga. Tanpa harga live, contoh
 * memakai angka bulat dengan catatan "sesuaikan harga" — tidak pernah
 * disajikan sebagai harga pasar.
 *
 * @param {Object} p
 * @param {string} [p.accountLabel] - "#39362052"
 * @param {boolean} [p.dryRun=true]
 * @param {number|null} [p.bid] - Bid XAUUSD live
 * @param {number|null} [p.ask] - Ask XAUUSD live
 * @param {number} [p.targetRiskPct=0.6]
 * @param {number} [p.maxRiskPct=1]
 */
export function buildOrderTutorial({ accountLabel = '', dryRun = true, bid = null, ask = null, targetRiskPct = 0.6, maxRiskPct = 1 } = {}) {
  const live = Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask >= bid;
  const base = live ? Math.round(bid) : 3800;
  const ex = tutorialExamples(base);
  const cmd = (s) => `<code>${esc(s)}</code>`;

  const mode = dryRun
    ? '🧪 <i>Mode DRY-RUN: tombol KIRIM belum mengirim order ke broker.</i>'
    : '🔴 <b>Mode LIVE:</b> tombol KIRIM mengirim order sungguhan ke akun ini.';
  const priceLine = live
    ? `<i>XAUUSD sekarang ${fmtPrice(bid)} / ${fmtPrice(ask)} — ketuk perintah untuk menyalin</i>`
    : '<i>Contoh memakai angka bulat — sesuaikan dengan harga XAUUSD saat ini</i>';

  return [
    `📘 <b>CARA OPEN POSISI${accountLabel ? ` · akun ${esc(accountLabel)}` : ''}</b>`,
    mode,
    '━━━━━━━━━━━━━━━━━━━━',
    '<b>1. Format</b>',
    cmd('/o pair arah tipe entry sl HARGA tp HARGA'),
    `• arah: ${cmd('buy')} atau ${cmd('sell')}`,
    `• tipe: ${cmd('limit')} · ${cmd('stop')} · ${cmd('now')} (market, tanpa entry)`,
    '• SL wajib, TP boleh dikosongkan',
    '',
    '<b>2. Contoh siap salin</b>',
    priceLine,
    '• Jual saat harga naik ke entry (di atas harga sekarang):',
    `  ${cmd(`/o xau sell limit ${ex.sellLimit.e} sl ${ex.sellLimit.sl} tp ${ex.sellLimit.tp}`)}`,
    '• Beli saat harga turun ke entry (di bawah harga sekarang):',
    `  ${cmd(`/o xau buy limit ${ex.buyLimit.e} sl ${ex.buyLimit.sl} tp ${ex.buyLimit.tp}`)}`,
    '• Beli saat harga tembus ke atas entry (breakout):',
    `  ${cmd(`/o xau buy stop ${ex.buyStop.e} sl ${ex.buyStop.sl} tp ${ex.buyStop.tp}`)}`,
    '• Jual saat harga jebol ke bawah entry (breakdown):',
    `  ${cmd(`/o xau sell stop ${ex.sellStop.e} sl ${ex.sellStop.sl} tp ${ex.sellStop.tp}`)}`,
    '• Beli langsung di harga pasar:',
    `  ${cmd(`/o xau buy now sl ${ex.buyNow.sl} tp ${ex.buyNow.tp}`)}`,
    `Arah & tipe boleh tidak ditulis, mis. ${cmd(`/o xau ${ex.sellLimit.e} sl ${ex.sellLimit.sl} tp ${ex.sellLimit.tp}`)} — bot menebaknya dari posisi SL dan harga live.`,
    '',
    '<b>3. Ukuran posisi</b>',
    `Lot dihitung otomatis: target risiko ${fmtPct(targetRiskPct)} equity, maksimal ${fmtPct(maxRiskPct)}. Tambahkan di akhir perintah bila perlu:`,
    `• ${cmd('r0.5')} risiko 0.5% equity · ${cmd('$50')} risiko $50`,
    `• ${cmd('lot 0.2')} lot tetap`,
    `• ${cmd('gtc')} pending berlaku sampai dibatalkan (default: hari ini, hangus saat rollover broker)`,
    '',
    '<b>4. Setelah perintah terkirim</b>',
    'Bot membalas kartu pratinjau: lot, risiko $, R:R, margin, dan peringatan.',
    '• pilih lot & masa berlaku lewat tombol, lalu tekan <b>KIRIM</b> dalam 90 detik (hanya pembuat kartu)',
    `• ubah angka dengan reply ke kartu: ${cmd(`sl ${ex.sellLimit.sl + 2}`)} · ${cmd(`tp ${ex.sellLimit.tp - 5}`)} · ${cmd('lot 0.2')} · ${cmd('now')}`,
    '• 🔄 hitung ulang dengan harga terbaru · ✖ batal',
    '',
    '<b>5. Lainnya</b>',
    `• reply ${cmd('/o')} ke pesan sinyal: entry, SL, dan TP diambil dari sinyal (boleh ditambah ${cmd('now')} atau ${cmd('r0.5')})`,
    `• ${cmd('/orders')}: posisi & pending, dengan tombol batalkan pending`,
    '• pair: xau, eu, gu, au, nu, uj, uchf, ej, gj, aj',
    '━━━━━━━━━━━━━━━━━━━━',
    '<i>Order manual hanya dari grup ini dan oleh user yang diizinkan.</i>'
  ].join('\n');
}

export default { buildPreviewCard, buildResultCard, buildBookCard, buildOrderTutorial, tutorialExamples, esc, fmtUsd, fmtPrice, MANUAL_MAGIC, AI_MAGIC };
