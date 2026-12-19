/**
 * ============================================================================
 * run_shadow_graduation_check.mjs — Daily Shadow Health & Phase 5 Graduation CLI
 * ============================================================================
 * Evaluates active Shadow slots (`X / 3`), Slot-1 Baseline Shadow Mirror parity,
 * and every Shadow Challenger's 5-gate Phase 5 graduation progress.
 *
 * Usage:
 *   node scripts/run_shadow_graduation_check.mjs --dry-run
 *   node scripts/run_shadow_graduation_check.mjs --registry data/evolution_registry.json --ledger data/shadow_trades_ledger.json --no-telegram
 *
 * Hard Invariants:
 *   • ZERO MT5/broker writes; ZERO automated LIVE promotions.
 *   • NEVER writes tickets or mutates registry/ledger when `--dry-run` is set.
 * ============================================================================
 */

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import admin from 'firebase-admin';

import {
  createStrategyRegistry,
  BASELINE_MIRROR_KEY
} from '../src/evolution/strategyRegistry.js';
import { createShadowLedger } from '../src/evolution/shadowModeRunner.js';
import {
  judgeShadowGraduation,
  computeBaselineMirrorParityStats,
  SHADOW_GRADUATION_THRESHOLDS,
  DEFAULT_PHASE5_TICKETS_DIR
} from '../src/evolution/shadowGraduationJudge.js';
import { evaluateShadowCandidateHealth } from '../src/evolution/shadowGuardrails.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

export function parseShadowCheckCliArgs(argv = process.argv.slice(2)) {
  const getVal = (flag, fallback) => {
    const idx = argv.indexOf(flag);
    return idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith('--') ? argv[idx + 1] : fallback;
  };
  return {
    mode: getVal('--mode', process.env.PHASE4_REGISTRY_MODE || 'file'),
    registryPath: getVal('--registry', 'data/evolution_registry.json'),
    ledgerPath: getVal('--ledger', 'data/shadow_trades_ledger.json'),
    ticketsDir: getVal('--tickets-dir', 'data/phase5_graduation_tickets'),
    dryRun: argv.includes('--dry-run'),
    noTelegram: argv.includes('--no-telegram')
  };
}

/**
 * Formats a clean Admin-Only Markdown & Telegram Daily Shadow Digest.
 */
