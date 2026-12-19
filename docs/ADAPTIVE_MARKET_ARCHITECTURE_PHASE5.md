# TerunaConnectBot — Adaptive Market Architecture (Phase 4I -> Phase 5 Blueprint)

> **Scope:** Service-wide upgrade from static price/pip heuristics to scale-invariant, zero-lookahead **Micro-Adaptation** (bar-by-bar stateless market regime classification) and **Macro-Adaptation** (closed-loop Shadow Parity, Auto-Quarantine, Holdout Decay Detection, and Founder-Approved Re-Evolution).
> **Invariants Preserved:** `0 / 7` locked Phase 1/2 Risk Kernel, Slot Lease, MT5 Bridge, & Baseline Strategy files modified; zero automated `LIVE` promotion (`PHASE4_LIVE_PROMOTION_FORBIDDEN`); zero MT5 execution imports in `src/evolution/`.

---

## 1. Static-vs-Adaptive Service Audit (`src/`)

Before introducing new adaptive primitives, every module across `src/` was audited for fixed price-level, pip-level, or volatility-scale assumptions that silently break across multi-year secular asset appreciation (e.g., Gold `$1,150 -> $4,500+`, NAS100 `5,000 -> 25,000+`) or macro volatility regime shifts.

| Component / File | Parameter / Logic | Classification | Multi-Year Vulnerability / Drift Mode | Phase 4I / Phase 5 Remediation |
|---|---|---|---|---|
| `src/config/symbolSpecs.js` (`LEGACY_STRATEGY_DEFAULTS`) | `minSlPips` (`10..35`), `roundNumberStep` (`250` on NAS100, `0.50` JPY, `0.0050` majors), `adrExhaustionRatio` (`0.88..1.25`) | **STATIC (Price-Scale Sensitive)** | Fixed pip floors (`35` pts on NAS100 or `14` pips on FX) shrink in relative % terms during secular price growth or choke trades during compressed volatility. | Kept frozen ONLY for locked Gen-0 Baseline parity. All Gen-4/Gen-5+ evolved strategies use strictly scale-invariant ratios (`slPctOfPrice`, `volRatio`, `volPercentile`, `spread * K`). |
| `src/config/instrumentSpecs.js` | `typicalSpreadPips` (`2.0` XAUUSD/NAS100, `1.2..2.2` FX) | **STATIC FALLBACK** | Underestimates rollover/news P99 spreads (`18.9` pips GBPJPY, `8+` pips XAUUSD) when live quotes are absent. | Already overridden by live `ask - bid` (`resolveLiveSpreadQuote`) in `shadowModeRunner.js` and real-tick P95/P99 broker spreads in WFA `STRESS_2X`. |
| `src/strategies/baseline/regimeAdaptive2026.strategy.js` (LOCKED) | Hardcoded `CHOP = 61.8` & `VOL_RATIO` gates | **SEMI-STATIC (LOCKED)** | Does not separate dead-volatility compression (`volPercentile <= 28`) from expanding trend breakouts (`volPercentile 35..95`), causing `-51.56R` OOS bleed on ex-NAS100. | Locked untouched (`0` edits). Replaced in evolved generations via `toolkit.classifyAdaptiveRegime()`. |
| `src/core/riskKernel.js` (LOCKED) | `3.20%` Open Portfolio Heat, `2.50%` min-lot risk cap, `+1.00R` BE pad, `+1.30R -> +0.50R` mid-ratchet, `4.50%` LLM rollback DD cap | **ADAPTIVE (Equity-Relative)** | Scales dynamically with live account equity and real contract multipliers (`XAUUSD $100/pt`, `NQ20R $20/pt`). | Locked intact (`0` edits). Min-lot indivisible `0.10` floor is governed via Sleeve Separation (`M2-exNAS $25k / 0.10` or `M1-exNAS $10k / 0.01`). |
| `src/indicators/indicatorLibrary.js` (NEW Phase 4I) | `computeKaufmanER`, `computeRollingPercentileRank`, `computeVarianceRatioRegime`, `classifyAdaptiveRegime` | **FULLY ADAPTIVE (Scale-Invariant & Stateless)** | Self-calibrates across any price level (`10x` price scaling produces bit-identical output!) and any volatility era using closed bars `<= t` only. | Exposed inside isolated null-prototype VM sandbox (`__TOOLKIT__`) and wired into Shadow Mode telemetry & LLM mutation catalog. |
| `src/evolution/shadowModeRunner.js` & `shadowGuardrails.js` | Live quote spread capture, `adaptiveRegimeSnapshot`, Auto-Quarantine (`4.50%` DD, crashes, latency, mirror drift) | **FULLY ADAPTIVE (Runtime Telemetry)** | Protects live execution (`0ms` overhead, `Promise.allSettled` post-live) and flags real-time regime decay before capital is ever risked. | Phase 4I adds per-bar & per-trade `adaptiveRegimeSnapshot` persistence and daily per-regime PnL aggregation in `run_shadow_graduation_check.mjs`. |

