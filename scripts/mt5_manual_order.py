"""
============================================================================
mt5_manual_order.py - Mesin Order Manual Akun Kedua (alur Telegram /o)
============================================================================
Hanya dimuat oleh bridge akun kedua (mt5_bridge_server.py). Bridge akun
utama tidak memuat modul ini, jadi akun utama tidak punya jalur order
manual sama sekali.

Dua kunci:
  - Cloud Run memutuskan SIAPA dan BOLEH TIDAK (whitelist Telegram,
    kill-switch akun, status kartu konfirmasi).
  - Modul ini memutuskan BERAPA dan VALID TIDAK: lot dari symbol_info live,
    geometri order terhadap harga pasar, heat portofolio TERMASUK pending
    order, rugi harian, margin, lalu order_check.
Order baru dikirim bila keduanya lolos.

Berkas terkunci (mt5_trade_executor.py, mt5_lock.py) hanya DIIMPOR dan
tidak diubah: konstanta risiko, klasifikasi klaster, koneksi terminal,
kunci terminal, dan pencatat idempotensi dipakai apa adanya supaya aturan
manual tidak menyimpang dari aturan bot.

Setiap fungsi publik memegang MT5_TERMINAL_LOCK selama berbicara dengan
terminal dan selalu menutup sesi (mt5.shutdown) di finally.
============================================================================
"""

import hashlib
import json
import math
import os
import re
from datetime import datetime, timedelta
from types import MappingProxyType
from typing import Any, Dict, List, Optional, Tuple

try:
    import MetaTrader5 as mt5
except ImportError:  # pragma: no cover - VPS selalu punya paketnya
    mt5 = None

import mt5_trade_executor as executor
from mt5_lock import MT5_TERMINAL_LOCK, ORDER_IDEMPOTENCY_GUARD

MANUAL_MAGIC = 20261209
COMMENT_PREFIX = "MAN-"

_K = executor.HARD_RISK_CONSTITUTION

# Plafon order manual. Pemanggil (Cloud Run) boleh MENGETATKAN lewat payload,
# tidak pernah melonggarkan: setiap angka dari payload dijepit ke sini.
MANUAL_POLICY = MappingProxyType({
    "VERSION": "1.0.0-MANUAL",
    "TARGET_RISK_PCT_DEFAULT": 0.60,
    "MAX_RISK_PCT_CEILING": 1.00,
    "MIN_RISK_PCT": 0.05,
    "MAX_OPEN_HEAT_PCT": float(_K["MAX_OPEN_PORTFOLIO_HEAT_PCT"]),
    "DAILY_LOSS_CAP_PCT": float(_K["DAILY_LOSS_CAP_PCT"]),
    "MAX_TOTAL_EXPOSURE": int(_K["MAX_TOTAL_POSITIONS"]),
    "MAX_UNPROTECTED": int(_K["MAX_UNPROTECTED_POSITIONS"]),
    "MAX_SYMBOL_EXPOSURE": int(_K["MAX_SYMBOL_OPEN"]),
    "MAX_SAME_DIRECTION_USD": int(_K["MAX_SAME_DIRECTION_USD_EXPOSURE"]),
    "CRITICAL_MARGIN_LEVEL_PCT": float(_K["CRITICAL_MARGIN_LEVEL_PCT"]),
    "MAX_LOT_CAP": float(_K["MAX_LOT_CAP"]),
    "FAT_FINGER_ENTRY_PCT": 3.0,
    "FAT_FINGER_SL_PCT": 10.0,
    "SL_SPREAD_BLOCK_MULT": 5.0,
    "SL_SPREAD_WARN_MULT": 15.0,
    "MARGIN_HEADROOM_MULT": 1.5,
    "MARKET_DEVIATION_POINTS": 20,
    "HISTORY_LOOKBACK_DAYS": 10,
    "PREVIEW_VALID_SECONDS": 90,
    "LOT_OPTIONS_MAX": 3,
})

_TYPE_DEFAULTS = {
    "ORDER_TYPE_BUY": 0,
    "ORDER_TYPE_SELL": 1,
    "ORDER_TYPE_BUY_LIMIT": 2,
    "ORDER_TYPE_SELL_LIMIT": 3,
    "ORDER_TYPE_BUY_STOP": 4,
    "ORDER_TYPE_SELL_STOP": 5,
}
_KIND_SIDE_TO_TYPE = {
    ("MARKET", "BUY"): "ORDER_TYPE_BUY",
    ("MARKET", "SELL"): "ORDER_TYPE_SELL",
    ("LIMIT", "BUY"): "ORDER_TYPE_BUY_LIMIT",
    ("LIMIT", "SELL"): "ORDER_TYPE_SELL_LIMIT",
    ("STOP", "BUY"): "ORDER_TYPE_BUY_STOP",
    ("STOP", "SELL"): "ORDER_TYPE_SELL_STOP",
}
# Tipe pending order MT5: genap = sisi BUY, ganjil = sisi SELL (2..7).
_PENDING_BUY_TYPES = {2, 4, 6}
_PENDING_SELL_TYPES = {3, 5, 7}

# Flag symbol_info.order_mode / expiration_mode / trade_mode
_ORDER_MODE_FLAG = {"MARKET": 1, "LIMIT": 2, "STOP": 4}
_ORDER_MODE_SL = 16
_EXPIRATION_GTC = 1
_EXPIRATION_DAY = 2
_TRADE_MODE = {"DISABLED": 0, "LONGONLY": 1, "SHORTONLY": 2, "CLOSEONLY": 3, "FULL": 4}

# Arti retcode trade server MT5 dalam bahasa yang bisa langsung ditindaklanjuti.
RETCODE_TEXT = {
    10004: ("REQUOTE", "Requote: harga berubah. Kirim ulang."),
    10006: ("REJECT", "Ditolak broker."),
    10007: ("CANCEL", "Dibatalkan."),
    10008: ("PLACED", "Pending order terpasang."),
    10009: ("DONE", "Selesai."),
    10010: ("DONE_PARTIAL", "Terisi sebagian."),
    10011: ("ERROR", "Error pemrosesan di broker."),
    10012: ("TIMEOUT", "Request timeout di broker."),
    10013: ("INVALID", "Request tidak valid."),
    10014: ("INVALID_VOLUME", "Lot tidak valid."),
    10015: ("INVALID_PRICE", "Harga tidak valid."),
    10016: ("INVALID_STOPS", "SL/TP terlalu dekat atau tidak valid."),
    10017: ("TRADE_DISABLED", "Trading dinonaktifkan untuk akun/simbol ini."),
    10018: ("MARKET_CLOSED", "Pasar tutup."),
    10019: ("NO_MONEY", "Margin tidak cukup."),
    10020: ("PRICE_CHANGED", "Harga berubah."),
    10021: ("PRICE_OFF", "Tidak ada kuotasi."),
    10022: ("INVALID_EXPIRATION", "Masa berlaku order tidak diterima broker."),
    10023: ("ORDER_CHANGED", "Status order berubah."),
    10024: ("TOO_MANY_REQUESTS", "Terlalu banyak request."),
    10025: ("NO_CHANGES", "Tidak ada perubahan."),
    10026: ("SERVER_DISABLES_AT", "Autotrading dimatikan server broker."),
    10027: ("CLIENT_DISABLES_AT", "Tombol Algo Trading di terminal MT5 akun ini mati."),
    10028: ("LOCKED", "Request sedang dikunci broker."),
    10029: ("FROZEN", "Order/posisi beku (terlalu dekat harga)."),
    10030: ("INVALID_FILL", "Mode pengisian tidak didukung."),
    10031: ("CONNECTION", "Terminal tidak terhubung ke server trading."),
    10032: ("ONLY_REAL", "Hanya untuk akun real."),
    10033: ("LIMIT_ORDERS", "Batas jumlah pending order tercapai."),
    10034: ("LIMIT_VOLUME", "Batas volume simbol tercapai."),
    10035: ("INVALID_ORDER", "Tipe order tidak valid untuk simbol ini."),
    10036: ("POSITION_CLOSED", "Posisi sudah tertutup."),
    10040: ("LIMIT_POSITIONS", "Batas jumlah posisi tercapai."),
    10041: ("REJECT_CANCEL", "Aktivasi pending order ditolak broker."),
    10042: ("LONG_ONLY", "Simbol ini hanya mengizinkan BUY."),
    10043: ("SHORT_ONLY", "Simbol ini hanya mengizinkan SELL."),
    10044: ("CLOSE_ONLY", "Simbol ini hanya boleh ditutup."),
    10046: ("HEDGE_PROHIBITED", "Hedging dilarang di akun ini."),
}
_SUCCESS_PENDING = {10008, 10009}
_SUCCESS_MARKET = {10009, 10010}

_CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,24}$")


# --------------------------------------------------------------- utilitas --
def _mt(name: str, default: Any = None) -> Any:
    """Konstanta MT5 dibaca saat dipakai, bukan saat impor (paket palsu di tes)."""
    return getattr(mt5, name, default) if mt5 is not None else default


def _type_code(name: str) -> int:
    return int(_mt(name, _TYPE_DEFAULTS[name]))


def _num(value: Any) -> Optional[float]:
    if value is None or value == "":
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(out):
        return None
    return out


def _decimals_of(step: float) -> int:
    if step <= 0 or step >= 1:
        return 0
    return max(0, int(round(-math.log10(step))))


def _round_to_tick(price: Optional[float], tick: float, digits: int) -> Optional[float]:
    if price is None:
        return None
    tick = tick if tick and tick > 0 else 10 ** (-digits)
    return round(round(price / tick) * tick, digits)


def _floor_to_step(volume: float, step: float) -> float:
    step = step if step and step > 0 else 0.01
    units = math.floor((volume + 1e-9) / step)
    return round(units * step, _decimals_of(step))


def _clean_client_id(raw: Any) -> Optional[str]:
    cid = str(raw or "").strip()
    return cid if _CLIENT_ID_RE.match(cid) else None


def _comment_for(cid: str) -> str:
    return f"{COMMENT_PREFIX}{cid}"[:31]


def _retcode_info(retcode: Optional[int]) -> Dict[str, Any]:
    if retcode is None:
        return {"retcode": None, "retcodeName": None, "retcodeText": None}
    if int(retcode) == 0:
        return {"retcode": 0, "retcodeName": "OK", "retcodeText": "Lolos simulasi broker (order_check)."}
    name, text = RETCODE_TEXT.get(int(retcode), (f"RETCODE_{retcode}", f"Retcode {retcode}."))
    return {"retcode": int(retcode), "retcodeName": name, "retcodeText": text}


def _block(code: str, detail: str) -> Dict[str, str]:
    return {"code": code, "detail": detail}


def _warn(code: str, detail: str, needs_ack: bool = True) -> Dict[str, Any]:
    return {"code": code, "detail": detail, "needsAck": bool(needs_ack)}


def _expected_login(payload: Dict[str, Any]) -> Tuple[Optional[str], Optional[str]]:
    """
    Akun yang WAJIB sedang aktif di terminal. Env bridge (MT5_EXPECTED_LOGIN)
    adalah sumber utama; payload boleh ikut menyebut, tapi bila keduanya
    berbeda permintaan ditolak - lebih baik gagal daripada order mendarat di
    akun yang salah.
    """
    env_login = str(os.getenv("MT5_EXPECTED_LOGIN", "") or "").strip()
    req_login = str(payload.get("expectedLogin") or "").strip()
    if env_login and req_login and env_login != req_login:
        return None, f"Bridge ini milik akun #{env_login}, permintaan untuk #{req_login}."
    login = env_login or req_login
    if not login:
        return None, "MT5_EXPECTED_LOGIN belum diset di bridge dan payload tidak menyebut akun."
    return login, None


