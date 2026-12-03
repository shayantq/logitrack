"""Publish committed packing/shipping observations and verify test captures."""
from collections import defaultdict
from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from app.core import epcis
from app.core.iran import latin_digits
from app.models import DomainEvent, EpcisReceipt, Order, OrderStatusHistory, Package, Shipment, User, Warehouse
from app.services import dispatch_service, event_bus, gs1_service, location_service
from app.services.exceptions import ConflictError, NotFoundError


def _record(db: Session, order: Order, packages: list[Package], user: User | None,
            *, shipped_at: datetime | None = None) -> None:
    identified = [package for package in packages if package.sscc]
    if not identified:
        return
    steps = epcis.STEPS if shipped_at is not None else ("packing",)
    keys = [epcis.event_key(step, package.sscc) for package in identified for step in steps]
    existing = set(db.scalars(db.query(DomainEvent.idempotency_key).filter(
        DomainEvent.organization_id == order.organization_id, DomainEvent.idempotency_key.in_(keys),
    ).statement))
    warehouse = db.get(Warehouse, order.warehouse_id) if order.warehouse_id is not None else None
    shipment = db.get(Shipment, order.shipment_id) if shipped_at is not None and order.shipment_id is not None else None
    for package in identified:
        for step in steps:
            when = package.created_at if step == "packing" else shipped_at
            key = epcis.event_key(step, package.sscc)
            if key in existing or dispatch_service.to_utc_naive(when) < dispatch_service.to_utc_naive(package.created_at):
                continue
            linked_shipment = shipment if step == "shipping" else None
            payload = epcis.event_payload(
                step=step, when=when, organization_id=order.organization_id, package_id=package.id,
                package_code=package.code, sscc=package.sscc, order_id=order.id, tracking_code=order.tracking_code,
                warehouse_id=order.warehouse_id, warehouse_code=warehouse.code if warehouse is not None else None,
                shipment_id=linked_shipment.id if linked_shipment is not None else None,
                shipment_code=linked_shipment.code if linked_shipment is not None else None,
            )
            row = event_bus.emit(db, f"epcis.{step}", "package", package.id, payload,
                                 organization_id=order.organization_id, actor=user)
            row.idempotency_key = key
            row.occurred_at = dispatch_service.to_utc_naive(when)


def record_packing(db: Session, order: Order, packages: list[Package], user: User) -> None:
    gs1_service.assign(db, user, [p for p in packages if p.sscc is None], required=False)
    _record(db, order, packages, user)


def record_shipping(db: Session, order: Order, when: datetime, user: User | None) -> None:
    packages = db.query(Package).filter(Package.order_id == order.id).all()
    if user is not None:
        gs1_service.assign(db, user, [p for p in packages if p.sscc is None], required=False)
    _record(db, order, packages, user, shipped_at=when)


def record_labels(db: Session, packages: list[Package], user: User) -> None:
    """Catch up packages that received their SSCC after packing or shipping."""
    grouped = defaultdict(list)
    for package in packages:
        grouped[package.order_id].append(package)
    for order in db.query(Order).filter(Order.id.in_(grouped)).all():
        shipment = db.get(Shipment, order.shipment_id) if order.shipment_id is not None else None
        dispatched_at = shipment.dispatched_at if shipment is not None else None
        shipped_at = dispatched_at or db.query(func.min(OrderStatusHistory.changed_at)).filter(
            OrderStatusHistory.order_id == order.id, OrderStatusHistory.to_status == "picked_up",
            OrderStatusHistory.changed_at >= min(p.created_at for p in grouped[order.id]),
        ).scalar()
        _record(db, order, grouped[order.id], user, shipped_at=shipped_at)


def _scope(db: Session, user: User, warehouse_id: int | None = None):
    warehouse_id = location_service.scope_warehouse(user, warehouse_id)
    query = db.query(DomainEvent).filter(
        DomainEvent.organization_id == user.organization_id, DomainEvent.event_type.in_(epcis.EVENT_TYPES),
    )
    if warehouse_id is not None:
        query = query.filter(DomainEvent.payload["warehouse_id"].as_integer() == warehouse_id)
    return query


def list_events(
    db: Session, user: User, *, warehouse_id: int | None, order_id: int | None, step: str | None,
    search: str | None, received: bool, page: int, limit: int,
) -> dict:
    query = _scope(db, user, warehouse_id).outerjoin(EpcisReceipt, EpcisReceipt.event_id == DomainEvent.id)
    if order_id is not None:
        query = query.filter(DomainEvent.payload["order_id"].as_integer() == order_id)
    if step is not None:
        query = query.filter(DomainEvent.event_type == f"epcis.{step}")
    if received:
        query = query.filter(EpcisReceipt.event_id.is_not(None))
    if text := latin_digits(search or "").strip():
        query = query.filter(or_(*(
            DomainEvent.payload[field].as_string().icontains(text, autoescape=True)
            for field in ("sscc", "tracking_code", "shipment_code")
        )))
    rows = query.add_columns(EpcisReceipt).order_by(DomainEvent.occurred_at.desc(), DomainEvent.id.desc()) \
        .offset((page - 1) * limit).limit(limit).all()
    return {
        "total": query.count(),
        "items": [
            {**row.payload, "id": row.id, "step": row.event_type.removeprefix("epcis."),
             "event_time": row.payload["event"]["eventTime"],
             "received_at": epcis.time_iso(receipt.received_at) if receipt is not None else None,
             "capture_id": receipt.capture_id if receipt is not None else None}
            for row, receipt in rows
        ],
    }


def export_document(db: Session, user: User, ids: list[int]) -> dict:
    rows = _scope(db, user).filter(DomainEvent.id.in_(ids)) \
        .order_by(DomainEvent.occurred_at, DomainEvent.id).all()
    if len(rows) != len(set(ids)):
        raise NotFoundError("برخی رویدادهای EPCIS در محدودهٔ دسترسی شما نیستند.")
    return epcis.document([row.payload["event"] for row in rows])


def receive(db: Session, user: User, events: list[dict]) -> dict:
    by_id = {}
    for event in events:
        event_id = event.get("eventID")
        if not isinstance(event_id, str) or len(event_id) != 45 or event_id in by_id:
            raise ConflictError("شناسه‌های رویداد EPCIS باید معتبر و در هر سند یکتا باشند.")
        by_id[event_id] = event
    rows = _scope(db, user).filter(DomainEvent.payload["event"]["eventID"].as_string().in_(by_id)) \
        .order_by(DomainEvent.id).with_for_update().all()
    if len(rows) != len(by_id):
        raise NotFoundError("برخی رویدادهای EPCIS در محدودهٔ دسترسی شما نیستند.")
    if any(row.payload["event"] != by_id[row.payload["event"]["eventID"]] for row in rows):
        raise ConflictError("محتوای سند با رویداد ثبت‌شده در پسینه هم‌خوانی ندارد.")

    ids = [row.id for row in rows]
    received_ids = set(db.scalars(db.query(EpcisReceipt.event_id).filter(EpcisReceipt.event_id.in_(ids)).statement))
    new_ids = [id_ for id_ in ids if id_ not in received_ids]
    capture_id = str(uuid4())
    received_at = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add_all([
        EpcisReceipt(event_id=id_, capture_id=capture_id, received_at=received_at, organization_id=user.organization_id)
        for id_ in new_ids
    ])
    db.commit()
    return {"received": len(new_ids), "duplicates": len(received_ids)}
