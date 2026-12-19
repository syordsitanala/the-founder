/**
 * test_manual_order_tutorial.mjs — tutorial /o (ketik /o tanpa argumen).
 *   node tests/test_manual_order_tutorial.mjs
 * Setiap contoh di tutorial harus lolos parser /o yang asli dan sah
 * terhadap harga live yang dipakai untuk menyusunnya.
 */
import assert from 'node:assert/strict';

const { buildOrderTutorial, tutorialExamples } = await import('../src/services/manualOrderCard.js');
const { parseOrderCommand, parseEditCommand } = await import('../src/services/manualOrderParser.js');

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log(`  ✅ ${name}`);
}

const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const codes = (html) => [...html.matchAll(/<code>([\s\S]*?)<\/code>/g)].map((m) => unescape(m[1]));
const orderCommands = (html) => codes(html).filter((c) => /^\/o\s+xau\s/.test(c));
const visibleLength = (html) => unescape(html.replace(/<[^>]+>/g, '')).length;

const BID = 3785.05;
const ASK = 3785.32;
const html = buildOrderTutorial({ accountLabel: '#39362052', dryRun: true, bid: BID, ask: ASK, targetRiskPct: 0.6, maxRiskPct: 1 });

ok('judul, akun, mode DRY-RUN, harga live, plafon risiko dari konfigurasi', () => {
  assert.match(html, /CARA OPEN POSISI · akun #39362052/);
  assert.match(html, /Mode DRY-RUN/);
  assert.match(html, /XAUUSD sekarang 3785\.05 \/ 3785\.32/);
  assert.match(html, /target risiko 0\.60% equity, maksimal 1\.00%/);
});

ok('contoh dihitung dari harga live (dasar 3785)', () => {
  const cmds = orderCommands(html);
  for (const expected of [
    '/o xau sell limit 3805 sl 3810 tp 3775',
    '/o xau buy limit 3765 sl 3760 tp 3795',
    '/o xau buy stop 3800 sl 3795 tp 3830',
    '/o xau sell stop 3770 sl 3775 tp 3740',
    '/o xau buy now sl 3780 tp 3810',
    '/o xau 3805 sl 3810 tp 3775'
  ]) assert.ok(cmds.includes(expected), expected);
});

ok('setiap contoh lolos parser /o dan sah terhadap Bid/Ask live', () => {
  for (const c of orderCommands(html)) {
    const parsed = parseOrderCommand(c.replace(/^\/o\s+/, ''));
    assert.equal(parsed.ok, true, `${c}: ${parsed.errors.join('; ')}`);
    const it = parsed.intent;
    assert.equal(it.symbol, 'XAUUSD');
    if (it.kind === 'MARKET') {
      if (it.side === 'BUY') assert.ok(it.sl < BID && it.tp > ASK, c);
      else assert.ok(it.sl > ASK && it.tp < BID, c);
      continue;
    }
    // Tipe tertulis: limit/stop harus di sisi yang benar terhadap harga live.
    if (it.kind === 'LIMIT' && it.side === 'SELL') assert.ok(it.entry > BID, c);
    if (it.kind === 'LIMIT' && it.side === 'BUY') assert.ok(it.entry < ASK, c);
    if (it.kind === 'STOP' && it.side === 'BUY') assert.ok(it.entry > ASK, c);
    if (it.kind === 'STOP' && it.side === 'SELL') assert.ok(it.entry < BID, c);
    // SL 5 poin = ±$50 per 0.10 lot ≈ 0.5% dari $10.000: di bawah target 0.60%.
    assert.ok(Math.abs(it.entry - it.sl) <= 5, `${c}: SL terlalu jauh untuk lot minimum`);
  }
});

ok('contoh edit lewat reply ke kartu lolos parser edit', () => {
  const edits = codes(html).filter((c) => /^(sl|tp|lot|now)\b/.test(c));
  assert.ok(edits.length >= 4, `contoh edit ${edits.length}`);
  for (const e of edits) assert.equal(parseEditCommand(e, 'XAUUSD').ok, true, e);
});

ok('opsi yang dijelaskan dikenali parser (r0.5, $50, lot 0.2, gtc)', () => {
  const p = parseOrderCommand('xau sell limit 3805 sl 3810 tp 3775 r0.5 gtc');
  assert.equal(p.intent.riskPct, 0.5);
  assert.equal(p.intent.expiry, 'GTC');
  assert.equal(parseOrderCommand('xau sell limit 3805 sl 3810 $50').intent.riskUsd, 50);
  assert.equal(parseOrderCommand('xau sell limit 3805 sl 3810 lot 0.2').intent.lot, 0.2);
});

ok('tanpa harga live: angka bulat + catatan "sesuaikan", tidak mengaku harga pasar', () => {
  const fallback = buildOrderTutorial({ accountLabel: '#39362052', dryRun: true });
  assert.match(fallback, /sesuaikan dengan harga XAUUSD saat ini/);
  assert.doesNotMatch(fallback, /XAUUSD sekarang/);
  assert.ok(orderCommands(fallback).includes('/o xau sell limit 3820 sl 3825 tp 3790'));
  for (const c of orderCommands(fallback)) assert.equal(parseOrderCommand(c.replace(/^\/o\s+/, '')).ok, true, c);
});

ok('mode LIVE ditandai jelas', () => {
  const liveHtml = buildOrderTutorial({ accountLabel: '#39362052', dryRun: false, bid: BID, ask: ASK });
  assert.match(liveHtml, /Mode LIVE:/);
  assert.doesNotMatch(liveHtml, /DRY-RUN/);
});

ok('muat dalam satu pesan Telegram & tag HTML seimbang', () => {
  assert.ok(visibleLength(html) < 4096, `panjang ${visibleLength(html)}`);
  for (const tag of ['b', 'i', 'code']) {
    assert.equal((html.match(new RegExp(`<${tag}>`, 'g')) || []).length, (html.match(new RegExp(`</${tag}>`, 'g')) || []).length, tag);
  }
});

ok('tutorialExamples konsisten untuk harga lain (mis. 2650)', () => {
  const ex = tutorialExamples(2650);
  assert.deepEqual(ex.sellLimit, { e: 2670, sl: 2675, tp: 2640 });
  assert.deepEqual(ex.buyNow, { sl: 2645, tp: 2675 });
});

console.log(`\n✅ ${passed} uji lulus`);
