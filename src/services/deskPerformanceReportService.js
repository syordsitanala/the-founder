/**
 * ============================================================
 * deskPerformanceReportService.js — Segmented Live Desk Ledger & Visual Reports
 * ============================================================
 * Mengelola atribusi transaksi tertutup (closed deals) akun MT5 utama (#39353843)
 * secara terpisah & murni untuk 2 grup investor:
 *
 *   1. GOLD_NASDAQ Desk → Hanya closed deals XAUUSD & NAS100/NQ20R
 *      Dikirim ke grup The Founder Investor - Gold & Nasdaq (-1004442843454)
 *
 *   2. FOREX Desk       → Hanya closed deals 9 Pair Forex
 *      Dikirim ke grup The Founder Investor - FOREX (-1005775570342)
 *
 * Aturan Publikasi (Sesuai Arahan Founder):
 *   • Paket 3 Kartu Visual:
 *       - DAILY      : Dark High-Contrast Bar Card (Senin–Jumat malam)
 *       - WEEKLY     : Clean Editorial White Bar Card + 2 Dark Pills (Sabtu pagi)
 *       - CUMULATIVE : Since Day One Equity Curve + +25% Challenge Goal ($12,500)
 *   • Anti-Spam / Clean Feed:
 *       Bila pada hari/minggu tersebut 0 transaksi closed di desk terkait,
 *       laporan untuk desk itu otomatis di-skip agar grup tetap bersih.
 *   • Confidentiality:
 *       Caption & visual ke grup investor 100% bebas dari istilah indikator internal.
 * ============================================================
 */

import admin from 'firebase-admin';
import * as telegramService from './telegramService.js';
import { getLiveBrokerData } from './mt5BridgeService.js';
import { getDefaultMt5Login } from '../config/mt5Account.js';
import { getSymbolSpec, normalizeBaseSymbol } from '../config/symbolSpecs.js';
import { renderDeskPerformanceCard } from '../utils/deskCardRenderer.js';
import logger from '../utils/logger.js';

const LEDGER_COLLECTION = 'founder_mt5_deals_ledger';
const STATE_COLLECTION = 'founder_desk_report_state';

const BULAN_PENDEK_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const BULAN_PANJANG_ID = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];
const HARI_PANJANG_ID = {
  Mon: 'Senin',
  Tue: 'Selasa',
  Wed: 'Rabu',
  Thu: 'Kamis',
  Fri: 'Jumat',
  Sat: 'Sabtu',
  Sun: 'Minggu'
};

// Cache in-memory per login: Map<login, Map<ticketStr, NormalizedDeal>>
const ledgerCacheByLogin = new Map();
const sentSlotMemory = new Set();

export const DESK_KEYS = {
  GOLD_NASDAQ: 'GOLD_NASDAQ',
  FOREX: 'FOREX'
};

