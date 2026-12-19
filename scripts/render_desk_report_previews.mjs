/**
 * ============================================================
 * render_desk_report_previews.mjs
 * ============================================================
 * Merender 6 kartu contoh Retina (3 Gold & Nasdaq + 3 Forex) secara lokal
 * agar bisa diinspeksi visual oleh Founder sebelum diaktifkan ke produksi.
 * ============================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DESK_KEYS,
  computeDeskPerformanceSnapshot,
  formatDailyDeskCaption,
  formatWeeklyDeskCaption,
  formatCumulativeDeskCaption
} from '../src/services/deskPerformanceReportService.js';
import { renderDeskPerformanceCard } from '../src/utils/deskCardRenderer.js';

const outDir = process.argv[2] || path.resolve('public/tenants/founder/images/previews');
fs.mkdirSync(outDir, { recursive: true });

// Simulasi 1 pekan kerja riil kalender 2026 (Senin 30 Nov – Jumat 4 Des 2026) akun #39353843 ($10,000 Base)
const previewDeals = [
  // Senin 30 Nov 2026
  { ticket: 9001, time: '2026.11.30 14:30:00', symbol: 'XAUUSD.GK', volume: 0.10, profit: 218.00, commission: -2.50, swap: 0 },
  { ticket: 9002, time: '2026.11.30 16:45:00', symbol: 'GBPUSD.GK', volume: 0.40, profit: 152.00, commission: -4.00, swap: 0 },

  // Selasa 1 Des 2026
  { ticket: 9003, time: '2026.12.01 21:40:00', symbol: 'NQ20R.GK', volume: 0.10, profit: 325.00, commission: -2.00, swap: 0 },
  { ticket: 9004, time: '2026.12.01 22:15:00', symbol: 'XAUUSD.GK', volume: 0.10, profit: 142.00, commission: -2.50, swap: 0 },
  { ticket: 9005, time: '2026.12.01 18:10:00', symbol: 'EURJPY.GK', volume: 0.40, profit: 214.00, commission: -4.00, swap: 1.20 },

  // Rabu 2 Des 2026
  { ticket: 9006, time: '2026.12.02 15:50:00', symbol: 'XAUUSD.GK', volume: 0.10, profit: 186.00, commission: -2.50, swap: 0 },
  { ticket: 9007, time: '2026.12.02 17:20:00', symbol: 'USDJPY.GK', volume: 0.40, profit: 128.00, commission: -4.00, swap: 0 },

  // Kamis 3 Des 2026
  { ticket: 9008, time: '2026.12.03 21:55:00', symbol: 'NQ20R.GK', volume: 0.10, profit: 248.00, commission: -2.00, swap: 0 },
  { ticket: 9009, time: '2026.12.03 16:05:00', symbol: 'EURUSD.GK', volume: 0.40, profit: 112.00, commission: -4.00, swap: -0.60 },

  // Jumat 4 Des 2026
  { ticket: 9010, time: '2026.12.04 15:25:00', symbol: 'XAUUSD.GK', volume: 0.10, profit: 274.00, commission: -2.50, swap: 0 },
  { ticket: 9011, time: '2026.12.04 21:50:00', symbol: 'NQ20R.GK', volume: 0.10, profit: 138.00, commission: -2.00, swap: 0 },
  { ticket: 9012, time: '2026.12.04 16:40:00', symbol: 'GBPJPY.GK', volume: 0.40, profit: 196.00, commission: -4.00, swap: 0 }
];

async function main() {
  for (const desk of [DESK_KEYS.GOLD_NASDAQ, DESK_KEYS.FOREX]) {
    const snap = computeDeskPerformanceSnapshot({
      deals: previewDeals,
      desk,
      asOfDateKey: '2026-12-04',
      baseCapitalUsd: 10000,
      challengeTargetPct: 25,
      accountLogin: '39353843'
    });

    const slug = desk === DESK_KEYS.GOLD_NASDAQ ? 'gold_nasdaq' : 'forex';

    for (const kind of ['DAILY', 'WEEKLY', 'CUMULATIVE']) {
      const buf = await renderDeskPerformanceCard(kind, snap);
      const filePath = path.join(outDir, `preview_${slug}_${kind.toLowerCase()}.jpg`);
      fs.writeFileSync(filePath, buf);
      console.log(`🖼️ Saved ${filePath} (${(buf.length / 1024).toFixed(1)} KB)`);
    }

    console.log(`\n--- SAMPLE CAPTIONS [${desk}] ---`);
    console.log('[DAILY]\n' + formatDailyDeskCaption(snap) + '\n');
    console.log('[WEEKLY]\n' + formatWeeklyDeskCaption(snap) + '\n');
    console.log('[CUMULATIVE]\n' + formatCumulativeDeskCaption(snap) + '\n');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