def preview_hash(order: Dict[str, Any]) -> str:
    """
    Sidik jari parameter order yang dilihat user di kartu. Commit wajib
    membawa hash yang sama - tombol Kirim tidak bisa mengirim order yang
    berbeda dari yang ditampilkan. Harga entry market sengaja tidak ikut
    (berubah tiap tick); risikonya divalidasi ulang saat commit.
    """
    canon = {
        "symbol": order.get("symbol"),
        "side": order.get("side"),
        "kind": order.get("kind"),
        "entry": None if order.get("kind") == "MARKET" else order.get("entry"),
        "sl": order.get("sl"),
        "tp": order.get("tp"),
        "volume": order.get("volume"),
        "expiry": order.get("expiry") if order.get("kind") != "MARKET" else None,
    }
    raw = json.dumps(canon, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


# -------------------------------------------------------- data dari terminal --
def _account_block(acc, term) -> Dict[str, Any]:
    margin_mode = int(getattr(acc, "margin_mode", 2) or 0)
    return {
        "login": str(getattr(acc, "login", "")),
        "server": getattr(acc, "server", None),
        "currency": getattr(acc, "currency", None),
        "balance": round(float(getattr(acc, "balance", 0.0) or 0.0), 2),
        "equity": round(float(getattr(acc, "equity", 0.0) or 0.0), 2),
        "freeMargin": round(float(getattr(acc, "margin_free", 0.0) or 0.0), 2),
        "marginLevel": round(float(getattr(acc, "margin_level", 0.0) or 0.0), 2),
        "leverage": int(getattr(acc, "leverage", 0) or 0),
        "marginMode": "HEDGING" if margin_mode == 2 else ("NETTING" if margin_mode == 0 else "EXCHANGE"),
        "tradeAllowed": bool(getattr(acc, "trade_allowed", True)),
        "algoTradingEnabled": bool(getattr(term, "trade_allowed", True)) if term is not None else None,
    }


def _resolve_symbol(payload: Dict[str, Any]):
    candidates = payload.get("symbolCandidates") or [payload.get("brokerSymbol") or payload.get("symbol")]
    for cand in candidates:
        if not cand:
            continue
        if mt5.symbol_select(str(cand), True):
            info = mt5.symbol_info(str(cand))
            if info is not None:
                return str(cand), info
    return None, None


def _symbol_block(name: str, info) -> Dict[str, Any]:
    digits = int(getattr(info, "digits", 2) or 2)
    point = float(getattr(info, "point", 0.0) or 10 ** (-digits))
    return {
        "name": name,
        "digits": digits,
        "point": point,
        "tickSize": float(getattr(info, "trade_tick_size", 0.0) or point),
        "tickValue": float(getattr(info, "trade_tick_value", 0.0) or 0.0),
        "contractSize": float(getattr(info, "trade_contract_size", 0.0) or 0.0),
        "volumeMin": float(getattr(info, "volume_min", 0.0) or 0.01),
        "volumeStep": float(getattr(info, "volume_step", 0.0) or 0.01),
        "volumeMax": float(getattr(info, "volume_max", 0.0) or 100.0),
        "stopsLevelPoints": int(getattr(info, "trade_stops_level", 0) or 0),
        "freezeLevelPoints": int(getattr(info, "trade_freeze_level", 0) or 0),
        "tradeMode": int(getattr(info, "trade_mode", _TRADE_MODE["FULL"])),
        "orderMode": int(getattr(info, "order_mode", 127) or 127),
        "expirationMode": int(getattr(info, "expiration_mode", _EXPIRATION_GTC | _EXPIRATION_DAY) or 0),
        "fillingMode": int(getattr(info, "filling_mode", 0) or 0),
    }


def _loss_per_lot(side: str, symbol: str, entry: float, sl: float, sym: Dict[str, Any]) -> float:
    order_t = _type_code("ORDER_TYPE_BUY") if side == "BUY" else _type_code("ORDER_TYPE_SELL")
    calc = None
    try:
        calc = mt5.order_calc_profit(order_t, symbol, 1.0, float(entry), float(sl))
    except Exception:
        calc = None
    if calc is not None and abs(float(calc)) > 0:
        return abs(float(calc))
    tick = sym["tickSize"] or sym["point"]
    if sym["tickValue"] > 0 and tick > 0:
        return (abs(entry - sl) / tick) * sym["tickValue"]
    return 0.0


def _profit_per_lot(side: str, symbol: str, entry: float, tp: float, sym: Dict[str, Any]) -> float:
    order_t = _type_code("ORDER_TYPE_BUY") if side == "BUY" else _type_code("ORDER_TYPE_SELL")
    calc = None
    try:
        calc = mt5.order_calc_profit(order_t, symbol, 1.0, float(entry), float(tp))
    except Exception:
        calc = None
    if calc is not None and abs(float(calc)) > 0:
        return abs(float(calc))
    tick = sym["tickSize"] or sym["point"]
    if sym["tickValue"] > 0 and tick > 0:
        return (abs(tp - entry) / tick) * sym["tickValue"]
    return 0.0


def _pending_side(order_type: int) -> Optional[str]:
    if order_type in _PENDING_BUY_TYPES:
        return "BUY"
    if order_type in _PENDING_SELL_TYPES:
        return "SELL"
    return None


def _exposure(equity: float) -> Dict[str, Any]:
    """
    Paparan akun saat ini: posisi terbuka (lewat helper executor terkunci)
    DITAMBAH pending order. Pending dihitung penuh (risiko SL-nya), karena
    begitu terisi ia langsung menjadi heat - menunggu terisi baru menghitung
    sama saja membiarkan heat melonjak tanpa gerbang.
    """
    positions = list(mt5.positions_get() or [])
    orders = list(mt5.orders_get() or [])
    heat = executor._compute_live_portfolio_heat(positions, equity)

    exposure_by_base: Dict[str, List[str]] = {}
    for p in positions:
        base = executor._canonical_base_symbol(p.symbol)
        kind = "AI" if int(getattr(p, "magic", 0) or 0) == executor.FOUNDER_MAGIC else (
            "MANUAL" if int(getattr(p, "magic", 0) or 0) == MANUAL_MAGIC else "LAIN")
        exposure_by_base.setdefault(base, []).append(f"posisi #{p.ticket} ({kind})")

    cluster_counts = dict(heat["clusterCounts"])
    usd_dirs = dict(heat["usdDirectionalCounts"])
    pending_heat_usd = 0.0
    pending_count = 0
    for o in orders:
        o_type = int(getattr(o, "type", -1))
        side = _pending_side(o_type)
        if side is None:
            continue
        pending_count += 1
        base = executor._canonical_base_symbol(o.symbol)
        kind = "AI" if int(getattr(o, "magic", 0) or 0) == executor.FOUNDER_MAGIC else (
            "MANUAL" if int(getattr(o, "magic", 0) or 0) == MANUAL_MAGIC else "LAIN")
        exposure_by_base.setdefault(base, []).append(f"pending #{o.ticket} ({kind})")
        cluster, usd_dir = executor.classify_symbol_cluster_and_usd_dir(base, side)
        cluster_counts[cluster] = cluster_counts.get(cluster, 0) + 1
        if usd_dir in usd_dirs:
            usd_dirs[usd_dir] += 1
        vol = float(getattr(o, "volume_current", 0.0) or getattr(o, "volume_initial", 0.0) or 0.0)
        price = float(getattr(o, "price_open", 0.0) or 0.0)
        sl = float(getattr(o, "sl", 0.0) or 0.0)
        if sl <= 0 or price <= 0:
            pending_heat_usd += equity * (MANUAL_POLICY["MAX_OPEN_HEAT_PCT"] / 100.0)
            continue
        info = mt5.symbol_info(o.symbol)
        sym = _symbol_block(o.symbol, info) if info is not None else {"tickSize": 0.0, "point": 0.0, "tickValue": 0.0}
        pending_heat_usd += _loss_per_lot(side, o.symbol, price, sl, sym) * vol

    return {
        "positions": len(positions),
        "pending": pending_count,
        "totalExposure": len(positions) + pending_count,
        "unprotected": int(heat["unprotectedCount"]) + pending_count,
        "byBase": exposure_by_base,
        "clusterCounts": cluster_counts,
        "usdDirectionalCounts": usd_dirs,
        "positionsHeatUsd": float(heat["unprotectedHeatUsd"]),
        "pendingHeatUsd": round(pending_heat_usd, 2),
    }


def _daily_loss(acc) -> Dict[str, Any]:
    closed = float(executor._session_realized_pnl_usd())
    balance = float(getattr(acc, "balance", 0.0) or 0.0)
    equity = float(getattr(acc, "equity", 0.0) or 0.0)
    floating = equity - balance
    ref = max(balance - closed, 1.0)
    net = closed + floating
    return {
        "closedUsd": round(closed, 2),
        "floatingUsd": round(floating, 2),
        "netUsd": round(net, 2),
        "refUsd": round(ref, 2),
        "netPct": round((net / ref) * 100.0, 2),
    }


def _order_check(request: Dict[str, Any], filling_candidates: List[int]) -> Tuple[Dict[str, Any], Optional[Any]]:
    """Mencoba tiap mode pengisian sampai order_check menerima (retcode 0)."""
    last = None
    for filling in filling_candidates:
        req = dict(request)
        req["type_filling"] = filling
        try:
            res = mt5.order_check(req)
        except Exception:
            res = None
        if res is not None and int(getattr(res, "retcode", -1)) == 0:
            return req, res
        last = (req, res)
    if last is None:
        return dict(request), None
    return last


def _filling_candidates(info, is_pending: bool) -> List[int]:
    modes = list(executor._resolve_filling_modes(info))
    ret = int(_mt("ORDER_FILLING_RETURN", 2))
    if is_pending and ret in modes:
        modes.remove(ret)
        modes.insert(0, ret)
    return modes


# ------------------------------------------------------------- evaluasi inti --
def _evaluate(payload: Dict[str, Any], acc, term) -> Dict[str, Any]:
    """
    Menilai satu permintaan order terhadap kondisi akun & pasar saat ini.
    Dipakai preview DAN commit, supaya commit tidak pernah memakai aturan
    yang lebih longgar dari yang ditampilkan di kartu.
    """
    blocks: List[Dict[str, str]] = []
    warnings: List[Dict[str, Any]] = []

    account = _account_block(acc, term)
    if not account["tradeAllowed"]:
        blocks.append(_block("ACCOUNT_TRADE_DISABLED",
                             "Akun login dengan investor password (read-only) atau trading dinonaktifkan broker."))
    if account["algoTradingEnabled"] is False:
        blocks.append(_block("ALGO_TRADING_OFF",
                             "Tombol Algo Trading di terminal MT5 akun ini masih mati. Nyalakan di VPS."))

    sym_name, info = _resolve_symbol(payload)
    if not sym_name:
        return {"fatal": _block("UNKNOWN_SYMBOL", f"Simbol tidak ditemukan di broker: {payload.get('symbolCandidates') or payload.get('symbol')}"),
                "account": account}
    sym = _symbol_block(sym_name, info)

    tick = mt5.symbol_info_tick(sym_name)
    bid = float(getattr(tick, "bid", 0.0) or 0.0) if tick else 0.0
    ask = float(getattr(tick, "ask", 0.0) or 0.0) if tick else 0.0
    if not (bid > 0 and ask > 0 and ask >= bid):
        return {"fatal": _block("NO_LIVE_TICK", f"Belum ada harga live {sym_name}. Pasar tutup atau kuotasi terhenti."),
                "account": account, "symbol": sym}
    spread = ask - bid
    mid = (ask + bid) / 2.0
    market = {"bid": bid, "ask": ask, "spread": round(spread, sym["digits"] + 1),
              "time": int(getattr(tick, "time", 0) or 0)}

    digits = sym["digits"]
    tick_size = sym["tickSize"]
    side = str(payload.get("side") or "").upper() or None
    if side not in (None, "BUY", "SELL"):
        side = None
    kind = str(payload.get("kind") or payload.get("orderKind") or "").upper() or None
    if kind not in (None, "MARKET", "LIMIT", "STOP"):
        return {"fatal": _block("BAD_ORDER_KIND", f"Tipe order '{kind}' tidak dikenal."), "account": account, "symbol": sym, "market": market}

    entry = _round_to_tick(_num(payload.get("entry")), tick_size, digits)
    sl = _round_to_tick(_num(payload.get("sl")), tick_size, digits)
    tp = _round_to_tick(_num(payload.get("tp")), tick_size, digits)
    if tp is not None and tp <= 0:
        tp = None

    if sl is None or sl <= 0:
        return {"fatal": _block("SL_REQUIRED", "Stop Loss wajib diisi untuk order manual."), "account": account, "symbol": sym, "market": market}

    # --- sisi order -------------------------------------------------------
    if side is None:
        if tp is not None:
            side = "BUY" if tp > sl else "SELL"
        elif entry is not None:
            side = "BUY" if sl < entry else "SELL"
        else:
            side = "BUY" if sl < mid else "SELL"

    # --- jenis order terhadap harga pasar --------------------------------
    if kind == "MARKET":
        entry_ref = ask if side == "BUY" else bid
        entry = None
    else:
        if entry is None or entry <= 0:
            return {"fatal": _block("ENTRY_REQUIRED", "Tulis harga entry, atau 'now' untuk eksekusi market."),
                    "account": account, "symbol": sym, "market": market}
        market_side_price = ask if side == "BUY" else bid
        inferred = None
        if side == "BUY":
            inferred = "LIMIT" if entry < market_side_price else ("STOP" if entry > market_side_price else None)
        else:
            inferred = "LIMIT" if entry > market_side_price else ("STOP" if entry < market_side_price else None)
        if inferred is None:
            return {"fatal": _block("ENTRY_AT_MARKET", f"Entry {entry} sama dengan harga pasar sekarang. Pakai 'now' untuk market."),
                    "account": account, "symbol": sym, "market": market}
        if kind is None:
            kind = inferred
        elif kind != inferred:
            ref_name = "Ask" if side == "BUY" else "Bid"
            blocks.append(_block(
                "KIND_PRICE_MISMATCH",
                f"{side} {kind} butuh entry di {'bawah' if (kind == 'LIMIT') == (side == 'BUY') else 'atas'} "
                f"{ref_name} {market_side_price}. Dengan entry {entry}, yang sah adalah {side} {inferred} "
                f"(atau 'now' untuk market)."))
        entry_ref = entry

    type_name = _KIND_SIDE_TO_TYPE[(kind, side)]
    order_type = _type_code(type_name)

    # --- geometri SL/TP ---------------------------------------------------
    if side == "BUY":
        if not sl < entry_ref:
            blocks.append(_block("SL_WRONG_SIDE", f"BUY: SL {sl} harus di bawah entry {entry_ref}."))
        if tp is not None and not tp > entry_ref:
            blocks.append(_block("TP_WRONG_SIDE", f"BUY: TP {tp} harus di atas entry {entry_ref}."))
    else:
        if not sl > entry_ref:
            blocks.append(_block("SL_WRONG_SIDE", f"SELL: SL {sl} harus di atas entry {entry_ref}."))
        if tp is not None and not tp < entry_ref:
            blocks.append(_block("TP_WRONG_SIDE", f"SELL: TP {tp} harus di bawah entry {entry_ref}."))

    # --- symbol mengizinkan order ini? -------------------------------------
    trade_mode = sym["tradeMode"]
    if trade_mode in (_TRADE_MODE["DISABLED"], _TRADE_MODE["CLOSEONLY"]):
        blocks.append(_block("SYMBOL_NOT_TRADEABLE", f"{sym_name} sedang tidak bisa dibuka posisi baru (trade_mode {trade_mode})."))
    elif trade_mode == _TRADE_MODE["LONGONLY"] and side == "SELL":
        blocks.append(_block("SYMBOL_LONG_ONLY", f"{sym_name} hanya mengizinkan BUY."))
    elif trade_mode == _TRADE_MODE["SHORTONLY"] and side == "BUY":
        blocks.append(_block("SYMBOL_SHORT_ONLY", f"{sym_name} hanya mengizinkan SELL."))
    if not (sym["orderMode"] & _ORDER_MODE_FLAG[kind]):
        blocks.append(_block("ORDER_KIND_UNSUPPORTED", f"Broker tidak mengizinkan order {kind} di {sym_name}."))
    if not (sym["orderMode"] & _ORDER_MODE_SL):
        blocks.append(_block("SL_UNSUPPORTED", f"Broker tidak mengizinkan SL pada {sym_name}; order manual wajib ber-SL."))

    # --- jarak minimum broker (stops level) --------------------------------
    min_dist = sym["stopsLevelPoints"] * sym["point"]
    if min_dist > 0:
        if kind == "MARKET":
            close_ref = bid if side == "BUY" else ask
            if abs(close_ref - sl) < min_dist - 1e-12:
                blocks.append(_block("STOPS_LEVEL", f"SL terlalu dekat harga; minimum {min_dist:.{digits}f}."))
            if tp is not None and abs(tp - close_ref) < min_dist - 1e-12:
                blocks.append(_block("STOPS_LEVEL", f"TP terlalu dekat harga; minimum {min_dist:.{digits}f}."))
        else:
            market_side_price = ask if side == "BUY" else bid
            if abs(entry - market_side_price) < min_dist - 1e-12:
                blocks.append(_block("PENDING_TOO_CLOSE",
                                     f"Entry pending terlalu dekat harga pasar; minimum {min_dist:.{digits}f}. Pakai market."))
            if abs(entry - sl) < min_dist - 1e-12:
                blocks.append(_block("STOPS_LEVEL", f"SL terlalu dekat entry; minimum {min_dist:.{digits}f}."))
            if tp is not None and abs(tp - entry) < min_dist - 1e-12:
                blocks.append(_block("STOPS_LEVEL", f"TP terlalu dekat entry; minimum {min_dist:.{digits}f}."))

    # --- salah ketik ------------------------------------------------------
    if mid > 0 and abs(entry_ref - mid) / mid * 100.0 > MANUAL_POLICY["FAT_FINGER_ENTRY_PCT"]:
        blocks.append(_block("FAT_FINGER_ENTRY",
                             f"Entry {entry_ref} berjarak {abs(entry_ref - mid) / mid * 100.0:.1f}% dari harga pasar {round(mid, digits)}. Cek angkanya."))
    sl_dist = abs(entry_ref - sl)
    if entry_ref > 0 and sl_dist / entry_ref * 100.0 > MANUAL_POLICY["FAT_FINGER_SL_PCT"]:
        blocks.append(_block("FAT_FINGER_SL", f"Jarak SL {sl_dist / entry_ref * 100.0:.1f}% dari entry. Cek angkanya."))

    # --- SL terhadap spread -------------------------------------------------
    sl_spread_mult = (sl_dist / spread) if spread > 0 else None
    if sl_spread_mult is not None:
        if sl_spread_mult < MANUAL_POLICY["SL_SPREAD_BLOCK_MULT"]:
            blocks.append(_block("SL_TOO_TIGHT_VS_SPREAD",
                                 f"SL hanya {sl_spread_mult:.1f}x spread ({round(spread, digits + 1)}). Minimum {MANUAL_POLICY['SL_SPREAD_BLOCK_MULT']:.0f}x."))
        elif sl_spread_mult < MANUAL_POLICY["SL_SPREAD_WARN_MULT"]:
            warnings.append(_warn("SL_TIGHT_VS_SPREAD",
                                  f"SL cuma {sl_spread_mult:.0f}x spread. Saat rollover/news spread bisa melebar dan SL kena tanpa harga bergerak."))

    # --- sizing -------------------------------------------------------------
    ceiling = MANUAL_POLICY["MAX_RISK_PCT_CEILING"]
    floor_pct = MANUAL_POLICY["MIN_RISK_PCT"]
    max_pct = _num(payload.get("maxRiskPct"))
    max_pct = ceiling if max_pct is None else min(max(max_pct, floor_pct), ceiling)
    target_pct = _num(payload.get("targetRiskPct"))
    target_pct = MANUAL_POLICY["TARGET_RISK_PCT_DEFAULT"] if target_pct is None else target_pct
    target_pct = min(max(target_pct, floor_pct), max_pct)

    equity_ref = min(float(acc.balance or 0.0), float(acc.equity or 0.0))
    if equity_ref <= 0:
        return {"fatal": _block("NO_EQUITY", "Ekuitas akun nol atau tidak terbaca."), "account": account, "symbol": sym, "market": market}

    req_pct = target_pct
    risk_usd_req = _num(payload.get("riskUsd"))
    risk_pct_req = _num(payload.get("riskPct"))
    if risk_usd_req is not None and risk_usd_req > 0:
        req_pct = risk_usd_req / equity_ref * 100.0
    elif risk_pct_req is not None and risk_pct_req > 0:
        req_pct = risk_pct_req
    if req_pct > max_pct + 1e-9:
        warnings.append(_warn("RISK_REQUEST_CLAMPED",
                              f"Risiko diminta {req_pct:.2f}%, dijepit ke plafon {max_pct:.2f}%.", needs_ack=False))
        req_pct = max_pct
    req_pct = max(req_pct, floor_pct)

    loss_per_lot = _loss_per_lot(side, sym_name, entry_ref, sl, sym)
    if loss_per_lot <= 0:
        return {"fatal": _block("ZERO_UNIT_LOSS", "Rugi per lot tidak bisa dihitung (SL = entry?)."),
                "account": account, "symbol": sym, "market": market}

    vol_min = sym["volumeMin"]
    vol_step = sym["volumeStep"]
    vol_max = min(sym["volumeMax"], MANUAL_POLICY["MAX_LOT_CAP"])
    budget_usd = equity_ref * req_pct / 100.0
    raw_lot = budget_usd / loss_per_lot
    computed = _floor_to_step(raw_lot, vol_step)
    min_lot_forced = False
    if computed < vol_min - 1e-9:
        computed = round(vol_min, _decimals_of(vol_step))
        min_lot_forced = True

    lot_override = _num(payload.get("lot"))
    if lot_override is not None:
        volume = _floor_to_step(lot_override, vol_step)
        if volume < vol_min - 1e-9 or volume > vol_max + 1e-9:
            blocks.append(_block("LOT_INVALID", f"Lot {lot_override} di luar batas {vol_min}-{vol_max} (step {vol_step})."))
            volume = computed
    else:
        volume = computed
    if volume > vol_max + 1e-9:
        blocks.append(_block("LOT_ABOVE_MAX", f"Lot {volume} melebihi batas {vol_max}."))

    risk_usd = round(volume * loss_per_lot, 2)
    risk_pct = round(risk_usd / equity_ref * 100.0, 3)
    if risk_pct > max_pct + 1e-9:
        code = "MIN_LOT_EXCEEDS_CAP" if (min_lot_forced and lot_override is None) else "RISK_ABOVE_CAP"
        detail = (f"Lot minimum broker {volume} = ${risk_usd:.2f} ({risk_pct:.2f}%), di atas plafon {max_pct:.2f}%."
                  if code == "MIN_LOT_EXCEEDS_CAP"
                  else f"{volume} lot = ${risk_usd:.2f} ({risk_pct:.2f}%), di atas plafon {max_pct:.2f}%.")
        blocks.append(_block(code, detail))
    elif risk_pct > target_pct + 0.005:
        warnings.append(_warn("RISK_ABOVE_TARGET",
                              f"{volume} lot = ${risk_usd:.2f} ({risk_pct:.2f}%), di atas target {target_pct:.2f}%"
                              f"{' (lot minimum broker)' if min_lot_forced and lot_override is None else ''}."))

    lot_options: List[Dict[str, Any]] = []
    cand = max(_floor_to_step(raw_lot, vol_step), round(vol_min, _decimals_of(vol_step)))
    seen = set()
    while len(lot_options) < MANUAL_POLICY["LOT_OPTIONS_MAX"] and cand <= vol_max + 1e-9:
        key = round(cand, _decimals_of(vol_step))
        if key in seen:
            break
        seen.add(key)
        o_risk = round(key * loss_per_lot, 2)
        o_pct = round(o_risk / equity_ref * 100.0, 3)
        if o_pct > max_pct + 1e-9:
            break
        lot_options.append({"volume": key, "riskUsd": o_risk, "riskPct": o_pct,
                            "aboveTarget": o_pct > target_pct + 0.005,
                            "selected": abs(key - volume) < 1e-9})
        cand = round(key + vol_step, _decimals_of(vol_step))

    reward_usd = None
    rr = None
    if tp is not None:
        reward_usd = round(volume * _profit_per_lot(side, sym_name, entry_ref, tp, sym), 2)
        rr = round(abs(tp - entry_ref) / sl_dist, 2) if sl_dist > 0 else None
    else:
        warnings.append(_warn("NO_TAKE_PROFIT", "Tanpa TP: posisi hanya tertutup oleh SL atau ditutup manual.", needs_ack=False))

    # --- margin -------------------------------------------------------------
    margin_type = _type_code("ORDER_TYPE_BUY") if side == "BUY" else _type_code("ORDER_TYPE_SELL")
    margin_req = None
    try:
        margin_req = mt5.order_calc_margin(margin_type, sym_name, volume, entry_ref)
    except Exception:
        margin_req = None
    margin_req = round(float(margin_req), 2) if margin_req is not None else None
    free_margin = float(getattr(acc, "margin_free", 0.0) or 0.0)
    if margin_req is not None and margin_req * MANUAL_POLICY["MARGIN_HEADROOM_MULT"] > free_margin:
        blocks.append(_block("MARGIN_INSUFFICIENT",
                             f"Margin ${margin_req:.2f} x{MANUAL_POLICY['MARGIN_HEADROOM_MULT']} melebihi free margin ${free_margin:.2f}."))
    margin_level = float(getattr(acc, "margin_level", 0.0) or 0.0)
    if 0 < margin_level < MANUAL_POLICY["CRITICAL_MARGIN_LEVEL_PCT"]:
        blocks.append(_block("MARGIN_LEVEL_CRITICAL",
                             f"Margin level {margin_level:.0f}% di bawah lantai {MANUAL_POLICY['CRITICAL_MARGIN_LEVEL_PCT']:.0f}%."))

    # --- paparan portofolio (posisi + pending) ------------------------------
    exp = _exposure(float(acc.equity or equity_ref))
    base = executor._canonical_base_symbol(sym_name)
    cluster, usd_dir = executor.classify_symbol_cluster_and_usd_dir(base, side)
    existing = exp["byBase"].get(base, [])
    if len(existing) >= MANUAL_POLICY["MAX_SYMBOL_EXPOSURE"]:
        blocks.append(_block("SYMBOL_ALREADY_EXPOSED",
                             f"{base} sudah punya {', '.join(existing)}. Satu simbol satu paparan (tanpa averaging)."))
    cluster_cap = int(_K["CLUSTER_OPEN_CAPS"].get(cluster, 1))
    if exp["clusterCounts"].get(cluster, 0) >= cluster_cap:
        blocks.append(_block("CLUSTER_MAX_OPEN", f"Klaster {cluster} sudah {exp['clusterCounts'].get(cluster, 0)}/{cluster_cap} (posisi + pending)."))
    if usd_dir in ("LONG_USD", "SHORT_USD") and exp["usdDirectionalCounts"].get(usd_dir, 0) >= MANUAL_POLICY["MAX_SAME_DIRECTION_USD"]:
        blocks.append(_block("USD_DIRECTIONAL_CAP",
                             f"Sudah {exp['usdDirectionalCounts'].get(usd_dir, 0)} paparan {usd_dir} (maks {MANUAL_POLICY['MAX_SAME_DIRECTION_USD']})."))
    if exp["totalExposure"] >= MANUAL_POLICY["MAX_TOTAL_EXPOSURE"]:
        blocks.append(_block("MAX_TOTAL_EXPOSURE", f"Sudah {exp['totalExposure']} posisi + pending (maks {MANUAL_POLICY['MAX_TOTAL_EXPOSURE']})."))
    if exp["unprotected"] >= MANUAL_POLICY["MAX_UNPROTECTED"]:
        blocks.append(_block("MAX_UNPROTECTED", f"Sudah {exp['unprotected']} paparan belum Breakeven (maks {MANUAL_POLICY['MAX_UNPROTECTED']})."))

    eq_now = max(float(acc.equity or 0.0), 1.0)
    heat_before_usd = exp["positionsHeatUsd"] + exp["pendingHeatUsd"]
    heat_after_usd = heat_before_usd + risk_usd
    heat_before_pct = round(heat_before_usd / eq_now * 100.0, 2)
    heat_after_pct = round(heat_after_usd / eq_now * 100.0, 2)
    if heat_after_pct > MANUAL_POLICY["MAX_OPEN_HEAT_PCT"] + 1e-6:
        blocks.append(_block("PORTFOLIO_HEAT_CAP",
                             f"Heat jadi {heat_after_pct:.2f}% (sekarang {heat_before_pct:.2f}%), di atas {MANUAL_POLICY['MAX_OPEN_HEAT_PCT']:.2f}%."))

    # --- rugi harian ---------------------------------------------------------
    daily = _daily_loss(acc)
    cap = MANUAL_POLICY["DAILY_LOSS_CAP_PCT"]
    if daily["netPct"] <= -cap:
        blocks.append(_block("DAILY_LOSS_CAP_HIT", f"Rugi hari ini {daily['netPct']:.2f}% sudah menyentuh batas -{cap:.2f}%."))
    else:
        projected = (daily["netUsd"] - risk_usd) / daily["refUsd"] * 100.0
        if projected <= -cap:
            warnings.append(_warn("DAILY_CAP_AT_RISK",
                                  f"Kalau SL kena, rugi hari ini jadi {projected:.2f}% (batas -{cap:.2f}%)."))

    # --- jendela waktu --------------------------------------------------------
    in_rollover, wib = executor.is_rollover_blackout_wib()
    if in_rollover:
        if kind == "MARKET":
            blocks.append(_block("ROLLOVER_WINDOW", f"Market order ditahan selama rollover 04:50-05:10 WIB (sekarang {wib})."))
        else:
            warnings.append(_warn("ROLLOVER_WINDOW", f"Sekarang {wib}: spread rollover melebar, SL pending bisa tersentuh lebih awal."))

    if account["marginMode"] != "HEDGING":
        warnings.append(_warn("NETTING_ACCOUNT", "Akun ini netting: order searah simbol yang sama akan melebur jadi satu posisi.", needs_ack=False))

    # --- masa berlaku pending ------------------------------------------------
    expiry = str(payload.get("expiry") or "DAY").upper()
    if expiry not in ("DAY", "GTC"):
        expiry = "DAY"
    type_time = int(_mt("ORDER_TIME_GTC", 0))
    if kind != "MARKET":
        if expiry == "DAY":
            if sym["expirationMode"] & _EXPIRATION_DAY:
                type_time = int(_mt("ORDER_TIME_DAY", 1))
            else:
                expiry = "GTC"
                warnings.append(_warn("EXPIRY_DAY_UNSUPPORTED",
                                      "Broker tidak mendukung expiry harian untuk simbol ini; pending berlaku sampai dibatalkan.", needs_ack=False))
        elif not (sym["expirationMode"] & _EXPIRATION_GTC):
            blocks.append(_block("EXPIRY_GTC_UNSUPPORTED", "Broker tidak mendukung GTC untuk simbol ini. Pilih expiry harian."))
    else:
        expiry = None

    order = {
        "symbol": sym_name,
        "side": side,
        "kind": kind,
        "type": order_type,
        "entry": entry,
        "entryRef": round(entry_ref, digits),
        "sl": sl,
        "tp": tp,
        "volume": volume,
        "expiry": expiry,
    }
    order["previewHash"] = preview_hash(order)

    cid = _clean_client_id(payload.get("clientOrderId"))
    is_pending = kind != "MARKET"
    request = {
        "action": int(_mt("TRADE_ACTION_PENDING", 5)) if is_pending else int(_mt("TRADE_ACTION_DEAL", 1)),
        "symbol": sym_name,
        "volume": volume,
        "type": order_type,
        "price": round(entry_ref, digits),
        "sl": sl,
        "tp": tp if tp is not None else 0.0,
        "magic": MANUAL_MAGIC,
        "comment": _comment_for(cid or "PREVIEW"),
        "type_time": type_time,
    }
    if not is_pending:
        request["deviation"] = int(MANUAL_POLICY["MARKET_DEVIATION_POINTS"])

    checked_req, check = _order_check(request, _filling_candidates(info, is_pending))
    check_retcode = int(getattr(check, "retcode", -1)) if check is not None else None
    if check is None or check_retcode != 0:
        info_text = _retcode_info(check_retcode if check_retcode not in (None, -1) else None)
        comment = getattr(check, "comment", None) if check is not None else str(mt5.last_error())
        blocks.append(_block("ORDER_CHECK_FAILED",
                             f"Broker menolak simulasi order: {info_text.get('retcodeText') or comment or 'tanpa keterangan'}"
                             f"{f' ({comment})' if comment and info_text.get('retcodeText') else ''}"))

    return {
        "account": account,
        "symbol": sym,
        "market": market,
        "order": order,
        "risk": {
            "targetPct": round(target_pct, 3),
            "maxPct": round(max_pct, 3),
            "requestedPct": round(req_pct, 3),
            "equityRefUsd": round(equity_ref, 2),
            "budgetUsd": round(budget_usd, 2),
            "lossPerLotUsd": round(loss_per_lot, 4),
            "rawLot": round(raw_lot, 4),
            "minLotForced": bool(min_lot_forced and lot_override is None),
            "volume": volume,
            "riskUsd": risk_usd,
            "riskPct": risk_pct,
            "rewardUsd": reward_usd,
            "rewardPct": round(reward_usd / equity_ref * 100.0, 2) if reward_usd is not None else None,
            "rr": rr,
            "slDistance": round(sl_dist, digits),
            "tpDistance": round(abs(tp - entry_ref), digits) if tp is not None else None,
            "slPctOfPrice": round(sl_dist / entry_ref * 100.0, 3) if entry_ref > 0 else None,
            "slSpreadMultiple": round(sl_spread_mult, 1) if sl_spread_mult is not None else None,
        },
        "lotOptions": lot_options,
        "margin": {
            "requiredUsd": margin_req,
            "freeMarginUsd": round(free_margin, 2),
            "freeMarginAfterUsd": round(free_margin - margin_req, 2) if margin_req is not None else None,
        },
        "exposure": {
            "positions": exp["positions"],
            "pending": exp["pending"],
            "totalExposure": exp["totalExposure"],
            "symbolExposure": existing,
            "cluster": cluster,
            "clusterCount": exp["clusterCounts"].get(cluster, 0),
            "clusterCap": cluster_cap,
            "usdDirection": usd_dir,
            "usdDirectionCount": exp["usdDirectionalCounts"].get(usd_dir, 0) if usd_dir in exp["usdDirectionalCounts"] else None,
            "usdDirectionCap": MANUAL_POLICY["MAX_SAME_DIRECTION_USD"],
            "heatBeforePct": heat_before_pct,
            "heatAfterPct": heat_after_pct,
            "heatCapPct": MANUAL_POLICY["MAX_OPEN_HEAT_PCT"],
        },
        "daily": {**daily, "capPct": cap},
        "orderCheck": {
            **_retcode_info(check_retcode if check_retcode not in (None, -1) else None),
            "comment": getattr(check, "comment", None) if check is not None else None,
            "margin": round(float(getattr(check, "margin", 0.0) or 0.0), 2) if check is not None else None,
        },
        "warnings": warnings,
        "blocks": blocks,
        "_request": checked_req,
    }


def _assert_account(payload: Dict[str, Any]) -> Tuple[Optional[Any], Optional[Any], Optional[Dict[str, Any]]]:
    login, err = _expected_login(payload)
    if err:
        return None, None, {"success": False, "stage": "PRE_SEND", "reason": "ACCOUNT_NOT_ASSERTED", "detail": err}
    acc = mt5.account_info()
    term = mt5.terminal_info()
    if not acc:
        return None, None, {"success": False, "stage": "PRE_SEND", "reason": "NO_ACCOUNT_INFO", "detail": "account_info MT5 kosong."}
    if str(getattr(acc, "login", "")) != str(login):
        return None, None, {
            "success": False,
            "stage": "PRE_SEND",
            "reason": "ACCOUNT_MISMATCH",
            "detail": f"Terminal sedang login #{acc.login}, bukan #{login}. Order dibatalkan.",
        }
    return acc, term, None


def _public(ev: Dict[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in ev.items() if not k.startswith("_")}


# ------------------------------------------------------------------ publik --
def preview_manual_order(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Hitung kartu konfirmasi. Tidak pernah mengirim order."""
    payload = payload if isinstance(payload, dict) else {}
    with MT5_TERMINAL_LOCK:
        ok, err = executor._connect_mt5()
        if not ok:
            return {"success": False, "reason": "MT5_CONNECT_FAILED", "detail": err}
        try:
            acc, term, fail = _assert_account(payload)
            if fail:
                return fail
            ev = _evaluate(payload, acc, term)
            if "fatal" in ev:
                return {"success": True, "ok": False, "blocks": [ev["fatal"]], "warnings": [],
                        **{k: v for k, v in ev.items() if k in ("account", "symbol", "market")}}
            out = _public(ev)
            out["success"] = True
            out["ok"] = not ev["blocks"]
            out["needsAck"] = any(w.get("needsAck") for w in ev["warnings"])
            out["policyVersion"] = MANUAL_POLICY["VERSION"]
            out["magic"] = MANUAL_MAGIC
            out["validSeconds"] = MANUAL_POLICY["PREVIEW_VALID_SECONDS"]
            return out
        finally:
            mt5.shutdown()


def _locate_locked(cid: Optional[str], ticket: Optional[int]) -> Dict[str, Any]:
    """Mencari jejak order manual di terminal: pending, posisi, lalu riwayat."""
    comment = _comment_for(cid) if cid else None

    def _is_ours(obj) -> bool:
        if ticket is not None and int(getattr(obj, "ticket", 0) or 0) == ticket:
            return True
        if comment and str(getattr(obj, "comment", "") or "") == comment:
            return True
        return False

    for o in (mt5.orders_get() or []):
        if _is_ours(o):
            return {"found": True, "state": "PENDING", "ticket": int(o.ticket), "symbol": o.symbol,
                    "type": int(o.type), "volume": float(getattr(o, "volume_current", 0.0) or 0.0),
                    "price": float(getattr(o, "price_open", 0.0) or 0.0), "sl": float(o.sl or 0.0),
                    "tp": float(o.tp or 0.0), "magic": int(getattr(o, "magic", 0) or 0), "comment": o.comment}

    for p in (mt5.positions_get() or []):
        ident = int(getattr(p, "identifier", 0) or getattr(p, "ticket", 0) or 0)
        if _is_ours(p) or (ticket is not None and ident == ticket):
            return {"found": True, "state": "OPEN", "ticket": int(p.ticket), "positionTicket": int(p.ticket),
                    "symbol": p.symbol, "type": int(p.type), "volume": float(p.volume),
                    "price": float(p.price_open), "sl": float(p.sl or 0.0), "tp": float(p.tp or 0.0),
                    "profit": float(p.profit or 0.0), "magic": int(getattr(p, "magic", 0) or 0), "comment": p.comment}

    now = datetime.now()
    since = now - timedelta(days=int(MANUAL_POLICY["HISTORY_LOOKBACK_DAYS"]))
    hist_orders = list(mt5.history_orders_get(since, now + timedelta(days=1)) or [])
    mine = [o for o in hist_orders if _is_ours(o)]
    if not mine:
        return {"found": False, "state": "NOT_FOUND"}
    order = sorted(mine, key=lambda o: int(getattr(o, "time_done", 0) or getattr(o, "time_setup", 0) or 0))[-1]
    state_code = int(getattr(order, "state", -1))
    state_name = {
        2: "CANCELLED", 3: "PARTIAL", 4: "FILLED", 5: "REJECTED", 6: "EXPIRED",
    }.get(state_code, f"STATE_{state_code}")
    out = {"found": True, "state": state_name, "ticket": int(order.ticket), "symbol": order.symbol,
           "type": int(order.type), "volume": float(getattr(order, "volume_initial", 0.0) or 0.0),
           "price": float(getattr(order, "price_open", 0.0) or 0.0), "magic": int(getattr(order, "magic", 0) or 0),
           "comment": getattr(order, "comment", "")}
    if state_name == "FILLED":
        position_id = int(getattr(order, "position_id", 0) or order.ticket)
        deals = list(mt5.history_deals_get(position=position_id) or [])
        out_deals = [d for d in deals if int(getattr(d, "entry", 0)) in (1, 2)]
        if out_deals:
            net = sum(float(d.profit or 0.0) + float(d.commission or 0.0) + float(d.swap or 0.0) for d in out_deals)
            out.update({"state": "CLOSED", "positionTicket": position_id, "netProfit": round(net, 2)})
        else:
            out.update({"positionTicket": position_id})
    return out


def commit_manual_order(payload: Dict[str, Any]) -> Dict[str, Any]:
    """
    Mengirim order yang sudah dilihat user. Semua gerbang dinilai ulang
    dengan harga terbaru; parameter wajib sama persis dengan kartu
    (previewHash). Aman diulang: clientOrderId yang sama tidak pernah
    menghasilkan order kedua.

    `stage` di jawaban memberi tahu pemanggil apa yang boleh dilakukan:
      PRE_SEND      - order belum dikirim; aman dicoba lagi
      SENT          - broker sudah menjawab (sukses atau retcode gagal)
      SENT_UNKNOWN  - order_send dipanggil tapi jawabannya hilang;
                      JANGAN kirim ulang, rekonsiliasi lewat status
    """
    payload = payload if isinstance(payload, dict) else {}
    cid = _clean_client_id(payload.get("clientOrderId"))
    if not cid:
        return {"success": False, "stage": "PRE_SEND", "reason": "BAD_CLIENT_ORDER_ID",
                "detail": "clientOrderId wajib 6-24 karakter [A-Za-z0-9_-]."}
    guard_key = f"manual:{cid}"

    cached = ORDER_IDEMPOTENCY_GUARD.get(guard_key)
    if cached is not None:
        cached["duplicateBlocked"] = True
        return cached

    with MT5_TERMINAL_LOCK:
        cached = ORDER_IDEMPOTENCY_GUARD.get(guard_key)
        if cached is not None:
            cached["duplicateBlocked"] = True
            return cached

        ok, err = executor._connect_mt5()
        if not ok:
            return {"success": False, "stage": "PRE_SEND", "reason": "MT5_CONNECT_FAILED", "detail": err}
        try:
            acc, term, fail = _assert_account(payload)
            if fail:
                return fail

            # MT5 adalah sumber kebenaran: bila order dengan id ini sudah ada,
            # kembalikan itu - jangan kirim lagi.
            existing = _locate_locked(cid, None)
            if existing.get("found"):
                res = {"success": True, "stage": "SENT", "duplicateBlocked": True,
                       "reason": "ALREADY_EXISTS", "existing": existing,
                       "ticket": existing.get("ticket"), "state": existing.get("state")}
                ORDER_IDEMPOTENCY_GUARD.record(guard_key, res)
                return res

            eval_payload = dict(payload)
            eval_payload["lot"] = payload.get("volume")
            ev = _evaluate(eval_payload, acc, term)
            if "fatal" in ev:
                return {"success": False, "stage": "PRE_SEND", "reason": "BLOCKED", "blocks": [ev["fatal"]]}
            if ev["blocks"]:
                return {"success": False, "stage": "PRE_SEND", "reason": "BLOCKED", "blocks": ev["blocks"],
                        "preview": _public(ev)}

            expected_hash = str(payload.get("previewHash") or "")
            if not expected_hash or expected_hash != ev["order"]["previewHash"]:
                return {"success": False, "stage": "PRE_SEND", "reason": "PREVIEW_MISMATCH",
                        "detail": "Parameter order berubah sejak kartu dibuat (harga/lot/SL/TP). Buat kartu baru.",
                        "preview": _public(ev)}

            if any(w.get("needsAck") for w in ev["warnings"]) and not bool(payload.get("ackWarnings")):
                return {"success": False, "stage": "PRE_SEND", "reason": "ACK_REQUIRED",
                        "warnings": ev["warnings"], "preview": _public(ev)}

            request = dict(ev["_request"])
            request["comment"] = _comment_for(cid)
            if ev["order"]["kind"] == "MARKET":
                tick = mt5.symbol_info_tick(request["symbol"])
                if tick:
                    request["price"] = float(tick.ask if ev["order"]["side"] == "BUY" else tick.bid)

            try:
                result = mt5.order_send(request)
            except Exception as exc:  # pragma: no cover - IPC putus di tengah
                return {"success": False, "stage": "SENT_UNKNOWN", "reason": "ORDER_SEND_EXCEPTION",
                        "detail": str(exc), "clientOrderId": cid}
            if result is None:
                return {"success": False, "stage": "SENT_UNKNOWN", "reason": "ORDER_SEND_NO_RESULT",
                        "detail": str(mt5.last_error()), "clientOrderId": cid}

            retcode = int(getattr(result, "retcode", -1))
            is_pending = ev["order"]["kind"] != "MARKET"
            success = retcode in (_SUCCESS_PENDING if is_pending else _SUCCESS_MARKET)
            res = {
                "success": success,
                "stage": "SENT",
                "clientOrderId": cid,
                **_retcode_info(retcode),
                "brokerComment": getattr(result, "comment", None),
                "ticket": int(getattr(result, "order", 0) or 0) or None,
                "dealTicket": int(getattr(result, "deal", 0) or 0) or None,
                "filledPrice": float(getattr(result, "price", 0.0) or 0.0) or None,
                "filledVolume": float(getattr(result, "volume", 0.0) or 0.0) or None,
                "state": ("PENDING" if is_pending else "OPEN") if success else "REJECTED",
                "order": ev["order"],
                "risk": ev["risk"],
                "accountLogin": str(acc.login),
            }
            if success:
                ORDER_IDEMPOTENCY_GUARD.record(guard_key, res)
            return res
        finally:
            mt5.shutdown()


def status_manual_order(payload: Dict[str, Any]) -> Dict[str, Any]:
    payload = payload if isinstance(payload, dict) else {}
    cid = _clean_client_id(payload.get("clientOrderId"))
    ticket = payload.get("ticket")
    try:
        ticket = int(ticket) if ticket not in (None, "") else None
    except (TypeError, ValueError):
        ticket = None
    if not cid and ticket is None:
        return {"success": False, "reason": "BAD_REQUEST", "detail": "Butuh clientOrderId atau ticket."}
    with MT5_TERMINAL_LOCK:
        ok, err = executor._connect_mt5()
        if not ok:
            return {"success": False, "reason": "MT5_CONNECT_FAILED", "detail": err}
        try:
            acc, _term, fail = _assert_account(payload)
            if fail:
                return fail
            return {"success": True, **_locate_locked(cid, ticket)}
        finally:
            mt5.shutdown()


def cancel_manual_order(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Membatalkan pending order MANUAL. Pending milik bot tidak bisa disentuh dari sini."""
    payload = payload if isinstance(payload, dict) else {}
    try:
        ticket = int(payload.get("ticket"))
    except (TypeError, ValueError):
        return {"success": False, "reason": "BAD_REQUEST", "detail": "ticket wajib angka."}
    with MT5_TERMINAL_LOCK:
        ok, err = executor._connect_mt5()
        if not ok:
            return {"success": False, "reason": "MT5_CONNECT_FAILED", "detail": err}
        try:
            acc, _term, fail = _assert_account(payload)
            if fail:
                return fail
            orders = list(mt5.orders_get(ticket=ticket) or [])
            if not orders:
                return {"success": False, "reason": "ORDER_NOT_FOUND",
                        "detail": f"Pending #{ticket} tidak ada (sudah terisi, kedaluwarsa, atau dibatalkan).",
                        **{"status": _locate_locked(None, ticket)}}
            order = orders[0]
            if int(getattr(order, "magic", 0) or 0) != MANUAL_MAGIC:
                return {"success": False, "reason": "NOT_MANUAL_ORDER",
                        "detail": f"#{ticket} bukan order manual; tidak bisa dibatalkan dari Telegram."}
            res = mt5.order_send({"action": int(_mt("TRADE_ACTION_REMOVE", 8)), "order": ticket})
            retcode = int(getattr(res, "retcode", -1)) if res is not None else None
            return {"success": retcode == 10009, "ticket": ticket, **_retcode_info(retcode),
                    "brokerComment": getattr(res, "comment", None) if res is not None else str(mt5.last_error())}
        finally:
            mt5.shutdown()
