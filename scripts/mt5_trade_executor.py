"""
============================================================================
mt5_trade_executor.py — Institutional Non-Martingale MT5 Executor (Phase 1)
============================================================================
Python-side Hard Mirror of `HARD_RISK_CONSTITUTION` (Locked Tier B):
  • Base Forex Risk / Trade: 0.60% (read-only ceiling; caller CANNOT raise)
  • Min-Lot (0.10) Hard Risk Ceiling: 2.50% ($250 on $10,000)
  • Max Open Portfolio Heat (Unprotected SL Sum): 3.20% (0.00% once SL >= BE)
  • Daily Loss Cap (05:00 WIB & 00:00 UTC): -3.50%
  • Max Concurrent Positions: 3 Unprotected / 4 Total (with BE+)
  • Cluster Open Caps: GOLD=1, INDICES=1, USD_MAJORS=2, JPY_CROSSES=1
  • Max Same-Direction USD Exposure: 2 positions
  • Max Symbol Open: 1 (ZERO Martingale, ZERO Averaging, ZERO Grid)
  • Step-Aware Partial Close (0.20/0.30 lot rounding fix) + 0.10-Lot +1.3R Mid-Ratchet
  • 04:50–05:10 WIB Rollover Shield + +2 Ticks BE Pad @ MFE >= 1.0R
  • Process-wide `MT5_TERMINAL_LOCK` (`RLock`) + `ORDER_IDEMPOTENCY_GUARD`
============================================================================
"""

import math
from datetime import datetime, timedelta, timezone
from types import MappingProxyType
from typing import Any, Dict, List, Optional, Tuple

try:
    import MetaTrader5 as mt5
except ImportError:
    mt5 = None

from mt5_account import describe_missing_config, get_active_account
from mt5_lock import MT5_TERMINAL_LOCK, ORDER_IDEMPOTENCY_GUARD

FOUNDER_MAGIC = 20261130

# Read-only immutable Python mirror of `src/core/riskKernel.js` (Tier B)
HARD_RISK_CONSTITUTION = MappingProxyType({
    "VERSION": "1.0.0-TIER-B",
    "BASE_CAPITAL_USD": 10000.0,
    "BASE_FOREX_RISK_PCT": 0.60,
    "MIN_LOT_HARD_RISK_CEILING_PCT": 2.50,
    "MAX_OPEN_PORTFOLIO_HEAT_PCT": 3.20,
    "DAILY_LOSS_CAP_PCT": 3.50,
    "HWM_TOTAL_DRAWDOWN_KILLSWITCH_PCT": 10.00,
    "CRITICAL_MARGIN_LEVEL_PCT": 250.0,
    "MAX_UNPROTECTED_POSITIONS": 3,
    "MAX_TOTAL_POSITIONS": 4,
    "MAX_LOT_CAP": 5.0,
    "CLUSTER_OPEN_CAPS": MappingProxyType({
        "GOLD": 1,
        "INDICES": 1,
        "USD_MAJORS": 2,
        "JPY_CROSSES": 1,
    }),
    "MAX_SAME_DIRECTION_USD_EXPOSURE": 2,
    "MAX_SYMBOL_OPEN": 1,
    "TP1_CLOSE_RATIO": 0.40,
    "TP2_CLOSE_REMAINING_RATIO": 0.50,
    "MFE_BE_PAD_TRIGGER_R": 1.00,
    "BE_PAD_TICKS": 2,
    "MID_RATCHET_TRIGGER_R": 1.30,
    "MID_RATCHET_LOCK_R": 0.50,
})


def _canonical_base_symbol(raw_symbol: str) -> str:
    clean = str(raw_symbol or "").strip().replace("/", "")
    before_dot = clean.split(".")[0].upper()
    if before_dot == "GOLD" or before_dot.startswith("XAUUSD"):
        return "XAUUSD"
    if before_dot in ("NASDAQ", "US100", "USTEC", "NQ100", "NQ") or before_dot.startswith(("NQ20R", "NAS100")):
        return "NAS100"
    return before_dot[:6] if len(before_dot) >= 6 else (before_dot or "XAUUSD")


def classify_symbol_cluster_and_usd_dir(raw_symbol: str, direction: str) -> Tuple[str, str]:
    base = _canonical_base_symbol(raw_symbol)
    is_buy = str(direction or "BUY").upper() == "BUY"
    if base == "XAUUSD":
        return "GOLD", ("SHORT_USD" if is_buy else "LONG_USD")
    if base == "NAS100":
        return "INDICES", "NEUTRAL"
    if base.endswith("JPY"):
        usd_dir = ("LONG_USD" if is_buy else "SHORT_USD") if base.startswith("USD") else "NEUTRAL"
        return "JPY_CROSSES", usd_dir
    if base.startswith("USD"):
        return "USD_MAJORS", ("LONG_USD" if is_buy else "SHORT_USD")
    if base.endswith("USD"):
        return "USD_MAJORS", ("SHORT_USD" if is_buy else "LONG_USD")
    return "USD_MAJORS", "NEUTRAL"


