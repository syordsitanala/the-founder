/**
 * ============================================================
 * test_log_redaction.mjs — Rahasia tidak boleh sampai ke log
 * ============================================================
 * Insiden 9 Des 2026: `logger.error({ err })` di telegramService mencetak
 * objek error axios utuh, dan `config.url`-nya memuat token bot
 * (`api.telegram.org/bot<token>/sendMessage`). Token TimmySignalsBot
 * tercatat di Cloud Logging pada 30 Nov, 2 Des, dan 9 Des.
 *
 * Uji ini menjaga tiga hal:
 *   1. sanitizeForLog / redactSecretsInString membuang token bot, API key,
 *      header rahasia, dan isi request axios.
 *   2. Keluaran pino SUNGGUHAN (lewat pembungkus logger yang sama dengan
 *      produksi) tidak memuat rahasia apa pun, di dalam maupun di luar
 *      konteks trace.
 *   3. Caption media > 1024 karakter tidak lagi membuat kiriman gagal:
 *      media berangkat dengan caption pendek, teks lengkap menyusul.
 *
 * Tidak menyentuh jaringan: axios.post diganti tiruan untuk bagian 3.
 *   node tests/test_log_redaction.mjs
 * ============================================================
 */

import assert from 'node:assert/strict';
import { Writable } from 'node:stream';

// JSON polos ke stdout (tanpa worker pino-pretty) agar proses uji bersih.
process.env.NODE_ENV = 'production';
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'fatal';

const loggerMod = await import('../src/utils/logger.js');
const { sanitizeForLog, redactSecretsInString, createLoggerForStream } = loggerMod;
const { asyncLocalStorage } = await import('../src/middlewares/traceMiddleware.js');

let passed = 0;
const ok = (n) => { console.log(`  ok  ${n}`); passed++; };

// Token & kunci TIRUAN — bentuknya sama dengan aslinya, nilainya bukan.
const FAKE_BOT_SECRET = 'AAHfakeFAKEfake_FAKEfake-FAKEfake12345';
const FAKE_BOT_TOKEN = `1234567890:${FAKE_BOT_SECRET}`;
const FAKE_GOOGLE_KEY = 'AIzaSyFAKEfakeFAKEfakeFAKEfakeFAKE123';
const FAKE_BRIDGE_TOKEN = 'bridge-secret-0123456789abcdef';
const FAKE_BEARER = 'eyJhbGciOiJIUzI1NiJ9.fakePayload.fakeSignature';
const SECRETS = [FAKE_BOT_SECRET, FAKE_GOOGLE_KEY, FAKE_BRIDGE_TOKEN, FAKE_BEARER];

function assertNoSecret(text, where) {
  for (const s of SECRETS) {
    assert.ok(!String(text).includes(s), `${where}: rahasia bocor (${s.slice(0, 8)}…)\n${text}`);
  }
}

/** Error axios tiruan, persis bentuk yang tercetak di Cloud Logging 9 Des. */
function makeAxiosError({ flag = true } = {}) {
  const err = new Error('Request failed with status code 400');
  err.name = 'AxiosError';
  if (flag) err.isAxiosError = true;
  err.code = 'ERR_BAD_REQUEST';
  err.config = {
    url: `https://api.telegram.org/bot${FAKE_BOT_TOKEN}/sendMessage`,
    method: 'post',
    headers: {
      'Content-Type': 'application/json',
      'X-Bridge-Token': FAKE_BRIDGE_TOKEN,
      Authorization: `Bearer ${FAKE_BEARER}`
    },
    data: JSON.stringify({ chat_id: '-1005775570342', text: 'kartu akun', key: FAKE_GOOGLE_KEY })
  };
  err.request = {
    _header: `POST /bot${FAKE_BOT_TOKEN}/sendMessage HTTP/1.1\r\nX-Bridge-Token: ${FAKE_BRIDGE_TOKEN}`,
    path: `/bot${FAKE_BOT_TOKEN}/sendMessage`,
    method: 'POST'
  };
  err.response = {
    status: 400,
    statusText: 'Bad Request',
    headers: { 'content-type': 'application/json' },
    config: err.config,
    request: err.request,
    data: { ok: false, error_code: 400, description: 'Bad Request: BUTTON_TYPE_INVALID' }
  };
  return err;
}

