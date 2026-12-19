"""
============================================================================
mt5_bridge_server.py - Entrypoint Bridge Akun Kedua (+ rute order manual)
============================================================================
Menjalankan app bridge yang SAMA dengan akun utama (mt5_fastapi_bridge.py,
berkas terkunci - hanya diimpor, tidak diubah), lalu menambahkan rute
/api/mt5/manual/* untuk order manual dari Telegram.

Satu proses = satu akun = satu terminal. Identitas akun dipilih lewat
profil env, bukan lewat kode:

    BRIDGE_ACCOUNT_PREFIX=MT5_ACC2   ->  MT5_ACC2_LOGIN      -> MT5_LOGIN
                                         MT5_ACC2_PASSWORD   -> MT5_PASSWORD
                                         MT5_ACC2_SERVER     -> MT5_SERVER
                                         MT5_ACC2_TERMINAL_PATH -> MT5_TERMINAL_PATH
                                         MT5_ACC2_BRIDGE_TOKEN  -> MT5_BRIDGE_TOKEN
                                         MT5_ACC2_MANUAL_HMAC_SECRET -> MT5_MANUAL_HMAC_SECRET
                                         MT5_ACC2_PORT       -> PORT

Pemetaan dikerjakan di Python (bukan di .bat) karena password MT5 boleh
berisi karakter yang dirusak oleh ekspansi %VAR% milik cmd.

Rute manual dijaga DUA lapis: X-Bridge-Token (sama dengan rute lain) DAN
tanda tangan HMAC-SHA256 atas timestamp, nonce, metode, path, dan isi body,
dengan jendela 30 detik dan nonce sekali pakai. Token yang bocor saja tidak
cukup untuk mengirim order, dan request yang direkam tidak bisa diputar ulang.
============================================================================
"""

import hashlib
import hmac
import json
import os
import sys
import threading
import time
from typing import Dict, Mapping, Optional, Tuple

PROFILE_KEYS = {
    "LOGIN": "MT5_LOGIN",
    "PASSWORD": "MT5_PASSWORD",
    "SERVER": "MT5_SERVER",
    "TERMINAL_PATH": "MT5_TERMINAL_PATH",
    "BRIDGE_TOKEN": "MT5_BRIDGE_TOKEN",
    "MANUAL_HMAC_SECRET": "MT5_MANUAL_HMAC_SECRET",
    "PORT": "PORT",
}
PROFILE_REQUIRED = ("LOGIN", "PASSWORD", "SERVER", "TERMINAL_PATH", "BRIDGE_TOKEN")

SIGNATURE_WINDOW_MS = 30_000
NONCE_TTL_MS = 120_000


def apply_account_profile(prefix: str, environ=os.environ) -> Tuple[bool, str]:
    """
    Menyalin {prefix}_* ke nama standar untuk proses ini SAJA. Dipanggil
    sebelum modul bridge diimpor, karena mt5_fastapi_bridge membaca
    MT5_BRIDGE_TOKEN saat impor.
    """
    prefix = (prefix or "").strip().rstrip("_")
    if not prefix:
        return True, "tanpa profil"
    missing = [f"{prefix}_{k}" for k in PROFILE_REQUIRED if not str(environ.get(f"{prefix}_{k}", "")).strip()]
    if missing:
        return False, "Env profil akun belum lengkap: " + ", ".join(missing)

    # Env scope Machine milik akun utama ikut terwarisi ke proses ini. Kalau
    # profil menunjuk terminal atau login yang sama, dua bridge akan saling
    # me-login-kan satu terminal bergantian - tolak sejak awal.
    def _norm(p: str) -> str:
        return os.path.normcase(os.path.normpath(p)) if p else ""

    primary_path = str(environ.get("MT5_TERMINAL_PATH", "")).strip()
    primary_login = str(environ.get("MT5_LOGIN", "")).strip()
    profile_path = str(environ.get(f"{prefix}_TERMINAL_PATH", "")).strip()
    profile_login = str(environ.get(f"{prefix}_LOGIN", "")).strip()
    if primary_path and _norm(primary_path) == _norm(profile_path):
        return False, f"{prefix}_TERMINAL_PATH sama dengan terminal akun utama ({primary_path}). Akun kedua butuh instalasi terminal sendiri."
    if primary_login and primary_login == profile_login:
        return False, f"{prefix}_LOGIN sama dengan akun utama #{primary_login}."

    for suffix, target in PROFILE_KEYS.items():
        value = str(environ.get(f"{prefix}_{suffix}", "")).strip()
        if value:
            environ[target] = value
    environ["IS_ROBOFOREX"] = "false"
    environ["MT5_EXPECTED_LOGIN"] = profile_login
    # PORT selalu dari profil: PORT warisan (mis. 8000 milik akun utama)
    # tidak boleh terpakai diam-diam.
    environ["PORT"] = str(environ.get(f"{prefix}_PORT", "")).strip() or "8001"
    if environ["PORT"] == "8000":
        return False, f"Port 8000 milik bridge akun utama. Set {prefix}_PORT ke port lain (default 8001)."
    return True, f"profil {prefix} -> #{profile_login} di port {environ['PORT']}"


