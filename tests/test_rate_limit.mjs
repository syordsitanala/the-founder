/** Uji pembatas laju — murni in-process, tanpa server. */
import assert from 'assert';
import { createRateLimit } from '../src/middlewares/rateLimit.js';

const mkReq = (ip, headers = {}) => ({
  ip,
  get: (h) => headers[h.toLowerCase()] || undefined,
  socket: { remoteAddress: ip }
});
const mkRes = () => {
  const res = { statusCode: null, body: null, headers: {} };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const run = (mw, req) => {
  const res = mkRes();
  let nexted = false;
  mw(req, res, () => { nexted = true; });
  return { res, nexted };
};

let passed = 0;
const ok = (n) => { console.log(`  ok  ${n}`); passed++; };

const limit = createRateLimit({ windowMs: 1000, max: 3, name: 'uji' });

// 1. Tiga permintaan pertama lolos, keempat ditolak
for (let i = 0; i < 3; i++) {
  assert.strictEqual(run(limit, mkReq('1.1.1.1')).nexted, true, `permintaan ${i + 1} harus lolos`);
}
const blocked = run(limit, mkReq('1.1.1.1'));
assert.strictEqual(blocked.nexted, false);
assert.strictEqual(blocked.res.statusCode, 429);
assert.strictEqual(blocked.res.body.errorCode, 'RATE_LIMITED');
assert.ok(blocked.res.headers['Retry-After']);
ok('batas ditegakkan per alamat, balasan 429 + Retry-After');

// 2. Alamat lain punya jatah sendiri
assert.strictEqual(run(limit, mkReq('2.2.2.2')).nexted, true);
ok('jatah terpisah per alamat');

// 3. X-Forwarded-For dipakai (entri pertama), bukan req.ip
const limitFwd = createRateLimit({ windowMs: 1000, max: 1, name: 'uji-fwd' });
assert.strictEqual(run(limitFwd, mkReq('10.0.0.1', { 'x-forwarded-for': '9.9.9.9, 10.0.0.1' })).nexted, true);
assert.strictEqual(run(limitFwd, mkReq('10.0.0.2', { 'x-forwarded-for': '9.9.9.9, 10.0.0.2' })).nexted, false,
  'klien asli di X-Forwarded-For harus dikenali walau proxy berbeda');
ok('klien asli dibaca dari X-Forwarded-For');

// 4. Pemanggil bertoken admin tidak dibatasi
process.env.FOUNDER_ADMIN_TOKEN = 'token-uji-rahasia';
const limitAdmin = createRateLimit({ windowMs: 1000, max: 1, name: 'uji-admin' });
for (let i = 0; i < 5; i++) {
  const r = run(limitAdmin, mkReq('3.3.3.3', { 'x-founder-admin-token': 'token-uji-rahasia' }));
  assert.strictEqual(r.nexted, true, 'token admin tidak boleh kena batas');
}
assert.strictEqual(run(limitAdmin, mkReq('3.3.3.3', { 'x-founder-admin-token': 'salah' })).nexted, true);
assert.strictEqual(run(limitAdmin, mkReq('3.3.3.3', { 'x-founder-admin-token': 'salah' })).nexted, false);
ok('token admin dilewatkan, token salah tetap dibatasi');

// 5. Jendela bergeser: setelah windowMs, jatah pulih
await new Promise((r) => setTimeout(r, 1100));
assert.strictEqual(run(limit, mkReq('1.1.1.1')).nexted, true);
ok('jatah pulih setelah jendela lewat');

console.log(`\n${passed}/5 lulus`);