function memoryStream() {
  const lines = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      for (const line of String(chunk).split('\n')) if (line.trim()) lines.push(line);
      cb();
    }
  });
  return { stream, lines };
}

// ------------------------------------------- 1. Redaksi di dalam string --
{
  const url = `https://api.telegram.org/bot${FAKE_BOT_TOKEN}/sendMessage`;
  const r1 = redactSecretsInString(url);
  assert.ok(r1.includes('/bot<redacted>/sendMessage'), r1);
  assertNoSecret(r1, 'url bot');

  const r2 = redactSecretsInString(`token telanjang ${FAKE_BOT_TOKEN} di teks`);
  assert.ok(r2.includes('<redacted-bot-token>'), r2);
  assertNoSecret(r2, 'token telanjang');

  const r3 = redactSecretsInString(`https://generativelanguage.googleapis.com/v1/models:generate?key=${FAKE_GOOGLE_KEY}&alt=json`);
  assertNoSecret(r3, 'google key');
  assert.ok(r3.includes('alt=json'), 'parameter lain tetap utuh');

  const r4 = redactSecretsInString(`Authorization: Bearer ${FAKE_BEARER}`);
  assertNoSecret(r4, 'bearer');

  const r5 = redactSecretsInString(JSON.stringify({ 'X-Bridge-Token': FAKE_BRIDGE_TOKEN, ok: true }));
  assertNoSecret(r5, 'header json');
  assert.ok(r5.includes('"ok":true'), r5);
  const r6 = redactSecretsInString(`x-cron-token: ${FAKE_BRIDGE_TOKEN}`);
  assertNoSecret(r6, 'header teks');

  // Teks biasa tidak boleh rusak.
  for (const plain of [
    '[TelegramService] Pesan berhasil dikirim ke Chat ID -1005775570342 (msg_id: 50)',
    '2026-12-09T01:33:40.379Z',
    'Tokens: 115 in (0 hit / 115 miss) + 595 out = 710 total',
    'bot [8809386623...] aktif',
    'monkey=banana&donkey=1'
  ]) {
    assert.strictEqual(redactSecretsInString(plain), plain, `teks biasa berubah: ${plain}`);
  }
  assert.strictEqual(redactSecretsInString(''), '');
  assert.strictEqual(redactSecretsInString(null), null);
}
ok('string: token bot (di URL & telanjang), Google key, Bearer, header kustom disensor; teks biasa utuh');

// ---------------------------------------- 2. Error axios jadi ringkas --
{
  for (const flag of [true, false]) {
    const err = makeAxiosError({ flag });
    const s = sanitizeForLog(err);
    const allowed = new Set(['name', 'message', 'code', 'status', 'description', 'method', 'url']);
    for (const k of Object.keys(s)) assert.ok(allowed.has(k), `kunci tak diizinkan di error axios ringkas: ${k}`);
    assert.strictEqual(s.status, 400);
    assert.strictEqual(s.description, 'Bad Request: BUTTON_TYPE_INVALID');
    assert.strictEqual(s.method, 'POST');
    assert.strictEqual(s.code, 'ERR_BAD_REQUEST');
    assert.ok(s.url.includes('bot<redacted>'), s.url);
    assertNoSecret(JSON.stringify(s), `axios ringkas (flag=${flag})`);
    // input tidak dimodifikasi (fungsi murni)
    assert.ok(err.config.url.includes(FAKE_BOT_SECRET), 'objek asli tidak boleh diubah');
  }
}
ok('error axios → { name, message, code, status, description, method, url } tanpa headers/request/response.config');

