/**
 * Uji gerbang rilis sinyal emas — murni in-process, tidak menyentuh
 * jaringan, Firestore, maupun Telegram.
 *
 * Selaras dengan kontrak aktif Regime-Adaptive 2026:
 *   • Single-fetch M15 Sniper Engine (+ dukungan eksplisit multi-TF bila diminta)
 *   • Fast-Lock TP1 0.8R, TP2 1.8R, TP3 3.0R, Breakeven 0.8R, Trailing dari 1.8R
 *   • Satu sinyal per setup sampai stop atau target akhir tersentuh
 *   • Kartu channel & notifikasi tidak membocorkan resep indikator (closed-recipe)
 *
 * Jalankan: node tests/test_gold_signal_gate.mjs
 */
import assert from 'node:assert/strict';
import {
  REQUIRED_TIMEFRAMES,
  TP_MULTIPLIERS,
  evaluateConfluence,
  buildSignalPlan,
  isSetupResolved,
  decideRelease,
  findRecipeLeak,
  formatSignalCard
} from '../src/services/goldSignalService.js';
import { scoreToSignal } from '../src/utils/technicalIndicators.js';

let passed = 0;
const ok = (n) => { console.log(`  ok  ${n}`); passed++; };

/** Analisa timeframe deterministik untuk menguji gerbang. */
const tf = (timeframe, totalScore, extra = {}) => ({
  timeframe,
  totalScore,
  lastPrice: 4185.0,
  atr: 12.0,
  plan: { direction: totalScore >= 0 ? 'BUY' : 'SELL', stopLoss: totalScore >= 0 ? 4163.4 : 4206.6 },
  ...extra
});

// ============================================================
// 1. GERBANG KONFLUENSI (SINGLE-FETCH M15 CONTRACT + MULTI-TF OVERRIDE)
// ============================================================

assert.deepStrictEqual(REQUIRED_TIMEFRAMES, ['M15']);
assert.deepStrictEqual(TP_MULTIPLIERS, [0.8, 1.8, 3.0]);
ok('kontrak aktif terkunci pada single-fetch M15 dan TP [0.8R, 1.8R, 3.0R]');

// M15 >= +5 -> rilis BUY
{
  const e = evaluateConfluence([tf('M15', 5)], { symbol: 'XAUUSD' });
  assert.strictEqual(e.aligned, true);
  assert.strictEqual(e.direction, 'BUY');
}
ok('skor M15 +5 -> konfirm BUY');

// M15 <= -5 -> rilis SELL
{
  const e = evaluateConfluence([tf('M15', -5)], { symbol: 'XAUUSD' });
  assert.strictEqual(e.aligned, true);
  assert.strictEqual(e.direction, 'SELL');
}
ok('skor M15 -5 -> konfirm SELL');

// M15 kurang satu angka (+4) -> tidak rilis
{
  const e = evaluateConfluence([tf('M15', 4)], { symbol: 'XAUUSD' });
  assert.strictEqual(e.aligned, false);
  assert.strictEqual(e.reason, 'BELUM_KONFIRM');
  assert.ok(e.detail.includes('M15 +4'), 'alasan menyebut skor M15 yang belum cukup');
}
ok('skor M15 +4 (kurang 1) membatalkan rilis');

// Counter-trend terhadap HTF kuat (tanpa Liquidity Sweep) menaikkan syarat +2
{
  const e = evaluateConfluence([
    tf('M15', 6, { htfAnchor: { bias: 'BEARISH', h4Bias: 'BEARISH', htfAdx: 28, barsCount: 60 } })
  ], { symbol: 'XAUUSD', minScore: 5 });
  assert.strictEqual(e.aligned, false);
  assert.strictEqual(e.reason, 'BELUM_KONFIRM');
}
ok('melawan HTF kuat menaikkan ambang konfirmasi +2 sehingga +6 ditahan');

// Multi-TF eksplisit (bila pemanggil secara sadar meminta 3 TF) tetap menolak arah bertentangan
{
  const e = evaluateConfluence(
    [tf('M15', 8), tf('H1', 7), tf('H4', -6)],
    { requiredTimeframes: ['M15', 'H1', 'H4'] }
  );
  assert.strictEqual(e.aligned, false);
}
ok('opsi requiredTimeframes multi-TF menolak arah bertentangan');