export const DESK_META = {
  GOLD_NASDAQ: {
    key: 'GOLD_NASDAQ',
    title: 'GOLD & NASDAQ',
    badgeLabel: 'GOLD & NASDAQ AUTOPILOT',
    shortName: 'Gold & Nasdaq',
    theme: 'gold_nasdaq'
  },
  FOREX: {
    key: 'FOREX',
    title: 'FOREX INSTITUTIONAL',
    badgeLabel: 'FOREX AUTOPILOT',
    shortName: 'Forex',
    theme: 'forex'
  }
};

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseIdList(raw) {
  return String(raw || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

function getDb() {
  try {
    if (admin.apps && admin.apps.length > 0) return admin.firestore();
  } catch {
    // Unit test / offline mode tanpa Firebase Admin aktif
  }
  return null;
}

/**
 * Menyaring Chat ID tujuan laporan performa per-desk.
 * Default (`DESK_PERF_INCLUDE_ADMIN=true`): mengirim ke Grup Investor masing-masing
 * SEKALIGUS ke Grup `The Founder Admin` (-5568396155) agar Founder ikut memantau live.
 * Bila `DESK_PERF_INCLUDE_ADMIN=false`, hanya mengirim ke grup Investor murni.
 */
function resolveInvestorOnlyChatIds(explicitRaw, fallbackReportRaw, adminIdsSet) {
  const explicit = parseIdList(explicitRaw);
  if (explicit.length > 0) return explicit;

  const candidates = parseIdList(fallbackReportRaw);
  if (candidates.length === 0) return [];

  const includeAdmin = String(process.env.DESK_PERF_INCLUDE_ADMIN || 'true').toLowerCase() !== 'false';
  if (includeAdmin) return candidates;

  const filtered = candidates.filter((id) => !adminIdsSet.has(id));
  return filtered.length > 0 ? filtered : candidates;
}

export function getDeskReportConfig() {
  const enabled = String(process.env.DESK_PERF_REPORT_ENABLED || 'true').toLowerCase() !== 'false';
  const targetLogin = String(
    process.env.DESK_PERF_LOGIN ||
    process.env.MT5_ORDER_NOTIFY_LOGIN ||
    getDefaultMt5Login() ||
    '39353843'
  ).trim();

  const baseCapitalUsd = Number(process.env.DESK_PERF_BASE_CAPITAL_USD || 10000);
  const challengeTargetPct = Number(process.env.DESK_PERF_CHALLENGE_TARGET_PCT || 25);
  const adminIdsSet = new Set(parseIdList(process.env.FOUNDER_ADMIN_CHAT_ID));

  const goldNasdaqChatIds = resolveInvestorOnlyChatIds(
    process.env.DESK_PERF_GOLD_CHAT_ID,
    process.env.GOLD_REPORT_CHAT_ID,
    adminIdsSet
  );

  const forexChatIds = resolveInvestorOnlyChatIds(
    process.env.DESK_PERF_FOREX_CHAT_ID,
    process.env.FOREX_REPORT_CHAT_ID,
    adminIdsSet
  );

  return {
    enabled,
    targetLogin,
    baseCapitalUsd: Number.isFinite(baseCapitalUsd) && baseCapitalUsd > 0 ? baseCapitalUsd : 10000,
    challengeTargetPct: Number.isFinite(challengeTargetPct) && challengeTargetPct > 0 ? challengeTargetPct : 25,
    goldNasdaqChatIds,
    forexChatIds
  };
}

/**
 * Mengklasifikasikan simbol deal MT5 ke desk murni:
 *   • 'GOLD_NASDAQ' untuk XAUUSD / Gold & NAS100 / NQ20R / US100
 *   • 'FOREX'       untuk pair mata uang Forex (GBPUSD, EURJPY, dst.)
 *   • null          untuk entri non-instrumen (deposit/withdrawal kosong, dll.)
 */
export function classifyDealDesk(rawSymbol) {
  const raw = String(rawSymbol || '').trim();
  if (!raw) return null;

  const base = normalizeBaseSymbol(raw);
  const spec = getSymbolSpec(raw);

  if (spec.isGold || spec.isIndex || base === 'XAUUSD' || base === 'NAS100') {
    return DESK_KEYS.GOLD_NASDAQ;
  }

  // Validasi pair Forex 6 huruf alfabet (mis. GBPUSD, EURJPY, USDCHF)
  if (spec.isForex && /^[A-Z]{6}$/.test(base)) {
    return DESK_KEYS.FOREX;
  }

  return null;
}

/**
 * Mengekstrak tanggal sesi perdagangan institusional `YYYY-MM-DD` dari deal MT5:
 *   • Pada string `mt5_bridge.py` (`"YYYY.MM.DD HH:MM:SS"` yang merepresentasikan
 *     Server Time +7 jam / WIB +2 jam), jam `00:00–06:59` adalah sesi New York
 *     (`22:00–04:59 WIB`) dari hari perdagangan yang dibuka pagi sebelumnya (`date - 1`).
 *   • Format ISO bertanda zona waktu dikonversi ke sesi perdagangan WIB (rollover `05:00 WIB`).
 */
export function extractDealDateKey(deal = {}) {
  if (deal.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(String(deal.dateKey))) {
    return String(deal.dateKey);
  }
  const raw = String(deal.time || '').trim();
  if (!raw) return null;

  const mt5Match = raw.match(/^(\d{4})[.-](\d{2})[.-](\d{2})(?:\s+(\d{2}):(\d{2})(?::\d{2})?)?$/);
  if (mt5Match) {
    const baseKey = `${mt5Match[1]}-${mt5Match[2]}-${mt5Match[3]}`;
    const hourNum = mt5Match[4] !== undefined ? Number(mt5Match[4]) : 12;
    if (Number.isFinite(hourNum) && hourNum < 7) {
      return addDays(baseKey, -1);
    }
    return baseKey;
  }

  const parsedMs = typeof deal.time === 'number'
    ? (deal.time > 1e12 ? deal.time : deal.time * 1000)
    : Date.parse(raw);

  if (Number.isFinite(parsedMs)) {
    // Geser -5 jam dari WIB agar transaksi 00:00–04:59 WIB tetap menyatu dalam sesi hari sebelumnya
    const sessionAdjustedMs = parsedMs + (7 - 5) * 3600 * 1000;
    return new Date(sessionAdjustedMs).toISOString().slice(0, 10);
  }

  return null;
}

/**
 * Menormalkan satu objek deal MT5 mentah menjadi entri buku besar per-desk.
 */
export function normalizeLedgerDeal(rawDeal = {}) {
  const ticket = String(rawDeal.ticket ?? '').trim();
  if (!ticket) return null;

  const desk = classifyDealDesk(rawDeal.symbol);
  if (!desk) return null;

  const dateKey = extractDealDateKey(rawDeal);
  if (!dateKey) return null;

  const baseSymbol = normalizeBaseSymbol(rawDeal.symbol);
  const profit = round2(rawDeal.profit || 0);
  const commission = round2(rawDeal.commission || 0);
  const swap = round2(rawDeal.swap || 0);
  const netProfit = round2(profit + commission + swap);

  return {
    ticket,
    order: rawDeal.order ? String(rawDeal.order) : '',
    time: String(rawDeal.time || ''),
    dateKey,
    symbol: String(rawDeal.symbol || baseSymbol),
    baseSymbol,
    desk,
    type: String(rawDeal.type || ''),
    volume: round2(rawDeal.volume || 0),
    price: Number(rawDeal.price || 0),
    profit,
    commission,
    swap,
    netProfit
  };
}

function ledgerDocId(login) {
  return `ledger_${String(login).trim()}`;
}

async function ensureLedgerLoaded(login) {
  const key = String(login).trim();
  if (ledgerCacheByLogin.has(key)) {
    return ledgerCacheByLogin.get(key);
  }

  const map = new Map();
  const db = getDb();
  if (db) {
    try {
      const snap = await db.collection(LEDGER_COLLECTION).doc(ledgerDocId(key)).get();
      if (snap.exists) {
        const stored = snap.data()?.dealsByTicket || {};
        for (const [tId, item] of Object.entries(stored)) {
          const norm = normalizeLedgerDeal({ ...item, ticket: tId });
          if (norm) map.set(norm.ticket, norm);
        }
      }
    } catch (err) {
      logger.warn(`[DeskReport] Gagal memuat ledger Firestore akun #${key}: ${err.message}`);
    }
  }

  ledgerCacheByLogin.set(key, map);
  return map;
}

/**
 * Menyinkronkan daftar closed deals terbaru dari MT5 ke buku besar permanen (memori + Firestore),
 * sehingga histori Mingguan & Since Day One tidak pernah hilang meski lewat 50 transaksi.
 */
export async function syncAccountDealsToLedger(login, rawDeals = []) {
  const key = String(login || getDeskReportConfig().targetLogin).trim();
  const ledgerMap = await ensureLedgerLoaded(key);
  const newlyAdded = [];

  for (const raw of (Array.isArray(rawDeals) ? rawDeals : [])) {
    const norm = normalizeLedgerDeal(raw);
    if (!norm) continue;
    const prev = ledgerMap.get(norm.ticket);
    if (!prev || prev.netProfit !== norm.netProfit || prev.dateKey !== norm.dateKey) {
      ledgerMap.set(norm.ticket, norm);
      newlyAdded.push(norm);
    }
  }

  if (newlyAdded.length > 0) {
    const db = getDb();
    if (db) {
      try {
        const patchObj = {};
        for (const d of newlyAdded) {
          patchObj[d.ticket] = d;
        }
        await db.collection(LEDGER_COLLECTION).doc(ledgerDocId(key)).set(
          {
            login: key,
            updatedAt: new Date().toISOString(),
            totalStoredDeals: ledgerMap.size,
            dealsByTicket: patchObj
          },
          { merge: true }
        );
      } catch (err) {
        logger.warn(`[DeskReport] Gagal menyimpan update ledger Firestore akun #${key}: ${err.message}`);
      }
    }
  }

  return {
    totalDeals: ledgerMap.size,
    newlySynced: newlyAdded.length,
    deals: Array.from(ledgerMap.values())
  };
}

export function resetDeskLedgerMemoryCache() {
  ledgerCacheByLogin.clear();
  sentSlotMemory.clear();
}

// ============================================================
// PERHITUNGAN TANGGAL & AGREGASI PER DESK
// ============================================================

function parseDateKeyUtc(dateKey) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1));
}

