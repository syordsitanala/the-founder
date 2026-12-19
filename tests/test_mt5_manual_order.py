"""
============================================================================
test_mt5_manual_order.py - Uji mesin order manual akun kedua (tanpa MT5 asli)
============================================================================
Terminal MetaTrader5 diganti modul palsu di memori SEBELUM modul bridge
diimpor, jadi tidak ada satu pun panggilan ke broker. Yang diuji:

  - sizing dari spesifikasi simbol (lot minimum, step, plafon risiko)
  - geometri order terhadap harga pasar (LIMIT/STOP/market, sisi SL/TP)
  - gerbang paparan: posisi + PENDING, klaster, heat, rugi harian
  - commit: hash kartu, wajib ack, idempotensi (termasuk setelah restart)
  - cancel/status hanya untuk order manual
  - profil env akun kedua & tanda tangan HMAC rute manual
  - rute FastAPI (bila fastapi terpasang)

Jalankan:  python tests/test_mt5_manual_order.py
============================================================================
"""

import os
import sys
import types
import unittest
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.normpath(os.path.join(HERE, "..", "scripts"))
sys.path.insert(0, SCRIPTS)

ACC2 = "39362052"
ACC1 = "39353843"


# ------------------------------------------------------------ MT5 palsu --
class FakeTerminal:
    def __init__(self):
        self.reset()

    def reset(self):
        self.account = types.SimpleNamespace(
            login=int(ACC2), server="TriveInvest-MT5-Live", currency="USD",
            balance=9945.93, equity=9950.25, margin_free=9925.25, margin_level=0.0,
            leverage=400, margin_mode=2, trade_allowed=True,
            # dipakai mt5_bridge.get_bridge_data (rute /api/mt5/live)
            name="Uji", margin=0.0, company="Trive Invest",
        )
        self.terminal = types.SimpleNamespace(trade_allowed=True, connected=True, ping_last=17000, build=6249)
        self.symbols = {
            "XAUUSD.GK": types.SimpleNamespace(
                digits=2, point=0.01, trade_tick_size=0.01, trade_tick_value=1.0,
                trade_contract_size=100.0, volume_min=0.10, volume_step=0.10, volume_max=50.0,
                trade_stops_level=0, trade_freeze_level=0, trade_mode=4, order_mode=127,
                expiration_mode=15, filling_mode=2,
            ),
            "EURUSD.GK": types.SimpleNamespace(
                digits=5, point=0.00001, trade_tick_size=0.00001, trade_tick_value=1.0,
                trade_contract_size=100000.0, volume_min=0.10, volume_step=0.10, volume_max=50.0,
                trade_stops_level=0, trade_freeze_level=0, trade_mode=4, order_mode=127,
                expiration_mode=15, filling_mode=2,
            ),
        }
        self.ticks = {
            "XAUUSD.GK": types.SimpleNamespace(bid=3772.31, ask=3772.58, time=1, volume=0),
            "EURUSD.GK": types.SimpleNamespace(bid=1.16500, ask=1.16512, time=1, volume=0),
        }
        self.positions = []
        self.orders = []
        self.history_orders = []
        self.history_deals = []
        self.sent = []
        self.next_ticket = 51900000
        self.send_override = None
        self.check_retcode = 0

    # akun / koneksi
    def initialize(self, *a, **kw):
        return True

    def login(self, *a, **kw):
        return True

    def shutdown(self):
        return None

    def last_error(self):
        return (0, "OK")

    def account_info(self):
        return self.account

    def terminal_info(self):
        return self.terminal

    # simbol
    def symbol_select(self, name, flag):
        return name in self.symbols

    def symbol_info(self, name):
        return self.symbols.get(name)

    def symbol_info_tick(self, name):
        return self.ticks.get(name)

    def _contract(self, name):
        return self.symbols[name].trade_contract_size

    def order_calc_profit(self, order_type, name, volume, price_open, price_close):
        is_buy = order_type in (0, 2, 4)
        diff = (price_close - price_open) if is_buy else (price_open - price_close)
        return round(diff * self._contract(name) * volume, 2)

    def order_calc_margin(self, order_type, name, volume, price):
        return round(price * self._contract(name) * volume / self.account.leverage, 2)

    def order_check(self, req):
        return types.SimpleNamespace(retcode=self.check_retcode, comment="Done" if self.check_retcode == 0 else "Invalid",
                                     margin=self.order_calc_margin(req["type"], req["symbol"], req["volume"], req["price"]))

    # buku order
    def positions_get(self, **kw):
        if "ticket" in kw:
            return [p for p in self.positions if p.ticket == kw["ticket"]]
        if "symbol" in kw:
            return [p for p in self.positions if p.symbol == kw["symbol"]]
        return list(self.positions)

    def orders_get(self, **kw):
        if "ticket" in kw:
            return [o for o in self.orders if o.ticket == kw["ticket"]]
        return list(self.orders)

    def history_orders_get(self, *a, **kw):
        return list(self.history_orders)

    def history_deals_get(self, *a, **kw):
        if "position" in kw:
            return [d for d in self.history_deals if getattr(d, "position_id", None) == kw["position"]]
        return list(self.history_deals)

    def order_send(self, req):
        self.sent.append(dict(req))
        if self.send_override is not None:
            return self.send_override(req)
        if req["action"] == 8:  # REMOVE
            self.orders = [o for o in self.orders if o.ticket != req["order"]]
            return types.SimpleNamespace(retcode=10009, order=req["order"], deal=0, price=0.0, volume=0.0, comment="Done")
        self.next_ticket += 1
        ticket = self.next_ticket
        if req["action"] == 5:  # PENDING
            self.orders.append(types.SimpleNamespace(
                ticket=ticket, symbol=req["symbol"], type=req["type"], volume_current=req["volume"],
                volume_initial=req["volume"], price_open=req["price"], sl=req["sl"], tp=req["tp"],
                magic=req["magic"], comment=req["comment"], time_setup=0,
            ))
            return types.SimpleNamespace(retcode=10008, order=ticket, deal=0, price=0.0, volume=req["volume"], comment="Placed")
        self.positions.append(types.SimpleNamespace(
            ticket=ticket, identifier=ticket, symbol=req["symbol"], type=req["type"], volume=req["volume"],
            price_open=req["price"], price_current=req["price"], sl=req["sl"], tp=req["tp"], profit=0.0,
            magic=req["magic"], comment=req["comment"], time=0,
        ))
        return types.SimpleNamespace(retcode=10009, order=ticket, deal=ticket + 7, price=req["price"], volume=req["volume"], comment="Done")