// Skor nol -> tidak rilis
{
  assert.strictEqual(evaluateConfluence([tf('M15', 0)], { symbol: 'XAUUSD' }).aligned, false);
}
ok('skor netral tidak pernah dianggap konfirm');

// Data M15 rusak / error -> tidak menebak, tidak rilis
{
  const e = evaluateConfluence([
    { timeframe: 'M15', error: 'Data candle kosong' }
  ], { symbol: 'XAUUSD' });
  assert.strictEqual(e.aligned, false);
  assert.strictEqual(e.reason, 'DATA_TIDAK_LENGKAP');
  assert.ok(e.detail.includes('M15'), 'alasan menyebut timeframe yang gagal');
}
ok('timeframe yang datanya gagal membatalkan rilis, bukan diabaikan');

// Timeframe yang dibutuhkan tidak ada dalam array analisa
{
  const e = evaluateConfluence([{ timeframe: 'D1', totalScore: 7 }], { symbol: 'XAUUSD' });
  assert.strictEqual(e.reason, 'TIMEFRAME_HILANG');
}
ok('timeframe M15 yang hilang membatalkan rilis');

// Ambang bisa digeser
{
  const a = [tf('M15', 5)];
  assert.strictEqual(evaluateConfluence(a, { symbol: 'XAUUSD', minScore: 5 }).aligned, true);
  assert.strictEqual(evaluateConfluence(a, { symbol: 'XAUUSD', minScore: 7 }).aligned, false);
}
ok('ambang konfluensi bisa dinaikkan lewat opsi');

// Label sinyal ikut ambang ±5
{
  assert.strictEqual(scoreToSignal(5), 'STRONG BUY');
  assert.strictEqual(scoreToSignal(4), 'BUY');
  assert.strictEqual(scoreToSignal(-5), 'STRONG SELL');
  assert.strictEqual(scoreToSignal(-4), 'SELL');
}
ok('label STRONG sejalan dengan ambang rilis ±5');

// ============================================================
// 2. SATU RENCANA (SINGLE-FETCH M15, TP 0.8R / 1.8R / 3.0R)
// ============================================================

// Entry 4185, SL struktural 4165 (Risk = $20 >= 1.15 * ATR 12 = $13.80)
const analisaBuy = [tf('M15', 6, { plan: { direction: 'BUY', stopLoss: 4165.0 } })];

{
  const p = buildSignalPlan({ analyses: analisaBuy, direction: 'BUY', livePrice: 4185.0, symbol: 'XAUUSD' });
  assert.ok(p, 'rencana tersusun');
  assert.strictEqual(p.entry, 4185);
  assert.strictEqual(p.stopLoss, 4165, 'stop loss memakai struktur M15 valid');
  assert.strictEqual(p.riskUsd, 20);
  // TP1 = 4185 + 0.8*20 = 4201, TP2 = 4185 + 1.8*20 = 4221, TP3 = 4185 + 3.0*20 = 4245
  assert.deepStrictEqual(p.takeProfits.map((x) => x.price), [4201, 4221, 4245]);
  assert.deepStrictEqual(p.takeProfits.map((x) => x.rMultiple), [0.8, 1.8, 3]);
  assert.strictEqual(p.breakeven.triggerPrice, 4201, 'breakeven dipicu di TP1 (0.8R)');
  assert.strictEqual(p.breakeven.moveStopTo, 4185, 'breakeven memindahkan stop ke entry');
  assert.strictEqual(p.trailing.startPrice, 4221, 'trailing mulai setelah TP2 (1.8R)');
  assert.strictEqual(p.ratchetLock.moveStopTo, 4201, 'TP2 ratchet mengunci SL di TP1');
}
ok('rencana BUY M15: SL struktural, TP [0.8R, 1.8R, 3.0R], BE di 0.8R, trailing/ratchet di 1.8R');

