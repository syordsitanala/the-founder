/**
 * ============================================================
 * mt5OrderMonitorService.js — Pemantau Notifikasi Open & Close Order Akun #39353843
 * ============================================================
 * Memantau pembukaan posisi baru (`openPositions`) dan penutupan transaksi
 * (`tradeHistory` / `deals`) pada akun utama MT5 (#39353843), lalu mengirimkan
 * notifikasi real-time khusus ke grup `MT5_ORDER_NOTIFY_CHAT_ID` (mis. -5447847188 /
 * Triveinvest-MT5-Live) — terpisah bersih dari grup Recap Admin & grup Investor.
 *
 * State tiket yang sudah dinotifikasi disimpan di Firestore + memori agar aman
 * terhadap scale-to-zero Cloud Run (0 duplikat & 0 terlewat).
 * ============================================================
 */

import admin from 'firebase-admin';
import * as telegramService from './telegramService.js';
import { fetchLiveBrokerDataStrict } from './mt5BridgeService.js';
import { getDefaultMt5Login } from '../config/mt5Account.js';
import { syncAccountDealsToLedger, extractDealDateKey } from './deskPerformanceReportService.js';
import logger from '../utils/logger.js';

const MONITOR_COLLECTION = 'founder_risk_sentinel';

// Cache in-memory per login: { initialized, openTickets: Set<string>, lastDealTicket: number }
const monitorStateByLogin = new Map();

export function parseOrderNotifyChatIds(rawOverride = undefined) {
  const raw = rawOverride !== undefined
    ? String(rawOverride || '')
    : String(process.env.MT5_ORDER_NOTIFY_CHAT_ID || '');
  return raw.split(';').map((s) => s.trim()).filter(Boolean);
}

export function getOrderMonitorConfig() {
  const chatIds = parseOrderNotifyChatIds();
  const targetLogin = String(process.env.MT5_ORDER_NOTIFY_LOGIN || getDefaultMt5Login() || '39353843').trim();
  const enabled = String(process.env.MT5_ORDER_NOTIFY_ENABLED || 'true').toLowerCase() !== 'false';
  return {
    enabled: enabled && chatIds.length > 0,
    chatIds,
    targetLogin
  };
}

function getDb() {
  try {
    if (admin.apps && admin.apps.length > 0) return admin.firestore();
  } catch {
    // Firestore belum diinisialisasi (mis. unit test murni)
  }
  return null;
}

function docIdForLogin(login) {
  return `order_monitor_${String(login).trim()}`;
}

/** Angka dari MT5 atau NaN — null/''/undefined BUKAN nol; fmtUsd mencetak NaN sebagai "—". */
function liveNumber(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/** Payload live layak dipakai untuk rekap: sukses dan saldo + ekuitas benar-benar ada. */
function isUsableLiveAccount(live) {
  return Boolean(live && live.success !== false && live.account
    && Number.isFinite(liveNumber(live.account.balance))
    && Number.isFinite(liveNumber(live.account.equity)));
}

function fmtUsd(val, withSign = false) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  const absStr = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sign = n < 0 ? '-' : (withSign ? '+' : '');
  return `${sign}$${absStr}`;
}

function fmtPriceRaw(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n === 0) return '—';
  return String(val);
}

