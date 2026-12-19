"""
test_mt5_bridge_funding.py - riwayat deal & modal asli di scripts/mt5_bridge.py
(perubahan berkas terkunci atas izin user, 12 Des 2026).

  1. Riwayat deal ditarik sampai BESOK (deal baru tidak telat 2-3 jam).
  2. Modal = deal setoran/penarikan (DEAL_TYPE_BALANCE), bukan saldo - profit.
  3. P/L trading penuh (termasuk komisi entry) & biaya non-trading terpisah.
  4. Tidak ada angka contoh saat data tidak ada (None, bukan 0/True/18/6075).

Terminal MetaTrader5 diganti modul palsu di memori; tidak ada broker disentuh.
    python tests/test_mt5_bridge_funding.py
"""
import os
import sys
import types
import unittest
from datetime import datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scripts"))

DEAL_BUY, DEAL_SELL, DEAL_BALANCE, DEAL_CREDIT, DEAL_CHARGE = 0, 1, 2, 3, 4
ENTRY_IN, ENTRY_OUT = 0, 1


def deal(type_, profit=0.0, entry=ENTRY_IN, swap=0.0, commission=0.0, fee=0.0, ticket=1):
    return types.SimpleNamespace(
        ticket=ticket, order=ticket, time=1765500000, type=type_, entry=entry,
        profit=profit, swap=swap, commission=commission, fee=fee,
        symbol="XAUUSD.GK", volume=0.1, price=1.0, comment="",
    )


class FakeTerminal:
    def __init__(self):
        self.reset()

    def reset(self):
        self.deals = ()
        self.history_calls = []
        self.terminal = types.SimpleNamespace(connected=True, ping_last=17000, build=6380)

    def initialize(self, *a, **k): return True
    def login(self, *a, **k): return True
    def shutdown(self): return True
    def last_error(self): return (1, "Success")

    def account_info(self):
        return types.SimpleNamespace(
            login=11110001, name="Test", server="TestBroker-Live", company="Test Co", currency="USD",
            balance=9890.94, equity=9890.94, margin=0.0, margin_free=9890.94, margin_level=0.0,
            leverage=100, trade_allowed=True,
        )

    def terminal_info(self): return self.terminal
    def positions_get(self): return ()
    def orders_get(self): return ()
    def symbol_select(self, *a): return True
    def symbol_info_tick(self, s): return types.SimpleNamespace(bid=3729.8, ask=3730.0, time=1765500000, volume=0)
    def copy_rates_from_pos(self, *a): return None

    def history_deals_get(self, date_from, date_to):
        self.history_calls.append((date_from, date_to))
        return self.deals


TERM = FakeTerminal()


def _install_fake_mt5():
    fake = types.ModuleType("MetaTrader5")
    for k, v in dict(DEAL_TYPE_BUY=DEAL_BUY, DEAL_TYPE_SELL=DEAL_SELL, DEAL_TYPE_BALANCE=DEAL_BALANCE,
                     DEAL_TYPE_CREDIT=DEAL_CREDIT, DEAL_TYPE_CHARGE=DEAL_CHARGE, TIMEFRAME_M1=1).items():
        setattr(fake, k, v)
    for name in ("initialize", "login", "shutdown", "last_error", "account_info", "terminal_info",
                 "positions_get", "orders_get", "symbol_select", "symbol_info_tick",
                 "copy_rates_from_pos", "history_deals_get"):
        setattr(fake, name, (lambda n: (lambda *a, **kw: getattr(TERM, n)(*a, **kw)))(name))
    sys.modules["MetaTrader5"] = fake


_install_fake_mt5()
os.environ.update({
    "MT5_LOGIN": "11110001", "MT5_PASSWORD": "test-only", "MT5_SERVER": "TestBroker-Live",
    "IS_ROBOFOREX": "false", "GOLD_SYMBOL": "XAUUSD.GK",
})

import mt5_bridge  # noqa: E402


class BridgeFundingTest(unittest.TestCase):
    def setUp(self):
        TERM.reset()

    def run_bridge(self):
        data = mt5_bridge.get_bridge_data()
        self.assertTrue(data["success"], data)
        return data["account"]

    def test_history_window_reaches_tomorrow(self):
        before = datetime.now()
        self.run_bridge()
        _, date_to = TERM.history_calls[-1]
        self.assertGreaterEqual(date_to, before + timedelta(hours=23))

    def test_funding_from_balance_deals(self):
        TERM.deals = (
            deal(DEAL_BALANCE, 10000.0, ticket=1),                                # setoran
            deal(DEAL_BUY, 0.0, ENTRY_IN, commission=-0.5, ticket=2),             # komisi entry
            deal(DEAL_SELL, -53.07, ENTRY_OUT, swap=-0.5, ticket=3),              # tutup rugi
            deal(DEAL_BUY, 50.0, ENTRY_OUT, ticket=4),                            # tutup untung
            deal(DEAL_CHARGE, -1.0, ticket=5),                                    # biaya broker
            deal(DEAL_CREDIT, 500.0, ticket=6),                                   # kredit: bukan balance
            deal(DEAL_BALANCE, -200.0, ticket=7),                                 # penarikan
        )
        a = self.run_bridge()
        self.assertEqual(a["totalDeposits"], 10000.0)
        self.assertEqual(a["totalWithdrawals"], 200.0)
        self.assertEqual(a["netDeposits"], 9800.0)
        self.assertEqual(a["balanceOperationsCount"], 2)
        self.assertEqual(a["tradingNetPnl"], -4.07)        # -0.5 + (-53.07 - 0.5) + 50
        self.assertEqual(a["nonTradeAdjustments"], -1.0)
        self.assertEqual(a["initialDeposit"], 9800.0)      # bukan saldo - netProfit lagi
        # Field lama tetap sama artinya (kompatibel dengan pemakai lain).
        self.assertEqual(a["netProfit"], -3.07)
        self.assertEqual(a["closedTradesCount"], 2)
        self.assertEqual(a["winRate"], 50.0)

    def test_no_balance_deal_means_unknown_not_zero(self):
        TERM.deals = (deal(DEAL_SELL, 12.5, ENTRY_OUT, ticket=9),)
        a = self.run_bridge()
        self.assertIsNone(a["netDeposits"])
        self.assertIsNone(a["totalDeposits"])
        self.assertIsNone(a["initialDeposit"])
        self.assertEqual(a["tradingNetPnl"], 12.5)

    def test_history_unavailable_means_unknown(self):
        TERM.deals = None
        a = self.run_bridge()
        for k in ("netDeposits", "totalDeposits", "totalWithdrawals", "tradingNetPnl", "nonTradeAdjustments", "initialDeposit"):
            self.assertIsNone(a[k], k)

    def test_missing_terminal_info_is_unknown_not_sample_numbers(self):
        TERM.terminal = None
        a = self.run_bridge()
        self.assertIsNone(a["connected"])
        self.assertIsNone(a["pingMs"])
        self.assertIsNone(a["terminalBuild"])

    def test_live_terminal_info_passes_through(self):
        a = self.run_bridge()
        self.assertTrue(a["connected"])
        self.assertEqual(a["pingMs"], 17)
        self.assertEqual(a["terminalBuild"], 6380)


if __name__ == "__main__":
    unittest.main(verbosity=2)
