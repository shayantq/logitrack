"""Retention for the four files collected to verify a driver's identity."""
import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.core import storage
from app.models import DriverDocument, User
from app.services import audit_service

IDENTITY_KINDS = ("national_card", "selfie", "video", "driving_license")
RETENTION = timedelta(days=90)
logger = logging.getLogger("pasineh")


def available_documents(db: Session, organization_id: int, driver_id: int, now: datetime):
    return db.query(DriverDocument).filter(
        DriverDocument.organization_id == organization_id,
        DriverDocument.user_id == driver_id,
        or_(DriverDocument.expires_at.is_(None), DriverDocument.expires_at > now),
    )


def _identity_documents(db: Session, driver: User):
    return db.query(DriverDocument).filter(
        DriverDocument.organization_id == driver.organization_id,
        DriverDocument.user_id == driver.id,
        DriverDocument.kind.in_(IDENTITY_KINDS),
    )


def schedule_expiry(db: Session, driver: User, now: datetime) -> None:
    deadline = now + RETENTION
    _identity_documents(db, driver).filter(
        or_(DriverDocument.expires_at.is_(None), DriverDocument.expires_at > deadline),
    ).update({DriverDocument.expires_at: deadline})


def cancel_expiry(db: Session, driver: User, now: datetime) -> None:
    _identity_documents(db, driver).filter(DriverDocument.expires_at > now).update({DriverDocument.expires_at: None})


def remove_expired_file(db: Session, document: DriverDocument) -> None:
    directory = f"drivers/{document.organization_id}/{document.user_id}"
    if not document.file_path.startswith(f"{directory}/{document.kind}-"):
        raise storage.InvalidFileError("مسیر فایل با نوع مدرک مطابقت ندارد.")
    # A retry can finish the database work if a previous attempt already unlinked the file.
    storage.delete(document.file_path, directory=directory)
    audit_service.log(db, None, "driver.document_expired",
                      f"مدرک هویتی منقضی‌شدهٔ پروندهٔ شماره {document.user_id} حذف شد",
                      target_type="user", target_id=document.user_id, organization_id=document.organization_id,
                      details={"kind": document.kind})


def purge_expired(db: Session, now: datetime | None = None) -> dict[str, int]:
    """Remove expired files in batches and record each deletion in its organization."""
    now = now or datetime.now(timezone.utc).replace(tzinfo=None)
    result = {"deleted": 0, "retry": 0}
    last_id = 0
    while True:
        documents = db.query(DriverDocument).filter(
            DriverDocument.id > last_id, DriverDocument.kind.in_(IDENTITY_KINDS), DriverDocument.expires_at <= now,
        ).order_by(DriverDocument.id).limit(100).with_for_update(skip_locked=True).all()
        if not documents:
            return result
        last_id = documents[-1].id
        for document in documents:
            try:
                remove_expired_file(db, document)
            except (OSError, storage.InvalidFileError) as error:
                logger.warning("driver identity document cleanup needs retry (document_id=%s, error=%s)",
                               document.id, type(error).__name__)
                result["retry"] += 1
                continue
            db.delete(document)
            result["deleted"] += 1
        db.commit()
