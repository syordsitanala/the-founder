/**
 * ============================================================
 * liveAccountStats.js — angka /stats langsung dari MetaTrader 5
 * ============================================================
 * Aturan (keputusan 12 Des 2026): /stats untuk semua akun selalu menembak MT5
 * saat itu juga, dan tidak pernah menampilkan angka dummy atau angka karangan.
 *
 * Modal hanya tampil bila bridge mengirim setoran asli (netDeposits dari deal
 * DEAL_TYPE_BALANCE, bridge sejak 12 Des 2026). "Modal Awal" versi lama —
 * saldo − profit tertutup tanpa swap/komisi, akun #39353843 tampil $9.999 —
 * tidak pernah dipakai lagi, begitu juga ROI yang dihitung darinya.
 *
 * Bila bridge gagal, kartu menyebut sebabnya tanpa angka apa pun.
 * ============================================================
 */

const round2 = (n) => Math.round(n * 100) / 100;

/** Angka hingga atau null — null/''/boolean TIDAK dianggap nol. */
export function toFiniteNumber(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** P/L bersih satu deal tertutup: profit + swap + komisi. */
export function dealNetUsd(deal) {
  return (toFiniteNumber(deal?.profit) ?? 0)
    + (toFiniteNumber(deal?.swap) ?? 0)
    + (toFiniteNumber(deal?.commission) ?? 0);
}

/**
 * Ringkasan akun dari payload LIVE /api/mt5/live.
 *
 * @param {Object} live - payload bridge {success, account, positions, pendingOrders, deals}
 * @param {Object} [opts]
 * @param {number} [opts.fetchedAtMs] - waktu data diambil (untuk dicetak di kartu)
 * @param {string|number|null} [opts.expectedLogin] - akun milik chat; beda = ditolak
 * @returns {{ok: true, ...}|{ok: false, error: string}}
 */
export function summarizeLiveAccount(live, { fetchedAtMs = Date.now(), expectedLogin = null } = {}) {
  if (!live || typeof live !== 'object') return { ok: false, error: 'bridge MT5 tidak mengirim data' };
  if (live.success === false) return { ok: false, error: live.error || 'bridge MT5 melaporkan gagal' };

  const a = live.account;
  if (!a || typeof a !== 'object') return { ok: false, error: 'bridge MT5 menjawab tanpa data akun' };

  if (expectedLogin !== null && expectedLogin !== undefined && expectedLogin !== ''
    && a.login !== null && a.login !== undefined && String(a.login) !== String(expectedLogin)) {
    return { ok: false, error: `bridge sedang terhubung ke akun #${a.login}, bukan #${expectedLogin}` };
  }
  if (a.connected === false) {
    return { ok: false, error: 'terminal MetaTrader 5 sedang tidak terhubung ke server broker' };
  }

  const balance = toFiniteNumber(a.balance);
  const equity = toFiniteNumber(a.equity);
  if (balance === null || equity === null) {
    return { ok: false, error: 'bridge MT5 tidak mengirim saldo atau ekuitas' };
  }

  const positions = Array.isArray(live.positions) ? live.positions : [];
  const pendingOrders = Array.isArray(live.pendingOrders) ? live.pendingOrders : [];
  const floatingRaw = toFiniteNumber(a.floatingProfit);
  const floatingPnl = round2(floatingRaw !== null ? floatingRaw : equity - balance);

  // Bridge mengirim paling banyak 50 deal tertutup terbaru. Bila jumlahnya sama
  // dengan closedTradesCount, daftarnya lengkap: P/L dihitung bersih per deal
  // (profit + swap + komisi). Bila terpotong, pakai netProfit bridge (jumlah
  // profit semua deal) dan katakan terus terang bahwa swap/komisi belum masuk.
  const deals = Array.isArray(live.deals) ? live.deals : [];
  const closedCount = toFiniteNumber(a.closedTradesCount);
  let closed;
  if (closedCount !== null && deals.length === closedCount) {
    let net = 0;
    let wins = 0;
    let losses = 0;
    let breakevens = 0;
    for (const d of deals) {
      const n = dealNetUsd(d);
      net += n;
      if (n > 0.005) wins++;
      else if (n < -0.005) losses++;
      else breakevens++;
    }
    closed = {
      count: deals.length,
      pnl: round2(net),
      includesCosts: true,
      wins,
      losses,
      breakevens,
      winRatePct: deals.length ? round2((wins / deals.length) * 100) : null
    };
  } else {
    // closedCount bisa null (bridge tidak mengirim jumlahnya) — itu "tidak
    // diketahui", BUKAN nol.
    closed = {
      count: closedCount,
      pnl: toFiniteNumber(a.netProfit),
      includesCosts: false,
      wins: null,
      losses: null,
      breakevens: null,
      winRatePct: closedCount === 0 ? null : toFiniteNumber(a.winRate)
    };
  }

  // Modal asli dari MT5 (bridge sejak 12 Des 2026): deal setoran/penarikan
  // (DEAL_TYPE_BALANCE). Bridge lama tidak mengirimnya → funding null → kartu
  // tanpa baris modal, persis seperti sebelumnya.
  const netDeposits = toFiniteNumber(a.netDeposits);
  const tradingNetPnl = toFiniteNumber(a.tradingNetPnl);
  const nonTrade = toFiniteNumber(a.nonTradeAdjustments);
  let funding = null;
  if (netDeposits !== null && netDeposits > 0) {
    const totalPnl = round2(equity - netDeposits);
    // Identitas: saldo = setoran bersih + P/L trading + biaya non-trading.
    // Bila tidak cocok, selisihnya disebut terus terang, bukan disembunyikan.
    const gap = tradingNetPnl !== null && nonTrade !== null
      ? round2(balance - (netDeposits + tradingNetPnl + nonTrade))
      : null;
    funding = {
      netDeposits: round2(netDeposits),
      totalDeposits: toFiniteNumber(a.totalDeposits),
      totalWithdrawals: toFiniteNumber(a.totalWithdrawals),
      nonTradeAdjustments: nonTrade,
      totalPnl,
      totalPnlPct: round2((totalPnl / netDeposits) * 100),
      unexplained: gap !== null && Math.abs(gap) >= 0.01 ? gap : null
    };
  }
  // P/L tertutup paling lengkap: tradingNetPnl bridge = semua deal BUY/SELL
  // termasuk komisi saat entry (daftar deal hanya memuat deal keluar).
  if (tradingNetPnl !== null && closed.count !== 0) {
    closed = { ...closed, pnl: round2(tradingNetPnl), includesCosts: true };
  }

  return {
    ok: true,
    login: a.login !== null && a.login !== undefined ? String(a.login) : null,
    server: a.server || null,
    balance: round2(balance),
    equity: round2(equity),
    floatingPnl,
    openPositionsCount: positions.length,
    pendingOrdersCount: pendingOrders.length,
    closed,
    funding,
    fetchedAtMs
  };
}

function signedPct(p) {
  return `${p > 0 ? '+' : ''}${Number(p).toFixed(2)}%`;
}

// ------------------------------------------------------------
// Teks kartu (HTML Telegram)
// ------------------------------------------------------------

const UNKNOWN = '—';
const MONTHS_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function fmtUsd(value, signed = false) {
  const n = toFiniteNumber(value);
  if (n === null) return UNKNOWN;
  const body = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? '-' : (signed && n > 0 ? '+' : '')}$${body}`;
}

function pnlDot(n) {
  if (n === null || n === undefined) return '⚪';
  if (n > 0.005) return '🟢';
  if (n < -0.005) return '🔴';
  return '⚪';
}

/** "12 Des 2026, 22:41:05 WIB" */
export function formatWibTimestamp(ms) {
  const d = new Date(ms + 7 * 3600 * 1000);
  const p2 = (x) => String(x).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS_ID[d.getUTCMonth()]} ${d.getUTCFullYear()}, ` +
    `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} WIB`;
}

