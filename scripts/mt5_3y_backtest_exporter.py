#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
==============================================================================
mt5_3y_backtest_exporter.py — Eksporter Histori 3–5 Tahun & Statistik Real-Tick MT5
==============================================================================
Dijalankan langsung di mesin Windows tempat Terminal MetaTrader 5 berjalan
(tanpa batas 1.000 bar HTTP API Bridge) untuk mengekspor:
  1. 3 s/d 5 tahun penuh bar M15 (100.000+ candle per pair x 10 instrumen)
  2. Sampel Real-Tick (`mt5.copy_ticks_range`) guna mengukur rata-rata & persentil
     ke-95 spread riil broker per simbol untuk kalibrasi friksi backtest.

Cara pakai di VPS / PC ber-MT5:
  python scripts/mt5_3y_backtest_exporter.py --years 4 --out data/mt5_history_4y.json
Lalu jalankan seluruh uji WFA, Monte Carlo, & Stress Test 4 tahun penuh:
  node scripts/run_quant_validation.mjs --dataset data/mt5_history_4y.json
==============================================================================
"""

import argparse
import json
import os
import sys
from datetime import datetime, timedelta, timezone

sys.stdout.reconfigure(encoding="utf-8")

# Otomatis baca .env di root proyek bila dijalankan langsung dari terminal lokal/VPS
_ROOT_ENV = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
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

from mt5_account import get_active_account, get_gold_symbol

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


def resolve_broker_symbol(base_sym, gold_sym):
    if base_sym == "XAUUSD":
        return gold_sym
    if base_sym == "NAS100":
        return os.getenv("NASDAQ_SYMBOL", "").strip() or "NQ20R.GK"
    dot = gold_sym.find(".")
    suffix = gold_sym[dot:] if dot != -1 else ""
    return f"{base_sym}{suffix}"


def fetch_rates_chunked(mt5, sym, tf, utc_from, utc_to, chunk_days=90):
    """
    Fetches multi-year MT5 rates reliably across large M15/H1 spans by chunking
    `copy_rates_range` into 90-day windows (avoids MT5's single-call bar cap
    that silently returns 0 bars on 3-year M15 queries), with a `copy_rates_from_pos`
    fallback when needed.
    """
    by_epoch = {}
    cur_start = utc_from
    step = timedelta(days=chunk_days)
    while cur_start < utc_to:
        cur_end = min(utc_to, cur_start + step)
        chunk = mt5.copy_rates_range(sym, tf, cur_start, cur_end)
        if chunk is not None and len(chunk) > 0:
            for r in chunk:
                by_epoch[int(r[0])] = r
        cur_start = cur_end

    if not by_epoch:
        # Fallback: copy_rates_from_pos (handles servers where range queries require paging)
        from_ts = int(utc_from.timestamp())
        to_ts = int(utc_to.timestamp())
        pos_rates = mt5.copy_rates_from_pos(sym, tf, 0, 99999)
        if pos_rates is not None and len(pos_rates) > 0:
            for r in pos_rates:
                ts = int(r[0])
                if from_ts <= ts <= to_ts:
                    by_epoch[ts] = r

    return [by_epoch[k] for k in sorted(by_epoch.keys())]


def main():
    parser = argparse.ArgumentParser(
        description="Export 3-5 years of MT5 OHLC (single TF or MIXED M15+H1) + Real-Tick spread stats"
    )
    parser.add_argument("--years", type=float, default=3.0, help="Jumlah tahun histori (default: 3.0)")
    parser.add_argument(
        "--timeframe",
        type=str,
        default="MIXED",
        choices=["M15", "H1", "H4", "MIXED"],
        help="Timeframe bar: MIXED (XAUUSD/NAS100=M15, 9 FX=H1) atau tunggal (M15/H1/H4)"
    )
    parser.add_argument(
        "--mixed",
        action="store_true",
        help="Shortcut untuk --timeframe MIXED (XAUUSD & NAS100=M15, 9 FX pairs=H1)"
    )
    parser.add_argument("--out", type=str, default=None, help="File JSON output")
    args = parser.parse_args()

    effective_mode = "MIXED" if args.mixed else args.timeframe.upper()
    if not args.out:
        args.out = (
            "data/mt5_history_3y_mixed.json"
            if effective_mode == "MIXED"
            else f"data/mt5_history_multiyear_{effective_mode.lower()}.json"
        )

    import MetaTrader5 as mt5

    active = get_active_account()
    gold_sym = get_gold_symbol()

    t_path = active["terminal_path"] if active["terminal_path"] and os.path.exists(active["terminal_path"]) else ""
    init_kwargs = {}
    if active["login"] and active["password"] and active["server"]:
        init_kwargs = {
            "login": int(active["login"]),
            "password": active["password"],
            "server": active["server"]
        }
    initialized = mt5.initialize(t_path, **init_kwargs) if t_path else mt5.initialize(**init_kwargs)
    if not initialized:
        initialized = mt5.initialize()
    if not initialized:
        print(f"[ERROR] mt5.initialize gagal: {mt5.last_error()}", file=sys.stderr)
        sys.exit(1)

    try:
        if active["login"] and active["password"] and active["server"]:
            if not mt5.login(int(active["login"]), password=active["password"], server=active["server"]):
                print(f"[ERROR] mt5.login gagal: {mt5.last_error()}", file=sys.stderr)
                sys.exit(1)

        tf_map = {
            "M15": mt5.TIMEFRAME_M15,
            "H1": mt5.TIMEFRAME_H1,
            "H4": mt5.TIMEFRAME_H4
        }

        utc_to = datetime.now(timezone.utc)
        utc_from = utc_to - timedelta(days=int(args.years * 365.25))
        tick_from = utc_to - timedelta(days=7)

        dataset = {
            "exportedAt": utc_to.isoformat(),
            "years": args.years,
            "timeframe": effective_mode,
            "timeframesBySymbol": {},
            "brokerServer": active["server"],
            "realTickSpreadStats": {},
            "candlesBySymbol": {}
        }

        for base in BASE_SYMBOLS:
            sym = resolve_broker_symbol(base, gold_sym)
            if not mt5.symbol_select(sym, True):
                print(f"[WARN] Gagal mengaktifkan {sym}, dilewati.")
                continue

            sym_tf_label = MIXED_SYMBOL_TIMEFRAMES.get(base, "H1") if effective_mode == "MIXED" else effective_mode
            tf = tf_map[sym_tf_label]

            rates = fetch_rates_chunked(mt5, sym, tf, utc_from, utc_to, chunk_days=90)
            if not rates:
                print(f"[WARN] {sym} ({sym_tf_label}): 0 bar dikembalikan.")
                continue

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

            # Sampling Real-Tick 7 hari terakhir untuk mengukur distribusi spread asli broker
            ticks = mt5.copy_ticks_range(sym, tick_from, utc_to, mt5.COPY_TICKS_INFO)
            spread_stats = None
            if ticks is not None and len(ticks) > 100:
                spreads = sorted(
                    float(t["ask"] - t["bid"]) / pip_size
                    for t in ticks
                    if t["ask"] > t["bid"] > 0
                )
                if spreads:
                    n_sp = len(spreads)
                    spread_stats = {
                        "ticksSampled": n_sp,
                        "minSpreadPips": round(spreads[0], 2),
                        "medianSpreadPips": round(spreads[n_sp // 2], 2),
                        "p95SpreadPips": round(spreads[min(n_sp - 1, int(n_sp * 0.95))], 2),
                        "p99SpreadPips": round(spreads[min(n_sp - 1, int(n_sp * 0.99))], 2),
                        "maxSpreadPips": round(spreads[-1], 2),
                        "point": point
                    }
                    dataset["realTickSpreadStats"][base] = spread_stats

            bars = [{
                "time": datetime.fromtimestamp(int(r[0]), tz=timezone.utc).isoformat().replace("+00:00", "Z"),
                "open": float(r[1]),
                "high": float(r[2]),
                "low": float(r[3]),
                "close": float(r[4]),
                "volume": int(r[5])
            } for r in rates]

            dataset["timeframesBySymbol"][base] = sym_tf_label
            dataset["candlesBySymbol"][base] = bars
            print(f"[OK] {sym}: {len(bars):,} bar {sym_tf_label} diekspor | Real-Tick Spread: {spread_stats}")

        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump(dataset, f)
        print(f"\n[SELESAI] Dataset tersimpan di {args.out}")
    finally:
        mt5.shutdown()


if __name__ == "__main__":
    main()
