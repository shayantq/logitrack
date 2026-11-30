"""ورود دومرحله‌ای (TOTP): راه‌اندازی، ورود با کد، رد کد تکراری، خاموش‌کردن، بازنشانی ادمین و اجبار برای کارکنان پلتفرم."""
import time
from datetime import timedelta
from types import SimpleNamespace

import pytest

from app.core import totp, totp_storage
from app.core.rate_limit import login_failure_limiter
from app.core.security import bcrypt_context, create_access_token
from app.core.tenancy import set_tenant
from app.models import Organization, PasskeyChallenge, PasskeyCredential, RoleEnum, User
from app.services.session_service import COOKIE_NAME

PASSWORD = "secret123"


@pytest.fixture()
def env(api_env, monkeypatch):
    monkeypatch.setenv("TOTP_ENCRYPTION_KEY", "ab" * 32)
    client, Session = api_env
    db = Session()
    org = Organization(name="سازمان دومرحله‌ای", slug="mfa")
    db.add(org)
    db.commit()
    set_tenant(db, org.id)
    admin = User(username="mfa_admin", email="a@example.com", role=RoleEnum.ORG_ADMIN, hashed_password=bcrypt_context.hash(PASSWORD))
    staff = User(username="mfa_staff", email="s@example.com", role=RoleEnum.WAREHOUSE_MANAGER, hashed_password=bcrypt_context.hash(PASSWORD))
    db.add_all([admin, staff])
    db.commit()
    set_tenant(db, None)
    root = User(username="mfa_root", email="r@example.com", role=RoleEnum.PLATFORM_ADMIN, hashed_password=bcrypt_context.hash(PASSWORD))
    db.add(root)
    db.commit()
    login_failure_limiter.reset()
    try:
        yield client, db, admin, staff, root
    finally:
        db.close()


def _auth(user: User) -> dict:
    return {"Authorization": f"Bearer {create_access_token(user.username, user.id, timedelta(minutes=5), user.token_version or 0)}"}


def _enable(client, user) -> str:
    setup = client.post("/auth/mfa/setup", headers=_auth(user))
    assert setup.status_code == 200 and setup.json()["qr"].startswith("data:image/svg+xml;base64,")
    secret = setup.json()["secret"]
    assert client.post("/auth/mfa/enable", json={"code": "000000"}, headers=_auth(user)).status_code == 400
    assert client.post("/auth/mfa/enable", json={"code": totp.code_at(secret)}, headers=_auth(user)).status_code == 204
    return secret


def _login(client, username, otp=None):
    data = {"username": username, "password": PASSWORD}
    if otp is not None:
        data["otp"] = otp
    return client.post("/auth/token", data=data)


def test_rfc6238_reference_codes():
    secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"          # "12345678901234567890"
    assert totp.code_at(secret, 59) == "287082" and totp.code_at(secret, 1111111109) == "081804"


def test_login_requires_a_fresh_code_once_enabled(env):
    client, db, admin, *_ = env
    secret = _enable(client, admin)
    missing = _login(client, admin.username)
    assert missing.status_code == 401 and missing.headers["x-mfa-required"] == "1"
    wrong = _login(client, admin.username, "123456" if totp.code_at(secret) != "123456" else "654321")
    assert wrong.status_code == 401 and wrong.headers["x-mfa-required"] == "1"
    db.expire_all()
    stored = db.get(User, admin.id)
    assert stored.failed_logins == 1
    assert stored.totp_secret != secret and totp_storage.decrypt(admin.id, stored.totp_secret) == secret
    with pytest.raises(totp_storage.TotpStorageError):
        totp_storage.decrypt(admin.id + 1, stored.totp_secret)

    next_code = totp.code_at(secret, time.time() + totp.STEP)            # کد گام بعد (گام فعلی هنگام فعال‌سازی مصرف شد)
    assert _login(client, admin.username, next_code).status_code == 200
    assert _login(client, admin.username, next_code).status_code == 401  # همان کد دوباره پذیرفته نمی‌شود


def test_disable_needs_password_and_code(env):
    client, _, admin, *_ = env
    secret = _enable(client, admin)
    code = totp.code_at(secret, time.time() + totp.STEP)
    assert client.post("/auth/mfa/disable", json={"password": "wrong", "code": code}, headers=_auth(admin)).status_code == 400
    assert client.post("/auth/mfa/disable", json={"password": PASSWORD, "code": code}, headers=_auth(admin)).status_code == 204
    assert _login(client, admin.username).status_code == 200


def test_admin_password_reset_turns_mfa_off_for_lost_phones(env):
    client, db, admin, staff, _ = env
    _enable(client, staff)
    res = client.post(f"/users/{staff.id}/reset-password", headers=_auth(admin))
    assert res.status_code == 200, res.text
    db.expire_all()
    assert db.get(User, staff.id).totp_enabled_at is None