function formatDateKeyUtc(dt) {
  return dt.toISOString().slice(0, 10);
}

function addDays(dateKey, deltaDays) {
  const dt = parseDateKeyUtc(dateKey);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return formatDateKeyUtc(dt);
}

/**
 * Mengembalikan daftar 5 tanggal Senin–Jumat (`Mon`..`Fri`) untuk minggu yang memuat `asOfDateKey`.
 * Bila dipanggil pada hari Sabtu (`Sat`) atau Minggu (`Sun`), otomatis mengacu ke pekan kerja
 * Senin–Jumat yang baru saja selesai!
 */
export function getTradingWeekDateKeys(asOfDateKey) {
  const dt = parseDateKeyUtc(asOfDateKey);
  const dow = dt.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  let diffToMonday;
  if (dow === 6) diffToMonday = -5;       // Sabtu -> Senin minggu ini
  else if (dow === 0) diffToMonday = -6;  // Minggu -> Senin minggu lalu
  else diffToMonday = 1 - dow;            // Senin..Jumat -> Senin minggu berjalan

  const mondayKey = addDays(asOfDateKey, diffToMonday);
  const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
  return labels.map((dayShort, idx) => ({
    dayShort,
    dayUpper: dayShort.toUpperCase(),
    dateKey: addDays(mondayKey, idx)
  }));
}