def is_rollover_blackout_wib(dt_utc: Optional[datetime] = None) -> Tuple[bool, str]:
    now_utc = dt_utc or datetime.now(timezone.utc)
    if now_utc.tzinfo is None:
        now_utc = now_utc.replace(tzinfo=timezone.utc)
    wib = now_utc + timedelta(hours=7)
    dec_min = wib.hour * 60 + wib.minute
    # 04:50 WIB (290) through 05:10 WIB (310)
    blocked = 290 <= dec_min <= 310
    return blocked, f"{wib.hour:02d}:{wib.minute:02d} WIB"


def _quantize_volume(raw_vol: float, vol_min: float, vol_max: float, vol_step: float, hard_cap: float = 5.0) -> float:
    step = vol_step if vol_step and vol_step > 0 else 0.01
    effective_cap = min(hard_cap, HARD_RISK_CONSTITUTION["MAX_LOT_CAP"])
    effective_max = min(vol_max if vol_max > 0 else effective_cap, effective_cap)
    if raw_vol < vol_min:
        return 0.0
    capped = min(raw_vol, effective_max)
    floored = math.floor((capped + 1e-9) / step) * step
    decimals = max(0, int(round(-math.log10(step)))) if step < 1 else 0
    return round(max(vol_min, floored), decimals)


def calculate_step_aware_scale_out(
    current_volume: float,
    tp_level: Any,
    direction: str,
    entry: float,
    stop_loss: float,
    tp1_price: Optional[float] = None,
    mfe_r: Optional[float] = None,
    vol_min: float = 0.10,
    vol_step: float = 0.10,
    tick_size: float = 0.01,
    digits: int = 2,
) -> Dict[str, Any]:
    """
    Pure step-aware partial close & ratchet calculator (mirrors Node RiskKernel):
      • Fixes `math.floor()` truncation for 0.20 lot (0.10 + 0.10) and 0.30 lot (0.10 + 0.10 + 0.10).
      • Implements +1.30R Mid-Ratchet (SL -> +0.50R) on indivisible 1-step lots (0.10 Gold/Nasdaq).
      • Pads Breakeven SL by +2 ticks once MFE >= 1.00R.
    """
    is_buy = str(direction or "BUY").upper() == "BUY"
    cur_vol = float(current_volume or 0.0)
    ent = float(entry or 0.0)
    sl = float(stop_loss or 0.0)
    risk = abs(ent - sl)
    step = vol_step if vol_step and vol_step > 0 else 0.10
    v_min = vol_min if vol_min and vol_min > 0 else step
    decimals = max(0, int(round(-math.log10(step)))) if step < 1 else 0
    is_indivisible = cur_vol < (v_min * 2.0 - 1e-9)

    be_pad = HARD_RISK_CONSTITUTION["BE_PAD_TICKS"] * float(tick_size or (10 ** -digits))
    padded_be = round(ent + be_pad if is_buy else ent - be_pad, digits)
    plain_be = round(ent, digits)
    resolved_tp1 = (
        round(float(tp1_price), digits)
        if tp1_price is not None and float(tp1_price) > 0
        else round(ent + risk * 0.8 if is_buy else ent - risk * 0.8, digits)
    )

    if tp_level in (1.5, "1.5", "MID_RATCHET"):
        if not is_indivisible:
            return {"applicable": False, "partialCloseVolume": 0.0, "newStopLoss": None}
        if mfe_r is not None and float(mfe_r) < HARD_RISK_CONSTITUTION["MID_RATCHET_TRIGGER_R"] - 1e-9:
            return {"applicable": False, "partialCloseVolume": 0.0, "newStopLoss": None}
        lock_r = HARD_RISK_CONSTITUTION["MID_RATCHET_LOCK_R"]
        mid_sl = round(ent + risk * lock_r if is_buy else ent - risk * lock_r, digits)
        return {
            "applicable": True,
            "milestone": "MID_RATCHET_1_3R",
            "partialCloseVolume": 0.0,
            "newStopLoss": mid_sl,
        }

    if tp_level == "BE_PAD_1R":
        return {
            "applicable": True,
            "milestone": "BE_PAD_1R",
            "partialCloseVolume": 0.0,
            "newStopLoss": padded_be,
        }

    if int(float(tp_level)) == 1:
        partial_vol = 0.0
        if not is_indivisible:
            total_steps = int(round(cur_vol / step))
            raw_steps = int(round(total_steps * HARD_RISK_CONSTITUTION["TP1_CLOSE_RATIO"]))
            close_steps = max(1, min(total_steps - 1, raw_steps))
            partial_vol = round(close_steps * step, decimals)
        use_pad = mfe_r is not None and float(mfe_r) >= HARD_RISK_CONSTITUTION["MFE_BE_PAD_TRIGGER_R"] - 1e-9
        return {
            "applicable": True,
            "milestone": "TP1",
            "partialCloseVolume": partial_vol,
            "newStopLoss": padded_be if use_pad else plain_be,
        }

    if int(float(tp_level)) == 2:
        partial_vol = 0.0
        if not is_indivisible:
            total_steps = int(round(cur_vol / step))
            raw_steps = int(math.floor(total_steps * HARD_RISK_CONSTITUTION["TP2_CLOSE_REMAINING_RATIO"] + 1e-9)) or 1
            close_steps = max(1, min(total_steps - 1, raw_steps))
            partial_vol = round(close_steps * step, decimals)
        return {
            "applicable": True,
            "milestone": "TP2",
            "partialCloseVolume": partial_vol,
            "newStopLoss": resolved_tp1,
        }

    return {"applicable": False, "partialCloseVolume": 0.0, "newStopLoss": None}