@pytest.mark.parametrize("role", [RoleEnum.PLATFORM_ADMIN, RoleEnum.PLATFORM_SUPPORT])
def test_platform_staff_must_set_up_mfa_in_production(env, monkeypatch, role):
    client, db, _, _, user = env
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setattr(totp, "time", SimpleNamespace(time=lambda: 1_800_000_000))
    user.role = role
    db.commit()
    original_login = _login(client, user.username)
    assert original_login.status_code == 200
    original = {"Authorization": f"Bearer {original_login.json()['access_token']}"}
    original_cookie = original_login.cookies.get(COOKIE_NAME)
    assert original_cookie
    enrollment_login = _login(client, user.username)
    assert enrollment_login.status_code == 200
    enrollment = {"Authorization": f"Bearer {enrollment_login.json()['access_token']}"}

    me = client.get("/users/me", headers=enrollment).json()
    assert me["mfa_setup_required"] is True and me["mfa_enabled"] is False
    assert client.get("/platform/organizations", headers=enrollment).status_code == 403
    setup = client.post("/auth/mfa/setup", headers=enrollment)
    assert setup.status_code == 200
    secret = setup.json()["secret"]
    setup_code = totp.code_at(secret)
    enabled = client.post("/auth/mfa/enable", json={"code": setup_code}, headers=enrollment)
    assert enabled.status_code == 204 and client.cookies.get(COOKIE_NAME) is None

    assert client.get("/platform/organizations", headers=original).status_code == 401
    assert client.get("/platform/organizations", headers=enrollment).status_code == 401
    refresh = client.post("/auth/refresh", headers={"Cookie": f"{COOKIE_NAME}={original_cookie}",
                                                  "X-Requested-With": "pasineh"})
    assert refresh.status_code == 401
    assert _login(client, user.username).headers["x-mfa-required"] == "1"
    assert _login(client, user.username, setup_code).status_code == 401

    code = totp.code_at(secret, totp.time.time() + totp.STEP)
    fresh_login = _login(client, user.username, code)
    assert fresh_login.status_code == 200
    fresh = {"Authorization": f"Bearer {fresh_login.json()['access_token']}"}
    assert client.get("/platform/organizations", headers=fresh).status_code == 200
    assert client.post("/auth/mfa/disable", json={"password": PASSWORD, "code": code}, headers=fresh).status_code == 403


def test_org_users_are_not_forced(env, monkeypatch):
    client, _, admin, *_ = env
    monkeypatch.setenv("APP_ENV", "production")
    me = client.get("/users/me", headers=_auth(admin)).json()
    assert me["mfa_setup_required"] is False


def test_passkey_enrollment_checks_origin_fresh_totp_and_session(env, monkeypatch):
    client, db, admin, _, platform = env
    clock = [1_800_000_000]
    monkeypatch.setattr(totp, "time", SimpleNamespace(time=lambda: clock[0]))
    monkeypatch.setenv("WEBAUTHN_ORIGIN", "https://testserver")
    origin = {"Origin": "https://testserver", "X-Requested-With": "pasineh"}
    root = "/auth/passkeys/registration"
    no_totp = _login(client, platform.username).json()["access_token"]
    assert client.post(f"{root}/options", headers={**origin, "Authorization": f"Bearer {no_totp}"},
                       json={"password": PASSWORD, "code": "123456"}).status_code == 403
    assert client.post(f"{root}/options", headers={**origin, **_auth(admin)},
                       json={"password": PASSWORD, "code": "123456"}).status_code == 401

    secret = _enable(client, platform)
    clock[0] += totp.STEP
    first = _login(client, platform.username, totp.code_at(secret)).json()["access_token"]
    clock[0] += totp.STEP
    code = totp.code_at(secret)
    second = _login(client, platform.username, code).json()["access_token"]
    headers = {**origin, "Authorization": f"Bearer {first}"}
    second_headers = {**origin, "Authorization": f"Bearer {second}"}
    assert client.post(f"{root}/options", headers={**headers, "Origin": "https://different.example"},
                       json={"password": PASSWORD, "code": code}).status_code == 403
    assert client.post(f"{root}/options", headers=headers,
                       json={"password": PASSWORD, "code": code}).status_code == 401

    clock[0] += totp.STEP
    options = client.post(f"{root}/options", headers=headers, json={"password": PASSWORD, "code": totp.code_at(secret)})
    assert options.status_code == 200
    assert options.json()["authenticatorSelection"]["userVerification"] == "required"
    payload = {"name": "test key", "challenge": options.json()["challenge"], "credential": {
        "id": "c2FtcGxl", "rawId": "c2FtcGxl", "type": "public-key",
        "response": {"clientDataJSON": "e30", "attestationObject": "e30"},
    }}
    assert client.post(f"{root}/verify", headers=second_headers, json=payload).status_code == 401
    assert client.post(f"{root}/verify", headers=headers, json=payload).status_code == 400
    assert client.post(f"{root}/verify", headers=headers, json=payload).status_code == 401
    assert db.query(PasskeyChallenge).count() == db.query(PasskeyCredential).count() == 0
