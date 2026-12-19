"""
================================================================================
THE FOUNDER QUANTITATIVE SYSTEMS — MT5 FIRESTORE TELEMETRY BRIDGE
================================================================================
Platform: Windows Server 2025 / 2022 (Compute Engine VM)
Fungsi:
  1. Terhubung ke MetaTrader 5 terminal secara real-time via Python API.
  2. Membaca metrik akun (Equity, Balance, Margin, Floating PnL, Open Trades).
  3. Melakukan push update ke Firestore (collection: `founder_mt5_accounts`) setiap 2-3 detik.
  4. Mendengarkan antrian perintah darurat dari Cloud Run / Telegram (collection: `founder_mt5_commands`)
     seperti CLOSE_ALL, PARTIAL_CLOSE, atau CANCEL_PENDING.
================================================================================
"""

import os
import sys
import time
import json
import logging
from datetime import datetime, timezone

# Setup Logging
logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] [%(levelname)s] %(message)s",
    handlers=[
        logging.StreamHandler(sys.stdout),
        logging.FileHandler("mt5_bridge.log", encoding="utf-8")
    ]
)
logger = logging.getLogger("MT5Bridge")

try:
    import MetaTrader5 as mt5
except ImportError:
    logger.error("Modul MetaTrader5 belum terinstal! Jalankan: pip install MetaTrader5")
    sys.exit(1)

try:
    import firebase_admin
    from firebase_admin import credentials, firestore
except ImportError:
    logger.error("Modul firebase-admin belum terinstal! Jalankan: pip install firebase-admin")
    sys.exit(1)


# ==============================================================================
# KONFIGURASI
# ==============================================================================
SERVICE_ACCOUNT_PATH = os.getenv("FIREBASE_CREDENTIALS", "serviceAccountKey.json")
GCP_PROJECT_ID = os.getenv("GOOGLE_CLOUD_PROJECT", "terunaconnectbot-503815")
# Akun aktif ditentukan saklar IS_ROBOFOREX (lihat mt5_account.py)
from mt5_account import get_active_account, describe_missing_config

_ACTIVE_ACCOUNT = get_active_account()
if not _ACTIVE_ACCOUNT["is_configured"]:
    raise SystemExit("[mt5_firestore_bridge] " + describe_missing_config())

try:
    ACCOUNT_LOGIN = int(_ACTIVE_ACCOUNT["login"])
except ValueError:
    raise SystemExit(
        "[mt5_firestore_bridge] Login MT5 harus berupa angka, dapat '{}'.".format(
            _ACTIVE_ACCOUNT["login"]
        )
    )
SYNC_INTERVAL_SEC = float(os.getenv("SYNC_INTERVAL_SEC", "2.5"))


def init_firebase():
    """Inisialisasi Firebase Admin SDK"""
    if not firebase_admin._apps:
        if os.path.exists(SERVICE_ACCOUNT_PATH):
            cred = credentials.Certificate(SERVICE_ACCOUNT_PATH)
            firebase_admin.initialize_app(cred, {"projectId": GCP_PROJECT_ID})
            logger.info(f"🔥 Firebase Admin terhubung via serviceAccountKey ({GCP_PROJECT_ID})")
        else:
            # Gunakan Application Default Credentials (ADC) dari Compute Engine VM
            firebase_admin.initialize_app(options={"projectId": GCP_PROJECT_ID})
            logger.info(f"🔥 Firebase Admin terhubung via Compute Engine VM Metadata ({GCP_PROJECT_ID})")
    return firestore.client()


def init_mt5():
    """Inisialisasi koneksi ke MetaTrader 5 Terminal"""
    if not mt5.initialize():
        logger.error(f"❌ Gagal inisialisasi MT5: {mt5.last_error()}")
        return False

    account_info = mt5.account_info()
    if account_info is None:
        logger.warning(f"⚠️ MT5 aktif namun belum login ke akun #{ACCOUNT_LOGIN}.")
        return False

    logger.info(f"✅ Terhubung ke MT5: Akun #{account_info.login} ({account_info.name}) pada Server {account_info.server}")
    logger.info(f"   Equity: ${account_info.equity:,.2f} | Balance: ${account_info.balance:,.2f} | Leverage: 1:{account_info.leverage}")
    return True


def format_position(pos):
    """Format posisi open order ke format JSON standar"""
    pos_type = "BUY" if pos.type == 0 else ("SELL" if pos.type == 1 else str(pos.type))
    return {
        "ticket": pos.ticket,
        "symbol": pos.symbol,
        "type": pos_type,
        "volume": round(pos.volume, 2),
        "openPrice": pos.price_open,
        "currentPrice": pos.price_current,
        "sl": pos.sl,
        "tp": pos.tp,
        "profit": round(pos.profit, 2),
        "swap": round(pos.swap, 2),
        "comment": pos.comment or "",
        "openTime": datetime.fromtimestamp(pos.time, tz=timezone.utc).isoformat()
    }