def _connect_mt5():
    if mt5 is None:
        return False, "Package MetaTrader5 belum terpasang di Python VPS."
    active = get_active_account()
    if not active["is_configured"] or not active["password"] or not active["server"]:
        return False, describe_missing_config()
    terminal_path = active["terminal_path"]
    ok = mt5.initialize(path=terminal_path) if terminal_path else mt5.initialize()
    if not ok:
        return False, f"Gagal inisialisasi terminal MT5: {mt5.last_error()}"
    if not mt5.login(int(active["login"]), password=active["password"], server=active["server"]):
        err = mt5.last_error()
        mt5.shutdown()
        return False, f"Gagal login MT5 #{active['login']}: {err}"
    return True, None


def _resolve_filling_modes(symbol_info) -> List[int]:
    filling = getattr(symbol_info, "filling_mode", 0) or 0
    modes: List[int] = []
    if filling & 1:
        modes.append(mt5.ORDER_FILLING_FOK)
    if filling & 2:
        modes.append(mt5.ORDER_FILLING_IOC)
    modes.append(mt5.ORDER_FILLING_RETURN)
    # Deduplicate preserving order
    seen = set()
    ordered = []
    for m in modes:
        if m not in seen:
            seen.add(m)
            ordered.append(m)
    return ordered


def _resolve_filling_mode(symbol_info) -> int:
    return _resolve_filling_modes(symbol_info)[0]


def _session_realized_pnl_usd() -> float:
    """
    Computes worst realized PnL across both local day start and institutional
    session rollover (07:00 broker time = 05:00 WIB) so midnight boundary shifts
    cannot hide daily losses.
    """
    now = datetime.now()
    local_midnight = datetime(now.year, now.month, now.day)
    session_anchor = now.replace(hour=7, minute=0, second=0, microsecond=0)
    if now.hour < 7:
        session_anchor = session_anchor - timedelta(days=1)

    earliest = min(local_midnight, session_anchor)
    deals = mt5.history_deals_get(earliest, now + timedelta(minutes=5))
    if not deals:
        return 0.0

    pnl_local = 0.0
    pnl_session = 0.0
    local_ts = local_midnight.timestamp()
    session_ts = session_anchor.timestamp()

    for d in deals:
        if getattr(d, "entry", 0) in (1, 2):  # DEAL_ENTRY_OUT / INOUT
            net = float(d.profit or 0.0) + float(d.commission or 0.0) + float(d.swap or 0.0)
            d_time = float(getattr(d, "time", 0) or 0)
            if d_time >= local_ts:
                pnl_local += net
            if d_time >= session_ts:
                pnl_session += net

    return round(min(pnl_local, pnl_session), 2)


def _is_pos_protected_at_be(pos) -> bool:
    open_p = float(getattr(pos, "price_open", 0.0) or 0.0)
    sl_p = float(getattr(pos, "sl", 0.0) or 0.0)
    if open_p <= 0 or sl_p <= 0:
        return False
    is_buy = int(getattr(pos, "type", 0)) == 0
    return (sl_p >= open_p - 1e-9) if is_buy else (sl_p <= open_p + 1e-9)


def _compute_live_portfolio_heat(all_positions, equity: float) -> Dict[str, Any]:
    unprotected_usd = 0.0
    unprotected_count = 0
    protected_count = 0
    cluster_counts = {"GOLD": 0, "INDICES": 0, "USD_MAJORS": 0, "JPY_CROSSES": 0}
    usd_dirs = {"LONG_USD": 0, "SHORT_USD": 0}
    open_bases = set()

    for p in all_positions or []:
        base = _canonical_base_symbol(p.symbol)
        is_buy = int(getattr(p, "type", 0)) == 0
        dir_str = "BUY" if is_buy else "SELL"
        cluster, usd_dir = classify_symbol_cluster_and_usd_dir(base, dir_str)

        open_bases.add(base)
        cluster_counts[cluster] = cluster_counts.get(cluster, 0) + 1
        if usd_dir in usd_dirs:
            usd_dirs[usd_dir] += 1

        if _is_pos_protected_at_be(p):
            protected_count += 1
            continue

        unprotected_count += 1
        sl_p = float(getattr(p, "sl", 0.0) or 0.0)
        open_p = float(getattr(p, "price_open", 0.0) or 0.0)
        vol = float(getattr(p, "volume", 0.0) or 0.0)
        if sl_p <= 0:
            unprotected_usd += equity * (HARD_RISK_CONSTITUTION["MAX_OPEN_PORTFOLIO_HEAT_PCT"] / 100.0)
            continue

        order_t = mt5.ORDER_TYPE_BUY if is_buy else mt5.ORDER_TYPE_SELL
        calc_loss = mt5.order_calc_profit(order_t, p.symbol, vol, open_p, sl_p)
        if calc_loss is not None and abs(calc_loss) > 0:
            unprotected_usd += abs(float(calc_loss))
        else:
            s_info = mt5.symbol_info(p.symbol)
            t_size = float(getattr(s_info, "trade_tick_size", 0.0) or getattr(s_info, "point", 0.00001) or 0.00001)
            t_val = float(getattr(s_info, "trade_tick_value", 1.0) or 1.0)
            unprotected_usd += (abs(open_p - sl_p) / t_size) * t_val * vol

    eq_safe = max(float(equity), 1.0)
    return {
        "unprotectedHeatUsd": round(unprotected_usd, 2),
        "unprotectedHeatPct": round((unprotected_usd / eq_safe) * 100.0, 2),
        "unprotectedCount": unprotected_count,
        "protectedCount": protected_count,
        "totalCount": unprotected_count + protected_count,
        "clusterCounts": cluster_counts,
        "usdDirectionalCounts": usd_dirs,
        "openBases": open_bases,
    }