TERM = FakeTerminal()


def _install_fake_mt5():
    fake = types.ModuleType("MetaTrader5")
    consts = dict(
        ORDER_TYPE_BUY=0, ORDER_TYPE_SELL=1, ORDER_TYPE_BUY_LIMIT=2, ORDER_TYPE_SELL_LIMIT=3,
        ORDER_TYPE_BUY_STOP=4, ORDER_TYPE_SELL_STOP=5, TRADE_ACTION_DEAL=1, TRADE_ACTION_PENDING=5,
        TRADE_ACTION_SLTP=6, TRADE_ACTION_REMOVE=8, ORDER_TIME_GTC=0, ORDER_TIME_DAY=1,
        ORDER_FILLING_FOK=0, ORDER_FILLING_IOC=1, ORDER_FILLING_RETURN=2, TRADE_RETCODE_DONE=10009,
    )
    for k, v in consts.items():
        setattr(fake, k, v)
    for name in ("initialize", "login", "shutdown", "last_error", "account_info", "terminal_info",
                 "symbol_select", "symbol_info", "symbol_info_tick", "order_calc_profit", "order_calc_margin",
                 "order_check", "positions_get", "orders_get", "history_orders_get", "history_deals_get",
                 "order_send"):
        setattr(fake, name, (lambda n: (lambda *a, **kw: getattr(TERM, n)(*a, **kw)))(name))
    sys.modules["MetaTrader5"] = fake


