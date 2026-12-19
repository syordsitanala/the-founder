/**
 * ============================================================================
 * shadowDailyDigestService.js — Scale-to-Zero Daily Shadow Digest & Alerting
 * ============================================================================
 * Executes cleanly inside a Cloud Run HTTP cron request (`POST /cron/shadow-daily-digest`)
 * with `--min-instances 0`:
 *   1. Hydrates live Strategy Registry (`founder_strategy_registry`) & Shadow
 *      Ledger (`founder_shadow_trades`) from Firestore.
 *   2. Evaluates Slot-1 Baseline Shadow Mirror Parity and every active Shadow
 *      Challenger (`fde8d623`) via `shadowGraduationJudge.js` & `shadowGuardrails.js`.
 *   3. Sends a concise HTML Daily Shadow Digest to Founder Telegram.
 *   4. Sends an immediate high-priority Founder Telegram Alert if ANY challenger
 *      is quarantined OR passes all 5/5 graduation gates — persisting the tamper-
 *      evident `ticketSha256` ticket cleanly to Firestore (`founder_phase5_tickets`)
 *      while strictly preserving `PHASE4_LIVE_PROMOTION_FORBIDDEN` (0 auto-LIVE).
 * ============================================================================
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import admin from 'firebase-admin';

import {
  createStrategyRegistry,
  BASELINE_MIRROR_KEY
} from '../evolution/strategyRegistry.js';
import { createShadowLedger } from '../evolution/shadowModeRunner.js';
import {
  judgeShadowGraduation,
  computeBaselineMirrorParityStats,
  SHADOW_GRADUATION_THRESHOLDS,
  DEFAULT_PHASE5_TICKETS_DIR
} from '../evolution/shadowGraduationJudge.js';
import { evaluateShadowCandidateHealth } from '../evolution/shadowGuardrails.js';
import { isPhase5CanaryEnabled } from '../canary/liveCanaryRouter.js';
import * as telegramService from './telegramService.js';
import logger from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

export const PHASE5_TICKETS_COLLECTION = 'founder_phase5_tickets';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function resolveFounderTelegramChatIds(env = process.env) {
  const adminIds = String(env?.FOUNDER_ADMIN_CHAT_ID || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  if (adminIds.length > 0) return adminIds;
  const fallback = String(env?.TELEGRAM_CHAT_ID || '').trim();
  return fallback ? [fallback] : [];
}

/**
 * Persists a tamper-evident Phase 5 Founder Approval Ticket to Firestore
 * (`founder_phase5_tickets`) so it survives Cloud Run restarts / scale-to-zero.
 */
export async function persistGraduationTicketToFirestore(ticket, {
  db = null,
  collectionName = PHASE5_TICKETS_COLLECTION
} = {}) {
  if (!ticket || ticket.verdict !== 'READY_FOR_PHASE5_FOUNDER_APPROVAL' || !ticket.ticketSha256) {
    throw new Error('PHASE5_FIRESTORE_TICKET_INVALID: refusing to persist non-passing or unsigned ticket');
  }
  const firestoreDb = db || (admin.apps?.length ? admin.firestore() : null);
  if (!firestoreDb) {
    throw new Error('PHASE5_FIRESTORE_UNAVAILABLE: firebase-admin not initialized');
  }
  const safeStrategy = String(ticket.strategyId || 'strategy').replace(/[^a-zA-Z0-9._-]/g, '_');
  const docId = `${safeStrategy}_${String(ticket.ticketSha256).slice(0, 12)}`;
  const payload = {
    ...JSON.parse(JSON.stringify(ticket)),
    persistedAtUtc: new Date().toISOString(),
    storageCollection: collectionName,
    docId
  };
  await firestoreDb.collection(collectionName).doc(docId).set(payload, { merge: true });
  return Object.freeze({
    collection: collectionName,
    docId,
    ticketSha256: ticket.ticketSha256,
    strategyId: ticket.strategyId
  });
}

