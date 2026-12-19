# Phase 5 Live Canary Operational Runbook

> **Governance Status:** `ENABLE_PHASE5_LIVE_CANARY` defaults strictly to **`false`** everywhere.
> Current promoted SHADOW challenger **`fde8d623`** (`strat_regime_adaptive_2026_session_regime_combo_20bi_c2_k33f_c3@1.5.0`) remains safely in **`SHADOW` (Slot 2 / 3)** with **`0 / 1` active `LIVE_CANARY`** strategies until real Shadow incubation emits a cryptographically verified graduation ticket.

---

## Architecture & Fail-Closed Safety Contracts

1. **Zero Modifications to Locked Phase 1/2 Core:** `src/core/riskKernel.js`, `src/core/slotLeaseManager.js`, `scripts/mt5_*.py`, and `src/strategies/baseline/regimeAdaptive2026.strategy.js` remain 100% locked.
2. **Strict Phase 4 / Phase 5 Isolation:** `src/evolution/` continues to throw `PHASE4_LIVE_PROMOTION_FORBIDDEN` on any automated `LIVE` or unapproved `LIVE_CANARY` transition and contains **0 MT5 execution imports**.
3. **4-Layer Isolated Canary Execution:** Even when activated, `src/canary/liveCanaryRouter.js` executes canary code exclusively inside `sandboxRunner.js` (AST Security Gate + Worker Thread + null-prototype VM + `strategyContract` validation), stripping excluded symbols (`deploymentProfile.excludeSymbols`, e.g., `NAS100`) and rejecting any `volume`/`riskPercent` override.
4. **Hard `-4.50%` DD Auto-Rollback Watchdog:** `src/canary/liveCanaryWatchdog.js` monitors conservative equity (`realized + unrealized floating P&L`) against Canary High-Water Mark. Crossing `>= 4.50%` DD or triggering **any single** sandbox/SHA/contract fault atomically rolls back `LIVE_CANARY -> ROLLED_BACK`, flags open canary positions as `CLOSE_ONLY_MANAGE_TO_EXIT` (never leaving orphaned trades), and restores locked Gen-0 Baseline on the exact same cycle.

---

## End-to-End Operational Sequence

### Stage 1 — Restore VPS MT5 Bridge `#39353843` Authentication
1. Verify MT5 terminal authentication on the VPS for TriveInvest account `#39353843` (`TriveInvest-MT5-Live`) so live quotes (`ask - bid`) and M15/H1 candles stream cleanly without `(-6, 'Terminal: Authorization failed')`.
2. Confirm live trading continues running **100% on locked Gen-0 Baseline** (`ENABLE_PHASE5_LIVE_CANARY=false`).

### Stage 2 — 15–20 Trading Day Shadow Incubation (`fde8d623`, Slot 2 / 3)
1. Enable non-blocking post-live Shadow Mode (`ENABLE_PHASE4_SHADOW_MODE=true`; adds `0ms` to live execution via detached `Promise.allSettled`).
2. Run daily Shadow health & graduation monitoring:
   ```bash
   node scripts/run_shadow_graduation_check.mjs
   ```
3. Monitor Slot-1 Baseline Mirror parity (`>= 98%` direction match, `<= 0.15R` drift, `<= 5%` degraded quotes) and `fde8d623` per-regime attribution (`CLEAN_TREND`, `VOLATILITY_SHOCK`, `COMPRESSED_BREAKOUT`, `MEAN_REVERT_CHOP`).
4. Once `fde8d623` clears **all 5 Shadow Graduation Gates** (`>= 15` distinct trading days, `>= 25` closed trades, `Net R > 0`, `PF >= 1.10`, Shadow DD `<= 4.50%`, `>= 65%` Stage-3 Holdout expectancy retention, `0` fatal runtime faults), `shadowGraduationJudge.js` emits a tamper-evident ticket under:
   ```text
   data/phase5_graduation_tickets/<strategyId>_<timestamp>.ticket.json
   ```

