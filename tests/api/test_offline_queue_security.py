import base64
from datetime import timedelta

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi.testclient import TestClient

from app.core.offline_queues import wrapping_public_key
from app.core.security import bcrypt_context
from app.core.tenancy import set_system_scope
from app.models import AuthSession, Organization, RoleEnum, User
from app.services import session_service

SAME_SITE = {"X-Requested-With": "pasineh"}
KEY_URL = "/auth/offline-queue-key"
TEST_PASSWORD = "offline-queue-test-fixture"


@pytest.fixture()
def accounts(api_env):
    client, Session = api_env
    with Session() as db:
        orgs = [Organization(name=f"Offline test {i}", slug=f"offline-{i}") for i in range(2)]
        db.add_all(orgs)
        db.flush()
        hashed = bcrypt_context.hash(TEST_PASSWORD)
        users = [
            User(username="offline_a", role=RoleEnum.ORG_ADMIN, organization_id=orgs[0].id, hashed_password=hashed),
            User(username="offline_peer", role=RoleEnum.WAREHOUSE_OPERATOR, organization_id=orgs[0].id, hashed_password=hashed),
            User(username="offline_other_org", role=RoleEnum.ORG_ADMIN, organization_id=orgs[1].id, hashed_password=hashed),
            User(username="offline_driver", role=RoleEnum.DRIVER, organization_id=orgs[0].id, hashed_password=hashed),
        ]
        db.add_all(users)
        db.commit()
        owners = {u.username: f"{u.organization_id}:{u.id}" for u in users}
        organizations = [org.id for org in orgs]
    return client, Session, owners, organizations


def _login(client, username):
    response = client.post("/auth/token", data={"username": username, "password": TEST_PASSWORD})
    assert response.status_code == 200
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def _key(client, auth, queue="picking", **extra):
    return client.post(KEY_URL, headers={**SAME_SITE, **auth}, json={"queue": queue, **extra})


def _bytes(value):
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def test_offline_key_requires_matching_browser_cookie_and_bearer(accounts):
    client, _, _, _ = accounts
    assert _key(client, {}).status_code == 401
    auth = _login(client, "offline_a")
    assert client.post(KEY_URL, headers=auth, json={"queue": "picking"}).status_code == 403
    assert _key(client, {**auth, "Origin": "https://another-origin.invalid"}).status_code == 403
    first = _key(client, auth)
    assert first.status_code == 200
    assert first.headers["Cache-Control"] == "no-store"
    assert len(_bytes(first.json()["key"])) == 32

    with TestClient(client.app) as other_browser:
        assert _key(other_browser, auth).status_code == 401
        other_auth = _login(other_browser, "offline_a")
        # A second valid login yields the original owner's drafts using its own bearer/cookie pair.
        assert _key(other_browser, other_auth).json() == first.json()
        assert _key(other_browser, auth).status_code == 401
    _login(client, "offline_peer")
    assert _key(client, auth).status_code == 401


@pytest.mark.parametrize("username", ["offline_peer", "offline_other_org"])
def test_same_and_other_organization_accounts_get_distinct_keys(accounts, username):
    client, _, owners, _ = accounts
    auth = _login(client, "offline_a")
    original = _key(client, auth).json()
    peer_auth = _login(client, username)
    peer = _key(client, peer_auth).json()
    assert original["key"] != peer["key"] and original["partition"] != peer["partition"]
    assert _key(client, {**peer_auth, "X-Pasineh-Offline-Owner": owners["offline_a"]}).status_code == 401


def test_delivery_key_is_limited_to_approved_drivers(accounts):
    client, Session, _, _ = accounts
    assert _key(client, _login(client, "offline_a"), "delivery").status_code == 403
    auth = _login(client, "offline_driver")
    assert _key(client, auth, "picking").status_code == 403
    assert _key(client, auth, "delivery").status_code == 200
    with Session() as db:
        set_system_scope(db)
        db.query(User).filter_by(username="offline_driver").one().driver_status = "incomplete"
        db.commit()
    assert _key(client, auth, "delivery").status_code == 403


