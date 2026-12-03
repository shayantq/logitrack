"""Issue and parse the SSCC (GS1 application identifier 00)."""
import os
import re

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.gs1_samples import SAMPLE_RANGE
from app.core.iran import latin_digits
from app.models import Organization, Package, RoleEnum, User
from app.services import audit_service, location_service
from app.services.exceptions import ConflictError, ForbiddenError, NotFoundError
from app.services.putaway_service import ScanMismatchError

_PREFIX = re.compile(r"[0-9]{4,12}")
_SSCC = re.compile(r"[0-9]{18}")


def _check_digit(body: str) -> str:
    total = sum(int(digit) * (3 if position % 2 == 0 else 1) for position, digit in enumerate(reversed(body)))
    return str((-total) % 10)


def make_sscc(prefix: str, serial: int) -> str:
    width = 16 - len(prefix)
    extension, reference = divmod(serial, 10 ** width)
    if not 0 <= extension <= 9:
        raise ConflictError("ظرفیت شماره‌گذاری SSCC این پیش‌شماره به پایان رسیده است.")
    body = f"{extension}{prefix}{reference:0{width}d}"
    return body + _check_digit(body)


def is_test_sscc(sscc: str | None) -> bool:
    return bool(sscc and sscc[1:4] == SAMPLE_RANGE)


def parse_scan(value: str) -> tuple[str | None, bool]:
    """Return a checked SSCC plus whether the scanner explicitly identified a GS1 label."""
    data = latin_digits(value).strip()
    aim = data[:3].upper() == "]C1"
    if aim:
        data = data[3:].strip()
    human_readable = data.startswith("(00)")
    explicit = aim or human_readable
    if human_readable:
        data = data[4:].strip()
    elif data.startswith("00") and len(data) == 20:
        data = data[2:]
    elif aim and not data.startswith("00"):
        return None, False
    if _SSCC.fullmatch(data) and _check_digit(data[:17]) == data[-1]:
        return data, explicit
    if explicit:
        raise ScanMismatchError("SSCC معتبر نیست؛ کد بسته باید ۱۸ رقم با رقم کنترل درست داشته باشد.")
    return None, False


def _test_mode(org: Organization) -> bool:
    return org.gs1_company_prefix is None and os.getenv("GS1_TEST_LABELS_ENABLED", "false").strip().lower() == "true"


def _organization(db: Session, user: User, *, lock: bool = False) -> Organization:
    query = db.query(Organization).filter(Organization.id == user.organization_id)
    org = (query.populate_existing().with_for_update() if lock else query).first()
    if org is None:
        raise NotFoundError("سازمان یافت نشد.")
    return org


def _settings(org: Organization) -> dict:
    return {
        "company_prefix": org.gs1_company_prefix,
        "sample_prefix": org.gs1_sample_prefix,
        "test_mode": _test_mode(org),
        "prefix_locked": org.gs1_prefix_locked,
    }


def pending_sample_notice(user: User) -> str | None:
    if user.role != RoleEnum.ORG_ADMIN or user.organization is None:
        return None
    prefix = user.organization.gs1_sample_prefix
    return prefix if user.gs1_sample_prefix_acknowledged != prefix else None


def acknowledge_sample_notice(db: Session, user: User) -> None:
    if user.role != RoleEnum.ORG_ADMIN:
        raise ForbiddenError("اطلاع‌رسانی پیش‌شمارهٔ نمونه برای ادمین سازمان است.")
    if prefix := pending_sample_notice(user):
        user.gs1_sample_prefix_acknowledged = prefix
        db.commit()


def settings(db: Session, user: User) -> dict:
    location_service.ensure_staff(user)
    return _settings(_organization(db, user))


def update_settings(db: Session, user: User, company_prefix: str | None) -> dict:
    if user.role != RoleEnum.ORG_ADMIN:
        raise ForbiddenError("فقط ادمین سازمان می‌تواند پیش‌شمارهٔ GS1 را تغییر دهد.")
    prefix = latin_digits(company_prefix).strip() if company_prefix is not None else None
    if prefix is not None and (not _PREFIX.fullmatch(prefix) or prefix.startswith(SAMPLE_RANGE)):
        raise ConflictError("پیش‌شمارهٔ رسمی GS1 باید ۴ تا ۱۲ رقم باشد. پیش‌شمارهٔ ۹۵۲ مخصوص آزمون است.")
    org = _organization(db, user, lock=True)
    if prefix == org.gs1_company_prefix:
        return _settings(org)
    if org.gs1_prefix_locked:
        raise ConflictError("این پیش‌شماره پس از صدور اولین شناسهٔ رسمی قابل تغییر نیست.")
    before = org.gs1_company_prefix
    org.gs1_company_prefix = prefix
    audit_service.log(db, user, "labels.gs1_prefix", "پیش‌شمارهٔ GS1 سازمان تغییر کرد.",
                      target_type="organization", target_id=org.id, details={"before": before, "after": prefix})
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        raise ConflictError("این پیش‌شمارهٔ GS1 قبلاً ثبت شده است.") from error
    return _settings(org)


def assign(db: Session, user: User, packages: list[Package], *, required: bool = True) -> None:
    """Allocate within the same transaction as packing, dispatch, or label print."""
    if not packages:
        return
    org = _organization(db, user, lock=True)
    demo = _test_mode(org)
    prefix = org.gs1_sample_prefix if demo else org.gs1_company_prefix
    if prefix is None:
        if not required:
            return
        raise ConflictError("برای چاپ برچسب GS1، ادمین سازمان باید پیش‌شمارهٔ رسمی را ثبت کند.")
    if not required and org.gs1_next_serial + len(packages) > 10 ** (17 - len(prefix)):
        return

    for package in packages:
        if package.sscc:
            if is_test_sscc(package.sscc) != demo:
                raise ConflictError("این بسته برچسب آزمایشی دارد. برای دریافت شناسهٔ رسمی، بسته‌بندی تازه انجام دهید.")
            continue
        package.sscc = make_sscc(prefix, org.gs1_next_serial)
        org.gs1_next_serial += 1
        if not demo:
            org.gs1_prefix_locked = True