### Stage 3 — Inspect & Cryptographically Verify Graduation Ticket (Read-Only)
```bash
node scripts/run_phase5_canary_cli.mjs status
node scripts/run_phase5_canary_cli.mjs verify-ticket --ticket data/phase5_graduation_tickets/<ticket>.ticket.json
```
Verify all 5 independent checks report `PASS`:
- `TICKET_VERDICT_VALID` (`READY_FOR_PHASE5_FOUNDER_APPROVAL`, `requiredManualApproval=true`)
- `TICKET_SHA256_VALID` (canonical payload SHA-256 intact)
- `STRATEGY_IN_SHADOW` (registry status is `SHADOW`, not `QUARANTINED` or `REJECTED`)
- `SOURCE_SHA256_VALID` + `AST_SECURITY_GATE_PASS` + `STATELESS_DETERMINISM_PASS`
- `ROLLBACK_DD_CAP_VALID` (`4.50%` matching locked `HARD_RISK_CONSTITUTION`)

### Stage 4 — Manual Founder Approval (Dry-Run First, Then Commit)
1. Dry-run verification with the exact phrase printed by `verify-ticket`:
   ```bash
   node scripts/run_phase5_canary_cli.mjs approve \
     --ticket data/phase5_graduation_tickets/<ticket>.ticket.json \
     --approval-phrase APPROVE_LIVE_CANARY_fde8d623 \
     --approved-by FOUNDER \
     --dry-run
   ```
2. Issue real approval (transitions `SHADOW -> LIVE_CANARY`, initializes `data/phase5_canary_state.json`, appends SHA-256 hash-chained record to `data/phase5_canary_audit_log.json`):
   ```bash
   node scripts/run_phase5_canary_cli.mjs approve \
     --ticket data/phase5_graduation_tickets/<ticket>.ticket.json \
     --approval-phrase APPROVE_LIVE_CANARY_fde8d623 \
     --approved-by FOUNDER
   ```
3. Only after verifying `status` shows `Live Canary: 1/1` and `deploymentProfile.excludeSymbols: ["NAS100"]`, opt in via environment variable `ENABLE_PHASE5_LIVE_CANARY=true`.

### Stage 5 — Live Canary Health Monitoring & Early Warnings
Run periodic read-only health digests:
```bash
node scripts/run_phase5_canary_cli.mjs health-check --dry-run
```
- **Early Warnings (Non-Fatal High-Priority Admin Alerts):**
  - `CANARY_EARLY_WARNING_3PCT`: Canary DD crosses `>= 3.00%` (1.50% buffer before automatic kill).
  - `CANARY_EXPECTANCY_DECAY_WARNING`: After `>= 15` closed live canary trades, realized Expectancy drops `< 0`.
- **Automatic Hard Rollback (Zero Human Delay):**
  - `CANARY_DD_CAP_BREACH`: Realized + floating DD reaches `>= 4.50%`.
  - `CANARY_RUNTIME_VIOLATION` / `SOURCE_SHA256_MISMATCH`: Any single timeout, OOM, contract violation, non-determinism, or file modification.

### Stage 6 — Immediate Manual Founder Emergency Rollback
At any moment, the Founder can instantaneously revert live traffic to locked Gen-0 Baseline:
```bash
node scripts/run_phase5_canary_cli.mjs rollback --reason "Founder manual pause due to macro regime shift"
```
This atomically transitions `LIVE_CANARY -> ROLLED_BACK`, updates `data/phase5_canary_state.json`, flags all open canary tickets `CLOSE_ONLY_MANAGE_TO_EXIT` (so existing SL/TP/BE/Mid-Ratchet rules finish cleanly with zero orphaned positions), logs an immutable entry in `data/phase5_canary_audit_log.json`, and returns 100% of live routing to locked `regimeAdaptive2026.strategy.js`.