def close_all_positions():
    """Fungsi eksekusi darurat: Tutup semua posisi yang sedang open"""
    positions = mt5.positions_get()
    if not positions:
        return {"status": "success", "closedCount": 0, "message": "Tidak ada posisi yang aktif."}

    closed_count = 0
    errors = []

    for pos in positions:
        tick = mt5.symbol_info_tick(pos.symbol)
        if tick is None:
            errors.append(f"Gagal dapat harga {pos.symbol}")
            continue

        close_price = tick.bid if pos.type == 0 else tick.ask
        order_type = mt5.ORDER_TYPE_SELL if pos.type == 0 else mt5.ORDER_TYPE_BUY

        request = {
            "action": mt5.TRADE_ACTION_DEAL,
            "symbol": pos.symbol,
            "volume": pos.volume,
            "type": order_type,
            "position": pos.ticket,
            "price": close_price,
            "deviation": 20,
            "magic": pos.magic,
            "comment": "Timmy Sentinel Emergency Kill",
            "type_time": mt5.ORDER_TIME_GTC,
            "type_filling": mt5.ORDER_FILLING_IOC,
        }

        result = mt5.order_send(request)
        if result and result.retcode == mt5.TRADE_RETCODE_DONE:
            closed_count += 1
            logger.info(f"🚨 Berhasil menutup tiket #{pos.ticket} ({pos.symbol})")
        else:
            retcode = result.retcode if result else "None"
            errors.append(f"Gagal tiket #{pos.ticket}: code {retcode}")

    return {
        "status": "success" if closed_count > 0 else "failed",
        "closedCount": closed_count,
        "errors": errors
    }


def check_and_execute_commands(db):
    """Mengecek antrian perintah darurat dari Cloud Run / Telegram"""
    try:
        commands_ref = db.collection("founder_mt5_commands")
        pending_commands = commands_ref.where("status", "==", "PENDING").limit(5).stream()

        for doc in pending_commands:
            cmd_data = doc.to_dict()
            cmd_id = doc.id
            action = cmd_data.get("action")
            logger.info(f"⚡ Menerima Perintah Cloud: {action} (ID: {cmd_id})")

            doc_ref = commands_ref.document(cmd_id)
            doc_ref.update({"status": "EXECUTING", "startedAt": datetime.now(timezone.utc).isoformat()})

            if action == "CLOSE_ALL":
                res = close_all_positions()
                doc_ref.update({
                    "status": "COMPLETED",
                    "result": res,
                    "completedAt": datetime.now(timezone.utc).isoformat()
                })
                logger.info(f"✅ Perintah {cmd_id} selesai: {res}")
            else:
                doc_ref.update({
                    "status": "UNSUPPORTED",
                    "completedAt": datetime.now(timezone.utc).isoformat()
                })
    except Exception as e:
        logger.error(f"Error memproses antrian perintah: {e}")


def main_loop():
    logger.info("==========================================================")
    logger.info("   THE FOUNDER MT5 -> FIRESTORE LIVE BRIDGE RUNNING     ")
    logger.info("==========================================================")

    db = init_firebase()

    # Pastikan MT5 tersambung
    while not init_mt5():
        logger.info("Mencoba menghubungkan ulang ke MT5 dalam 5 detik...")
        time.sleep(5)

    doc_ref = db.collection("founder_mt5_accounts").document(str(ACCOUNT_LOGIN))

    consecutive_errors = 0

    while True:
        try:
            # 1. Ambil data akun
            acc = mt5.account_info()
            if acc is None:
                logger.warning("Koneksi MT5 terputus, mencoba inisialisasi ulang...")
                init_mt5()
                time.sleep(2)
                continue

            # 2. Ambil data open positions
            positions = mt5.positions_get()
            pos_list = [format_position(p) for p in (positions or [])]

            total_floating_pnl = sum(p["profit"] for p in pos_list)

            # 3. Payload Firestore
            payload = {
                "account": acc.login,
                "name": acc.name,
                "server": acc.server,
                "currency": acc.currency,
                "leverage": acc.leverage,
                "balance": round(acc.balance, 2),
                "equity": round(acc.equity, 2),
                "margin": round(acc.margin, 2),
                "freeMargin": round(acc.margin_free, 2),
                "marginLevel": round(acc.margin_level, 2) if acc.margin > 0 else 0.0,
                "floatingPnl": round(total_floating_pnl, 2),
                "openTradesCount": len(pos_list),
                "positions": pos_list,
                "status": "ONLINE_LIVE",
                "vmInstance": "dragonremix-instance",
                "updatedAt": datetime.now(timezone.utc).isoformat(),
            }

            # 4. Kirim ke Firestore
            doc_ref.set(payload, merge=True)
            consecutive_errors = 0

            # 5. Cek antrian perintah darurat (Emergency Kill Switch)
            check_and_execute_commands(db)

            time.sleep(SYNC_INTERVAL_SEC)

        except Exception as e:
            consecutive_errors += 1
            logger.error(f"Error pada sync loop: {e}")
            if consecutive_errors > 5:
                logger.warning("Terjadi 5 error berturut-turut, jeda 10 detik...")
                time.sleep(10)
            else:
                time.sleep(3)


if __name__ == "__main__":
    try:
        main_loop()
    except KeyboardInterrupt:
        logger.info("Bridge dihentikan oleh pengguna.")
        mt5.shutdown()