export function formatOpenOrderNotification(pos, account = {}) {
  const type = String(pos.type || 'BUY').toUpperCase();
  const isBuy = type === 'BUY';
  const emoji = isBuy ? '🟢' : '🔴';
  const login = account.login || getDefaultMt5AccountFallback();
  const server = account.server || 'TriveInvest-MT5-Live';
  const commentLine = pos.comment ? `\n• <b>Catatan:</b> <code>${escapeHtml(pos.comment)}</code>` : '';
  // Hanya muncul bila bridge mengirim magic (bridge akun kedua); tanpa magic tampilan tidak berubah.
  const magic = Number(pos.magic);
  const sourceLine = magic === 20261209
    ? '\n• <b>Sumber:</b> Order manual (Telegram)'
    : (magic === 20261130 ? '\n• <b>Sumber:</b> AI (otomatis)' : '');

  return [
    `${emoji} <b>ORDER OPENED • ${type} ${escapeHtml(pos.symbol || 'UNKNOWN')} (${Number(pos.volume || 0).toFixed(2)} Lot)</b>`,
    `<i>Akun #${escapeHtml(login)} • ${escapeHtml(server)}</i>`,
    '━━━━━━━━━━━━━━━━━━━━',
    `• <b>Ticket:</b> <code>#${pos.ticket}</code>`,
    `• <b>Open Price:</b> <code>${fmtPriceRaw(pos.openPrice)}</code>`,
    `• <b>Stop Loss:</b> <code>${fmtPriceRaw(pos.sl)}</code> | <b>Take Profit:</b> <code>${fmtPriceRaw(pos.tp)}</code>`,
    `• <b>Waktu Buka:</b> ${escapeHtml(pos.time || new Date().toISOString())}`,
    `• <b>Equity Akun:</b> <b>${fmtUsd(account.equity)}</b>${commentLine}${sourceLine}`
  ].join('\n');
}

export function formatCloseOrderNotification(deal, account = {}) {
  const gross = Number(deal.profit || 0);
  const comm = Number(deal.commission || 0);
  const swap = Number(deal.swap || 0);
  const net = Math.round((gross + comm + swap) * 100) / 100;
  const isWin = net >= 0;
  const headerIcon = net > 0 ? '✅' : (net === 0 ? '⚪' : '🛑');
  const outcomeWord = net > 0 ? 'PROFIT' : (net === 0 ? 'BREAKEVEN' : 'LOSS');
  const pnlIcon = isWin ? '🟢' : '🔴';

  // Catatan MT5: pada DEAL_ENTRY_OUT, `deal.type === 'sell'` menutup posisi BUY, dan sebaliknya
  const rawDealType = String(deal.type || '').toLowerCase();
  const closedDirection = rawDealType === 'sell' ? 'BUY (Closed)' : (rawDealType === 'buy' ? 'SELL (Closed)' : rawDealType.toUpperCase());

  const login = account.login || getDefaultMt5AccountFallback();
  const server = account.server || 'TriveInvest-MT5-Live';
  const feeNote = (comm !== 0 || swap !== 0)
    ? ` <i>(Gross: ${fmtUsd(gross, true)} | Fee/Swap: ${fmtUsd(comm + swap, true)})</i>`
    : '';

  return [
    `${headerIcon} <b>ORDER CLOSED ${outcomeWord} • ${escapeHtml(deal.symbol || 'UNKNOWN')} (${Number(deal.volume || 0).toFixed(2)} Lot)</b>`,
    `<i>Akun #${escapeHtml(login)} • ${escapeHtml(server)}</i>`,
    '━━━━━━━━━━━━━━━━━━━━',
    `• <b>Posisi Ditutup:</b> ${escapeHtml(closedDirection)}`,
    `• <b>Deal / Order:</b> <code>#${deal.ticket}</code>${deal.order ? ` / <code>#${deal.order}</code>` : ''}`,
    `• <b>Close Price:</b> <code>${fmtPriceRaw(deal.price)}</code>`,
    `• <b>Net Realized PnL:</b> ${pnlIcon} <b>${fmtUsd(net, true)}</b>${feeNote}`,
    `• <b>Waktu Tutup:</b> ${escapeHtml(deal.time || new Date().toISOString())}`,
    `• <b>Saldo Terbaru:</b> <b>${fmtUsd(account.balance)}</b> (Equity: ${fmtUsd(account.equity)})`
  ].join('\n');
}