---

## 2. Two-Layer Adaptive Architecture

### Layer 1: Micro-Adaptation (Bar-by-Bar, Strictly Stateless & Deterministic)

All evolved strategies inherit four pure, zero-lookahead primitives in `src/indicators/indicatorLibrary.js` (automatically frozen inside `sandboxWorker.mjs` VM `__TOOLKIT__`):

1. **`computeKaufmanER(candles, period = 14)`** — Scale-invariant Kaufman Efficiency Ratio `|Close[t] - Close[t-N]| / sum(|Close[i] - Close[i-1]|)` in `[0, 1]`. Separates directional trend (`ER >= 0.40`) from whippy chop (`ER < 0.20`).
2. **`computeRollingPercentileRank(values, lookback = 100)`** — Causal mid-rank percentile in `[0, 100]` of the latest observation inside its trailing `lookback` window. Applied to normalized Wilder ATR (`ATR_14 / Close`) so volatility thresholds self-calibrate across 5–10 year secular price regimes without hardcoded pip/dollar caps.
3. **`computeVarianceRatioRegime(candles, q = 4, lookback = 48)`** — Lo-MacKinlay Variance Ratio `VR(q) = Var(r_q) / (q * Var(r_1))` over trailing log returns. Distinguishes persistent trends (`VR > 1.05`), random walk (`~1.00`), and mean-reverting chop (`VR < 0.90`).
4. **`classifyAdaptiveRegime(candles, options)`** — Combines `ER`, `volPercentile`, `VR(q)`, `choppinessIndex(14)`, short-vs-baseline TR `volRatio`, and `barShockRatio` into 4 deterministic regimes + posture:
   - `CLEAN_TREND` (`TREND_ACTIVE`) — Expanding/normal volatility with directional structure.
   - `VOLATILITY_SHOCK` (`STAND_DOWN` default, or momentum-filtered via `slPctOfPrice`) — Extreme vol expansion (`volPercentile >= 92`, `volRatio >= 1.50`, or `barShockRatio >= 2.8`).
   - `COMPRESSED_BREAKOUT` (`BREAKOUT_SELECTIVE`) — Low-volatility compression (`volPercentile <= 30` or `volRatio < 0.85`).
   - `MEAN_REVERT_CHOP` (`STAND_DOWN`) — Low efficiency (`ER < 0.20`) paired with elevated chop (`>= 52`) or mean-reverting `VR < 0.90`.

**Empirical Discovery (Blinded Phase 4I `ae75eaa7` M2-exNAS Forensics, `stride=1`, Pre-Holdout OOS):**

| `classifyAdaptiveRegime` Bucket | OOS Trades | Win Rate | Net R | Expectancy R | Profit Factor | Net PnL ($) | Standalone MaxDD% | Structural Diagnosis |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| **`CLEAN_TREND`** | **128** | **46.09%** | **`+25.29R`** | **`+0.198R`** | **`1.50`** | **`+$4,742.65`** | **`3.96%`** | **Primary Alpha Core** |
| **`VOLATILITY_SHOCK`** | **38** | **55.26%** | **`+14.53R`** | **`+0.382R`** | **`2.17`** | **`+$1,973.25`** | **`1.78%`** | **High-Momentum Breakout Alpha** (bounded by `slPctOfPrice`) |
| **`COMPRESSED_BREAKOUT`** | **102** | **41.18%** | **`-9.89R`** | **`-0.097R`** | **`0.81`** | **`-$998.51`** | **`7.34%`** | **Toxic Dead-Vol Drawdown Engine** (`FULL_IS` breach + Fold-4 `5.34%` cluster) |
| **`MEAN_REVERT_CHOP`** | **9** | **44.44%** | **`-2.08R`** | **`-0.231R`** | **`0.50`** | **`-$314.52`** | **`2.00%`** | **Pure Whipsaw Drag** |

