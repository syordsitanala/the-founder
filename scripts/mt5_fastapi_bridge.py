import os
import secrets
import sys
import uvicorn
from fastapi import Body, Depends, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse

# Import existing bridge scripts
import mt5_bridge
import mt5_account
import generate_candlestick_chart
from mt5_lock import MT5_TERMINAL_LOCK

try:
    import mt5_trade_executor
except ImportError:
    mt5_trade_executor = None

# ---------------------------------------------------------------- autentikasi --
BRIDGE_TOKEN = os.getenv("MT5_BRIDGE_TOKEN", "").strip()


def require_token(x_bridge_token: str = Header(default="")):
    """Menolak permintaan tanpa header X-Bridge-Token yang benar."""
    if not secrets.compare_digest(x_bridge_token, BRIDGE_TOKEN):
        raise HTTPException(status_code=401, detail="Header X-Bridge-Token tidak valid")


app = FastAPI(title="MT5 Bridge API", description="The Founder MT5 FastAPI Bridge for Cloud Run Integration")

_ERROR_STATUS = {
    "UNKNOWN_SYMBOL": 404,
    "UNKNOWN_TIMEFRAME": 400,
    "SYMBOL_SELECT_FAILED": 409,
    "MT5_PACKAGE_MISSING": 503,
    "MT5_INITIALIZE_FAILED": 503,
    "MT5_LOGIN_FAILED": 503,
    "NO_RATES": 503,
    "MT5_UNEXPECTED": 500,
}


def _raise_mt5_error(err):
    """Mengubah Mt5DataError jadi HTTPException dengan status yang sesuai."""
    raise HTTPException(
        status_code=_ERROR_STATUS.get(err.code, 500),
        detail=err.to_dict()
    )


@app.get("/")
def read_root():
    """Health check tanpa token — sengaja tidak membocorkan data apa pun."""
    return {"status": "MT5 Bridge API is running"}


@app.get("/api/mt5/live", dependencies=[Depends(require_token)])
def get_live_data():
    """
    Returns real-time account telemetry, positions, pending orders, and live tick.
    Serialized via MT5_TERMINAL_LOCK inside mt5_bridge.get_bridge_data().
    """
    try:
        data = mt5_bridge.get_bridge_data()
        if data.get("success"):
            return JSONResponse(content=data)
        else:
            raise HTTPException(status_code=500, detail=data.get("error", "Failed to retrieve MT5 data"))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/mt5/chart", dependencies=[Depends(require_token)])
def get_chart(symbol: str = "", timeframe: str = "M15"):
    """
    Renders and returns a high-resolution candlestick chart image and metadata.
    """
    import base64
    symbol = symbol or mt5_account.get_gold_symbol()
    try:
        output_filename = f"chart_{symbol.lower()}_{timeframe.lower()}_api.png"
        output_path = os.path.join(os.path.dirname(__file__), output_filename)

        with MT5_TERMINAL_LOCK:
            result = generate_candlestick_chart.render_chart(symbol=symbol, timeframe=timeframe, output_path=output_path)

        if result.get("success"):
            with open(output_path, "rb") as image_file:
                encoded_string = base64.b64encode(image_file.read()).decode("utf-8")
            result["imageBase64"] = encoded_string
            return JSONResponse(content=result)
        else:
            raise HTTPException(status_code=500, detail=result.get("error", "Failed to render chart"))
    except generate_candlestick_chart.Mt5DataError as e:
        _raise_mt5_error(e)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/mt5/candles", dependencies=[Depends(require_token)])
def get_candles(symbol: str = "", timeframe: str = "M15", count: int = 300):
    """
    Returns raw OHLC candles for deterministic technical analysis.
    """
    symbol = symbol or mt5_account.get_gold_symbol()
    try:
        safe_count = max(30, min(int(count), 1000))
        with MT5_TERMINAL_LOCK:
            result = generate_candlestick_chart.get_rates_with_meta(
                symbol=symbol, timeframe_name=timeframe.upper(), count=safe_count
            )
        return JSONResponse(content={
            "success": True,
            "symbol": symbol.upper(),
            "timeframe": timeframe.upper(),
            "count": len(result["rates"]),
            "source": result["source"],
            "candles": result["rates"]
        })
    except generate_candlestick_chart.Mt5DataError as e:
        _raise_mt5_error(e)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/mt5/candles/batch", dependencies=[Depends(require_token)])
