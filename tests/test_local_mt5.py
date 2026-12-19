import MetaTrader5 as mt5
import sys

sys.stdout.reconfigure(encoding='utf-8')

print("MetaTrader5 Package Version:", mt5.__version__)

# Inisialisasi koneksi ke terminal MT5 lokal
initialized = mt5.initialize(path="C:\\Program Files\\MetaTrader 5\\terminal64.exe")

if not initialized:
    print(f"initialize() failed, error code = {mt5.last_error()}")
    sys.exit(1)

print("✅ Terminal MT5 initialized successfully!")
terminal_info = mt5.terminal_info()
print(f"Terminal build: {terminal_info.build}, Connected: {terminal_info.connected}, Path: {terminal_info.path}")

# Lakukan login ke akun RoboForex
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
from mt5_account import get_active_account
_acc = get_active_account()
login = int(_acc["login"])
password = _acc["password"]
server = _acc["server"]
print(f"\nAttempting login to #{login} on {server}...")
authorized = mt5.login(login, password=password, server=server)

if authorized:
    print("🎉 LOGIN SUCCESSFUL TO ROBOFOREX BROKER!")
    account_info = mt5.account_info()
    print(f"Account: #{account_info.login}")
    print(f"Name: {account_info.name}")
    print(f"Server: {account_info.server}")
    print(f"Balance: ${account_info.balance}")
    print(f"Equity: ${account_info.equity}")
    print(f"Margin: ${account_info.margin}")
    print(f"Free Margin: ${account_info.margin_free}")
    print(f"Leverage: 1:{account_info.leverage}")
    
    # Test Orderbook / Market Depth
    print("\nSubscribing to Market Depth (Orderbook) for XAUUSD...")
    book_added = mt5.market_book_add("XAUUSD")
    if book_added:
        print("✅ Orderbook subscribed!")
        import time
        time.sleep(1)
        book = mt5.market_book_get("XAUUSD")
        if book:
            print(f"Live Orderbook Entries ({len(book)} levels):")
            for item in book[:5]:
                entry_type = "BUY (BID)" if item.type == 1 else "SELL (ASK)"
                print(f"  {entry_type} | Price: {item.price} | Volume: {item.volume}")
        else:
            print("Orderbook empty or waiting for market ticks.")
        mt5.market_book_release("XAUUSD")
    else:
        print(f"market_book_add failed: {mt5.last_error()}")

    # Test Live Tick
    tick = mt5.symbol_info_tick("XAUUSD")
    if tick:
        print(f"\nXAUUSD Live Tick -> Bid: {tick.bid} | Ask: {tick.ask} | Time: {tick.time}")
else:
    print(f"❌ Login failed, error code: {mt5.last_error()}")

mt5.shutdown()