_install_fake_mt5()
os.environ.update({
    "MT5_LOGIN": ACC2, "MT5_PASSWORD": "test-only", "MT5_SERVER": "TriveInvest-MT5-Live",
    "MT5_EXPECTED_LOGIN": ACC2, "IS_ROBOFOREX": "false",
})

import mt5_trade_executor as executor  # noqa: E402
import mt5_manual_order as manual  # noqa: E402
import mt5_bridge_server as server  # noqa: E402
from mt5_lock import ORDER_IDEMPOTENCY_GUARD  # noqa: E402

executor.is_rollover_blackout_wib = lambda *a, **kw: (False, "12:00 WIB")

GOLD = {"symbol": "XAUUSD", "symbolCandidates": ["XAUUSD.GK", "XAUUSD"]}


def base_payload(**over):
    p = {**GOLD, "expectedLogin": ACC2, "side": "SELL", "kind": "LIMIT", "entry": 3788, "sl": 3791, "tp": 3732,
         "expiry": "DAY", "clientOrderId": "k3x9p2q7ab", "targetRiskPct": 0.60, "maxRiskPct": 1.00}
    p.update(over)
    return p


def codes(items):
    return [i["code"] for i in items]


class ManualPreviewTests(unittest.TestCase):
    def setUp(self):
        TERM.reset()
        ORDER_IDEMPOTENCY_GUARD.clear()
        executor.is_rollover_blackout_wib = lambda *a, **kw: (False, "12:00 WIB")

    def test_user_example_sell_limit(self):
        r = manual.preview_manual_order(base_payload())
        self.assertTrue(r["success"])
        self.assertTrue(r["ok"], r["blocks"])
        self.assertEqual(r["order"]["kind"], "LIMIT")
        self.assertEqual(r["order"]["side"], "SELL")
        self.assertEqual(r["order"]["type"], 3)
        self.assertEqual(r["risk"]["volume"], 0.1)
        self.assertEqual(r["risk"]["riskUsd"], 30.0)
        self.assertAlmostEqual(r["risk"]["riskPct"], 0.302, places=3)
        self.assertEqual(r["risk"]["rewardUsd"], 560.0)
        self.assertAlmostEqual(r["risk"]["rr"], 18.67, places=2)
        self.assertEqual([o["volume"] for o in r["lotOptions"]], [0.1, 0.2, 0.3])
        self.assertTrue(r["lotOptions"][0]["selected"])
        self.assertIn("SL_TIGHT_VS_SPREAD", codes(r["warnings"]))
        self.assertTrue(r["needsAck"])
        self.assertEqual(r["exposure"]["heatAfterPct"], 0.3)

    def test_kind_and_side_inference(self):
        r = manual.preview_manual_order(base_payload(kind=None, side=None))
        self.assertEqual((r["order"]["side"], r["order"]["kind"]), ("SELL", "LIMIT"))
        r = manual.preview_manual_order(base_payload(kind=None, entry=3760, sl=3765, tp=3740))
        self.assertEqual(r["order"]["kind"], "STOP")
        r = manual.preview_manual_order(base_payload(kind=None, side=None, entry=3760, sl=3750, tp=3800))
        self.assertEqual((r["order"]["side"], r["order"]["kind"]), ("BUY", "LIMIT"))

    def test_kind_mismatch_blocks(self):
        r = manual.preview_manual_order(base_payload(entry=3760, sl=3765, tp=3740))
        self.assertFalse(r["ok"])
        self.assertIn("KIND_PRICE_MISMATCH", codes(r["blocks"]))

    def test_wrong_side_and_required_sl(self):
        r = manual.preview_manual_order(base_payload(side="BUY", kind="LIMIT", entry=3760, sl=3765, tp=3790))
        self.assertIn("SL_WRONG_SIDE", codes(r["blocks"]))
        r = manual.preview_manual_order(base_payload(sl=None))
        self.assertEqual(codes(r["blocks"]), ["SL_REQUIRED"])

    def test_min_lot_above_cap_blocks_and_never_suggests_tighter_sl(self):
        r = manual.preview_manual_order(base_payload(sl=3808, tp=3700))
        self.assertIn("MIN_LOT_EXCEEDS_CAP", codes(r["blocks"]))
        detail = [b["detail"] for b in r["blocks"] if b["code"] == "MIN_LOT_EXCEEDS_CAP"][0]
        self.assertNotIn("SL lebih dekat", detail)
        self.assertEqual(r["lotOptions"], [])

    def test_lot_override_above_target_needs_ack(self):
        r = manual.preview_manual_order(base_payload(lot=0.3))
        self.assertTrue(r["ok"], r["blocks"])
        self.assertIn("RISK_ABOVE_TARGET", codes(r["warnings"]))
        r = manual.preview_manual_order(base_payload(lot=0.4))
        self.assertIn("RISK_ABOVE_CAP", codes(r["blocks"]))

    def test_risk_request_is_clamped_to_ceiling(self):
        r = manual.preview_manual_order(base_payload(riskPct=5, maxRiskPct=9))
        self.assertEqual(r["risk"]["maxPct"], 1.0)
        self.assertIn("RISK_REQUEST_CLAMPED", codes(r["warnings"]))
        self.assertLessEqual(r["risk"]["riskPct"], 1.0)

    def test_existing_ai_position_and_pending_block_symbol(self):
        TERM.positions.append(types.SimpleNamespace(ticket=1, identifier=1, symbol="XAUUSD.GK", type=0, volume=0.1,
                                                    price_open=3760.0, sl=3742.0, tp=3800.0, profit=0.0,
                                                    magic=executor.FOUNDER_MAGIC, comment="TF-X"))
        r = manual.preview_manual_order(base_payload())
        self.assertIn("SYMBOL_ALREADY_EXPOSED", codes(r["blocks"]))
        TERM.reset()
        TERM.orders.append(types.SimpleNamespace(ticket=2, symbol="XAUUSD.GK", type=3, volume_current=0.1,
                                                 volume_initial=0.1, price_open=3795.0, sl=3800.0, tp=3750.0,
                                                 magic=manual.MANUAL_MAGIC, comment="MAN-old"))
        r = manual.preview_manual_order(base_payload())
        self.assertIn("SYMBOL_ALREADY_EXPOSED", codes(r["blocks"]))

    def test_pending_orders_count_toward_heat(self):
        # Dua pending EURUSD manual berisiko besar: heat > 3.20% walau belum terisi.
        TERM.orders.append(types.SimpleNamespace(ticket=3, symbol="EURUSD.GK", type=2, volume_current=1.5,
                                                 volume_initial=1.5, price_open=1.16000, sl=1.15800, tp=1.17000,
                                                 magic=manual.MANUAL_MAGIC, comment="MAN-a"))
        r = manual.preview_manual_order(base_payload())
        self.assertGreater(r["exposure"]["heatBeforePct"], 3.0)
        self.assertIn("PORTFOLIO_HEAT_CAP", codes(r["blocks"]))

    def test_daily_loss_cap(self):
        TERM.history_deals.append(types.SimpleNamespace(entry=1, profit=-400.0, commission=0.0, swap=0.0,
                                                        time=datetime.now().timestamp() - 60, position_id=9))
        r = manual.preview_manual_order(base_payload())
        self.assertIn("DAILY_LOSS_CAP_HIT", codes(r["blocks"]))

    def test_account_mismatch_never_previews(self):
        TERM.account.login = int(ACC1)
        r = manual.preview_manual_order(base_payload())
        self.assertFalse(r["success"])
        self.assertEqual(r["reason"], "ACCOUNT_MISMATCH")

    def test_payload_cannot_redirect_account(self):
        r = manual.preview_manual_order(base_payload(expectedLogin=ACC1))
        self.assertEqual(r["reason"], "ACCOUNT_NOT_ASSERTED")

    def test_fat_finger_and_spread_guards(self):
        r = manual.preview_manual_order(base_payload(entry=3900, sl=3905, tp=3850))
        self.assertIn("FAT_FINGER_ENTRY", codes(r["blocks"]))
        r = manual.preview_manual_order(base_payload(sl=3789))
        self.assertIn("SL_TOO_TIGHT_VS_SPREAD", codes(r["blocks"]))

    def test_stops_level(self):
        TERM.symbols["XAUUSD.GK"].trade_stops_level = 50
        r = manual.preview_manual_order(base_payload(entry=3772.6, sl=3780, tp=3740))
        self.assertIn("PENDING_TOO_CLOSE", codes(r["blocks"]))

    def test_market_order_and_rollover(self):
        # SL 3791 untuk SELL market di 3772.31 = 18.69 poin = $186.90 (1.88%) -> harus diblokir.
        r = manual.preview_manual_order(base_payload(kind="MARKET", entry=None))
        self.assertIn("MIN_LOT_EXCEEDS_CAP", codes(r["blocks"]))
        r = manual.preview_manual_order(base_payload(kind="MARKET", entry=None, sl=3775.5, tp=3740))
        self.assertTrue(r["ok"], r["blocks"])
        self.assertEqual(r["risk"]["riskUsd"], 31.9)
        self.assertEqual(r["order"]["entryRef"], 3772.31)
        self.assertIsNone(r["order"]["expiry"])
        executor.is_rollover_blackout_wib = lambda *a, **kw: (True, "04:55 WIB")
        r = manual.preview_manual_order(base_payload(kind="MARKET", entry=None, sl=3775.5, tp=3740))
        self.assertIn("ROLLOVER_WINDOW", codes(r["blocks"]))

    def test_expiry_day_fallback(self):
        TERM.symbols["XAUUSD.GK"].expiration_mode = 1  # hanya GTC
        r = manual.preview_manual_order(base_payload())
        self.assertEqual(r["order"]["expiry"], "GTC")
        self.assertIn("EXPIRY_DAY_UNSUPPORTED", codes(r["warnings"]))

    def test_order_check_rejection_blocks(self):
        TERM.check_retcode = 10019
        r = manual.preview_manual_order(base_payload())
        self.assertIn("ORDER_CHECK_FAILED", codes(r["blocks"]))


