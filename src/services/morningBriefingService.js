/**
 * ============================================================
 * morningBriefingService.js — Institutional Morning Voice Briefing
 * ============================================================
 * Menghasilkan podcast briefing suara kuantitatif harian jam 07:00 WIB
 * menggunakan Google Cloud Text-to-Speech (Wavenet Studio OGG_OPUS)
 * dan mengirimkannya sebagai native Voice Note ke Telegram.
 * Attribution: Engineered by Syord Sitanala.
 * ============================================================
 */

import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getVertexAccessToken } from './geminiService.js';
import { getAccountByLogin } from './mt5Service.js';
import { getLiveQuote } from './mt5BridgeService.js';
import riskSentinelService from './riskSentinelService.js';
import * as telegramService from './telegramService.js';
import { getDefaultMt5Login } from '../config/mt5Account.js';
import {
  TRADED_CURRENCIES,
  EVENT_LABEL,
  getCalendarSnapshot,
  clusterHighImpactEvents,
  computeFreezeWindows,
  formatWindowWib,
  currencyFlag,
  wibTime,
  wibWeekday
} from './macroCalendarService.js';
import logger from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VOICES_DIR = path.join(__dirname, '..', '..', 'public', 'tenants', 'founder', 'voices');

if (!fs.existsSync(VOICES_DIR)) {
  fs.mkdirSync(VOICES_DIR, { recursive: true });
}

const UPCOMING_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Rilis high-impact 24 jam ke depan, dikelompokkan per klaster, dengan
 * jendela jeda entri baru (aturan Volatility Shield ±15 menit).
 * Briefing pagi hari FOMC dulu sama sekali tidak menyebut FOMC.
 */
export function summarizeUpcomingReleases(snapshot, nowMs = Date.now()) {
  if (!snapshot?.available) return { available: false, error: snapshot?.error || null, items: [] };
  const currencies = new Set(TRADED_CURRENCIES);
  const clusters = clusterHighImpactEvents(snapshot.events, { currencies })
    .filter((c) => c.endMs >= nowMs && c.startMs <= nowMs + UPCOMING_WINDOW_MS)
    .slice(0, 5);
  const items = clusters.map((c) => {
    const headline = c.events.find((ev) => ev.forecast) || c.events[0];
    const windows = computeFreezeWindows(c.events, { currencies });
    const label = c.primaryType === 'OTHER' ? headline.title : (EVENT_LABEL[c.primaryType] || headline.title);
    let consensus = null;
    if (headline.forecast) {
      consensus = label === headline.title ? `konsensus ${headline.forecast}` : `${headline.title} konsensus ${headline.forecast}`;
    }
    return {
      day: wibWeekday(c.startMs),
      timeWib: wibTime(c.startMs),
      label,
      currencies: [...c.currencies],
      flag: currencyFlag([...c.currencies][0]),
      consensus,
      freeze: windows.length ? formatWindowWib(windows[0]) : null
    };
  });
  return { available: true, error: null, items };
}

function escapeBriefingHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Menyusun teks briefing audio dan teks caption Telegram.
 *
 * @param {Object} [options]
 * @param {number} [options.nowMs]
 * @param {Function} [options.accountLoader] - async () => ({ equity, label, error }) untuk akun milik chat
 * @param {string} [options.accountLabel] - "#39353843"
 * @param {Function} [options.calendarLoader] - pengganti getCalendarSnapshot (test)
 * @param {Function} [options.quoteLoader] - pengganti getLiveQuote (test)
 */