> **Key Quantitative Insight:** Across `ae75eaa7`'s 277 OOS trades, **100% of positive alpha (`+39.82R`, `+$6,715.90`)** originated in expanding/trending regimes (`CLEAN_TREND` + `VOLATILITY_SHOCK`), whereas **100% of excess drawdown** — including the single `2024-05-17` `FULL_IS` HWM killswitch breach (`10.16%`) and 5 of the 7 full-SL losses inside Fold 4's `5.34%` trough cluster (`volPercentile = 0.5..22.5`) — occurred during dead-volatility `COMPRESSED_BREAKOUT` and `MEAN_REVERT_CHOP`. This empirical finding directly informed Gen-5's `adaptiveRegimeClassifier` gate.

---

### Layer 2: Macro-Adaptation (Closed-Loop Shadow Governance & Phase 5 Promotion)

```
  Frozen Live Snapshot (UTC)
        │
        ├──► Live Execution Path (Baseline / Founder-Approved Live — 0ms Shadow delay)
        │
        └──► Post-Live Promise.allSettled (<= 2000ms timeout, 0 MT5 write imports)
               ├── Slot 1: Baseline Shadow Mirror (100% parity & live spread drift monitor)
               └── Slot 2–3: Staged SHADOW Challengers (with persisted deploymentProfile
                             & per-bar / per-trade adaptiveRegimeSnapshot)
                                   │
                                   ├── Real-Time Auto-Quarantine (shadowGuardrails.js):
                                   │     DD >= 4.50% | >=3 crashes | p95 > 1200ms | Mirror Drift
                                   │
                                   └── Daily Graduation Judge (shadowGraduationJudge.js):
                                         5 Hard Gates (>=30d / >=25 trades, NetR > 0, PF >= 1.15,
                                         DD <= 4.50%, Holdout Decay >= 50%, >=95% Mirror Parity)
                                               │
                                               ├── PASS 5/5 ──► PHASE 5 FOUNDER APPROVAL TICKET
                                               │                (Manual Founder Sign-Off ONLY;
                                               │                 Zero Automated LIVE Switch!)
                                               └── DECAY / FAIL ──► Trigger Blinded Re-Evolution
                                                                    with Regime Attribution Digest
```

---

## 3. Multi-Year & Gen-5 Empirical Summary

### 3.1 Gen-5 Closure Gate Matrix (`stride=1`, Pre-Holdout 4-Fold Purged WFA, Blinded)

Source: `data/phase4i_gen5_closure_audit_blinded.json` (`assertNoHoldoutLeakage` PASS).

| Candidate | Sleeve | OOS Trades | Net R | Exp R | PF | Sharpe | Chained DD | WorstFold DD | Folds | IS/OOS Viol | Stress 2x | Perturb | Stage-2 Verdict |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| Gen-4 Control (`ae75eaa7`) | `M2-exNAS` | 277 | `+27.85R` | `+0.101R` | 1.23 | 1.13 | 4.65% | 5.34% | 4/4 | 0 / 1 | `+4.31R` (PASS) | 2/3 | FAIL (5/7) |
| Gen-5 Slot #1 (`777241ae`) | `M2-exNAS` | 187 | `+39.87R` | `+0.213R` | 1.57 | 1.95 | 4.59% | 3.46% | 4/4 | 0 / 0 | `+23.89R` (PASS) | 3/3 | FAIL (6/7, DD +0.09%) |
| Gen-5 Slot #2 (`34cb43a2`) | `M2-exNAS` | 201 | `+29.23R` | `+0.145R` | 1.36 | 1.40 | 6.14% | 4.59% | 4/4 | 0 / 1 | `+11.39R` (PASS) | 3/3 | FAIL (5/7) |
| **Gen-5 Slot #3 (`fde8d623`)** | **`M2-exNAS`** | **165** | **`+40.69R`** | **`+0.247R`** | **1.69** | **2.12** | **2.84%** | **2.84%** | **4/4** | **0 / 0** | **`+25.00R` (PASS)** | **3/3** | **PASS (7/7 + 6/6)** |
| Gen-5 Slot #1 (`777241ae`) | `M1-exNAS` | 186 | `+28.54R` | `+0.153R` | 1.41 | 1.63 | 3.48% | 3.16% | 4/4 | 0 / 0 | `+12.69R` (PASS) | 3/3 | **PASS (7/7 + 6/6)** |
| **Gen-5 Slot #3 (`fde8d623`)** | **`M1-exNAS`** | **164** | **`+29.99R`** | **`+0.183R`** | **1.52** | **1.85** | **3.91%** | **3.79%** | **3/4** | **0 / 0** | **`+15.32R` (PASS)** | **3/3** | **PASS (7/7 + 6/6)** |