class ManualCommitTests(unittest.TestCase):
    def setUp(self):
        TERM.reset()
        ORDER_IDEMPOTENCY_GUARD.clear()
        executor.is_rollover_blackout_wib = lambda *a, **kw: (False, "12:00 WIB")

    def _commit_payload(self, preview, **over):
        o = preview["order"]
        p = {**GOLD, "expectedLogin": ACC2, "clientOrderId": "k3x9p2q7ab", "symbol": o["symbol"],
             "symbolCandidates": [o["symbol"]], "side": o["side"], "kind": o["kind"], "entry": o["entry"],
             "sl": o["sl"], "tp": o["tp"], "volume": o["volume"], "expiry": o["expiry"],
             "previewHash": o["previewHash"], "ackWarnings": True, "targetRiskPct": 0.6, "maxRiskPct": 1.0}
        p.update(over)
        return p

    def test_commit_pending_exact_request(self):
        pv = manual.preview_manual_order(base_payload())
        r = manual.commit_manual_order(self._commit_payload(pv))
        self.assertTrue(r["success"], r)
        self.assertEqual(r["state"], "PENDING")
        self.assertEqual(r["retcodeName"], "PLACED")
        self.assertEqual(len(TERM.sent), 1)
        req = TERM.sent[0]
        self.assertEqual((req["action"], req["type"], req["price"], req["sl"], req["tp"], req["volume"]),
                         (5, 3, 3788.0, 3791.0, 3732.0, 0.1))
        self.assertEqual(req["magic"], 20261209)
        self.assertEqual(req["comment"], "MAN-k3x9p2q7ab")
        self.assertEqual(req["type_time"], 1)

    def test_double_tap_and_restart_never_send_twice(self):
        pv = manual.preview_manual_order(base_payload())
        first = manual.commit_manual_order(self._commit_payload(pv))
        second = manual.commit_manual_order(self._commit_payload(pv))
        self.assertTrue(second.get("duplicateBlocked"))
        self.assertEqual(len(TERM.sent), 1)
        # Proses bridge restart: cache idempotensi hilang, tapi order ada di MT5.
        ORDER_IDEMPOTENCY_GUARD.clear()
        third = manual.commit_manual_order(self._commit_payload(pv))
        self.assertTrue(third.get("duplicateBlocked"))
        self.assertEqual(third["reason"], "ALREADY_EXISTS")
        self.assertEqual(third["ticket"], first["ticket"])
        self.assertEqual(len(TERM.sent), 1)

    def test_ack_required(self):
        pv = manual.preview_manual_order(base_payload())
        r = manual.commit_manual_order(self._commit_payload(pv, ackWarnings=False))
        self.assertEqual(r["reason"], "ACK_REQUIRED")
        self.assertEqual(TERM.sent, [])

    def test_tampered_volume_rejected(self):
        pv = manual.preview_manual_order(base_payload())
        r = manual.commit_manual_order(self._commit_payload(pv, volume=0.2))
        self.assertEqual(r["reason"], "PREVIEW_MISMATCH")
        self.assertEqual(TERM.sent, [])

    def test_price_crossed_entry_blocks_at_commit(self):
        pv = manual.preview_manual_order(base_payload())
        TERM.ticks["XAUUSD.GK"] = types.SimpleNamespace(bid=3790.00, ask=3790.27, time=2)
        r = manual.commit_manual_order(self._commit_payload(pv))
        self.assertEqual(r["stage"], "PRE_SEND")
        self.assertIn("KIND_PRICE_MISMATCH", codes(r["blocks"]))
        self.assertEqual(TERM.sent, [])

    def test_market_commit_uses_live_price_and_deviation(self):
        pv = manual.preview_manual_order(base_payload(kind="MARKET", entry=None, sl=3775.5, tp=3740))
        r = manual.commit_manual_order(self._commit_payload(pv))
        self.assertTrue(r["success"], r)
        req = TERM.sent[0]
        self.assertEqual((req["action"], req["type"], req["price"], req["deviation"]), (1, 1, 3772.31, 20))
        self.assertEqual(r["state"], "OPEN")

    def test_broker_reject_and_lost_reply(self):
        pv = manual.preview_manual_order(base_payload())
        TERM.send_override = lambda req: types.SimpleNamespace(retcode=10016, order=0, deal=0, price=0.0, volume=0.0, comment="Invalid stops")
        r = manual.commit_manual_order(self._commit_payload(pv))
        self.assertFalse(r["success"])
        self.assertEqual((r["stage"], r["retcodeName"]), ("SENT", "INVALID_STOPS"))
        TERM.send_override = lambda req: None
        r = manual.commit_manual_order(self._commit_payload(pv, clientOrderId="zz9y8x7w6v"))
        self.assertEqual(r["stage"], "SENT_UNKNOWN")

    def test_bad_client_id(self):
        r = manual.commit_manual_order({"clientOrderId": "x"})
        self.assertEqual(r["reason"], "BAD_CLIENT_ORDER_ID")