def compute_manual_signature(secret: str, timestamp: str, nonce: str, method: str, path: str, body: bytes) -> str:
    """Harus identik dengan computeManualSignature di mt5SecondaryBridgeClient.js."""
    body_hash = hashlib.sha256(body or b"").hexdigest()
    message = "\n".join([str(timestamp), str(nonce), str(method).upper(), str(path), body_hash])
    return hmac.new(secret.encode("utf-8"), message.encode("utf-8"), hashlib.sha256).hexdigest()


class NonceStore:
    """Nonce sekali pakai dalam jendela TTL (thread-safe)."""

    def __init__(self, ttl_ms: int = NONCE_TTL_MS, max_entries: int = 5000):
        self._ttl = ttl_ms
        self._max = max_entries
        self._lock = threading.Lock()
        self._seen: Dict[str, int] = {}

    def add(self, nonce: str, now_ms: int) -> bool:
        with self._lock:
            expired = [n for n, exp in self._seen.items() if exp <= now_ms]
            for n in expired:
                self._seen.pop(n, None)
            if nonce in self._seen:
                return False
            if len(self._seen) >= self._max:
                oldest = min(self._seen, key=self._seen.get)
                self._seen.pop(oldest, None)
            self._seen[nonce] = now_ms + self._ttl
            return True


def verify_manual_request(secret: str, headers: Mapping[str, str], method: str, path: str,
                          body: bytes, now_ms: int, nonce_store: NonceStore) -> Tuple[bool, str]:
    if not secret:
        return False, "MANUAL_HMAC_SECRET_MISSING"
    lower = {str(k).lower(): str(v) for k, v in headers.items()}
    ts = lower.get("x-manual-timestamp", "").strip()
    nonce = lower.get("x-manual-nonce", "").strip()
    signature = lower.get("x-manual-signature", "").strip().lower()
    if not ts.isdigit():
        return False, "BAD_TIMESTAMP"
    if abs(now_ms - int(ts)) > SIGNATURE_WINDOW_MS:
        return False, "TIMESTAMP_OUT_OF_WINDOW"
    if not (8 <= len(nonce) <= 64) or not all(c.isalnum() or c in "-_" for c in nonce):
        return False, "BAD_NONCE"
    expected = compute_manual_signature(secret, ts, nonce, method, path, body)
    if not hmac.compare_digest(expected, signature):
        return False, "BAD_SIGNATURE"
    # Nonce dicatat SETELAH tanda tangan sah, supaya pihak luar tidak bisa
    # menghabiskan nonce milik pemanggil sah.
    if not nonce_store.add(nonce, now_ms):
        return False, "REPLAYED_NONCE"
    return True, "OK"


def startup_problems(environ=os.environ) -> Tuple[list, list]:
    """(fatal, peringatan) sebelum bridge mulai mendengarkan."""
    fatal, warn = [], []
    if not str(environ.get("MT5_BRIDGE_TOKEN", "")).strip():
        fatal.append("MT5_BRIDGE_TOKEN kosong.")
    expected = str(environ.get("MT5_EXPECTED_LOGIN", "")).strip()
    login = str(environ.get("MT5_LOGIN", "")).strip()
    if not expected:
        fatal.append("MT5_EXPECTED_LOGIN kosong - bridge ini tidak tahu akun mana yang boleh ia layani.")
    elif expected != login:
        fatal.append(f"MT5_LOGIN #{login} != MT5_EXPECTED_LOGIN #{expected}.")
    if not str(environ.get("MT5_MANUAL_HMAC_SECRET", "")).strip():
        warn.append("MT5_MANUAL_HMAC_SECRET kosong - rute order manual menolak semua permintaan (503).")
    return fatal, warn