function getDefaultMt5AccountFallback() {
  return getDefaultMt5Login() || '39353843';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function loadMonitorState(login) {
  const key = String(login);
  if (monitorStateByLogin.has(key)) {
    return monitorStateByLogin.get(key);
  }

  const db = getDb();
  if (db) {
    try {
      const doc = await db.collection(MONITOR_COLLECTION).doc(docIdForLogin(key)).get();
      if (doc.exists) {
        const d = doc.data() || {};
        const state = {
          initialized: true,
          openTickets: new Set((d.openTickets || []).map(String)),
          lastDealTicket: Number(d.lastDealTicket || 0)
        };
        monitorStateByLogin.set(key, state);
        return state;
      }
    } catch (err) {
      logger.warn(`[MT5OrderMonitor] Gagal membaca state Firestore #${key}: ${err.message}`);
    }
  }

  return null;
}

async function saveMonitorState(login, state) {
  const key = String(login);
  monitorStateByLogin.set(key, state);

  const db = getDb();
  if (!db) return;

  try {
    await db.collection(MONITOR_COLLECTION).doc(docIdForLogin(key)).set({
      login: key,
      openTickets: Array.from(state.openTickets),
      lastDealTicket: state.lastDealTicket,
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    logger.warn(`[MT5OrderMonitor] Gagal menyimpan state Firestore #${key}: ${err.message}`);
  }
}

async function sendToOrderChats(chatIds, htmlText, customSender = null) {
  const tokenOverride = process.env.GOLD_REPORT_BOT_TOKEN || process.env.TELEGRAM_SIGNAL_BOT_TOKEN || undefined;
  let delivered = 0;

  for (const cid of chatIds) {
    if (typeof customSender === 'function') {
      await customSender(cid, htmlText);
      delivered++;
      continue;
    }
    const res = await telegramService.sendTelegramMessage(cid, htmlText, {
      parseMode: 'HTML',
      tokenOverride
    });
    if (res?.success) {
      delivered++;
    } else {
      logger.warn(`[MT5OrderMonitor] Gagal kirim ke ${cid}: ${res?.detail || 'unknown'}`);
    }
  }
  return delivered;
}

/**
 * Membandingkan snapshot posisi aktif & riwayat deal akun `#39353843` dengan
 * watermark sebelumnya, lalu menyiarkan setiap Open & Close Order baru ke
 * grup `MT5_ORDER_NOTIFY_CHAT_ID` (-5447847188).
 */
export async function checkAndNotifyAccountOrders(account, options = {}) {
  const cfg = getOrderMonitorConfig();
  const chatIds = options.chatIds || cfg.chatIds;
  const targetLogin = String(options.targetLogin || cfg.targetLogin);

  if ((!cfg.enabled && !options.force) || !chatIds.length) {
    return { checked: false, reason: 'DISABLED_OR_NO_CHAT' };
  }
  if (!account || String(account.login) !== targetLogin || account.status !== 'CONNECTED') {
    return { checked: false, reason: 'NOT_TARGET_OR_DISCONNECTED' };
  }

  const openPositions = Array.isArray(account.openPositions)
    ? account.openPositions
    : (Array.isArray(account.positions) ? account.positions : []);
  const deals = Array.isArray(account.tradeHistory)
    ? account.tradeHistory
    : (Array.isArray(account.deals) ? account.deals : []);

  const currentOpenIds = new Set(openPositions.map((p) => String(p.ticket)).filter(Boolean));
  const maxDealTicketNow = deals.reduce((mx, d) => Math.max(mx, Number(d.ticket || 0)), 0);

  // Sinkronkan juga seluruh closed deals ke Buku Besar Permanen per-Desk (#39353843)
  if (!options.customSender && deals.length > 0) {
    try {
      await syncAccountDealsToLedger(targetLogin, deals);
    } catch (ledgerErr) {
      logger.warn(`[OrderMonitor] Gagal sinkronisasi ledger desk #${targetLogin}: ${ledgerErr.message}`);
    }
  }

  let state = await loadMonitorState(targetLogin);

  // Inisialisasi pertama kali: bila sudah ada riwayat deal lama sebelum monitor aktif,
  // jadikan baseline watermark agar riwayat masa lalu tidak di-spam, namun bila akun baru
  // (lastDealTicket = 0 dan baru saja ada posisi pertama terbuka), laporkan posisi baru tersebut!
  if (!state) {
    // Bila akun sudah punya riwayat deal lama (maxDealTicketNow > 0), catat sebagai watermark awal tanpa spam histori lama.
    // Bila akun benar-benar baru/bersih (maxDealTicketNow === 0, seperti #39353843), mulai dari kosong agar order pertama langsung ternotifikasi!
    if (maxDealTicketNow > 0 || currentOpenIds.size === 0) {
      state = {
        initialized: true,
        openTickets: currentOpenIds,
        lastDealTicket: maxDealTicketNow
      };
      await saveMonitorState(targetLogin, state);
      return {
        checked: true,
        initializedBaseline: true,
        openedNotified: 0,
        closedNotified: 0,
        baselineOpenCount: currentOpenIds.size,
        baselineLastDealTicket: maxDealTicketNow
      };
    }
    state = {
      initialized: true,
      openTickets: new Set(),
      lastDealTicket: 0
    };
  }

  // 1. Deteksi Posisi BARU Terbuka (ticket belum ada di state.openTickets)
  const newlyOpened = openPositions.filter((p) => p.ticket && !state.openTickets.has(String(p.ticket)));

  // 2. Deteksi Posisi BARU Ditutup (deal.ticket > state.lastDealTicket), urut kronologis lama -> baru
  const newlyClosed = deals
    .filter((d) => Number(d.ticket || 0) > state.lastDealTicket)
    .sort((a, b) => Number(a.ticket) - Number(b.ticket));

  let openedNotified = 0;
  let closedNotified = 0;

  for (const pos of newlyOpened) {
    const msg = formatOpenOrderNotification(pos, account);
    await sendToOrderChats(chatIds, msg, options.customSender);
    openedNotified++;
  }

  for (const deal of newlyClosed) {
    const msg = formatCloseOrderNotification(deal, account);
    await sendToOrderChats(chatIds, msg, options.customSender);
    closedNotified++;
  }

  if (newlyOpened.length > 0 || newlyClosed.length > 0 || currentOpenIds.size !== state.openTickets.size) {
    const nextState = {
      initialized: true,
      openTickets: currentOpenIds,
      lastDealTicket: Math.max(state.lastDealTicket, maxDealTicketNow)
    };
    await saveMonitorState(targetLogin, nextState);
  }

  return {
    checked: true,
    openedNotified,
    closedNotified
  };
}

export function resetOrderMonitorMemoryCache() {
  monitorStateByLogin.clear();
}

export function parseMt5DealTimestampMs(rawTime) {
  if (!rawTime) return NaN;
  if (typeof rawTime === 'number') return rawTime > 1e12 ? rawTime : rawTime * 1000;
  const s = String(rawTime).trim();
  const normalized = s.replace(/^(\d{4})\.(\d{2})\.(\d{2})\s+/, '$1-$2-$3T');
  return Date.parse(normalized);
}

function summarizeDeals(deals = []) {
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let netUsd = 0;
  const bySymbol = new Map();

  for (const d of deals) {
    const net = Number(d.profit || 0) + Number(d.commission || 0) + Number(d.swap || 0);
    netUsd += net;
    if (net > 0.005) wins++;
    else if (net < -0.005) losses++;
    else breakevens++;

    const sym = String(d.symbol || 'UNKNOWN').replace(/\.[A-Z0-9]+$/i, '');
    bySymbol.set(sym, Math.round(((bySymbol.get(sym) || 0) + net) * 100) / 100);
  }

  netUsd = Math.round(netUsd * 100) / 100;
  const total = deals.length;
  const winRate = total > 0 ? Math.round((wins / total) * 1000) / 10 : null;
  const topSymbols = Array.from(bySymbol.entries()).sort((a, b) => b[1] - a[1]);

  return { total, wins, losses, breakevens, netUsd, winRate, topSymbols };
}

/**
 * Menyusun Rekap Harian Auto-Trading by Timmy yang ramah dibaca member/investor
 * untuk grup TriveInvest-MT5-Live (-5447847188).
 */
export function formatAutoTradingDailyRecap({ account = {}, todayDeals = [], openPositions = [], dateLabel = '' }) {
  const login = account.login || getDefaultMt5AccountFallback();
  // Tanpa angka cadangan: nilai yang tidak dikirim MT5 tercetak "—".
  // (Dulu saldo kosong menjadi $10,000 karangan.)
  const balance = liveNumber(account.balance);
  const equity = liveNumber(account.equity);
  const floating = Math.round((equity - balance) * 100) / 100;
  const st = summarizeDeals(todayDeals);

  const startDayBalance = balance - st.netUsd;
  const dayPct = startDayBalance > 0 ? Math.round((st.netUsd / startDayBalance) * 10000) / 100 : NaN;
  const pnlEmoji = st.netUsd > 0 ? '🟢' : (st.netUsd < 0 ? '🔴' : '⚪');
  const pctStr = Number.isFinite(dayPct) ? `${dayPct >= 0 ? '+' : ''}${dayPct.toFixed(2)}%` : '—';

  const dealLines = st.total > 0
    ? todayDeals.slice(0, 8).map((d) => {
      const net = Math.round((Number(d.profit || 0) + Number(d.commission || 0) + Number(d.swap || 0)) * 100) / 100;
      const ico = net > 0 ? '✅' : (net < 0 ? '🛑' : '⚪');
      const sym = String(d.symbol || 'UNKNOWN').replace(/\.[A-Z0-9]+$/i, '');
      return `• ${ico} <b>${escapeHtml(sym)}</b> (${Number(d.volume || 0).toFixed(2)} Lot) → <b>${fmtUsd(net, true)}</b>`;
    }).join('\n')
    : '<i>Tidak ada transaksi yang ditutup hari ini — sistem menjaga modal tetap selektif.</i>';

  return [
    '📊 <b>REKAP HARIAN • AUTO TRADING BY THEFOUNDERAI</b>',
    `<i>Akun Live #${escapeHtml(login)} • ${escapeHtml(dateLabel || 'Penutupan Harian')}</i>`,
    '━━━━━━━━━━━━━━━━━━━━',
    `💰 <b>Saldo Akun:</b> <b>${fmtUsd(balance)}</b>`,
    `📈 <b>Equity Saat Ini:</b> <b>${fmtUsd(equity)}</b>${openPositions.length ? ` <i>(Floating: ${fmtUsd(floating, true)})</i>` : ''}`,
    `📂 <b>Posisi Masih Aktif:</b> ${openPositions.length} posisi`,
    '',
    '📌 <b>Hasil Perdagangan Hari Ini</b>',
    `• <b>Hasil Bersih:</b> ${pnlEmoji} <b>${fmtUsd(st.netUsd, true)} (${pctStr})</b>`,
    `• <b>Transaksi Selesai:</b> ${st.total} posisi (${st.wins} Profit · ${st.losses} Rugi${st.breakevens ? ` · ${st.breakevens} Impas` : ''})`,
    '',
    '🧾 <b>Rincian Transaksi Selesai</b>',
    dealLines,
    '━━━━━━━━━━━━━━━━━━━━',
    '<i>Eksekusi otomatis Non-Martingale • Risiko terukur &amp; disiplin Stop Loss.</i>'
  ].join('\n');
}

/**
 * Menyusun Rekap Mingguan Auto-Trading by Timmy yang ramah dibaca member/investor
 * untuk grup TriveInvest-MT5-Live (-5447847188).
 */
export function formatAutoTradingWeeklyRecap({ account = {}, weekDeals = [], openPositions = [], periodLabel = '' }) {
  const login = account.login || getDefaultMt5AccountFallback();
  // Tanpa angka cadangan dan tanpa "Modal Awal": bridge tidak membaca setoran
  // dari MT5 (angkanya saldo − profit tertutup tanpa swap/komisi), jadi
  // pertumbuhan terhadap modal awal tidak bisa dihitung dari data asli.
  const balance = liveNumber(account.balance);
  const equity = liveNumber(account.equity);
  const st = summarizeDeals(weekDeals);

  const startWeekBalance = balance - st.netUsd;
  const weekPct = startWeekBalance > 0 ? Math.round((st.netUsd / startWeekBalance) * 10000) / 100 : NaN;
  const weekPctStr = Number.isFinite(weekPct) ? `${weekPct >= 0 ? '+' : ''}${weekPct.toFixed(2)}%` : '—';
  const pnlEmoji = st.netUsd > 0 ? '🟢' : (st.netUsd < 0 ? '🔴' : '⚪');

  // Pertumbuhan hanya bila bridge mengirim setoran asli (deal BALANCE).
  const netDeposits = liveNumber(account.netDeposits);
  let growthLine = null;
  if (Number.isFinite(netDeposits) && netDeposits > 0 && Number.isFinite(equity)) {
    const growthPct = Math.round(((equity - netDeposits) / netDeposits) * 10000) / 100;
    growthLine = `• <b>Modal (setoran bersih MT5):</b> ${fmtUsd(netDeposits)} → <b>Equity:</b> <b>${fmtUsd(equity)}</b> (${growthPct >= 0 ? '+' : ''}${growthPct.toFixed(2)}%)`;
  }

  const symBreakdown = st.topSymbols.length > 0
    ? st.topSymbols.slice(0, 5).map(([sym, net], idx) => {
      const medal = ['🥇', '🥈', '🥉'][idx] || '▫️';
      return `${medal} <b>${escapeHtml(sym)}</b>: <b>${fmtUsd(net, true)}</b>`;
    }).join('\n')
    : '<i>Belum ada transaksi selesai pada pekan ini.</i>';

  return [
    '🏆 <b>REKAP MINGGUAN • AUTO TRADING BY THEFOUNDERAI</b>',
    `<i>Akun Live #${escapeHtml(login)} • Periode ${escapeHtml(periodLabel || 'Pekan Ini')}</i>`,
    '━━━━━━━━━━━━━━━━━━━━',
    '📈 <b>Performa Sepekan</b>',
    `• <b>Hasil Bersih Pekan Ini:</b> ${pnlEmoji} <b>${fmtUsd(st.netUsd, true)} (${weekPctStr})</b>`,
    `• <b>Total Transaksi Selesai:</b> ${st.total} posisi (${st.wins} Profit · ${st.losses} Rugi${st.winRate != null ? ` · Akurasi ${st.winRate}%` : ''})`,
    `• <b>Posisi Berjalan Akhir Pekan:</b> ${openPositions.length} posisi`,
    '',
    '🏅 <b>Kontribusi Per Instrumen</b>',
    symBreakdown,
    '',
    '🏦 <b>Status Akun</b>',
    ...(growthLine ? [growthLine] : []),
    `• <b>Saldo Saat Ini:</b> <b>${fmtUsd(balance)}</b>`,
    `• <b>Equity Akhir Pekan:</b> <b>${fmtUsd(equity)}</b>`,
    '━━━━━━━━━━━━━━━━━━━━',
    '<i>Auto-Trading by TheFounderAI • Tanpa Martingale • Transparan &amp; Terukur.</i>'
  ].join('\n');
}

/**
 * Mengirimkan Rekap Harian (DAILY) atau Mingguan (WEEKLY) Auto-Trading #39353843
 * ke grup TriveInvest-MT5-Live (-5447847188).
 */
export async function sendAutoTradingAccountRecap(kind = 'DAILY', t = null, options = {}) {
  const cfg = getOrderMonitorConfig();
  const chatIds = options.chatIds || cfg.chatIds;
  if ((!cfg.enabled && !options.force) || !chatIds.length) {
    return { sent: false, reason: 'DISABLED_OR_NO_CHAT' };
  }

  // Data live wajib: tanpa cache lama dan tanpa angka cadangan. Dulu bridge
  // error membuat rekap memakai cache lama (getLiveBrokerData), dan field yang
  // kosong diisi $10,000 karangan.
  let live = options.mockLive || null;
  if (!live) {
    try {
      live = await (options.liveFetcher || fetchLiveBrokerDataStrict)();
    } catch (err) {
      logger.warn({ kind, err: err.message }, '[OrderMonitor] Rekap akun DIBATALKAN: data live MT5 tidak tersedia');
      return { sent: false, reason: 'MT5_LIVE_UNAVAILABLE', detail: err.message, kind };
    }
  }
  if (!isUsableLiveAccount(live)) {
    const detail = live?.error || 'payload MT5 tanpa saldo/ekuitas';
    logger.warn({ kind, detail }, '[OrderMonitor] Rekap akun DIBATALKAN: data live MT5 tidak lengkap');
    return { sent: false, reason: 'MT5_LIVE_UNAVAILABLE', detail, kind };
  }
  const account = live.account;
  const openPositions = live?.positions || [];
  const allDeals = live?.deals || [];

  const nowMs = Date.now();
  const dateStr = t ? `${t.day}/${t.month}/${t.year}` : new Date().toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' });

  let html;
  if (kind === 'WEEKLY') {
    const cutoffMs = nowMs - 7 * 24 * 3600 * 1000;
    const weekDeals = allDeals.filter((d) => {
      const ms = parseMt5DealTimestampMs(d.time);
      return Number.isFinite(ms) && ms >= cutoffMs;
    });
    html = formatAutoTradingWeeklyRecap({
      account,
      weekDeals,
      openPositions,
      periodLabel: `7 Hari Terakhir s/d ${dateStr}`
    });
  } else {
    const isMorning = t && Number.isFinite(Number(t.hour)) && Number(t.hour) < 12;
    let targetDateKey = null;
    let displayDateStr = dateStr;
    if (t && t.year && t.month && t.day) {
      const dtUtc = new Date(Date.UTC(Number(t.year), Number(t.month) - 1, Number(t.day) + (isMorning ? -1 : 0)));
      targetDateKey = dtUtc.toISOString().slice(0, 10);
      displayDateStr = `${String(dtUtc.getUTCDate()).padStart(2, '0')}/${String(dtUtc.getUTCMonth() + 1).padStart(2, '0')}/${dtUtc.getUTCFullYear()}`;
    }

    const cutoff24h = nowMs - 24 * 3600 * 1000;
    const todayDeals = allDeals.filter((d) => {
      if (targetDateKey) return extractDealDateKey(d) === targetDateKey;
      const ms = parseMt5DealTimestampMs(d.time);
      return Number.isFinite(ms) && ms >= cutoff24h;
    });
    html = formatAutoTradingDailyRecap({
      account,
      todayDeals,
      openPositions,
      dateLabel: isMorning ? `Sesi Penuh ${displayDateStr} • Rekap Pagi` : `${displayDateStr} • Penutupan Harian`
    });
  }

  const delivered = await sendToOrderChats(chatIds, html, options.customSender);
  return { sent: delivered > 0, delivered, kind };
}

export default {
  parseOrderNotifyChatIds,
  getOrderMonitorConfig,
  parseMt5DealTimestampMs,
  formatOpenOrderNotification,
  formatCloseOrderNotification,
  formatAutoTradingDailyRecap,
  formatAutoTradingWeeklyRecap,
  sendAutoTradingAccountRecap,
  checkAndNotifyAccountOrders,
  resetOrderMonitorMemoryCache
};