export function formatShadowDailyDigestHtml({
  slotUsage,
  canaryUsage,
  activeShadows = [],
  mirrorParity,
  challengerReports = [],
  enableShadowFlag = true,
  enableCanaryFlag = false,
  storageMode = 'firestore',
  dryRun = false
}) {
  const lines = [
    `🧪 <b>DAILY SHADOW GRADUATION DIGEST</b>${dryRun ? ' <i>(DRY-RUN)</i>' : ''}`,
    `• Slots: Shadow <b>${slotUsage.activeTotal}/${slotUsage.maxConcurrentShadow}</b> (Mirror=${slotUsage.mirrorCount}, Challengers=${slotUsage.challengerCount}) | Live Canary: <b>${canaryUsage.activeTotal}/${canaryUsage.maxConcurrentLiveCanary}</b>`,
    `• Flags: <code>SHADOW=${Boolean(enableShadowFlag)}</code> | <code>LIVE_CANARY=${Boolean(enableCanaryFlag)}</code> | <code>MODE=${escapeHtml(storageMode)}</code>`,
    ''
  ];

  lines.push('<b>Slot 1 — Baseline Shadow Mirror Parity</b>');
  if (mirrorParity?.available) {
    lines.push(
      `• Signal Match: <code>${mirrorParity.signalMatchPct}%</code> (${mirrorParity.slotsCompared} slots) | Fill Drift: <code>${mirrorParity.meanAbsDriftR}R</code> (<code>${mirrorParity.meanAbsSpreadDriftPips}p</code>) | Degraded: <code>${mirrorParity.degradedQuoteSharePct}%</code>`
    );
  } else {
    lines.push('• Status: <code>AWAITING_FIRST_SHADOW_BARS</code> (0 live-vs-shadow slots recorded yet)');
  }
  lines.push('');

  lines.push('<b>Challenger Incubation Progress</b>');
  if (!challengerReports.length) {
    lines.push('• No active SHADOW Challengers staged (Slot 1 Baseline Mirror only).');
  } else {
    for (const r of challengerReports) {
      const m = r.scorecard.shadowMetrics;
      const g5 = r.scorecard.gates.find((g) => g.name === 'OPERATIONAL_INTEGRITY');
      const violations = g5?.actual?.fatalRuntimeViolations ?? 0;
      const shortSha = String(r.sha256 || '').slice(0, 8);
      const profileId = r.deploymentProfile?.scenarioId || 'DEFAULT_NATIVE';
      const netSign = m.netR >= 0 ? '+' : '';
      lines.push(
        `• <code>${escapeHtml(r.strategyKey)}</code> [<code>${escapeHtml(shortSha)}</code>] (${escapeHtml(profileId)})`
      );
      lines.push(
        `  Verdict: <b>${escapeHtml(r.scorecard.verdict)}</b> (${r.scorecard.passedGates}/${r.scorecard.totalGates} gates)`
      );
      lines.push(
        `  Days: <code>${m.distinctTradingDays}/${SHADOW_GRADUATION_THRESHOLDS.MIN_SHADOW_TRADING_DAYS}</code> | Trades: <code>${m.closedTradesCount}/${SHADOW_GRADUATION_THRESHOLDS.MIN_SHADOW_CLOSED_TRADES}</code> | Net: <code>${netSign}${m.netR}R</code> | PF: <code>${m.profitFactor}</code> | Exp: <code>${m.expectancyR}R</code>`
      );
      lines.push(
        `  Virtual MaxDD: <code>${m.maxDrawdownPct}% / ${SHADOW_GRADUATION_THRESHOLDS.MAX_SHADOW_DD_PCT}%</code> | Violations: <code>${violations}</code> | Bars: <code>${r.evaluationCount || 0}</code>`
      );

      if (r.regimeBreakdown && Object.keys(r.regimeBreakdown).length > 0) {
        const regParts = Object.entries(r.regimeBreakdown)
          .map(([regName, st]) => `${regName}:${st.trades}tr(${st.netR >= 0 ? '+' : ''}${st.netR}R)`)
          .join(', ');
        lines.push(`  Adaptive Regimes (Trades): <code>${escapeHtml(regParts)}</code>`);
      } else if (r.lastAdaptiveRegimeBySymbol && Object.keys(r.lastAdaptiveRegimeBySymbol).length > 0) {
        const liveRegs = Object.entries(r.lastAdaptiveRegimeBySymbol)
          .slice(0, 4)
          .map(([sym, snap]) => `${sym}:${snap?.regime || 'N/A'}`)
          .join(', ');
        lines.push(`  Latest Adaptive Regimes: <code>${escapeHtml(liveRegs)}</code>`);
      }

      if (r.persistedTicket) {
        lines.push(
          `  🎫 Firestore Ticket: <code>${escapeHtml(r.persistedTicket.collection)}/${escapeHtml(r.persistedTicket.docId)}</code> | SHA: <code>${escapeHtml(r.persistedTicket.ticketSha256.slice(0, 16))}...</code>`
        );
      }
    }
  }

  lines.push('');
  lines.push('🛡️ <i>Governance: ZERO automated LIVE promotions. Live #39353843 stays on locked Gen-0 Baseline until explicit Founder approval.</i>');
  return lines.join('\n');
}