def build_app():
    """Merakit app: bridge terkunci + rute manual. Dipisah supaya bisa diuji."""
    from fastapi import APIRouter, Depends, HTTPException, Request
    from fastapi.responses import JSONResponse
    from starlette.concurrency import run_in_threadpool

    import mt5_fastapi_bridge as base_bridge  # berkas terkunci: diimpor, tidak diubah
    import mt5_manual_order as manual

    nonces = NonceStore()
    app = base_bridge.app
    router = APIRouter(prefix="/api/mt5/manual", dependencies=[Depends(base_bridge.require_token)])

    async def _signed_payload(request: Request) -> dict:
        body = await request.body()
        secret = str(os.getenv("MT5_MANUAL_HMAC_SECRET", "")).strip()
        if not secret:
            raise HTTPException(status_code=503, detail={"reason": "MANUAL_HMAC_SECRET_MISSING"})
        ok, reason = verify_manual_request(secret, request.headers, request.method, request.url.path,
                                           body, int(time.time() * 1000), nonces)
        if not ok:
            raise HTTPException(status_code=401, detail={"reason": reason})
        try:
            payload = json.loads(body.decode("utf-8") or "{}")
        except (ValueError, UnicodeDecodeError):
            raise HTTPException(status_code=400, detail={"reason": "BAD_JSON"})
        if not isinstance(payload, dict):
            raise HTTPException(status_code=400, detail={"reason": "BAD_JSON"})
        return payload

    @router.get("/identity")
    def manual_identity():
        return {
            "success": True,
            "expectedLogin": str(os.getenv("MT5_EXPECTED_LOGIN", "")).strip() or None,
            "manualEnabled": bool(str(os.getenv("MT5_MANUAL_HMAC_SECRET", "")).strip()),
            "magic": manual.MANUAL_MAGIC,
            "policyVersion": manual.MANUAL_POLICY["VERSION"],
        }

    @router.post("/preview")
    async def manual_preview(request: Request):
        payload = await _signed_payload(request)
        return JSONResponse(content=await run_in_threadpool(manual.preview_manual_order, payload))

    @router.post("/commit")
    async def manual_commit(request: Request):
        payload = await _signed_payload(request)
        return JSONResponse(content=await run_in_threadpool(manual.commit_manual_order, payload))

    @router.post("/status")
    async def manual_status(request: Request):
        payload = await _signed_payload(request)
        return JSONResponse(content=await run_in_threadpool(manual.status_manual_order, payload))

    @router.post("/cancel")
    async def manual_cancel(request: Request):
        payload = await _signed_payload(request)
        return JSONResponse(content=await run_in_threadpool(manual.cancel_manual_order, payload))

    app.include_router(router)
    return app


def main() -> int:
    ok, note = apply_account_profile(os.getenv("BRIDGE_ACCOUNT_PREFIX", ""))
    if not ok:
        print(f"[GAGAL] {note}", file=sys.stderr)
        return 1
    print(f"[INFO] {note}")
    fatal, warn = startup_problems()
    for w in warn:
        print(f"[PERINGATAN] {w}", file=sys.stderr)
    if fatal:
        for f in fatal:
            print(f"[GAGAL] {f}", file=sys.stderr)
        return 1

    import uvicorn

    app = build_app()
    port = int(os.getenv("PORT", "8001"))
    host = os.getenv("BRIDGE_HOST", "127.0.0.1")
    if host != "127.0.0.1":
        print(f"[PERINGATAN] BRIDGE_HOST={host} - bridge terbuka di luar loopback.", file=sys.stderr)
    uvicorn.run(app, host=host, port=port)
    return 0


if __name__ == "__main__":
    sys.exit(main())
