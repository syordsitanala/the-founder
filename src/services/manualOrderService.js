/**
 * ============================================================
 * manualOrderService.js — Order Manual via Telegram (Akun Kedua)
 * ============================================================
 * Alur: "/o ..." di grup akun kedua -> preview dari bridge (data MT5
 * live) -> kartu konfirmasi -> satu tap Kirim -> hasil diedit di kartu
 * yang sama.
 *
 * Siapa yang boleh (dicek setiap pesan & setiap tombol):
 *   - chat  : MT5_ACC2_MANUAL_CHAT_ID (default = grup notifikasi akun kedua),
 *             ATAU chat mana pun bila pengirim ada di MT5_ACC2_MANUAL_ANYWHERE_USER_IDS
 *   - user  : MT5_ACC2_MANUAL_ALLOWED_USER_IDS (user ID numerik, bukan username)
 *   - bukan admin anonim, bukan pesan terusan, bukan lewat bot lain
 *   - tombol kartu hanya untuk pembuat kartu itu
 * Perintah /o di chat lain dijawab "akun lain tidak menerima order manual"
 * — termasuk grup akun utama.
 *
 * Kirim LIVE ditolak bila berjalan di Cloud Run tanpa
 * TELEGRAM_WEBHOOK_SECRET: tanpa itu update Telegram bisa dipalsukan.
 * ============================================================
 */

import crypto from 'node:crypto';
import * as telegramService from './telegramService.js';
import { getSecondaryAccountConfig } from '../config/mt5Accounts.js';
import { toBrokerSymbol } from '../config/symbolSpecs.js';
import { getSharedSecondaryClient } from './mt5SecondaryBridgeClient.js';
import { getSecondaryRiskContext } from './secondaryAccountRisk.js';
import { getDefaultManualOrderStore } from './manualOrderStore.js';
import {
  ORDER_COMMANDS,
  BOOK_COMMANDS,
  ORDER_USAGE,
  extractCommand,
  parseOrderCommand,
  parseReplyOrder,
  parseEditCommand,
  extractCardId,
  revalidateIntent
} from './manualOrderParser.js';
import { buildPreviewCard, buildResultCard, buildBookCard, buildOrderTutorial, esc } from './manualOrderCard.js';
import logger from '../utils/logger.js';

