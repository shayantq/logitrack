"""Organization and origin-warehouse visibility for authenticated order access."""

from sqlalchemy import false
from sqlalchemy.orm import Query, Session

from app.models import Order, RoleEnum, User
from app.services.exceptions import NotFoundError


WAREHOUSE_ROLES = (RoleEnum.WAREHOUSE_MANAGER, RoleEnum.WAREHOUSE_OPERATOR)


def restrict(query: Query, user: User) -> Query:
    query = query.filter(Order.organization_id == user.organization_id)
    if user.role in WAREHOUSE_ROLES:
        # A missing assignment must never match legacy orders without an origin.
        return query.filter(Order.warehouse_id == user.warehouse_id if user.warehouse_id is not None else false())
    if user.role != RoleEnum.ORG_ADMIN:
        return query.filter(Order.warehouse_id.is_not(None))
    return query


def orders(db: Session, user: User) -> Query:
    return restrict(db.query(Order), user)


def ids(db: Session, user: User) -> Query:
    return orders(db, user).with_entities(Order.id)


def get(db: Session, user: User, order_id: int, *, for_update: bool = False) -> Order:
    query = orders(db, user).filter(Order.id == order_id)
    if for_update:
        query = query.populate_existing().with_for_update(of=Order)
    order = query.first()
    if order is None:
        raise NotFoundError("سفارش مورد نظر یافت نشد.")
    return order