@pytest.mark.parametrize("boundary", ["logout", "expired", "idle", "rotated"])
def test_queue_key_denied_after_browser_session_boundary(accounts, boundary):
    client, Session, _, _ = accounts
    auth = _login(client, "offline_a")
    old_cookie = client.cookies.get(session_service.COOKIE_NAME)
    assert _key(client, auth).status_code == 200
    if boundary == "logout":
        assert client.post("/auth/logout", headers=SAME_SITE).status_code == 204
    elif boundary == "rotated":
        assert client.post("/auth/refresh", headers=SAME_SITE).status_code == 200
    else:
        with Session() as db:
            set_system_scope(db)
            row = db.query(AuthSession).one()
            if boundary == "expired":
                row.expires_at = session_service._now() - timedelta(seconds=1)
            else:
                row.last_used_at -= session_service.SESSION_IDLE + timedelta(seconds=1)
            db.commit()
    client.cookies.clear()
    client.cookies.set(session_service.COOKIE_NAME, old_cookie)
    response = _key(client, auth)
    assert response.status_code == 401
    assert response.headers["Cache-Control"] == "no-store"
    assert "key" not in response.json()


def test_organization_change_locks_old_token_and_old_partition(accounts):
    client, Session, owners, organizations = accounts
    auth = _login(client, "offline_a")
    old = _key(client, auth).json()
    with Session() as db:
        set_system_scope(db)
        db.query(User).filter_by(username="offline_a").one().organization_id = organizations[1]
        db.commit()
    assert _key(client, auth).status_code == 401
    assert client.get("/users/me", headers=auth).status_code == 401
    auth = _login(client, "offline_a")
    assert _key(client, auth).json()["partition"] != old["partition"]
    assert _key(client, {**auth, "X-Pasineh-Offline-Owner": owners["offline_a"]}).status_code == 401


def test_legacy_ciphertext_can_only_be_recovered_by_the_original_owner(accounts):
    client, _, owners, _ = accounts
    local = ec.generate_private_key(ec.SECP256R1())
    point = local.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    wrapper = base64.urlsafe_b64encode(point).rstrip(b"=").decode()
    server = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), _bytes(wrapping_public_key()))
    shared = local.exchange(ec.ECDH(), server)
    material = HKDF(algorithm=hashes.SHA256(), length=64, salt=b"pasineh-offline-migration-v1",
                    info=f"picking|{owners['offline_a']}".encode()).derive(shared)
    nonce = bytes(range(12))
    payload = b"synthetic offline pick contents"
    encrypted = AESGCM(material[:32]).encrypt(nonce, payload, b"fixture")

    auth = _login(client, "offline_other_org")
    wrong = _key(client, auth, legacy_public_key=wrapper).json()
    assert _bytes(wrong["partition"]) != material[32:]
    auth = _login(client, "offline_a")
    right = _key(client, auth, legacy_public_key=wrapper).json()
    assert _bytes(right["partition"]) == material[32:]
    assert AESGCM(_bytes(right["key"])).decrypt(nonce, encrypted, b"fixture") == payload
    assert _key(client, auth, legacy_public_key="A" * 87).status_code == 422


def test_replay_owner_is_checked_before_mutation_and_private_reads_are_no_store(accounts):
    client, _, owners, _ = accounts
    auth = _login(client, "offline_other_org")
    mismatch = {**auth, "X-Pasineh-Offline-Owner": owners["offline_driver"], "Idempotency-Key": "offline-fixture-1"}
    paths = [
        ("/orders/1/delivery-outcome", {"json": {"order_status": "delivered", "expected_attempt_no": 1}}),
        ("/orders/1/attempts/1/photo", {"files": {"file": ("fixture.png", b"fixture", "image/png")}}),
        ("/picking/lines/1/pick", {"json": {"quantity": 1}}),
    ]
    for path, data in paths:
        response = client.post(path, headers=mismatch, **data)
        assert response.status_code == 401
        assert response.headers["Cache-Control"] == "no-store"
    assert client.get("/users/me", headers=auth).headers["Cache-Control"] == "no-store"
    assert client.get("/warehouses/", headers=auth).headers["Cache-Control"] == "no-store"
