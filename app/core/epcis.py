"""EPCIS 2.0 documents for Pasineh logistics-unit observations."""
from datetime import datetime, timezone
from urllib.parse import quote
from uuid import uuid4

from app.core.gs1_samples import SAMPLE_RANGE

CONTEXT = "https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld"
ID_ROOT = "https://passineh.ir/epcis/id"
VOCABULARY = "https://passineh.ir/epcis/vocab"
STEPS = ("packing", "shipping")
EVENT_TYPES = tuple(f"epcis.{step}" for step in STEPS)


def time_iso(value: datetime) -> str:
    utc = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
    return utc.isoformat().replace("+00:00", "Z")


def event_key(step: str, sscc: str) -> str:
    return f"epcis:{step}:{sscc}"


def event_payload(
    *, step: str, when: datetime, organization_id: int, package_id: int, package_code: str,
    sscc: str, order_id: int, tracking_code: str, warehouse_id: int | None, warehouse_code: str | None,
    shipment_id: int | None = None, shipment_code: str | None = None,
) -> dict:
    organization = f"{ID_ROOT}/organizations/{organization_id}"
    event = {
        "type": "ObjectEvent",
        "eventID": uuid4().urn,
        "eventTime": time_iso(when),
        "eventTimeZoneOffset": "+03:30",
        "action": "OBSERVE",
        "bizStep": step,
        "epcList": [f"https://id.gs1.org/00/{sscc}"],
        "bizTransactionList": [{
            "type": f"{VOCABULARY}/order",
            "bizTransaction": f"{organization}/orders/{quote(tracking_code, safe='')}",
        }],
    }
    if warehouse_id is not None:
        location = {"id": f"{organization}/warehouses/{warehouse_id}"}
        event["readPoint"] = location
        if step == "packing":
            event["bizLocation"] = location
    if step == "shipping":
        event["disposition"] = "in_transit"
        if shipment_code:
            event["bizTransactionList"].append({
                "type": f"{VOCABULARY}/shipment",
                "bizTransaction": f"{organization}/shipments/{quote(shipment_code, safe='')}",
            })
    return {
        "package_id": package_id, "package_code": package_code, "sscc": sscc,
        "sample": sscc[1:4] == SAMPLE_RANGE,
        "order_id": order_id, "tracking_code": tracking_code,
        "warehouse_id": warehouse_id, "warehouse_code": warehouse_code,
        "shipment_id": shipment_id, "shipment_code": shipment_code,
        "event": event,
    }


def document(events: list[dict]) -> dict:
    return {
        "@context": [CONTEXT],
        "type": "EPCISDocument",
        "schemaVersion": "2.0",
        "creationDate": time_iso(datetime.now(timezone.utc)),
        "epcisBody": {"eventList": events},
    }