def get_candles_batch(payload: dict = Body(default={})):
    """
    Menarik deret candle OHLC untuk banyak simbol sekaligus dalam 1 koneksi MT5.
    """
    symbols = payload.get("symbols") or []
    timeframe = str(payload.get("timeframe") or "M15").upper()
    count = int(payload.get("count") or 300)
    safe_count = max(30, min(count, 1000))
    try:
        with MT5_TERMINAL_LOCK:
            results = generate_candlestick_chart.get_rates_batch_with_meta(
                symbols=symbols, timeframe_name=timeframe, count=safe_count
            )
        return JSONResponse(content={
            "success": True,
            "timeframe": timeframe,
            "results": results
        })
    except generate_candlestick_chart.Mt5DataError as e:
        _raise_mt5_error(e)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/mt5/execute-signal", dependencies=[Depends(require_token)])
def execute_signal(payload: dict = Body(default={})):
    """
    Mengeksekusi order sinyal Non-Martingale Fixed-Risk (Tier B terkunci) pada akun MT5 aktif.
    """
    if mt5_trade_executor is None:
        raise HTTPException(status_code=501, detail="Modul mt5_trade_executor.py belum tersedia di VPS")
    try:
        res = mt5_trade_executor.execute_signal_order(payload)
        return JSONResponse(content=res)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/mt5/manage-milestone", dependencies=[Depends(require_token)])
def manage_milestone(payload: dict = Body(default={})):
    """
    Mengelola lifecycle posisi otomatis (Step-Aware TP1/TP2, +1.0R BE Pad, +1.3R 0.10-Lot Mid-Ratchet).
    """
    if mt5_trade_executor is None:
        raise HTTPException(status_code=501, detail="Modul mt5_trade_executor.py belum tersedia di VPS")
    try:
        res = mt5_trade_executor.manage_signal_milestone(payload)
        return JSONResponse(content=res)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/mt5/cancel-pending-orders", dependencies=[Depends(require_token)])
def cancel_pending(payload: dict = Body(default={})):
    """
    Membatalkan pending orders (limit/stop) agar zero orphan orders saat swap strategi / kill-switch.
    """
    if mt5_trade_executor is None:
        raise HTTPException(status_code=501, detail="Modul mt5_trade_executor.py belum tersedia di VPS")
    try:
        res = mt5_trade_executor.cancel_pending_orders(payload)
        return JSONResponse(content=res)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/mt5/protect-weekend", dependencies=[Depends(require_token)])
def protect_weekend(payload: dict = Body(default={})):
    """
    Mengamankan posisi belum Breakeven sebelum penutupan pasar Sabtu < 03:30 WIB.
    """
    if mt5_trade_executor is None:
        raise HTTPException(status_code=501, detail="Modul mt5_trade_executor.py belum tersedia di VPS")
    try:
        res = mt5_trade_executor.protect_weekend_positions(payload)
        return JSONResponse(content=res)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/mt5/emergency-close", dependencies=[Depends(require_token)])
def emergency_close(payload: dict = Body(default={})):
    """
    Emergency Kill-Switch: batalkan semua pending orders & tutup semua posisi aktif lintas FOK/IOC/RETURN.
    """
    if mt5_trade_executor is None:
        raise HTTPException(status_code=501, detail="Modul mt5_trade_executor.py belum tersedia di VPS")
    try:
        res = mt5_trade_executor.emergency_flatten_all(payload)
        return JSONResponse(content=res)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


if __name__ == "__main__":
    if not BRIDGE_TOKEN:
        print(
            "[GAGAL] MT5_BRIDGE_TOKEN belum diset.\n"
            "        Bridge menolak start tanpa token, apa pun antarmuka yang dipakai.\n"
            "        Set di scope Machine lalu buka jendela PowerShell BARU:\n"
            '        [Environment]::SetEnvironmentVariable("MT5_BRIDGE_TOKEN","<token>","Machine")',
            file=sys.stderr,
        )
        sys.exit(1)

    port = int(os.getenv("PORT", 8000))
    host = os.getenv("BRIDGE_HOST", "127.0.0.1")
    if host != "127.0.0.1":
        print(
            f"[PERINGATAN] BRIDGE_HOST={host} — bridge terbuka di luar loopback. "
            "Pastikan ini disengaja dan sementara.",
            file=sys.stderr,
        )

    uvicorn.run(app, host=host, port=port)
