"""
تست‌های یکپارچگی اجرای سفارش روی PostgreSQL واقعی:
  • چند تخصیص هم‌زمان سفارش‌های معوق هرگز بیش از موجودی قابل وعده رزرو نمی‌کند
  • ثبت هم‌زمان سفارش‌های «با پذیرش معوق»: مجموع رزروها = موجودی، بقیه معوق (هیچ مقداری گم نمی‌شود)
"""
from itertools import chain, count, repeat

import pytest
from sqlalchemy import create_engine, func, text
from sqlalchemy.orm import sessionmaker

from app.core import gs1_samples
from app.core.tenancy import set_tenant
from app.models import (
    Backorder, DomainEvent, Inventory, LabelPrint, Organization, Package, PickLine, Product, RoleEnum, StockReservation, User, Vehicle,
)
from app.schemas.fulfillment import PackIn, PickIn, PickListCreate
from app.services import backorder_service, epcis_service, gs1_service, label_service, order_service, picking_service, shipping_service, stock_ledger
from app.services.exceptions import ConflictError
from tests.factories import default_warehouse, order_request
from tests.integration.conftest import TEST_DATABASE_URL
from tests.integration.test_wms_postgres import _run_parallel

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not TEST_DATABASE_URL or "postgresql" not in TEST_DATABASE_URL,
                       reason="فقط روی PostgreSQL واقعی (قفل ردیف)."),
]


@pytest.fixture()
def factory():
    engine = create_engine(TEST_DATABASE_URL, pool_size=10, max_overflow=5)
    yield sessionmaker(bind=engine, autoflush=False, autocommit=False)
    engine.dispose()


@pytest.fixture()
def shop(factory):
    db = factory()
    org = Organization(name="سازمان آزمون ارسال", slug="wms-ful-pg-org")
    db.add(org)
    db.commit()
    set_tenant(db, org.id)
    admin = User(username="wms_ful_admin", email="wms_ful@test.local", role=RoleEnum.ORG_ADMIN, hashed_password="x")
    driver = User(username="wms_ful_drv", email="wms_ful_drv@test.local", role=RoleEnum.DRIVER, hashed_password="x", city="تهران")
    product = Product(name="کالای پرتقاضا", sku="FUL-HOT", price=10, weight_kg=1)
    db.add_all([admin, driver, product])
    db.commit()
    warehouse = default_warehouse(db)
    vehicle = Vehicle(license_plate="FUL-1", type="truck", capacity_kg=100000, status="available", driver_id=driver.id, city="تهران")
    db.add(vehicle)
    inventory = stock_ledger.lock_bucket(db, product.id, warehouse.id)
    stock_ledger.record(db, inventory, 6, "receipt")
    db.commit()
    data = {"org_id": org.id, "admin_id": admin.id, "product_id": product.id, "warehouse_id": warehouse.id,
            "vehicle_id": vehicle.id}
    try:
        yield data
    finally:
        db.rollback()
        set_tenant(db, None)
        db.execute(text("SELECT set_config('pasineh.ledger_maintenance', 'on', true)"))
        db.query(Organization).filter(Organization.id == org.id).delete()
        db.commit()
        db.close()


def _session(factory, shop):
    db = factory()
    admin = db.get(User, shop["admin_id"])
    set_tenant(db, admin.organization_id)
    return db, admin


def test_concurrent_backorder_orders_never_overbook(factory, shop):
    def place(i):
        db, admin = _session(factory, shop)
        try:
            order = order_service.create_order(db, admin, order_request(shop["product_id"], shop["vehicle_id"], quantity=2,
                                                                        allow_backorder=True, mobile=f"0912000000{i}"))
            return sum(item.quantity for item in order.items)
        except ConflictError:
            return 0
        finally:
            db.close()

    reserved = _run_parallel(5, place)
    db, _ = _session(factory, shop)
    assert sum(reserved) == 6
    inventory = db.query(Inventory).filter(Inventory.product_id == shop["product_id"]).one()
    assert inventory.reserved_quantity == 6
    backordered = db.query(func.coalesce(func.sum(Backorder.quantity), 0)).scalar()
    # هر سفارشی که ثبت شد، باقی‌مانده‌اش معوق ثبت شده است (چیزی دور ریخته نشد)
    placed = sum(1 for r in reserved if r)
    assert backordered == placed * 2 - 6
    db.close()


def test_concurrent_backorder_allocation_respects_stock(factory, shop):
    db, admin = _session(factory, shop)
    order = order_service.create_order(db, admin, order_request(shop["product_id"], shop["vehicle_id"], quantity=6))
    product = db.get(Product, shop["product_id"])
    for _ in range(4):
        backorder_service.open_backorder(db, admin, order, product, 3, 10)
    db.commit()
    # موجودی تازه: ۷ عدد
    inventory = stock_ledger.lock_bucket(db, shop["product_id"], shop["warehouse_id"])
    stock_ledger.record(db, inventory, 7, "receipt")
    db.commit()
    db.close()

    def allocate(i):
        db, admin = _session(factory, shop)
        try:
            return backorder_service.allocate(db, admin)["allocated_quantity"]
        finally:
            db.close()

    results = _run_parallel(3, allocate)
    db, _ = _session(factory, shop)
    assert sum(results) == 7
    active = db.query(func.sum(StockReservation.quantity)).filter(StockReservation.reference_type == "backorder",
                                                                  StockReservation.status == "active").scalar()
    assert active == 7
    assert stock_ledger.find_mismatches(db) == []
    db.close()


