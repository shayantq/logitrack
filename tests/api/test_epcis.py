from copy import deepcopy
from datetime import datetime, timedelta, timezone

from app.core.epcis import CONTEXT
from tests.api.test_package_sscc import _label_ids, _manager_for_another_warehouse, _pack
from tests.api.test_wms_api import env  # noqa: F401

EVENTS = "/shipping/epcis/events"
DOCUMENT = "/shipping/epcis/document"
RECEIVER = "/shipping/epcis/test-receiver"


def _ship(client, tenant, order_id):
    created = client.post("/shipping/shipments", headers=tenant["manager"], json={
        "warehouse_id": tenant["warehouse"], "vehicle_id": tenant["vehicle"], "order_ids": [order_id],
    })
    assert created.status_code == 201, created.text
    result = client.post(f"/shipping/shipments/{created.json()['id']}/dispatch", headers=tenant["manager"], json={})
    assert result.status_code == 200, result.text
    return result.json()


def test_packing_shipping_export_and_idempotent_tenant_scoped_capture(env, api_env, monkeypatch):  # noqa: F811
    monkeypatch.setenv("GS1_TEST_LABELS_ENABLED", "true")
    client, tenants = env
    tenant = tenants["a"]
    manager = tenant["manager"]
    slip, _ = _pack(client, tenant)
    order_id = slip["order_id"]
    codes = {package["sscc"] for package in slip["packages"]}
    assert len(codes) == 2 and None not in codes
    listed = client.get(EVENTS, headers=manager, params={"order_id": order_id})
    assert listed.status_code == 200, listed.text
    assert {row["step"] for row in listed.json()["items"]} == {"packing"}

    shipment = _ship(client, tenant, order_id)
    rows = client.get(EVENTS, headers=manager, params={"order_id": order_id}).json()["items"]
    assert len(rows) == 4 and {row["sscc"] for row in rows} == codes
    for sscc in codes:
        [packed, shipped] = sorted(
            (row for row in rows if row["sscc"] == sscc), key=lambda row: row["step"],
        )
        assert packed["step"] == "packing" and shipped["step"] == "shipping"
        assert packed["warehouse_id"] == shipped["warehouse_id"] == tenant["warehouse"]
        assert packed["tracking_code"] == shipped["tracking_code"] == slip["tracking_code"]
        assert packed["sample"] and shipped["sample"]
        assert packed["shipment_id"] is None and shipped["shipment_id"] == shipment["id"]
        assert datetime.fromisoformat(packed["event_time"]) <= datetime.fromisoformat(shipped["event_time"])
    assert client.get(EVENTS, headers=manager, params={"search": shipment["code"]}).json()["total"] == 2
    assert client.get(EVENTS, headers=manager, params={"step": "shipping", "limit": 1, "page": 2}).json()["total"] == 2

    params = [("event_id", row["id"]) for row in rows]
    outgoing = client.get(DOCUMENT, headers=manager, params=params)
    assert outgoing.status_code == 200, outgoing.text
    document = outgoing.json()
    assert document["@context"] == [CONTEXT] and document["schemaVersion"] == "2.0"
    events = document["epcisBody"]["eventList"]
    assert len({event["eventID"] for event in events}) == 4
    assert {event["bizStep"] for event in events} == {"packing", "shipping"}
    assert {event["epcList"][0] for event in events} == {f"https://id.gs1.org/00/{sscc}" for sscc in codes}
    assert all(event["readPoint"]["id"].endswith(f"/warehouses/{tenant['warehouse']}") for event in events)
    assert all(event["bizTransactionList"][0]["bizTransaction"].endswith(slip["tracking_code"]) for event in events)
    assert "recipient_mobile" not in outgoing.text and "recipient_name" not in outgoing.text

    tampered = deepcopy(document)
    tampered["epcisBody"]["eventList"][1]["action"] = "DELETE"
    assert client.post(RECEIVER, headers=manager, json=tampered).status_code == 400
    assert client.get(EVENTS, headers=manager, params={"received": "true"}).json()["total"] == 0
    other_manager = _manager_for_another_warehouse(client, tenant, api_env[1])
    for outsider in (tenants["b"]["admin"], other_manager):
        assert client.get(EVENTS, headers=outsider, params={"order_id": order_id}).json()["total"] == 0
        assert client.get(DOCUMENT, headers=outsider, params=params).status_code == 404
        assert client.post(RECEIVER, headers=outsider, json=document).status_code == 404
    assert client.get(EVENTS, headers=tenant["driver"]).status_code == 403

    first = client.post(RECEIVER, headers=manager, json=document)
    assert first.status_code == 200 and first.json() == {"received": 4, "duplicates": 0}
    receipts_before = client.get(EVENTS, headers=manager, params={"received": "true"}).json()["items"]
    retry = client.post(RECEIVER, headers=manager, json=document)
    assert retry.status_code == 200 and retry.json() == {"received": 0, "duplicates": 4}
    assert client.get(EVENTS, headers=manager, params={"received": "true"}).json()["items"] == receipts_before
    assert len({row["capture_id"] for row in receipts_before}) == 1
    assert all(row["received_at"] for row in receipts_before)

    labels = _label_ids(slip)
    assert client.post("/labels/print", headers=tenant["admin"], json=labels).status_code == 200
    assert client.post("/labels/print", headers=tenant["admin"], json={**labels, "reason": "چاپ مجدد"}).status_code == 200
    assert client.get(DOCUMENT, headers=manager, params=params).json()["epcisBody"]["eventList"] == events
    assert client.get(EVENTS, headers=manager).json()["total"] == 4


