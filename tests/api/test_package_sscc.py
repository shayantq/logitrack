import re

from app.core.tenancy import set_tenant
from app.models import RoleEnum, User, Warehouse
from tests.api.test_wms_api import HASH, _auth, env  # noqa: F401
from tests.factories import order_payload


def _pack(client, tenant):
    created = client.post("/orders/", headers=tenant["admin"],
                          json=order_payload(tenant["product"], quantity=3, auto_assign=False))
    assert created.status_code == 201, created.text
    order_id = created.json()["id"]
    body = {"packages": [
        {"length_cm": 50 + qty, "width_cm": 40, "height_cm": 25,
         "items": [{"product_id": tenant["product"], "quantity": qty}]}
        for qty in (1, 2)
    ]}
    packs = client.post(f"/shipping/orders/{order_id}/pack", headers=tenant["manager"], json=body)
    assert packs.status_code == 200, packs.text
    return packs.json(), body


def _label_ids(slip):
    return {"label_type": "package", "label_format": "gs1", "ids": [p["id"] for p in slip["packages"]]}


def _manager_for_another_warehouse(client, tenant, factory):
    organization_id = client.get("/users/me", headers=tenant["admin"]).json()["organization_id"]
    with factory() as db:
        set_tenant(db, organization_id)
        warehouse = Warehouse(name="انبار دیگر", code="WH-SSCC", location="تهران", province="تهران", city="تهران")
        db.add(warehouse)
        db.flush()
        manager = User(username="sscc_other_wh", email="sscc-other@tests.local", role=RoleEnum.WAREHOUSE_MANAGER,
                       hashed_password=HASH, warehouse_id=warehouse.id)
        db.add(manager)
        db.commit()
        return _auth(manager)