const EDITABLE_STATUSES = ['PREVIEWED', 'BLOCKED', 'EXPIRED'];
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function newIntentId() {
  return Array.from(crypto.randomBytes(10), (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join('');
}

let cachedBotUsername = null;
async function resolveBotUsername() {
  if (cachedBotUsername !== null) return cachedBotUsername;
  const fromEnv = String(process.env.TELEGRAM_SIGNAL_BOT_USERNAME || '').trim().replace(/^@/, '');
  if (fromEnv) {
    cachedBotUsername = fromEnv;
    return cachedBotUsername;
  }
  try {
    const info = await telegramService.getBotInfo();
    // Hanya disimpan bila berhasil; gagal sementara dicoba lagi pesan berikutnya.
    if (info?.bot?.username) cachedBotUsername = info.bot.username;
    return info?.bot?.username || '';
  } catch {
    return '';
  }
}

async function defaultDeps() {
  const cfg = getSecondaryAccountConfig();
  return {
    cfg,
    client: cfg.isConfigured ? getSharedSecondaryClient(cfg) : null,
    store: getDefaultManualOrderStore(),
    telegram: {
      send: (chatId, text, opts = {}) => telegramService.sendTelegramMessage(chatId, text, { parseMode: 'HTML', ...opts }),
      edit: (chatId, messageId, text, opts = {}) => telegramService.editTelegramMessage(chatId, messageId, text, opts),
      answer: (callbackId, text = '', alert = false) => telegramService.answerCallbackQuery(callbackId, text, alert)
    },
    loadKillSwitch: async () => (cfg.login ? (await getSecondaryRiskContext(cfg.login)).loadState() : null),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    newId: newIntentId,
    botUsername: await resolveBotUsername(),
    isCloudRun: Boolean(process.env.K_SERVICE),
    webhookSecretConfigured: Boolean(String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim())
  };
}

function displayName(user) {
  return [user?.first_name, user?.last_name].filter(Boolean).join(' ') || user?.username || String(user?.id || '');
}

/** Gerbang lokasi chat: grup akun kedua, atau chat mana pun bagi anywhereUserIds. */
export function isAllowedManualChat(chatId, userId, cfg) {
  const cid = String(chatId ?? '');
  if (cfg.manualChatIds.includes(cid)) return true;
  const uid = String(userId ?? '');
  if (uid && Array.isArray(cfg.anywhereUserIds) && cfg.anywhereUserIds.includes(uid)) return true;
  return false;
}

/** Gerbang identitas untuk PESAN (bukan tombol). */
export function authorizeMessage(msg, cfg) {
  if (msg?.from?.is_bot) return { ok: false, reason: 'Perintah dari bot tidak diterima.' };
  if (msg?.sender_chat) return { ok: false, reason: 'Kirim sebagai akun pribadi, bukan admin anonim atau channel.' };
  if (msg?.forward_origin || msg?.forward_from || msg?.forward_from_chat || msg?.forward_date) {
    return { ok: false, reason: 'Pesan terusan tidak diterima untuk order.' };
  }
  if (msg?.via_bot) return { ok: false, reason: 'Pesan lewat inline bot tidak diterima.' };
  if (!cfg.allowedUserIds.includes(String(msg?.from?.id ?? ''))) {
    return { ok: false, reason: 'Akun Telegram kamu tidak terdaftar untuk order manual.' };
  }
  return { ok: true };
}

function liveCommitBlocker(d) {
  if (d.cfg.manual.dryRun) return null;
  if (d.isCloudRun && !d.webhookSecretConfigured) {
    return 'Order live ditolak: TELEGRAM_WEBHOOK_SECRET belum terpasang, jadi update Telegram bisa dipalsukan.';
  }
  return null;
}

function compactPreview(p) {
  if (!p) return null;
  return {
    ok: Boolean(p.ok),
    needsAck: Boolean(p.needsAck),
    account: p.account ? { login: p.account.login, server: p.account.server } : null,
    symbol: p.symbol ? {
      name: p.symbol.name, digits: p.symbol.digits, volumeMin: p.symbol.volumeMin, volumeStep: p.symbol.volumeStep
    } : null,
    market: p.market || null,
    order: p.order || null,
    risk: p.risk || null,
    lotOptions: p.lotOptions || [],
    margin: p.margin || null,
    exposure: p.exposure || null,
    daily: p.daily || null,
    warnings: p.warnings || [],
    blocks: p.blocks || [],
    validSeconds: p.validSeconds || 90
  };
}

function previewPayload(intent, id, d) {
  const broker = toBrokerSymbol(intent.symbol);
  return {
    clientOrderId: id,
    expectedLogin: d.cfg.login,
    symbol: intent.symbol,
    symbolCandidates: [...new Set([broker, intent.symbol].filter(Boolean))],
    side: intent.side,
    kind: intent.kind,
    entry: intent.entry,
    sl: intent.sl,
    tp: intent.tp,
    riskPct: intent.riskPct,
    riskUsd: intent.riskUsd,
    lot: intent.lot,
    expiry: intent.expiry || 'DAY',
    targetRiskPct: d.cfg.manual.targetRiskPct,
    maxRiskPct: d.cfg.manual.maxRiskPct
  };
}

function bridgeErrorText(res) {
  if (!res) return 'Bridge akun kedua tidak menjawab.';
  if (res.reason === 'ACCOUNT_MISMATCH') return res.detail || 'Terminal bridge sedang login ke akun lain.';
  return `${res.reason || 'ERROR'}: ${res.detail || res.error || 'bridge akun kedua tidak menjawab'}`;
}

async function checkReady(d, chatId) {
  if (!d.cfg.isConfigured || !d.client) {
    await d.telegram.send(chatId, `⛔ Akun kedua belum dikonfigurasi: ${esc(d.cfg.problems.join('; '))}`);
    return false;
  }
  if (!d.cfg.manual.enabled) {
    await d.telegram.send(chatId, '⛔ Order manual belum diaktifkan (MT5_ACC2_MANUAL_TRADING_ENABLED).');
    return false;
  }
  if (!d.cfg.manualReady) {
    await d.telegram.send(chatId, `⛔ Konfigurasi order manual belum lengkap: ${esc(d.cfg.manualProblems.join('; '))}`);
    return false;
  }
  return true;
}

async function killSwitchLocked(d) {
  try {
    const ks = await d.loadKillSwitch();
    return ks?.locked ? ks : null;
  } catch (err) {
    logger.warn({ err: err.message }, '[ManualOrder] Gagal membaca kill-switch akun kedua');
    return null;
  }
}

/**
 * Bahan tutorial /o: mode, plafon risiko, dan harga XAUUSD live (opsional —
 * tanpa harga, tutorial memakai contoh angka bulat).
 */
async function tutorialContext(d) {
  let bid = null;
  let ask = null;
  try {
    if (typeof d.client?.getLive === 'function') {
      const tick = (await d.client.getLive())?.tick;
      if (tick && /^XAUUSD/i.test(String(tick.symbol || ''))) {
        bid = Number(tick.bid);
        ask = Number(tick.ask);
      }
    }
  } catch (err) {
    logger.warn({ errMsg: err.message }, '[ManualOrder] Harga live untuk tutorial tidak terbaca');
  }
  return {
    accountLabel: d.cfg.label,
    dryRun: d.cfg.manual.dryRun,
    bid,
    ask,
    targetRiskPct: d.cfg.manual.targetRiskPct,
    maxRiskPct: d.cfg.manual.maxRiskPct
  };
}

// ------------------------------------------------------------- pesan --
async function handleNewOrder(msg, args, d) {
  const chatId = String(msg.chat.id);
  if (!(await checkReady(d, chatId))) return;

  const replyText = msg.reply_to_message ? String(msg.reply_to_message.text || msg.reply_to_message.caption || '') : '';
  if (!args && !replyText) {
    await d.telegram.send(chatId, buildOrderTutorial(await tutorialContext(d)));
    return;
  }
  let parsed = parseOrderCommand(args);
  if (!parsed.ok && replyText) parsed = parseReplyOrder(replyText, args);
  if (!parsed.ok) {
    await d.telegram.send(chatId, `⚠️ ${parsed.errors.map(esc).join('\n⚠️ ')}\n\n<pre>${esc(ORDER_USAGE)}</pre>`);
    return;
  }

  const ks = await killSwitchLocked(d);
  if (ks) {
    await d.telegram.send(chatId, `🛑 Kill-switch akun ${esc(d.cfg.label)} terkunci: ${esc(ks.lockedReason || '-')}. Order manual ditolak.`);
    return;
  }

  const id = d.newId();
  const intent = parsed.intent;
  const preview = await d.client.manualPreview(previewPayload(intent, id, d));
  if (!preview?.success) {
    await d.telegram.send(chatId, `⛔ Preview gagal — ${esc(bridgeErrorText(preview))}`);
    return;
  }

  const validSeconds = Number(preview.validSeconds || 90);
  const card = buildPreviewCard({ id, preview, intent, dryRun: d.cfg.manual.dryRun, validSeconds, accountLabel: d.cfg.label });
  const sent = await d.telegram.send(chatId, card.text, { replyMarkup: card.replyMarkup });
  if (!sent?.success || !sent.messageId) {
    logger.warn({ detail: sent?.detail }, '[ManualOrder] Kartu gagal dikirim');
    return;
  }
  try {
    await d.store.create(id, {
      login: d.cfg.login,
      chatId,
      messageId: sent.messageId,
      createdBy: String(msg.from.id),
      createdByName: displayName(msg.from),
      status: preview.ok ? 'PREVIEWED' : 'BLOCKED',
      intent,
      preview: compactPreview(preview),
      expiresAt: d.now() + validSeconds * 1000,
      dryRun: d.cfg.manual.dryRun
    });
  } catch (err) {
    logger.error({ err: err.message, id }, '[ManualOrder] Kartu terkirim tapi gagal disimpan');
    await d.telegram.edit(chatId, sent.messageId, `⛔ Kartu tidak bisa disimpan (${esc(err.message)}). Kirim /o lagi.`, { replyMarkup: { inline_keyboard: [] } });
  }
}

async function rePreview(doc, overrides, d) {
  const merged = { ...doc.intent, ...overrides };
  if (overrides.kind === 'MARKET') merged.entry = null;
  if (overrides.entry !== undefined && doc.intent.kind === 'MARKET' && overrides.kind === undefined) merged.kind = null;
  if (overrides.riskPct !== undefined || overrides.riskUsd !== undefined) {
    if (overrides.lot === undefined) merged.lot = null;
  }
  const check = revalidateIntent(merged);
  if (!check.ok) return { ok: false, errors: check.errors };
  const intent = { ...merged, tp: check.intent.tp, side: check.intent.side ?? merged.side };

  const preview = await d.client.manualPreview(previewPayload(intent, doc.id, d));
  if (!preview?.success) return { ok: false, errors: [bridgeErrorText(preview)] };

  const validSeconds = Number(preview.validSeconds || 90);
  const nextStatus = preview.ok ? 'PREVIEWED' : 'BLOCKED';
  const t = await d.store.transition(doc.id, EDITABLE_STATUSES, nextStatus, {
    intent,
    preview: compactPreview(preview),
    expiresAt: d.now() + validSeconds * 1000
  });
  if (!t.ok) return { ok: false, errors: ['Kartu sudah dikirim atau ditutup; perubahan tidak diterapkan.'] };
  const card = buildPreviewCard({ id: doc.id, preview, intent, dryRun: doc.dryRun ?? d.cfg.manual.dryRun, validSeconds, accountLabel: d.cfg.label });
  await d.telegram.edit(doc.chatId, doc.messageId, card.text, { replyMarkup: card.replyMarkup });
  return { ok: true, preview };
}

async function handleCardEdit(msg, cardId, d) {
  const chatId = String(msg.chat.id);
  const doc = await d.store.get(cardId);
  if (!doc || String(doc.chatId) !== chatId) {
    await d.telegram.send(chatId, '⚠️ Kartu itu tidak dikenal. Kirim /o baru.');
    return;
  }
  if (doc.createdBy !== String(msg.from.id)) {
    await d.telegram.send(chatId, '⛔ Hanya pembuat kartu yang bisa mengubahnya.');
    return;
  }
  if (!EDITABLE_STATUSES.includes(doc.status)) {
    await d.telegram.send(chatId, '⚠️ Kartu ini sudah diproses. Kirim /o baru untuk order lain.');
    return;
  }
  if (!(await checkReady(d, chatId))) return;
  const edit = parseEditCommand(String(msg.text || ''), doc.intent.symbol);
  if (!edit.ok) {
    await d.telegram.send(chatId, `⚠️ ${edit.errors.map(esc).join('\n⚠️ ')}`);
    return;
  }
  const res = await rePreview(doc, edit.patch, d);
  if (!res.ok) await d.telegram.send(chatId, `⚠️ ${res.errors.map(esc).join('\n⚠️ ')}`);
}

async function sendBook(chatId, d, editMessageId = null) {
  if (!d.cfg.isConfigured || !d.client) {
    await d.telegram.send(chatId, `⛔ Akun kedua belum dikonfigurasi: ${esc(d.cfg.problems.join('; '))}`);
    return;
  }
  let live;
  try {
    live = await d.client.getLive({ force: true });
  } catch (err) {
    await d.telegram.send(chatId, `⛔ Bridge akun ${esc(d.cfg.label)}: ${esc(err.message)}`);
    return;
  }
  const ks = await d.loadKillSwitch().catch(() => null);
  const card = buildBookCard({ live, killSwitch: ks, accountLabel: d.cfg.label });
  if (editMessageId) await d.telegram.edit(chatId, editMessageId, card.text, { replyMarkup: card.replyMarkup });
  else await d.telegram.send(chatId, card.text, { replyMarkup: card.replyMarkup });
}

/**
 * Dipanggil di awal dispatcher untuk setiap pesan teks.
 * @returns {Promise<boolean>} true bila pesan ini milik alur order manual.
 */
export async function handleManualMessage(msg, injected = null) {
  const text = String(msg?.text || '').trim();
  if (!text || !msg?.chat) return false;
  // Saringan murah sebelum membangun dependensi: hanya perintah slash atau
  // reply ke pesan bot yang mungkin milik alur ini.
  if (!text.startsWith('/') && !msg.reply_to_message?.from?.is_bot) return false;
  const d = injected || await defaultDeps();
  const chatId = String(msg.chat.id);
  const { command, args } = extractCommand(text, d.botUsername);
  const isOrderCmd = ORDER_COMMANDS.includes(command);
  const isBookCmd = BOOK_COMMANDS.includes(command);
  const replyTo = msg.reply_to_message;
  const replyCardId = !command && replyTo?.from?.is_bot ? extractCardId(replyTo.text || replyTo.caption || '') : null;
  if (!isOrderCmd && !isBookCmd && !replyCardId) return false;

  const senderUserId = msg?.sender_chat ? null : msg?.from?.id;
  if (!isAllowedManualChat(chatId, senderUserId, d.cfg)) {
    if (isOrderCmd) {
      await d.telegram.send(chatId, `⛔ Order manual hanya bisa dari grup akun ${esc(d.cfg.label)}. Akun lain tidak menerima order manual.`);
      return true;
    }
    return false;
  }

  const auth = authorizeMessage(msg, d.cfg);
  if (!auth.ok) {
    logger.warn({ chatId, userId: msg.from?.id }, '[ManualOrder] Pesan ditolak gerbang identitas');
    await d.telegram.send(chatId, `⛔ ${esc(auth.reason)}`);
    return true;
  }

  try {
    if (isBookCmd) await sendBook(chatId, d);
    else if (replyCardId) await handleCardEdit(msg, replyCardId, d);
    else await handleNewOrder(msg, args, d);
  } catch (err) {
    logger.error({ err: err.message }, '[ManualOrder] Error memproses pesan');
    await d.telegram.send(chatId, `⛔ Error: ${esc(err.message)}`).catch(() => {});
  }
  return true;
}

// ------------------------------------------------------------- tombol --
function classifyCommit(res) {
  if (!res) return 'UNKNOWN';
  if (res.success) {
    const state = res.state || res.existing?.state;
    if (state === 'PENDING') return 'PLACED';
    if (state === 'OPEN') return 'FILLED';
    if (state === 'CLOSED') return 'CLOSED';
    return 'UNKNOWN';
  }
  if (res.stage === 'PRE_SEND') return 'NOT_SENT';
  if (res.stage === 'SENT') return 'REJECTED';
  if (res.stage === 'SENT_UNKNOWN') return 'UNKNOWN';
  const http = Number(res.httpStatus || 0);
  if (http >= 400 && http < 500) return 'NOT_SENT';
  return 'UNKNOWN';
}

function statusFromLocate(found, previous) {
  if (!found?.found) return previous;
  switch (found.state) {
    case 'PENDING': return 'PLACED';
    case 'OPEN': return 'FILLED';
    case 'CLOSED': return 'CLOSED';
    case 'FILLED': return 'FILLED';
    case 'CANCELLED':
    case 'EXPIRED':
    case 'REJECTED':
      return 'PENDING_GONE';
    default:
      return previous;
  }
}

function compactResult(res) {
  if (!res) return null;
  const { preview, risk, order, ...rest } = res;
  return { ...rest, order: order || null, risk: risk || null };
}

async function editResult(doc, status, result, d, extra = {}) {
  const card = buildResultCard({ id: doc.id, status, intentDoc: doc, result, dryRun: doc.dryRun, ...extra });
  await d.telegram.edit(doc.chatId, doc.messageId, card.text, { replyMarkup: card.replyMarkup });
}

async function reconcileUnknown(doc, d) {
  const delays = [1500, 3000, 5000];
  for (const ms of delays) {
    await d.sleep(ms);
    const st = await d.client.manualStatus({ clientOrderId: doc.id, expectedLogin: d.cfg.login });
    if (st?.success && st.found) return st;
  }
  return null;
}

async function commitFlow(cb, doc, act, d, answer) {
  if (doc.status !== 'PREVIEWED') {
    await answer(doc.status === 'BLOCKED' ? 'Kartu ini diblokir; perbaiki dulu.' : 'Kartu ini sudah diproses.', true);
    return;
  }
  if (d.now() > Number(doc.expiresAt || 0)) {
    const t = await d.store.transition(doc.id, ['PREVIEWED'], 'EXPIRED');
    if (t.ok) await editResult(t.doc, 'EXPIRED', null, d);
    await answer('Kartu kedaluwarsa. Kirim /o lagi atau tekan Harga terbaru.', true);
    return;
  }
  if (doc.preview?.needsAck && act !== 'ga') {
    await answer('Ada peringatan yang perlu dikonfirmasi.', true);
    return;
  }
  if (!d.cfg.manual.enabled || !d.cfg.manualReady) {
    await answer('Order manual sedang nonaktif.', true);
    return;
  }
  const blocker = liveCommitBlocker(d);
  if (blocker) {
    await answer(blocker, true);
    return;
  }
  const ks = await killSwitchLocked(d);
  if (ks) {
    await answer(`Kill-switch akun terkunci: ${ks.lockedReason || '-'}`, true);
    return;
  }

  const t = await d.store.transition(doc.id, ['PREVIEWED'], 'SUBMITTING', {
    submittedBy: String(cb.from.id),
    submittedAt: new Date(d.now()).toISOString(),
    acked: act === 'ga'
  });
  if (!t.ok) {
    await answer('Sedang diproses atau sudah dikirim.');
    return;
  }
  const live = t.doc;
  const dryRun = Boolean(live.dryRun ?? d.cfg.manual.dryRun);
  await answer(dryRun ? '🧪 Dry-run…' : '⏳ Mengirim ke MT5…');

  if (dryRun) {
    const done = await d.store.transition(live.id, ['SUBMITTING'], 'DRY_RUN_DONE');
    await editResult(done.doc || live, 'DRY_RUN_DONE', null, d);
    return;
  }

  const order = live.preview.order;
  const res = await d.client.manualCommit({
    clientOrderId: live.id,
    expectedLogin: d.cfg.login,
    symbol: order.symbol,
    symbolCandidates: [order.symbol],
    side: order.side,
    kind: order.kind,
    entry: order.entry,
    sl: order.sl,
    tp: order.tp,
    volume: order.volume,
    expiry: order.expiry,
    previewHash: order.previewHash,
    ackWarnings: act === 'ga',
    targetRiskPct: d.cfg.manual.targetRiskPct,
    maxRiskPct: d.cfg.manual.maxRiskPct
  });
  let status = classifyCommit(res);
  let result = res;
  logger.info({ id: live.id, status, retcode: res?.retcode, reason: res?.reason }, '[ManualOrder] Commit selesai');

  if (status === 'UNKNOWN') {
    await d.store.transition(live.id, ['SUBMITTING'], 'UNKNOWN', { commit: compactResult(res) });
    await editResult(live, 'UNKNOWN', res, d);
    const found = await reconcileUnknown(live, d);
    if (!found) return;
    status = statusFromLocate(found, 'UNKNOWN');
    result = { ...found, order, risk: live.preview.risk };
    const after = await d.store.transition(live.id, ['UNKNOWN'], status, { ticket: found.ticket ?? null, reconciled: found });
    if (after.ok) await editResult(after.doc, status, result, d);
    return;
  }

  const final = await d.store.transition(live.id, ['SUBMITTING'], status, {
    commit: compactResult(res),
    ticket: res?.ticket ?? res?.existing?.ticket ?? null
  });
  await editResult(final.doc || live, status, result, d);
}

async function cancelPendingFlow(doc, d, answer) {
  if (doc.status !== 'PLACED' || !doc.ticket) {
    await answer('Tidak ada pending aktif di kartu ini.', true);
    return;
  }
  const t = await d.store.transition(doc.id, ['PLACED'], 'CANCEL_REQUESTED');
  if (!t.ok) {
    await answer('Sedang diproses.');
    return;
  }
  await answer('⏳ Membatalkan pending…');
  const res = await d.client.manualCancel({ ticket: doc.ticket, expectedLogin: d.cfg.login });
  if (res?.success) {
    const done = await d.store.transition(doc.id, ['CANCEL_REQUESTED'], 'CANCELLED');
    await editResult(done.doc || t.doc, 'CANCELLED', { ticket: doc.ticket }, d);
    return;
  }
  const st = await d.client.manualStatus({ clientOrderId: doc.id, ticket: doc.ticket, expectedLogin: d.cfg.login });
  const next = statusFromLocate(st, 'PLACED');
  const after = await d.store.transition(doc.id, ['CANCEL_REQUESTED'], next, { lastCancelError: res?.detail || res?.reason || null });
  await editResult(after.doc || t.doc, next, { ...st, ticket: doc.ticket }, d);
}

async function statusFlow(doc, d, answer) {
  await answer('🔄 Mengecek MT5…');
  const st = await d.client.manualStatus({ clientOrderId: doc.id, ticket: doc.ticket ?? undefined, expectedLogin: d.cfg.login });
  if (!st?.success) {
    await answer(bridgeErrorText(st), true);
    return;
  }
  const next = statusFromLocate(st, doc.status);
  const order = doc.preview?.order;
  if (next !== doc.status) {
    const after = await d.store.transition(doc.id, [doc.status], next, { ticket: st.ticket ?? doc.ticket ?? null, reconciled: st });
    await editResult(after.doc || doc, next, { ...st, order, risk: doc.preview?.risk }, d);
  } else {
    await editResult(doc, next, { ...st, order, risk: doc.preview?.risk, ticket: st.ticket ?? doc.ticket }, d);
  }
}

/**
 * Dipanggil dispatcher SEBELUM answerCallbackQuery generik.
 * @returns {Promise<boolean>} true bila tombol ini milik alur order manual.
 */
export async function handleManualCallback(cb, injected = null) {
  const data = String(cb?.data || '');
  if (!/^(mo|mx|mb)\|/.test(data)) return false;
  const d = injected || await defaultDeps();
  const chatId = String(cb.message?.chat?.id ?? '');
  const userId = String(cb.from?.id ?? '');
  const answer = (text = '', alert = false) => d.telegram.answer(cb.id, text, alert);

  if (!isAllowedManualChat(chatId, userId, d.cfg)) {
    await answer('Tombol ini tidak berlaku di chat ini.', true);
    return true;
  }
  if (!d.cfg.allowedUserIds.includes(userId)) {
    await answer('Akun Telegram kamu tidak terdaftar untuk order manual.', true);
    return true;
  }
  if (!d.cfg.isConfigured || !d.client) {
    await answer('Akun kedua belum dikonfigurasi.', true);
    return true;
  }

  try {
    const parts = data.split('|');
    if (parts[0] === 'mb') {
      await answer('🔄');
      await sendBook(chatId, d, cb.message?.message_id);
      return true;
    }
    if (parts[0] === 'mx') {
      const ticket = Number(parts[1]);
      await answer('⏳ Membatalkan…');
      const res = await d.client.manualCancel({ ticket, expectedLogin: d.cfg.login });
      if (!res?.success) await d.telegram.send(chatId, `⚠️ Pending #${esc(ticket)}: ${esc(res?.detail || res?.reason || 'gagal')}`);
      await sendBook(chatId, d, cb.message?.message_id);
      return true;
    }

    const [, id, act, arg] = parts;
    const doc = await d.store.get(id);
    if (!doc) {
      await answer('Kartu tidak dikenal.', true);
      return true;
    }
    if (doc.createdBy !== userId) {
      await answer('Hanya pembuat kartu yang bisa menekan tombol ini.', true);
      return true;
    }
    if (String(doc.chatId) !== chatId || Number(doc.messageId) !== Number(cb.message?.message_id)) {
      await answer('Kartu tidak cocok.', true);
      return true;
    }

    switch (act) {
      case 'go':
      case 'ga':
        await commitFlow(cb, doc, act, d, answer);
        break;
      case 'lot':
      case 'exp':
      case 'rf': {
        if (!EDITABLE_STATUSES.includes(doc.status)) {
          await answer('Kartu ini sudah diproses.', true);
          break;
        }
        await answer('🔄 Menghitung ulang…');
        const overrides = act === 'lot' ? { lot: Number(arg) } : (act === 'exp' ? { expiry: arg === 'GTC' ? 'GTC' : 'DAY' } : {});
        const res = await rePreview(doc, overrides, d);
        if (!res.ok) await d.telegram.send(chatId, `⚠️ ${res.errors.map(esc).join('\n⚠️ ')}`);
        break;
      }
      case 'cx': {
        const t = await d.store.transition(doc.id, EDITABLE_STATUSES, 'CANCELLED_CARD', { cancelledBy: userId });
        if (!t.ok) {
          await answer('Kartu ini sudah diproses.', true);
          break;
        }
        await answer('Dibatalkan');
        await editResult(t.doc, 'CANCELLED_CARD', null, d, { actorName: displayName(cb.from) });
        break;
      }
      case 'del':
        await cancelPendingFlow(doc, d, answer);
        break;
      case 'st':
        await statusFlow(doc, d, answer);
        break;
      default:
        await answer('Tombol tidak dikenal.', true);
    }
  } catch (err) {
    logger.error({ err: err.message, data }, '[ManualOrder] Error memproses tombol');
    await answer(`Error: ${err.message}`.slice(0, 190), true).catch(() => {});
  }
  return true;
}

/**
 * Rekonsiliasi kartu yang pending di broker (dipanggil tick cron): pending
 * yang tidak lagi ada di buku order diperiksa statusnya dan kartunya
 * diperbarui (terisi / kedaluwarsa / dibatalkan broker).
 */
export async function reconcilePlacedOrders(live, injected = null) {
  const d = injected || await defaultDeps();
  if (!d.cfg.isConfigured || !d.client) return { checked: 0 };
  let placed = [];
  try {
    placed = await d.store.listByStatus(d.cfg.login, ['PLACED']);
  } catch (err) {
    logger.warn({ err: err.message }, '[ManualOrder] Gagal membaca kartu PLACED');
    return { checked: 0, error: err.message };
  }
  const pendingTickets = new Set((live?.pendingOrders || []).map((o) => Number(o.ticket)));
  let updated = 0;
  for (const doc of placed) {
    if (pendingTickets.has(Number(doc.ticket))) continue;
    const st = await d.client.manualStatus({ clientOrderId: doc.id, ticket: doc.ticket, expectedLogin: d.cfg.login });
    if (!st?.success) continue;
    const next = statusFromLocate(st, 'PLACED');
    if (next === 'PLACED') continue;
    const after = await d.store.transition(doc.id, ['PLACED'], next, { reconciled: st });
    if (after.ok) {
      updated++;
      await editResult(after.doc, next, { ...st, order: doc.preview?.order, risk: doc.preview?.risk }, d).catch(() => {});
    }
  }
  return { checked: placed.length, updated };
}

export default {
  handleManualMessage,
  handleManualCallback,
  reconcilePlacedOrders,
  authorizeMessage,
  isAllowedManualChat,
  newIntentId
};
