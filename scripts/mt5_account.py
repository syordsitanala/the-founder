"""
============================================================
mt5_account.py - Sumber Kebenaran Tunggal Akun MT5 (sisi VM)
============================================================
Padanan Python dari src/config/mt5Account.js.

TIDAK ADA nomor akun, server, atau password yang tersimpan di
berkas ini. Seluruh identitas akun HANYA berasal dari
environment variable.

Saklar: IS_ROBOFOREX
    true  -> memakai set env ROBOFOREX_*
    lain  -> memakai set env MT5_* (default)

Environment variable:
    IS_ROBOFOREX        'true' untuk memakai akun RoboForex
    MT5_LOGIN           Login akun default
    MT5_PASSWORD        Password akun default (investor cukup)
    MT5_SERVER          Server akun default
    MT5_BROKER          Nama broker (opsional)
    ROBOFOREX_LOGIN     Login akun RoboForex
    ROBOFOREX_PASSWORD  Password akun RoboForex
    ROBOFOREX_SERVER    Server akun RoboForex
    ROBOFOREX_BROKER    Nama broker RoboForex (opsional)
    MT5_TERMINAL_PATH   Path terminal64.exe (wajib diisi di VM)

Bila env belum diisi, is_configured bernilai False dan pemanggil
WAJIB berhenti dengan pesan jelas - bukan menebak akun pengganti.
============================================================
"""

import os


def is_roboforex_mode():
    """Apakah sistem diarahkan ke set kredensial RoboForex?"""
    return os.getenv("IS_ROBOFOREX", "").strip().lower() == "true"


def get_active_account():
    """
    Mengembalikan identitas akun MT5 aktif, murni dari environment.

    :returns: dict berisi login, password, server, broker,
              terminal_path, is_roboforex, is_configured
    """
    roboforex = is_roboforex_mode()
    prefix = "ROBOFOREX" if roboforex else "MT5"

    def read(suffix):
        return os.getenv("{}_{}".format(prefix, suffix), "").strip()

    login = read("LOGIN")
    server = read("SERVER")

    return {
        "login": login,
        "password": read("PASSWORD"),
        "server": server,
        "broker": read("BROKER") or server,
        "terminal_path": os.getenv("MT5_TERMINAL_PATH", "").strip(),
        "is_roboforex": roboforex,
        "is_configured": bool(login),
    }


def get_gold_symbol():
    """
    Nama simbol emas di broker aktif.

    Tiap broker menamai emas berbeda: 'XAUUSD' (umum), 'XAUUSD.GK'
    (Trive Invest), 'GOLD', dan seterusnya. Salah nama membuat
    symbol_select() gagal diam-diam dan tick jadi kosong.
    """
    return os.getenv("GOLD_SYMBOL", "").strip() or "XAUUSD"


def describe_missing_config():
    """Pesan error yang menyebut env var mana yang harus diisi."""
    prefix = "ROBOFOREX" if is_roboforex_mode() else "MT5"
    return (
        "Kredensial MT5 belum diset. Butuh environment variable "
        "{p}_LOGIN, {p}_PASSWORD, {p}_SERVER, dan MT5_TERMINAL_PATH."
    ).format(p=prefix)


if __name__ == "__main__":
    import json
    acc = get_active_account()
    # Password disensor supaya aman ditampilkan di konsol
    acc["password"] = "<set>" if acc["password"] else "<kosong>"
    acc["gold_symbol"] = get_gold_symbol()
    acc["gold_symbol_source"] = "env GOLD_SYMBOL" if os.getenv("GOLD_SYMBOL", "").strip() else "default (env belum diset)"
    print(json.dumps(acc, indent=2, ensure_ascii=False))

    if not acc["is_configured"]:
        print("\n[!] " + describe_missing_config())

    if not os.getenv("GOLD_SYMBOL", "").strip():
        print("\n[!] GOLD_SYMBOL belum diset, memakai '{}'. "
              "Kalau broker Anda menamai emas berbeda, tick akan kosong.".format(acc["gold_symbol"]))
