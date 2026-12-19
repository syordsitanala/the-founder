/**
 * Uji unit untuk kredensial portal — tanpa Firestore, tanpa jaringan.
 * Dijalankan dari root repo terunaconnectbot.
 */
import assert from 'assert';
import {
  hashPortalPassword,
  verifyPortalPassword,
  sanitizeAccountForClient,
  validateMt5Credentials,
  MIN_PORTAL_PASSWORD_LENGTH
} from '../src/services/mt5Service.js';

let passed = 0;
const ok = (name) => { console.log(`  ok  ${name}`); passed++; };

// 1. Hash tidak pernah menyimpan nilai aslinya
const hash = await hashPortalPassword('@Demo-Portal-Pass-2026');
assert.ok(hash.startsWith('scrypt$1$'), 'format hash salah');
assert.ok(!hash.includes('Demo-Portal'), 'plaintext bocor di dalam hash');
ok('hash berformat scrypt dan tidak memuat plaintext');

// 2. Dua hash dari password sama harus berbeda (garam acak)
const hash2 = await hashPortalPassword('@Demo-Portal-Pass-2026');
assert.notStrictEqual(hash, hash2, 'garam tidak acak');
ok('garam acak: dua hash berbeda untuk password sama');

// 3. Verifikasi benar/salah
assert.strictEqual(await verifyPortalPassword(hash, '@Demo-Portal-Pass-2026'), true);
assert.strictEqual(await verifyPortalPassword(hash, '@demo-Portal-Pass-2026'), false);
assert.strictEqual(await verifyPortalPassword(hash, ''), false);
assert.strictEqual(await verifyPortalPassword('', '@Demo-Portal-Pass-2026'), false);
ok('verifikasi hash: cocok, beda huruf, kosong');

// 4. Kompatibilitas plaintext warisan
assert.strictEqual(await verifyPortalPassword('legacyPlain123', 'legacyPlain123'), true);
assert.strictEqual(await verifyPortalPassword('legacyPlain123', 'salah'), false);
ok('dokumen warisan plaintext masih bisa login');

// 5. Sanitasi membuang kredensial, menyisakan penanda
const safe = sanitizeAccountForClient({
  login: '39353843', balance: 100, password: 'not-a-real-password', passwordHash: hash
});
assert.strictEqual(safe.password, undefined);
assert.strictEqual(safe.passwordHash, undefined);
assert.strictEqual(safe.portalPasswordSet, true);
assert.strictEqual(safe.balance, 100);
assert.strictEqual(sanitizeAccountForClient({ login: '1' }).portalPasswordSet, false);
ok('sanitasi membuang password & hash, menyisakan portalPasswordSet');

// 6. Validasi password portal: tidak ada lagi log karangan
const vEmpty = validateMt5Credentials('39353843', '', 'TriveInvest-MT5-Live');
assert.strictEqual(vEmpty.isValid, false);
assert.strictEqual(vEmpty.authStatus, 'NO_PORTAL_PASSWORD');
assert.deepStrictEqual(vEmpty.logs, []);

const vShort = validateMt5Credentials('39353843', 'abc', 'TriveInvest-MT5-Live');
assert.strictEqual(vShort.isValid, false);
assert.strictEqual(vShort.authStatus, 'PORTAL_PASSWORD_TOO_SHORT');

const vGood = validateMt5Credentials('39353843', '@Demo-Portal-Pass-2026', 'TriveInvest-MT5-Live');
assert.strictEqual(vGood.isValid, true);
assert.strictEqual(vGood.status, 'UNVERIFIED', 'status koneksi tidak boleh diklaim dari sini');
assert.deepStrictEqual(vGood.logs, [], 'journal log palsu masih diproduksi');
assert.ok(MIN_PORTAL_PASSWORD_LENGTH >= 8);
ok('validasi lokal jujur: tanpa journal log, tanpa klaim CONNECTED');

console.log(`\n${passed}/6 lulus`);