export async function buildBriefingContent(options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const dateStr = now.toLocaleDateString('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });

  // 1. Ambil data akun real — akun milik chat bila pemanggil menentukannya.
  //    Nilai cadangan lama (equity 52400) membuat briefing pagi tetap
  //    menyiarkan angka saat akun atau bridge tidak tersedia.
  let equityNum = null;
  let accountLabel = options.accountLabel || `#${getDefaultMt5Login()}`;
  try {
    if (options.accountLoader) {
      const loaded = await options.accountLoader();
      equityNum = loaded?.equity ?? null;
      if (loaded?.label) accountLabel = loaded.label;
    } else {
      const account = await getAccountByLogin(getDefaultMt5Login());
      equityNum = account?.equity ?? null;
    }
  } catch (err) {
    logger.warn(`[MorningBriefing] Data akun tidak terbaca: ${err.message}`);
  }
  const equityText = (equityNum === null || Number.isNaN(Number(equityNum)))
    ? 'tidak tersedia'
    : `$${Math.round(Number(equityNum)).toLocaleString('en-US')}`;

  // 1b. Rilis high-impact 24 jam ke depan.
  let upcoming = { available: false, error: null, items: [] };
  try {
    const snapshot = options.calendarLoader ? await options.calendarLoader() : await getCalendarSnapshot();
    upcoming = summarizeUpcomingReleases(snapshot, nowMs);
  } catch (err) {
    upcoming = { available: false, error: err.message, items: [] };
  }

  // 2. Ambil harga live emas.
  //    Jangan pernah memulangkan harga bawaan '4,300.00': harga karangan di
  //    briefing pagi dibaca sebagai harga pembukaan hari itu.
  let goldPrice = null;
  try {
    const tick = options.quoteLoader ? await options.quoteLoader() : await getLiveQuote();
    if (tick && tick.bid) {
      goldPrice = Number(tick.bid).toLocaleString('en-US', { minimumFractionDigits: 2 });
    }
  } catch (err) {
    logger.warn(`[MorningBriefing] Harga emas live tidak terbaca: ${err.message}`);
  }
  const goldText = goldPrice ? `$${goldPrice}` : 'tidak tersedia (feed MT5 tidak terjangkau)';

  const timeWib = wibTime(nowMs);

  // Agenda rilis: teks caption & kalimat untuk naskah suara.
  let agendaCaption;
  let agendaSpoken;
  if (!upcoming.available) {
    agendaCaption = '🗓️ <i>Kalender ekonomi tidak terbaca — cek jadwal rilis secara manual.</i>';
    agendaSpoken = 'Kalender ekonomi sedang tidak terbaca, jadi jadwal rilis data perlu dicek manual.';
  } else if (!upcoming.items.length) {
    agendaCaption = '🗓️ <i>Tidak ada rilis high-impact dalam 24 jam ke depan.</i>';
    agendaSpoken = 'Tidak ada rilis data berdampak besar dalam dua puluh empat jam ke depan.';
  } else {
    agendaCaption = [
      '🗓️ <b>Rilis penting 24 jam ke depan</b>',
      ...upcoming.items.map((it) => `• ${escapeBriefingHtml(it.day)} <code>${it.timeWib}</code> ${it.flag} <b>${escapeBriefingHtml(it.label)}</b>` +
        `${it.consensus ? ` <i>(${escapeBriefingHtml(it.consensus)})</i>` : ''}` +
        `${it.freeze ? ` — jeda entri ${it.freeze}` : ''}`)
    ].join('\n');
    const spokenItems = upcoming.items
      .map((it) => `${it.label} ${it.currencies.includes('USD') ? 'Amerika ' : ''}pukul ${it.timeWib.replace(':', '.')} WIB`)
      .join(', lalu ');
    agendaSpoken = `Agenda penting dalam dua puluh empat jam ke depan: ${spokenItems}. Sistem otomatis menjeda entri baru lima belas menit sebelum sampai lima belas menit sesudah rilis.`;
  }

  // Teks Caption Telegram (HTML). Klaim tulis-mati lama ("07:00 WIB" di jam
  // berapa pun diminta, "Zero Drawdown Threat") diganti keadaan sebenarnya.
  const telegramCaption = `
🎙️ <b>THEFOUNDERAI MORNING BRIEFING</b>
<i>Engineered by Syord Sitanala • The Founder EA</i>
━━━━━━━━━━━━━━━━━━━━
📅 <b>${dateStr} | ${timeWib} WIB</b>
• <b>XAUUSD (Gold):</b> ${goldText}
• <b>Ekuitas akun ${escapeBriefingHtml(accountLabel)}:</b> ${equityText}
• <b>Pengawas risiko:</b> dicek otomatis tiap 15 menit
━━━━━━━━━━━━━━━━━━━━
${agendaCaption}
━━━━━━━━━━━━━━━━━━━━
💡 <i>Patuhi batas risiko harian dan jaga disiplin ukuran posisi. Dengarkan audio briefing di atas!</i>
`.trim();

  // Naskah suara yang diucapkan oleh AI (Semi-English FinTech Tone)
  const spokenScript = `
Halo, Traders. Ini adalah TheFounderAI Briefing untuk hari ${dateStr}, pukul ${timeWib.replace(':', '.')} WIB, engineered by Syord Sitanala untuk The Founder Algorithmic Systems.
${goldPrice ? `Harga emas XAUUSD saat ini di kisaran ${goldPrice} dollar per troy ounce.` : 'Harga emas XAUUSD belum bisa dibacakan karena feed terminal tidak terjangkau.'}
${agendaSpoken}
Pengawas risiko memeriksa akun secara otomatis setiap lima belas menit.
Have a profitable trading day, dan selalu kendalikan risiko Anda dengan disiplin.
`.trim();

  return {
    dateStr,
    timeWib,
    goldPrice,
    equity: equityNum,
    accountLabel,
    upcoming,
    telegramCaption,
    spokenScript
  };
}

/**
 * Mensintesis audio menggunakan Google Cloud TTS Wavenet ke format OGG_OPUS (Native Telegram Voice)
 */
export async function synthesizeVoiceNote(spokenText) {
  const token = await getVertexAccessToken();
  const ttsUrl = 'https://texttospeech.googleapis.com/v1/text:synthesize';

  const payload = {
    input: { text: spokenText },
    voice: {
      languageCode: 'id-ID',
      name: 'id-ID-Chirp3-HD-Zephyr'
    },
    audioConfig: {
      audioEncoding: 'OGG_OPUS',
      speakingRate: 1.05,
      pitch: 0.0
    }
  };

  const response = await axios.post(ttsUrl, payload, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    timeout: 25000
  });

  if (response.status !== 200 || !response.data?.audioContent) {
    throw new Error(`Google TTS API returned ${response.status}: ${JSON.stringify(response.data)}`);
  }

  const audioBuffer = Buffer.from(response.data.audioContent, 'base64');
  const fileName = `morning_briefing_${Date.now()}.ogg`;
  const latestFileName = 'morning_briefing_latest.ogg';

  const filePath = path.join(VOICES_DIR, fileName);
  const latestFilePath = path.join(VOICES_DIR, latestFileName);

  fs.writeFileSync(filePath, audioBuffer);
  fs.writeFileSync(latestFilePath, audioBuffer);

  return {
    filePath: latestFilePath,
    archivePath: filePath,
    fileName: latestFileName,
    bytes: audioBuffer.length
  };
}

/**
 * Menghasilkan dan mengirimkan Morning Voice Note Briefing
 * 
 * @param {boolean} [sendToTelegram=false]
 * @param {string|number} [targetChatId=null]
 */
export async function runMorningBriefing(sendToTelegram = false, targetChatId = null, options = {}) {
  logger.info('🎙️ [MorningBriefing] Menyiapkan konten Morning Briefing...');
  const content = await buildBriefingContent(options);

  logger.info('🎙️ [MorningBriefing] Mensintesis audio voice note via Google TTS...');
  const audio = await synthesizeVoiceNote(content.spokenScript);

  let telegramResult = null;
  if (sendToTelegram) {
    const { chatId: defaultChatId } = telegramService.getTelegramConfig();
    const destChatId = targetChatId || defaultChatId;
    if (destChatId) {
      logger.info({ destChatId }, '🎙️ [MorningBriefing] Mengirimkan Voice Note ke Telegram...');
      telegramResult = await telegramService.sendTelegramVoice(
        destChatId,
        audio.filePath,
        content.telegramCaption
      );
    }
  }

  return {
    success: true,
    audio,
    content,
    telegramResult
  };
}

export default {
  buildBriefingContent,
  synthesizeVoiceNote,
  runMorningBriefing
};