// --------------------------- 3. Objek bersarang, Error biasa, siklus --
{
  const nested = {
    finalChatId: '-1005775570342',
    level1: {
      level2: {
        err: makeAxiosError(),
        botToken: FAKE_BOT_TOKEN,
        MT5_ACC2_BRIDGE_TOKEN: FAKE_BRIDGE_TOKEN,
        headers: { authorization: `Bearer ${FAKE_BEARER}`, 'x-bridge-token': FAKE_BRIDGE_TOKEN, accept: 'json' },
        note: `gagal panggil https://api.telegram.org/bot${FAKE_BOT_TOKEN}/getMe`,
        tokens: 710,
        hasToken: true
      }
    },
    list: [{ password: 'rahasia123' }, `key=${FAKE_GOOGLE_KEY}`]
  };
  const s = sanitizeForLog(nested);
  assertNoSecret(JSON.stringify(s), 'objek bersarang');
  assert.strictEqual(s.level1.level2.botToken, '[REDACTED]');
  assert.strictEqual(s.level1.level2.MT5_ACC2_BRIDGE_TOKEN, '[REDACTED]');
  assert.strictEqual(s.level1.level2.headers.accept, 'json', 'header biasa tetap');
  assert.strictEqual(s.level1.level2.tokens, 710, 'hitungan token LLM bukan rahasia');
  assert.strictEqual(s.level1.level2.hasToken, true, 'boolean tidak disensor');
  assert.strictEqual(s.list[0].password, '[REDACTED]');
  assert.strictEqual(s.finalChatId, '-1005775570342');

  const plainErr = new Error(`bridge menolak token ${FAKE_BOT_TOKEN}`);
  plainErr.code = 'ACCOUNT_MISMATCH';
  plainErr.detail = { url: `https://x/bot${FAKE_BOT_TOKEN}/y` };
  const se = sanitizeForLog(plainErr);
  assert.strictEqual(se.type, 'Error');
  assert.strictEqual(se.code, 'ACCOUNT_MISMATCH');
  assert.ok(se.stack.split('\n').length <= 8, 'stack dipotong maksimal 8 baris');
  assertNoSecret(JSON.stringify(se), 'error biasa');

  class SecondaryBridgeError extends Error {
    constructor(reason, message) { super(message); this.reason = reason; }
  }
  const sb = sanitizeForLog(new SecondaryBridgeError('BRIDGE_TIMEOUT', 'timeout 15000ms'));
  assert.strictEqual(sb.type, 'SecondaryBridgeError');
  assert.strictEqual(sb.reason, 'BRIDGE_TIMEOUT');

  const cyc = { name: 'a' };
  cyc.self = cyc;
  cyc.arr = [cyc];
  const sc = sanitizeForLog(cyc);
  assert.strictEqual(sc.self, '[Circular]');
  assert.strictEqual(sc.arr[0], '[Circular]');

  // Referensi bersama (bukan siklus) tidak boleh ditandai melingkar.
  const shared = { v: 1 };
  const ss = sanitizeForLog({ a: shared, b: shared });
  assert.deepStrictEqual(ss, { a: { v: 1 }, b: { v: 1 } });

  let deep = { leaf: 'x' };
  for (let i = 0; i < 12; i++) deep = { d: deep };
  assert.ok(JSON.stringify(sanitizeForLog(deep)).includes('[Truncated: depth]'));

  const big = Array.from({ length: 150 }, (_, i) => i);
  const sbig = sanitizeForLog(big);
  assert.strictEqual(sbig.length, 101);
  assert.ok(String(sbig[100]).includes('+50'), sbig[100]);

  const wide = Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`k${i}`, i]));
  assert.strictEqual(sanitizeForLog(wide)._truncatedKeys, 30);

  assert.strictEqual(sanitizeForLog(42), 42);
  assert.strictEqual(sanitizeForLog(null), null);
  assert.strictEqual(sanitizeForLog(undefined), undefined);
  assert.strictEqual(sanitizeForLog(Buffer.from('abc')), '[Buffer 3 bytes]');
  assert.strictEqual(sanitizeForLog(new Date('2026-12-09T00:00:00Z')), '2026-12-09T00:00:00.000Z');
}
ok('objek bersarang, kunci rahasia, Error biasa/kustom, siklus, batas kedalaman/ukuran');