def execute_signal_order(payload: dict) -> dict:
    dry_run = bool(payload.get("dryRun", True))
    idem_key = str(payload.get("idempotencyKey") or "").strip() or None

    if not dry_run and idem_key:
        cached = ORDER_IDEMPOTENCY_GUARD.get(idem_key)
        if cached is not None:
            cached["duplicateBlocked"] = True
            return cached

    with MT5_TERMINAL_LOCK:
        if not dry_run and idem_key:
            cached = ORDER_IDEMPOTENCY_GUARD.get(idem_key)
            if cached is not None:
                cached["duplicateBlocked"] = True
                return cached
        res = _execute_signal_order_locked(payload, dry_run=dry_run)
        if not dry_run and idem_key and res.get("success"):
            ORDER_IDEMPOTENCY_GUARD.record(idem_key, res)
        return res


def _execute_signal_order_locked(payload: dict, dry_run: bool = True) -> dict:
    # Edge-Case #2: Rollover Spread Blackout (04:50–05:10 WIB)
    in_rollover, wib_str = is_rollover_blackout_wib()
    if in_rollover and not payload.get("ignoreTimeWindowForTest"):
        return {
            "success": False,
            "reason": "ROLLOVER_SPREAD_SHIELD",
            "detail": f"Eksekusi ditahan selama jendela pelebaran spread rollover ({wib_str}).",
        }

    ok, err = _connect_mt5()
    if not ok:
        return {"success": False, "reason": "MT5_CONNECT_FAILED", "error": err}

    try:
        acc = mt5.account_info()
        term = mt5.terminal_info()
        if not acc:
            return {"success": False, "reason": "NO_ACCOUNT_INFO", "error": "Gagal membaca account_info MT5."}
        if not getattr(acc, "trade_allowed", True):
            return {
                "success": False,
                "reason": "INVESTOR_READONLY_ACCOUNT",
                "detail": f"Akun #{acc.login} menggunakan Investor Password (read-only) — ganti dengan Master Password trading.",
            }
        if term is not None and not getattr(term, "trade_allowed", True):
            return {
                "success": False,
                "reason": "ALGO_TRADING_BUTTON_OFF",
                "detail": "Tombol 'Algo Trading' di toolbar atas aplikasi MetaTrader 5 pada VPS masih MERAH (mati) — klik agar HIJAU!",
            }

        margin_lvl = float(getattr(acc, "margin_level", 0.0) or 0.0)
        if 0 < margin_lvl < HARD_RISK_CONSTITUTION["CRITICAL_MARGIN_LEVEL_PCT"]:
            return {
                "success": False,
                "reason": "MARGIN_LEVEL_CRITICAL",
                "detail": f"Margin level {margin_lvl:.1f}% di bawah lantai aman {HARD_RISK_CONSTITUTION['CRITICAL_MARGIN_LEVEL_PCT']:.0f}%.",
            }

        symbol_candidates = payload.get("symbolCandidates") or [payload.get("brokerSymbol") or payload.get("symbol")]
        resolved_sym = None
        sym_info = None
        for cand in symbol_candidates:
            if not cand:
                continue
            if mt5.symbol_select(cand, True):
                info = mt5.symbol_info(cand)
                if info is not None:
                    resolved_sym = cand
                    sym_info = info
                    break

        if not resolved_sym or sym_info is None:
            return {"success": False, "reason": "UNKNOWN_SYMBOL", "error": f"Simbol tidak ditemukan: {symbol_candidates}"}

        direction = str(payload.get("direction") or "BUY").upper()
        is_buy = direction == "BUY"

        # HARD INVARIANT #2: Never allow HTTP payload to exceed Locked Tier B ceilings!
        req_risk = float(payload.get("riskPercent") or HARD_RISK_CONSTITUTION["BASE_FOREX_RISK_PCT"])
        risk_pct = max(0.05, min(req_risk, HARD_RISK_CONSTITUTION["BASE_FOREX_RISK_PCT"]))

        req_min_lot_cap = float(payload.get("minLotMaxRiskPct") or HARD_RISK_CONSTITUTION["MIN_LOT_HARD_RISK_CEILING_PCT"])
        min_lot_max_risk_pct = max(risk_pct, min(req_min_lot_cap, HARD_RISK_CONSTITUTION["MIN_LOT_HARD_RISK_CEILING_PCT"]))

        req_daily_cap = abs(float(payload.get("maxDailyLossPct") or HARD_RISK_CONSTITUTION["DAILY_LOSS_CAP_PCT"]))
        max_daily_loss_pct = min(req_daily_cap, HARD_RISK_CONSTITUTION["DAILY_LOSS_CAP_PCT"])

        req_heat_cap = abs(float(payload.get("maxOpenHeatPct") or HARD_RISK_CONSTITUTION["MAX_OPEN_PORTFOLIO_HEAT_PCT"]))
        max_open_heat_pct = min(req_heat_cap, HARD_RISK_CONSTITUTION["MAX_OPEN_PORTFOLIO_HEAT_PCT"])

        max_spread_price = float(payload.get("maxSpreadPrice") or 0.0)
        stop_loss = float(payload.get("stopLoss") or 0.0)
        take_profits = payload.get("takeProfits") or []
        tp3_price = float(take_profits[-1]["price"]) if take_profits else 0.0

        # 1. Hard Daily Loss Circuit Breaker (-3.50%)
        today_closed_pnl = _session_realized_pnl_usd()
        floating_pnl = float(acc.equity - acc.balance)
        today_net_pnl = today_closed_pnl + floating_pnl
        start_day_ref = max(float(acc.balance) - today_closed_pnl, HARD_RISK_CONSTITUTION["BASE_CAPITAL_USD"] * 0.5, 1.0)
        today_loss_pct = (today_net_pnl / start_day_ref) * 100.0
        if today_loss_pct <= -max_daily_loss_pct:
            return {
                "success": False,
                "reason": "DAILY_LOSS_CAP_HIT",
                "detail": f"Circuit breaker aktif: rugi harian {today_loss_pct:.2f}% mencapai batas -{max_daily_loss_pct:.2f}%.",
            }

        # 2. Portfolio Exposure, Anti-Averaging, Cluster Caps, & USD Beta Cap
        all_open = mt5.positions_get() or []
        heat = _compute_live_portfolio_heat(all_open, float(acc.equity))
        base_sym = _canonical_base_symbol(resolved_sym)
        cluster, cand_usd_dir = classify_symbol_cluster_and_usd_dir(base_sym, direction)

        if base_sym in heat["openBases"]:
            return {
                "success": False,
                "reason": "POSITION_ALREADY_OPEN",
                "detail": f"Sudah ada posisi aktif pada {base_sym} (MAX_SYMBOL_OPEN = 1; anti-averaging).",
            }

        cluster_cap = HARD_RISK_CONSTITUTION["CLUSTER_OPEN_CAPS"].get(cluster, 1)
        if heat["clusterCounts"].get(cluster, 0) >= cluster_cap:
            return {
                "success": False,
                "reason": "CLUSTER_MAX_OPEN",
                "detail": f"Klaster {cluster} sudah mencapai batas {cluster_cap} posisi aktif.",
            }

        if cand_usd_dir in ("LONG_USD", "SHORT_USD"):
            curr_usd_count = heat["usdDirectionalCounts"].get(cand_usd_dir, 0)
            if curr_usd_count >= HARD_RISK_CONSTITUTION["MAX_SAME_DIRECTION_USD_EXPOSURE"]:
                return {
                    "success": False,
                    "reason": "USD_DIRECTIONAL_CAP_REACHED",
                    "detail": f"Eksposur searah {cand_usd_dir} sudah mencapai batas {HARD_RISK_CONSTITUTION['MAX_SAME_DIRECTION_USD_EXPOSURE']} posisi.",
                }

        if heat["totalCount"] >= HARD_RISK_CONSTITUTION["MAX_TOTAL_POSITIONS"]:
            return {
                "success": False,
                "reason": "MAX_TOTAL_POSITIONS_REACHED",
                "detail": f"Total posisi aktif sudah mencapai batas {HARD_RISK_CONSTITUTION['MAX_TOTAL_POSITIONS']}.",
            }

        if heat["unprotectedCount"] >= HARD_RISK_CONSTITUTION["MAX_UNPROTECTED_POSITIONS"]:
            return {
                "success": False,
                "reason": "MAX_UNPROTECTED_POSITIONS_REACHED",
                "detail": f"Sudah ada {heat['unprotectedCount']} posisi belum Breakeven (maks {HARD_RISK_CONSTITUTION['MAX_UNPROTECTED_POSITIONS']}).",
            }

        tick = mt5.symbol_info_tick(resolved_sym)
        if not tick or not (tick.ask and tick.bid):
            return {"success": False, "reason": "NO_LIVE_TICK", "error": f"Tick live {resolved_sym} belum tersedia."}

        exec_price = float(tick.ask if is_buy else tick.bid)
        live_spread_price = abs(float(tick.ask) - float(tick.bid))

        # 3. Live Spread Filter
        if max_spread_price > 0 and live_spread_price > max_spread_price:
            return {
                "success": False,
                "reason": "SPREAD_TOO_WIDE",
                "detail": f"Spread live {resolved_sym} terlalu lebar ({live_spread_price:.5f} > batas {max_spread_price:.5f}).",
            }

        # 4. Fixed Fractional Sizing + 2.50% Min-Lot Hard Ceiling
        order_type = mt5.ORDER_TYPE_BUY if is_buy else mt5.ORDER_TYPE_SELL
        loss_per_one_lot = mt5.order_calc_profit(order_type, resolved_sym, 1.0, exec_price, stop_loss)
        if loss_per_one_lot is None or abs(loss_per_one_lot) <= 0:
            tick_size = float(sym_info.trade_tick_size or sym_info.point or 0.00001)
            tick_val = float(sym_info.trade_tick_value or 1.0)
            loss_per_one_lot = -(abs(exec_price - stop_loss) / tick_size) * tick_val

        risk_budget_usd = float(acc.equity) * (risk_pct / 100.0)
        min_lot_cap_usd = float(acc.equity) * (min_lot_max_risk_pct / 100.0)
        unit_loss_usd = max(abs(float(loss_per_one_lot)), 1e-6)
        raw_lot = risk_budget_usd / unit_loss_usd
        vol_min = float(sym_info.volume_min or 0.01)
        vol_max = float(sym_info.volume_max or 100.0)
        vol_step = float(sym_info.volume_step or 0.01)

        if raw_lot < vol_min:
            min_lot_risk_usd = vol_min * unit_loss_usd
            if min_lot_risk_usd <= min_lot_cap_usd + 1e-6:
                decimals = max(0, int(round(-math.log10(vol_step)))) if vol_step < 1 else 0
                volume = round(vol_min, decimals)
            else:
                return {
                    "success": False,
                    "reason": "MIN_LOT_EXCEEDS_HARD_CEILING",
                    "detail": (
                        f"Risiko minimum {vol_min} lot pada {resolved_sym} adalah ${min_lot_risk_usd:.2f} "
                        f"({(min_lot_risk_usd / float(acc.equity)) * 100:.2f}%), melampaui plafon terkunci "
                        f"${min_lot_cap_usd:.2f} ({min_lot_max_risk_pct:.2f}%)."
                    ),
                }
        else:
            volume = _quantize_volume(
                raw_lot,
                vol_min,
                vol_max,
                vol_step,
                float(payload.get("maxLotCap") or HARD_RISK_CONSTITUTION["MAX_LOT_CAP"]),
            )

        actual_risk_usd = round(volume * unit_loss_usd, 2)

        # 5. Total Open Portfolio Heat Gate (<= 3.20% Unprotected SL Sum)
        projected_heat_usd = round(heat["unprotectedHeatUsd"] + actual_risk_usd, 2)
        projected_heat_pct = round((projected_heat_usd / max(float(acc.equity), 1.0)) * 100.0, 2)
        if projected_heat_pct > max_open_heat_pct + 1e-6:
            return {
                "success": False,
                "reason": "PORTFOLIO_HEAT_CAP_EXCEEDED",
                "detail": (
                    f"Total risiko terbuka akan menjadi {projected_heat_pct:.2f}% (${projected_heat_usd:.2f}), "
                    f"melebihi batas aman {max_open_heat_pct:.2f}% (heat saat ini: {heat['unprotectedHeatPct']:.2f}%)."
                ),
            }

        digits = int(sym_info.digits)
        req = {
            "action": mt5.TRADE_ACTION_DEAL,
            "symbol": resolved_sym,
            "volume": volume,
            "type": order_type,
            "price": round(exec_price, digits),
            "sl": round(stop_loss, digits),
            "tp": round(tp3_price, digits) if tp3_price > 0 else 0.0,
            "deviation": 20,
            "magic": FOUNDER_MAGIC,
            "comment": str(payload.get("comment") or f"TF-{direction}")[:31],
            "type_time": mt5.ORDER_TIME_GTC,
            "type_filling": _resolve_filling_mode(sym_info),
        }

        check = mt5.order_check(req)
        margin_required = round(float(getattr(check, "margin", 0.0) or 0.0), 2) if check else None

        summary = {
            "success": True,
            "dryRun": dry_run,
            "accountLogin": str(acc.login),
            "equity": round(float(acc.equity), 2),
            "symbol": resolved_sym,
            "direction": direction,
            "volume": volume,
            "execPrice": round(exec_price, digits),
            "stopLoss": round(stop_loss, digits),
            "tp3": round(tp3_price, digits) if tp3_price > 0 else None,
            "riskPercent": risk_pct,
            "riskBudgetUsd": round(risk_budget_usd, 2),
            "actualRiskUsd": actual_risk_usd,
            "projectedHeatPct": projected_heat_pct,
            "liveSpreadPrice": round(live_spread_price, digits + 1),
            "marginRequiredUsd": margin_required,
            "orderCheckRetcode": int(getattr(check, "retcode", -1)) if check else None,
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }

        if dry_run:
            return summary

        result = mt5.order_send(req)
        if result is None or result.retcode != mt5.TRADE_RETCODE_DONE:
            return {
                "success": False,
                "reason": "ORDER_SEND_REJECTED",
                "retcode": int(getattr(result, "retcode", -1)) if result else None,
                "error": getattr(result, "comment", "order_send gagal") if result else str(mt5.last_error()),
                "preview": summary,
            }

        summary["ticket"] = int(result.order or result.deal)
        summary["filledPrice"] = float(result.price or exec_price)
        return summary
    finally:
        mt5.shutdown()