{
  const analisaSell = [tf('M15', -6, { plan: { direction: 'SELL', stopLoss: 4205.0 } })];
  const p = buildSignalPlan({ analyses: analisaSell, direction: 'SELL', livePrice: 4185.0, symbol: 'XAUUSD' });
  assert.strictEqual(p.stopLoss, 4205, 'stop SELL di atas entry');
  assert.deepStrictEqual(p.takeProfits.map((x) => x.price), [4169, 4149, 4125]);
  assert.ok(p.takeProfits[0].price < p.entry, 'TP SELL berada di bawah entry');
}
ok('rencana SELL adalah cerminan rencana BUY pada [0.8R, 1.8R, 3.0R]');

// Harga sudah melewati stop struktural -> fallback ke jarak 1.8x ATR M15 (1.8 * 12 = $21.60)
{
  const p = buildSignalPlan({ analyses: analisaBuy, direction: 'BUY', livePrice: 4160.0, symbol: 'XAUUSD' });
  assert.ok(p.stopLoss < 4160, 'stop tetap di bawah entry');
  assert.strictEqual(p.stopLoss, 4138.4, 'memakai 1.8x ATR M15 (21.60) saat struktur sudah terlewati');
}
ok('stop yang sudah terlewati harga diganti buffer 1.8x ATR M15');

// Struktur rusak DAN tidak ada ATR -> menolak menyusun rencana
{
  const rusak = [{ timeframe: 'M15', totalScore: 7, lastPrice: 4185, atr: null, plan: null }];
  assert.strictEqual(
    buildSignalPlan({ analyses: rusak, direction: 'BUY', livePrice: 4185, symbol: 'XAUUSD' }),
    null,
    'tanpa dasar stop loss, rencana tidak disusun'
  );
}
ok('tanpa dasar stop loss yang jujur, rencana menolak tersusun');

// ============================================================
// 3. SATU SINYAL PER SETUP
// ============================================================

const sinyalLama = {
  direction: 'BUY',
  entry: 4185,
  stopLoss: 4165,
  takeProfits: [{ price: 4201 }, { price: 4221 }, { price: 4245 }],
  releasedAt: '2026-10-16T08:00:00.000Z'
};

const bar = (time, high, low) => ({ time, high, low });

{
  const r = isSetupResolved(sinyalLama, [bar('2026-10-16T07:30:00.000Z', 4300, 4100)]);
  assert.strictEqual(r.resolved, false, 'candle sebelum rilis diabaikan');
  assert.strictEqual(r.barsChecked, 0);
}
ok('candle sebelum waktu rilis tidak ikut menilai setup');

{
  const r = isSetupResolved(sinyalLama, [bar('2026-10-16T09:00:00.000Z', 4190, 4164)]);
  assert.strictEqual(r.resolved, true);
  assert.strictEqual(r.reason, 'STOP_TERSENTUH');
}
ok('harga menyentuh stop -> setup dinyatakan selesai');

{
  const r = isSetupResolved(sinyalLama, [bar('2026-10-16T09:00:00.000Z', 4246, 4180)]);
  assert.strictEqual(r.resolved, true);
  assert.strictEqual(r.reason, 'TARGET_TERCAPAI');
}
ok('harga mencapai target terakhir TP3 (3.0R) -> setup dinyatakan selesai');

{
  const r = isSetupResolved(sinyalLama, [bar('2026-10-16T09:00:00.000Z', 4195, 4175)]);
  assert.strictEqual(r.resolved, false);
}
ok('harga bergerak di antara stop dan target -> setup masih berjalan');

{
  const konfirm = evaluateConfluence(analisaBuy, { symbol: 'XAUUSD' });
  const diam = decideRelease(konfirm, sinyalLama, [bar('2026-10-16T09:00:00.000Z', 4195, 4175)]);
  assert.strictEqual(diam.release, false);
  assert.strictEqual(diam.reason, 'SETUP_MASIH_BERJALAN');
}
ok('konfirmasi yang bertahan tidak mengirim ulang sinyal yang sama');

{
  const konfirm = evaluateConfluence(analisaBuy, { symbol: 'XAUUSD' });
  assert.strictEqual(decideRelease(konfirm, null, []).reason, 'SETUP_BARU');
}
ok('tanpa setup sebelumnya, konfirmasi langsung dirilis');

