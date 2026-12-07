"""Keys for browser outboxes. Persistent storage never receives a decryption key."""
import base64
import hmac
from functools import lru_cache

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from app.core.security import SECRET_KEY

# Order of secp256r1 (NIST P-256).
_CURVE_ORDER = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551
_MIGRATION_LABEL = b"pasineh-offline-migration-v1"


def _mac(message: bytes) -> bytes:
    return hmac.digest(SECRET_KEY.encode(), message, "sha256")


def _encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


@lru_cache(maxsize=1)
def _wrapping_key() -> ec.EllipticCurvePrivateKey:
    scalar = int.from_bytes(_mac(b"pasineh-offline-wrap-v1"), "big") % (_CURVE_ORDER - 1) + 1
    return ec.derive_private_key(scalar, ec.SECP256R1())


def wrapping_public_key() -> str:
    return _encode(_wrapping_key().public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint,
    ))


def queue_keys(queue: str, owner: str, public_key: str | None = None) -> tuple[str, str]:
    context = f"{queue}|{owner}".encode()
    if public_key is None:
        return _encode(_mac(b"pasineh-offline-key-v1|" + context)), _encode(_mac(b"pasineh-offline-partition-v1|" + context))
    point = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), base64.urlsafe_b64decode(public_key + "="))
    shared = _wrapping_key().exchange(ec.ECDH(), point)
    derived = HKDF(algorithm=hashes.SHA256(), length=64, salt=_MIGRATION_LABEL, info=context).derive(shared)
    return _encode(derived[:32]), _encode(derived[32:])