def test_first_sscc_after_dispatch_publishes_actual_past_steps(env, monkeypatch):  # noqa: F811
    monkeypatch.setenv("GS1_TEST_LABELS_ENABLED", "false")
    client, tenants = env
    tenant = tenants["a"]
    manager = tenant["manager"]
    slip, _ = _pack(client, tenant)
    assert all(package["sscc"] is None for package in slip["packages"])
    shipment = _ship(client, tenant, slip["order_id"])
    assert client.get(EVENTS, headers=manager).json()["total"] == 0

    order_url = f"/orders/{slip['order_id']}"
    assert client.put(order_url + "/status", headers=tenant["admin"], json={"order_status": "failed"}).status_code == 200
    now = datetime.now(timezone.utc)
    redirected = client.post(order_url + "/resolve-failure", headers=tenant["admin"], json={
        "resolution": "redeliver", "vehicle_id": tenant["vehicle"], "delivery_window_start": now.isoformat(),
        "delivery_window_end": (now + timedelta(hours=2)).isoformat(),
    })
    assert redirected.status_code == 200, redirected.text
    monkeypatch.setenv("GS1_TEST_LABELS_ENABLED", "true")
    repeated = client.put(order_url + "/status", headers=manager, json={"order_status": "picked_up"})
    assert repeated.status_code == 200, repeated.text
    assert client.get(EVENTS, headers=manager).json()["total"] == 0

    printed = client.post("/labels/print", headers=manager, json=_label_ids(slip))
    assert printed.status_code == 200, printed.text
    rows = client.get(EVENTS, headers=manager).json()["items"]
    assert len(rows) == 4
    shipped_at = datetime.fromisoformat(shipment["dispatched_at"]).replace(tzinfo=None)
    assert all(
        datetime.fromisoformat(row["event_time"]).replace(tzinfo=None) == shipped_at
        for row in rows if row["step"] == "shipping"
    )
    assert all(datetime.fromisoformat(row["event_time"]).replace(tzinfo=None) < shipped_at
               for row in rows if row["step"] == "packing")


def test_repacked_codes_stay_historical_and_standalone_pickup_publishes_current_packages(env, monkeypatch):  # noqa: F811
    monkeypatch.setenv("GS1_TEST_LABELS_ENABLED", "true")
    client, tenants = env
    tenant = tenants["a"]
    manager = tenant["manager"]
    first, body = _pack(client, tenant)
    order_id = first["order_id"]
    repacked = client.post(f"/shipping/orders/{order_id}/pack", headers=manager, json=body)
    assert repacked.status_code == 200, repacked.text
    old_codes = {package["sscc"] for package in first["packages"]}
    new_codes = {package["sscc"] for package in repacked.json()["packages"]}
    assert old_codes.isdisjoint(new_codes)
    assigned = client.put(f"/orders/{order_id}/assign", headers=tenant["admin"], json={"vehicle_id": tenant["vehicle"]})
    assert assigned.status_code == 200, assigned.text
    pickup = client.put(f"/orders/{order_id}/status", headers=manager, json={"order_status": "picked_up"})
    assert pickup.status_code == 200, pickup.text
    rows = client.get(EVENTS, headers=manager, params={"order_id": order_id}).json()["items"]
    assert {row["sscc"] for row in rows if row["step"] == "packing"} == old_codes | new_codes
    assert {row["sscc"] for row in rows if row["step"] == "shipping"} == new_codes
    assert all(row["shipment_id"] is None for row in rows)
