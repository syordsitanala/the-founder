/**
 * ============================================================
 * signalRecapService.js — Recap Portofolio Terpadu (XAUUSD & 9 Pair Forex)
 * ============================================================
 * Dua kiriman terjadwal ke grup admin The Founder:
 *   • HARIAN   — Senin–Jumat 23:00 WIB: rilis hari ini (lengkap dengan badge
 *                & presisi 2/3/5 desimal), setup berjalan, & tally gerbang.
 *   • MINGGUAN — Sabtu 08:00 WIB: Total R portofolio gabungan, pemisahan
 *                sub-rekor murni XAUUSD vs 9 Pair Forex (agar rekor historis
 *                emas tetap murni), serta Leaderboard R per Pair.
 * ============================================================
 */

import admin from 'firebase-admin';
import * as telegramService from './telegramService.js';
import journal from './signalJournalService.js';
import mt5OrderMonitorService from './mt5OrderMonitorService.js';
import deskPerformanceReportService from './deskPerformanceReportService.js';
import secondaryAccountService from './secondaryAccountService.js';
import { nowInJakarta } from './goldReportScheduler.js';
import { getSymbolSpec, formatPrice } from '../config/symbolSpecs.js';
import logger from '../utils/logger.js';

const STATE_COLLECTION = 'founder_gold_recap_scheduler';
const TICK_MS = 60 * 1000;
const TRIGGER_WINDOW_MINUTES = 4;

const BULAN = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];

/** Alasan gerbang dalam bahasa manusia, untuk tally recap. */
const LABEL_ALASAN = {
  BELUM_KONFIRM: 'belum konfirm M15 Sniper',
  CLIMAX_OVEREXTENDED: 'ditahan climax guard (harga melompat ekstrem)',
  VWAP_OVEREXTENDED: 'ditahan anti-pucuk VWAP (±2 SD institusional)',
  CHOPPY_MARKET: 'pasar sideways rapat (Choppiness Index > 61.8)',
  LOW_ADX_RANGING: 'ditahan Regime ADX (kekuatan tren belum terbentuk)',
  FRIDAY_NIGHT_SHIELD: 'ditahan Friday Night Shield (cegah posisi baru Jumat ≥20:00 WIB jelang tutup pekan)',
  LATE_BREAKOUT_CHASE: 'ditahan Anti-Chasing (harga lari jauh dari EMA50, tunggu pullback)',
  HTF_COUNTER_TREND: 'ditahan karena melawan tren utama H1/H4',
  BOJ_SHOCKWAVE_COOLDOWN: 'ditahan BoJ/MoF Shockwave Filter (whipsaw ekstrem JPY)',
  ADR_EXHAUSTED: 'kuota gerak harian (ADR) hampir habis (rawan balik arah)',
  CURRENCY_TUG_OF_WAR: 'ditahan Currency Matrix (mata uang pasangan tarik-tambang)',
  JPY_BREADTH_WEAK: 'pelemahan/penguatan JPY belum merata lintas-pair',
  MIRROR_PAIR_DIVERGENCE: 'anomali korelasi cermin EURUSD vs USDCHF',
  BLOCKED_BY_OPPOSING_ZONE: 'ruang gerak sempit (terhalang Order Block / SNR lawan)',
  KALAH_RANKING_KLASTER: 'ditahan Cluster Sniper (kalah skor dari pair seklaster)',
  CLUSTER_MAX_OPEN: 'ditahan batas eksposur klaster (posisi OPEN penuh)',
  SETUP_MASIH_BERJALAN: 'setup simbol masih berjalan',
  SETUP_BARU: 'setup baru dirilis',
  SETUP_SEBELUMNYA_SELESAI: 'setup lama selesai, rilis baru',
  DATA_BUKAN_LIVE: 'data bukan feed live',
  FREEZE_BERITA: 'dibekukan rilis berita Red Folder',
  DATA_TIDAK_LENGKAP: 'data candle tidak lengkap',
  TIMEFRAME_HILANG: 'timeframe tidak terbaca',
  RENCANA_TIDAK_TERSUSUN: 'stop loss tidak bisa ditempatkan',
  KALENDER_TIDAK_DIKETAHUI: 'kalender tidak terbaca'
};