def test_concurrent_replays_of_pick_scan_record_one_event(factory, shop):
    db, admin = _session(factory, shop)
    with db:
        order = order_service.create_order(db, admin, order_request(shop["product_id"], shop["vehicle_id"], quantity=6))
        pick_list = picking_service.create_pick_list(db, admin, PickListCreate(
            warehouse_id=shop["warehouse_id"], strategy="single", order_ids=[order.id]))
    [line] = pick_list["lines"]
    scan = PickIn(source_scan=pick_list["warehouse_code"], product_scan="FUL-HOT", quantity=2)
    key = "pg-pick-scan-replay"

    def pick(_):
        db, admin = _session(factory, shop)
        with db:
            return picking_service.pick(db, admin, line["id"], scan, key)["picked_quantity"]

    assert _run_parallel(4, pick) == [2, 2, 2, 2]
    db, admin = _session(factory, shop)
    with db:
        assert db.get(PickLine, line["id"]).picked_quantity == 2
        assert db.query(DomainEvent).filter_by(idempotency_key=key).one().payload["quantity"] == 2
        assert picking_service.pick(db, admin, line["id"], scan, "pg-pick-scan-second")["picked_quantity"] == 4
        assert stock_ledger.find_mismatches(db) == []


def test_concurrent_package_prints_keep_unique_labels_and_require_a_reprint_reason(factory, shop):
    db, admin = _session(factory, shop)
    ids = []
    with db:
        gs1_service.update_settings(db, admin, "0614141")
        for index in range(2):
            order = order_service.create_order(db, admin, order_request(
                shop["product_id"], quantity=1, auto_assign=False, mobile=f"0912000000{index}",
            ))
            slip = shipping_service.pack(db, admin, order.id, PackIn(packages=[{
                "length_cm": 50, "width_cm": 40, "height_cm": 25,
                "items": [{"product_id": shop["product_id"], "quantity": 1}],
            }]))
            ids.append(slip["packages"][0]["id"])

    def first_print(i):
        db, admin = _session(factory, shop)
        with db:
            try:
                document, _ = label_service.print_labels(db, admin, label_type="package", ids=[ids[i % 2]],
                                                         label_format="gs1")
                return document.startswith(b"%PDF")
            except ConflictError as error:
                assert "دلیل" in error.message
                return False

    assert sorted(_run_parallel(3, first_print)) == [False, True, True]
    db, _ = _session(factory, shop)
    with db:
        packages = db.query(Package).filter(Package.id.in_(ids)).all()
        assert {p.sscc for p in packages} == {gs1_service.make_sscc("0614141", index) for index in (1, 2)}
        assert db.query(LabelPrint).filter(LabelPrint.label_format == "gs1", LabelPrint.is_reprint.is_(False)).count() == 2
        assert db.get(Organization, shop["org_id"]).gs1_next_serial == 3


def test_concurrent_organization_creation_retries_sample_prefix_collisions(factory, monkeypatch):
    draws = chain(repeat(246802468, 4), count(246802469))
    monkeypatch.setattr(gs1_samples.secrets, "randbelow", lambda _: next(draws))

    def create(index):
        with factory() as db:
            organization = Organization(name=f"Sample prefix {index}", slug=f"gs1-prefix-test-{index}")
            db.add(organization)
            db.commit()
            return organization.gs1_sample_prefix

    assigned = _run_parallel(4, create)
    assert set(assigned) == {f"952{246802468 + index:09d}" for index in range(4)}


def test_concurrent_epcis_capture_records_each_event_once(factory, shop, monkeypatch):
    monkeypatch.setenv("GS1_TEST_LABELS_ENABLED", "true")
    db, admin = _session(factory, shop)
    with db:
        order = order_service.create_order(db, admin, order_request(shop["product_id"], auto_assign=False, quantity=1))
        slip = shipping_service.pack(db, admin, order.id, PackIn(packages=[{
            "length_cm": 50, "width_cm": 40, "height_cm": 25,
            "items": [{"product_id": shop["product_id"], "quantity": 1}],
        }]))
        row = db.query(DomainEvent).filter_by(event_type="epcis.packing", aggregate_id=slip["packages"][0]["id"]).one()
        document = epcis_service.export_document(db, admin, [row.id])

    def receive(_):
        db, admin = _session(factory, shop)
        with db:
            return epcis_service.receive(db, admin, document["epcisBody"]["eventList"])

    results = _run_parallel(4, receive)
    assert sorted(result["received"] for result in results) == [0, 0, 0, 1]
    assert sum(result["duplicates"] for result in results) == 3
