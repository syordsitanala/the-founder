/**
 * ============================================================================
 * signalPresentationService.js — Telegram UX & Closed-Recipe Guard (Phase 2)
 * ============================================================================
 * Pure presentation layer split cleanly out of `goldSignalService.js`.
 * Zero strategy alpha logic, zero indicator math, zero broker execution.
 *
 * Responsibilities:
 *   • Closed-recipe confidentiality guard (`findRecipeLeak`, `RECIPE_TERMS`)
 *   • Channel Signal Card HTML formatter (`formatSignalCard`)
 *   • Live TP1/TP2/TP3 Milestone Notification formatter (`formatTpHitNotification`)
 * ============================================================================
 */

import {
  getSymbolSpec,
  formatPrice,
  formatDistance
} from '../config/symbolSpecs.js';

const DEFAULT_TP_MULTIPLIERS = Object.freeze([0.8, 1.8, 3.0]);

export const RECIPE_TERMS = Object.freeze([
  /\brsi\b/i,
  /\badx\b/i,
  /\batr\b/i,
  /\bema\b/i,
  /\bsma\b/i,
  /\bfvg\b/i,
  /\brvol\b/i,
  /\bvwap\b/i,
  /\bchop(piness)?\b/i,
  /\bbos\b/i,
  /\bchoch\b/i,
  /\bma\s?-?\s?(50|100|200)\b/i,
  /moving\s+average/i,
  /fibonacci/i,
  /\bfib\b/i,
  /golden\s+pocket/i,
  /order\s+block/i,
  /fair\s+value\s+gap/i,
  /liquidity\s+sweep/i,
  /stop\s+hunt/i,
  /killzone/i,
  /candlestick/i,
  /divergen/i,
  /smart\s+money/i,
  /\bskor\b/i,
  /\bscore\b/i,
  /\bretrace(ment)?\b/i,
  /\bswing\s+(high|low)\b/i
]);

export function findRecipeLeak(text) {
  if (!text) return [];
  const found = [];
  for (const re of RECIPE_TERMS) {
    const m = String(text).match(re);
    if (m) found.push(m[0]);
  }
  return found;
}

export function formatSignalCard(plan, meta = {}) {
  const { livePrice = null, waktu = '', dataLive = true } = meta;
  const spec = getSymbolSpec(plan?.symbol || 'XAUUSD');
  const isBuy = plan.direction === 'BUY';
  const emoji = isBuy ? '🟢' : '🔴';
  const arah = isBuy ? 'BUY' : 'SELL';
  const p = (v) => formatPrice(v, spec.symbol);

  const riskText = plan.riskLabel || formatDistance(plan.riskUsd, spec.symbol);
  const trailText = plan.trailing?.stepLabel || formatDistance(plan.trailing?.stepUsd, spec.symbol);

  const peringatan = dataLive
    ? ''
    : '\n🚨 <b>HARGA BUKAN DARI FEED LIVE</b> — jangan dipakai eksekusi.\n';

  const tpLines = plan.takeProfits
    .map((tp) => `🎯 <b>${tp.level}</b>  <code>${p(tp.price)}</code>  <i>(${tp.riskReward})</i>`)
    .join('\n');

  const headerLine = `${emoji} <b>${spec.badgeEmoji} ${spec.categoryLabel} • SINYAL ${arah} ${spec.symbol}</b>`;

  return `
${headerLine}
<i>Terkonfirmasi di seluruh timeframe pantauan</i>${peringatan}
━━━━━━━━━━━━━━━━━━━━
${waktu ? `🕐 ${waktu}\n` : ''}${livePrice ? `💰 Harga saat ini: <code>${p(livePrice)}</code>\n` : ''}
📍 <b>Entry</b>  <code>${p(plan.entry)}</code>
🛡 <b>Stop Loss</b>  <code>${p(plan.stopLoss)}</code>  <i>(risiko ${riskText})</i>

${tpLines}
━━━━━━━━━━━━━━━━━━━━
🔐 <b>Breakeven</b>
Saat harga menyentuh <code>${p(plan.breakeven.triggerPrice)}</code>, geser stop loss ke <code>${p(plan.breakeven.moveStopTo)}</code>. Mulai titik itu posisi tidak lagi bisa rugi.

📈 <b>Trailing profit</b>
Setelah <code>${p(plan.trailing.startPrice)}</code>, kunci stop loss minimal di <code>${p(plan.takeProfits[0].price)}</code> (TP1) lalu ikuti harga dengan jarak <code>${trailText}</code>.
━━━━━━━━━━━━━━━━━━━━
⚠️ Setup batal bila harga menembus <code>${p(plan.invalidation)}</code>.
<i>Bukan nasihat keuangan. Risiko ditanggung masing-masing.</i>
`.trim();
}

