/**
 * ============================================================================
 * phase5ApprovalGate.js — Phase 5 Tamper-Evident Manual Founder Approval Gate
 * ============================================================================
 * Dedicated Phase 5 governance namespace (`src/canary/`) completely separated
 * from Phase 4 evolution (`src/evolution/`).
 *
 * Non-Negotiable Safety Invariants:
 *   • ZERO automated LIVE activation. Every `SHADOW -> LIVE_CANARY` transition
 *     requires ALL 5 independent cryptographic/governance verifications AND an
 *     explicit manual Founder confirmation phrase `APPROVE_LIVE_CANARY_<sha8>`.
 *   • Any ticket edit (1 char), source file tamper (1 byte), non-SHADOW status,
 *     AST violation, determinism drift, or wrong DD rollback cap fails closed.
 *   • Appends an immutable SHA-256 hash-chained audit entry to
 *     `data/phase5_canary_audit_log.json`.
 * ============================================================================
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARD_RISK_CONSTITUTION } from '../core/riskKernel.js';
import { buildPortfolioMarketSnapshot } from '../core/marketSnapshotBuilder.js';
import { verifyStrategySourceAst } from '../validation/astSecurityGate.js';
import { createSandboxSession, verifyStatelessDeterminism } from '../validation/sandboxRunner.js';
import {
  MAX_CONCURRENT_LIVE_CANARY,
  PHASE5_APPROVAL_PROOF_TYPE,
  computeSourceSha256,
  computePhase5ApprovalProofDigest,
  activatePhase5CanaryWithFounderProof,
  rollbackPhase5Canary
} from '../evolution/strategyRegistry.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

export const DEFAULT_PHASE5_TICKETS_DIR = path.join(ROOT, 'data/phase5_graduation_tickets');
export const DEFAULT_PHASE5_AUDIT_LOG_PATH = path.join(ROOT, 'data/phase5_canary_audit_log.json');
export const APPROVAL_PHRASE_PREFIX = 'APPROVE_LIVE_CANARY_';

export {
  MAX_CONCURRENT_LIVE_CANARY,
  PHASE5_APPROVAL_PROOF_TYPE,
  activatePhase5CanaryWithFounderProof,
  rollbackPhase5Canary
};

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.getOwnPropertyNames(obj)) {
    const val = obj[key];
    if (val !== null && typeof val === 'object' && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

export function buildExpectedApprovalPhrase(sourceSha256) {
  const sha = String(sourceSha256 || '').trim();
  if (sha.length < 8) {
    throw new Error('PHASE5_INVALID_SHA: sourceSha256 must be at least 8 hex characters');
  }
  return `${APPROVAL_PHRASE_PREFIX}${sha.slice(0, 8)}`;
}

/**
 * Independently recomputes the canonical SHA-256 digest of a Phase 5 Handoff
 * Ticket body (matching `buildPhase5HandoffTicket` in `shadowGraduationJudge.js`).
 */
export function recomputeTicketSha256(ticket) {
  if (!ticket || typeof ticket !== 'object') return null;
  const body = {};
  for (const key of Object.keys(ticket)) {
    if (key === 'ticketSha256') continue;
    body[key] = ticket[key];
  }
  return crypto.createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
}

/**
 * Builds deterministic synthetic snapshots (`snapshotA`, `snapshotB`) for
 * pre-activation `verifyStatelessDeterminism` checks inside an isolated Worker.
 */
