/**
 * ============================================================
 * setup_portal_account.mjs — Membuat record akun MT5 + password portal
 * ============================================================
 * Dipakai sekali untuk membuka portal investor. Akun `39353843` tidak pernah
 * ada di koleksi `founder_mt5_accounts`, jadi `PUT .../credentials` saja akan
 * gagal — endpoint itu hanya memperbarui record yang sudah ada.
 *
 * JALANKAN SETELAH deploy (docs/DEPLOY.md), supaya password tersimpan sebagai hash scrypt.
 * Pada revisi lama, password akan tersimpan sebagai plaintext.
 *
 * Pemakaian, dari root repo:
 *
 *     node scripts/setup_portal_account.mjs
 *
 * Password dibaca dari prompt (tidak gema, tidak masuk riwayat shell) atau
 * dari env var PORTAL_PASSWORD. Tidak pernah dicetak balik.
 *
 * Opsi:
 *     --login 39353843        nomor akun (default: MT5_LOGIN di .env)
 *     --url https://...       base URL layanan (default: dari .env)
 *     --dry-run               tampilkan rencana, jangan kirim apa pun
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

// ---------------------------------------------------------------- argumen --
const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const DRY_RUN = argv.includes('--dry-run');

// ------------------------------------------------------------------- .env --
function readEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) {
    throw new Error('.env tidak ditemukan. Jalankan dari root repo the-founder.');
  }
  const out = {};
  for (const line of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

const env = readEnv();

// --url=<URL layanan> untuk memakai URL Cloud Run tertentu. Tanpa itu dipakai
// PUBLIC_URL dari .env, lalu domain The Founder. Situs The Founder tidak lagi
// di belakang login-gate (LOGIN_GATE_HOSTS kosong), dan rute yang dipanggil
// skrip ini dijaga token admin, bukan oleh host.
const BASE_URL = (flag('url')
  || env.PUBLIC_URL
  || 'https://founder.syordsitanala.com').replace(/\/+$/, '');
const LOGIN = flag('login') || env.MT5_LOGIN;
const SERVER = env.MT5_SERVER || '';
const BROKER = env.MT5_BROKER || '';
const ADMIN_TOKEN = env.FOUNDER_ADMIN_TOKEN;

function fail(msg) {
  console.error(`\n[GAGAL] ${msg}\n`);
  process.exit(1);
}

if (!LOGIN) fail('Nomor login tidak diketahui. Isi MT5_LOGIN di .env atau pakai --login.');
if (!ADMIN_TOKEN) fail('FOUNDER_ADMIN_TOKEN tidak ada di .env — tanpa itu rute admin menolak.');

// -------------------------------------------------------------- password --
async function askPassword() {
  if (process.env.PORTAL_PASSWORD) return process.env.PORTAL_PASSWORD;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const answer = await new Promise((resolve) => {
    process.stdout.write(`Password portal untuk akun #${LOGIN} (tidak ditampilkan): `);
    const stdin = process.stdin;
    const onData = (char) => {
      const s = String(char);
      if (s === '\n' || s === '\r' || s === '\u0004') {
        stdin.removeListener('data', onData);
      } else {
        // Timpa ketikan supaya tidak tampil di layar maupun di rekaman sesi.
        readline.moveCursor(process.stdout, -1, 0);
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
    rl.question('', (value) => {
      rl.close();
      process.stdout.write('\n');
      resolve(value);
    });
  });
  return answer;
}

// ------------------------------------------------------------------ utama --
async function main() {
  console.log('=== Membuka portal investor ===');
  console.log(`  Layanan : ${BASE_URL}`);
  console.log(`  Akun    : #${LOGIN}${SERVER ? ` @ ${SERVER}` : ''}${BROKER ? ` (${BROKER})` : ''}`);

  const password = (await askPassword()).trim();
  if (password.length < 8) fail('Password portal minimal 8 karakter.');

  if (DRY_RUN) {
    console.log('\n[DRY RUN] Akan mengirim:');
    console.log(`  POST ${BASE_URL}/api/founder/mt5/accounts`);
    console.log(`       { login: "${LOGIN}", server: "${SERVER}", broker: "${BROKER}", password: "***" }`);
    console.log('  lalu menguji /api/founder/portal/auth dengan password salah dan benar.');
    return;
  }

  const adminHeaders = {
    'Content-Type': 'application/json',
    'x-founder-admin-token': ADMIN_TOKEN
  };

  // 1. Buat record akun --------------------------------------------------
  console.log('\n[1/3] Membuat record akun...');
  const createRes = await fetch(`${BASE_URL}/api/founder/mt5/accounts`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ login: LOGIN, server: SERVER, broker: BROKER, password })
  });
  const createBody = await createRes.json().catch(() => ({}));

  if (!createRes.ok) {
    fail(`POST /mt5/accounts -> HTTP ${createRes.status}: ${createBody.error || JSON.stringify(createBody)}`);
  }

  const saved = createBody.account || {};
  if (saved.password || saved.passwordHash) {
    console.warn('[PERINGATAN] Respons masih memuat kolom kredensial — revisi lama belum tergantikan?');
  }
  console.log(`        OK — ${createBody.message || 'tersimpan'}`);
  console.log(`        portalPasswordSet: ${saved.portalPasswordSet}`);

  // 2. Password salah harus ditolak -------------------------------------
  console.log('\n[2/3] Menguji password salah (harus 401)...');
  const wrongRes = await fetch(`${BASE_URL}/api/founder/portal/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: LOGIN, password: `${password}-salah` })
  });
  console.log(`        HTTP ${wrongRes.status} ${wrongRes.status === 401 ? '✓' : '✗ (seharusnya 401)'}`);

  // 3. Password benar harus diterima ------------------------------------
  console.log('\n[3/3] Menguji password benar (harus 200 + cookie sesi)...');
  const okRes = await fetch(`${BASE_URL}/api/founder/portal/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: LOGIN, password })
  });
  const okBody = await okRes.json().catch(() => ({}));
  const cookie = okRes.headers.get('set-cookie') || '';
  console.log(`        HTTP ${okRes.status} ${okRes.status === 200 ? '✓' : '✗'}`);
  console.log(`        cookie sesi: ${cookie.includes('gt_portal_session') ? 'terpasang ✓' : 'TIDAK ADA ✗'}`);
  if (okBody.account) {
    console.log(`        akun: #${okBody.account.login} @ ${okBody.account.server}`);
  }

  const allGood = createRes.ok && wrongRes.status === 401 && okRes.status === 200 && cookie.includes('gt_portal_session');
  console.log(`\n=== ${allGood ? 'SELESAI — portal terbuka untuk akun ini.' : 'ADA YANG TIDAK LULUS — lihat di atas.'} ===\n`);
  if (!allGood) process.exit(1);
}

main().catch((err) => fail(err.message));