// ------------------------------- 4. Keluaran pino sungguhan (produksi) --
{
  const { stream, lines } = memoryStream();
  const log = createLoggerForStream(stream);
  const axiosErr = makeAxiosError();

  log.error({ err: axiosErr, errMsg: 'Bad Request: BUTTON_TYPE_INVALID', finalChatId: '-1005775570342' }, '[TelegramService] Gagal mengirim pesan:');
  log.error(axiosErr);
  log.error(axiosErr, 'gagal dengan teks');
  log.warn(`URL https://api.telegram.org/bot${FAKE_BOT_TOKEN}/getMe gagal`);
  log.info('panggil %s', `https://x.googleapis.com/v1?key=${FAKE_GOOGLE_KEY}`);
  log.info({ err: 'cuma string' }, 'err berupa string');
  log.info({ err: null }, 'err null');
  log.info({ token: 'abc' }, 'kunci token tingkat atas');
  log.debug({ handlerErr: axiosErr, updateId: 99 }, 'handler gagal');
  class SecondaryBridgeError extends Error {
    constructor(reason, message) { super(message); this.reason = reason; }
  }
  log.warn({ err: new SecondaryBridgeError('ACCOUNT_MISMATCH', `bridge melayani akun lain, url bot${FAKE_BOT_TOKEN}`) }, 'error kustom');

  // Di dalam konteks trace (jalur webhook produksi).
  asyncLocalStorage.run({ traceId: 'trace-1', senderId: '6281234567890' }, () => {
    log.error({ err: axiosErr, finalChatId: '-100' }, 'di dalam trace');
    log.info(`teks dengan bot${FAKE_BOT_TOKEN}`);
  });

  assert.strictEqual(lines.length, 12, `jumlah baris log: ${lines.length}`);
  const all = lines.join('\n');
  assertNoSecret(all, 'keluaran pino');
  assert.ok(!all.includes('"_header"'), 'objek request tidak boleh tercetak');

  const parsed = lines.map((l) => JSON.parse(l));
  assert.strictEqual(parsed[0].msg, '[TelegramService] Gagal mengirim pesan:');
  assert.strictEqual(parsed[0].err.status, 400);
  assert.strictEqual(parsed[0].err.description, 'Bad Request: BUTTON_TYPE_INVALID');
  assert.strictEqual(parsed[0].level, 'ERROR');
  assert.strictEqual(parsed[1].msg, 'Request failed with status code 400', 'logger.error(err) tetap memakai pesan error sebagai msg');
  assert.strictEqual(parsed[1].err.status, 400);
  assert.strictEqual(parsed[2].msg, 'gagal dengan teks');
  assert.ok(parsed[3].msg.includes('bot<redacted>'), parsed[3].msg);
  assert.ok(parsed[4].msg.includes('key=<redacted'), parsed[4].msg);
  assert.strictEqual(parsed[5].err, 'cuma string');
  assert.strictEqual(parsed[6].err, null);
  assert.strictEqual(parsed[7].token, '[REDACTED]');
  assert.strictEqual(parsed[8].handlerErr.status, 400);
  assert.strictEqual(parsed[9].err.type, 'SecondaryBridgeError', 'nama kelas error tetap terbaca di log');
  assert.strictEqual(parsed[9].err.reason, 'ACCOUNT_MISMATCH');
  assert.ok(!('type' in parsed[0].err) || parsed[0].err.type !== 'Object', 'error axios ringkas tidak diberi type "Object"');
  assert.strictEqual(parsed[0].err.name, 'AxiosError');
  assert.strictEqual(parsed[10].traceId, 'trace-1');
  assert.strictEqual(parsed[10].senderId, '[REDACTED]', 'redaksi PII lama tetap jalan');
  assert.strictEqual(parsed[10].err.status, 400);
  assert.ok(parsed[11].msg.includes('bot<redacted>'));

  // Logger default produksi tetap punya bentuk API yang sama.
  for (const m of ['info', 'warn', 'error', 'debug', 'fatal']) {
    assert.strictEqual(typeof loggerMod.logger[m], 'function', `logger.${m}`);
    assert.strictEqual(typeof loggerMod.default[m], 'function', `default.${m}`);
  }
}
ok('pino sungguhan: 12 gaya pemanggilan, di dalam & luar trace — nol rahasia di keluaran');