export function formatHighPriorityShadowAlertHtml({
  alertType,
  strategyKey,
  sha256 = '',
  detail = '',
  ticket = null,
  persistedTicket = null
}) {
  const shortSha = String(sha256 || ticket?.sourceSha256 || '').slice(0, 8);
  if (alertType === 'READY_FOR_PHASE5_FOUNDER_APPROVAL') {
    const lines = [
      '🏆 <b>HIGH-PRIORITY ALERT: PHASE 5 GRADUATION TICKET ISSUED (5/5 PASS)</b>',
      `• Challenger: <code>${escapeHtml(strategyKey)}</code> [<code>${escapeHtml(shortSha)}</code>]`,
      `• Verdict: <b>READY_FOR_PHASE5_FOUNDER_APPROVAL</b>`,
      `• Ticket SHA-256: <code>${escapeHtml(ticket?.ticketSha256 || '')}</code>`,
      ...(persistedTicket ? [`• Firestore Doc: <code>${escapeHtml(persistedTicket.collection)}/${escapeHtml(persistedTicket.docId)}</code>`] : []),
      `• Shadow Metrics: ${ticket?.shadowPerformance?.distinctTradingDays ?? 0}d | ${ticket?.shadowPerformance?.closedTrades ?? 0} trades | Net ${ticket?.shadowPerformance?.netR ?? 0}R | PF ${ticket?.shadowPerformance?.profitFactor ?? 0} | MaxDD ${ticket?.shadowPerformance?.maxDrawdownPct ?? 0}%`,
      `• Required Manual Action: Verify ticket & run <code>approve --approval-phrase APPROVE_LIVE_CANARY_${escapeHtml(shortSha)}</code>`,
      '🛡️ <i>ZERO auto-LIVE promotion performed. Account #39353843 remains on locked Gen-0 Baseline.</i>'
    ];
    return lines.join('\n');
  }

  return [
    '🚨 <b>HIGH-PRIORITY ALERT: SHADOW CHALLENGER AUTO-QUARANTINED</b>',
    `• Challenger: <code>${escapeHtml(strategyKey)}</code> [<code>${escapeHtml(shortSha)}</code>]`,
    `• Reason: <code>${escapeHtml(alertType)}</code>`,
    `• Detail: ${escapeHtml(detail)}`,
    '• Action Taken: Shadow challenger isolated & halted; live account #39353843 completely unaffected.'
  ].join('\n');
}

async function deliverToFounderChats(chatIds, htmlText, { telegramSender = null, env = process.env } = {}) {
  const sendFn = telegramSender || telegramService.sendTelegramMessage;
  const tokenOverride = env?.GOLD_REPORT_BOT_TOKEN || undefined;
  const opts = {
    parseMode: 'HTML',
    ...(tokenOverride ? { tokenOverride } : {})
  };
  const results = [];
  for (const chatId of chatIds) {
    try {
      const res = await sendFn(chatId, htmlText, opts);
      results.push({
        chatId: String(chatId),
        success: Boolean(res?.success),
        messageId: res?.messageId || null,
        detail: res?.detail || null
      });
    } catch (err) {
      results.push({
        chatId: String(chatId),
        success: false,
        messageId: null,
        detail: err?.message || String(err)
      });
    }
  }
  return results;
}

/**
 * Main scale-to-zero orchestrator invoked by `POST /cron/shadow-daily-digest`
 * (or unit tests with injected memory/mock dependencies).
 */
