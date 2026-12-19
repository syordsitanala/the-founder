"""
Bridge akun kedua PALSU untuk uji integrasi Node <-> Python lewat HTTP.

Memakai app asli (mt5_bridge_server.build_app + mt5_fastapi_bridge terkunci)
dan mesin order manual asli, tetapi terminal MetaTrader5 diganti terminal
palsu dari tests/test_mt5_manual_order.py. Tidak ada broker yang disentuh.

    python tests/helpers/fake_bridge_acc2_server.py <port> <bridgeToken> <hmacSecret>
"""

import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))  # folder tests/

port, token, secret = int(sys.argv[1]), sys.argv[2], sys.argv[3]
os.environ.update({
    "MT5_BRIDGE_TOKEN": token,
    "MT5_MANUAL_HMAC_SECRET": secret,
    "GOLD_SYMBOL": "XAUUSD.GK",
})

import test_mt5_manual_order as t  # noqa: E402  (memasang MT5 palsu + env akun 39362052)

sys.modules.setdefault("generate_candlestick_chart", types.ModuleType("generate_candlestick_chart"))
t.executor.is_rollover_blackout_wib = lambda *a, **kw: (False, "12:00 WIB")

import uvicorn  # noqa: E402

app = t.server.build_app()
uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
