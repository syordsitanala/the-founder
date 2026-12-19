import os
import sys
import json
import time
from datetime import datetime, timedelta

# Pastikan encoding UTF-8 di Windows
sys.stdout.reconfigure(encoding='utf-8')

try:
    import MetaTrader5 as mt5
except ImportError:
    print(json.dumps({"success": False, "error": "Package MetaTrader5 is not installed."}))
    sys.exit(1)

# ============================================================
# KREDENSIAL — dari mt5_account.py (env var), bukan hardcode.
# Saklar IS_ROBOFOREX menentukan akun mana yang dipakai.
# Investor password sudah cukup: skrip ini hanya MEMBACA, tidak kirim order.
# ============================================================
from mt5_account import get_active_account, describe_missing_config, get_gold_symbol
from mt5_lock import MT5_TERMINAL_LOCK


def summarize_funding(raw_deals):
    """
    Setoran, penarikan, P/L trading penuh, dan biaya non-trading dari riwayat
    deal MT5 - angka asli broker, bukan turunan.

    - totalDeposits / totalWithdrawals / netDeposits: deal DEAL_TYPE_BALANCE.
    - tradingNetPnl: SEMUA deal BUY/SELL (masuk & keluar) = profit + swap +
      komisi + fee, jadi komisi saat entry ikut terhitung.
    - nonTradeAdjustments: deal lain yang mengubah saldo (charge, koreksi,
      komisi periodik, bunga, pajak, ...). Kredit broker tidak dihitung karena
      tidak mengubah balance.

    Riwayat tidak terbaca = semua None. Tidak ada satu pun deal BALANCE =
    setoran tidak diketahui (None), bukan 0.
    """
    if not raw_deals:
        return {
            "totalDeposits": None, "totalWithdrawals": None, "netDeposits": None,
            "balanceOperationsCount": 0, "tradingNetPnl": None, "nonTradeAdjustments": None,
        }

    t_buy = getattr(mt5, "DEAL_TYPE_BUY", 0)
    t_sell = getattr(mt5, "DEAL_TYPE_SELL", 1)
    t_balance = getattr(mt5, "DEAL_TYPE_BALANCE", 2)
    t_credit = getattr(mt5, "DEAL_TYPE_CREDIT", 3)

    deposits = 0.0
    withdrawals = 0.0
    trading = 0.0
    adjustments = 0.0
    balance_ops = 0
    for d in raw_deals:
        amount = (float(getattr(d, "profit", 0.0) or 0.0)
                  + float(getattr(d, "swap", 0.0) or 0.0)
                  + float(getattr(d, "commission", 0.0) or 0.0)
                  + float(getattr(d, "fee", 0.0) or 0.0))
        if d.type == t_balance:
            balance_ops += 1
            if amount > 0:
                deposits += amount
            else:
                withdrawals += -amount
        elif d.type in (t_buy, t_sell):
            trading += amount
        elif d.type == t_credit:
            continue
        else:
            adjustments += amount

    out = {
        "balanceOperationsCount": balance_ops,
        "tradingNetPnl": round(trading, 2),
        "nonTradeAdjustments": round(adjustments, 2),
    }
    if balance_ops:
        out.update({
            "totalDeposits": round(deposits, 2),
            "totalWithdrawals": round(withdrawals, 2),
            "netDeposits": round(deposits - withdrawals, 2),
        })
    else:
        out.update({"totalDeposits": None, "totalWithdrawals": None, "netDeposits": None})
    return out


def get_bridge_data():
    with MT5_TERMINAL_LOCK:
        return _get_bridge_data_locked()


