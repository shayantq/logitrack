"""Reserve installation-unique prefixes in the GS1 demonstration range."""
import secrets

from sqlalchemy import text
from sqlalchemy.engine import Connection

SAMPLE_RANGE = "952"

_RESERVE = text("""
    INSERT INTO gs1_sample_prefixes (prefix) VALUES (:prefix)
    ON CONFLICT (prefix) DO NOTHING
    RETURNING prefix
""")


def allocate_sample_prefix(connection: Connection) -> str:
    # Keep successful reservations even when an organization is later erased.
    for _ in range(32):
        prefix = f"{SAMPLE_RANGE}{secrets.randbelow(10**9):09d}"
        if connection.execute(_RESERVE, {"prefix": prefix}).scalar_one_or_none() is not None:
            return prefix
    raise RuntimeError("Could not reserve a unique GS1 sample prefix.")


def organization_sample_prefix_default(context) -> str:
    return allocate_sample_prefix(context.connection)