def manage_signal_milestone(payload: dict) -> dict:
    with MT5_TERMINAL_LOCK:
        return _manage_signal_milestone_locked(payload)


def _manage_signal_milestone_locked(payload: dict) -> dict:
    if not payload.get("emergency"):
        in_rollover, wib_str = is_rollover_blackout_wib()
        if in_rollover and not payload.get("ignoreTimeWindowForTest"):
            return {"success": True, "skipped": "ROLLOVER_SPREAD_SHIELD", "wibTime": wib_str}

    ok, err = _connect_mt5()
    if not ok:
        return {"success": False, "reason": "MT5_CONNECT_FAILED", "error": err}

    try:
        req_ticket = payload.get("ticket")
        symbol_candidates = payload.get("symbolCandidates") or [payload.get("brokerSymbol") or payload.get("symbol")]
        tp_level = payload.get("tpLevel", 1)
        dry_run = bool(payload.get("dryRun", True))

        target_pos = None
        if req_ticket:
            by_ticket = mt5.positions_get(ticket=int(req_ticket)) or []
            if by_ticket:
                target_pos = by_ticket[0]

        if target_pos is None:
            for cand in symbol_candidates:
                if not cand:
                    continue
                positions = mt5.positions_get(symbol=cand) or []
                matched = [p for p in positions if int(getattr(p, "magic", 0)) == FOUNDER_MAGIC]
                if matched:
                    target_pos = matched[0]
                    break

        if target_pos is None:
            return {"success": True, "skipped": "NO_MATCHING_OPEN_POSITION"}

        sym_info = mt5.symbol_info(target_pos.symbol)
        digits = int(sym_info.digits) if sym_info else 5
        vol_min = float(sym_info.volume_min or 0.10) if sym_info else 0.10
        vol_step = float(sym_info.volume_step or 0.10) if sym_info else 0.10
        tick_size = float(sym_info.trade_tick_size or sym_info.point or (10 ** -digits)) if sym_info else (10 ** -digits)

        is_buy_pos = int(target_pos.type) == 0
        dir_str = "BUY" if is_buy_pos else "SELL"
        entry_ref = float(payload.get("entry") or target_pos.price_open)
        sl_ref = float(payload.get("stopLoss") or target_pos.sl or entry_ref)

        scale_plan = calculate_step_aware_scale_out(
            current_volume=float(target_pos.volume),
            tp_level=tp_level,
            direction=dir_str,
            entry=entry_ref,
            stop_loss=sl_ref,
            tp1_price=payload.get("tp1Price"),
            mfe_r=payload.get("mfeR"),
            vol_min=vol_min,
            vol_step=vol_step,
            tick_size=tick_size,
            digits=digits,
        )

        if not scale_plan.get("applicable"):
            return {"success": True, "skipped": "MILESTONE_NOT_APPLICABLE", "detail": scale_plan}

        partial_vol = float(scale_plan.get("partialCloseVolume") or 0.0)
        computed_sl = scale_plan.get("newStopLoss")
        explicit_sl = float(payload.get("newStopLoss") or 0.0)
        candidate_sl = round(computed_sl if computed_sl is not None else explicit_sl, digits)

        # Monotonic SL ratchet guard: never worsen an already tighter SL!
        cur_sl = float(target_pos.sl or 0.0)
        effective_sl = candidate_sl
        if cur_sl > 0 and candidate_sl > 0:
            if is_buy_pos and cur_sl > candidate_sl:
                effective_sl = cur_sl
            elif (not is_buy_pos) and cur_sl < candidate_sl:
                effective_sl = cur_sl

        report = {
            "success": True,
            "dryRun": dry_run,
            "ticket": int(target_pos.ticket),
            "symbol": target_pos.symbol,
            "tpLevel": tp_level,
            "milestone": scale_plan.get("milestone"),
            "currentVolume": float(target_pos.volume),
            "partialCloseVolume": partial_vol,
            "newStopLoss": effective_sl if effective_sl > 0 else cur_sl,
        }
        if dry_run:
            return report

        if partial_vol > 0:
            tick = mt5.symbol_info_tick(target_pos.symbol)
            close_type = mt5.ORDER_TYPE_SELL if is_buy_pos else mt5.ORDER_TYPE_BUY
            close_price = float(tick.bid if is_buy_pos else tick.ask)
            close_req = {
                "action": mt5.TRADE_ACTION_DEAL,
                "position": int(target_pos.ticket),
                "symbol": target_pos.symbol,
                "volume": partial_vol,
                "type": close_type,
                "price": round(close_price, digits),
                "deviation": 20,
                "magic": FOUNDER_MAGIC,
                "comment": f"TF-{scale_plan.get('milestone', 'TP')}-Part"[:31],
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": _resolve_filling_mode(sym_info),
            }
            c_res = mt5.order_send(close_req)
            report["partialClosedOk"] = bool(c_res and c_res.retcode == mt5.TRADE_RETCODE_DONE)

        if effective_sl > 0 and abs(effective_sl - cur_sl) > 1e-9:
            mod_req = {
                "action": mt5.TRADE_ACTION_SLTP,
                "position": int(target_pos.ticket),
                "symbol": target_pos.symbol,
                "sl": round(effective_sl, digits),
                "tp": float(target_pos.tp),
            }
            m_res = mt5.order_send(mod_req)
            report["slModifiedOk"] = bool(m_res and m_res.retcode == mt5.TRADE_RETCODE_DONE)

        return report
    finally:
        mt5.shutdown()


