#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
==============================================================================
mt5_10y_backtest_exporter.py — 5–10 Year Chunked Multi-Regime MT5 Exporter
==============================================================================
Exports maximum broker-served historical OHLC depth across all 11 Trive `.GK`
symbols (`XAUUSD.GK`, `NQ20R.GK`, and 9 FX `.GK` pairs) with 90-day chunked
`copy_rates_range()` + `copy_rates_from_pos()` fallback, strict UTC
normalization, deduplication, ascending sort, zero-NaN validation, and per-
symbol depth / gap diagnostics:

  1. `data/mt5_history_10y_h1.json`     — H1 target: 2016-01-01 -> present (10y)
  2. `data/mt5_history_long_mixed.json` — M15 max depth (XAUUSD & NAS100) +
                                          H1 10y (9 FX pairs)

Zero fabrication guarantee: if MT5 is unreachable or server-caps history
earlier than 2016, logs exact `mt5.last_error()` and exact per-symbol UTC span.
==============================================================================
"""

import argparse
import json
import math
import os
import sys
from datetime import datetime, timedelta, timezone

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

_ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_ROOT_ENV = os.path.join(_ROOT_DIR, ".env")
if os.path.exists(_ROOT_ENV):
    with open(_ROOT_ENV, "r", encoding="utf-8") as _ef:
        for _line in _ef:
            _s = _line.strip()
            if not _s or _s.startswith("#") or "=" not in _s:
                continue
            _k, _v = _s.split("=", 1)
            _k, _v = _k.strip(), _v.strip().strip('"').strip("'")
            if _k and _k not in os.environ:
                os.environ[_k] = _v

BASE_SYMBOLS = [
    "XAUUSD", "NAS100", "GBPUSD", "EURUSD", "AUDUSD", "NZDUSD",
    "USDJPY", "USDCHF", "EURJPY", "GBPJPY", "AUDJPY"
]

MIXED_SYMBOL_TIMEFRAMES = {
    "XAUUSD": "M15",
    "NAS100": "M15",
    "GBPUSD": "H1",
    "EURUSD": "H1",
    "AUDUSD": "H1",
    "NZDUSD": "H1",
    "USDJPY": "H1",
    "USDCHF": "H1",
    "EURJPY": "H1",
    "GBPJPY": "H1",
    "AUDJPY": "H1"
}

TF_MINUTES = {"M15": 15, "H1": 60, "H4": 240}


def resolve_broker_symbol(base_sym, gold_sym):
    if base_sym == "XAUUSD":
        return gold_sym
    if base_sym == "NAS100":
        return os.getenv("NASDAQ_SYMBOL", "").strip() or "NQ20R.GK"
    dot = gold_sym.find(".")
    suffix = gold_sym[dot:] if dot != -1 else ""
    return f"{base_sym}{suffix}"


def _is_valid_price(val):
    try:
        f = float(val)
        return math.isfinite(f) and f > 0.0
    except (TypeError, ValueError):
        return False


def normalize_and_validate_bars(raw_rates, tf_label="H1"):
    """
    Pure validator: deduplicates by UTC epoch, filters any NaN/null/inverted
    OHLC bars, sorts strictly ascending, and computes exact span & gap count.
    Accepts either MT5 rate tuples `(epoch, o, h, l, c, vol, ...)` or dicts.
    """
    by_epoch = {}
    dropped_invalid = 0

    for r in raw_rates or []:
        if isinstance(r, dict):
            ts_raw = r.get("epoch")
            if ts_raw is None and r.get("time"):
                ts_raw = int(datetime.fromisoformat(str(r["time"]).replace("Z", "+00:00")).timestamp())
            o, h, l, c, vol = r.get("open"), r.get("high"), r.get("low"), r.get("close"), r.get("volume", 0)
        else:
            ts_raw = int(r[0])
            o, h, l, c, vol = r[1], r[2], r[3], r[4], (r[5] if len(r) > 5 else 0)

        if ts_raw is None or not (_is_valid_price(o) and _is_valid_price(h) and _is_valid_price(l) and _is_valid_price(c)):
            dropped_invalid += 1
            continue

        o_f, h_f, l_f, c_f = float(o), float(h), float(l), float(c)
        if h_f < max(o_f, c_f) - 1e-9 or l_f > min(o_f, c_f) + 1e-9 or h_f < l_f:
            dropped_invalid += 1
            continue

        ts = int(ts_raw)
        by_epoch[ts] = {
            "time": datetime.fromtimestamp(ts, tz=timezone.utc).isoformat().replace("+00:00", "Z"),
            "open": o_f,
            "high": h_f,
            "low": l_f,
            "close": c_f,
            "volume": int(vol) if vol is not None and math.isfinite(float(vol)) else 0,
            "_epoch": ts
        }

    sorted_epochs = sorted(by_epoch.keys())
    bars = []
    # Count non-weekend trading gaps (> 3x nominal bar step on Mon-Fri, excluding >= 48h weekend closes)
    step_sec = TF_MINUTES.get(tf_label, 60) * 60
    intraday_gap_count = 0
    prev_ts = None
    for ts in sorted_epochs:
        if prev_ts is not None:
            delta = ts - prev_ts
            if step_sec * 3 < delta < 44 * 3600:
                intraday_gap_count += 1
        prev_ts = ts
        entry = dict(by_epoch[ts])
        entry.pop("_epoch", None)
        bars.append(entry)

    meta = {
        "timeframe": tf_label,
        "barsCount": len(bars),
        "droppedInvalidBars": dropped_invalid,
        "intradayGapCount": intraday_gap_count,
        "earliestUtc": bars[0]["time"] if bars else None,
        "latestUtc": bars[-1]["time"] if bars else None,
        "spanYears": round((sorted_epochs[-1] - sorted_epochs[0]) / (365.25 * 86400), 2) if len(sorted_epochs) >= 2 else 0.0
    }
    return bars, meta


def fetch_rates_chunked(mt5, sym, tf, utc_from, utc_to, chunk_days=180):
    """
    Fetches 5-10 years of MT5 rates reliably by stepping backwards from `utc_to`
    to `utc_from` in chunked `copy_rates_range` windows (preventing MT5's
    single-call bar cap and avoiding dozens of empty RPC calls before the
    broker's earliest bar), plus paged `copy_rates_from_pos` backfill when range
    queries stop short of server max history.
    """
    by_epoch = {}
    cur_end = utc_to
    step = timedelta(days=chunk_days)
    empty_streak = 0

    while cur_end > utc_from:
        cur_start = max(utc_from, cur_end - step)
        chunk = mt5.copy_rates_range(sym, tf, cur_start, cur_end)
        if chunk is not None and len(chunk) > 0:
            empty_streak = 0
            for r in chunk:
                by_epoch[int(r[0])] = r
        else:
            empty_streak += 1
            if by_epoch and empty_streak >= 3:
                break
        cur_end = cur_start

    # Backfill / fallback via paged copy_rates_from_pos (handles servers where range misses early bars)
    from_ts = int(utc_from.timestamp())
    to_ts = int(utc_to.timestamp())
    if not by_epoch or min(by_epoch.keys()) > from_ts + 30 * 86400:
        page_size = 50000
        for page_idx in range(8):  # up to 400k bars (~11+ years of M15)
            pos_rates = mt5.copy_rates_from_pos(sym, tf, page_idx * page_size, page_size)
            if pos_rates is None or len(pos_rates) == 0:
                break
            oldest_in_page = None
            added = 0
            for r in pos_rates:
                ts = int(r[0])
                if oldest_in_page is None or ts < oldest_in_page:
                    oldest_in_page = ts
                if from_ts <= ts <= to_ts and ts not in by_epoch:
                    by_epoch[ts] = r
                    added += 1
            if len(pos_rates) < page_size or (oldest_in_page is not None and oldest_in_page <= from_ts):
                break
            if added == 0 and page_idx >= 1:
                break

    return [by_epoch[k] for k in sorted(by_epoch.keys())]


def sample_real_tick_spread(mt5, sym, base, utc_to):
    info = mt5.symbol_info(sym)
    point = info.point if info else 0.00001
    if base == "XAUUSD":
        pip_size = 0.1
    elif base == "NAS100":
        pip_size = 1.0
    elif base.endswith("JPY"):
        pip_size = 0.01
    else:
        pip_size = 0.0001

    tick_from = utc_to - timedelta(days=7)
    ticks = mt5.copy_ticks_range(sym, tick_from, utc_to, mt5.COPY_TICKS_INFO)
    if ticks is None or len(ticks) <= 100:
        return None
    spreads = sorted(
        float(t["ask"] - t["bid"]) / pip_size
        for t in ticks
        if t["ask"] > t["bid"] > 0
    )
    if not spreads:
        return None
    n_sp = len(spreads)
    return {
        "ticksSampled": n_sp,
        "minSpreadPips": round(spreads[0], 2),
        "medianSpreadPips": round(spreads[n_sp // 2], 2),
        "p95SpreadPips": round(spreads[min(n_sp - 1, int(n_sp * 0.95))], 2),
        "p99SpreadPips": round(spreads[min(n_sp - 1, int(n_sp * 0.99))], 2),
        "maxSpreadPips": round(spreads[-1], 2),
        "point": point
    }


def export_mode(mt5, active, gold_sym, mode_label, utc_from, utc_to, out_path, spread_cache):
    tf_map = {
        "M15": mt5.TIMEFRAME_M15,
        "H1": mt5.TIMEFRAME_H1,
        "H4": mt5.TIMEFRAME_H4
    }
    dataset = {
        "exportedAt": utc_to.isoformat().replace("+00:00", "Z"),
        "startDateTarget": utc_from.isoformat().replace("+00:00", "Z"),
        "timeframe": mode_label,
        "timeframesBySymbol": {},
        "depthReportBySymbol": {},
        "brokerServer": active["server"],
        "realTickSpreadStats": {},
        "candlesBySymbol": {}
    }

    print(f"\n=== EXPORTING {mode_label} ({utc_from.strftime('%Y-%m-%d')} -> {utc_to.strftime('%Y-%m-%d')}) -> {out_path} ===", flush=True)
    for base in BASE_SYMBOLS:
        sym = resolve_broker_symbol(base, gold_sym)
        if not mt5.symbol_select(sym, True):
            print(f"[WARN] Gagal mengaktifkan {sym}, dilewati.", flush=True)
            continue

        sym_tf_label = MIXED_SYMBOL_TIMEFRAMES.get(base, "H1") if mode_label == "MIXED" else mode_label
        tf = tf_map[sym_tf_label]

        raw_rates = fetch_rates_chunked(mt5, sym, tf, utc_from, utc_to, chunk_days=180)
        bars, meta = normalize_and_validate_bars(raw_rates, tf_label=sym_tf_label)
        if not bars:
            print(f"[WARN] {sym} ({sym_tf_label}): 0 valid bars returned.", flush=True)
            continue

        if base not in spread_cache:
            spread_cache[base] = sample_real_tick_spread(mt5, sym, base, utc_to)
        if spread_cache[base]:
            dataset["realTickSpreadStats"][base] = spread_cache[base]

        dataset["timeframesBySymbol"][base] = sym_tf_label
        dataset["depthReportBySymbol"][base] = meta
        dataset["candlesBySymbol"][base] = bars
        print(
            f"[OK] {sym:10s} ({sym_tf_label}): {meta['barsCount']:7,d} bars | "
            f"{meta['earliestUtc'][:10]} -> {meta['latestUtc'][:10]} ({meta['spanYears']:.2f}y) | "
            f"gaps={meta['intradayGapCount']} | dropped={meta['droppedInvalidBars']}",
            flush=True
        )

    abs_out = os.path.abspath(out_path)
    os.makedirs(os.path.dirname(abs_out), exist_ok=True)
    with open(abs_out, "w", encoding="utf-8") as f:
        json.dump(dataset, f)
    size_mb = round(os.path.getsize(abs_out) / (1024 * 1024), 2)
    print(f"[SAVED] {out_path} ({size_mb} MB, {len(dataset['candlesBySymbol'])} symbols)", flush=True)
    return dataset


def main():
    parser = argparse.ArgumentParser(
        description="Auto-export 10-year H1 + max-depth mixed M15/H1 TriveInvest .GK historical datasets"
    )
    parser.add_argument("--start-date", type=str, default="2016-01-01", help="Target earliest UTC date (YYYY-MM-DD)")
    parser.add_argument("--out-h1", type=str, default="data/mt5_history_10y_h1.json", help="Output path for 10y H1 dataset")
    parser.add_argument("--out-mixed", type=str, default="data/mt5_history_long_mixed.json", help="Output path for max-depth mixed M15/H1 dataset")
    parser.add_argument("--only", type=str, default="BOTH", choices=["BOTH", "H1", "MIXED"], help="Which dataset(s) to export")
    parser.add_argument("--timeout-ms", type=int, default=25000, help="MT5 initialize timeout in ms")
    args = parser.parse_args()

    from mt5_account import get_active_account, get_gold_symbol
    import MetaTrader5 as mt5

    active = get_active_account()
    gold_sym = get_gold_symbol()
    print(f"[INIT] Connecting to MT5 (server={active['server'] or 'default'}, gold={gold_sym})...", flush=True)

    t_path = active["terminal_path"] if active["terminal_path"] and os.path.exists(active["terminal_path"]) else ""
    init_kwargs = {"timeout": args.timeout_ms}
    if active["login"] and active["password"] and active["server"]:
        init_kwargs.update({
            "login": int(active["login"]),
            "password": active["password"],
            "server": active["server"]
        })
    initialized = mt5.initialize(t_path, **init_kwargs) if t_path else mt5.initialize(**init_kwargs)
    if not initialized:
        print(f"[WARN] Primary mt5.initialize failed ({mt5.last_error()}); trying default terminal attach...", flush=True)
        initialized = mt5.initialize(timeout=args.timeout_ms)
    if not initialized:
        print(f"[ERROR] mt5.initialize gagal: {mt5.last_error()}", file=sys.stderr, flush=True)
        sys.exit(1)

    try:
        if active["login"] and active["password"] and active["server"]:
            if not mt5.login(int(active["login"]), password=active["password"], server=active["server"], timeout=args.timeout_ms):
                print(f"[WARN] mt5.login returned False ({mt5.last_error()}); checking active terminal session...", flush=True)

        term_info = mt5.terminal_info()
        acct_info = mt5.account_info()
        if not term_info or not acct_info:
            print(f"[ERROR] MT5 terminal/account unavailable: {mt5.last_error()}", file=sys.stderr, flush=True)
            sys.exit(1)
        print(f"[MT5] Connected: account=#{acct_info.login} server={acct_info.server} company={acct_info.company}", flush=True)

        utc_to = datetime.now(timezone.utc)
        utc_from = datetime.strptime(args.start_date, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        spread_cache = {}

        if args.only in ("BOTH", "H1"):
            export_mode(mt5, active, gold_sym, "H1", utc_from, utc_to, args.out_h1, spread_cache)
        if args.only in ("BOTH", "MIXED"):
            export_mode(mt5, active, gold_sym, "MIXED", utc_from, utc_to, args.out_mixed, spread_cache)
    finally:
        mt5.shutdown()


if __name__ == "__main__":
    main()