> **Stage 3 Sealed Holdout Outcome (Admin-Only — Isolated in Registry `_sealedAdminOnly`, Never Fed to LLM):**
> Triggered **1×** (`10/10 -> 9/10` remaining) for `fde8d623` (`M2-exNAS` Priority 1). Passed **8 / 8**: `67` trades, **`+17.36R`**, Exp **`+0.259R`** (zero decay vs OOS `+0.247R`), PF **`1.69`** (identical to OOS `1.69`), MaxDD **`3.78%`**, `0` KS / `0` violations -> promoted strictly to **`SHADOW` (Slot 2 of 3; ZERO `LIVE`)**.

### 3.2 Multi-Year Continuous Pre-Holdout Deep-Dive (`2023-12-03 -> 2026-04-23`, `stride=1`)

Source: `data/phase4i_long_horizon_deep_dive_blinded.json` (`assertNoHoldoutLeakage` PASS; MT5 local terminal unreachable with exact `(-10005, 'IPC timeout')`, cleanly fell back without synthetic fabrication to real 3-year TriveInvest `.GK` dataset `data/mt5_history_3y_mixed.json`).

**Continuous Survival Comparison (`M2-exNAS`, `$25k / 0.10` Native Lot):**
- **Locked Gen-0 Baseline (`801dd1e7`):** `150` trades, Gross `-5.37R`, Net `-20.89R`, PF `0.72`, `KS = 1` (halted early 2024).
- **Gen-3 C2 (`30e8d91a`):** `86` trades, Gross `-3.34R`, Net `-12.03R`, PF `0.73`, `KS = 1` (halted early 2024).
- **Gen-4 Slot #3 (`ae75eaa7`):** `106` trades, Gross `-3.85R`, Net `-14.03R`, PF `0.74`, `KS = 1` (halted May 2024).
- **Gen-5 Champion (`fde8d623`):** **ONLY survivor (`KS = 0`)**: **`271` trades**, Gross **`+49.43R`**, Net **`+31.12R`**, Friction `18.31R` (`16.82%`), Exp **`+0.115R`**, PF **`1.29`**, Sharpe **`1.11`**, Sortino **`1.93`**, Payoff **`1.57×`**, Rolling 12m Positive **`83.33%`** (`88.89%` on `M1-exNAS`).

**`fde8d623` Calendar-Year & Macro Regime Breakdown (`M2-exNAS`):**

| Window / Macro Era | Trades | Gross R | Net R | Exp R | PF | Sharpe | MaxDD% | Worst-Mo DD% | KS |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `2023–2024` Transition & Breakout Setup | 152 | `+5.68R` | `-6.21R` | `-0.041R` | 0.91 | -0.47 | 9.83% | 3.06% | 0 |
| `2025 H1` Tariff / Policy Shock | 53 | `+24.40R` | `+21.70R` | `+0.409R` | 2.30 | 3.48 | 1.95% | 2.10% | 0 |
| `2025` Full Calendar Year | 105 | `+39.14R` | `+33.69R` | `+0.321R` | 2.00 | 2.85 | 2.61% | 2.10% | 0 |
| `2025 H2 – 2026` Pre-Holdout Secular Trend | 66 | `+19.35R` | `+15.63R` | `+0.237R` | 1.74 | 1.99 | 2.92% | 1.74% | 0 |
| `2026` Pre-Holdout (`Jan–Apr 23`) | 14 | `+4.61R` | `+3.64R` | `+0.260R` | 1.88 | 1.83 | 1.90% | 1.39% | 0 |

> **Honest Forward Risk Disclosure for Phase 5:** While `fde8d623` completely eliminated all kill-switch breaches and achieved `2.84%` OOS DD (`1.90%–2.92%` across all 2025–2026 regimes) and `3.78%` Sealed Holdout DD, its continuous pre-Holdout replay shows that prolonged flat/choppy low-trend consolidation eras (such as `2024 H1`, where gross alpha was `+5.88R` but net was `-5.60R` after `11.48R` friction, peaking at `9.83%` cumulative DD with `279.75` days recovery) remain the primary macro vulnerability. Phase 5 Shadow governance directly defends against this via the `4.50%` Real-Time Shadow Auto-Quarantine hard stop (`shadowGuardrails.js`) and `>= 50%` Holdout Decay check (`shadowGraduationJudge.js`) before any live capital is ever authorized.