/** Alasan yang menandakan kerusakan infrastruktur, bukan pasar sepi. */
const ALASAN_BERMASALAH = ['DATA_BUKAN_LIVE', 'DATA_TIDAK_LENGKAP', 'TIMEFRAME_HILANG', 'RENCANA_TIDAK_TERSUSUN'];

let timer = null;
let isRunning = false;
let isSending = false;
let lastResult = null;

// ============================================================
// 1. KONFIGURASI & WAKTU
// ============================================================

export function getRecapConfig() {
  const raw = String(process.env.FOUNDER_ADMIN_CHAT_ID || '').trim();
  if (raw.includes(',')) {
    logger.warn('[Recap] FOUNDER_ADMIN_CHAT_ID memuat koma. Pakai ";" sebagai pemisah.');
  }

  const dailyHour = Number(process.env.FOUNDER_RECAP_DAILY_HOUR ?? 6);
  const defaultDailyMin = dailyHour < 12 ? 15 : 0;
  const dailyMinute = Number(process.env.FOUNDER_RECAP_DAILY_MINUTE ?? defaultDailyMin);
  const weeklyHour = Number(process.env.FOUNDER_RECAP_WEEKLY_HOUR ?? 8);
  const weeklyMinute = Number(process.env.FOUNDER_RECAP_WEEKLY_MINUTE ?? 0);

  return {
    chatIds: raw.split(';').map((s) => s.trim()).filter(Boolean),
    enabled: String(process.env.FOUNDER_RECAP_ENABLED || 'true').toLowerCase() !== 'false',
    dailyHour,
    dailyMinute,
    weeklyHour,
    weeklyMinute
  };
}

export function wibDayStartIso(y, m, d) {
  return new Date(Date.UTC(y, m - 1, d) - 7 * 3600 * 1000).toISOString();
}

export function wibDateKeys(y, m, d, count) {
  const keys = [];
  for (let i = count - 1; i >= 0; i--) {
    const t = new Date(Date.UTC(y, m - 1, d - i));
    keys.push(t.toISOString().slice(0, 10));
  }
  return keys;
}

export function decideRecapTick(t, config) {
  const tanggal = `${t.year}-${t.month}-${t.day}`;

  if (!config.enabled) return { kind: null, reason: 'DISABLED', slot: '' };
  if (!config.chatIds?.length) return { kind: null, reason: 'NO_CHAT_ID', slot: '' };

  const weeklyMin = Number(config.weeklyMinute || 0);
  if (t.weekday === 'Sat' && t.hour === config.weeklyHour) {
    if (t.minute < weeklyMin || t.minute > weeklyMin + TRIGGER_WINDOW_MINUTES) {
      return { kind: null, reason: 'NOT_TOP_OF_HOUR', slot: '' };
    }
    return { kind: 'WEEKLY', reason: 'DUE', slot: `W-${tanggal}` };
  }

  // Mode Pagi (< 12:00 WIB, mis. 06:15 WIB): jalan Selasa–Jumat merangkum penuh sesi kemarin (Senin–Kamis);
  // sesi Jumat dirangkum langsung pada Rekap Mingguan Sabtu pagi 08:00 WIB.
  // Mode Malam (>= 12:00 WIB, mis. legacy 23:00 WIB): jalan Senin–Jumat malam.
  const isMorningDaily = Number(config.dailyHour) < 12;
  const dailyDays = isMorningDaily
    ? ['Tue', 'Wed', 'Thu', 'Fri']
    : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
  const dailyMin = Number(config.dailyMinute ?? 0);

  if (dailyDays.includes(t.weekday) && t.hour === config.dailyHour) {
    if (t.minute < dailyMin || t.minute > dailyMin + TRIGGER_WINDOW_MINUTES) {
      return { kind: null, reason: 'NOT_TOP_OF_HOUR', slot: '' };
    }
    return { kind: 'DAILY', reason: 'DUE', slot: `D-${tanggal}` };
  }

  if (t.minute > TRIGGER_WINDOW_MINUTES) return { kind: null, reason: 'NOT_TOP_OF_HOUR', slot: '' };
  return { kind: null, reason: 'NOT_DUE', slot: '' };
}

// ============================================================
// 2. PENYUSUN TEKS (MURNI)
// ============================================================

