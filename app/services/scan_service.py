"""
شناسایی هر بارکد/QR اسکن‌شده (فصل ۲۷): کالا (بارکد یا کد کالا)، محل، بسته (LPN)، سفارش، فهرست برداشت، رسید،
سفارش انتقال، انبارگردانی، سند انبار و بچ — تا اسکنر موبایل یا دستی کاربر را مستقیم به همان مورد ببرد.
لینک رهگیری عمومی (…/track/LT-…) هم پذیرفته می‌شود. فقط داده‌های سازمان خود کاربر جست‌وجو می‌شود.
"""
from __future__ import annotations

from sqlalchemy import func
from sqlalchemy.orm import Session

from app.models import (
    InboundReceipt, Location, Order, Package, PickList, Product, StockBalance, StockDocument, Stocktake, TransferOrder, User,
    Warehouse,
)
from app.services import gs1_service, location_service, order_access
from app.services.exceptions import ConflictError, NotFoundError


def _clean(raw: str) -> str:
    value = (raw or "").strip()
    if "/track/" in value:
        value = value.rsplit("/track/", 1)[1].split("?")[0].strip("/")
    return value


def _package(db: Session, user: User, match) -> dict | None:
    query = order_access.restrict(db.query(Package, Order.tracking_code).join(Order, Order.id == Package.order_id), user)
    query = query.filter(match)
    hit = query.first()
    if hit is None:
        return None
    package, tracking_code = hit
    return {
        "kind": "package", "id": package.id, "code": package.code, "title": f"بسته {package.code}",
        "subtitle": f"سفارش {tracking_code}", "path": f"/app/shipping?order={package.order_id}&package={package.id}",
        "sscc": package.sscc, "sscc_test": gs1_service.is_test_sscc(package.sscc),
    }


def resolve(db: Session, user: User, raw: str) -> dict:
    location_service.ensure_staff(user)
    value = _clean(raw)
    if not value:
        raise ConflictError("کد اسکن‌شده خالی است.")
    upper = value.upper()
    manager_wh = location_service.scope_warehouse(user, None)

    sscc, explicit = gs1_service.parse_scan(value)
    if sscc:
        hit = _package(db, user, Package.sscc == sscc)
        if hit is not None:
            return hit
        if explicit:
            raise NotFoundError("بسته‌ای با این شناسهٔ SSCC در انبار شما یافت نشد.")

    product = db.query(Product).filter((func.upper(Product.barcode) == upper) | (func.upper(Product.sku) == upper)).first()
    if product is not None:
        return {"kind": "product", "id": product.id, "code": product.sku, "title": product.name,
                "subtitle": f"کد کالا {product.sku}" + (f" — بارکد {product.barcode}" if product.barcode else ""),
                "path": f"/app/stock-card?product={product.id}"}
    loc_query = db.query(Location).filter((func.upper(Location.barcode) == upper) | (func.upper(Location.code) == upper))
    if manager_wh:
        loc_query = loc_query.filter(Location.warehouse_id == manager_wh)
    location = loc_query.first()
    if location is not None:
        warehouse = db.get(Warehouse, location.warehouse_id)
        return {"kind": "location", "id": location.id, "code": location.code, "title": f"محل {location.code}",
                "subtitle": warehouse.name if warehouse else None,
                "path": f"/app/locations?warehouse={location.warehouse_id}&location={location.id}"}
    package = _package(db, user, func.upper(Package.code) == upper)
    if package is not None:
        return package
    order = order_access.orders(db, user).filter(func.upper(Order.tracking_code) == upper).first()
    if order is not None:
        return {"kind": "order", "id": order.id, "code": order.tracking_code, "title": f"سفارش {order.tracking_code}",
                "subtitle": order.destination_city, "path": f"/app/orders?q={order.tracking_code}"}
    for model, kind, label, path in (
        (PickList, "pick_list", "فهرست برداشت", "/app/picking"),
        (InboundReceipt, "receipt", "رسید", "/app/receipts"),
        (TransferOrder, "transfer", "سفارش انتقال", "/app/transfers"),
        (StockDocument, "document", "سند انبار", "/app/documents"),
    ):
        query = db.query(model).filter(func.upper(model.code) == upper)
        if manager_wh is not None and model in (PickList, StockDocument):
            query = query.filter(model.warehouse_id == manager_wh)
        row = query.first()
        if row is not None:
            return {"kind": kind, "id": row.id, "code": row.code, "title": f"{label} {row.code}", "subtitle": None,
                    "path": f"{path}?code={row.code}"}
    stocktake = db.query(Stocktake).filter(func.upper(Stocktake.code) == upper).first()
    if stocktake is not None:
        return {"kind": "stocktake", "id": stocktake.id, "code": stocktake.code, "title": stocktake.title or stocktake.code,
                "subtitle": None, "path": f"/app/stocktakes/{stocktake.id}"}
    lot = db.query(StockBalance).filter(func.upper(StockBalance.lot_number) == upper, StockBalance.quantity > 0).first()
    if lot is not None:
        product = db.get(Product, lot.product_id)
        return {"kind": "lot", "id": lot.product_id, "code": lot.lot_number, "title": f"بچ {lot.lot_number}",
                "subtitle": product.name if product else None, "path": f"/app/stock-card?product={lot.product_id}"}
    raise NotFoundError("کد اسکن‌شده در داده‌های قابل دسترسی شما پیدا نشد.")