// --------------------------------------------- 5. Caption > 1024 karakter --
const tg = await import('../src/services/telegramService.js');
const { splitCaptionForTelegram, visibleCaptionLength, TELEGRAM_CAPTION_LIMIT } = tg;
{
  assert.strictEqual(TELEGRAM_CAPTION_LIMIT, 1024);

  const short = '<b>Judul</b>\nisi pendek';
  const a = splitCaptionForTelegram(short);
  assert.deepStrictEqual(a, { caption: short, overflow: false, visibleLength: visibleCaptionLength(short), followUpTexts: [] });

  // Tag HTML tidak dihitung; entity dihitung satu karakter.
  const tagHeavy = Array.from({ length: 120 }, () => '<b>abcd</b>').join('');
  assert.ok(tagHeavy.length > 1024);
  assert.strictEqual(visibleCaptionLength(tagHeavy), 480);
  assert.strictEqual(splitCaptionForTelegram(tagHeavy).overflow, false);
  const entities = '&amp;'.repeat(300);
  assert.strictEqual(visibleCaptionLength(entities), 300);
  assert.strictEqual(splitCaptionForTelegram(entities).overflow, false);
  assert.strictEqual(visibleCaptionLength('<b>x</b>', null), 8, 'teks polos: dihitung mentah');

  // Kasus 9 Des: jawaban AI panjang sebagai caption foto.
  const longAnswer = '🎨 <b>Hasil Visual Timmy AI:</b>\n' + Array.from({ length: 40 }, (_, i) => `Paragraf ${i}: XAUUSD menjelang FOMC &amp; dot plot, volatilitas naik.`).join('\n');
  assert.ok(visibleCaptionLength(longAnswer) > 1024);
  const b = splitCaptionForTelegram(longAnswer);
  assert.strictEqual(b.overflow, true);
  assert.ok(visibleCaptionLength(b.caption) <= 1024, 'caption pendek harus muat');
  assert.ok(b.caption.includes('Hasil Visual Timmy AI:'), b.caption);
  assert.ok(!b.caption.includes('<b>'), 'tag judul dibuang agar tidak ada tag terbuka');
  assert.ok(b.caption.includes('<i>(rincian lengkap di pesan berikutnya)</i>'));
  assert.deepStrictEqual(b.followUpTexts, [longAnswer], 'teks lengkap utuh dalam satu pesan lanjutan');

  // Sangat panjang: dipecah per baris, tiap bagian di bawah batas pesan teks.
  const huge = Array.from({ length: 300 }, (_, i) => `Baris ${i} — ${'x'.repeat(30)}`).join('\n');
  const c = splitCaptionForTelegram(huge, { parseMode: null });
  assert.strictEqual(c.overflow, true);
  assert.ok(c.followUpTexts.length >= 3);
  for (const part of c.followUpTexts) assert.ok(part.length <= 4000, `bagian ${part.length} karakter`);
  assert.strictEqual(c.followUpTexts.join('\n'), huge, 'pemecahan tidak kehilangan teks');
  assert.ok(c.caption.includes('Baris 0'), 'teks polos: judul tetap baris pertama');

  // Judul sangat panjang berisi entity: pemotongan tidak membelah &amp;.
  const longTitle = `<b>${'A&amp;B '.repeat(200)}</b>\n${'isi '.repeat(400)}`;
  const d = splitCaptionForTelegram(longTitle);
  const titleLine = d.caption.split('\n')[0];
  assert.ok(/(&amp;|[^&])…?$/.test(titleLine.replace(/…$/, '')) && !/&[a-z]*$/i.test(titleLine.replace(/…$/, '')), `entity terbelah: ${titleLine.slice(-12)}`);
  assert.ok(visibleCaptionLength(d.caption) <= 1024);

  assert.strictEqual(splitCaptionForTelegram(undefined).caption, '');
  assert.strictEqual(splitCaptionForTelegram(null).overflow, false);
}
ok('splitCaptionForTelegram: hitung karakter terlihat, caption pendek + teks lanjutan, tanpa entity terbelah');

