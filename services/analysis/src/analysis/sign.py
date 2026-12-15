"""Signed requests between the markets Worker and this service.

Identical to packages/kernel/src/sign.ts: hex HMAC-SHA256 over
`{method}\\n{path}\\n{ts}\\n{sha256hex(body)}`, ts in milliseconds, a 5-minute window.
"""

import hashlib
import hmac
import re
import time
from collections.abc import Mapping

SIGN_SKEW_MS = 300_000
TS_HEADER = "x-nrvo-ts"
SIG_HEADER = "x-nrvo-sig"

_TS = re.compile(r"\d{1,16}")
_SIG = re.compile(r"[0-9a-f]{64}")


def _sig_for(secret: str, method: str, path: str, ts: str, body: bytes) -> str:
    body_hash = hashlib.sha256(body).hexdigest()
    message = f"{method}\n{path}\n{ts}\n{body_hash}".encode()
    return hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()


def sign_request(secret: str, method: str, path: str, body: bytes, now_ms: int | None = None) -> dict[str, str]:
    ts = str(int(time.time() * 1000) if now_ms is None else now_ms)
    return {TS_HEADER: ts, SIG_HEADER: _sig_for(secret, method, path, ts, body)}


def verify_request(
    secret: str,
    method: str,
    path: str,
    body: bytes,
    headers: Mapping[str, str],
    now_ms: int | None = None,
) -> bool:
    ts = headers.get(TS_HEADER)
    sig = headers.get(SIG_HEADER)
    if not ts or not sig or not _TS.fullmatch(ts) or not _SIG.fullmatch(sig):
        return False
    now = int(time.time() * 1000) if now_ms is None else now_ms
    if abs(now - int(ts)) > SIGN_SKEW_MS:
        return False
    return hmac.compare_digest(_sig_for(secret, method, path, ts, body), sig)