export function buildPreActivationDeterminismSnapshots() {
  const makeBars = (basePrice, step, startUtcMs, stepMs) => Array.from({ length: 240 }, (_, i) => {
    const wave = Math.sin(i * 0.14) * step * 1.4;
    const open = basePrice + i * step + wave;
    const close = open + step * (i % 5 === 0 ? -0.4 : 0.85);
    const high = Math.max(open, close) + Math.abs(step) * 0.65;
    const low = Math.min(open, close) - Math.abs(step) * 0.55;
    return {
      time: new Date(startUtcMs + i * stepMs).toISOString(),
      open,
      high,
      low,
      close,
      volume: 150 + (i % 17) * 10
    };
  });

  const barsXauA = makeBars(2650, 0.9, Date.UTC(2025, 2, 10, 8, 0, 0), 900_000);
  const barsEurA = makeBars(1.0820, 0.00025, Date.UTC(2025, 2, 1, 0, 0, 0), 3_600_000);
  const barsXauB = makeBars(2710, -0.7, Date.UTC(2025, 2, 12, 13, 0, 0), 900_000);
  const barsEurB = makeBars(1.0910, -0.0002, Date.UTC(2025, 2, 3, 0, 0, 0), 3_600_000);

  const snapshotA = buildPortfolioMarketSnapshot({
    slotUtcIso: barsXauA[barsXauA.length - 1].time,
    candlesBySymbol: {
      XAUUSD: { timeframe: 'M15', source: 'MT5_LIVE', candles: barsXauA },
      EURUSD: { timeframe: 'H1', source: 'MT5_LIVE', candles: barsEurA }
    },
    quotesBySymbol: {
      XAUUSD: { bid: barsXauA[barsXauA.length - 1].close - 0.12, ask: barsXauA[barsXauA.length - 1].close + 0.12, spreadPips: 2.4 },
      EURUSD: { bid: barsEurA[barsEurA.length - 1].close - 0.00008, ask: barsEurA[barsEurA.length - 1].close + 0.00008, spreadPips: 1.6 }
    },
    dueSymbols: ['XAUUSD', 'EURUSD'],
    alreadyUtc: true,
    stripFormingBar: false
  });

  const snapshotB = buildPortfolioMarketSnapshot({
    slotUtcIso: barsXauB[barsXauB.length - 1].time,
    candlesBySymbol: {
      XAUUSD: { timeframe: 'M15', source: 'MT5_LIVE', candles: barsXauB },
      EURUSD: { timeframe: 'H1', source: 'MT5_LIVE', candles: barsEurB }
    },
    quotesBySymbol: {
      XAUUSD: { bid: barsXauB[barsXauB.length - 1].close - 0.12, ask: barsXauB[barsXauB.length - 1].close + 0.12, spreadPips: 2.4 },
      EURUSD: { bid: barsEurB[barsEurB.length - 1].close - 0.00008, ask: barsEurB[barsEurB.length - 1].close + 0.00008, spreadPips: 1.6 }
    },
    dueSymbols: ['XAUUSD', 'EURUSD'],
    alreadyUtc: true,
    stripFormingBar: false
  });

  return { snapshotA, snapshotB };
}

/**
 * Resolves a strategy staging path safely (supporting relative paths stored in
 * `evolution_registry.json` or absolute paths).
 */
export function resolveStrategyDiskPath(candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return null;
  if (fs.existsSync(candidatePath)) return candidatePath;
  const posix = candidatePath.replace(/\\/g, '/');
  const markerIdx = posix.indexOf('src/strategies/');
  if (markerIdx !== -1) {
    const resolved = path.resolve(ROOT, posix.slice(markerIdx));
    if (fs.existsSync(resolved)) return resolved;
  }
  if (path.isAbsolute(candidatePath)) return candidatePath;
  return path.resolve(ROOT, posix);
}

/**
 * Appends an immutable, SHA-256 hash-chained audit record to
 * `data/phase5_canary_audit_log.json` atomically.
 */
export function appendPhase5AuditLog(entry, auditLogPath = DEFAULT_PHASE5_AUDIT_LOG_PATH) {
  const absPath = path.resolve(auditLogPath);
  let logDoc = { schemaVersion: '1.0', entries: [] };
  if (fs.existsSync(absPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
      if (parsed && Array.isArray(parsed.entries)) {
        logDoc = parsed;
      }
    } catch {
      logDoc = { schemaVersion: '1.0', entries: [] };
    }
  }

  const prevEntrySha256 = logDoc.entries.length > 0
    ? logDoc.entries[logDoc.entries.length - 1].entrySha256 || null
    : null;

  const body = {
    seq: logDoc.entries.length + 1,
    atUtc: entry?.atUtc || new Date().toISOString(),
    prevEntrySha256,
    ...entry
  };
  const entrySha256 = crypto.createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
  const finalEntry = { entrySha256, ...body };
  logDoc.entries.push(finalEntry);

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(logDoc, null, 2), 'utf8');
  fs.renameSync(tmpPath, absPath);

  return deepFreeze(finalEntry);
}

export function readPhase5AuditLog(auditLogPath = DEFAULT_PHASE5_AUDIT_LOG_PATH) {
  const absPath = path.resolve(auditLogPath);
  if (!fs.existsSync(absPath)) {
    return { schemaVersion: '1.0', entries: [] };
  }
  return JSON.parse(fs.readFileSync(absPath, 'utf8'));
}

/**
 * Independently performs ALL 5 cryptographic & governance checks on a Phase 5
 * Founder Approval Ticket before activation is permitted.
 */
