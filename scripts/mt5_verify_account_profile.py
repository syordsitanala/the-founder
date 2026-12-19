"""
mt5_verify_account_profile.py - Uji login akun lewat profil env bridge.

Memakai jalur yang SAMA dengan bridge (apply_account_profile lalu
_connect_mt5 milik executor), jadi bila skrip ini lulus, bridge akun itu
juga bisa login. Hanya membaca akun & spesifikasi simbol: tidak trading.

    set BRIDGE_ACCOUNT_PREFIX=MT5_ACC2
    python mt5_verify_account_profile.py

Mencetak satu baris JSON.
"""

import json
import os
import sys


def main() -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path.insert(0, here)
    out = {"ok": False}
    import mt5_bridge_server as server

    ok, note = server.apply_account_profile(os.getenv("BRIDGE_ACCOUNT_PREFIX", ""))
    out["profile"] = note
    if not ok:
        out["error"] = note
        print(json.dumps(out))
        return 0

    import MetaTrader5 as mt5
    import mt5_trade_executor as executor

    connected, err = executor._connect_mt5()
    if not connected:
        out["error"] = err
        print(json.dumps(out))
        return 0
    try:
        acc = mt5.account_info()
        term = mt5.terminal_info()
        gold = os.getenv("GOLD_SYMBOL", "").strip() or "XAUUSD.GK"
        mt5.symbol_select(gold, True)
        info = mt5.symbol_info(gold)
        out.update({
            "ok": True,
            "login": str(acc.login),
            "expectedLogin": os.getenv("MT5_EXPECTED_LOGIN"),
            "server": acc.server,
            "currency": acc.currency,
            "balance": float(acc.balance),
            "equity": float(acc.equity),
            "leverage": int(acc.leverage),
            "marginMode": "HEDGING" if int(getattr(acc, "margin_mode", 2)) == 2 else "NETTING/EXCHANGE",
            "tradeAllowed": bool(acc.trade_allowed),
            "algoTrading": bool(term.trade_allowed) if term else None,
            "goldSymbol": gold,
            "goldVolumeMin": float(info.volume_min) if info else None,
            "goldVolumeStep": float(info.volume_step) if info else None,
        })
    finally:
        mt5.shutdown()
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
