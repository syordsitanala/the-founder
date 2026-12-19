// Membangun scripts/vps_update_bridge_history.ps1 dari template + scripts/mt5_bridge.py.
// Berkas disematkan sebagai base64 + SHA256; hasilnya wajib ASCII murni (PowerShell 5.1).
//   node scripts/build_vps_update_bridge_history.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(root, 'scripts', 'mt5_bridge.py'));
const template = readFileSync(path.join(root, 'scripts', 'vps_update_bridge_history.template.ps1'), 'utf8');

const placeholder = '# @@EMBEDDED_FILE@@';
if (!template.includes(placeholder)) throw new Error('placeholder tidak ada di template');

const sha = createHash('sha256').update(src).digest('hex');
const block = [
  "$FILE_NAME = 'mt5_bridge.py'",
  `$FILE_SHA = '${sha}'`,
  `$FILE_B64 = '${src.toString('base64')}'`
].join('\n');
const out = template.replace(placeholder, block).replace(/\r?\n/g, '\r\n');

const bad = [...out].findIndex((ch) => ch.charCodeAt(0) > 0x7e && ch !== '\r' && ch !== '\n');
if (bad >= 0) throw new Error(`karakter non-ASCII di posisi ${bad}: ${JSON.stringify(out.slice(bad - 20, bad + 20))}`);

const dest = path.join(root, 'scripts', 'vps_update_bridge_history.ps1');
writeFileSync(dest, out, 'ascii');
console.log(`OK ${dest}`);
console.log(`   mt5_bridge.py ${src.length} byte, SHA256 ${sha}`);
console.log(`   skrip ${out.length} byte`);