def cancel_pending_orders(payload: dict) -> dict:
    with MT5_TERMINAL_LOCK:
        ok, err = _connect_mt5()
        if not ok:
            return {"success": False, "reason": "MT5_CONNECT_FAILED", "error": err}
        try:
            dry_run = bool(payload.get("dryRun", True))
            founder_only = bool(payload.get("founderOnly", True))
            orders = mt5.orders_get() or []
            targets = [
                o for o in orders
                if (not founder_only) or int(getattr(o, "magic", 0) or 0) == FOUNDER_MAGIC
            ]
            if dry_run:
                return {
                    "success": True,
                    "dryRun": True,
                    "matchedPendingOrders": len(targets),
                    "cancelledPendingOrders": 0,
                    "tickets": [int(o.ticket) for o in targets],
                }
            cancelled = 0
            for o in targets:
                req = {"action": mt5.TRADE_ACTION_REMOVE, "order": int(o.ticket)}
                res = mt5.order_send(req)
                if res and res.retcode == mt5.TRADE_RETCODE_DONE:
                    cancelled += 1
            return {
                "success": True,
                "dryRun": False,
                "matchedPendingOrders": len(targets),
                "cancelledPendingOrders": cancelled,
            }
        finally:
            mt5.shutdown()


def _close_position_with_fallback(pos, deviation: int = 30) -> bool:
    sym_info = mt5.symbol_info(pos.symbol)
    digits = int(sym_info.digits) if sym_info else 5
    is_buy = int(pos.type) == 0
    close_type = mt5.ORDER_TYPE_SELL if is_buy else mt5.ORDER_TYPE_BUY
    filling_modes = _resolve_filling_modes(sym_info)

    for attempt in range(3):
        tick = mt5.symbol_info_tick(pos.symbol)
        if not tick:
            break
        close_price = float(tick.bid if is_buy else tick.ask)
        for f_mode in filling_modes:
            req = {
                "action": mt5.TRADE_ACTION_DEAL,
                "position": int(pos.ticket),
                "symbol": pos.symbol,
                "volume": float(pos.volume),
                "type": close_type,
                "price": round(close_price, digits),
                "deviation": deviation + attempt * 15,
                "magic": FOUNDER_MAGIC,
                "comment": "TF-RiskGuard-Close",
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": f_mode,
            }
            res = mt5.order_send(req)
            if res and res.retcode == mt5.TRADE_RETCODE_DONE:
                return True
    return False


