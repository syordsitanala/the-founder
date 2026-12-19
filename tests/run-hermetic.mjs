#!/usr/bin/env node
/**
 * ============================================================
 * run-hermetic.mjs — `npm test`
 * ============================================================
 * Runs the Founder tests that need no network, no live MT5 bridge, no
 * Firestore and no real .env, one after another (several bind fixed ports).
 *
 * Every test runs in its own process with:
 *   - tests/helpers/no-network.mjs preloaded: outbound connections and DNS
 *     lookups to anything but this machine are refused before they leave;
 *   - the safety switches forced off: no .env is read, no Telegram webhook
 *     registration, no background loops, no polling, no MT5 auto execution;
 *   - K_SERVICE removed, and GOOGLE_CLOUD_PROJECT pointed at a dummy project.
 *
 * A blocked connection does not fail a test (several modules try Firestore
 * at import time and fall back by design); the runner lists them.
 *
 *   npm test                                   # whole hermetic set
 *   node tests/run-hermetic.mjs test_rate_limit.mjs test_signal_recap.mjs
 *
 * Not in this set (they need something outside the repo):
 *   test_group_commands_event_brief.mjs   reaches Firestore through the
 *                                          dispatcher and waits out its retries
 *   test_mt5_order_monitor_routing.mjs    asserts the production .env chat IDs
 *                                          and pings the live Telegram groups
 *   test_telegram_migration_redirect.mjs  asserts the production .env chat IDs
 *   test_paket_b_institutional_strategies.mjs  dry-run against the live MT5 bridge
 *   test_shadow_parity_and_live_quote_fix.mjs  needs data/mt5_history_3y_mixed.json
 *                                          (gitignored multi-year dataset)
 *   test_phase4e_gen3_evolution.mjs       needs a local, untracked Gen-2 staging
 *                                          candidate for one of its checks
 *   test_gold_analysis.js                 stale before the split (calls the removed
 *                                          goldAnalysisPrompts.buildNewsPrompt)
 *   test_dynamic_robots.js, test_ea_and_timeframe.js, test_founder_isolated.js,
 *   test_full_system.js, test_live_bridge_sync.js, test_mt5_terminal.js,
 *   test_mt5_update.js                    need a running server, Firestore or the
 *                                          live MT5 bridge
 *   *.py                                  bridge tests (Python): test_mt5_bridge_funding.py and
 *                                          test_mt5_manual_order.py run offline against a fake
 *                                          MetaTrader5 module (`python tests/<file>`);
 *                                          test_local_mt5.py and test_mt5_orderbook.py need a
 *                                          real MT5 terminal
 * ============================================================
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = pathToFileURL(path.join(ROOT, 'tests', 'helpers', 'no-network.mjs')).href;
const TIMEOUT_MS = Number(process.env.HERMETIC_TEST_TIMEOUT_MS) > 0 ? Number(process.env.HERMETIC_TEST_TIMEOUT_MS) : 240_000;

export const HERMETIC_TESTS = [
  // routes, auth, rate limits, monitoring (boot the app on a local port)
  'test_founder_routes.js',
  'test_login_gate.js',
  'test_security_hotfix.mjs',
  'test_rate_limit.mjs',
  'test_monitoring_api.js',
  'test_portal_credentials.mjs',
  'test_log_redaction.mjs',
  // Telegram formatting and the signal bot
  'test_telegram_formatters.mjs',
  'test_telegram_command_menu.mjs',
  'test_live_stats_no_fabrication.mjs',
  'test_manual_order_tutorial.mjs',
  'test_secondary_account_manual_orders.mjs',
  // signals, gold/forex analysis, recaps, reports
  'test_gold_signal_gate.mjs',
  'test_gold_report_targets.mjs',
  'test_news_guard.mjs',
  'test_market_question.mjs',
  'test_signal_recap.mjs',
  'test_macro_event_recap.mjs',
  'test_multipair_forex_signals.mjs',
  'test_institutional_quant_upgrades.mjs',
  'test_paket_a_precision_upgrades.mjs',
  'test_desk_performance_reports.mjs',
  'test_daily_once.mjs',
  'test_xauusd_setup_and_sentinel_fix.mjs',
  // risk kernel, strategy isolation, validation, evolution, canary
  'test_phase1_risk_kernel.mjs',
  'test_phase2_strategy_isolation.mjs',
  'test_phase3_validation_gate.mjs',
  'test_phase4_evolution_shadow.mjs',
  'test_phase4b_evolution_cli_and_scheduler.mjs',
  'test_phase4c_structural_evolution.mjs',
  'test_phase4d_lineage_evolution.mjs',
  'test_phase4f_scenario_audit.mjs',
  'test_phase4g_shock_shield_and_micro_lot.mjs',
  'test_phase4h_ex_nas100_and_shadow_graduation.mjs',
  'test_phase4i_adaptive_service_and_long_horizon.mjs',
  'test_phase5_live_canary.mjs',
  'test_phase5_shadow_daily_digest.mjs'
];

function safeEnv(netLog) {
  const env = { ...process.env };
  delete env.K_SERVICE;
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  delete env.FIRESTORE_EMULATOR_HOST;
  return Object.assign(env, {
    DOTENV_CONFIG_PATH: './.env.none',
    AUTO_REGISTER_TELEGRAM_WEBHOOK: 'false',
    ENABLE_BACKGROUND_LOOPS: 'false',
    DISABLE_TELEGRAM_POLLING: 'true',
    MT5_AUTO_EXECUTION_ENABLED: 'false',
    MT5_ACC2_AUTO_EXECUTION_ENABLED: 'false',
    PORT: '8197',
    GOOGLE_CLOUD_PROJECT: 'founder-offline-test',
    NO_NETWORK_LOG: netLog
  });
}

function runOne(file, netLog) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, ['--import', GUARD, path.join('tests', file)], {
      cwd: ROOT,
      env: safeEnv(netLog),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, TIMEOUT_MS);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, ms: Date.now() - started, output });
    });
  });
}

const requested = process.argv.slice(2).map((a) => path.basename(a));
const unknown = requested.filter((f) => !HERMETIC_TESTS.includes(f));
if (unknown.length) {
  console.error(`Not in the hermetic set: ${unknown.join(', ')}`);
  process.exit(2);
}
const selected = requested.length ? requested : HERMETIC_TESTS;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'founder-hermetic-'));

console.log(`Hermetic test run: ${selected.length} files (outbound network blocked)\n`);
const failures = [];
for (const file of selected) {
  const netLog = path.join(tmp, `${file}.net.log`);
  const r = await runOne(file, netLog);
  let blocked = [];
  try {
    blocked = [...new Set(fs.readFileSync(netLog, 'utf8').split('\n').filter(Boolean)
      .map((l) => l.replace('[no-network] blocked ', '')))];
  } catch { /* nothing blocked */ }
  const ok = r.code === 0;
  const status = ok ? 'PASS' : (r.signal ? 'TIMEOUT' : 'FAIL');
  const note = blocked.length ? `  (blocked: ${blocked.slice(0, 3).join(', ')}${blocked.length > 3 ? ', …' : ''})` : '';
  console.log(`${status.padEnd(7)} ${String(r.ms).padStart(6)} ms  ${file}${note}`);
  if (!ok) {
    failures.push(file);
    const tail = r.output.split('\n').filter((l) => !l.startsWith('[no-network]')).slice(-60).join('\n');
    console.log(`\n----- ${file} (last lines) -----\n${tail}\n-----\n`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${selected.length - failures.length} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
