#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
==============================================================================
generate_candlestick_chart.py — Institutional Candlestick HD Chart Renderer
==============================================================================
Merender chart candlestick resolusi tinggi (1200x675 HD 16:9) menggunakan
feed real broker MetaTrader 5 (Trive Invest) dan library Pillow.
Disertai EMA 20, EMA 50, Volume bar, dan branding The Founder.
==============================================================================
"""

import sys
import os
import json
from datetime import datetime

# Windows console UTF-8 fix
sys.stdout.reconfigure(encoding='utf-8')

from PIL import Image, ImageDraw, ImageFont



class Mt5DataError(Exception):
    """
    Harga tidak bisa diambil dari MT5.

    Sengaja berupa exception, bukan nilai kembalian: modul ini dulu mengarang
    candle sintetis saat MT5 tidak terjangkau dan tetap melaporkan
    success=true. Hasilnya chart yang tampak meyakinkan dengan harga palsu —
    pernah terkirim ke produksi dengan selisih ~100 poin dari harga asli.
    Lebih baik gagal keras daripada membohongi pemanggil.

    code dipakai bridge FastAPI untuk memilih status HTTP yang tepat.
    """

    def __init__(self, code, message, suggestions=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.suggestions = suggestions or []

    def to_dict(self):
        out = {"success": False, "errorCode": self.code, "error": self.message}
        if self.suggestions:
            out["suggestions"] = self.suggestions
        return out


def _suggest_symbols(mt5, symbol):
    """
    Mencari simbol yang mirip saat simbol yang diminta tidak ada.

    Tiap broker memberi akhiran berbeda (Trive: 'XAUUSD.GK'), jadi 'XAUUSD'
    polos tidak ada di Market Watch. Mengembalikan kandidat jauh lebih berguna
    daripada sekadar 'symbol not found'.
    """
    try:
        base = "".join(ch for ch in str(symbol).upper() if ch.isalnum())[:6]
        if not base:
            return []
        found = mt5.symbols_get()
        if not found:
            return []
        return sorted(s.name for s in found if base in s.name.upper())[:8]
    except Exception:
        return []


def get_rates_with_meta(symbol=None, timeframe_name="M15", count=45):
    """
    Menarik OHLC dari MT5 fisik. Mengembalikan dict berisi rates beserta
    penanda sumber data, agar konsumen bisa membedakan harga riil dari
    fallback sintetis (penting untuk analisa teknikal otomatis).

    Simbol kosong = pakai GOLD_SYMBOL dari environment.
    """
    from mt5_account import get_gold_symbol
    symbol = symbol or get_gold_symbol()

    rates_list = []
    source = None

    # Tidak ada blok except yang menelan error di sini. Versi lama memakai
    # 'except Exception: pass', jadi penyebab asli kegagalan tidak pernah
    # terlihat dan semua masalah tampak sama: chart sintetis yang "berhasil".
    try:
        import MetaTrader5 as mt5
    except ImportError as exc:
        raise Mt5DataError(
            "MT5_PACKAGE_MISSING",
            f"Paket MetaTrader5 tidak terpasang di bridge: {exc}"
        ) from exc

    from mt5_account import get_active_account
    active = get_active_account()
    terminal_path = active["terminal_path"]
    mt5_login = active["login"]
    mt5_password = active["password"]
    mt5_server = active["server"]

    try:
        # Tanpa MT5_TERMINAL_PATH, biarkan paket MetaTrader5 mendeteksi sendiri
        initialized = mt5.initialize(path=terminal_path) if terminal_path else mt5.initialize()

        if not initialized:
            raise Mt5DataError(
                "MT5_INITIALIZE_FAILED",
                f"mt5.initialize() gagal (terminal tidak jalan atau path salah): {mt5.last_error()}"
            )

        try:
            # Bila kredensial diset, login eksplisit. Bila tidak, pakai sesi
            # terminal yang sudah login — keduanya cukup untuk membaca rates.
            if mt5_login and mt5_password and mt5_server:
                logged_in = mt5.login(int(mt5_login), password=mt5_password, server=mt5_server)
            else:
                logged_in = mt5.account_info() is not None

            if not logged_in:
                raise Mt5DataError(
                    "MT5_LOGIN_FAILED",
                    f"Login akun {mt5_login} ke {mt5_server} ditolak: {mt5.last_error()}"
                )

            tf_map = {
                "M1": mt5.TIMEFRAME_M1,
                "M5": mt5.TIMEFRAME_M5,
                "M15": mt5.TIMEFRAME_M15,
                "M30": mt5.TIMEFRAME_M30,
                "H1": mt5.TIMEFRAME_H1,
                "H4": mt5.TIMEFRAME_H4,
                "D1": mt5.TIMEFRAME_D1,
                "W1": mt5.TIMEFRAME_W1
            }
            if timeframe_name not in tf_map:
                raise Mt5DataError(
                    "UNKNOWN_TIMEFRAME",
                    f"Timeframe '{timeframe_name}' tidak dikenal.",
                    suggestions=sorted(tf_map.keys())
                )
            tf = tf_map[timeframe_name]

            # Simbol wajib ada DAN aktif di Market Watch. Dicek terpisah supaya
            # "simbol salah" tidak tersamar jadi "tidak ada data".
            if mt5.symbol_info(symbol) is None:
                raise Mt5DataError(
                    "UNKNOWN_SYMBOL",
                    f"Simbol '{symbol}' tidak ada di broker ini.",
                    suggestions=_suggest_symbols(mt5, symbol)
                )

            if not mt5.symbol_select(symbol, True):
                raise Mt5DataError(
                    "SYMBOL_SELECT_FAILED",
                    f"Simbol '{symbol}' ada tetapi gagal diaktifkan di Market Watch: {mt5.last_error()}"
                )

            raw_rates = mt5.copy_rates_from_pos(symbol, tf, 0, count)
            if raw_rates is None or len(raw_rates) == 0:
                raise Mt5DataError(
                    "NO_RATES",
                    f"MT5 tidak mengembalikan bar untuk {symbol} {timeframe_name}: {mt5.last_error()}"
                )

            for r in raw_rates:
                rates_list.append({
                    "time": int(r[0]),
                    "open": float(r[1]),
                    "high": float(r[2]),
                    "low": float(r[3]),
                    "close": float(r[4]),
                    "volume": int(r[5])
                })
            source = "MT5_LIVE"
        finally:
            # shutdown() wajib jalan walau di atas melempar, kalau tidak sesi
            # terminal bocor dan panggilan berikutnya ikut gagal.
            mt5.shutdown()
    except Mt5DataError:
        raise
    except Exception as exc:
        raise Mt5DataError("MT5_UNEXPECTED", f"{type(exc).__name__}: {exc}") from exc

    return {"rates": rates_list, "source": source}


def _infer_symbol_digits(symbol, sample_price=0.0):
    base = str(symbol or "").upper().split(".")[0]
    if base.startswith("XAU") or base == "GOLD":
        return 2
    if "JPY" in base:
        return 3
    if 0 < sample_price < 20:
        return 5
    if 20 <= sample_price < 500:
        return 3
    return 2


def get_rates_batch_with_meta(symbols=None, timeframe_name="M15", count=45):
    """
    Menarik OHLC untuk banyak simbol sekaligus hanya dalam 1 sesi login MT5.
    Memangkas overhead mt5.initialize()/shutdown() saat mengevaluasi 10 instrumen.
    """
    try:
        import MetaTrader5 as mt5
    except ImportError as exc:
        raise Mt5DataError(
            "MT5_PACKAGE_MISSING",
            f"Paket MetaTrader5 tidak terpasang di bridge: {exc}"
        ) from exc

    from mt5_account import get_active_account
    active = get_active_account()
    terminal_path = active["terminal_path"]
    mt5_login = active["login"]
    mt5_password = active["password"]
    mt5_server = active["server"]

    symbols = [str(s).strip() for s in (symbols or []) if str(s).strip()]
    results = {}
    if not symbols:
        return results

    try:
        initialized = mt5.initialize(path=terminal_path) if terminal_path else mt5.initialize()
        if not initialized:
            raise Mt5DataError(
                "MT5_INITIALIZE_FAILED",
                f"mt5.initialize() gagal: {mt5.last_error()}"
            )

        try:
            if mt5_login and mt5_password and mt5_server:
                logged_in = mt5.login(int(mt5_login), password=mt5_password, server=mt5_server)
            else:
                logged_in = mt5.account_info() is not None

            if not logged_in:
                raise Mt5DataError(
                    "MT5_LOGIN_FAILED",
                    f"Login akun {mt5_login} ke {mt5_server} ditolak: {mt5.last_error()}"
                )

            tf_map = {
                "M1": mt5.TIMEFRAME_M1,
                "M5": mt5.TIMEFRAME_M5,
                "M15": mt5.TIMEFRAME_M15,
                "M30": mt5.TIMEFRAME_M30,
                "H1": mt5.TIMEFRAME_H1,
                "H4": mt5.TIMEFRAME_H4,
                "D1": mt5.TIMEFRAME_D1,
                "W1": mt5.TIMEFRAME_W1
            }
            tf_key = str(timeframe_name or "M15").upper()
            if tf_key not in tf_map:
                raise Mt5DataError("UNKNOWN_TIMEFRAME", f"Timeframe '{timeframe_name}' tidak dikenal.")
            tf = tf_map[tf_key]

            for sym in symbols:
                if mt5.symbol_info(sym) is None:
                    results[sym] = {
                        "success": False,
                        "errorCode": "UNKNOWN_SYMBOL",
                        "error": f"Simbol '{sym}' tidak ada di broker ini.",
                        "suggestions": _suggest_symbols(mt5, sym)
                    }
                    continue
                if not mt5.symbol_select(sym, True):
                    results[sym] = {
                        "success": False,
                        "errorCode": "SYMBOL_SELECT_FAILED",
                        "error": f"Simbol '{sym}' gagal diaktifkan di Market Watch."
                    }
                    continue

                raw_rates = mt5.copy_rates_from_pos(sym, tf, 0, count)
                if raw_rates is None or len(raw_rates) == 0:
                    results[sym] = {
                        "success": False,
                        "errorCode": "NO_RATES",
                        "error": f"MT5 tidak mengembalikan bar untuk {sym} {tf_key}."
                    }
                    continue

                rates_list = [{
                    "time": int(r[0]),
                    "open": float(r[1]),
                    "high": float(r[2]),
                    "low": float(r[3]),
                    "close": float(r[4]),
                    "volume": int(r[5])
                } for r in raw_rates]

                results[sym] = {
                    "success": True,
                    "symbol": sym.upper(),
                    "timeframe": tf_key,
                    "count": len(rates_list),
                    "source": "MT5_LIVE",
                    "candles": rates_list
                }
        finally:
            mt5.shutdown()
    except Mt5DataError:
        raise
    except Exception as exc:
        raise Mt5DataError("MT5_UNEXPECTED", f"{type(exc).__name__}: {exc}") from exc

    return results


def get_rates(symbol=None, timeframe_name="M15", count=45):
    return get_rates_with_meta(symbol, timeframe_name, count)["rates"]

def calculate_ema(prices, period):
    if not prices:
        return []
    k = 2.0 / (period + 1)
    ema_list = []
    # Inisialisasi dengan SMA awal
    seed = prices[:min(period, len(prices))]
    curr_ema = sum(seed) / len(seed)
    for i, p in enumerate(prices):
        if i < period:
            ema_list.append(curr_ema)
        else:
            curr_ema = (p * k) + (curr_ema * (1 - k))
            ema_list.append(curr_ema)
    return ema_list

def render_chart(symbol=None, timeframe="M15", output_path=None):
    from mt5_account import get_gold_symbol
    symbol = symbol or get_gold_symbol()
    width = 1200
    height = 675
    
    rates_meta = get_rates_with_meta(symbol, timeframe, count=45)
    rates = rates_meta["rates"]
    rates_source = rates_meta["source"]
    if not rates:
        return {"success": False, "error": "No price data available"}

    closes = [r["close"] for r in rates]
    highs = [r["high"] for r in rates]
    lows = [r["low"] for r in rates]
    volumes = [r["volume"] for r in rates]

    ema20 = calculate_ema(closes, 20)
    ema50 = calculate_ema(closes, 50)

    # Margin kanvas
    pad_left = 40
    pad_right = 110
    pad_top = 115
    pad_bottom = 75
    volume_height = 80

    chart_top = pad_top
    chart_bottom = height - pad_bottom - volume_height - 15
    chart_height = chart_bottom - chart_top
    chart_width = width - pad_left - pad_right

    # Rentang harga min dan max (adaptif untuk 5-digit Forex, 3-digit JPY, & 2-digit Gold)
    digits = _infer_symbol_digits(symbol, closes[-1] if closes else 0.0)
    is_gold = str(symbol or "").upper().split(".")[0] in ("XAUUSD", "GOLD")
    price_prefix = "$" if is_gold else ""
    min_floor = 0.5 if digits == 2 else (0.05 if digits == 3 else 0.0005)

    min_price = min(lows)
    max_price = max(highs)
    price_range = max(max_price - min_price, min_floor)
    
    # Beri padding 6% atas dan bawah pada grafik
    min_price -= price_range * 0.06
    max_price += price_range * 0.06
    price_range = max_price - min_price

    max_vol = max(volumes) if volumes else 1

    # Inisialisasi gambar kanvas (Dark Slate Palette)
    img = Image.new("RGBA", (width, height), color=(10, 19, 31, 255))
    draw = ImageDraw.Draw(img)

    # Garis border kanvas halus
    draw.rectangle([1, 1, width - 2, height - 2], outline=(28, 48, 71, 255), width=2)

    # 1. Gambar Grid Horizontal & Label Harga
    grid_steps = 6
    for i in range(grid_steps + 1):
        gy = chart_top + int((chart_height / grid_steps) * i)
        price_val = max_price - (price_range / grid_steps) * i
        draw.line([(pad_left, gy), (width - pad_right, gy)], fill=(18, 33, 50, 255), width=1)
        # Teks harga di sumbu kanan
        draw.text((width - pad_right + 12, gy - 7), f"{price_val:.{digits}f}", fill=(110, 140, 175, 255))

    # Grid pemisah volume
    vol_top = height - pad_bottom - volume_height
    draw.line([(pad_left, vol_top), (width - pad_right, vol_top)], fill=(24, 42, 64, 255), width=1)
    draw.text((pad_left + 5, vol_top + 4), "VOL", fill=(75, 105, 135, 255))

    # 2. Gambar Candlestick & Volume Bar
    n_bars = len(rates)
    slot_w = chart_width / n_bars
    candle_w = max(slot_w * 0.65, 4.0)

    candle_centers = []

    for i, r in enumerate(rates):
        cx = pad_left + int(i * slot_w + (slot_w / 2.0))
        candle_centers.append(cx)

        # Koordinat sumbu Y
        y_open = chart_top + int(((max_price - r["open"]) / price_range) * chart_height)
        y_close = chart_top + int(((max_price - r["close"]) / price_range) * chart_height)
        y_high = chart_top + int(((max_price - r["high"]) / price_range) * chart_height)
        y_low = chart_top + int(((max_price - r["low"]) / price_range) * chart_height)

        is_bullish = r["close"] >= r["open"]
        color = (0, 230, 118, 255) if is_bullish else (255, 61, 113, 255) # Emerald vs Crimson

        # Wick (Sumbu atas dan bawah)
        draw.line([(cx, y_high), (cx, y_low)], fill=color, width=1)

        # Body Candle
        top_body = min(y_open, y_close)
        bot_body = max(y_open, y_close)
        if bot_body - top_body < 2:
            bot_body = top_body + 2 # Minimal 2px terlihat
        
        half_w = candle_w / 2.0
        draw.rectangle([cx - half_w, top_body, cx + half_w, bot_body], fill=color)

        # Volume bar di bawah
        v_h = int((r["volume"] / max_vol) * (volume_height - 10))
        v_top = height - pad_bottom - v_h
        v_bot = height - pad_bottom
        vol_color = (0, 230, 118, 120) if is_bullish else (255, 61, 113, 120)
        draw.rectangle([cx - half_w * 0.8, v_top, cx + half_w * 0.8, v_bot], fill=vol_color)

    # 3. Gambar Kurva EMA 20 & EMA 50
    def draw_indicator_line(values, line_color, line_w=2):
        points = []
        for i, val in enumerate(values):
            if val is None:
                continue
            cx = candle_centers[i]
            cy = chart_top + int(((max_price - val) / price_range) * chart_height)
            points.append((cx, cy))
        if len(points) > 1:
            draw.line(points, fill=line_color, width=line_w)

    draw_indicator_line(ema50, (0, 176, 255, 230), line_w=2) # Cyan EMA 50
    draw_indicator_line(ema20, (255, 214, 0, 240), line_w=2)  # Gold EMA 20

    # 4. Badge Harga Terkini (Current Price Pill) di Sumbu Kanan
    latest = rates[-1]
    curr_y = chart_top + int(((max_price - latest["close"]) / price_range) * chart_height)
    badge_col = (0, 200, 83, 255) if latest["close"] >= latest["open"] else (229, 57, 53, 255)
    draw.line([(pad_left, curr_y), (width - pad_right, curr_y)], fill=(badge_col[0], badge_col[1], badge_col[2], 130), width=1)
    
    # Pill box
    pill_w = 96
    pill_h = 24
    pill_x = width - pad_right + 5
    pill_y = curr_y - 12
    draw.rounded_rectangle([pill_x, pill_y, pill_x + pill_w, pill_y + pill_h], radius=4, fill=badge_col)
    draw.text((pill_x + 6, pill_y + 4), f"{price_prefix}{latest['close']:.{digits}f}", fill=(255, 255, 255, 255))

    # 5. Header Visual Institusional
    # Brand title
    draw.text((pad_left, 24), "THE FOUNDER", fill=(212, 175, 55, 255)) # Gold
    draw.text((pad_left + 155, 24), "|  QUANTITATIVE EXPERT ADVISOR", fill=(140, 170, 205, 255))
    
    # Asset & Timeframe
    draw.text((pad_left, 48), f"{symbol}  |  {timeframe}", fill=(255, 255, 255, 255))
    
    # Harga besar
    price_change = latest["close"] - rates[0]["open"]
    change_pct = (price_change / rates[0]["open"]) * 100
    sign = "+" if price_change >= 0 else ""
    p_color = (0, 230, 118, 255) if price_change >= 0 else (255, 61, 113, 255)
    draw.text((pad_left + 180, 46), f"{price_prefix}{latest['close']:.{digits}f}", fill=(255, 255, 255, 255))
    draw.text((pad_left + 300, 48), f"({sign}{price_change:.{digits}f} | {sign}{change_pct:.2f}%)", fill=p_color)

    # Subtitle Semi-English
    # Nama broker ditulis tetap. Kalau akun pindah broker lagi, baris ini ikut
    # diperbarui - label lama ("RoboForex-Pro") sempat tertinggal dan tampil
    # salah di chart produksi setelah pindah ke Trive.
    draw.text((pad_left, 78), "Feed: Trive Invest Real Live Ticks   /   Engineered by Syord Sitanala   /   Risk Sentinel 24/7", fill=(95, 125, 155, 255))

    # Top Right: Legend Indikator
    leg_x = width - pad_right - 420
    draw.rectangle([leg_x, 28, leg_x + 16, 32], fill=(255, 214, 0, 255))
    draw.text((leg_x + 22, 22), "EMA 20", fill=(210, 220, 235, 255))

    draw.rectangle([leg_x + 95, 28, leg_x + 111, 32], fill=(0, 176, 255, 255))
    draw.text((leg_x + 117, 22), "EMA 50", fill=(210, 220, 235, 255))

    # Volatility Shield Indicator Chip
    draw.rounded_rectangle([leg_x + 195, 20, leg_x + 400, 42], radius=10, fill=(16, 40, 32, 255), outline=(0, 200, 83, 255))
    draw.text((leg_x + 208, 24), "[SHIELD] VOLATILITY: ACTIVE", fill=(0, 230, 118, 255))

    # 6. Watermark Footer
    draw.text((pad_left, height - 34), "CONFIDENTIAL & PROPRIETARY   /   THE FOUNDER ALGORITHMIC SYSTEMS", fill=(60, 85, 115, 255))
    time_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S WIB")
    draw.text((width - pad_right - 180, height - 34), f"GENERATED: {time_str}", fill=(60, 85, 115, 255))

    # Simpan file gambar
    if not output_path:
        out_dir = os.path.join(os.path.dirname(__file__), "..", "public", "tenants", "founder", "charts")
        os.makedirs(out_dir, exist_ok=True)
        output_path = os.path.join(out_dir, f"chart_{symbol.lower()}_{timeframe.lower()}_latest.png")
    else:
        os.makedirs(os.path.dirname(output_path), exist_ok=True)

    img.save(output_path, "PNG", quality=95)

    return {
        "success": True,
        "filePath": output_path,
        "symbol": symbol,
        "timeframe": timeframe,
        "currentPrice": latest["close"],
        "openPrice": rates[0]["open"],
        "high": round(max(highs), digits),
        "low": round(min(lows), digits),
        "priceChange": round(price_change, digits),
        "priceChangePct": round(change_pct, 2),
        "ema20": round(ema20[-1], digits) if ema20 else None,
        "ema50": round(ema50[-1], digits) if ema50 else None,
        "barsCount": len(rates),
        # Selalu "MT5_LIVE": tidak ada lagi jalur sintetis. Bila MT5 tidak
        # terjangkau, fungsi ini melempar Mt5DataError, bukan mengarang harga.
        "source": rates_source,
        "timestamp": datetime.now().isoformat()
    }

if __name__ == "__main__":
    sym = sys.argv[1] if len(sys.argv) > 1 else None
    tf = sys.argv[2] if len(sys.argv) > 2 else "M15"
    res = render_chart(sym, tf)
    print(json.dumps(res, ensure_ascii=False))