/**
 * Teks kartu /stats.
 *
 * @param {Object|null} snapshot - hasil summarizeLiveAccount (ok:true) atau null
 * @param {Object} opts
 * @param {{login: string, server: string|null}} opts.identity
 * @param {string|null} [opts.error] - sebab data tidak tersedia
 * @param {boolean} [opts.isSecondary]
 */
export function buildLiveStatsText(snapshot, { identity, error = null, isSecondary = false } = {}) {
  const login = snapshot?.login || identity?.login || UNKNOWN;
  const server = snapshot?.server || identity?.server || UNKNOWN;
  const head = [
    '📊 <b>AUDIT KINERJA LIVE AKUN TRADING</b>',
    `<i>Akun #${esc(login)} • Server ${esc(server)}</i>`,
    '━━━━━━━━━━━━━━━━━━━━'
  ];

  if (!snapshot || snapshot.ok === false) {
    return [
      ...head,
      `⚠️ Data MT5 tidak bisa diambil sekarang: ${esc(error || snapshot?.error || 'bridge MT5 tidak terjangkau')}.`,
      'Tidak ada angka cadangan yang ditampilkan. Coba /stats lagi sebentar lagi.'
    ].join('\n');
  }

  const s = snapshot;
  const posBits = [];
  if (s.openPositionsCount > 0) posBits.push(`${s.openPositionsCount} posisi terbuka`);
  if (s.pendingOrdersCount > 0) posBits.push(`${s.pendingOrdersCount} pending order`);
  const posNote = posBits.length ? posBits.join(' · ') : 'tidak ada posisi terbuka';

  const c = s.closed;
  let closedLine;
  if (c.count === 0) {
    closedLine = `• <b>P/L Transaksi Tertutup:</b> ⚪ ${fmtUsd(0)} <i>(belum ada transaksi tertutup)</i>`;
  } else if (c.pnl === null) {
    closedLine = `• <b>P/L Transaksi Tertutup:</b> ${UNKNOWN} <i>(tidak dikirim bridge MT5)</i>`;
  } else {
    const notes = [c.count !== null ? `${c.count} transaksi` : 'jumlah transaksi tidak dikirim bridge'];
    if (!c.includesCosts) notes.push('belum termasuk swap/komisi');
    closedLine = `• <b>P/L Transaksi Tertutup:</b> ${pnlDot(c.pnl)} <b>${fmtUsd(c.pnl, true)}</b> <i>(${notes.join(', ')})</i>`;
  }

  let winLine;
  if (c.count === 0) {
    winLine = `• <b>Win Rate:</b> 🎯 ${UNKNOWN} <i>(belum ada transaksi tertutup)</i>`;
  } else if (c.winRatePct === null) {
    winLine = `• <b>Win Rate:</b> 🎯 ${UNKNOWN}`;
  } else if (c.wins !== null) {
    const parts = [`${c.wins} profit`, `${c.losses} rugi`];
    if (c.breakevens) parts.push(`${c.breakevens} impas`);
    winLine = `• <b>Win Rate:</b> 🎯 <b>${c.winRatePct.toFixed(2)}%</b> <i>(${parts.join(' · ')})</i>`;
  } else {
    winLine = `• <b>Win Rate:</b> 🎯 <b>${Number(c.winRatePct).toFixed(2)}%</b>${c.count !== null ? ` <i>(dari ${c.count} transaksi)</i>` : ''}`;
  }

  const footer = [`<i>Data live dari MetaTrader 5 • ${formatWibTimestamp(s.fetchedAtMs)}</i>`];
  if (!isSecondary) footer.push('<i>Riwayat order lengkap ada di Web Terminal atau Client Private Portal.</i>');

  const f = s.funding;
  const lines = [...head];
  if (f) {
    const split = f.totalWithdrawals
      ? ` <i>(setor ${fmtUsd(f.totalDeposits)}, tarik ${fmtUsd(f.totalWithdrawals)})</i>`
      : '';
    lines.push(`• <b>Modal (setoran bersih):</b> <b>${fmtUsd(f.netDeposits)}</b>${split}`);
  }
  lines.push(
    `• <b>Saldo:</b> <b>${fmtUsd(s.balance)}</b>`,
    `• <b>Ekuitas (Equity):</b> <b>${fmtUsd(s.equity)}</b>`
  );
  if (f) {
    lines.push(`• <b>Total P/L:</b> ${pnlDot(f.totalPnl)} <b>${fmtUsd(f.totalPnl, true)} (${signedPct(f.totalPnlPct)})</b>`);
  }
  lines.push(
    `• <b>P/L Posisi Berjalan:</b> ${pnlDot(s.floatingPnl)} ${fmtUsd(s.floatingPnl, true)} <i>(${posNote})</i>`,
    closedLine
  );
  if (f && f.nonTradeAdjustments) {
    lines.push(`• <b>Biaya/penyesuaian non-trading:</b> ${fmtUsd(f.nonTradeAdjustments, true)}`);
  }
  lines.push(winLine);
  if (f && f.unexplained !== null) {
    lines.push(`<i>⚠️ Ada selisih ${fmtUsd(f.unexplained, true)} antara saldo dan riwayat MT5 yang belum terjelaskan.</i>`);
  }

  return [...lines, '━━━━━━━━━━━━━━━━━━━━', ...footer].join('\n');
}

export default {
  toFiniteNumber,
  dealNetUsd,
  summarizeLiveAccount,
  buildLiveStatsText,
  formatWibTimestamp,
  fmtUsd
};