function fmtShortDateEn(dateKey) {
  const [, m, d] = String(dateKey).split('-').map(Number);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[(m || 1) - 1]} ${Number(d)}`;
}

function fmtShortDateId(dateKey) {
  const [, m, d] = String(dateKey).split('-').map(Number);
  return `${Number(d)} ${BULAN_PENDEK_ID[(m || 1) - 1]}`;
}

function fmtLongDateId(dateKey) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  return `${Number(d)} ${BULAN_PANJANG_ID[(m || 1) - 1]} ${y}`;
}

function getShortWeekdayEn(dateKey) {
  const dt = parseDateKeyUtc(dateKey);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dt.getUTCDay()];
}

/**
 * Menentukan target Challenge aktif secara dinamis:
 * Default ke `configuredTargetPct` (+25% -> $12,500). Bila profit kumulatif sudah
 * melampaui target tersebut, otomatis naik ke tangga berikutnya (+50%, +100%, dst.).
 */
export function resolveActiveChallengeGoal(cumulativePct, baseCapitalUsd = 10000, configuredTargetPct = 25) {
  const ladder = [configuredTargetPct, 50, 100, 150, 200].filter(
    (v, idx, arr) => v >= configuredTargetPct && arr.indexOf(v) === idx
  );
  const activePct = ladder.find((step) => cumulativePct < step) || (Math.ceil((cumulativePct + 1) / 50) * 50);
  const targetBalanceUsd = round2(baseCapitalUsd * (1 + activePct / 100));
  const targetProfitUsd = round2(targetBalanceUsd - baseCapitalUsd);
  return {
    targetPct: activePct,
    targetBalanceUsd,
    targetProfitUsd
  };
}

/**
 * Menghitung seluruh metrik untuk 3 kartu visual (DAILY, WEEKLY, CUMULATIVE)
 * khusus untuk 1 Desk (`GOLD_NASDAQ` atau `FOREX`) hingga tanggal `asOfDateKey`.
 */
export function computeDeskPerformanceSnapshot({
  deals = [],
  desk = DESK_KEYS.GOLD_NASDAQ,
  asOfDateKey,
  baseCapitalUsd = 10000,
  challengeTargetPct = 25,
  accountLogin = '39353843'
}) {
  const deskMeta = DESK_META[desk] || DESK_META.GOLD_NASDAQ;
  const effectiveAsOf = asOfDateKey || formatDateKeyUtc(new Date(Date.now() + 7 * 3600 * 1000));

  // Ambil hanya deal milik desk terkait hingga tanggal laporan, urut kronologis
  const normalizedList = deals
    .map((d) => (d.desk && d.dateKey && typeof d.netProfit === 'number' ? d : normalizeLedgerDeal(d)))
    .filter((d) => d && d.desk === desk && d.dateKey <= effectiveAsOf)
    .sort((a, b) => {
      if (a.dateKey !== b.dateKey) return a.dateKey.localeCompare(b.dateKey);
      return Number(a.ticket) - Number(b.ticket);
    });

  // Kelompokkan per tanggal
  const byDate = new Map();
  for (const d of normalizedList) {
    if (!byDate.has(d.dateKey)) byDate.set(d.dateKey, []);
    byDate.get(d.dateKey).push(d);
  }

  const sortedDateKeys = Array.from(byDate.keys()).sort();
  let runningBalance = baseCapitalUsd;
  const dailySeries = [];
  const dailyByKey = new Map();

  for (const dk of sortedDateKeys) {
    const dayDeals = byDate.get(dk);
    const startBal = round2(runningBalance);
    const netUsd = round2(dayDeals.reduce((acc, item) => acc + item.netProfit, 0));
    const endBal = round2(startBal + netUsd);
    const pct = startBal > 0 ? round2((netUsd / startBal) * 100) : 0;
    const wins = dayDeals.filter((x) => x.netProfit > 0.005).length;
    const losses = dayDeals.filter((x) => x.netProfit < -0.005).length;

    const symMap = new Map();
    for (const x of dayDeals) {
      symMap.set(x.baseSymbol, round2((symMap.get(x.baseSymbol) || 0) + x.netProfit));
    }
    const topSymbols = Array.from(symMap.entries()).sort((a, b) => b[1] - a[1]);

    const entry = {
      dateKey: dk,
      weekdayShort: getShortWeekdayEn(dk),
      weekdayUpper: getShortWeekdayEn(dk).toUpperCase(),
      shortDateLabel: fmtShortDateId(dk),
      dealsCount: dayDeals.length,
      wins,
      losses,
      startBalance: startBal,
      netUsd,
      endBalance: endBal,
      pct,
      topSymbol: topSymbols[0] ? { symbol: topSymbols[0][0], netUsd: topSymbols[0][1] } : null,
      topSymbols
    };

    runningBalance = endBal;
    dailySeries.push(entry);
    dailyByKey.set(dk, entry);
  }

  // 1. DATA HARIAN (DAILY) pada `effectiveAsOf`
  const todayStats = dailyByKey.get(effectiveAsOf) || null;
  const hasTodayClosedDeals = Boolean(todayStats && todayStats.dealsCount > 0);

  // Susun bar chart harian: bila sudah ada >= 3 hari aktif historis, tampilkan 4–5 sesi aktif terakhir (gaya Foto #1).
  // Bila akun baru jalan 1–2 hari, tampilkan kerangka Mon–Fri pekan ini agar proporsi visual tetap seimbang & rapi.
  const weekSlots = getTradingWeekDateKeys(effectiveAsOf);
  let dailyBars = [];
  if (dailySeries.length >= 3) {
    dailyBars = dailySeries.slice(-5).map((d) => ({
      label: d.weekdayUpper,
      subLabel: d.shortDateLabel,
      pct: d.pct,
      netUsd: d.netUsd,
      state: d.netUsd > 0 ? 'profit' : (d.netUsd < 0 ? 'loss' : 'flat'),
      isToday: d.dateKey === effectiveAsOf
    }));
  } else {
    dailyBars = weekSlots.map((slot) => {
      const st = dailyByKey.get(slot.dateKey);
      if (!st) {
        return {
          label: slot.dayUpper,
          subLabel: fmtShortDateId(slot.dateKey),
          pct: 0,
          netUsd: 0,
          state: slot.dateKey > effectiveAsOf ? 'upcoming' : 'empty',
          isToday: slot.dateKey === effectiveAsOf
        };
      }
      return {
        label: slot.dayUpper,
        subLabel: st.shortDateLabel,
        pct: st.pct,
        netUsd: st.netUsd,
        state: st.netUsd > 0 ? 'profit' : (st.netUsd < 0 ? 'loss' : 'flat'),
        isToday: slot.dateKey === effectiveAsOf
      };
    });
  }

  const daily = {
    hasClosedDeals: hasTodayClosedDeals,
    dateKey: effectiveAsOf,
    dateLabelId: fmtLongDateId(effectiveAsOf),
    weekdayId: HARI_PANJANG_ID[getShortWeekdayEn(effectiveAsOf)] || '',
    startBalance: todayStats ? todayStats.startBalance : round2(runningBalance),
    endBalance: todayStats ? todayStats.endBalance : round2(runningBalance),
    netUsd: todayStats ? todayStats.netUsd : 0,
    pct: todayStats ? todayStats.pct : 0,
    dealsCount: todayStats ? todayStats.dealsCount : 0,
    wins: todayStats ? todayStats.wins : 0,
    losses: todayStats ? todayStats.losses : 0,
    topSymbol: todayStats?.topSymbol || null,
    topSymbols: todayStats?.topSymbols || [],
    bars: dailyBars
  };

  // 2. DATA MINGGUAN (WEEKLY — Mon..Fri)
  const mondayKey = weekSlots[0].dateKey;
  const fridayKey = weekSlots[weekSlots.length - 1].dateKey;

  // Saldo desk di awal Senin = baseCapital + seluruh deal sebelum mondayKey
  const netBeforeWeek = round2(
    normalizedList
      .filter((d) => d.dateKey < mondayKey)
      .reduce((acc, d) => acc + d.netProfit, 0)
  );
  const weekStartBalance = round2(baseCapitalUsd + netBeforeWeek);
  const weekDeals = normalizedList.filter((d) => d.dateKey >= mondayKey && d.dateKey <= fridayKey);
  const weekNetUsd = round2(weekDeals.reduce((acc, d) => acc + d.netProfit, 0));
  const weekEndBalance = round2(weekStartBalance + weekNetUsd);
  const weekPct = weekStartBalance > 0 ? round2((weekNetUsd / weekStartBalance) * 100) : 0;

  const weeklyBars = weekSlots.map((slot) => {
    const st = dailyByKey.get(slot.dateKey);
    if (!st) {
      return {
        label: slot.dayShort,
        dateKey: slot.dateKey,
        pct: 0,
        netUsd: 0,
        dealsCount: 0,
        state: 'empty',
        statusText: 'no trade'
      };
    }
    const state = st.netUsd > 0 ? 'profit' : (st.netUsd < 0 ? 'loss' : 'flat');
    const statusText = st.netUsd > 0 ? 'profit ✓' : (st.netUsd < 0 ? 'capped 🛡️' : 'breakeven');
    return {
      label: slot.dayShort,
      dateKey: slot.dateKey,
      pct: st.pct,
      netUsd: st.netUsd,
      dealsCount: st.dealsCount,
      state,
      statusText
    };
  });

  const activeWeekDays = weeklyBars.filter((b) => b.dealsCount > 0);
  const greenWeekDays = activeWeekDays.filter((b) => b.netUsd > 0).length;
  const weekSymMap = new Map();
  for (const d of weekDeals) {
    weekSymMap.set(d.baseSymbol, round2((weekSymMap.get(d.baseSymbol) || 0) + d.netProfit));
  }
  const weekTopSymbols = Array.from(weekSymMap.entries()).sort((a, b) => b[1] - a[1]);

  const weekly = {
    hasClosedDeals: weekDeals.length > 0,
    mondayKey,
    fridayKey,
    eyebrowEn: `One week · ${fmtShortDateEn(mondayKey)} – ${fmtShortDateEn(fridayKey)}`,
    periodLabelId: `Senin, ${fmtShortDateId(mondayKey)} → Jumat, ${fmtShortDateId(fridayKey)}`,
    startBalance: weekStartBalance,
    endBalance: weekEndBalance,
    netUsd: weekNetUsd,
    pct: weekPct,
    dealsCount: weekDeals.length,
    wins: weekDeals.filter((d) => d.netProfit > 0.005).length,
    losses: weekDeals.filter((d) => d.netProfit < -0.005).length,
    activeDaysCount: activeWeekDays.length,
    greenDaysCount: greenWeekDays,
    topSymbols: weekTopSymbols,
    bars: weeklyBars
  };

  // 3. DATA KUMULATIF ("SINCE DAY ONE CHALLENGE CURVE")
  const totalNetUsd = round2(runningBalance - baseCapitalUsd);
  const totalPct = baseCapitalUsd > 0 ? round2((totalNetUsd / baseCapitalUsd) * 100) : 0;
  const totalTradingDays = dailySeries.length;
  const totalGreenDays = dailySeries.filter((d) => d.netUsd > 0).length;
  const firstDayKey = dailySeries[0]?.dateKey || effectiveAsOf;
  const goal = resolveActiveChallengeGoal(totalPct, baseCapitalUsd, challengeTargetPct);

  // Sampling maksimal 8 titik pada kurva agar node lingkaran tetap lega & mudah dibaca
  let sampledDays = dailySeries;
  if (dailySeries.length > 7) {
    const picked = [];
    const lastIdx = dailySeries.length - 1;
    const steps = 6;
    for (let i = 0; i <= steps; i++) {
      const idx = Math.round((i / steps) * lastIdx);
      if (!picked.includes(dailySeries[idx])) picked.push(dailySeries[idx]);
    }
    sampledDays = picked;
  }

  const curvePoints = [
    { label: 'Start', balance: baseCapitalUsd, netUsd: 0 },
    ...sampledDays.map((d) => ({
      label: fmtShortDateEn(d.dateKey),
      balance: d.endBalance,
      netUsd: round2(d.endBalance - baseCapitalUsd)
    }))
  ];

  // Garis referensi di dalam grafik: bila progres sudah >= 55% menuju Goal utama, tampilkan garis Goal utama;
  // bila masih awal perjalanan, tampilkan checkpoint terdekat (+5% / +10% / +15%) agar kurva tampak dinamis ala Foto #3!
  const progressRatio = goal.targetProfitUsd > 0 ? totalNetUsd / goal.targetProfitUsd : 0;
  let chartReferenceLabel = `+${goal.targetPct}% Goal = $${goal.targetBalanceUsd.toLocaleString('en-US')}`;
  let chartReferenceBalance = goal.targetBalanceUsd;

  if (progressRatio < 0.55) {
    const checkpoints = [5, 10, 15, 20, goal.targetPct].filter((p) => p <= goal.targetPct);
    const nextCp = checkpoints.find((p) => totalPct < p * 0.92) || goal.targetPct;
    chartReferenceBalance = round2(baseCapitalUsd * (1 + nextCp / 100));
    chartReferenceLabel = nextCp === goal.targetPct
      ? `+${goal.targetPct}% Goal = $${chartReferenceBalance.toLocaleString('en-US')}`
      : `Checkpoint +${nextCp}% = $${chartReferenceBalance.toLocaleString('en-US')}`;
  }

  const cumulative = {
    hasClosedDeals: normalizedList.length > 0,
    firstDayKey,
    firstDayLabelId: fmtLongDateId(firstDayKey),
    asOfDateKey: effectiveAsOf,
    tradingDaysCount: totalTradingDays,
    greenDaysCount: totalGreenDays,
    eyebrowEn: `${totalTradingDays} trading ${totalTradingDays === 1 ? 'day' : 'days'} · Since Day One`,
    baseCapitalUsd,
    currentBalance: round2(runningBalance),
    totalNetUsd,
    totalPct,
    dealsCount: normalizedList.length,
    goal,
    chartReferenceBalance,
    chartReferenceLabel,
    curvePoints
  };

  return {
    desk,
    deskMeta,
    accountLogin: String(accountLogin),
    asOfDateKey: effectiveAsOf,
    daily,
    weekly,
    cumulative
  };
}

// ============================================================
// PENYUSUN CAPTION STORYTELLING (BAHASA INDONESIA, <= 850 CHAR)
// ============================================================

function fmtUsd(val, withSign = false) {
  const n = Number(val || 0);
  const abs = Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  const sign = n < 0 ? '-' : (withSign ? '+' : '');
  return `${sign}$${abs}`;
}

function fmtPct(val, digits = 2) {
  const n = Number(val || 0);
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

export function formatDailyDeskCaption(snapshot) {
  const { deskMeta, accountLogin, daily } = snapshot;
  const topLine = daily.topSymbol
    ? `\n🏅 Kontributor utama: <b>${daily.topSymbol.symbol} (${fmtUsd(daily.topSymbol.netUsd, true)})</b>`
    : '';

  const headlineEmoji = daily.netUsd >= 0 ? '📈' : '🛡️';
  const closingLine = daily.netUsd >= 0
    ? `Dieksekusi otomatis 100% oleh TheFounderAI di akun Live <b>#${accountLogin}</b> langsung dari sinyal grup <b>${deskMeta.shortName}</b> — tanpa intervensi manual, tanpa lipat lot (<i>Non-Martingale</i>). 🤖🔥`
    : `Risiko harian terkunci disiplin oleh sistem proteksi otomatis di akun Live <b>#${accountLogin}</b> tanpa averaging/Martingale — modal tetap terjaga untuk sesi berikutnya. 🛡️`;

  return [
    `${headlineEmoji} <b>LAPORAN HARIAN LIVE • ${deskMeta.title}</b>`,
    `🗓 ${daily.weekdayId ? `${daily.weekdayId}, ` : ''}${daily.dateLabelId}`,
    '',
    `🏁 Awal sesi desk: <b>${fmtUsd(daily.startBalance)}</b>`,
    `💳 Akhir sesi desk: <b>${fmtUsd(daily.endBalance)}</b>`,
    `💰 Hasil bersih hari ini: <b>${fmtUsd(daily.netUsd, true)} (${fmtPct(daily.pct)})</b>`,
    `🎯 Posisi selesai: <b>${daily.dealsCount} transaksi</b> (${daily.wins} Profit · ${daily.losses} Rugi)${topLine}`,
    '',
    closingLine
  ].join('\n');
}