def test_sample_labels_scan_to_the_exact_package_and_old_codes_retire_after_repack(env, api_env, monkeypatch):  # noqa: F811
    monkeypatch.delenv("GS1_TEST_LABELS_ENABLED", raising=False)
    client, tenants = env
    a = tenants["a"]
    manager = a["manager"]
    slip, body = _pack(client, a)
    url = f"/shipping/orders/{slip['order_id']}"
    labels = _label_ids(slip)
    current_company = client.get("/labels/gs1", headers=manager).json()
    sample_prefix = current_company.pop("sample_prefix")
    assert current_company == {"company_prefix": None, "test_mode": False, "prefix_locked": False}
    assert client.post("/labels/print", headers=manager, json=labels).status_code == 400
    assert client.get(url + "/packing-slip", headers=manager).json()["packages"][0]["sscc"] is None

    monkeypatch.setenv("GS1_TEST_LABELS_ENABLED", "true")
    assert client.get("/labels/gs1", headers=manager).json()["test_mode"] is True
    printed = client.post("/labels/print", headers=manager, json=labels)
    assert printed.status_code == 200 and printed.content.startswith(b"%PDF")
    assert printed.headers["content-disposition"].endswith('"labels-gs1-2.pdf"')
    packages = client.get(url + "/packing-slip", headers=manager).json()["packages"]
    assert len({p["sscc"] for p in packages}) == 2
    other_manager = _manager_for_another_warehouse(client, a, api_env[1])

    for package in packages:
        code = package["sscc"]
        assert re.fullmatch(r"[0-9]952[0-9]{14}", code)
        assert code[1:13] == sample_prefix
        assert package["sscc_test"] is True
        edited_check_digit = code[:-1] + str((int(code[-1]) + 1) % 10)
        bad = client.get("/scan/resolve", headers=manager, params={"code": f"(00){edited_check_digit}"})
        assert bad.status_code == 422

        persian = code.translate(str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹"))
        for raw in (code, f"(00) {persian}", f"00{code}", f"]C100{code}\x1d", package["code"]):
            params = {"code": raw}
            found = client.get("/scan/resolve", headers=manager, params=params)
            assert found.status_code == 200, found.text
            assert found.json()["sscc"] == code
            assert found.json()["id"] == package["id"]
            assert found.json()["path"] == f"/app/shipping?order={slip['order_id']}&package={package['id']}"
            assert client.get("/scan/resolve", headers=other_manager, params=params).status_code == 404
            assert client.get("/scan/resolve", headers=tenants["b"]["manager"], params=params).status_code == 404
        results = client.get("/labels/packages", headers=manager, params={"search": persian}).json()
        assert [p["id"] for p in results] == [package["id"]]
        assert results[0]["gs1_printed"] is True

    assert client.get("/labels/packages", headers=other_manager).json() == []
    assert client.get("/labels/packages", headers=tenants["b"]["admin"]).json() == []
    assert client.post("/labels/print", headers=other_manager, json=labels).status_code == 404
    assert client.post("/labels/print", headers=manager, json=labels).status_code == 403
    assert client.post("/labels/print", headers=a["admin"], json=labels).status_code == 400
    assert client.post("/labels/print", headers=a["admin"], json={**labels, "reason": "برچسب آسیب دید"}).status_code == 200
    after_print = client.get(url + "/packing-slip", headers=manager).json()["packages"]
    assert [p["sscc"] for p in after_print] == [p["sscc"] for p in packages]

    repacked = client.post(url + "/pack", headers=manager, json=body)
    assert repacked.status_code == 200
    replacement = _label_ids(repacked.json())
    assert set(labels["ids"]).isdisjoint(replacement["ids"])
    assert client.post("/labels/print", headers=manager, json=replacement).status_code == 200
    new_packages = client.get(url + "/packing-slip", headers=manager).json()["packages"]
    assert {p["sscc"] for p in packages}.isdisjoint(p["sscc"] for p in new_packages)
    for package in packages:
        assert client.get("/scan/resolve", headers=manager, params={"code": f"(00){package['sscc']}"}).status_code == 404


def test_official_prefix_permissions_locking_and_independent_legacy_history(env, monkeypatch):  # noqa: F811
    monkeypatch.delenv("GS1_TEST_LABELS_ENABLED", raising=False)
    client, tenants = env
    a = tenants["a"]
    manager, admin = a["manager"], a["admin"]
    data = {"company_prefix": "۰۶۱۴۱۴۱"}
    assert client.put("/labels/gs1", headers=manager, json=data).status_code == 403
    assert client.put("/labels/gs1", headers=admin, json={"company_prefix": "9521111"}).status_code == 400
    config = client.put("/labels/gs1", headers=admin, json=data)
    settings = config.json()
    assert re.fullmatch(r"952[0-9]{9}", settings.pop("sample_prefix"))
    assert settings == {"company_prefix": "0614141", "test_mode": False, "prefix_locked": False}
    assert client.put("/labels/gs1", headers=tenants["b"]["admin"], json=data).status_code == 400
    assert client.get("/labels/gs1", headers=a["driver"]).status_code == 403
    slip, _ = _pack(client, a)
    labels = _label_ids(slip)
    legacy = client.post("/labels/print", headers=manager, json={**labels, "label_format": "legacy"})
    assert legacy.status_code == 200
    assert client.post("/labels/print", headers=manager, json=labels).status_code == 200
    assert client.get("/labels/gs1", headers=manager).json()["prefix_locked"] is True
    assert client.put("/labels/gs1", headers=admin, json={"company_prefix": "0614142"}).status_code == 400
    assert client.put("/labels/gs1", headers=admin, json=data).status_code == 200
    listed = client.get("/labels/packages", headers=manager).json()
    assert len(listed) == 2 and all(p["sscc"][1:8] == "0614141" and not p["sscc_test"] for p in listed)
    history = client.get("/labels/history", headers=manager, params={"label_type": "package"}).json()
    assert [(h["label_format"], h["is_reprint"]) for h in history] == [
        ("gs1", False), ("gs1", False), ("legacy", False), ("legacy", False),
    ]
