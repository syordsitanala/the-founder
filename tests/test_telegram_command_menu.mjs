/**
 * test_telegram_command_menu.mjs — menu "/" per tempat & peran.
 *   node tests/test_telegram_command_menu.mjs
 * Tidak memanggil Telegram (http tiruan).
 */
import assert from 'node:assert/strict';

const { buildCommandMenus, validateMenu, syncTelegramCommandMenus } = await import('../src/services/telegramCommandMenu.js');

const ENV = {
  FOUNDER_ADMIN_CHAT_ID: '-100',
  TELEGRAM_ADMIN_CHAT_ID: '777000111',
  MT5_ACC2_LOGIN: '22220002',
  MT5_ACC2_BRIDGE_URL: 'https://bridge.test/acc2',
  MT5_ACC2_BRIDGE_TOKEN: 't',
  MT5_ACC2_NOTIFY_CHAT_ID: '-400',
  MT5_ACC2_MANUAL_ALLOWED_USER_IDS: '777000111'
};

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log(`  ✅ ${name}`);
}

const menus = buildCommandMenus(ENV);
const byLabel = (prefix) => menus.find((m) => m.label.startsWith(prefix));
const names = (m) => m.commands.map((c) => c.command);

ok('semua menu sah menurut aturan Telegram', () => {
  for (const m of menus) assert.deepEqual(validateMenu(m.commands), [], m.label);
});

ok('grup biasa: tanpa perintah admin & tanpa order manual', () => {
  const g = names(byLabel('semua grup'));
  assert.ok(g.includes('stats') && g.includes('kalender') && g.includes('help'));
  for (const x of ['analisa', 'technical', 'dxy', 'o', 'orders', 'status', 'start']) assert.ok(!g.includes(x), x);
});

ok('admin semua grup (mis. admin grup investor): tambah /analisa saja', () => {
  const a = names(byLabel('admin semua grup'));
  assert.ok(a.includes('analisa'));
  for (const x of ['technical', 'dxy', 'o', 'orders']) assert.ok(!a.includes(x), x);
});

ok('grup akun kedua: anggota tanpa /o, admin dengan /o /orders /analisa', () => {
  const members = byLabel('grup akun kedua -400');
  const admins = byLabel('admin grup akun kedua -400');
  assert.deepEqual(members.scope, { type: 'chat', chat_id: '-400' });
  assert.deepEqual(admins.scope, { type: 'chat_administrators', chat_id: '-400' });
  assert.ok(!names(members).includes('o'));
  for (const x of ['o', 'orders', 'analisa']) assert.ok(names(admins).includes(x), x);
});

ok('grup admin & chat pribadi admin: menu admin lengkap tanpa perintah berbahaya', () => {
  for (const m of [byLabel('grup admin -100'), byLabel('chat pribadi admin 777000111')]) {
    for (const x of ['analisa', 'technical', 'dxy', 'status', 'pnl']) assert.ok(names(m).includes(x), `${m.label}: ${x}`);
    for (const x of ['emergency_close', 'confirm_close_all', 'add_admin', 'del_admin']) assert.ok(!names(m).includes(x), x);
  }
  assert.equal(menus.filter((m) => m.label.startsWith('chat pribadi admin')).length, 1, 'ID admin dobel digabung');
});

ok('chat pribadi umum & default: ada /start, tanpa /analisa', () => {
  for (const m of [byLabel('default'), byLabel('semua chat pribadi')]) {
    assert.ok(names(m).includes('start'));
    assert.ok(!names(m).includes('analisa'));
  }
});

ok('trader anywhere (790546203): menu chat pribadi memuat /o & /orders tanpa menu admin konsol', () => {
  const m2 = buildCommandMenus({
    ...ENV,
    MT5_ACC2_MANUAL_ALLOWED_USER_IDS: '777000111;790546203',
    MT5_ACC2_MANUAL_ANYWHERE_USER_IDS: '790546203'
  });
  const traderMenu = m2.find((x) => x.label === 'chat pribadi trader 790546203');
  assert.ok(traderMenu, 'menu trader anywhere dibuat');
  assert.deepEqual(traderMenu.scope, { type: 'chat', chat_id: '790546203' });
  assert.deepEqual(validateMenu(traderMenu.commands), []);
  const tNames = names(traderMenu);
  assert.ok(tNames.includes('o') && tNames.includes('orders'));
  for (const x of ['status', 'pnl', 'emergency_close']) assert.ok(!tNames.includes(x), x);
});

const calls = [];
const http = {
  post: async (url, body) => {
    calls.push({ url, body });
    if (body.scope.chat_id === '-400' && body.scope.type === 'chat') {
      const err = new Error('400');
      err.response = { data: { ok: false, description: 'Bad Request: chat not found' } };
      throw err;
    }
    return { data: { ok: true } };
  }
};
const results = await syncTelegramCommandMenus({ token: '123:abc', env: ENV, http });
ok('sync: satu cakupan gagal tidak menghentikan yang lain, sebabnya dilaporkan', () => {
  assert.equal(calls.length, menus.length);
  assert.ok(calls.every((c) => c.url.endsWith('/setMyCommands')));
  const bad = results.find((r) => !r.ok);
  assert.match(bad.detail, /chat not found/);
  assert.equal(results.filter((r) => r.ok).length, menus.length - 1);
});

const dry = await syncTelegramCommandMenus({ token: '', env: ENV, http: { post: () => { throw new Error('tidak boleh dipanggil'); } }, dryRun: true });
ok('dry-run tidak memanggil Telegram', () => {
  assert.ok(dry.every((r) => r.ok && r.detail === 'dry-run'));
});

console.log(`\n✅ ${passed} uji lulus`);