export function formatWeeklyDeskCaption(snapshot) {
  const { deskMeta, accountLogin, weekly } = snapshot;
  const topBreakdown = weekly.topSymbols.length > 0
    ? '\n' + weekly.topSymbols.slice(0, 3).map(([sym, val]) => `   • <b>${sym}</b>: ${fmtUsd(val, true)}`).join('\n')
    : '';

  return [
    `📊 <b>HASIL MINGGUAN • ${deskMeta.badgeLabel}</b>`,
    `🗓 ${weekly.periodLabelId}`,
    '',
    `🏁 Awal minggu: <b>${fmtUsd(weekly.startBalance)}</b>`,
    `💳 Akhir minggu: <b>${fmtUsd(weekly.endBalance)}</b>`,
    `💰 Profit bersih desk: <b>${fmtUsd(weekly.netUsd, true)}</b>`,
    `🔥 <b>${fmtPct(weekly.pct)}</b> dalam 1 pekan (${weekly.greenDaysCount}/${Math.max(weekly.activeDaysCount, 1)} sesi aktif hijau)${topBreakdown}`,
    '',
    `Berjalan 100% otomatis di akun Live <b>#${accountLogin}</b> mengikuti sinyal yang rilis di grup ini. Tanpa trading manual, tanpa Martingale. 🤖`
  ].join('\n');
}