{
  const konfirmSell = evaluateConfluence([tf('M15', -6)], { symbol: 'XAUUSD' });
  const d = decideRelease(konfirmSell, sinyalLama, [bar('2026-10-16T09:00:00.000Z', 4195, 4175)]);
  assert.strictEqual(d.release, false);
  assert.strictEqual(d.reason, 'SETUP_MASIH_BERJALAN');
  assert.ok(/konfirmasi sekarang SELL/.test(d.detail), 'pembalikan arah wajib tercatat di detail');
}
ok('arah berbalik TIDAK merilis sinyal selama setup lama belum selesai');

{
  const konfirmSell = evaluateConfluence([tf('M15', -6)], { symbol: 'XAUUSD' });
  const d = decideRelease(konfirmSell, sinyalLama, [bar('2026-10-16T09:00:00.000Z', 4190, 4164)]);
  assert.strictEqual(d.release, true);
  assert.strictEqual(d.reason, 'SETUP_SEBELUMNYA_SELESAI');
  assert.ok(/STOP_TERSENTUH/.test(d.detail));
}
ok('arah berbalik dirilis setelah setup lama menyentuh stop');

{
  const konfirm = evaluateConfluence(analisaBuy, { symbol: 'XAUUSD' });
  const d = decideRelease(konfirm, sinyalLama, [bar('2026-10-16T09:00:00.000Z', 4246, 4180)]);
  assert.strictEqual(d.release, true);
  assert.strictEqual(d.reason, 'SETUP_SEBELUMNYA_SELESAI');
}
ok('setup lama yang sudah selesai membuka jalan untuk sinyal berikutnya');

{
  const belum = evaluateConfluence([tf('M15', 4)], { symbol: 'XAUUSD' });
  assert.strictEqual(decideRelease(belum, null, []).release, false);
}
ok('tanpa konfirmasi, tidak ada rilis apa pun');

// ============================================================
// 4. RESEP TETAP TERTUTUP
// ============================================================

{
  assert.deepStrictEqual(findRecipeLeak('Harga bertahan di atas area keseimbangan.'), []);
  assert.ok(findRecipeLeak('RSI 8 menunjukkan momentum menguat.').length > 0);
  assert.ok(findRecipeLeak('Harga berada di order block H4.').length > 0);
  assert.ok(findRecipeLeak('Skor total +7 mendukung arah beli.').length > 0);
  assert.ok(findRecipeLeak('Retracement Fibonacci menahan harga.').length > 0);
}
ok('penjaga resep mengenali istilah indikator dan membiarkan narasi netral');

{
  const p = buildSignalPlan({ analyses: analisaBuy, direction: 'BUY', livePrice: 4185.0, symbol: 'XAUUSD' });
  const kartu = formatSignalCard(p, { livePrice: 4185.0, waktu: '16:00 WIB • 16/10/2026' });

  for (const wajib of ['4185.00', '4165.00', '4201.00', '4221.00', '4245.00', 'Breakeven', 'Trailing', 'Stop Loss']) {
    assert.ok(kartu.includes(wajib), `kartu memuat ${wajib}`);
  }

  assert.deepStrictEqual(
    findRecipeLeak(kartu),
    [],
    'kartu channel tidak boleh menyebut indikator mana pun'
  );
  for (const namaTf of ['M15', 'H1', 'H4']) {
    assert.ok(!kartu.includes(namaTf), `kartu tidak menyebut timeframe ${namaTf}`);
  }
}
ok('kartu channel memuat seluruh angka eksekusi [0.8R, 1.8R, 3.0R] tanpa membocorkan resep');

{
  const p = buildSignalPlan({ analyses: analisaBuy, direction: 'BUY', livePrice: 4185.0, symbol: 'XAUUSD' });
  const kartu = formatSignalCard(p, { livePrice: 4185.0, dataLive: false });
  assert.ok(kartu.includes('BUKAN DARI FEED LIVE'), 'data tidak live wajib diberi peringatan');
}
ok('sumber harga yang bukan feed live diumumkan terang-terangan');

console.log(`\n${passed} uji lulus`);