function fmtR(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  return `${v >= 0 ? '+' : ''}${v.toFixed(1)}R`;
}

function fmtTanggal(y, m, d) {
  return `${Number(d)} ${BULAN[Number(m) - 1]} ${y}`;
}

export function proportionBar(pct, lebar = 12) {
  const isi = Math.max(0, Math.min(lebar, Math.round((Number(pct) / 100) * lebar)));
  return '█'.repeat(isi) + '░'.repeat(lebar - isi);
}

export function formatGateBlock(gate) {
  const evaluasi = gate?.evaluasi || 0;
  if (!evaluasi) return '🚦 <b>Gerbang</b>\n<i>Belum ada evaluasi tercatat.</i>';

  const rilis = gate.rilis || 0;
  const tertahan = Math.max(0, evaluasi - rilis);

  const baris = Object.entries(gate.alasan || {})
    .filter(([k]) => !['SETUP_BARU', 'SETUP_SEBELUMNYA_SELESAI'].includes(k))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 7)
    .map(([k, v]) => {
      const tanda = ALASAN_BERMASALAH.includes(k) ? ' ⚠️' : '';
      return `   <code>${String(v).padStart(4)}</code> ${LABEL_ALASAN[k] || k.toLowerCase().replace(/_/g, ' ')}${tanda}`;
    })
    .join('\n');

  return `🚦 <b>Gerbang</b>\n<code>${evaluasi}</code> evaluasi · <code>${rilis}</code> rilis · <code>${tertahan}</code> tertahan\n${baris}`;
}

export function formatHealthWarning(gate) {
  const masalah = ALASAN_BERMASALAH
    .map((k) => [k, Number(gate?.alasan?.[k]) || 0])
    .filter(([, v]) => v > 0);

  if (!masalah.length) return '';

  const rincian = masalah.map(([k, v]) => `${LABEL_ALASAN[k] || k} ${v}×`).join(', ');
  return `\n⚠️ <b>Perlu diperiksa:</b> ${rincian}. Bila angkanya naik, curigai jembatan MT5 sebelum menyalahkan strategi.`;
}