// ---------------- 6. sendTelegramPhoto/Voice dengan axios tiruan (tanpa jaringan) --
{
  const axios = (await import('axios')).default;
  const realPost = axios.post;
  const calls = [];
  let failNextPhoto = false;

  axios.post = async (url, payload) => {
    const method = url.split('/').pop();
    calls.push({ method, payload });
    if (method === 'sendPhoto' && failNextPhoto) {
      failNextPhoto = false;
      const e = makeAxiosError();
      e.response.data.description = 'Bad Request: wrong file identifier/HTTP URL specified';
      throw e;
    }
    return { data: { ok: true, result: { message_id: 1000 + calls.length } } };
  };

  try {
    const longCaption = '<b>📈 SNAPSHOT XAUUSD</b>\n' + 'Detail analisa panjang sekali. '.repeat(60);

    // Caption kepanjangan → foto (caption pendek) + 1 pesan lanjutan
    const r = await tg.sendTelegramPhoto('-1005775570342', 'https://example.invalid/chart.jpg', longCaption, { tokenOverride: FAKE_BOT_TOKEN });
    assert.strictEqual(r.success, true, JSON.stringify(r));
    assert.strictEqual(r.captionTruncated, true);
    assert.strictEqual(r.followUpSuccess, true);
    assert.strictEqual(r.followUpMessageIds.length, 1);
    assert.strictEqual(calls[0].method, 'sendPhoto');
    assert.ok(visibleCaptionLength(calls[0].payload.caption) <= 1024);
    assert.strictEqual(calls[1].method, 'sendMessage');
    assert.strictEqual(calls[1].payload.text, longCaption);
    assert.strictEqual(calls[1].payload.parse_mode, 'HTML');

    // Caption normal → satu panggilan, kontrak lama tidak berubah
    calls.length = 0;
    const r2 = await tg.sendTelegramPhoto('-1005775570342', 'https://example.invalid/chart.jpg', '<b>pendek</b>', { tokenOverride: FAKE_BOT_TOKEN });
    assert.strictEqual(r2.success, true);
    assert.strictEqual(r2.captionTruncated, false);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].payload.caption, '<b>pendek</b>');

    // Foto gagal → success false, TIDAK ada pesan lanjutan (pemanggil yang jatuh ke teks)
    calls.length = 0;
    failNextPhoto = true;
    const r3 = await tg.sendTelegramPhoto('-1005775570342', 'https://example.invalid/chart.jpg', longCaption, { tokenOverride: FAKE_BOT_TOKEN });
    assert.strictEqual(r3.success, false);
    assert.ok(r3.detail.includes('wrong file identifier'), r3.detail);
    assert.strictEqual(calls.filter((c) => c.method === 'sendMessage').length, 0);
    assertNoSecret(JSON.stringify(r3), 'hasil sendPhoto gagal');

    // Voice: caption kepanjangan → voice + lanjutan; parse_mode null tidak terkirim sebagai "null"
    calls.length = 0;
    const r4 = await tg.sendTelegramVoice('-1005775570342', 'https://example.invalid/brief.ogg', longCaption, { tokenOverride: FAKE_BOT_TOKEN });
    assert.strictEqual(r4.success, true);
    assert.strictEqual(r4.captionTruncated, true);
    assert.deepStrictEqual(calls.map((c) => c.method), ['sendVoice', 'sendMessage']);
    calls.length = 0;
    await tg.sendTelegramVoice('-1005775570342', 'https://example.invalid/brief.ogg', 'polos', { tokenOverride: FAKE_BOT_TOKEN, parseMode: null });
    assert.ok(!('parse_mode' in calls[0].payload), 'parse_mode null tidak boleh dikirim');

    // sendMessage gagal dengan error ber-token → tidak melempar, hasil tanpa rahasia
    calls.length = 0;
    axios.post = async () => { throw makeAxiosError(); };
    const r5 = await tg.sendTelegramMessage('-1005775570342', 'halo', { tokenOverride: FAKE_BOT_TOKEN });
    assert.strictEqual(r5.success, false);
    assertNoSecret(JSON.stringify(r5), 'hasil sendMessage gagal');
  } finally {
    axios.post = realPost;
  }
}
ok('sendTelegramPhoto/Voice: caption panjang → media + lanjutan; gagal → success:false; tanpa jaringan');