def protect_weekend_positions(payload: dict) -> dict:
    with MT5_TERMINAL_LOCK:
        ok, err = _connect_mt5()
        if not ok:
            return {"success": False, "reason": "MT5_CONNECT_FAILED", "error": err}
        try:
            dry_run = bool(payload.get("dryRun", True))
            actions = payload.get("actions") or []
            if dry_run:
                return {"success": True, "dryRun": True, "planned": len(actions), "executedCount": 0}

            executed = 0
            for act in actions:
                ticket = act.get("ticket")
                if not ticket:
                    continue
                pos_list = mt5.positions_get(ticket=int(ticket)) or []
                if not pos_list:
                    continue
                pos = pos_list[0]
                if act.get("action") == "TIGHTEN_TO_BE" and act.get("newStopLoss"):
                    sym_info = mt5.symbol_info(pos.symbol)
                    digits = int(sym_info.digits) if sym_info else 5
                    mod = {
                        "action": mt5.TRADE_ACTION_SLTP,
                        "position": int(pos.ticket),
                        "symbol": pos.symbol,
                        "sl": round(float(act["newStopLoss"]), digits),
                        "tp": float(pos.tp),
                    }
                    r = mt5.order_send(mod)
                    if r and r.retcode == mt5.TRADE_RETCODE_DONE:
                        executed += 1
                    elif _close_position_with_fallback(pos):
                        executed += 1
                elif act.get("action") == "FLATTEN_MARKET":
                    if _close_position_with_fallback(pos):
                        executed += 1
            return {"success": True, "dryRun": False, "planned": len(actions), "executedCount": executed}
        finally:
            mt5.shutdown()


