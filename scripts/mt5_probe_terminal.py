"""
mt5_probe_terminal.py - Akun apa yang sedang login di sebuah terminal64.exe?

Dipakai bootstrap VPS akun kedua untuk menemukan terminal milik akun itu
tanpa menebak path. Hanya membaca: tidak login ulang, tidak trading.

    python mt5_probe_terminal.py "C:\\Program Files\\...\\terminal64.exe"

Mencetak satu baris JSON: {"path", "ok", "login", "server", "algoTrading", "error"}
"""

import json
import sys


def main() -> int:
    path = sys.argv[1] if len(sys.argv) > 1 else ""
    out = {"path": path, "ok": False, "login": None, "server": None, "algoTrading": None, "error": None}
    try:
        import MetaTrader5 as mt5
    except ImportError as exc:
        out["error"] = f"paket MetaTrader5 tidak ada: {exc}"
        print(json.dumps(out))
        return 0
    try:
        if not mt5.initialize(path=path, timeout=60000):
            out["error"] = str(mt5.last_error())
        else:
            acc = mt5.account_info()
            term = mt5.terminal_info()
            out["ok"] = True
            out["login"] = str(acc.login) if acc else None
            out["server"] = acc.server if acc else None
            out["algoTrading"] = bool(term.trade_allowed) if term else None
    except Exception as exc:  # pragma: no cover - tergantung terminal
        out["error"] = str(exc)
    finally:
        try:
            mt5.shutdown()
        except Exception:
            pass
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