class ManualCancelStatusTests(unittest.TestCase):
    def setUp(self):
        TERM.reset()
        ORDER_IDEMPOTENCY_GUARD.clear()

    def test_cancel_only_manual(self):
        TERM.orders.append(types.SimpleNamespace(ticket=11, symbol="XAUUSD.GK", type=3, volume_current=0.1, volume_initial=0.1,
                                                 price_open=3790.0, sl=3795.0, tp=3750.0, magic=executor.FOUNDER_MAGIC, comment="TF"))
        TERM.orders.append(types.SimpleNamespace(ticket=12, symbol="EURUSD.GK", type=2, volume_current=0.1, volume_initial=0.1,
                                                 price_open=1.16, sl=1.158, tp=1.17, magic=manual.MANUAL_MAGIC, comment="MAN-abc123"))
        r = manual.cancel_manual_order({"ticket": 11, "expectedLogin": ACC2})
        self.assertEqual(r["reason"], "NOT_MANUAL_ORDER")
        self.assertEqual(TERM.sent, [])
        r = manual.cancel_manual_order({"ticket": 12, "expectedLogin": ACC2})
        self.assertTrue(r["success"])
        self.assertEqual(TERM.sent[0], {"action": 8, "order": 12})

    def test_status_lifecycle(self):
        TERM.orders.append(types.SimpleNamespace(ticket=21, symbol="XAUUSD.GK", type=3, volume_current=0.1, volume_initial=0.1,
                                                 price_open=3788.0, sl=3791.0, tp=3732.0, magic=manual.MANUAL_MAGIC, comment="MAN-st4tus01"))
        self.assertEqual(manual.status_manual_order({"clientOrderId": "st4tus01"})["state"], "PENDING")
        TERM.orders = []
        TERM.positions.append(types.SimpleNamespace(ticket=21, identifier=21, symbol="XAUUSD.GK", type=1, volume=0.1, price_open=3788.0,
                                                    sl=3791.0, tp=3732.0, profit=-3.0, magic=manual.MANUAL_MAGIC, comment="MAN-st4tus01"))
        self.assertEqual(manual.status_manual_order({"clientOrderId": "st4tus01"})["state"], "OPEN")
        TERM.positions = []
        TERM.history_orders.append(types.SimpleNamespace(ticket=22, symbol="XAUUSD.GK", type=3, volume_initial=0.1, price_open=3788.0,
                                                         magic=manual.MANUAL_MAGIC, comment="MAN-gone0001", state=2, time_done=5))
        self.assertEqual(manual.status_manual_order({"clientOrderId": "gone0001"})["state"], "CANCELLED")
        self.assertEqual(manual.status_manual_order({"clientOrderId": "nothing01"})["state"], "NOT_FOUND")