function fmtWaktuWib(isoStr, withDate = false) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(0, 16).replace('T', ' ');
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    ...(withDate ? { day: '2-digit', month: '2-digit' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(d).replace('.', ':') + ' WIB';
}

/**
 * Menyusun blok pemisahan sub-rekor XAUUSD vs 9 Pair Forex + Leaderboard R per Pair.
 *
 * @param {Array<Object>} signals - Daftar sinyal pada periode terkait
 * @param {string} [title='Leaderboard Per Pair']
 * @returns {string}
 */
export function formatPortfolioBreakdownBlock(signals = [], title = 'Leaderboard Per Pair') {
  const list = Array.isArray(signals) ? signals : [];
  if (!list.length) return '';

  const breakdown = journal.computePortfolioBreakdown(list);
  const lines = [];

  // Sub-rekor murni XAUUSD, NAS100, & Forex agar track record masing-masing segmen terpisah jelas
  const g = breakdown.gold;
  const idxStats = breakdown.indices;
  const f = breakdown.forex;
  lines.push('🧩 <b>Sub-Rekor Segmen Instrumen</b>');
  lines.push(
    `• 🟡 <b>XAUUSD (Gold):</b> <b>${fmtR(g.totalR)}</b> ` +
    `(${g.total} sinyal · ${g.selesai} selesai: ✅${g.menang} 🟡${g.impas} ❌${g.kalah}` +
    `${g.terbuka ? ` · ⏳${g.terbuka} jalan` : ''})`
  );
  if (idxStats && idxStats.total > 0) {
    lines.push(
      `• 🔵 <b>NAS100 (Nasdaq):</b> <b>${fmtR(idxStats.totalR)}</b> ` +
      `(${idxStats.total} sinyal · ${idxStats.selesai} selesai: ✅${idxStats.menang} 🟡${idxStats.impas} ❌${idxStats.kalah}` +
      `${idxStats.terbuka ? ` · ⏳${idxStats.terbuka} jalan` : ''})`
    );
  }
  lines.push(
    `• 💱 <b>9 Pair Forex:</b> <b>${fmtR(f.totalR)}</b> ` +
    `(${f.total} sinyal · ${f.selesai} selesai: ✅${f.menang} 🟡${f.impas} ❌${f.kalah}` +
    `${f.terbuka ? ` · ⏳${f.terbuka} jalan` : ''})`
  );

  if (breakdown.leaderboard.length > 0) {
    lines.push(`\n🏅 <b>${title}</b>`);
    const medals = ['🥇', '🥈', '🥉'];
    breakdown.leaderboard.forEach((row, idx) => {
      const rankIcon = medals[idx] || '▫️';
      const accTag = row.selesai > 0 && row.successRate != null
        ? ` · Hit TP1+ ${row.successRate.toFixed(0)}%`
        : '';
      lines.push(
        `${rankIcon} <b>${row.symbol}</b>: <b>${fmtR(row.totalR)}</b> ` +
        `<i>(${row.selesai}/${row.total} selesai: W:${row.menang} BE:${row.impas} L:${row.kalah}${accTag})</i>`
      );
    });
  }

  return lines.join('\n');
}

export function formatDailyRecap({ t, signals = [], openSignals = [], gate = {} }) {
  const tanggal = fmtTanggal(t.year, t.month, t.day);

  const bagianSinyal = signals.length
    ? signals.map((s) => {
      const spec = getSymbolSpec(s.symbol || 'XAUUSD');
      const jamWib = fmtWaktuWib(s.releasedAt, false);
      const m15Meta = s.skor?.M15;
      const metaTag = m15Meta?.total != null
        ? ` · M15 ${m15Meta.total >= 0 ? '+' : ''}${m15Meta.total}${m15Meta.htfBias ? ` (HTF:${m15Meta.htfBias})` : ''}`
        : '';
      const entryText = formatPrice(s.entry, spec.symbol);
      const slText = s.stopLoss ? ` | SL <code>${formatPrice(s.stopLoss, spec.symbol)}</code>` : '';
      const statusTag = s.status && s.status !== 'OPEN' ? ` → <b>${s.status} (${fmtR(s.finalR)})</b>` : '';
      return `• ${spec.badgeEmoji} <b>${spec.symbol}</b> • <b>${s.direction}</b> @ <code>${entryText}</code>${slText} <i>(${jamWib}${metaTag})</i>${statusTag}`;
    }).join('\n')
    : '<i>Tidak ada sinyal hari ini — tidak ada konfirmasi yang memenuhi syarat.</i>';

  const bagianBerjalan = openSignals.length
    ? openSignals.map((s) => {
      const spec = getSymbolSpec(s.symbol || 'XAUUSD');
      const sejak = fmtWaktuWib(s.releasedAt, true);
      return `• ${spec.badgeEmoji} <b>${spec.symbol}</b> • <b>${s.direction}</b> sejak <code>${sejak}</code>\n   puncak ${fmtR(s.mfeR)} · terdalam ${fmtR(-Math.abs(s.maeR || 0))} · TP tersentuh: ${s.maxTpHit || 0}`;
    }).join('\n')
    : '<i>Tidak ada setup yang sedang berjalan.</i>';

  const hariBreakdown = signals.length > 1
    ? `\n${formatPortfolioBreakdownBlock(signals, 'Rincian Pair Hari Ini')}\n`
    : '';

  return `
🌙 <b>RECAP HARIAN • PORTOFOLIO SINYAL (GOLD &amp; FOREX)</b>
<i>${tanggal}</i>
━━━━━━━━━━━━━━━━━━━━
📤 <b>Dirilis hari ini (${signals.length})</b>
${bagianSinyal}
${hariBreakdown}
⏳ <b>Setup berjalan (${openSignals.length})</b>
${bagianBerjalan}

${formatGateBlock(gate)}${formatHealthWarning(gate)}
━━━━━━━━━━━━━━━━━━━━
<i>Recap internal grup admin. Angka turun dari jurnal sinyal, bukan dari perkiraan.</i>
`.trim();
}

export function formatAccuracyBlock(stats, kumulatif) {
  const kSelesai = Number(kumulatif?.selesai) || 0;
  if (!kSelesai) {
    return '<i>Belum ada sinyal yang selesai tercatat di jurnal.</i>';
  }

  if (!kumulatif.rateSiap) {
    return (
      `Hitungan mutlak: <b>${kumulatif.menang}</b> target penuh · <b>${kumulatif.impas}</b> impas · <b>${kumulatif.kalah}</b> kena stop ` +
      `(TP1+ tersentuh: <b>${kumulatif.sentuhTp1}/${kSelesai}</b>).\n` +
      `<i>Persentase akurasi belum ditampilkan karena sampel selesai (${kSelesai}) masih di bawah minimal ${journal.MIN_SAMPLE_FOR_RATE} sinyal.</i>`
    );
  }

  const kWinPct = Number(kumulatif.winRate ?? 0);
  const kSuccessCount = Number(kumulatif.sentuhTp1 ?? (Number(kumulatif.menang || 0) + Number(kumulatif.impas || 0)));
  const kSuccessPct = Number(kumulatif.successRate ?? ((kSuccessCount / kSelesai) * 100));

  const baris = [
    `🏆 <b>Win Rate Target Penuh (TP3): ${kWinPct.toFixed(1)}%</b> (${kumulatif.menang}/${kSelesai})`,
    `<code>${proportionBar(kWinPct)}</code>`,
    `📈 <b>Success Rate (Hit Profit / TP1+): ${kSuccessPct.toFixed(1)}%</b> (${kSuccessCount}/${kSelesai} sinyal bebas rugi)`
  ];

  const sSelesai = Number(stats?.selesai) || 0;
  if (sSelesai > 0) {
    const sSuccessCount = Number(stats.sentuhTp1 ?? (Number(stats.menang || 0) + Number(stats.impas || 0)));
    baris.push(`• Denyut minggu ini: <b>${sSuccessCount}/${sSelesai}</b> sinyal sentuh TP1+ (TP3: ${stats.menang}, BEP: ${stats.impas}, SL: ${stats.kalah})`);
  }

  return baris.join('\n');
}

export const MIN_KALAH_UNTUK_DIAGNOSIS = 3;

export function formatDiagnosisBlock(stats) {
  if (!stats.kalah) return '';

  const mfe = stats.mfeMedianKalah;
  if (mfe === null) return '';

  if (stats.kalah < MIN_KALAH_UNTUK_DIAGNOSIS) {
    return `
🔍 <b>Diagnosis kekalahan</b>
Dari ${stats.kalah} sinyal yang kena stop, median untung maksimal <b>${fmtR(mfe)}</b>.
<i>Belum cukup untuk menyimpulkan pola — butuh sedikitnya ${MIN_KALAH_UNTUK_DIAGNOSIS} kekalahan.</i>
`.trim();
  }

  const simpulan = mfe >= 1
    ? 'Arah umumnya benar — kekalahan datang setelah posisi sempat untung. Yang perlu diperbaiki manajemen posisi, bukan tebakan arah.'
    : (mfe >= 0.5
      ? 'Posisi sempat bergerak benar tapi tidak jauh. Perhatikan titik masuk: kemungkinan terlalu telat.'
      : 'Harga langsung melawan sejak masuk. Ini persoalan arah, bukan manajemen posisi.');

  return `
🔍 <b>Diagnosis kekalahan</b>
Dari ${stats.kalah} sinyal yang kena stop (kumulatif), median untung maksimal <b>${fmtR(mfe)}</b>.
<i>${simpulan}</i>
`.trim();
}

/**
 * Recap mingguan portofolio (mendukung rincian XAUUSD vs Forex + Leaderboard Pair).
 */
export function formatWeeklyRecap({ periode, stats, kumulatif, gate = {}, weeklySignals = null, allSignals = null }) {
  const hasilUtama = stats.selesai
    ? `<b>${fmtR(stats.totalR)}</b>`
    : '<i>belum ada yang selesai</i>';

  const perSesi = Object.entries(stats.perSesi || {})
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k} ${v}`)
    .join(' · ') || '—';

  const diagnosis = formatDiagnosisBlock(kumulatif);
  const breakdownBlock = Array.isArray(allSignals) && allSignals.length
    ? `\n${formatPortfolioBreakdownBlock(allSignals, 'Leaderboard Kumulatif Per Pair')}\n`
    : (Array.isArray(weeklySignals) && weeklySignals.length
      ? `\n${formatPortfolioBreakdownBlock(weeklySignals, 'Leaderboard Minggu Ini Per Pair')}\n`
      : '');

  return `
📅 <b>RECAP MINGGUAN • PORTOFOLIO SINYAL (GOLD &amp; FOREX)</b>
<i>${periode}</i>
━━━━━━━━━━━━━━━━━━━━
💰 <b>Hasil bersih minggu ini: ${hasilUtama}</b>
<i>Angka inilah yang menentukan untung-rugi. Win rate tanpa R tidak berarti apa-apa.</i>

📊 <b>Minggu ini</b>
Dirilis <b>${stats.total}</b> sinyal — ${stats.selesai} selesai, ${stats.terbuka} masih jalan
✅ Target penuh <b>${stats.menang}</b> · 🟡 Impas <b>${stats.impas}</b> · ❌ Kena stop <b>${stats.kalah}</b>
TP1 tersentuh pada <b>${stats.sentuhTp1}</b> dari ${stats.selesai} sinyal selesai
Arah: BUY ${stats.perArah?.BUY || 0} · SELL ${stats.perArah?.SELL || 0}
Sesi: ${perSesi}

🎯 <b>Akurasi</b>
${formatAccuracyBlock(stats, kumulatif)}

📈 <b>Kumulatif sejak jurnal dimulai</b>
<b>${kumulatif.total}</b> sinyal · ${kumulatif.selesai} selesai · hasil bersih <b>${fmtR(kumulatif.totalR)}</b>
<i>Angka kumulatif yang bisa dipercaya; yang mingguan hanya denyut.</i>
${breakdownBlock}${diagnosis ? `\n${diagnosis}\n` : ''}
${formatGateBlock(gate)}${formatHealthWarning(gate)}
━━━━━━━━━━━━━━━━━━━━
<i>Recap internal grup admin. Seluruh angka turun dari jurnal sinyal — tidak ada yang diperkirakan.</i>
`.trim();
}

// ============================================================
// 3. PENYUSUNAN & PENGIRIMAN (I/O)
// ============================================================

function getDb() {
  try {
    return admin.apps.length ? admin.firestore() : null;
  } catch {
    return null;
  }
}

async function sudahTerkirim(slot) {
  const db = getDb();
  if (!db) return false;
  try {
    const doc = await db.collection(STATE_COLLECTION).doc(slot).get();
    return doc.exists;
  } catch {
    return false;
  }
}

async function tandaiTerkirim(slot) {
  const db = getDb();
  if (!db) return;
  try {
    await db.collection(STATE_COLLECTION).doc(slot).set({ at: new Date().toISOString() });
  } catch (err) {
    logger.warn(`[Recap] Penandaan slot ${slot} gagal: ${err.message}`);
  }
}

export async function composeDaily(t) {
  const y = Number(t.year);
  const m = Number(t.month);
  const d = Number(t.day);
  const isMorning = Number.isFinite(Number(t.hour)) && Number(t.hour) < 12;

  if (isMorning) {
    // Rekap Pagi (06:15 WIB): rangkum siklus 24 jam penuh sesi kemarin (Kemarin 05:30 WIB s/d Hari Ini 05:30 WIB)
    const fromIso = new Date(Date.parse(wibDayStartIso(y, m, d - 1)) + 5.5 * 3600 * 1000).toISOString();
    const toIso = new Date(Date.parse(wibDayStartIso(y, m, d)) + 5.5 * 3600 * 1000).toISOString();
    const prevUtc = new Date(Date.UTC(y, m - 1, d - 1));
    const prevKey = prevUtc.toISOString().slice(0, 10);
    const todayKey = `${t.year}-${t.month}-${t.day}`;

    const [signals, semua, gate] = await Promise.all([
      journal.listSignalsBetween(fromIso, toIso),
      journal.listAllSignals(),
      journal.readGateTally([prevKey, todayKey])
    ]);

    const openSignals = semua.filter((s) => !s.status || s.status === 'OPEN');
    const prevT = {
      ...t,
      year: String(prevUtc.getUTCFullYear()),
      month: String(prevUtc.getUTCMonth() + 1).padStart(2, '0'),
      day: String(prevUtc.getUTCDate()).padStart(2, '0')
    };
    return formatDailyRecap({ t: prevT, signals, openSignals, gate });
  }

  const [signals, semua, gate] = await Promise.all([
    journal.listSignalsBetween(wibDayStartIso(y, m, d), wibDayStartIso(y, m, d + 1)),
    journal.listAllSignals(),
    journal.readGateTally([`${t.year}-${t.month}-${t.day}`])
  ]);

  const openSignals = semua.filter((s) => !s.status || s.status === 'OPEN');
  return formatDailyRecap({ t, signals, openSignals, gate });
}

export async function composeWeekly(t) {
  const y = Number(t.year);
  const m = Number(t.month);
  const d = Number(t.day);

  const dariIso = wibDayStartIso(y, m, d - 7);
  const sampaiIso = wibDayStartIso(y, m, d);
  const keys = wibDateKeys(y, m, d - 1, 7);

  const [mingguIni, semua, gate] = await Promise.all([
    journal.listSignalsBetween(dariIso, sampaiIso),
    journal.listAllSignals(),
    journal.readGateTally(keys)
  ]);

  const mulai = new Date(Date.UTC(y, m - 1, d - 7));
  const akhir = new Date(Date.UTC(y, m - 1, d - 1));
  const periode =
    `${mulai.getUTCDate()} ${BULAN[mulai.getUTCMonth()]} – ` +
    `${akhir.getUTCDate()} ${BULAN[akhir.getUTCMonth()]} ${akhir.getUTCFullYear()}`;

  return formatWeeklyRecap({
    periode,
    stats: journal.computeRecapStats(mingguIni),
    kumulatif: journal.computeRecapStats(semua),
    gate,
    weeklySignals: mingguIni,
    allSignals: semua
  });
}

async function kirimKeSemua(chatIds, text) {
  const tokenOverride = process.env.GOLD_REPORT_BOT_TOKEN || undefined;
  const opts = tokenOverride ? { tokenOverride } : {};

  let berhasil = 0;
  for (const chatId of chatIds) {
    try {
      const res = await telegramService.sendTelegramMessage(chatId, text, opts);
      if (res?.success) berhasil++;
      else logger.error(`[Recap] Telegram menolak kiriman ke ${chatId}: ${res?.detail || 'alasan tidak diketahui'}`);
    } catch (err) {
      logger.error(`[Recap] Pengiriman ke ${chatId} gagal: ${err.message}`);
    }
  }
  return berhasil;
}

export async function runRecapTick(options = {}) {
  const { force = null, ignoreMinuteWindow = false } = options;
  const config = getRecapConfig();
  const t = nowInJakarta();

  if (!config.chatIds.length) return { skipped: 'NO_CHAT_ID' };

  let decision = force
    ? { kind: force, reason: 'FORCED', slot: `${force[0]}-${t.year}-${t.month}-${t.day}` }
    : decideRecapTick(t, config);

  if (!force && ignoreMinuteWindow && decision.reason === 'NOT_TOP_OF_HOUR') {
    const tanggal = `${t.year}-${t.month}-${t.day}`;
    const isMorningDaily = Number(config.dailyHour) < 12;
    const dailyDays = isMorningDaily
      ? ['Tue', 'Wed', 'Thu', 'Fri']
      : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
    const dailyMin = Number(config.dailyMinute ?? 0);
    const weeklyMin = Number(config.weeklyMinute ?? 0);

    if (t.weekday === 'Sat' && t.hour === config.weeklyHour && t.minute >= weeklyMin) {
      decision = { kind: 'WEEKLY', reason: 'DUE', slot: `W-${tanggal}` };
    } else if (dailyDays.includes(t.weekday) && t.hour === config.dailyHour && t.minute >= dailyMin) {
      decision = { kind: 'DAILY', reason: 'DUE', slot: `D-${tanggal}` };
    }
  }

  if (!decision.kind) return { skipped: decision.reason, hour: t.hour, minute: t.minute };
  if (!force && (await sudahTerkirim(decision.slot))) return { skipped: 'ALREADY_SENT', slot: decision.slot };
  if (isSending) return { skipped: 'STILL_SENDING' };

  isSending = true;
  try {
    const text = decision.kind === 'WEEKLY' ? await composeWeekly(t) : await composeDaily(t);
    const terkirim = await kirimKeSemua(config.chatIds, text);

    // Kirim juga Rekap Harian / Mingguan Auto-Trading by Timmy yang ramah user ke grup TriveInvest-MT5-Live (-5447847188)
    let triveRecap = null;
    try {
      triveRecap = await mt5OrderMonitorService.sendAutoTradingAccountRecap(decision.kind, t);
    } catch (triveErr) {
      logger.warn(`[Recap] Gagal mengirim recap Auto-Trading ke grup TriveInvest-MT5-Live: ${triveErr.message}`);
    }

    // Rekap akun kedua ke grupnya sendiri (dilewati bila akun kedua belum dikonfigurasi)
    let secondaryRecap = null;
    try {
      secondaryRecap = await secondaryAccountService.sendSecondaryRecap(decision.kind, t);
    } catch (acc2Err) {
      logger.warn(`[Recap] Gagal mengirim recap akun kedua: ${acc2Err.message}`);
    }

    // Kirim juga Laporan Kartu Visual Per-Desk (Gold&Nasdaq vs Forex) ke masing-masing grup Investor
    // (Otomatis skip bila desk terkait memiliki 0 closed deals pada hari/minggu tsb)
    let investorDeskReports = null;
    try {
      investorDeskReports = await deskPerformanceReportService.sendSegmentedDeskReports(decision.kind, t);
    } catch (deskErr) {
      logger.warn(`[Recap] Gagal mengirim kartu performa visual ke grup Investor: ${deskErr.message}`);
    }

    if (terkirim > 0 && !force) await tandaiTerkirim(decision.slot);

    lastResult = {
      kind: decision.kind,
      slot: decision.slot,
      delivered: `${terkirim}/${config.chatIds.length}`,
      triveAutoTradingRecap: triveRecap,
      secondaryAccountRecap: secondaryRecap,
      investorDeskReports,
      at: new Date().toISOString()
    };
    logger.info(`[Recap] ${decision.kind} terkirim ke ${terkirim}/${config.chatIds.length} tujuan.`);
    return { success: terkirim > 0, ...lastResult };
  } catch (err) {
    logger.error(`[Recap] Penyusunan ${decision.kind} gagal: ${err.message}`);
    return { success: false, error: err.message, kind: decision.kind };
  } finally {
    isSending = false;
  }
}

export function startRecapScheduler() {
  if (isRunning) return;
  const config = getRecapConfig();

  if (!config.enabled) {
    logger.info('[Recap] Penjadwal recap dimatikan lewat FOUNDER_RECAP_ENABLED.');
    return;
  }
  if (!config.chatIds.length) {
    logger.warn('[Recap] FOUNDER_ADMIN_CHAT_ID kosong — recap harian & mingguan tidak dijadwalkan.');
    return;
  }

  isRunning = true;
  timer = setInterval(() => {
    runRecapTick().catch((err) => logger.error(`[Recap] Tick gagal: ${err.message}`));
  }, TICK_MS);

  logger.info(
    `[Recap] Penjadwal aktif — harian Sen-Jum ${String(config.dailyHour).padStart(2, '0')}:0x WIB, ` +
    `mingguan Sabtu ${String(config.weeklyHour).padStart(2, '0')}:0x WIB → ${config.chatIds.length} grup admin.`
  );
}

export function stopRecapScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
  isRunning = false;
}

export function getRecapStatus() {
  const config = getRecapConfig();
  return {
    isRunning,
    config: {
      tujuan: config.chatIds.length,
      harian: `Sen-Jum ${String(config.dailyHour).padStart(2, '0')}:00 WIB`,
      mingguan: `Sabtu ${String(config.weeklyHour).padStart(2, '0')}:00 WIB`,
      ambangPersentase: journal.MIN_SAMPLE_FOR_RATE
    },
    lastResult
  };
}

export default {
  MIN_KALAH_UNTUK_DIAGNOSIS,
  getRecapConfig,
  decideRecapTick,
  wibDayStartIso,
  wibDateKeys,
  proportionBar,
  formatGateBlock,
  formatHealthWarning,
  formatPortfolioBreakdownBlock,
  formatAccuracyBlock,
  formatDiagnosisBlock,
  formatDailyRecap,
  formatWeeklyRecap,
  composeDaily,
  composeWeekly,
  runRecapTick,
  startRecapScheduler,
  stopRecapScheduler,
  getRecapStatus
};
