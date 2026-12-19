/**
 * Uji format pesan Telegram — murni in-process, tidak mengirim apa pun.
 *
 * Yang dijaga di sini: saat data akun belum ada atau bridge MT5 mati, pesan
 * yang tersiar ke Telegram tidak boleh (a) crash, (b) menampilkan $0.00
 * seolah saldo nol, atau (c) memunculkan angka cadangan yang pernah
 * ter-hardcode di kode.
 *
 * Jalankan: node tests/test_telegram_formatters.mjs
 */
import assert from 'assert';
import { formatDailyPnlReport, formatRiskAlert } from '../src/services/notificationService.js';

let passed = 0;
const ok = (n) => { console.log(`  ok  ${n}`); passed++; };

// Angka yang dulu muncul sebagai nilai cadangan di jalur Telegram.
const ANGKA_KARANGAN = ['97.58', '97.6', '52,362.41', '52,461.95', '57,287.93',
  '23,885.63', '24,429.11', '28,032.84', '52,400', '0.82%'];

const akunKosong = {
  login: '39353843',
  server: 'TriveInvest-MT5-Live',
  broker: 'Trive Invest',
  balance: null, equity: null, netProfit: null, winRate: null,
  marginLevelPercent: null, freeMargin: null,
  isLiveBridge: false, status: 'BRIDGE_UNREACHABLE',
  liveDataError: 'connect ETIMEDOUT 43.128.110.55:8000'
};

// 1. Rapor harian dengan data kosong -------------------------------------
const rep = formatDailyPnlReport(akunKosong);
assert.ok(rep.html && rep.plain, 'rapor harian tidak boleh kosong');
ok('rapor harian tidak crash saat seluruh angka null');

for (const angka of ANGKA_KARANGAN) {
  assert.ok(!rep.html.includes(angka), `rapor harian masih memuat angka karangan ${angka}`);
}
ok('rapor harian bebas angka karangan');

assert.ok(!/\$0\.00/.test(rep.html), 'nilai tak diketahui tidak boleh jadi $0.00');
assert.ok(rep.html.includes('—'), 'nilai tak diketahui harus ditulis "—"');
ok('nilai tak diketahui ditulis "—", bukan $0.00');

assert.ok(/tidak terjangkau/i.test(rep.html), 'rapor harus menyebut bridge tidak terjangkau');
assert.ok(rep.html.includes('43.128.110.55'), 'sebab spesifik harus ikut tersiar');
ok('rapor menyebut sebab spesifik saat bridge mati');

assert.ok(!/Aman Terkendali/i.test(rep.html), 'klaim drawdown tanpa pengukuran harus hilang');
ok('tidak ada lagi klaim "Drawdown Aman Terkendali" tanpa data');

// 2. Rapor harian dengan data nyata --------------------------------------
const akunHidup = {
  ...akunKosong,
  balance: 10000, equity: 10125.5, netProfit: 125.5, winRate: 66.666,
  marginLevelPercent: 1540.25, freeMargin: 9800,
  isLiveBridge: true, status: 'CONNECTED', liveDataError: null
};
const repHidup = formatDailyPnlReport(akunHidup);
assert.ok(repHidup.html.includes('$10,000.00'), 'balance nyata harus tampil');
assert.ok(repHidup.html.includes('+$125.50'), 'profit positif harus bertanda +');
assert.ok(repHidup.html.includes('66.67%'), 'win rate nyata harus dibulatkan 2 desimal');
assert.ok(repHidup.html.includes('1540.3%'), 'margin level nyata harus tampil');
assert.ok(!/tidak terjangkau/i.test(repHidup.html), 'tidak boleh ada peringatan saat bridge sehat');
ok('rapor harian menampilkan angka nyata apa adanya');

// 3. Profit negatif ------------------------------------------------------
const repRugi = formatDailyPnlReport({ ...akunHidup, netProfit: -250.75 });
assert.ok(repRugi.html.includes('-$250.75'), 'kerugian harus bertanda minus');
assert.ok(repRugi.html.includes('🔴'), 'kerugian harus memakai penanda merah');
ok('kerugian ditampilkan sebagai kerugian');

// 4. Sirene risiko dengan data kosong ------------------------------------
const alert = formatRiskAlert({
  account: akunKosong,
  alertType: 'MARGIN_WARNING',
  currentValue: '95.0%',
  thresholdValue: '150%'
});
assert.ok(alert.html && alert.plain);
assert.ok(!/\$0\.00/.test(alert.html), 'sirene tidak boleh melaporkan equity $0.00');
assert.ok(alert.html.includes('—'));
ok('sirene risiko tidak mengarang equity saat data kosong');

const alertHidup = formatRiskAlert({
  account: akunHidup, alertType: 'PROP_FIRM_ALERT',
  currentValue: '-5.20%', thresholdValue: '-5%'
});
assert.ok(alertHidup.html.includes('$10,125.50'), 'equity nyata harus tampil di sirene');
ok('sirene risiko menampilkan equity nyata');

console.log(`\n${passed} uji lulus`);
