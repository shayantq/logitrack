"""Authenticated storage for the existing TOTP secret column."""
import base64
import os
import re

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

KEY_ENV = "TOTP_ENCRYPTION_KEY"
PREFIX = "v1."
NONCE_LENGTH = 12


class TotpStorageError(RuntimeError):
    pass


def _key() -> bytes:
    configured = os.getenv(KEY_ENV, "").strip()
    if not re.fullmatch(r"[0-9a-fA-F]{64}", configured):
        raise TotpStorageError(f"{KEY_ENV} must contain a 32-byte hexadecimal key.")
    return bytes.fromhex(configured)


def key_is_configured() -> bool:
    try:
        _key()
    except TotpStorageError:
        return False
    return True


def _associated_data(user_id: int) -> bytes:
    return f"pasineh:totp:v1:{user_id}".encode("ascii")


def encrypt(user_id: int, secret: str) -> str:
    nonce = os.urandom(NONCE_LENGTH)
    encrypted = AESGCM(_key()).encrypt(nonce, secret.encode("ascii"), _associated_data(user_id))
    return PREFIX + base64.urlsafe_b64encode(nonce + encrypted).decode("ascii")


def decrypt(user_id: int, stored: str) -> str:
    if not stored.startswith(PREFIX):
        raise TotpStorageError("Unsupported TOTP secret format.")
    try:
        raw = base64.b64decode(stored[len(PREFIX):], altchars=b"-_", validate=True)
        return AESGCM(_key()).decrypt(raw[:NONCE_LENGTH], raw[NONCE_LENGTH:], _associated_data(user_id)).decode("ascii")
    except (InvalidTag, ValueError) as exc:
        raise TotpStorageError("The stored TOTP secret could not be decrypted.") from exc