export async function runDailyShadowDigestAndAlerts({
  mode = null,
  registryPath = 'data/evolution_registry.json',
  ledgerPath = 'data/shadow_trades_ledger.json',
  ticketsDir = DEFAULT_PHASE5_TICKETS_DIR,
  registryOverride = null,
  ledgerOverride = null,
  dbOverride = null,
  telegramSender = null,
  chatIdsOverride = null,
  env = process.env,
  dryRun = false,
  writeLocalTickets = false
} = {}) {
  const storageMode = String(
    mode || env?.PHASE4_REGISTRY_MODE || (admin.apps?.length ? 'firestore' : 'file')
  ).trim().toLowerCase();

  let registry = registryOverride;
  let ledger = ledgerOverride;

  if (!registry || !ledger) {
    if (storageMode === 'firestore') {
      if (!admin.apps?.length && !dbOverride) {
        admin.initializeApp({
          projectId: env?.GOOGLE_CLOUD_PROJECT || 'terunaconnectbot-503815'
        });
      }
      registry = registry || createStrategyRegistry({ mode: 'firestore' });
      ledger = ledger || createShadowLedger({ mode: 'firestore' });
      await registry.hydrateFromFirestoreIfNeeded();
      await ledger.hydrateFromFirestoreIfNeeded();
    } else {
      const regAbs = path.resolve(ROOT, registryPath);
      const ledAbs = path.resolve(ROOT, ledgerPath);
      registry = registry || createStrategyRegistry({ mode: 'file', filePath: regAbs });
      ledger = ledger || createShadowLedger({ mode: 'file', filePath: ledAbs });
    }
  }

  const activeShadows = registry.getActiveShadowStrategies();
  const quarantinedStrategies = registry.listStrategies({ stateFilter: 'QUARANTINED' });
  const slotUsage = registry.getShadowSlotUsage();
  const canaryUsage = registry.getLiveCanarySlotUsage();
  const allAccounts = ledger.getAllAccounts();

  const mirrorRecord = activeShadows.find((s) => s.isBaselineMirror) || registry.getStrategy(BASELINE_MIRROR_KEY);
  const mirrorAccount = mirrorRecord ? (allAccounts[mirrorRecord.strategyKey] || null) : null;
  const mirrorParity = computeBaselineMirrorParityStats(mirrorAccount);

  const challengers = activeShadows.filter((s) => !s.isBaselineMirror);
  const challengerReports = [];
  const persistedTickets = [];
  const highPriorityAlerts = [];

  for (const ch of challengers) {
    const acc = allAccounts[ch.strategyKey] || {
      strategyKey: ch.strategyKey,
      equityUsd: ch.deploymentProfile?.initialEquityUsd || 10000,
      highWaterMarkUsd: ch.deploymentProfile?.initialEquityUsd || 10000,
      maxDrawdownPct: 0,
      evaluationCount: 0,
      closedTrades: [],
      runtimeEvents: [],
      recentLatenciesMs: [],
      lastAdaptiveRegimeBySymbol: {}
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
      ticketsDir,
      writeTicket: Boolean(writeLocalTickets && !dryRun)
    });

    const regimeBreakdown = {};
    for (const tr of (Array.isArray(acc.closedTrades) ? acc.closedTrades : [])) {
      const regName = tr?.adaptiveRegimeSnapshot?.regime || 'UNCLASSIFIED';
      if (!regimeBreakdown[regName]) regimeBreakdown[regName] = { trades: 0, netR: 0 };
      regimeBreakdown[regName].trades++;
      regimeBreakdown[regName].netR = Math.round((regimeBreakdown[regName].netR + Number(tr.realizedR || 0)) * 100) / 100;
    }

    let persistedTicket = null;
    if (scorecard.verdict === 'READY_FOR_PHASE5_FOUNDER_APPROVAL' && scorecard.handoffTicket) {
      if (!dryRun && (storageMode === 'firestore' || dbOverride)) {
        persistedTicket = await persistGraduationTicketToFirestore(scorecard.handoffTicket, {
          db: dbOverride
        });
        persistedTickets.push(persistedTicket);
      }
      highPriorityAlerts.push({
        alertType: 'READY_FOR_PHASE5_FOUNDER_APPROVAL',
        strategyKey: ch.strategyKey,
        sha256: ch.sha256,
        ticketSha256: scorecard.handoffTicket.ticketSha256,
        persistedTicket,
        html: formatHighPriorityShadowAlertHtml({
          alertType: 'READY_FOR_PHASE5_FOUNDER_APPROVAL',
          strategyKey: ch.strategyKey,
          sha256: ch.sha256,
          ticket: scorecard.handoffTicket,
          persistedTicket
        })
      });
    }

    if (acc.quarantined || health.quarantined || health.action === 'AUTO_QUARANTINE') {
      const qReason = acc.quarantineReason || health.reason || 'SHADOW_GUARDRAIL_BREACH';
      const qDetail = health.adminAlert?.detail ||
        (Array.isArray(health.violations) && health.violations.length ? health.violations.map((v) => v.detail).join(' | ') : '') ||
        `Virtual DD ${health.virtualDdPct ?? 0}% / Quarantine triggered`;
      highPriorityAlerts.push({
        alertType: qReason,
        strategyKey: ch.strategyKey,
        sha256: ch.sha256,
        detail: qDetail,
        html: formatHighPriorityShadowAlertHtml({
          alertType: qReason,
          strategyKey: ch.strategyKey,
          sha256: ch.sha256,
          detail: qDetail
        })
      });
    }

    challengerReports.push({
      strategyKey: ch.strategyKey,
      sha256: ch.sha256,
      deploymentProfile: ch.deploymentProfile || null,
      evaluationCount: Number(acc.evaluationCount || 0),
      health,
      scorecard,
      regimeBreakdown,
      lastAdaptiveRegimeBySymbol: acc.lastAdaptiveRegimeBySymbol || {},
      persistedTicket
    });
  }

  // Also alert if any recently quarantined challenger sits in QUARANTINED state
  for (const q of quarantinedStrategies) {
    if (q.isBaselineMirror) continue;
    const acc = allAccounts[q.strategyKey];
    const alreadyQueued = highPriorityAlerts.some((a) => a.strategyKey === q.strategyKey);
    if (!alreadyQueued && (acc?.quarantined || q.state === 'QUARANTINED')) {
      const qReason = acc?.quarantineReason || 'SHADOW_QUARANTINED';
      highPriorityAlerts.push({
        alertType: qReason,
        strategyKey: q.strategyKey,
        sha256: q.sha256,
        detail: q.llmFeedbackSummary || 'Challenger quarantined by Shadow Guardrails',
        html: formatHighPriorityShadowAlertHtml({
          alertType: qReason,
          strategyKey: q.strategyKey,
          sha256: q.sha256,
          detail: q.llmFeedbackSummary || 'Challenger quarantined by Shadow Guardrails'
        })
      });
    }
  }

  const enableShadowFlag = String(env?.ENABLE_PHASE4_SHADOW_MODE || 'false').trim().toLowerCase() === 'true';
  const enableCanaryFlag = isPhase5CanaryEnabled(env);

  const digestHtml = formatShadowDailyDigestHtml({
    slotUsage,
    canaryUsage,
    activeShadows,
    mirrorParity,
    challengerReports,
    enableShadowFlag,
    enableCanaryFlag,
    storageMode,
    dryRun
  });

  const chatIds = Array.isArray(chatIdsOverride)
    ? chatIdsOverride
    : resolveFounderTelegramChatIds(env);

  const telegramDelivery = {
    targetsCount: chatIds.length,
    digestSentCount: 0,
    alertsSentCount: 0,
    digestResults: [],
    alertResults: []
  };

  if (!dryRun && chatIds.length > 0) {
    const digestRes = await deliverToFounderChats(chatIds, digestHtml, { telegramSender, env });
    telegramDelivery.digestResults = digestRes;
    telegramDelivery.digestSentCount = digestRes.filter((r) => r.success).length;

    for (const al of highPriorityAlerts) {
      const aRes = await deliverToFounderChats(chatIds, al.html, { telegramSender, env });
      telegramDelivery.alertResults.push({
        alertType: al.alertType,
        strategyKey: al.strategyKey,
        results: aRes
      });
      telegramDelivery.alertsSentCount += aRes.filter((r) => r.success).length;
    }
  } else if (!dryRun && chatIds.length === 0) {
    logger.warn('[ShadowDailyDigest] No FOUNDER_ADMIN_CHAT_ID / TELEGRAM_CHAT_ID configured; digest skipped');
  }

  return Object.freeze({
    success: true,
    timestampUtc: new Date().toISOString(),
    mode: storageMode,
    dryRun: Boolean(dryRun),
    flags: {
      ENABLE_PHASE4_SHADOW_MODE: enableShadowFlag,
      ENABLE_PHASE5_LIVE_CANARY: enableCanaryFlag,
      PHASE4_REGISTRY_MODE: storageMode
    },
    slotUsage,
    canaryUsage,
    mirrorParity,
    mirrorEvaluationCount: Number(mirrorAccount?.evaluationCount || 0),
    challengers: challengerReports.map((r) => ({
      strategyKey: r.strategyKey,
      sha256: r.sha256,
      verdict: r.scorecard.verdict,
      passedGates: r.scorecard.passedGates,
      totalGates: r.scorecard.totalGates,
      evaluationCount: r.evaluationCount,
      shadowMetrics: r.scorecard.shadowMetrics,
      regimeBreakdown: r.regimeBreakdown,
      persistedTicket: r.persistedTicket
    })),
    persistedTickets,
    highPriorityAlertsCount: highPriorityAlerts.length,
    highPriorityAlerts: highPriorityAlerts.map(({ alertType, strategyKey, ticketSha256, persistedTicket }) => ({
      alertType,
      strategyKey,
      ticketSha256: ticketSha256 || null,
      persistedTicket: persistedTicket || null
    })),
    digestHtml,
    telegramDelivery
  });
}

export default Object.freeze({
  PHASE5_TICKETS_COLLECTION,
  escapeHtml,
  resolveFounderTelegramChatIds,
  persistGraduationTicketToFirestore,
  formatShadowDailyDigestHtml,
  formatHighPriorityShadowAlertHtml,
  runDailyShadowDigestAndAlerts
});