export function formatCumulativeDeskCaption(snapshot) {
  const { deskMeta, accountLogin, cumulative } = snapshot;
  const remainingUsd = Math.max(0, round2(cumulative.goal.targetBalanceUsd - cumulative.currentBalance));
  const progressPct = cumulative.goal.targetProfitUsd > 0
    ? Math.min(100, Math.max(0, round2((cumulative.totalNetUsd / cumulative.goal.targetProfitUsd) * 100)))
    : 0;

  return [
    `🚀 <b>PERJALANAN SEJAK HARI PERTAMA • ${deskMeta.title}</b>`,
    '',
    `📅 Mulai tercatat: <b>${cumulative.firstDayLabelId}</b>`,
    `💼 Benchmark modal desk: <b>${fmtUsd(cumulative.baseCapitalUsd)}</b>`,
    `🏦 Posisi desk saat ini: <b>${fmtUsd(cumulative.currentBalance)}</b>`,
    `💵 Akumulasi profit bersih: <b>${fmtUsd(cumulative.totalNetUsd, true)} (${fmtPct(cumulative.totalPct)})</b>`,
    `🎯 Progres Challenge <b>+${cumulative.goal.targetPct}% (${fmtUsd(cumulative.goal.targetBalanceUsd)})</b>: <b>${progressPct.toFixed(1)}%</b>${remainingUsd > 0 ? ` <i>(kurang ${fmtUsd(remainingUsd)} lagi)</i>` : ' ✅'}`,
    '',
    `Akun Live <b>#${accountLogin}</b> • Pertumbuhan murni divisi <b>${deskMeta.shortName}</b>, bertumbuh konsisten dengan disiplin risiko terukur. 🔥`
  ].join('\n');
}