export async function verifyPhase5GraduationTicket({
  ticketPath = null,
  ticketObject = null,
  registry = null,
  strategyFilePath = null,
  sandboxSnapshots = null,
  runDeterminismCheck = true,
  sandboxTimeoutMs = 1500
} = {}) {
  const checks = [];
  const failures = [];
  const failureCodes = [];

  const fail = (code, message) => {
    failureCodes.push(code);
    failures.push(`${code}: ${message}`);
    checks.push({ code, passed: false, detail: message });
  };
  const pass = (code, detail) => {
    checks.push({ code, passed: true, detail });
  };

  let ticket = ticketObject || null;
  let resolvedTicketPath = ticketPath ? path.resolve(ticketPath) : null;
  if (!ticket) {
    if (!resolvedTicketPath || !fs.existsSync(resolvedTicketPath)) {
      fail('TICKET_FILE_MISSING', `Ticket file not found: ${resolvedTicketPath || '(none)'}`);
      return deepFreeze({
        valid: false,
        checks,
        failures,
        failureCodes,
        ticketPath: resolvedTicketPath,
        ticket: null,
        strategyRecord: null,
        resolvedStrategyPath: null,
        computedTicketSha256: null,
        computedSourceSha256: null,
        expectedApprovalPhrase: null,
        astReport: null,
        determinismReport: null
      });
    }
    try {
      ticket = JSON.parse(fs.readFileSync(resolvedTicketPath, 'utf8'));
    } catch (err) {
      fail('TICKET_JSON_INVALID', `Malformed ticket JSON: ${err.message}`);
      return deepFreeze({
        valid: false,
        checks,
        failures,
        failureCodes,
        ticketPath: resolvedTicketPath,
        ticket: null,
        strategyRecord: null,
        resolvedStrategyPath: null,
        computedTicketSha256: null,
        computedSourceSha256: null,
        expectedApprovalPhrase: null,
        astReport: null,
        determinismReport: null
      });
    }
  }

  // Check 1: Verdict & requiredManualApproval
  if (ticket?.verdict === 'READY_FOR_PHASE5_FOUNDER_APPROVAL' && ticket?.requiredManualApproval === true) {
    pass('TICKET_VERDICT_VALID', 'verdict=READY_FOR_PHASE5_FOUNDER_APPROVAL, requiredManualApproval=true');
  } else {
    fail(
      'INVALID_TICKET_VERDICT',
      `Expected verdict=READY_FOR_PHASE5_FOUNDER_APPROVAL & requiredManualApproval=true (got verdict=${ticket?.verdict}, requiredManualApproval=${ticket?.requiredManualApproval})`
    );
  }

  // Check 2: Tamper-evident ticketSha256 digest
  const computedTicketSha256 = recomputeTicketSha256(ticket);
  if (ticket?.ticketSha256 && computedTicketSha256 && ticket.ticketSha256 === computedTicketSha256) {
    pass('TICKET_SHA256_VALID', `Canonical ticketSha256 verified (${computedTicketSha256.slice(0, 12)}...)`);
  } else {
    fail(
      'TICKET_SHA256_MISMATCH',
      `Ticket payload digest mismatch (declared=${String(ticket?.ticketSha256 || '').slice(0, 12)}, computed=${String(computedTicketSha256 || '').slice(0, 12)})`
    );
  }

  // Check 3: Strategy currently in SHADOW state in registry (not QUARANTINED / REJECTED / Mirror)
  const strategyRecord = registry && ticket?.strategyId ? registry.getStrategy(ticket.strategyId) : null;
  if (!registry) {
    fail('REGISTRY_MISSING', 'StrategyRegistry instance is required for ticket verification');
  } else if (!strategyRecord) {
    fail('STRATEGY_NOT_FOUND', `Strategy "${ticket?.strategyId}" does not exist in registry`);
  } else if (strategyRecord.isBaselineMirror) {
    fail('STRATEGY_IS_BASELINE_MIRROR', 'Baseline Shadow Mirror control slot cannot be promoted to LIVE_CANARY');
  } else if (strategyRecord.state !== 'SHADOW') {
    fail('STRATEGY_NOT_IN_SHADOW', `Strategy "${ticket.strategyId}" is in state "${strategyRecord.state}" (must be SHADOW)`);
  } else {
    pass('STRATEGY_IN_SHADOW', `Registry state verified: SHADOW (${strategyRecord.strategyKey})`);
  }

  // Check 4: Live source file SHA-256 + AST Security Gate + Stateless Determinism
  const resolvedStrategyPath = resolveStrategyDiskPath(
    strategyFilePath || strategyRecord?.stagingFilePath || null
  );
  let computedSourceSha256 = null;
  let astReport = null;
  let determinismReport = null;

  if (!resolvedStrategyPath || !fs.existsSync(resolvedStrategyPath)) {
    fail('STRATEGY_FILE_MISSING', `Strategy source file not found on disk: ${resolvedStrategyPath || '(none)'}`);
  } else {
    const sourceCode = fs.readFileSync(resolvedStrategyPath, 'utf8');
    computedSourceSha256 = computeSourceSha256(sourceCode);
    const ticketShaMatches = Boolean(ticket?.sourceSha256) && computedSourceSha256 === ticket.sourceSha256;
    const regShaMatches = !strategyRecord || computedSourceSha256 === strategyRecord.sha256;

    if (ticketShaMatches && regShaMatches) {
      pass('SOURCE_SHA256_VALID', `Live disk SHA-256 matches ticket & registry (${computedSourceSha256.slice(0, 12)}...)`);
    } else {
      fail(
        'SOURCE_SHA256_MISMATCH',
        `Disk SHA-256 mismatch (disk=${computedSourceSha256.slice(0, 12)}, ticket=${String(ticket?.sourceSha256 || '').slice(0, 12)}, registry=${String(strategyRecord?.sha256 || '').slice(0, 12)})`
      );
    }

    astReport = verifyStrategySourceAst(sourceCode);
    if (astReport.passed) {
      pass('AST_SECURITY_GATE_PASS', `AST security gate passed (${astReport.stats?.nodeCount ?? 0} nodes, depth ${astReport.stats?.maxDepth ?? 0})`);
    } else {
      fail(
        'AST_SECURITY_GATE_FAILED',
        `AST security violations: ${(astReport.violations || []).slice(0, 3).map((v) => v.code).join(', ')}`
      );
    }

    if (runDeterminismCheck && astReport.passed) {
      const snaps = sandboxSnapshots || buildPreActivationDeterminismSnapshots();
      let session = null;
      try {
        session = await createSandboxSession(sourceCode, { timeoutMs: sandboxTimeoutMs });
        const det = await verifyStatelessDeterminism(session, snaps.snapshotA, snaps.snapshotB, {
          timeoutMs: sandboxTimeoutMs
        });
        determinismReport = { deterministic: Boolean(det.deterministic) };
        if (det.deterministic) {
          pass('STATELESS_DETERMINISM_PASS', 'Isolated Worker A -> B -> A stateless determinism verified');
        } else {
          fail('DETERMINISM_CHECK_FAILED', 'Strategy failed A -> B -> A determinism replay');
        }
      } catch (err) {
        determinismReport = { deterministic: false, errorCode: err?.code || 'SANDBOX_ERROR', error: err?.message };
        fail('DETERMINISM_CHECK_FAILED', `${err?.code || 'SANDBOX_ERROR'}: ${err?.message || String(err)}`);
      } finally {
        if (session) {
          await session.close();
        }
      }
    }
  }

  // Check 5: autoRollbackDdPct matches locked HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT (4.5%)
  const lockedRollbackDd = HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT;
  if (Number(ticket?.autoRollbackDdPct) === lockedRollbackDd) {
    pass('ROLLBACK_DD_CAP_VALID', `autoRollbackDdPct=${lockedRollbackDd}% matches locked HARD_RISK_CONSTITUTION`);
  } else {
    fail(
      'INVALID_ROLLBACK_DD_CAP',
      `Ticket autoRollbackDdPct=${ticket?.autoRollbackDdPct} does not equal locked ${lockedRollbackDd}%`
    );
  }

  const expectedApprovalPhrase = computedSourceSha256 && computedSourceSha256.length >= 8
    ? buildExpectedApprovalPhrase(computedSourceSha256)
    : (ticket?.sourceSha256 ? buildExpectedApprovalPhrase(ticket.sourceSha256) : null);

  return deepFreeze({
    valid: failures.length === 0,
    checks,
    failures,
    failureCodes,
    ticketPath: resolvedTicketPath,
    ticket,
    strategyRecord,
    resolvedStrategyPath,
    computedTicketSha256,
    computedSourceSha256,
    expectedApprovalPhrase,
    astReport: astReport ? { passed: astReport.passed, stats: astReport.stats, violations: astReport.violations } : null,
    determinismReport
  });
}