def emergency_flatten_all(payload: dict) -> dict:
    with MT5_TERMINAL_LOCK:
        ok, err = _connect_mt5()
        if not ok:
            return {"success": False, "reason": "MT5_CONNECT_FAILED", "error": err}
        try:
            dry_run = bool(payload.get("dryRun", True))
            founder_only = bool(payload.get("founderOnly", False))

            orders = mt5.orders_get() or []
            target_orders = [
                o for o in orders
                if (not founder_only) or int(getattr(o, "magic", 0) or 0) == FOUNDER_MAGIC
            ]
            positions = mt5.positions_get() or []
            target_positions = [
                p for p in positions
                if (not founder_only) or int(getattr(p, "magic", 0) or 0) == FOUNDER_MAGIC
            ]

            if dry_run:
                return {
                    "success": True,
                    "dryRun": True,
                    "matchedPositions": len(target_positions),
                    "closedPositions": 0,
                    "matchedPendingOrders": len(target_orders),
                    "cancelledPendingOrders": 0,
                }

            cancelled = 0
            for o in target_orders:
                res = mt5.order_send({"action": mt5.TRADE_ACTION_REMOVE, "order": int(o.ticket)})
                if res and res.retcode == mt5.TRADE_RETCODE_DONE:
                    cancelled += 1

            closed = 0
            for p in target_positions:
                if _close_position_with_fallback(p, deviation=50):
                    closed += 1

            return {
                "success": True,
                "dryRun": False,
                "matchedPositions": len(target_positions),
                "closedPositions": closed,
                "matchedPendingOrders": len(target_orders),
                "cancelledPendingOrders": cancelled,
            }
        finally:
            mt5.shutdown()