// ============================================================
// PENGIRIMAN KARTU VISUAL OTOMATIS & ANTI-DUPLIKAT SLOT
// ============================================================

async function isReportSlotAlreadySent(slotId) {
  if (sentSlotMemory.has(slotId)) return true;
  const db = getDb();
  if (!db) return false;
  try {
    const snap = await db.collection(STATE_COLLECTION).doc(slotId).get();
    if (snap.exists) {
      sentSlotMemory.add(slotId);
      return true;
    }
  } catch (err) {
    logger.warn(`[DeskReport] Gagal cek state slot ${slotId}: ${err.message}`);
  }
  return false;
}

async function markReportSlotSent(slotId, meta = {}) {
  sentSlotMemory.add(slotId);
  const db = getDb();
  if (!db) return;
  try {
    await db.collection(STATE_COLLECTION).doc(slotId).set({
      sentAt: new Date().toISOString(),
      ...meta
    });
  } catch (err) {
    logger.warn(`[DeskReport] Gagal simpan state slot ${slotId}: ${err.message}`);
  }
}

async function deliverPhotoToGroupList(chatIds, imageBuffer, caption, filename, customPhotoSender = null) {
  const tokenOverride = process.env.GOLD_REPORT_BOT_TOKEN || undefined;
  let delivered = 0;

  for (const chatId of chatIds) {
    try {
      const res = customPhotoSender
        ? await customPhotoSender(chatId, imageBuffer, caption, { filename, tokenOverride })
        : await telegramService.sendTelegramPhoto(chatId, imageBuffer, caption, {
          filename,
          contentType: 'image/jpeg',
          tokenOverride
        });
      if (res?.success) delivered++;
      else logger.error(`[DeskReport] Gagal kirim kartu ${filename} ke ${chatId}: ${res?.detail || 'Unknown'}`);
    } catch (err) {
      logger.error(`[DeskReport] Error kirim kartu ${filename} ke ${chatId}: ${err.message}`);
    }
  }

  return delivered;
}

/**
 * Menjalankan evaluasi & pengiriman Kartu Performa Visual ke 2 grup Investor:
 *   • kind = 'DAILY'  : Kirim Kartu A (Dark Neon) bila hari itu ada >= 1 closed deal di desk tsb.
 *                       (Jika 0 closed deal, otomatis SKIP agar grup tetap bersih).
 *   • kind = 'WEEKLY' : Kirim Kartu B (Weekly Editorial White) + Kartu C (Since Day One +25% Curve)
 *                       bila pekan itu ada >= 1 closed deal di desk tsb.
 */
