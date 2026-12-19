/**
 * Memasang menu "/" bot sinyal TheFounderAI per tempat & peran (setMyCommands).
 * Jalankan ulang setiap kali daftar perintah berubah. Tidak butuh deploy.
 *
 *   node --env-file=.env scripts/sync_telegram_commands.mjs            # pasang
 *   node --env-file=.env scripts/sync_telegram_commands.mjs --dry-run  # lihat saja
 *
 * Token dibaca dari TELEGRAM_SIGNAL_BOT_TOKEN dan tidak pernah dicetak.
 */
import { syncTelegramCommandMenus } from '../src/services/telegramCommandMenu.js';

const token = String(process.env.TELEGRAM_SIGNAL_BOT_TOKEN || '').trim();
const dryRun = process.argv.includes('--dry-run');
if (!token && !dryRun) {
  console.error('TELEGRAM_SIGNAL_BOT_TOKEN kosong.');
  process.exit(1);
}

const results = await syncTelegramCommandMenus({ token, dryRun });
let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'OK  ' : 'GAGAL'} ${r.label}${r.commands ? ` → ${r.commands.join(' ')}` : ''}${r.detail && r.detail !== 'dry-run' ? ` (${r.detail})` : ''}`);
}
console.log(`\n${results.length - failed}/${results.length} cakupan terpasang${dryRun ? ' (dry-run)' : ''}.`);
process.exit(failed ? 1 : 0);
