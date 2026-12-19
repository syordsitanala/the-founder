/**
 * ============================================================
 * test_secondary_account_manual_orders.mjs
 * Uji akun kedua (#39362052): order manual Telegram + eksekusi AI
 * ============================================================
 *   A. Konfigurasi, parser, kartu, klien bridge, tanda tangan HMAC lintas bahasa
 *   B. Isolasi kill-switch: HWM akun kedua tidak boleh meracuni akun utama
 *   C. Alur Telegram (/o -> kartu -> Kirim) dengan bridge tiruan
 *   D. Eksekusi AI, milestone, akhir pekan, tick cron akun kedua
 *   E. Integrasi HTTP sungguhan: klien Node <-> bridge Python (terminal MT5 palsu)
 *   F. Berkas terkunci & jalur akun utama tidak berubah
 *
 * Tidak ada broker, Firestore, atau Telegram asli yang disentuh.
 *   node tests/test_secondary_account_manual_orders.mjs
 *   (BRIDGE_TEST_PYTHON=<python dengan fastapi> untuk bagian E)
 * ============================================================
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.GOLD_SYMBOL = 'XAUUSD.GK';
process.env.NASDAQ_SYMBOL = 'NQ20R.GK';

const { getSecondaryAccountConfig } = await import('../src/config/mt5Accounts.js');
const parser = await import('../src/services/manualOrderParser.js');
const { buildPreviewCard, buildBookCard } = await import('../src/services/manualOrderCard.js');
const { createMemoryManualOrderStore } = await import('../src/services/manualOrderStore.js');
const manualOrderService = (await import('../src/services/manualOrderService.js')).default;
const secondaryAccountService = (await import('../src/services/secondaryAccountService.js')).default;
const { createSecondaryBridgeClient, computeManualSignature } = await import('../src/services/mt5SecondaryBridgeClient.js');
const { getIsolatedRiskKernel, getSecondaryRiskContext, createNamespacedRiskDb } = await import('../src/services/secondaryAccountRisk.js');
const canonKernel = await import('../src/core/riskKernel.js');
const { formatOpenOrderNotification } = await import('../src/services/mt5OrderMonitorService.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const PY = process.env.PYTHON || 'python';

const ACC1 = '39353843';
const ACC2 = '39362052';
const GROUP1 = '-5447847188';
const GROUP2 = '-5363451035';
const JOSH = 1419274257;
const NOW0 = Date.parse('2026-12-09T03:00:00Z');

const BASE_ENV = Object.freeze({
  MT5_LOGIN: ACC1,
  VM_BRIDGE_URL: 'https://bridge.example.test',
  MT5_ACC2_LOGIN: ACC2,
  MT5_ACC2_BRIDGE_URL: 'https://bridge.example.test/acc2',
  MT5_ACC2_BRIDGE_TOKEN: 't'.repeat(64),
  MT5_ACC2_MANUAL_HMAC_SECRET: 's'.repeat(64),
  MT5_ACC2_NOTIFY_CHAT_ID: GROUP2,
  MT5_ACC2_MANUAL_ALLOWED_USER_IDS: String(JOSH),
  MT5_ACC2_MANUAL_TRADING_ENABLED: 'true',
  MT5_ACC2_MANUAL_DRY_RUN: 'false',
  MT5_ACC2_AUTO_EXECUTION_ENABLED: 'true',
  MT5_ACC2_AUTO_EXECUTION_DRY_RUN: 'true'
});

let passed = 0;
function ok(label) {
  console.log(`  ✅ [PASS] ${label}`);
  passed++;
}
function section(title) {
  console.log(`\n${title}`);
}

// ---------------------------------------------------------------- helpers --
function pythonPreview(payload) {
  const code = [
    'import sys, json',
    `sys.path.insert(0, ${JSON.stringify(path.join(repoRoot, 'tests'))})`,
    'import test_mt5_manual_order as t',
    "t.executor.is_rollover_blackout_wib = lambda *a, **k: (False, '12:00 WIB')",
    'print(json.dumps(t.manual.preview_manual_order(json.loads(sys.argv[1]))))'
  ].join('\n');
  const out = execFileSync(PY, ['-c', code, JSON.stringify(payload)], { encoding: 'utf8' });
  return JSON.parse(out.trim().split('\n').pop());
}

function makeTelegram() {
  const sent = [];
  const edits = [];
  const answers = [];
  let nextId = 5000;
  return {
    sent,
    edits,
    answers,
    api: {
      send: async (chatId, text, opts = {}) => {
        const messageId = ++nextId;
        sent.push({ chatId: String(chatId), text, opts, messageId });
        return { success: true, messageId };
      },
      edit: async (chatId, messageId, text, opts = {}) => {
        edits.push({ chatId: String(chatId), messageId, text, opts });
        return { success: true };
      },
      answer: async (id, text = '', alert = false) => {
        answers.push({ id, text, alert });
      }
    }
  };
}

function makeClient(handlers = {}) {
  const calls = { preview: [], commit: [], status: [], cancel: [], live: 0, execute: [], milestone: [], weekend: [], emergency: [] };
  const call = (h, p) => (typeof h === 'function' ? h(p) : h);
  return {
    calls,
    getLive: async () => { calls.live++; return call(handlers.live, null); },
    manualPreview: async (p) => { calls.preview.push(p); return call(handlers.preview, p); },
    manualCommit: async (p) => { calls.commit.push(p); return call(handlers.commit, p); },
    manualStatus: async (p) => { calls.status.push(p); return call(handlers.status, p); },
    manualCancel: async (p) => { calls.cancel.push(p); return call(handlers.cancel, p); },
    executeSignal: async (p) => { calls.execute.push(p); return call(handlers.execute, p); },
    manageMilestone: async (p) => { calls.milestone.push(p); return call(handlers.milestone, p) ?? { success: true }; },
    protectWeekend: async (p) => { calls.weekend.push(p); return call(handlers.weekend, p) ?? { success: true }; },
    emergencyClose: async (p) => { calls.emergency.push(p); return { success: true }; }
  };
}

function makeManualDeps({ env = {}, client, nowRef = { t: NOW0 }, isCloudRun = false, webhookSecretConfigured = true, killSwitch = null } = {}) {
  const tg = makeTelegram();
  const store = createMemoryManualOrderStore({ now: () => nowRef.t });
  let seq = 0;
  const deps = {
    cfg: getSecondaryAccountConfig({ ...BASE_ENV, ...env }),
    client,
    store,
    telegram: tg.api,
    loadKillSwitch: async () => killSwitch,
    now: () => nowRef.t,
    sleep: async () => {},
    newId: () => `card${String(++seq).padStart(6, '0')}`,
    botUsername: 'TimmySignalsBot',
    isCloudRun,
    webhookSecretConfigured
  };
  return { deps, tg, store, nowRef };
}

let msgSeq = 100;
function msg(text, { chatId = GROUP2, from = JOSH, ...extra } = {}) {
  return {
    message_id: ++msgSeq,
    chat: { id: Number(chatId), type: 'group' },
    from: { id: from, first_name: from === JOSH ? 'Josh' : 'Lain', is_bot: false },
    text,
    ...extra
  };
}

function cbq(data, messageId, { chatId = GROUP2, from = JOSH } = {}) {
  return { id: `cb${++msgSeq}`, data, from: { id: from, first_name: 'Josh' }, message: { message_id: messageId, chat: { id: Number(chatId) } } };
}

function makeFakeDb() {
  const docs = new Map();
  return {
    docs,
    collection(name) {
      return {
        doc(id) {
          const key = `${name}/${id}`;
          return {
            async get() { return { exists: docs.has(key), data: () => docs.get(key) }; },
            async set(data, opts) { docs.set(key, opts?.merge ? { ...(docs.get(key) || {}), ...data } : data); }
          };
        }
      };
    }
  };
}

console.log('======================================================================');
console.log('🧪 AKUN KEDUA #39362052 — ORDER MANUAL TELEGRAM + EKSEKUSI AI');
console.log('======================================================================');

// ============================================================================
// A. KONFIGURASI, PARSER, KARTU, KLIEN, HMAC
// ============================================================================
section('A. Konfigurasi, parser, kartu, klien bridge, HMAC');
{
  const cfg = getSecondaryAccountConfig({ ...BASE_ENV, MT5_ACC2_MANUAL_MAX_RISK_PCT: '5', MT5_ACC2_MANUAL_RISK_PCT: '3', MT5_ACC2_MANUAL_ALLOWED_USER_IDS: `${JOSH};888` });
  assert.equal(cfg.isConfigured, true);
  assert.equal(cfg.manualReady, true);
  assert.equal(cfg.manual.maxRiskPct, 1.0, 'plafon risiko manual tidak bisa dinaikkan lewat env');
  assert.equal(cfg.manual.targetRiskPct, 1.0, 'target dijepit ke plafon');
  assert.deepEqual([...cfg.allowedUserIds], [String(JOSH), '888']);
  assert.deepEqual([...cfg.manualChatIds], [GROUP2], 'grup /o default = grup notifikasi akun kedua');
  assert.equal(cfg.manual.dryRun, false);
  assert.equal(getSecondaryAccountConfig({ ...BASE_ENV, MT5_ACC2_MANUAL_DRY_RUN: '' }).manual.dryRun, true, 'dry-run default aktif');

  const same = getSecondaryAccountConfig({ ...BASE_ENV, MT5_ACC2_LOGIN: ACC1 });
  assert.equal(same.isConfigured, false, 'akun kedua tidak boleh menunjuk akun utama');
  const sameBridge = getSecondaryAccountConfig({ ...BASE_ENV, MT5_ACC2_BRIDGE_URL: BASE_ENV.VM_BRIDGE_URL });
  assert.equal(sameBridge.isConfigured, false, 'akun kedua tidak boleh memakai bridge akun utama');
  assert.equal(getSecondaryAccountConfig({}).isConfigured, false);
  ok('Konfigurasi akun kedua: plafon 1% tak bisa dilonggarkan, menolak menunjuk akun/bridge utama');
}
{
  const r = parser.parseOrderCommand('xau sell limit 3788 sl 3791 tp 3732');
  assert.equal(r.ok, true);
  assert.deepEqual(
    { s: r.intent.symbol, side: r.intent.side, k: r.intent.kind, e: r.intent.entry, sl: r.intent.sl, tp: r.intent.tp },
    { s: 'XAUUSD', side: 'SELL', k: 'LIMIT', e: 3788, sl: 3791, tp: 3732 }
  );
  assert.equal(parser.parseOrderCommand('xau 3788 sl 3791 tp 3732').intent.side, 'SELL');
  assert.equal(parser.parseOrderCommand('gold sell limit 3788 stop loss 3791 take profit 3732').intent.kind, 'LIMIT', '"stop loss" bukan order STOP');
  assert.equal(parser.parseOrderCommand('xau sell now sl 3791 tp 3732 $50').intent.riskUsd, 50);
  assert.equal(parser.parseOrderCommand('eu buy stop 1.1680 sl 1.1650 tp 1.1750 risk 0.5% gtc').intent.riskPct, 0.5);
  assert.equal(parser.parseOrderCommand('xau sell limit 3,788 sl 3,791 tp 3,732').intent.entry, 3788);
  assert.equal(parser.parseOrderCommand('eu buy 1,165 sl 1,160 tp 1,175').intent.entry, 1.165);
  assert.equal(parser.parseOrderCommand('xau buy limit 3760 sl 3765 tp 3790').ok, false, 'SL di sisi salah ditolak');
  assert.equal(parser.parseOrderCommand('xau sell sl 3791 tp 3732').ok, false, 'tanpa entry & tanpa now ditolak');
  assert.equal(parser.parseOrderCommand('xau sell now 3772 sl 3791').ok, false, 'market + entry ditolak');
  assert.equal(parser.parseOrderCommand('xau sell limit 3788 tp 3732').ok, false, 'SL wajib');

  const pasted = '- Symbol: XAUUSD\n- Order Type: SELL LIMIT\n- Entry Price: 3788\n- Take Profit (TP): 3732\n- Stop Loss (SL): 3791';
  const pr = parser.parseSignalText(pasted);
  assert.deepEqual([pr.intent.side, pr.intent.kind, pr.intent.entry, pr.intent.sl, pr.intent.tp], ['SELL', 'LIMIT', 3788, 3791, 3732]);
  const botCard = '🔴 🥇 GOLD • SINYAL SELL XAUUSD\n💰 Harga saat ini: 3,788.10\n📍 Entry  3,788.04\n🛡 Stop Loss  3,791.20  (risiko 0.45%)\n🎯 TP1  3,785.50\n🎯 TP2  3,782.30\n🎯 TP3  3,778.50\nSaat harga menyentuh 3,785.50, geser stop loss ke 3,788.04.';
  const br = parser.parseReplyOrder(botCard, 'now r0.5');
  assert.deepEqual([br.intent.kind, br.intent.entry, br.intent.sl, br.intent.tp, br.intent.riskPct], ['MARKET', null, 3791.2, 3778.5, 0.5]);
  assert.equal(parser.parseSignalText('XAUUSD SELL\nStop Loss 3791\nEntry 3788\nTP 3732').intent.kind, null, '"SELL" lalu baris "Stop Loss" bukan SELL STOP');
  assert.deepEqual(parser.extractCommand('/o@TimmySignalsBot xau', 'TimmySignalsBot').command, '/o');
  assert.equal(parser.extractCommand('/o@BotLain xau', 'TimmySignalsBot').command, null, 'perintah untuk bot lain diabaikan');
  assert.equal(parser.extractCardId('… ID: card000001 …'), 'card000001');
  ok('Parser: format brainstorm, kartu sinyal bot, frasa "stop loss", angka ber-koma, penolakan input ambigu/salah');
}

const FIXTURE_PAYLOAD = {
  symbol: 'XAUUSD', symbolCandidates: ['XAUUSD.GK', 'XAUUSD'], expectedLogin: ACC2, side: 'SELL', kind: 'LIMIT',
  entry: 3788, sl: 3791, tp: 3732, expiry: 'DAY', clientOrderId: 'card000001', targetRiskPct: 0.6, maxRiskPct: 1.0
};
const PREVIEW = pythonPreview(FIXTURE_PAYLOAD);
{
  assert.equal(PREVIEW.success, true);
  assert.equal(PREVIEW.ok, true);
  assert.equal(PREVIEW.needsAck, true);
  const card = buildPreviewCard({ id: 'card000001', preview: PREVIEW, intent: parser.parseOrderCommand('xau sell limit 3788 sl 3791 tp 3732').intent, dryRun: false });
  assert.match(card.text, /SELL LIMIT · XAUUSD\.GK/);
  assert.match(card.text, /Risiko\s+\$30\.00\s+0\.30% ekuitas/);
  assert.match(card.text, /R:R\s+1 : 18\.7/);
  assert.match(card.text, /ID: card000001/);
  const buttons = card.replyMarkup.inline_keyboard.flat();
  assert.ok(buttons.some((b) => b.callback_data === 'mo|card000001|ga' && /paham/.test(b.text)), 'peringatan SL vs spread butuh tombol ack');
  assert.ok(buttons.some((b) => b.text === '0.10 · $30.00 ✓'));
  assert.ok(buttons.every((b) => Buffer.byteLength(b.callback_data) <= 64), 'callback_data <= 64 byte');

  const blocked = { ...PREVIEW, ok: false, blocks: [{ code: 'X', detail: '<script>alert(1)</script> & co' }] };
  const bcard = buildPreviewCard({ id: 'card000001', preview: blocked, intent: {}, dryRun: false });
  assert.ok(!bcard.text.includes('<script>'), 'teks blokir di-escape');
  assert.ok(bcard.replyMarkup.inline_keyboard.flat().every((b) => !/KIRIM/.test(b.text)), 'kartu terblokir tanpa tombol Kirim');
  ok('Kartu: angka dari preview Python ($30.00 / 0.30% / 1:18.7), tombol ack, HTML di-escape, blokir tanpa Kirim');
}
{
  const secret = 'k'.repeat(64);
  const body = JSON.stringify({ clientOrderId: 'card000001', note: 'résumé ✓' });
  const sig = computeManualSignature(secret, { timestamp: '1800000000000', nonce: 'abcdef0123456789', method: 'POST', path: '/api/mt5/manual/commit', body });
  const code = [
    'import sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(repoRoot, 'scripts'))})`,
    'import mt5_bridge_server as s',
    'secret, ts, nonce, path, body, sig = sys.argv[1:7]',
    "ok, why = s.verify_manual_request(secret, {'X-Manual-Timestamp': ts, 'X-Manual-Nonce': nonce, 'X-Manual-Signature': sig}, 'POST', path, body.encode('utf-8'), int(ts), s.NonceStore())",
    'print(why)'
  ].join('\n');
  const out = execFileSync(PY, ['-c', code, secret, '1800000000000', 'abcdef0123456789', '/api/mt5/manual/commit', body, sig], { encoding: 'utf8' }).trim();
  assert.equal(out, 'OK', 'tanda tangan Node diterima verifikasi Python (termasuk karakter non-ASCII)');
  ok('HMAC lintas bahasa: tanda tangan Node identik dengan verifikasi Python');
}
{
  const cfg = getSecondaryAccountConfig(BASE_ENV);
  const posts = [];
  const http = {
    get: async () => ({ data: { success: true, account: { login: ACC1 }, positions: [], pendingOrders: [], deals: [] } }),
    post: async (url, body, opts) => { posts.push({ url, body, opts }); return { data: { success: true } }; }
  };
  const client = createSecondaryBridgeClient(cfg, { http, now: () => 1800000000000, randomNonce: () => 'nonce000111' });
  await assert.rejects(client.getLive({ force: true }), (e) => e.code === 'ACCOUNT_MISMATCH', 'bridge yang melayani akun lain ditolak');
  await client.manualPreview({ a: 1 });
  const p = posts[0];
  assert.equal(p.url, 'https://bridge.example.test/acc2/api/mt5/manual/preview');
  assert.equal(typeof p.body, 'string');
  assert.equal(p.opts.transformRequest[0](p.body), p.body, 'byte body tidak diubah axios');
  assert.equal(p.opts.headers['X-Manual-Signature'],
    computeManualSignature(cfg.manualHmacSecret, { timestamp: '1800000000000', nonce: 'nonce000111', method: 'POST', path: '/api/mt5/manual/preview', body: p.body }));
  assert.equal(p.opts.headers['X-Bridge-Token'], cfg.bridgeToken);
  ok('Klien bridge akun kedua: menolak bridge berakun lain, menandatangani path & body persis');
}

// ============================================================================
// B. ISOLASI KILL-SWITCH
// ============================================================================
section('B. Isolasi kill-switch & high-water-mark');
{
  const db = makeFakeDb();
  canonKernel.__resetMemoryRiskStateForUnitTestsOnly('UNIT_TEST_ISOLATION_ONLY');
  const ctx = await getSecondaryRiskContext(ACC2, { db });
  ctx.kernel.__resetMemoryRiskStateForUnitTestsOnly('UNIT_TEST_ISOLATION_ONLY');
  assert.notEqual(ctx.kernel, canonKernel, 'akun kedua memakai instance kernel terpisah');

  await canonKernel.syncHighWaterMarkAndCheckKillSwitch({ equity: 9950.25 }, db);
  const s2 = await ctx.syncHwm({ equity: 25000 });
  assert.equal(s2.trippedNow, false);
  assert.equal(db.docs.get('founder_risk_killswitch/master__acct_39362052').highWaterMarkUsd, 25000);
  const acc1State = await canonKernel.loadPersistentRiskState(db);
  assert.equal(acc1State.highWaterMarkUsd, 10000, 'HWM akun utama tidak ikut naik ke $25.000');

  const trip = await ctx.syncHwm({ equity: 22000 });
  assert.equal(trip.trippedNow, true, 'akun kedua -12% dari puncaknya sendiri terkunci');
  assert.equal(db.docs.get('founder_risk_killswitch/master__acct_39362052').locked, true);
  const acc1After = await canonKernel.loadPersistentRiskState(db);
  assert.equal(acc1After.locked, false, 'kill-switch akun utama tetap terbuka');
  assert.equal(db.docs.get('founder_risk_killswitch/master')?.locked, undefined);

  const shared = await getIsolatedRiskKernel('naive-shared-demo');
  shared.__resetMemoryRiskStateForUnitTestsOnly('UNIT_TEST_ISOLATION_ONLY');
  await shared.syncHighWaterMarkAndCheckKillSwitch({ equity: 25000 }, null);
  const poisoned = await shared.syncHighWaterMarkAndCheckKillSwitch({ equity: 9950.25 }, null);
  assert.equal(poisoned.trippedNow, true, 'tanpa isolasi: puncak akun kedua mengunci akun utama (-60%)');
  assert.equal(createNamespacedRiskDb(null, ACC2), null);
  canonKernel.__resetMemoryRiskStateForUnitTestsOnly('UNIT_TEST_ISOLATION_ONLY');
  ok('Kill-switch terisolasi: puncak $25k & trip akun kedua tidak menyentuh akun utama (dan terbukti perlu)');
}

// ============================================================================
// C. ALUR TELEGRAM /o
// ============================================================================
section('C. Alur Telegram: /o -> kartu -> Kirim');
const ORDER_TEXT = '/o xau sell limit 3788 sl 3791 tp 3732';
const PLACED_RESULT = { success: true, stage: 'SENT', state: 'PENDING', ticket: 51900001, retcode: 10008, retcodeName: 'PLACED', order: PREVIEW.order, risk: PREVIEW.risk };
{
  const client = makeClient({ preview: PREVIEW });
  const { deps, tg } = makeManualDeps({ client });
  assert.equal(await manualOrderService.handleManualMessage(msg(ORDER_TEXT, { chatId: GROUP1 }), deps), true);
  assert.match(tg.sent[0].text, /hanya bisa dari grup akun #39362052/);
  assert.equal(await manualOrderService.handleManualMessage(msg('/o xau sell limit 3788 sl 3791 tp 3732', { chatId: '1419274257' }), deps), true);
  assert.equal(client.calls.preview.length, 0, 'akun utama / chat pribadi tidak pernah sampai ke preview');
  ok('/o di grup akun utama atau chat pribadi ditolak: "akun lain tidak menerima order manual"');
}
{
  const ANYWHERE_USER = 790546203;
  const client = makeClient({ preview: PREVIEW, commit: PLACED_RESULT, live: { success: true, account: { login: ACC2, balance: 10000, equity: 10000 }, positions: [], pendingOrders: [] } });
  const { deps, tg, store } = makeManualDeps({
    client,
    env: { MT5_ACC2_MANUAL_ANYWHERE_USER_IDS: String(ANYWHERE_USER) }
  });
  assert.ok(deps.cfg.allowedUserIds.includes(String(ANYWHERE_USER)), 'anywhereUserIds otomatis masuk allowedUserIds');

  // 1) Chat pribadi (DM) -> preview + tombol Kirim jalan penuh
  assert.equal(await manualOrderService.handleManualMessage(msg(ORDER_TEXT, { chatId: String(ANYWHERE_USER), from: ANYWHERE_USER }), deps), true);
  assert.equal(client.calls.preview.length, 1);
  const dmCard = tg.sent.at(-1);
  const dmId = parser.extractCardId(dmCard.text);
  await manualOrderService.handleManualCallback(cbq(`mo|${dmId}|ga`, dmCard.messageId, { chatId: String(ANYWHERE_USER), from: ANYWHERE_USER }), deps);
  assert.equal((await store.get(dmId)).status, 'PLACED');

  // 2) Grup lain mana pun -> /o & /orders jalan untuk ANYWHERE_USER, tetap ditolak untuk user lain
  assert.equal(await manualOrderService.handleManualMessage(msg(ORDER_TEXT, { chatId: '-100999888777', from: ANYWHERE_USER }), deps), true);
  assert.equal(client.calls.preview.length, 2);
  const grpCard = tg.sent.at(-1);
  const grpId = parser.extractCardId(grpCard.text);
  await manualOrderService.handleManualCallback(cbq(`mo|${grpId}|ga`, grpCard.messageId, { chatId: '-100999888777', from: JOSH }), deps);
  assert.match(tg.answers.at(-1).text, /tidak berlaku di chat ini/);
  assert.equal(await manualOrderService.handleManualMessage(msg(ORDER_TEXT, { chatId: '-100999888777', from: JOSH }), deps), true);
  assert.match(tg.sent.at(-1).text, /hanya bisa dari grup akun #39362052/);
  assert.equal(await manualOrderService.handleManualMessage(msg('/orders', { chatId: String(ANYWHERE_USER), from: ANYWHERE_USER }), deps), true);
  assert.equal(client.calls.live, 1);
  ok('MT5_ACC2_MANUAL_ANYWHERE_USER_IDS: user 790546203 bisa /o, /orders & tombol Kirim di DM maupun grup mana pun');
}
{
  const client = makeClient({ preview: PREVIEW });
  const { deps, tg } = makeManualDeps({ client });
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT, { from: 777 }), deps);
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT, { sender_chat: { id: Number(GROUP2) } }), deps);
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT, { forward_origin: { type: 'user' } }), deps);
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT, { via_bot: { id: 1 } }), deps);
  assert.equal(client.calls.preview.length, 0);
  assert.equal(tg.sent.length, 4);
  assert.ok(tg.sent.every((m) => m.text.startsWith('⛔')));
  assert.equal(await manualOrderService.handleManualMessage(msg('/start'), deps), false, 'perintah lain bukan milik alur ini');
  assert.equal(await manualOrderService.handleManualMessage(msg('halo semua'), deps), false);
  ok('Gerbang identitas: user tak terdaftar, admin anonim, pesan terusan, via bot ditolak');
}
{
  // /o tanpa argumen → tutorial dengan contoh dari harga live, tanpa preview.
  const client = makeClient({ preview: PREVIEW, live: { success: true, account: { login: ACC2 }, tick: { symbol: 'XAUUSD.GK', bid: 3785.05, ask: 3785.32 } } });
  const { deps, tg } = makeManualDeps({ client, env: { MT5_ACC2_MANUAL_DRY_RUN: 'true' } });
  assert.equal(await manualOrderService.handleManualMessage(msg('/o'), deps), true);
  const tut = tg.sent.at(-1).text;
  assert.match(tut, /CARA OPEN POSISI · akun #39362052/);
  assert.match(tut, /Mode DRY-RUN/);
  assert.match(tut, /<code>\/o xau sell limit 3805 sl 3810 tp 3775<\/code>/);
  assert.equal(client.calls.preview.length, 0);

  // BASE_ENV menguji jalur live (MT5_ACC2_MANUAL_DRY_RUN=false) → tutorial bertanda LIVE.
  const down = makeClient({ preview: PREVIEW, live: () => { throw new Error('bridge mati'); } });
  const d2 = makeManualDeps({ client: down });
  await manualOrderService.handleManualMessage(msg('/o'), d2.deps);
  assert.match(d2.tg.sent.at(-1).text, /Mode LIVE:/);
  assert.match(d2.tg.sent.at(-1).text, /sesuaikan dengan harga XAUUSD saat ini/);
  ok('/o tanpa argumen: tutorial dengan contoh dari harga live & tanda mode; bridge mati → contoh angka bulat');
}
{
  const client = makeClient({ preview: PREVIEW });
  const { deps, tg } = makeManualDeps({ client, env: { MT5_ACC2_MANUAL_TRADING_ENABLED: 'false' } });
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT), deps);
  assert.match(tg.sent[0].text, /belum diaktifkan/);
  const ks = makeManualDeps({ client, killSwitch: { locked: true, lockedReason: 'HWM_DRAWDOWN_BREACH' } });
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT), ks.deps);
  assert.match(ks.tg.sent[0].text, /Kill-switch akun #39362052 terkunci/);
  assert.equal(client.calls.preview.length, 0);
  ok('Fitur nonaktif / kill-switch akun kedua terkunci: /o ditolak sebelum preview');
}

const sentCardId = (tg) => parser.extractCardId(tg.sent.at(-1).text);
{
  const client = makeClient({ preview: PREVIEW, commit: PLACED_RESULT });
  const { deps, tg, store } = makeManualDeps({ client, env: { MT5_ACC2_MANUAL_ALLOWED_USER_IDS: `${JOSH};888` } });
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT), deps);
  const pv = client.calls.preview[0];
  assert.equal(pv.expectedLogin, ACC2);
  assert.deepEqual(pv.symbolCandidates, ['XAUUSD.GK', 'XAUUSD']);
  assert.equal(pv.targetRiskPct, 0.6);
  assert.equal(pv.maxRiskPct, 1.0);
  const id = sentCardId(tg);
  const card = tg.sent.at(-1);
  const doc = await store.get(id);
  assert.equal(doc.status, 'PREVIEWED');
  assert.equal(doc.messageId, card.messageId);

  await manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, card.messageId, { from: 888 }), deps);
  assert.match(tg.answers.at(-1).text, /Hanya pembuat kartu/);
  await manualOrderService.handleManualCallback(cbq(`mo|${id}|go`, card.messageId), deps);
  assert.match(tg.answers.at(-1).text, /perlu dikonfirmasi/);
  await manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, 999999), deps);
  assert.match(tg.answers.at(-1).text, /tidak cocok/);
  assert.equal(client.calls.commit.length, 0);

  await Promise.all([
    manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, card.messageId), deps),
    manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, card.messageId), deps)
  ]);
  assert.equal(client.calls.commit.length, 1, 'tap ganda serentak hanya mengirim satu order');
  const c = client.calls.commit[0];
  assert.deepEqual(
    [c.clientOrderId, c.expectedLogin, c.symbol, c.side, c.kind, c.entry, c.sl, c.tp, c.volume, c.previewHash, c.ackWarnings],
    [id, ACC2, 'XAUUSD.GK', 'SELL', 'LIMIT', 3788, 3791, 3732, 0.1, PREVIEW.order.previewHash, true]
  );
  assert.equal((await store.get(id)).status, 'PLACED');
  assert.equal((await store.get(id)).ticket, 51900001);
  assert.match(tg.edits.at(-1).text, /PENDING TERPASANG/);
  await manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, card.messageId), deps);
  assert.equal(client.calls.commit.length, 1, 'tap ketiga setelah terkirim tidak mengirim lagi');
  ok('Kirim: hanya pembuat, wajib ack peringatan, parameter persis kartu, tap ganda serentak = 1 order');

  client.calls.cancel.length = 0;
  const cancelClient = makeClient({ cancel: { success: true, ticket: 51900001 } });
  deps.client = cancelClient;
  await manualOrderService.handleManualCallback(cbq(`mo|${id}|del`, card.messageId), deps);
  assert.deepEqual(cancelClient.calls.cancel[0], { ticket: 51900001, expectedLogin: ACC2 });
  assert.equal((await store.get(id)).status, 'CANCELLED');
  assert.match(tg.edits.at(-1).text, /Pending dibatalkan/);
  ok('Batalkan pending dari kartu: hanya tiket kartu itu, status CANCELLED');
}
{
  const client = makeClient({ preview: PREVIEW, commit: PLACED_RESULT });
  const { deps, tg, store } = makeManualDeps({ client, isCloudRun: true, webhookSecretConfigured: false });
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT), deps);
  const id = sentCardId(tg);
  await manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, tg.sent.at(-1).messageId), deps);
  assert.match(tg.answers.at(-1).text, /TELEGRAM_WEBHOOK_SECRET/);
  assert.equal(client.calls.commit.length, 0);
  assert.equal((await store.get(id)).status, 'PREVIEWED');
  ok('Cloud Run tanpa TELEGRAM_WEBHOOK_SECRET: Kirim LIVE ditolak (update bisa dipalsukan)');
}
{
  const client = makeClient({ preview: PREVIEW, commit: PLACED_RESULT });
  const { deps, tg, store } = makeManualDeps({ client, env: { MT5_ACC2_MANUAL_DRY_RUN: 'true' } });
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT), deps);
  assert.match(tg.sent.at(-1).text, /DRY-RUN/);
  const id = sentCardId(tg);
  await manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, tg.sent.at(-1).messageId), deps);
  assert.equal(client.calls.commit.length, 0, 'dry-run tidak memanggil commit');
  assert.equal((await store.get(id)).status, 'DRY_RUN_DONE');
  assert.match(tg.edits.at(-1).text, /TIDAK<\/b> dikirim/);
  ok('Dry-run: kartu & tombol lengkap, tapi tidak ada order ke MT5');
}
{
  const client = makeClient({ preview: PREVIEW, commit: PLACED_RESULT });
  const { deps, tg, store, nowRef } = makeManualDeps({ client });
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT), deps);
  const id = sentCardId(tg);
  nowRef.t += 91_000;
  await manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, tg.sent.at(-1).messageId), deps);
  assert.equal(client.calls.commit.length, 0);
  assert.equal((await store.get(id)).status, 'EXPIRED');
  ok('Kartu kedaluwarsa (>90 dtk): tidak bisa dikirim');
}
{
  const client = makeClient({
    preview: PREVIEW,
    commit: { success: false, reason: 'TIMEOUT', detail: 'timeout of 25000ms exceeded' },
    status: (p) => ({ success: true, found: true, state: 'PENDING', ticket: 5555, symbol: 'XAUUSD.GK' })
  });
  const { deps, tg, store } = makeManualDeps({ client });
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT), deps);
  const id = sentCardId(tg);
  await manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, tg.sent.at(-1).messageId), deps);
  assert.equal(client.calls.commit.length, 1, 'timeout tidak memicu kirim ulang');
  assert.ok(client.calls.status.length >= 1, 'status dicek ke MT5');
  const doc = await store.get(id);
  assert.equal(doc.status, 'PLACED');
  assert.equal(doc.ticket, 5555);
  assert.ok(tg.edits.some((e) => /STATUS BELUM PASTI/.test(e.text)));
  ok('Jawaban broker hilang (timeout): tidak dikirim ulang, direkonsiliasi lewat status -> PLACED');
}
{
  const client = makeClient({ preview: (p) => ({ ...PREVIEW, order: { ...PREVIEW.order, sl: p.sl } }) });
  const { deps, tg, store } = makeManualDeps({ client });
  await manualOrderService.handleManualMessage(msg(ORDER_TEXT), deps);
  const cardMsg = tg.sent.at(-1);
  const id = sentCardId(tg);
  await manualOrderService.handleManualMessage(msg('sl 3792', { reply_to_message: { from: { is_bot: true }, text: cardMsg.text } }), deps);
  assert.equal(client.calls.preview.length, 2);
  assert.equal(client.calls.preview[1].sl, 3792);
  assert.equal(client.calls.preview[1].clientOrderId, id);
  assert.equal((await store.get(id)).intent.sl, 3792);
  assert.equal(tg.edits.at(-1).messageId, cardMsg.messageId, 'kartu yang sama diedit');
  await manualOrderService.handleManualMessage(msg('sl 3788', { reply_to_message: { from: { is_bot: true }, text: cardMsg.text } }), deps);
  assert.match(tg.sent.at(-1).text, /SL sama dengan entry/);
  ok('Edit lewat reply ke kartu: preview ulang, kartu yang sama diperbarui, input salah ditolak');
}
{
  const live = {
    account: { login: ACC2, server: 'TriveInvest-MT5-Live', balance: 10000, equity: 10012.5 },
    positions: [{ ticket: 1, symbol: 'XAUUSD.GK', type: 'BUY', volume: 0.1, openPrice: 3760, sl: 3742, tp: 3800, profit: 12.5, magic: 20261130 }],
    pendingOrders: [{ ticket: 2, symbol: 'EURUSD.GK', type: 2, volume: 0.1, openPrice: 1.16, sl: 1.158, tp: 1.17, magic: 20261209 }]
  };
  const client = makeClient({ live });
  const { deps, tg } = makeManualDeps({ client });
  await manualOrderService.handleManualMessage(msg('/orders'), deps);
  const book = tg.sent.at(-1);
  assert.match(book.text, /\[AI\] BUY XAUUSD\.GK/);
  assert.match(book.text, /\[MANUAL\] BUY LIMIT EURUSD\.GK/);
  const btns = book.opts.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.deepEqual(btns, ['mx|2', 'mb|rf'], 'hanya pending manual yang bisa dibatalkan dari daftar');
  ok('/orders: posisi & pending berlabel AI/MANUAL, tombol batal hanya untuk pending manual');
}

// ============================================================================
// D. EKSEKUSI AI DI AKUN KEDUA
// ============================================================================
section('D. Eksekusi AI, milestone, akhir pekan, tick cron akun kedua');
const PLAN = {
  symbol: 'XAUUSD', direction: 'BUY', entry: 3772.58, stopLoss: 3754.0,
  takeProfits: [{ price: 3787.4 }, { price: 3806.0 }, { price: 3828.3 }],
  strategyArchetype: 'REGIME_CONFLUENCE', timeframe: 'M15'
};
const TUESDAY_17_WIB = new Date('2026-12-08T10:00:00Z');
function acc2Live(extra = {}) {
  return {
    account: { login: ACC2, server: 'TriveInvest-MT5-Live', balance: 10000, equity: 10000, marginLevel: 0 },
    positions: [],
    pendingOrders: [],
    deals: [],
    ...extra
  };
}
function makeAiDeps({ env = {}, client, notes = [], journal = [], monitor = [] } = {}) {
  return {
    cfg: getSecondaryAccountConfig({ ...BASE_ENV, ...env }),
    client,
    riskContext: () => getSecondaryRiskContext(ACC2, { db: null }),
    notify: async (html) => { notes.push(html); return 1; },
    orderMonitor: {
      checkAndNotifyAccountOrders: async (acc, opts) => { monitor.push({ acc, opts }); return { checked: true }; },
      sendAutoTradingAccountRecap: async (kind, t, opts) => ({ sent: true, kind, opts })
    },
    journal: { attachSecondaryMt5Ticket: async (...a) => { journal.push(a); return true; } },
    reconcile: async () => ({ checked: 0 }),
    onceGuard: async () => true,
    now: () => TUESDAY_17_WIB
  };
}
{
  (await getIsolatedRiskKernel(ACC2)).__resetMemoryRiskStateForUnitTestsOnly('UNIT_TEST_ISOLATION_ONLY');
  const off = makeClient({ live: acc2Live() });
  const r0 = await secondaryAccountService.executeSignalOnSecondary(PLAN, { slot: 's1' }, makeAiDeps({ client: off, env: { MT5_ACC2_AUTO_EXECUTION_ENABLED: 'false' } }));
  assert.equal(r0.skipped, 'ACC2_AUTO_EXECUTION_DISABLED');
  assert.equal(off.calls.live, 0);

  const notes = [];
  const client = makeClient({ live: acc2Live(), execute: (p) => ({ success: true, dryRun: true, symbol: 'XAUUSD.GK', direction: 'BUY', volume: 0.1, accountLogin: ACC2, equity: 10000, execPrice: 3772.58, stopLoss: 3754, tp3: 3828.3, actualRiskUsd: 185.8, riskPercent: 0.6, riskBudgetUsd: 60 }) });
  const r = await secondaryAccountService.executeSignalOnSecondary(PLAN, { slot: 's1', journalId: 'J1', now: TUESDAY_17_WIB }, makeAiDeps({ client, notes }));
  assert.equal(r.executed, true);
  const p = client.calls.execute[0];
  assert.equal(p.idempotencyKey, 'acc2:s1:XAUUSD:BUY:3772.58');
  assert.equal(p.brokerSymbol, 'XAUUSD.GK');
  assert.equal(p.riskPercent, 0.6);
  assert.equal(p.minLotMaxRiskPct, 2.5);
  assert.equal(p.dryRun, true);
  assert.match(notes[0], /AI · akun #39362052/);
  ok('AI akun kedua: gerbang RiskKernel terisolasi, payload Tier-B sama, kunci idempotensi acc2:, notifikasi ke grupnya');

  // MT5_ACC2_AUTO_EXECUTION_SYMBOLS=NAS100: emas & forex dilewati tanpa bridge & tanpa notifikasi.
  const symEnv = { MT5_ACC2_AUTO_EXECUTION_SYMBOLS: 'nas100' };
  const symNotes = [];
  const symClient = makeClient({ live: acc2Live(), execute: () => ({ success: true, dryRun: true }) });
  for (const plan of [PLAN, { ...PLAN, symbol: 'EURUSD', entry: 1.165, stopLoss: 1.162, takeProfits: [{ price: 1.168 }, { price: 1.171 }, { price: 1.174 }] }]) {
    const rs = await secondaryAccountService.executeSignalOnSecondary(plan, { slot: 'sym' }, makeAiDeps({ client: symClient, notes: symNotes, env: symEnv }));
    assert.equal(rs.skipped, 'ACC2_SYMBOL_NOT_ENABLED');
    assert.deepEqual(rs.allowed, ['NAS100']);
  }
  assert.equal(symClient.calls.live, 0, 'simbol di luar daftar tidak menyentuh bridge');
  assert.equal(symClient.calls.execute.length, 0);
  assert.equal(symNotes.length, 0, 'tidak ada notifikasi ke grup akun kedua');
  assert.deepEqual([...getSecondaryAccountConfig({ ...BASE_ENV, MT5_ACC2_AUTO_EXECUTION_SYMBOLS: 'NQ20R.GK;us100' }).autoExecution.symbols], ['NAS100']);
  assert.equal(getSecondaryAccountConfig(BASE_ENV).autoExecution.symbols, null, 'env kosong = semua simbol (perilaku lama)');
  const NAS_PLAN = {
    symbol: 'NAS100', direction: 'SELL', entry: 25779.75, stopLoss: 25830.0,
    takeProfits: [{ price: 25700.0 }, { price: 25650.0 }, { price: 25600.0 }],
    strategyArchetype: 'REGIME_CONFLUENCE', timeframe: 'M15'
  };
  const nasClient = makeClient({ live: acc2Live(), execute: () => ({ success: true, dryRun: true, symbol: 'NQ20R.GK', direction: 'SELL', volume: 0.1, accountLogin: ACC2 }) });
  await secondaryAccountService.executeSignalOnSecondary(NAS_PLAN, { slot: 'nas', now: TUESDAY_17_WIB }, makeAiDeps({ client: nasClient, env: symEnv }));
  assert.ok(nasClient.calls.live >= 1, 'NAS100 tetap diproses sampai gerbang risiko');
  ok('MT5_ACC2_AUTO_EXECUTION_SYMBOLS=NAS100: emas/forex dilewati tanpa bridge & notifikasi, alias NQ20R/US100 dikenali, NAS100 tetap diproses');

  const pendingClient = makeClient({ live: acc2Live({ pendingOrders: [{ ticket: 9, symbol: 'XAUUSD.GK', type: 3, volume: 0.1, openPrice: 3788, sl: 3791, tp: 3732, magic: 20261209 }] }) });
  const rp = await secondaryAccountService.executeSignalOnSecondary(PLAN, { slot: 's2', now: TUESDAY_17_WIB }, makeAiDeps({ client: pendingClient }));
  assert.equal(rp.reason, 'PENDING_RESERVES_SYMBOL');
  assert.equal(pendingClient.calls.execute.length, 0);
  ok('Pending manual "memesan" simbolnya: AI tidak masuk XAUUSD selama SELL LIMIT manual menunggu');

  const heatClient = makeClient({ live: acc2Live({ pendingOrders: [{ ticket: 10, symbol: 'EURUSD.GK', type: 2, volume: 2.0, openPrice: 1.16, sl: 1.158, tp: 1.17, magic: 20261209 }] }) });
  const rh = await secondaryAccountService.executeSignalOnSecondary(PLAN, { slot: 's3', now: TUESDAY_17_WIB }, makeAiDeps({ client: heatClient }));
  assert.equal(rh.reason, 'PORTFOLIO_HEAT_CAP_EXCEEDED', 'risiko pending ikut dihitung dalam heat');
  assert.equal(heatClient.calls.execute.length, 0);
  ok('Heat portofolio AI akun kedua menghitung risiko pending manual');

  const poor = makeClient({ live: acc2Live({ account: { login: ACC2, balance: 5000, equity: 5000, marginLevel: 0 } }) });
  const notesPoor = [];
  const rpoor = await secondaryAccountService.executeSignalOnSecondary(PLAN, { slot: 's4', now: TUESDAY_17_WIB }, makeAiDeps({ client: poor, notes: notesPoor }));
  assert.equal(rpoor.reason, 'EQUITY_BELOW_KERNEL_FLOOR');
  assert.equal(poor.calls.execute.length, 0);
  const st = await (await getSecondaryRiskContext(ACC2, { db: null })).loadState();
  assert.equal(st.locked, false, 'ekuitas kecil tidak memicu kill-switch palsu');
  ok('Ekuitas < $9.000: AI tidak dijalankan & tidak memicu kill-switch palsu (order manual tetap bisa)');

  const wrong = makeClient({ live: () => { const e = new Error('Bridge melayani akun #39353843'); e.code = 'ACCOUNT_MISMATCH'; throw e; } });
  const rw = await secondaryAccountService.executeSignalOnSecondary(PLAN, { slot: 's5', now: TUESDAY_17_WIB }, makeAiDeps({ client: wrong }));
  assert.equal(rw.reason, 'ACCOUNT_MISMATCH');
  assert.equal(wrong.calls.execute.length, 0);
  ok('Bridge akun kedua ternyata login akun lain: tidak ada eksekusi');

  const journal = [];
  const monitor = [];
  const liveClient = makeClient({ live: acc2Live(), execute: () => ({ success: true, dryRun: false, ticket: 777001, volume: 0.1, symbol: 'XAUUSD.GK', direction: 'BUY', accountLogin: ACC2, equity: 10000, actualRiskUsd: 185.8, riskPercent: 0.6, riskBudgetUsd: 60 }) });
  await secondaryAccountService.executeSignalOnSecondary(PLAN, { slot: 's6', journalId: 'J6', now: TUESDAY_17_WIB }, makeAiDeps({ client: liveClient, env: { MT5_ACC2_AUTO_EXECUTION_DRY_RUN: 'false' }, journal, monitor }));
  assert.deepEqual(journal[0], ['J6', ACC2, 777001, 0.1]);
  assert.deepEqual(monitor[0].opts, { chatIds: [GROUP2], targetLogin: ACC2, force: true });
  ok('Eksekusi live: tiket disimpan di journal.secondaryTickets[39362052], notifikasi ORDER OPENED ke grup akun kedua');
}
{
  const client = makeClient({});
  const deps = makeAiDeps({ client, env: { MT5_ACC2_AUTO_EXECUTION_DRY_RUN: 'false' } });
  const sig = { symbol: 'XAUUSD', direction: 'BUY', entry: 3772.58, stopLoss: 3754, takeProfits: [{ price: 3787.4 }], mt5Ticket: 123 };
  const noTicket = await secondaryAccountService.manageMilestoneOnSecondary(sig, 1, { now: TUESDAY_17_WIB }, deps);
  assert.equal(noTicket.skipped, 'NO_SECONDARY_TICKET', 'tiket akun utama tidak pernah dipakai untuk akun kedua');
  await secondaryAccountService.manageMilestoneOnSecondary({ ...sig, secondaryTickets: { [ACC2]: { ticket: 777001, volume: 0.1 } } }, 'BE_PAD_1R', { now: TUESDAY_17_WIB, mfeR: 1.1 }, deps);
  assert.equal(client.calls.milestone[0].ticket, 777001);
  assert.equal(client.calls.milestone[0].dryRun, false);
  ok('Milestone akun kedua hanya memakai tiket AI miliknya sendiri');
}
{
  const notes = [];
  const live = acc2Live({
    positions: [
      { ticket: 31, symbol: 'XAUUSD.GK', type: 'BUY', volume: 0.1, openPrice: 3760, currentPrice: 3762, sl: 3742, tp: 3800, magic: 20261130 },
      { ticket: 32, symbol: 'EURUSD.GK', type: 'SELL', volume: 0.1, openPrice: 1.165, currentPrice: 1.1655, sl: 1.168, tp: 1.16, magic: 20261209 }
    ]
  });
  const client = makeClient({ live });
  const deps = makeAiDeps({ client, notes });
  let guardCalls = 0;
  const once = async () => (++guardCalls === 1);
  const SAT_0320_WIB = new Date('2026-12-11T20:20:00Z');
  const res = await secondaryAccountService.enforceWeekendOnSecondary({ now: SAT_0320_WIB, onceGuard: once }, deps);
  assert.equal(res.inWindow, true);
  assert.deepEqual(client.calls.weekend[0].actions.map((a) => a.ticket), [31], 'hanya posisi AI yang diproteksi otomatis');
  assert.ok(notes.some((n) => /Posisi manual belum Breakeven/.test(n) && /EURUSD/.test(n)));
  await secondaryAccountService.enforceWeekendOnSecondary({ now: SAT_0320_WIB, onceGuard: once }, deps);
  assert.equal(notes.filter((n) => /Posisi manual belum Breakeven/.test(n)).length, 1, 'peringatan manual sekali saja');
  const weekday = await secondaryAccountService.enforceWeekendOnSecondary({ now: TUESDAY_17_WIB }, deps);
  assert.equal(weekday.inWindow, false);
  ok('Akhir pekan: posisi AI diproteksi, posisi manual hanya diperingatkan (sekali), di luar jendela tidak ada aksi');
}
{
  (await getIsolatedRiskKernel(ACC2)).__resetMemoryRiskStateForUnitTestsOnly('UNIT_TEST_ISOLATION_ONLY');
  const monitor = [];
  const client = makeClient({ live: acc2Live() });
  const tick = await secondaryAccountService.runSecondaryAccountTick({}, makeAiDeps({ client, monitor }));
  assert.equal(tick.success, true);
  assert.equal(tick.login, ACC2);
  assert.deepEqual(monitor[0].opts, { chatIds: [GROUP2], targetLogin: ACC2, force: true });
  assert.equal(monitor[0].acc.login, ACC2);
  const notConfigured = await secondaryAccountService.runSecondaryAccountTick({}, { ...makeAiDeps({ client }), cfg: getSecondaryAccountConfig({}), client: null });
  assert.equal(notConfigured.skipped, 'ACC2_NOT_CONFIGURED');
  ok('Tick cron akun kedua: notifikasi order ke grup -5363451035 untuk login #39362052; tanpa konfigurasi = dilewati');
}

// ============================================================================
// E. INTEGRASI HTTP: KLIEN NODE <-> BRIDGE PYTHON (MT5 PALSU)
// ============================================================================
section('E. Integrasi HTTP Node <-> bridge Python');
const PY_FASTAPI = process.env.BRIDGE_TEST_PYTHON || PY;
const hasFastapi = spawnSync(PY_FASTAPI, ['-c', 'import fastapi, uvicorn'], { encoding: 'utf8' }).status === 0;
if (!hasFastapi) {
  console.log('  ⏭  [SKIP] fastapi tidak ada di Python ini. Set BRIDGE_TEST_PYTHON ke Python yang punya fastapi.');
} else {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const token = 'tok'.repeat(10);
  const secret = 'sec'.repeat(10);
  const server = spawn(PY_FASTAPI, [path.join(repoRoot, 'tests', 'helpers', 'fake_bridge_acc2_server.py'), String(port), token, secret], { stdio: 'ignore' });
  const killTree = () => {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(server.pid), '/T', '/F']);
    else server.kill('SIGKILL');
  };
  try {
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(`${base}/`)).ok; } catch { await new Promise((r) => setTimeout(r, 250)); }
    }
    assert.ok(up, 'bridge palsu menyala');

    const env = { MT5_ACC2_BRIDGE_URL: base, MT5_ACC2_BRIDGE_TOKEN: token, MT5_ACC2_MANUAL_HMAC_SECRET: secret };
    const cfg = getSecondaryAccountConfig({ ...BASE_ENV, ...env });
    const client = createSecondaryBridgeClient(cfg);
    const live0 = await client.getLive({ force: true });
    assert.equal(String(live0.account.login), ACC2);

    const { deps, tg, store } = makeManualDeps({ client, env });
    await manualOrderService.handleManualMessage(msg(ORDER_TEXT), deps);
    const card = tg.sent.at(-1);
    const id = parser.extractCardId(card.text);
    assert.ok(id, `kartu terkirim: ${card.text.slice(0, 120)}`);
    assert.match(card.text, /Risiko\s+\$30\.00/);
    await manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, card.messageId), deps);
    const doc = await store.get(id);
    assert.equal(doc.status, 'PLACED', JSON.stringify(doc.commit || {}).slice(0, 300));
    let live = await client.getLive({ force: true });
    assert.equal(live.pendingOrders.length, 1);
    assert.equal(live.pendingOrders[0].magic, 20261209);
    assert.equal(live.pendingOrders[0].comment, `MAN-${id}`);
    assert.equal(live.pendingOrders[0].openPrice, 3788);

    await store.update(id, { status: 'PREVIEWED' }); // simulasi state lokal hilang: bridge harus tetap menolak order kedua
    await manualOrderService.handleManualCallback(cbq(`mo|${id}|ga`, card.messageId), deps);
    live = await client.getLive({ force: true });
    assert.equal(live.pendingOrders.length, 1, 'bridge (MT5) menolak order kedua dengan clientOrderId sama');

    await store.update(id, { status: 'PLACED', ticket: live.pendingOrders[0].ticket });
    await manualOrderService.handleManualCallback(cbq(`mo|${id}|del`, card.messageId), deps);
    live = await client.getLive({ force: true });
    assert.equal(live.pendingOrders.length, 0, 'pending manual dibatalkan di MT5');

    const badClient = createSecondaryBridgeClient(getSecondaryAccountConfig({ ...BASE_ENV, ...env, MT5_ACC2_MANUAL_HMAC_SECRET: 'salah'.repeat(10) }));
    const bad = await badClient.manualPreview({ clientOrderId: 'zzzzzzzzzz', expectedLogin: ACC2 });
    assert.equal(bad.success, false);
    assert.equal(bad.httpStatus, 401);
    assert.equal(bad.reason, 'BAD_SIGNATURE');
    ok('HTTP nyata: /o -> kartu $30.00 -> Kirim -> SELL LIMIT 3788 terpasang (magic & comment benar) -> order kedua ditolak -> batal -> rahasia salah 401');
  } finally {
    killTree();
  }
}

// ============================================================================
// F. BERKAS TERKUNCI & JALUR AKUN UTAMA
// ============================================================================
section('F. Berkas terkunci & tampilan akun utama');
{
  const locked = [
    'src/core/riskKernel.js',
    'src/core/slotLeaseManager.js',
    'scripts/mt5_lock.py',
    'scripts/mt5_trade_executor.py',
    'scripts/mt5_bridge.py',
    'scripts/mt5_fastapi_bridge.py',
    'src/strategies/baseline/regimeAdaptive2026.strategy.js'
  ];
  const diff = execFileSync('git', ['status', '--porcelain', '--', ...locked], { cwd: repoRoot, encoding: 'utf8' }).trim();
  assert.equal(diff, '', `berkas terkunci berubah:\n${diff}`);
  const html = formatOpenOrderNotification({ ticket: 1, symbol: 'XAUUSD.GK', type: 'BUY', volume: 0.1, openPrice: 3760, sl: 3742, tp: 3800, time: 't' }, { login: ACC1, server: 'TriveInvest-MT5-Live', equity: 10000 });
  assert.ok(!/Sumber/.test(html), 'notifikasi akun utama (tanpa magic) tidak berubah');
  const manualHtml = formatOpenOrderNotification({ ticket: 2, symbol: 'XAUUSD.GK', type: 'SELL', volume: 0.1, openPrice: 3788, sl: 3791, tp: 3732, magic: 20261209 }, { login: ACC2 });
  assert.match(manualHtml, /Sumber:<\/b> Order manual/);
  ok('0/7 berkas terkunci berubah; notifikasi akun utama identik, akun kedua berlabel sumber');
}

console.log('\n======================================================================');
console.log(`🎉 ${passed} PENGUJIAN AKUN KEDUA LULUS`);
console.log('======================================================================');
process.exit(0);