export function formatTpHitNotification(signal, tpLevel = 1) {
  const spec = getSymbolSpec(signal?.symbol || 'XAUUSD');
  const direction = signal?.direction || 'BUY';
  const entry = Number(signal?.entry || 0);
  const stop = Number(signal?.stopLoss || 0);
  const risk = Math.abs(entry - stop);
  const isBuy = direction === 'BUY';

  const tps = Array.isArray(signal?.takeProfits) ? signal.takeProfits : [];
  const tpObj = tps[tpLevel - 1];
  const rMult = Number(tpObj?.rMultiple ?? spec.tpMultipliers?.[tpLevel - 1] ?? DEFAULT_TP_MULTIPLIERS[tpLevel - 1] ?? tpLevel);
  const fallbackTpPrice = risk > 0
    ? (isBuy ? entry + risk * rMult : entry - risk * rMult)
    : entry;
  const tpPrice = Number.isFinite(Number(tpObj?.price)) ? Number(tpObj.price) : fallbackTpPrice;

  const r1Mult = Number(tps[0]?.rMultiple ?? spec.tpMultipliers?.[0] ?? DEFAULT_TP_MULTIPLIERS[0] ?? 0.8);
  const fallbackTp1Price = risk > 0
    ? (isBuy ? entry + risk * r1Mult : entry - risk * r1Mult)
    : entry;
  const tp1Price = Number.isFinite(Number(tps[0]?.price)) ? Number(tps[0].price) : fallbackTp1Price;

  const pMoney = (v) => formatPrice(v, spec.symbol, { withCurrency: true });
  const badgePrefix = !spec.isGold ? `${spec.badgeEmoji} <b>${spec.symbol}</b> — ` : '';
  const rLabel = `+${Number(rMult).toFixed(1)}R`;

  if (tpLevel >= 3) {
    return [
      `🏆 <b>FULL TARGET TP3 TERCAPAI (${rLabel})!</b>`,
      `Sinyal <b>${direction} • ${spec.symbol}</b> sukses menyentuh target puncak <code>${pMoney(tpPrice)}</code> (dari Entry <code>${pMoney(entry)}</code>).`,
      `Seluruh rangkaian target selesai dengan profit maksimal!`
    ].join('\n');
  }

  if (tpLevel === 2) {
    return [
      `🔥 <b>TP2 TERCAPAI (${pMoney(tpPrice)} / ${rLabel})</b>`,
      `Sinyal <b>${direction} • ${spec.symbol}</b> terus melaju! Silakan amankan profit lapis kedua & naikkan pengaman Stop Loss ke level TP1 (<code>${pMoney(tp1Price)}</code>) untuk mengunci profit berlapis menuju TP3.`
    ].join('\n');
  }

  return [
    `🎯 ${badgePrefix}<b>TP1 TERCAPAI (${pMoney(tpPrice)})</b> — Silakan amankan profit sebagian & geser Stop Loss ke Entry (<code>${pMoney(entry)}</code> / Breakeven). Posisi sekarang 100% bebas risiko!`
  ].join('\n');
}

export default Object.freeze({
  RECIPE_TERMS,
  findRecipeLeak,
  formatSignalCard,
  formatTpHitNotification
});