class ServerProfileAndSignatureTests(unittest.TestCase):
    def test_profile_mapping(self):
        env = {"MT5_LOGIN": ACC1, "MT5_TERMINAL_PATH": r"C:\Program Files\Trive\terminal64.exe", "PORT": "8000",
               "MT5_ACC2_LOGIN": ACC2, "MT5_ACC2_PASSWORD": "pw&\"%x!", "MT5_ACC2_SERVER": "TriveInvest-MT5-Live",
               "MT5_ACC2_TERMINAL_PATH": r"C:\TheFounderMT5_Acc2\terminal64.exe", "MT5_ACC2_BRIDGE_TOKEN": "t" * 64,
               "MT5_ACC2_MANUAL_HMAC_SECRET": "s" * 64}
        ok, note = server.apply_account_profile("MT5_ACC2", env)
        self.assertTrue(ok, note)
        self.assertEqual((env["MT5_LOGIN"], env["MT5_EXPECTED_LOGIN"], env["PORT"]), (ACC2, ACC2, "8001"))
        self.assertEqual(env["MT5_PASSWORD"], "pw&\"%x!")
        self.assertEqual(server.startup_problems(env), ([], []))

    def test_profile_refuses_primary_terminal_or_login(self):
        env = {"MT5_LOGIN": ACC1, "MT5_TERMINAL_PATH": r"C:\Program Files\Trive\terminal64.exe",
               "MT5_ACC2_LOGIN": ACC2, "MT5_ACC2_PASSWORD": "p", "MT5_ACC2_SERVER": "s",
               "MT5_ACC2_TERMINAL_PATH": r"c:\program files\trive\TERMINAL64.EXE", "MT5_ACC2_BRIDGE_TOKEN": "t"}
        ok, _ = server.apply_account_profile("MT5_ACC2", env)
        self.assertFalse(ok)
        env.update({"MT5_ACC2_TERMINAL_PATH": r"C:\Other\terminal64.exe", "MT5_ACC2_LOGIN": ACC1})
        ok, _ = server.apply_account_profile("MT5_ACC2", env)
        self.assertFalse(ok)
        env.update({"MT5_ACC2_LOGIN": ACC2, "MT5_ACC2_PORT": "8000"})
        ok, _ = server.apply_account_profile("MT5_ACC2", env)
        self.assertFalse(ok)

    def test_signature_window_and_replay(self):
        secret = "a" * 64
        body = b'{"clientOrderId":"k3x9p2q7ab"}'
        now = 1_800_000_000_000
        sig = server.compute_manual_signature(secret, str(now), "nonce-0001", "POST", "/api/mt5/manual/commit", body)
        headers = {"X-Manual-Timestamp": str(now), "X-Manual-Nonce": "nonce-0001", "X-Manual-Signature": sig}
        store = server.NonceStore()
        self.assertEqual(server.verify_manual_request(secret, headers, "POST", "/api/mt5/manual/commit", body, now, store), (True, "OK"))
        self.assertEqual(server.verify_manual_request(secret, headers, "POST", "/api/mt5/manual/commit", body, now, store)[1], "REPLAYED_NONCE")
        h2 = dict(headers, **{"X-Manual-Nonce": "nonce-0002"})
        self.assertEqual(server.verify_manual_request(secret, h2, "POST", "/api/mt5/manual/commit", body, now, store)[1], "BAD_SIGNATURE")
        self.assertEqual(server.verify_manual_request(secret, headers, "POST", "/api/mt5/manual/commit", body, now + 31_000, store)[1],
                         "TIMESTAMP_OUT_OF_WINDOW")
        self.assertEqual(server.verify_manual_request(secret, headers, "POST", "/api/mt5/manual/commit", body + b" ", now, server.NonceStore())[1],
                         "BAD_SIGNATURE")
        self.assertEqual(server.verify_manual_request("", headers, "POST", "/x", body, now, store)[1], "MANUAL_HMAC_SECRET_MISSING")


