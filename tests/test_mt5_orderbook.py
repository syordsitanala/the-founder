import MetaTrader5 as mt5
import sys
import time

sys.stdout.reconfigure(encoding='utf-8')

mt5.initialize(path="C:\\Program Files\\MetaTrader 5\\terminal64.exe")
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
from mt5_account import get_active_account
_acc = get_active_account()
mt5.login(int(_acc["login"]), password=_acc["password"], server=_acc["server"])

print("=== REAL LIVE ACCOUNT DATA ===")
acc = mt5.account_info()
print(f"Login: #{acc.login} ({acc.name})")
print(f"Server: {acc.server}")
print(f"Balance: ${acc.balance}")
print(f"Equity: ${acc.equity}")
print(f"Margin: ${acc.margin}")
print(f"Free Margin: ${acc.margin_free}")
print(f"Leverage: 1:{acc.leverage}")

# Live Positions
positions = mt5.positions_get()
print(f"\nLive Open Positions ({len(positions)}):")
for p in positions:
    p_type = "BUY" if p.type == 0 else "SELL"
    print(f"Ticket #{p.ticket} | {p_type} {p.volume} lot {p.symbol} @ {p.price_open} | Current: {p.price_current} | Profit: ${p.profit}")

# Orderbook (Market Depth)
print("\n=== TESTING LIVE ORDERBOOK (DEPTH OF MARKET) ===")
sub_ok = mt5.market_book_add("XAUUSD")
print("market_book_add('XAUUSD'):", sub_ok)
time.sleep(1.5)

book = mt5.market_book_get("XAUUSD")
if book:
    print(f"Orderbook Levels received: {len(book)}")
    for item in book:
        side = "BID (BUY)" if item.type == 1 else ("ASK (SELL)" if item.type == 2 else "OTHER")
        print(f"  {side} | Price: {item.price} | Volume: {item.volume}")
else:
    print("Market depth not active for XAUUSD at this second, checking tick:")
    tick = mt5.symbol_info_tick("XAUUSD")
    print(f"XAUUSD Tick -> Bid: {tick.bid} | Ask: {tick.ask} | Last: {tick.last} | Vol: {tick.volume}")

mt5.market_book_release("XAUUSD")
mt5.shutdown()
