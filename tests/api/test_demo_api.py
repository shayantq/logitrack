"""نسخه نمایشی خصوصی: ورود فقط با لینک درست، پنهان در مستندات API، مسیریابی به دیتابیس دمو و محدودیت‌ها."""
import pytest
from fastapi import HTTPException
from jose import jwt
from starlette.requests import Request

from app.core import demo
from app.core.security import ACCESS_TOKEN_EXPIRE_MINUTES, ALGORITHM, SECRET_KEY, bcrypt_context
from app.database import get_db
from app.models import Organization, RoleEnum, User

TOKEN = "demo-link-" + "z" * 30


@pytest.fixture()
def demo_env(api_env, monkeypatch):
    client, Session = api_env
    monkeypatch.setenv("DEMO_ACCESS_TOKEN", TOKEN)
    monkeypatch.setenv("DEMO_DATABASE_URL", "postgresql://u:p@db:5432/pasineh_demo")
    monkeypatch.setattr(demo, "session_factory", lambda: Session)
    db = Session()
    org = Organization(name="پخش سراسری آریا", slug="arya-demo")
    db.add(org)
    db.flush()
    db.add(User(username=demo.DEMO_USERNAME, role=RoleEnum.ORG_ADMIN, organization_id=org.id, hashed_password=bcrypt_context.hash("x")))
    db.commit()
    db.close()
    return client


def test_hidden_without_valid_link(demo_env, monkeypatch):
    assert demo_env.post("/demo/session", json={"token": "wrong"}).status_code == 404
    assert "/demo/session" not in demo_env.get("/openapi.json").json()["paths"]
    monkeypatch.delenv("DEMO_ACCESS_TOKEN")
    assert demo_env.post("/demo/session", json={"token": TOKEN}).status_code == 404


def test_link_opens_admin_session(demo_env):
    res = demo_env.post("/demo/session", json={"token": TOKEN})
    assert res.status_code == 200, res.text
    claims = jwt.decode(res.json()["access_token"], SECRET_KEY, algorithms=[ALGORITHM])
    assert claims["demo"] is True and claims["sub"] == demo.DEMO_USERNAME
    assert res.json()["reset_minutes"] == 30


def test_demo_reloads_from_its_scoped_cookie(demo_env, monkeypatch):
    link = demo_env.post("/demo/session", json={"token": TOKEN})
    assert link.status_code == 200 and "HttpOnly" in link.headers["set-cookie"]
    assert TOKEN not in link.headers["set-cookie"]
    headers = {"X-Requested-With": "pasineh"}
    refresh = demo_env.post("/auth/refresh", headers=headers)
    assert refresh.status_code == 200
    assert refresh.json()["expires_in"] <= ACCESS_TOKEN_EXPIRE_MINUTES * 60
    claims = jwt.decode(refresh.json()["access_token"], SECRET_KEY, algorithms=[ALGORITHM])
    assert claims["demo"] is True
    monkeypatch.setenv("DEMO_ACCESS_TOKEN", "rotated-local-demo-link-" + "x" * 20)
    assert demo_env.post("/auth/refresh", headers=headers).status_code == 401


def test_offline_picking_key_requires_the_same_demo_browser_session(demo_env, monkeypatch):
    demo_env.app.dependency_overrides.pop(get_db)
    same_site = {"X-Requested-With": "pasineh"}

    def open_demo():
        return demo_env.post("/demo/session", json={"token": TOKEN}).json()["access_token"]

    def queue_key(token):
        return demo_env.post("/auth/offline-queue-key", headers={**same_site, "Authorization": f"Bearer {token}"},
                             json={"queue": "picking"})

    first = open_demo()
    initial = queue_key(first)
    assert initial.status_code == 200 and initial.headers["Cache-Control"] == "no-store"
    refreshed = demo_env.post("/auth/refresh", headers=same_site).json()["access_token"]
    assert queue_key(refreshed).json() == initial.json()

    second = open_demo()
    new_grant = queue_key(second)
    assert new_grant.status_code == 200 and new_grant.json()["partition"] != initial.json()["partition"]
    assert queue_key(first).status_code == 401
    monkeypatch.delenv("DEMO_ACCESS_TOKEN")
    assert demo_env.get("/users/me", headers={"Authorization": f"Bearer {second}"}).status_code == 401


def _request(token: str, method: str, path: str) -> Request:
    return Request({"type": "http", "method": method, "path": path, "query_string": b"",
                    "headers": [(b"authorization", f"Bearer {token}".encode())]})


def test_demo_requests_use_demo_database_and_guard(demo_env, monkeypatch):
    token = demo_env.post("/demo/session", json={"token": TOKEN}).json()["access_token"]
    gen = get_db(_request(token, "GET", "/orders/"))
    db = next(gen)
    assert db.info.get("demo") is True
    gen.close()
    with pytest.raises(HTTPException) as e:
        next(get_db(_request(token, "POST", "/catalog/import")))
    assert e.value.status_code == 403
    normal = jwt.encode({"sub": "someone"}, SECRET_KEY, algorithm=ALGORITHM)
    gen = get_db(_request(normal, "POST", "/catalog/import"))
    assert not next(gen).info.get("demo")
    gen.close()