/**
 * Binds an explicit manual Founder confirmation phrase (`APPROVE_LIVE_CANARY_<sha8>`)
 * to a cryptographically verified Phase 5 graduation ticket and appends an immutable
 * record to `data/phase5_canary_audit_log.json`.
 */
export function createFounderApprovalRecord({
  verification,
  approvalPhrase,
  approvedBy = 'FOUNDER',
  approvedAtUtc = new Date().toISOString(),
  canaryConfig = {},
  auditLogPath = DEFAULT_PHASE5_AUDIT_LOG_PATH,
  persistAuditLog = true
} = {}) {
  if (!verification || !verification.valid) {
    const err = new Error(
      `TICKET_VERIFICATION_FAILED: cannot issue Founder approval (${(verification?.failures || ['verification missing']).join(' | ')})`
    );
    err.code = 'TICKET_VERIFICATION_FAILED';
    throw err;
  }

  const sourceSha256 = verification.computedSourceSha256;
  const expectedPhrase = buildExpectedApprovalPhrase(sourceSha256);
  if (String(approvalPhrase || '').trim() !== expectedPhrase) {
    const err = new Error(
      `FOUNDER_APPROVAL_PHRASE_MISMATCH: confirmation phrase must equal "${expectedPhrase}"`
    );
    err.code = 'FOUNDER_APPROVAL_PHRASE_MISMATCH';
    throw err;
  }

  const strategyId = verification.ticket.strategyId;
  const ticketSha256 = verification.computedTicketSha256;
  const cleanApprovedBy = String(approvedBy || 'FOUNDER').trim() || 'FOUNDER';
  const cleanApprovedAtUtc = String(approvedAtUtc || new Date().toISOString());

  const proofDigestSha256 = computePhase5ApprovalProofDigest({
    strategyId,
    sourceSha256,
    ticketSha256,
    approvalPhrase: expectedPhrase,
    approvedBy: cleanApprovedBy,
    approvedAtUtc: cleanApprovedAtUtc
  });

  const phase5ApprovalProof = {
    proofType: PHASE5_APPROVAL_PROOF_TYPE,
    strategyId,
    sourceSha256,
    ticketSha256,
    approvalPhrase: expectedPhrase,
    approvedBy: cleanApprovedBy,
    approvedAtUtc: cleanApprovedAtUtc,
    autoRollbackDdPct: HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT,
    proofDigestSha256
  };

  const mergedCanaryConfig = {
    deploymentProfile: verification.ticket.deploymentProfile || verification.strategyRecord?.deploymentProfile || null,
    autoRollbackDdPct: HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT,
    resolvedStrategyPath: verification.resolvedStrategyPath,
    ...canaryConfig
  };

  const approvalRecord = {
    schemaVersion: '1.0',
    strategyId,
    sourceSha256,
    ticketSha256,
    ticketPath: verification.ticketPath || null,
    approvedBy: cleanApprovedBy,
    approvedAtUtc: cleanApprovedAtUtc,
    approvalPhrase: expectedPhrase,
    canaryConfig: mergedCanaryConfig,
    phase5ApprovalProof
  };

  let auditEntry = null;
  if (persistAuditLog && auditLogPath) {
    auditEntry = appendPhase5AuditLog({
      eventType: 'FOUNDER_APPROVAL_ISSUED',
      atUtc: cleanApprovedAtUtc,
      strategyId,
      sourceSha256,
      ticketSha256,
      approvedBy: cleanApprovedBy,
      approvalPhrase: expectedPhrase,
      proofDigestSha256,
      deploymentProfile: mergedCanaryConfig.deploymentProfile,
      autoRollbackDdPct: HARD_RISK_CONSTITUTION.LLM_CANDIDATE_ROLLBACK_DD_PCT
    }, auditLogPath);
  }

  return deepFreeze({
    ...approvalRecord,
    auditEntrySha256: auditEntry?.entrySha256 || null
  });
}

export default Object.freeze({
  DEFAULT_PHASE5_TICKETS_DIR,
  DEFAULT_PHASE5_AUDIT_LOG_PATH,
  APPROVAL_PHRASE_PREFIX,
  MAX_CONCURRENT_LIVE_CANARY,
  PHASE5_APPROVAL_PROOF_TYPE,
  buildExpectedApprovalPhrase,
  recomputeTicketSha256,
  buildPreActivationDeterminismSnapshots,
  resolveStrategyDiskPath,
  appendPhase5AuditLog,
  readPhase5AuditLog,
  verifyPhase5GraduationTicket,
  createFounderApprovalRecord,
  activatePhase5CanaryWithFounderProof,
  rollbackPhase5Canary
});