try:
    import fastapi  # noqa: F401
    from fastapi.testclient import TestClient
    HAVE_FASTAPI = True
except Exception:  # pragma: no cover
    HAVE_FASTAPI = False


@unittest.skipUnless(HAVE_FASTAPI, "fastapi tidak terpasang - lewati uji rute")
class ServerRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Modul chart memuat PIL/matplotlib; rute chart tidak diuji di sini.
        sys.modules.setdefault("generate_candlestick_chart", types.ModuleType("generate_candlestick_chart"))
        os.environ["MT5_BRIDGE_TOKEN"] = "b" * 64
        os.environ["MT5_MANUAL_HMAC_SECRET"] = "c" * 64
        sys.modules.pop("mt5_fastapi_bridge", None)
        cls.client = TestClient(server.build_app())

    def setUp(self):
        TERM.reset()
        ORDER_IDEMPOTENCY_GUARD.clear()
        executor.is_rollover_blackout_wib = lambda *a, **kw: (False, "12:00 WIB")

    def _signed(self, path, payload, nonce):
        import json
        import time
        body = json.dumps(payload).encode()
        ts = str(int(time.time() * 1000))
        sig = server.compute_manual_signature("c" * 64, ts, nonce, "POST", path, body)
        return body, {"X-Bridge-Token": "b" * 64, "X-Manual-Timestamp": ts, "X-Manual-Nonce": nonce,
                      "X-Manual-Signature": sig, "Content-Type": "application/json"}

    def test_root_and_identity(self):
        self.assertEqual(self.client.get("/").status_code, 200)
        self.assertEqual(self.client.get("/api/mt5/manual/identity").status_code, 401)
        r = self.client.get("/api/mt5/manual/identity", headers={"X-Bridge-Token": "b" * 64})
        self.assertEqual(r.json()["expectedLogin"], ACC2)

    def test_token_and_signature_required(self):
        body, headers = self._signed("/api/mt5/manual/preview", base_payload(), "route-n001")
        no_token = {k: v for k, v in headers.items() if k != "X-Bridge-Token"}
        self.assertEqual(self.client.post("/api/mt5/manual/preview", content=body, headers=no_token).status_code, 401)
        bad_sig = dict(headers, **{"X-Manual-Signature": "0" * 64})
        self.assertEqual(self.client.post("/api/mt5/manual/preview", content=body, headers=bad_sig).status_code, 401)
        r = self.client.post("/api/mt5/manual/preview", content=body, headers=headers)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["risk"]["volume"], 0.1)
        self.assertEqual(self.client.post("/api/mt5/manual/preview", content=body, headers=headers).status_code, 401)


if __name__ == "__main__":
    unittest.main(verbosity=2)