export function formatDailyShadowGraduationDigest({
  slotUsage,
  activeShadows = [],
  mirrorParity,
  challengerReports = [],
  dryRun = false
}) {
  const lines = [
    `🧪 *DAILY SHADOW MODE HEALTH & PHASE 5 GRADUATION DIGEST*${dryRun ? ' _(DRY-RUN)_' : ''}`,
    `• Active Shadow Slots: *${slotUsage.activeTotal} / ${slotUsage.maxConcurrentShadow}* (Mirror=${slotUsage.mirrorCount}, Challengers=${slotUsage.challengerCount})`,
    ''
  ];

  lines.push('*Slot 1 — Baseline Shadow Mirror Parity:*');
  if (mirrorParity?.available) {
    lines.push(
      `• Signal Match: \`${mirrorParity.signalMatchPct}%\` (${mirrorParity.slotsCompared} slots) | Avg Fill Drift: \`${mirrorParity.meanAbsDriftR}R\` (\`${mirrorParity.meanAbsSpreadDriftPips} pips\`) | Degraded Quotes: \`${mirrorParity.degradedQuoteSharePct}%\``
    );
  } else {
    lines.push('• Status: `AWAITING_FIRST_SHADOW_BARS` (0 live-vs-shadow slots recorded yet)');
  }
  lines.push('');

  lines.push('*Active Shadow Deployment Profiles:*');
  for (const s of activeShadows) {
    const dp = s.deploymentProfile
      ? `${s.deploymentProfile.scenarioId || 'CUSTOM'} ($${s.deploymentProfile.initialEquityUsd}, ${s.deploymentProfile.minLot} lot${s.deploymentProfile.excludeSymbols?.length ? `, ex-${s.deploymentProfile.excludeSymbols.join('/')}` : ''})`
      : 'DEFAULT_NATIVE ($10,000, 0.10 lot, 11-pair)';
    lines.push(`• \`${s.strategyKey}\` [${s.isBaselineMirror ? 'MIRROR' : 'CHALLENGER'}] -> ${dp}`);
  }
  lines.push('');

  lines.push('*Challenger Phase 5 Graduation Progress:*');
  if (!challengerReports.length) {
    lines.push('• No active SHADOW Challengers staged yet (Baseline Shadow Mirror control running in Slot 1/3).');
  } else {
    for (const r of challengerReports) {
      const m = r.scorecard.shadowMetrics;
      const g5 = r.scorecard.gates.find((g) => g.name === 'OPERATIONAL_INTEGRITY');
      const violations = g5?.actual?.fatalRuntimeViolations ?? 0;
      lines.push(
        `• \`${r.strategyKey}\` -> *${r.scorecard.verdict}* (${r.scorecard.passedGates}/${r.scorecard.totalGates} gates)`
      );
      lines.push(
        `  Days: \`${m.distinctTradingDays}/${SHADOW_GRADUATION_THRESHOLDS.MIN_SHADOW_TRADING_DAYS}\` | Trades: \`${m.closedTradesCount}/${SHADOW_GRADUATION_THRESHOLDS.MIN_SHADOW_CLOSED_TRADES}\` | Net: \`${m.netR >= 0 ? '+' : ''}${m.netR}R\` | PF: \`${m.profitFactor}\` | Exp: \`${m.expectancyR}R\` | Virtual MaxDD: \`${m.maxDrawdownPct}% / ${SHADOW_GRADUATION_THRESHOLDS.MAX_SHADOW_DD_PCT}%\` | Violations: \`${violations}\``
      );
      if (r.regimeBreakdown && Object.keys(r.regimeBreakdown).length > 0) {
        const regParts = Object.entries(r.regimeBreakdown)
          .map(([regName, st]) => `${regName}:${st.trades}tr(${st.netR >= 0 ? '+' : ''}${st.netR}R)`)
          .join(', ');
        lines.push(`  Adaptive Regimes: \`${regParts}\``);
      }
      if (r.scorecard.handoffTicket) {
        lines.push(`  🎫 Phase 5 Ticket SHA: \`${r.scorecard.handoffTicket.ticketSha256.slice(0, 16)}...\` (manual Founder approval required; ZERO auto-LIVE)`);
      }
    }
  }

  lines.push('');
  lines.push('⚠️ _Phase 4 Invariant: ZERO automated LIVE promotions; explicit manual Founder approval required for Phase 5._');
  return lines.join('\n');
}

