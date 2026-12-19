/**
 * ============================================================
 * test_mt5_terminal.js — Automated Test Suite for MT5 Terminal
 * ============================================================
 */

import http from 'http';
import { getDefaultMt5Login } from '../src/config/mt5Account.js';
const ACTIVE_LOGIN = getDefaultMt5Login();

function request(options, data = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        try {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: res.headers['content-type']?.includes('application/json')
              ? JSON.parse(body)
              : body
          });
        } catch (e) {
          resolve({ statusCode: res.statusCode, headers: res.headers, body });
        }
      });
    });

    req.on('error', reject);

    if (data) {
      req.write(typeof data === 'string' ? data : JSON.stringify(data));
    }
    req.end();
  });
}

async function runTests() {
  console.log('🧪 Running MT5 Investor Terminal & Robot Testing Engine Test Suite...\n');
  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`  ✓ PASS: ${message}`);
      passed++;
    } else {
      console.error(`  ✗ FAIL: ${message}`);
      failed++;
    }
  }

  try {
    // 1. Test GET /api/tenants/founder/mt5/accounts
    console.log('[1] Menguji pengambilan daftar akun MT5...');
    const listRes = await request({
      hostname: 'localhost',
      port: 8080,
      path: '/api/tenants/founder/mt5/accounts',
      method: 'GET'
    });

    assert(listRes.statusCode === 200, 'Endpoint status 200 OK');
    assert(listRes.body.success === true, 'Response body success = true');
    assert(Array.isArray(listRes.body.accounts), 'Accounts adalah array');

    const realAcc = listRes.body.accounts.find((a) => String(a.login) === ACTIVE_LOGIN);
    assert(realAcc !== undefined, `Akun real #${ACTIVE_LOGIN} ditemukan`);
    assert(realAcc?.server === 'RoboForex-Pro', 'Server adalah RoboForex-Pro');
    assert(realAcc?.balance === 57287.93, 'Saldo asli terverifikasi $57,287.93');
    assert(realAcc?.equity >= 57200, 'Ekuitas asli terverifikasi live');
    assert(realAcc?.isRobotApplied === false, 'Akun asli belum di-apply robot (isRobotApplied = false)');
    assert(realAcc?.activeRobotTitle === 'Belum Di-apply (Akun Asli)', 'Status robot akun asli: Belum Di-apply (Akun Asli)');
    assert(Array.isArray(realAcc?.tradeHistory), 'Riwayat transaksi adalah array deals riil');

    // 2. Test default report values (0 when un-tested / no dummy data)
    console.log('\n[2] Memverifikasi data Strategy Tester default 0 (tanpa data dummy)...');
    const rep = realAcc?.report || {};
    assert(rep.bars === 0, 'Bar default: 0');
    assert(rep.ticks === 0, 'Tick default: 0');
    assert(rep.netProfit === 0, 'Total Keuntungan Bersih default: 0');
    assert(rep.grossProfit === 0, 'Keuntungan Kotor default: 0');
    assert(rep.grossLoss === 0, 'Kerugian Kotor default: 0');
    assert(rep.maxBalanceDrawdown === 0, 'Penarikan Saldo Maksimal default: 0');
    assert(rep.maxBalanceDrawdownPercent === 0, 'Penarikan Saldo Maksimal % default: 0');
    assert(rep.totalTrades === 0, 'Total Trade default: 0');
    assert(rep.profitFactor === 0, 'Faktor Keuntungan default: 0');
    assert(rep.sharpeRatio === 0, 'Rasio Sharpe default: 0');

    // 3. Test Menambah Akun MT5 Baru (Dynamic Add)
    console.log('\n[3] Menguji penambahan akun MT5 dinamis (POST /accounts)...');
    const testAccountLogin = `test_${Date.now()}`;
    const addRes = await request(
      {
        hostname: 'localhost',
        port: 8080,
        path: '/api/tenants/founder/mt5/accounts',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      },
      {
        login: testAccountLogin,
        password: 'investor_test_pwd',
        server: 'RoboForex-Demo',
        broker: 'RoboForex Ltd',
        accountType: 'DEMO',
        initialDeposit: 50000
      }
    );

    assert(addRes.statusCode === 201, 'POST Akun status 201 Created');
    assert(addRes.body.success === true, 'Berhasil menambahkan akun dinamis');
    assert(addRes.body.account?.login === testAccountLogin, 'Nomor login akun baru sesuai');

    // 4. Test Menguji Robot terhadap Akun Baru (Dynamic Robot Testing)
    console.log('\n[4] Menguji audit robot terhadap akun MT5 (POST /:login/test)...');
    const testRobotRes = await request(
      {
        hostname: 'localhost',
        port: 8080,
        path: `/api/tenants/founder/mt5/accounts/${testAccountLogin}/test`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      },
      {
        robotSlug: 'martingale-trailing'
      }
    );

    assert(testRobotRes.statusCode === 200, 'POST Audit Robot status 200 OK');
    assert(testRobotRes.body.success === true, 'Audit robot berhasil dijalankan');
    assert(testRobotRes.body.auditSummary?.status === 'VERIFIED_ROBUST', 'Status audit: VERIFIED_ROBUST');
    assert(testRobotRes.body.report?.testedRobotSlug === 'martingale-trailing', 'Robot yang diuji tersimpan');

    // 5. Test Menghapus Akun Dinamis (Dynamic Delete)
    console.log('\n[5] Menguji penghapusan akun MT5 (DELETE /:login)...');
    const delRes = await request({
      hostname: 'localhost',
      port: 8080,
      path: `/api/tenants/founder/mt5/accounts/${testAccountLogin}`,
      method: 'DELETE'
    });

    assert(delRes.statusCode === 200, 'DELETE Akun status 200 OK');
    assert(delRes.body.success === true, 'Akun berhasil dihapus');

    // 6. Test Verifikasi Kredensial Salah & Benar (Password Checking Engine)
    console.log('\n[6] Menguji pengecekan status login & validasi password di backend & UI...');
    // A. Password salah ('xxxxx')
    const verifyFailRes = await request(
      {
        hostname: 'localhost',
        port: 8080,
        path: `/api/tenants/founder/mt5/accounts/${ACTIVE_LOGIN}/verify`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      },
      { password: 'xxxxx' }
    );
    assert(verifyFailRes.body.success === false, 'Password "xxxxx" ditolak otorisasi');
    assert(verifyFailRes.body.status === 'DISCONNECTED', 'Status akun menjadi DISCONNECTED');
    assert(verifyFailRes.body.authStatus === 'INVALID_CREDENTIALS', 'AuthStatus: INVALID_CREDENTIALS');
    assert(Array.isArray(verifyFailRes.body.journalLogs), 'Journal logs terisi log kegagalan');

    // B. Perbarui dengan password valid
    const updatePassRes = await request(
      {
        hostname: 'localhost',
        port: 8080,
        path: `/api/tenants/founder/mt5/accounts/${ACTIVE_LOGIN}/credentials`,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' }
      },
      { password: process.env.MT5_PASSWORD || '', server: 'RoboForex-Pro' }
    );
    assert(updatePassRes.body.success === true, 'Password valid berhasil diotorisasi');
    assert(updatePassRes.body.status === 'CONNECTED', 'Status akun berubah menjadi CONNECTED');
    assert(updatePassRes.body.authStatus === 'AUTHORIZED', 'AuthStatus berubah menjadi AUTHORIZED');

    // C. Pastikan akun tetap dalam kondisi CONNECTED & valid
    const finalConnRes = await request(
      {
        hostname: 'localhost',
        port: 8080,
        path: `/api/tenants/founder/mt5/accounts/${ACTIVE_LOGIN}/credentials`,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' }
      },
      { password: process.env.MT5_PASSWORD || '', server: 'RoboForex-Pro' }
    );
    assert(finalConnRes.body.status === 'CONNECTED', `Akun live ${ACTIVE_LOGIN} siap terhubung (CONNECTED)`);

    // 7. Test Rute Halaman Web /founder/terminal
    console.log('\n[7] Menguji halaman web MT5 Terminal (/founder/terminal)...');
    const pageRes = await request({
      hostname: 'localhost',
      port: 8080,
      path: '/founder/terminal',
      method: 'GET'
    });

    assert(pageRes.statusCode === 200, 'Halaman /founder/terminal status 200 OK');
    assert(pageRes.body.includes('MetaTrader 5 Strategy Tester Report'), 'Mengandung judul laporan Strategy Tester MT5');
    assert(pageRes.body.includes('RoboForex-Pro'), 'Mengandung teks server RoboForex-Pro');
    assert(pageRes.body.includes(ACTIVE_LOGIN), `Mengandung nomor login ${ACTIVE_LOGIN}`);
    assert(pageRes.body.includes('journal-console'), 'Mengandung MT5 Terminal Journal Console');
    assert(pageRes.body.includes('terminal-auth-banner'), 'Mengandung banner peringatan otorisasi');
    assert(pageRes.body.includes('edit-credentials-modal'), 'Mengandung modal perbarui password');

  } catch (err) {
    console.error('Test execution failed with error:', err);
    failed++;
  }

  console.log(`\n========================================`);
  console.log(`Ringkasan Pengujian: ${passed} PASS, ${failed} FAIL`);
  console.log(`========================================\n`);

  if (failed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runTests();