export async function sendSegmentedDeskReports(kind = 'DAILY', t = null, options = {}) {
  const cfg = getDeskReportConfig();
  if (!cfg.enabled && !options.force) {
    return { sent: false, reason: 'DISABLED' };
  }

  const live = options.mockLive || await getLiveBrokerData(true);
  const accountLogin = String(live?.account?.login || cfg.targetLogin);
  const rawDeals = Array.isArray(live?.deals) ? live.deals : [];

  // Sinkronkan ke ledger permanen terlebih dulu
  const synced = options.skipLedgerPersistence
    ? { deals: rawDeals.map(normalizeLedgerDeal).filter(Boolean) }
    : await syncAccountDealsToLedger(accountLogin, rawDeals);

  // Tentukan tanggal acuan sesi perdagangan (`YYYY-MM-DD`).
  //   • Bila DAILY dijalankan pada pagi hari (`t.hour < 12`, mis. 06:15 WIB Selasa–Jumat),
  //     otomatis merangkum 100% hasil penuh sesi perdagangan kemarin (sampai Wall Street tutup subuh)!
  //   • Bila WEEKLY dijalankan di hari Sabtu pagi (`08:00 WIB`), `getTradingWeekDateKeys`
  //     otomatis mengambil Senin–Jumat minggu kerja yang baru tutup!
  const todayWibKey = t && t.year && t.month && t.day
    ? `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`
    : formatDateKeyUtc(new Date(Date.now() + 7 * 3600 * 1000));

  const isMorningDaily = kind === 'DAILY' && t && Number.isFinite(Number(t.hour)) && Number(t.hour) < 12;
  const asOfDateKey = options.asOfDateKey || (isMorningDaily ? addDays(todayWibKey, -1) : todayWibKey);

  const deskTargets = [
    { desk: DESK_KEYS.GOLD_NASDAQ, chatIds: options.goldNasdaqChatIds || cfg.goldNasdaqChatIds },
    { desk: DESK_KEYS.FOREX, chatIds: options.forexChatIds || cfg.forexChatIds }
  ];

  const results = {};

  for (const { desk, chatIds } of deskTargets) {
    if (!chatIds || chatIds.length === 0) {
      results[desk] = { sent: false, reason: 'NO_CHAT_ID' };
      continue;
    }

    const slotId = `desk_${kind}_${desk}_${asOfDateKey}`;
    if (!options.force && (await isReportSlotAlreadySent(slotId))) {
      results[desk] = { sent: false, reason: 'ALREADY_SENT', slotId };
      continue;
    }

    const snapshot = computeDeskPerformanceSnapshot({
      deals: synced.deals,
      desk,
      asOfDateKey,
      baseCapitalUsd: options.baseCapitalUsd || cfg.baseCapitalUsd,
      challengeTargetPct: options.challengeTargetPct || cfg.challengeTargetPct,
      accountLogin
    });

    if (kind === 'DAILY') {
      if (!snapshot.daily.hasClosedDeals) {
        // Sesuai pilihan #3: biarkan grup bersih jika hari ini 0 transaksi selesai di desk ini
        results[desk] = { sent: false, skippedZeroTrades: true, reason: 'NO_CLOSED_TRADES_TODAY' };
        continue;
      }

      const cardBuffer = await (options.customCardRenderer || renderDeskPerformanceCard)('DAILY', snapshot);
      const caption = formatDailyDeskCaption(snapshot);
      const delivered = await deliverPhotoToGroupList(
        chatIds,
        cardBuffer,
        caption,
        `daily_${desk.toLowerCase()}_${asOfDateKey}.jpg`,
        options.customPhotoSender
      );

      if (delivered > 0 && !options.force) {
        await markReportSlotSent(slotId, { desk, kind, asOfDateKey, netUsd: snapshot.daily.netUsd });
      }
      results[desk] = {
        sent: delivered > 0,
        delivered,
        kind: 'DAILY',
        netUsd: snapshot.daily.netUsd,
        pct: snapshot.daily.pct
      };
    } else if (kind === 'WEEKLY') {
      if (!snapshot.weekly.hasClosedDeals) {
        results[desk] = { sent: false, skippedZeroTrades: true, reason: 'NO_CLOSED_TRADES_THIS_WEEK' };
        continue;
      }

      const renderer = options.customCardRenderer || renderDeskPerformanceCard;
      const weeklyBuffer = await renderer('WEEKLY', snapshot);
      const weeklyCaption = formatWeeklyDeskCaption(snapshot);
      const deliveredWeekly = await deliverPhotoToGroupList(
        chatIds,
        weeklyBuffer,
        weeklyCaption,
        `weekly_${desk.toLowerCase()}_${asOfDateKey}.jpg`,
        options.customPhotoSender
      );

      // Kirim pasangan Kartu ke-2: "Since Day One Challenge Curve (+25%)"
      const cumBuffer = await renderer('CUMULATIVE', snapshot);
      const cumCaption = formatCumulativeDeskCaption(snapshot);
      const deliveredCumulative = await deliverPhotoToGroupList(
        chatIds,
        cumBuffer,
        cumCaption,
        `since_day_one_${desk.toLowerCase()}_${asOfDateKey}.jpg`,
        options.customPhotoSender
      );

      if (deliveredWeekly > 0 && !options.force) {
        await markReportSlotSent(slotId, {
          desk,
          kind,
          asOfDateKey,
          weekNetUsd: snapshot.weekly.netUsd,
          totalNetUsd: snapshot.cumulative.totalNetUsd
        });
      }

      results[desk] = {
        sent: deliveredWeekly > 0,
        deliveredWeekly,
        deliveredCumulative,
        kind: 'WEEKLY_AND_CUMULATIVE',
        weekNetUsd: snapshot.weekly.netUsd,
        totalNetUsd: snapshot.cumulative.totalNetUsd
      };
    }
  }

  return {
    sent: Object.values(results).some((r) => r?.sent),
    kind,
    asOfDateKey,
    results
  };
}

export default {
  DESK_KEYS,
  DESK_META,
  getDeskReportConfig,
  classifyDealDesk,
  extractDealDateKey,
  normalizeLedgerDeal,
  syncAccountDealsToLedger,
  resetDeskLedgerMemoryCache,
  getTradingWeekDateKeys,
  resolveActiveChallengeGoal,
  computeDeskPerformanceSnapshot,
  formatDailyDeskCaption,
  formatWeeklyDeskCaption,
  formatCumulativeDeskCaption,
  sendSegmentedDeskReports
};