def _get_bridge_data_locked():
    active = get_active_account()
    terminal_path = active["terminal_path"]

    # Gagal lebih awal bila env belum diisi — jangan menebak akun pengganti
    if not active["is_configured"] or not active["password"] or not active["server"]:
        return {"success": False, "error": describe_missing_config()}

    try:
        login = int(active["login"])
    except ValueError:
        return {
            "success": False,
            "error": "Login MT5 harus berupa angka, dapat '{}'.".format(active["login"])
        }

    password = active["password"]
    server = active["server"]

    # Inisialisasi koneksi ke terminal.
    # Tanpa MT5_TERMINAL_PATH, biarkan paket MetaTrader5 mendeteksi sendiri.
    initialized = mt5.initialize(path=terminal_path) if terminal_path else mt5.initialize()
    if not initialized:
        err = mt5.last_error()
        where = terminal_path or "(auto-detect)"
        return {
            "success": False,
            "error": f"Failed to initialize MetaTrader 5 terminal at {where}: {err}",
            "errorCode": err[0] if isinstance(err, tuple) else err
        }

    # Login ke akun
    if not mt5.login(login, password=password, server=server):
        err = mt5.last_error()
        mt5.shutdown()
        return {
            "success": False,
            "error": f"Failed to login to #{login} on {server}: {err}",
            "errorCode": err[0] if isinstance(err, tuple) else err
        }
    
    # Ambil Account Info
    acc = mt5.account_info()
    if not acc:
        mt5.shutdown()
        return {"success": False, "error": "Could not read account_info from broker."}
    
    terminal_info = mt5.terminal_info()
    
    account_data = {
        "login": str(acc.login),
        "name": acc.name,
        "server": acc.server,
        # Nama broker dibaca dari akun, bukan dikunci ke satu broker
        "broker": getattr(acc, "company", None) or acc.server,
        "currency": acc.currency,
        "balance": round(acc.balance, 2),
        "equity": round(acc.equity, 2),
        "margin": round(acc.margin, 2),
        "freeMargin": round(acc.margin_free, 2),
        "marginLevel": round(acc.margin_level, 2) if acc.margin_level else 0.0,
        "floatingProfit": round(acc.equity - acc.balance, 2),
        "leverage": f"1:{acc.leverage}",
        # Tanpa terminal_info nilainya TIDAK DIKETAHUI (None) - dulu diisi
        # angka contoh (connected True, ping 18 ms, build 6075).
        "connected": terminal_info.connected if terminal_info else None,
        "pingMs": terminal_info.ping_last // 1000 if terminal_info and hasattr(terminal_info, 'ping_last') else None,
        "tradeAllowed": acc.trade_allowed,
        "terminalBuild": terminal_info.build if terminal_info else None,
        "timestamp": datetime.now().isoformat()
    }
    
    # Ambil Open Positions
    raw_positions = mt5.positions_get()
    positions = []
    total_floating = 0.0
    if raw_positions:
        for p in raw_positions:
            pos_type = "BUY" if p.type == 0 else "SELL"
            total_floating += p.profit
            positions.append({
                "ticket": p.ticket,
                "symbol": p.symbol,
                "type": pos_type,
                "volume": round(p.volume, 2),
                "openPrice": p.price_open,
                "currentPrice": p.price_current,
                "sl": p.sl,
                "tp": p.tp,
                "profit": round(p.profit, 2),
                "magic": int(getattr(p, "magic", 0) or 0),
                "time": datetime.fromtimestamp(p.time).strftime("%Y.%m.%d %H:%M:%S") if p.time else "",
                "comment": p.comment or ""
            })
    
    account_data["floatingProfit"] = round(total_floating, 2) if positions else round(acc.equity - acc.balance, 2)
    account_data["openPositionsCount"] = len(positions)

    # Ambil Pending Orders (agar tidak ada orphan limit/stop order tersembunyi)
    raw_orders = mt5.orders_get()
    pending_orders = []
    if raw_orders:
        for o in raw_orders:
            pending_orders.append({
                "ticket": int(o.ticket),
                "symbol": o.symbol,
                "type": int(getattr(o, "type", 0)),
                "volume": round(float(getattr(o, "volume_current", 0.0) or getattr(o, "volume_initial", 0.0)), 2),
                "openPrice": float(getattr(o, "price_open", 0.0)),
                "sl": float(getattr(o, "sl", 0.0)),
                "tp": float(getattr(o, "tp", 0.0)),
                "magic": int(getattr(o, "magic", 0) or 0),
                "time": datetime.fromtimestamp(o.time_setup).strftime("%Y.%m.%d %H:%M:%S") if getattr(o, "time_setup", 0) else "",
                "comment": getattr(o, "comment", "") or ""
            })
    account_data["pendingOrdersCount"] = len(pending_orders)
    
    # Ambil Live Tick Emas — nama simbol per broker, wajib aktif di Market Watch
    gold_symbol = get_gold_symbol()
    selected = mt5.symbol_select(gold_symbol, True)

    tick = None
    if selected:
        # Setelah symbol_select(), MT5 perlu sesaat untuk mulai berlangganan
        # tick simbol itu. Pembacaan pertama lazimnya mengembalikan nol,
        # jadi coba beberapa kali sebelum menyerah.
        for _ in range(6):
            t = mt5.symbol_info_tick(gold_symbol)
            if t and (t.bid or t.ask):
                tick = t
                break
            time.sleep(0.25)

    tick_data = None
    if tick:
        spread_pts = round((tick.ask - tick.bid) * 100, 1)
        tick_data = {
            "symbol": gold_symbol,
            "bid": tick.bid,
            "ask": tick.ask,
            "spread": spread_pts,
            "time": datetime.fromtimestamp(tick.time).strftime("%Y.%m.%d %H:%M:%S") if tick.time else "",
            "volume": tick.volume,
            "source": "LIVE_TICK"
        }
    elif selected:
        # Tidak ada tick mengalir (pasar tutup / belum ada kutipan).
        # Pakai harga penutupan bar M1 terakhir, dan tandai dengan jujur
        # supaya tidak pernah disalahartikan sebagai harga live.
        bars = mt5.copy_rates_from_pos(gold_symbol, mt5.TIMEFRAME_M1, 0, 1)
        if bars is not None and len(bars) > 0:
            b = bars[0]
            close = float(b[4])
            tick_data = {
                "symbol": gold_symbol,
                "bid": close,
                "ask": close,
                "spread": 0.0,
                "time": datetime.fromtimestamp(int(b[0])).strftime("%Y.%m.%d %H:%M:%S"),
                "volume": int(b[5]),
                "source": "LAST_M1_CLOSE"
            }
    
    # Ambil Riwayat Deals Riil dari Broker (Closed Trades)
    # date_to sengaja +1 hari: waktu deal di MT5 tercatat dalam jam server
    # broker (EET, UTC+2/+3), sedangkan datetime.now() memakai jam VPS. Dengan
    # batas "sekarang", deal yang baru ditutup tidak terbaca selama 2-3 jam.
    from_date = datetime(2020, 1, 1)
    to_date = datetime.now() + timedelta(days=1)
    raw_deals = mt5.history_deals_get(from_date, to_date)
    deals = []
    
    gross_profit = 0.0
    gross_loss = 0.0
    net_profit = 0.0
    win_rate = 0.0
    closed_trades_count = 0

    if raw_deals:
        closed = [d for d in raw_deals if d.entry == 1]
        closed_trades_count = len(closed)
        wins = [d for d in closed if d.profit > 0]
        losses = [d for d in closed if d.profit < 0]
        gross_profit = round(sum(d.profit for d in wins), 2)
        gross_loss = round(sum(d.profit for d in losses), 2)
        net_profit = round(gross_profit + gross_loss, 2)
        win_rate = round((len(wins) / closed_trades_count * 100), 2) if closed_trades_count > 0 else 0.0

        # Ambil 50 transaksi closed terbaru
        sorted_closed = sorted(closed, key=lambda d: d.time, reverse=True)[:50]
        for d in sorted_closed:
            deal_type = "buy" if d.type == 0 else "sell"
            deals.append({
                "ticket": d.ticket,
                "order": d.order,
                "time": datetime.fromtimestamp(d.time).strftime("%Y.%m.%d %H:%M:%S") if d.time else "",
                "symbol": d.symbol or "XAUUSD",
                "type": deal_type,
                "volume": round(d.volume, 2),
                "price": d.price,
                "commission": round(d.commission, 2),
                "swap": round(d.swap, 2),
                "profit": round(d.profit, 2),
                "comment": d.comment or ""
            })

    # Bantu diagnosa kalau harga emas tidak bisa didapat
    if tick_data is None:
        if not selected:
            account_data["goldSymbolWarning"] = (
                "Simbol '{}' tidak tersedia / tidak bisa diaktifkan di broker ini. "
                "Set env GOLD_SYMBOL ke nama yang benar.".format(gold_symbol)
            )
        else:
            account_data["goldSymbolWarning"] = (
                "Simbol '{}' aktif, tetapi tidak ada tick maupun bar M1. "
                "Kemungkinan pasar sedang tutup atau kutipan belum tersedia "
                "untuk akun ini.".format(gold_symbol)
            )

    account_data["grossProfit"] = gross_profit
    account_data["grossLoss"] = gross_loss
    account_data["netProfit"] = net_profit
    account_data["winRate"] = win_rate
    account_data["closedTradesCount"] = closed_trades_count

    # Modal dibaca dari deal setoran/penarikan (DEAL_TYPE_BALANCE). Dulu
    # initialDeposit = saldo - profit tertutup (tanpa swap/komisi), sehingga
    # akun #39353843 tampil $9.999. Setoran tidak ditemukan = None.
    account_data.update(summarize_funding(raw_deals))
    account_data["initialDeposit"] = account_data["netDeposits"]

    mt5.shutdown()
    
    return {
        "success": True,
        "source": "PHYSICAL_BROKER_MT5",
        "account": account_data,
        "positions": positions,
        "pendingOrders": pending_orders,
        "tick": tick_data,
        "deals": deals
    }

if __name__ == "__main__":
    data = get_bridge_data()
    print(json.dumps(data, ensure_ascii=False))