export async function runShadowGraduationCheck(cliOpts = {}) {
  const cfg = {
    mode: 'file',
    registryPath: 'data/evolution_registry.json',
    ledgerPath: 'data/shadow_trades_ledger.json',
    ticketsDir: 'data/phase5_graduation_tickets',
    dryRun: false,
    noTelegram: false,
    silent: false,
    ...cliOpts
  };
  const log = (...a) => { if (!cfg.silent) console.log(...a); };

  const regAbs = path.resolve(ROOT, cfg.registryPath);
  const ledgerAbs = path.resolve(ROOT, cfg.ledgerPath);
  const ticketsAbs = cfg.ticketsDir ? path.resolve(ROOT, cfg.ticketsDir) : DEFAULT_PHASE5_TICKETS_DIR;
  const resolvedMode = String(cfg.mode || 'file').trim().toLowerCase();

  let registry;
  let ledger;
  let regSourceLabel;
  let ledgerSourceLabel;

  if (resolvedMode === 'firestore') {
    if (!admin.apps.length) {
      admin.initializeApp({
        projectId: process.env.GOOGLE_CLOUD_PROJECT || 'terunaconnectbot-503815'
      });
    }
    registry = createStrategyRegistry({ mode: 'firestore' });
    ledger = createShadowLedger({ mode: 'firestore' });
    await registry.hydrateFromFirestoreIfNeeded();
    await ledger.hydrateFromFirestoreIfNeeded();
    regSourceLabel = `firestore://founder_strategy_registry (${process.env.GOOGLE_CLOUD_PROJECT || 'terunaconnectbot-503815'})`;
    ledgerSourceLabel = `firestore://founder_shadow_trades (${process.env.GOOGLE_CLOUD_PROJECT || 'terunaconnectbot-503815'})`;
  } else {
    registry = createStrategyRegistry({
      mode: fs.existsSync(regAbs) ? 'file' : 'memory',
      filePath: fs.existsSync(regAbs) ? regAbs : null
    });
    ledger = createShadowLedger({
      mode: fs.existsSync(ledgerAbs) ? 'file' : 'memory',
      filePath: fs.existsSync(ledgerAbs) ? ledgerAbs : null
    });
    regSourceLabel = `${path.relative(ROOT, regAbs)} (${fs.existsSync(regAbs) ? 'loaded' : 'empty/memory'})`;
    ledgerSourceLabel = `${path.relative(ROOT, ledgerAbs)} (${fs.existsSync(ledgerAbs) ? 'loaded' : 'empty/memory'})`;
  }

  const activeShadows = registry.getActiveShadowStrategies();
  const slotUsage = registry.getShadowSlotUsage();
  const allAccounts = ledger.getAllAccounts();
  const mirrorRecord = activeShadows.find((s) => s.isBaselineMirror) || registry.getStrategy(BASELINE_MIRROR_KEY);
  const mirrorAccount = mirrorRecord ? (allAccounts[mirrorRecord.strategyKey] || null) : null;
  const mirrorParity = computeBaselineMirrorParityStats(mirrorAccount);

  const challengers = activeShadows.filter((s) => !s.isBaselineMirror);
  const challengerReports = [];

  for (const ch of challengers) {
    const acc = allAccounts[ch.strategyKey] || {
      strategyKey: ch.strategyKey,
      equityUsd: ch.deploymentProfile?.initialEquityUsd || 10000,
      highWaterMarkUsd: ch.deploymentProfile?.initialEquityUsd || 10000,
      maxDrawdownPct: 0,
      closedTrades: [],
      runtimeEvents: [],
      recentLatenciesMs: []
    };

    const health = evaluateShadowCandidateHealth({
      candidateRecord: ch,
      virtualEquity: acc.equityUsd,
      virtualHighWaterMark: acc.highWaterMarkUsd,
      runtimeEvents: acc.runtimeEvents || [],
      recentLatenciesMs: acc.recentLatenciesMs || []
    });

    const scorecard = judgeShadowGraduation({
      challengerRecord: ch,
      challengerAccount: acc,
      mirrorAccount,
      ticketsDir: ticketsAbs,
      writeTicket: !cfg.dryRun
    });

    const regimeBreakdown = {};
    for (const tr of (Array.isArray(acc.closedTrades) ? acc.closedTrades : [])) {
      const regName = tr?.adaptiveRegimeSnapshot?.regime || 'UNCLASSIFIED';
      if (!regimeBreakdown[regName]) regimeBreakdown[regName] = { trades: 0, netR: 0 };
      regimeBreakdown[regName].trades++;
      regimeBreakdown[regName].netR = Math.round((regimeBreakdown[regName].netR + Number(tr.realizedR || 0)) * 100) / 100;
    }

    challengerReports.push({
      strategyKey: ch.strategyKey,
      health,
      scorecard,
      regimeBreakdown,
      lastAdaptiveRegimeBySymbol: acc.lastAdaptiveRegimeBySymbol || {}
    });
  }

  const digest = formatDailyShadowGraduationDigest({
    slotUsage,
    activeShadows,
    mirrorParity,
    challengerReports,
    dryRun: cfg.dryRun
  });

  log('================================================================================');
  log('📊 PHASE 4H — DAILY SHADOW HEALTH & PHASE 5 GRADUATION CHECK');
  log('================================================================================');
  log(`📚 Registry : ${regSourceLabel}`);
  log(`📒 Ledger   : ${ledgerSourceLabel}`);
  log(`🧪 Mode     : storage=${resolvedMode} | dryRun=${cfg.dryRun} | noTelegram=${cfg.noTelegram}\n`);
  if (!cfg.noTelegram) {
    log(digest);
  } else {
    log(`[TELEGRAM DIGEST SUPPRESSED: --no-telegram] Active Shadow=${slotUsage.activeTotal}/${slotUsage.maxConcurrentShadow} | Challengers=${challengerReports.length}`);
  }
  log('================================================================================');

  return Object.freeze({
    slotUsage,
    mirrorParity,
    challengerReports,
    digest
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const args = parseShadowCheckCliArgs(process.argv.slice(2));
  runShadowGraduationCheck(args).catch((err) => {
    console.error(`\n❌ [Shadow Graduation CLI] ${err.message}`);
    process.exit(1);
  });
}