// --------------- 7. Balas pesan penanya (reply_parameters) & edit "⏳" jadi jawaban --
{
  const axios = (await import('axios')).default;
  const realPost = axios.post;
  const calls = [];
  let mode = 'ok';
  axios.post = async (url, payload) => {
    const method = url.split('/').pop();
    calls.push({ method, payload });
    if (mode === 'markupFail' && method === 'sendMessage' && payload.reply_markup) {
      const e = makeAxiosError();
      throw e; // BUTTON_TYPE_INVALID → fallback tanpa markup
    }
    if (mode === 'migrate' && method === 'sendMessage' && payload.chat_id === '-5000001') {
      const e = makeAxiosError();
      e.response.data = { ok: false, description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -1009000001 } };
      throw e;
    }
    if (mode === 'notModified' && method === 'editMessageText') {
      const e = makeAxiosError();
      e.response.data = { ok: false, description: 'Bad Request: message is not modified' };
      throw e;
    }
    return { data: { ok: true, result: { message_id: 777 } } };
  };

  try {
    // reply ke pesan penanya
    const r1 = await tg.sendTelegramMessage('-1005775570342', '⏳ Menyusun analisa...', { tokenOverride: FAKE_BOT_TOKEN, replyToMessageId: 55 });
    assert.strictEqual(r1.success, true);
    assert.strictEqual(r1.messageId, 777);
    assert.deepStrictEqual(calls[0].payload.reply_parameters, { message_id: 55, allow_sending_without_reply: true });

    // tanpa replyToMessageId / nilai tidak sah → field tidak dikirim
    calls.length = 0;
    await tg.sendTelegramMessage('-1005775570342', 'biasa', { tokenOverride: FAKE_BOT_TOKEN });
    await tg.sendTelegramMessage('-1005775570342', 'biasa', { tokenOverride: FAKE_BOT_TOKEN, replyToMessageId: 'abc' });
    await tg.sendTelegramMessage('-1005775570342', 'biasa', { tokenOverride: FAKE_BOT_TOKEN, replyToMessageId: 0 });
    for (const c of calls) assert.ok(!('reply_parameters' in c.payload), JSON.stringify(c.payload));

    // fallback tanpa markup tetap membalas pesan yang sama
    calls.length = 0;
    mode = 'markupFail';
    const r2 = await tg.sendTelegramMessage('-1005775570342', 'kartu', {
      tokenOverride: FAKE_BOT_TOKEN,
      replyToMessageId: 56,
      replyMarkup: { inline_keyboard: [[{ text: 'x', web_app: { url: 'https://example.invalid' } }]] }
    });
    assert.strictEqual(r2.success, true);
    assert.strictEqual(calls.length, 2);
    assert.ok(!('reply_markup' in calls[1].payload), 'retry tanpa markup');
    assert.deepStrictEqual(calls[1].payload.reply_parameters, { message_id: 56, allow_sending_without_reply: true });

    // migrasi grup → supergroup: kiriman ulang tetap membawa reply_parameters
    calls.length = 0;
    mode = 'migrate';
    const r3 = await tg.sendTelegramMessage('-5000001', 'halo', { tokenOverride: FAKE_BOT_TOKEN, replyToMessageId: 57 });
    assert.strictEqual(r3.success, true);
    assert.strictEqual(String(calls[1].payload.chat_id), '-1009000001');
    assert.deepStrictEqual(calls[1].payload.reply_parameters, { message_id: 57, allow_sending_without_reply: true });

    // edit "⏳" → jawaban akhir: HTML default, parseMode null = teks polos, replyMarkup ikut
    calls.length = 0;
    mode = 'ok';
    const e1 = await tg.editTelegramMessage('-1005775570342', 777, '<b>Jawaban</b>', { tokenOverride: FAKE_BOT_TOKEN, replyMarkup: { inline_keyboard: [] } });
    assert.strictEqual(e1.success, true);
    assert.strictEqual(calls[0].method, 'editMessageText');
    assert.strictEqual(calls[0].payload.parse_mode, 'HTML');
    assert.deepStrictEqual(calls[0].payload.reply_markup, { inline_keyboard: [] });
    assert.ok(!('disable_web_page_preview' in calls[0].payload), 'perilaku lama: preview tidak diubah bila tidak diminta');

    calls.length = 0;
    await tg.editTelegramMessage('-1005775570342', 777, 'teks **polos** dari model', { tokenOverride: FAKE_BOT_TOKEN, parseMode: null, disablePreview: true });
    assert.ok(!('parse_mode' in calls[0].payload), 'parseMode null → field tidak dikirim');
    assert.strictEqual(calls[0].payload.disable_web_page_preview, true);

    mode = 'notModified';
    const e3 = await tg.editTelegramMessage('-1005775570342', 777, 'sama', { tokenOverride: FAKE_BOT_TOKEN });
    assert.strictEqual(e3.success, true, '"message is not modified" dianggap sukses');

    mode = 'ok';
    axios.post = async () => ({ data: { ok: false, description: 'Bad Request: message to edit not found' } });
    const e4 = await tg.editTelegramMessage('-1005775570342', 999, 'x', { tokenOverride: FAKE_BOT_TOKEN });
    assert.strictEqual(e4.success, false);
    assert.ok(e4.detail.includes('not found'), e4.detail);

    assert.strictEqual(typeof tg.default.editTelegramMessage, 'function', 'edit juga tersedia di default export');
  } finally {
    axios.post = realPost;
  }
}
ok('sendTelegramMessage replyToMessageId (normal, fallback, migrasi) & editTelegramMessage parseMode/replyMarkup');

// ------------------------------------- 8. telegramService tidak lagi mencetak objek err --
{
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const src = fs.readFileSync(path.join(root, 'src/services/telegramService.js'), 'utf-8');
  // Komentar dibuang: catatan insiden boleh menyebut pola lama, kodenya tidak.
  const kode = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
  const dumps = kode.split('\n').filter((l) => /logger\.\w+\(\{\s*(err|fbErr|handlerErr)\s*[,}]/.test(l));
  assert.deepStrictEqual(dumps, [], `masih ada log yang mencetak objek error utuh:\n${dumps.join('\n')}`);
}
ok('telegramService: tidak ada lagi logger.*({ err, ... }) yang mencetak objek error utuh');

console.log(`\n${passed} uji lulus`);
