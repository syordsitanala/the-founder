#!/usr/bin/env node
/**
 * ============================================================================
 * run_phase5_canary_cli.mjs — Founder Manual Phase 5 Live Canary Governance CLI
 * ============================================================================
 * Auditable, fail-closed CLI for manual Founder control of Phase 5 Live Canary
 * promotions, health checks, and emergency rollbacks. ZERO auto-activation.
 *
 * Commands:
 *   node scripts/run_phase5_canary_cli.mjs status
 *   node scripts/run_phase5_canary_cli.mjs verify-ticket --ticket <path>
 *   node scripts/run_phase5_canary_cli.mjs approve --ticket <path> --approval-phrase <phrase> [--dry-run]
 *   node scripts/run_phase5_canary_cli.mjs rollback --reason <text>
 *   node scripts/run_phase5_canary_cli.mjs health-check --dry-run
 *
 * Optional path overrides (for isolated testing / dry-runs):
 *   --registry <path>    (default: data/evolution_registry.json)
 *   --state <path>       (default: data/phase5_canary_state.json)
 *   --audit-log <path>   (default: data/phase5_canary_audit_log.json)
 *   --tickets-dir <path> (default: data/phase5_graduation_tickets)
 * ============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARD_RISK_CONSTITUTION } from '../src/core/riskKernel.js';
import { createStrategyRegistry } from '../src/evolution/strategyRegistry.js';
import {
  DEFAULT_PHASE5_TICKETS_DIR,
  DEFAULT_PHASE5_AUDIT_LOG_PATH,
  verifyPhase5GraduationTicket,
  createFounderApprovalRecord,
  activatePhase5CanaryWithFounderProof
} from '../src/canary/phase5ApprovalGate.js';
import {
  DEFAULT_PHASE5_STATE_PATH,
  readCanaryState,
  initializeCanaryState,
  evaluateCanaryWatchdog,
  executeAtomicRollback,
  formatCanaryWatchdogDigest
} from '../src/canary/liveCanaryWatchdog.js';
import { isPhase5CanaryEnabled } from '../src/canary/liveCanaryRouter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const DEFAULT_REGISTRY_PATH = path.join(ROOT, 'data/evolution_registry.json');

export function parseCliArgs(argv = process.argv.slice(2)) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(tok);
    }
  }
  return {
    command: positional[0] || 'status',
    positional,
    flags
  };
}

function listAvailableTickets(ticketsDir) {
  const abs = path.resolve(ticketsDir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => path.join(abs, f));
}

export async function runPhase5CanaryCli({
  argv = process.argv.slice(2),
  env = process.env,
  silent = false
} = {}) {
  const { command, flags } = parseCliArgs(argv);
  const log = (...a) => { if (!silent) console.log(...a); };

  const registryPath = path.resolve(flags.registry || DEFAULT_REGISTRY_PATH);
  const statePath = path.resolve(flags.state || DEFAULT_PHASE5_STATE_PATH);
  const auditLogPath = path.resolve(flags['audit-log'] || DEFAULT_PHASE5_AUDIT_LOG_PATH);
  const ticketsDir = path.resolve(flags['tickets-dir'] || DEFAULT_PHASE5_TICKETS_DIR);
  const dryRun = Boolean(flags['dry-run']);

  const registry = createStrategyRegistry({ mode: 'file', filePath: registryPath });
  const enableFlag = isPhase5CanaryEnabled(env);

  if (command === 'status') {
    const shadowUsage = registry.getShadowSlotUsage();
    const shadows = registry.getActiveShadowStrategies();
    const canaryUsage = registry.getLiveCanarySlotUsage();
    const activeCanary = registry.getActiveLiveCanary();
    const canaryState = readCanaryState(statePath);
    const tickets = listAvailableTickets(ticketsDir);

    log('================================================================================');
    log('🛡️  PHASE 5 LIVE CANARY GOVERNANCE STATUS');
    log('================================================================================');
    log(`🚩 Feature Flag : ENABLE_PHASE5_LIVE_CANARY=${enableFlag} (default: false)`);
    log(`🧪 Shadow Slots : ${shadowUsage.activeTotal}/${shadowUsage.maxConcurrentShadow} (Mirror=${shadowUsage.mirrorCount}, Challengers=${shadowUsage.challengerCount})`);
    for (const s of shadows) {
      log(`   • [${s.isBaselineMirror ? 'MIRROR' : `GEN-${s.generation ?? '?'}`}] ${s.strategyKey} (SHA ${String(s.sha256 || '').slice(0, 8)}) | Profile=${s.deploymentProfile?.scenarioId || 'DEFAULT'}`);
    }
    log(`🚀 Live Canary  : ${canaryUsage.activeTotal}/${canaryUsage.maxConcurrentLiveCanary} (${activeCanary ? `${activeCanary.strategyKey} [${String(activeCanary.sha256 || '').slice(0, 8)}]` : 'NONE — 100% Locked Gen-0 Baseline'})`);
    log(`📉 Canary HWM/DD: ${canaryState ? `Status=${canaryState.status} | Equity=$${canaryState.currentCanaryEquityUsd} | HWM=$${canaryState.canaryHwmUsd} | DD=${canaryState.currentDdPct}% / Cap=${HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT}%` : `No active state file (Hard Rollback Cap=${HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT}%)`}`);
    log(`🎫 Tickets Dir  : ${path.relative(ROOT, ticketsDir)} (${tickets.length} ticket(s))`);
    for (const tp of tickets) {
      log(`   • ${path.basename(tp)}`);
    }
    log('================================================================================');

    return Object.freeze({
      command: 'status',
      exitCode: 0,
      enableFlag,
      shadowUsage,
      canaryUsage,
      activeCanary,
      canaryState,
      tickets
    });
  }

  if (command === 'verify-ticket') {
    const ticketPath = flags.ticket;
    if (!ticketPath) {
      throw new Error('CLI_USAGE_ERROR: verify-ticket requires --ticket <path>');
    }
    const verification = await verifyPhase5GraduationTicket({
      ticketPath,
      registry,
      strategyFilePath: flags['strategy-file'] || null
    });

    log('================================================================================');
    log(`🔍 PHASE 5 TICKET VERIFICATION -> ${verification.valid ? 'GO (ALL CHECKS PASS)' : 'NO-GO (REJECTED)'}`);
    log('================================================================================');
    log(`🎫 Ticket File  : ${verification.ticketPath}`);
    log(`🧬 Strategy ID  : ${verification.ticket?.strategyId || 'unknown'}`);
    for (const ck of verification.checks) {
      log(`   ${ck.passed ? '✅' : '❌'} [${ck.code}] ${ck.detail}`);
    }
    if (verification.valid) {
      log(`\n🔑 Required Manual Founder Phrase: ${verification.expectedApprovalPhrase}`);
    } else {
      log(`\n🛑 Rejection Reasons (${verification.failures.length}):`);
      for (const f of verification.failures) log(`   • ${f}`);
    }
    log('================================================================================');

    return Object.freeze({
      command: 'verify-ticket',
      exitCode: verification.valid ? 0 : 2,
      verification
    });
  }

  if (command === 'approve') {
    const ticketPath = flags.ticket;
    const approvalPhrase = flags['approval-phrase'];
    const approvedBy = String(flags['approved-by'] || 'FOUNDER');
    const initialEquityUsd = flags['initial-equity'] ? Number(flags['initial-equity']) : null;

    if (!ticketPath || !approvalPhrase) {
      throw new Error('CLI_USAGE_ERROR: approve requires --ticket <path> AND --approval-phrase <phrase>');
    }

    const verification = await verifyPhase5GraduationTicket({
      ticketPath,
      registry,
      strategyFilePath: flags['strategy-file'] || null
    });
    if (!verification.valid) {
      const err = new Error(`APPROVAL_BLOCKED_INVALID_TICKET: ${verification.failures.join(' | ')}`);
      err.code = verification.failureCodes[0] || 'TICKET_VERIFICATION_FAILED';
      throw err;
    }

    const approvalRecord = createFounderApprovalRecord({
      verification,
      approvalPhrase,
      approvedBy,
      auditLogPath,
      persistAuditLog: !dryRun
    });

    if (dryRun) {
      log('================================================================================');
      log('🧪 PHASE 5 FOUNDER APPROVAL (DRY-RUN — ZERO REGISTRY/STATE MUTATIONS)');
      log('================================================================================');
      log(`✅ Ticket & Phrase Verified for: ${approvalRecord.strategyId} (SHA ${approvalRecord.sourceSha256.slice(0, 8)})`);
      log(`🔐 Proof Digest : ${approvalRecord.phase5ApprovalProof.proofDigestSha256.slice(0, 16)}...`);
      log(`🛡️  Rollback Cap : -${HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT}%`);
      log('================================================================================');
      return Object.freeze({
        command: 'approve',
        dryRun: true,
        exitCode: 0,
        approvalRecord,
        activatedRecord: null,
        canaryState: null
      });
    }

    const activatedRecord = await activatePhase5CanaryWithFounderProof(registry, {
      strategyId: approvalRecord.strategyId,
      approvalRecord
    });

    const canaryState = initializeCanaryState({
      strategyId: activatedRecord.strategyKey,
      sourceSha256: activatedRecord.sha256,
      stagingFilePath: verification.resolvedStrategyPath,
      deploymentProfile: verification.ticket.deploymentProfile || activatedRecord.deploymentProfile,
      initialCanaryEquityUsd: initialEquityUsd,
      activatedAtUtc: approvalRecord.approvedAtUtc,
      ticketSha256: approvalRecord.ticketSha256,
      approvedBy,
      statePath
    });

    log('================================================================================');
    log('🚀 PHASE 5 LIVE CANARY ACTIVATED (MANUAL FOUNDER PROOF VERIFIED)');
    log('================================================================================');
    log(`🧬 Strategy ID  : ${activatedRecord.strategyKey} (SHA ${activatedRecord.sha256.slice(0, 8)})`);
    log(`👤 Approved By  : ${approvedBy} at ${approvalRecord.approvedAtUtc}`);
    log(`📦 Profile      : ${JSON.stringify(canaryState.deploymentProfile)}`);
    log(`🛡️  Rollback Cap : -${HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT}% | Initial Equity: $${canaryState.initialCanaryEquityUsd}`);
    log(`🚩 Feature Flag : ENABLE_PHASE5_LIVE_CANARY=${enableFlag} (live routing engages only when true)`);
    log('================================================================================');

    return Object.freeze({
      command: 'approve',
      dryRun: false,
      exitCode: 0,
      approvalRecord,
      activatedRecord,
      canaryState
    });
  }

  if (command === 'rollback') {
    const reason = String(flags.reason || '').trim();
    const actor = String(flags.actor || 'FOUNDER_MANUAL_CLI');
    if (!reason) {
      throw new Error('CLI_USAGE_ERROR: rollback requires --reason <text>');
    }
    const result = await executeAtomicRollback({
      registry,
      statePath,
      auditLogPath,
      reason: 'FOUNDER_MANUAL_ROLLBACK',
      detail: reason,
      actor
    });

    log('================================================================================');
    log(result.rolledBack
      ? '🚨 PHASE 5 FOUNDER EMERGENCY ROLLBACK COMPLETE -> LOCKED GEN-0 BASELINE RESTORED'
      : 'ℹ️  PHASE 5 ROLLBACK: NO ACTIVE LIVE_CANARY FOUND (ALREADY ON LOCKED GEN-0 BASELINE)');
    log('================================================================================');
    if (result.rolledBack) {
      log(result.adminAlert.telegramText);
    }
    log('================================================================================');

    return Object.freeze({
      command: 'rollback',
      exitCode: 0,
      rollbackResult: result
    });
  }

  if (command === 'health-check') {
    const canaryState = readCanaryState(statePath);
    const evaluation = evaluateCanaryWatchdog({ canaryState });
    const digest = formatCanaryWatchdogDigest({
      canaryState,
      evaluation,
      registry,
      enableFlag
    });

    log('================================================================================');
    log(`🩺 PHASE 5 CANARY WATCHDOG HEALTH CHECK${dryRun ? ' (DRY-RUN)' : ''}`);
    log('================================================================================');
    log(digest);
    log('================================================================================');

    return Object.freeze({
      command: 'health-check',
      dryRun,
      exitCode: 0,
      evaluation,
      digest
    });
  }

  throw new Error(`CLI_UNKNOWN_COMMAND: unsupported command "${command}" (expected: status | verify-ticket | approve | rollback | health-check)`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  runPhase5CanaryCli().then((res) => {
    process.exit(res.exitCode ?? 0);
  }).catch((err) => {
    console.error(`\n❌ [Phase 5 Canary CLI] ${err.code ? `[${err.code}] ` : ''}${err.message}`);
    process.exit(1);
  });
}
