"""WebAuthn as a verified second factor for platform staff."""
import os
import secrets
from dataclasses import dataclass
from datetime import timedelta
from urllib.parse import urlsplit

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from webauthn import (
    generate_authentication_options, generate_registration_options,
    verify_authentication_response, verify_registration_response,
)
from webauthn.helpers import (
    base64url_to_bytes, bytes_to_base64url, options_to_json_dict, parse_authentication_credential_json,
    parse_client_data_json, parse_registration_credential_json,
)
from webauthn.helpers.exceptions import WebAuthnException
from webauthn.helpers.structs import (
    AuthenticatorSelectionCriteria, PublicKeyCredentialDescriptor, ResidentKeyRequirement,
    UserVerificationRequirement,
)

from app.core.tenancy import set_principal
from app.models import PasskeyChallenge, PasskeyCredential, User
from app.services import audit_service, user_service
from app.services.exceptions import ConflictError, DomainError, ForbiddenError, NotFoundError

_TTL = timedelta(minutes=2)
_MAX_KEYS = 10
_REGISTRATION = "registration"
_LOGIN = "login"
_INVALID_CHALLENGE = "درخواست گذرکلید نامعتبر است یا مهلتش تمام شده. دوباره امتحان کنید."
_INVALID_ASSERTION = "تأیید گذرکلید انجام نشد. دوباره امتحان کنید یا با کد شش‌رقمی وارد شوید."


@dataclass(frozen=True)
class RelyingParty:
    origin: str
    rp_id: str


def relying_party() -> RelyingParty | None:
    raw = os.getenv("WEBAUTHN_ORIGIN", "").strip().rstrip("/")
    try:
        url = urlsplit(raw)
        host, port = url.hostname, url.port
    except ValueError:
        return None
    if not host or url.username is not None or url.path or url.query or url.fragment:
        return None
    if url.scheme != "https" and (url.scheme != "http" or host != "localhost"):
        return None
    default_port = 443 if url.scheme == "https" else 80
    origin = f"{url.scheme}://{host}" + (f":{port}" if port and port != default_port else "")
    if raw != origin:
        return None
    return RelyingParty(origin, host)


def _eligible(user: User) -> bool:
    role = getattr(user.role, "value", user.role)
    return role in user_service.PLATFORM_ROLES and user.totp_enabled_at is not None and not user.must_change_password


def _credentials(db: Session, user_id: int):
    return db.scalars(select(PasskeyCredential).where(PasskeyCredential.user_id == user_id)
                      .order_by(PasskeyCredential.id)).all()


def has_credentials(db: Session, user_id: int) -> bool:
    return db.scalar(select(PasskeyCredential.id).where(PasskeyCredential.user_id == user_id).limit(1)) is not None


def _summarize(credential: PasskeyCredential) -> dict:
    return {"id": credential.id, "name": credential.name, "created_at": credential.created_at, "last_used_at": credential.last_used_at}


def list_credentials(db: Session, user: User) -> list[dict]:
    set_principal(db, user.id, user.organization_id)
    return [_summarize(item) for item in _credentials(db, user.id)] if _eligible(user) else []


def _lock_eligible(db: Session, user: User) -> None:
    set_principal(db, user.id, user.organization_id)
    user_service.lock_account(db, user)
    if not _eligible(user):
        raise ForbiddenError("گذرکلید برای کارکنان پلتفرم با ورود دومرحله‌ای فعال در دسترس است.")


def _issue(db: Session, user: User, purpose: str, session_family: str | None = None) -> bytes:
    challenge = secrets.token_bytes(32)
    db.execute(delete(PasskeyChallenge).where(PasskeyChallenge.user_id == user.id, PasskeyChallenge.purpose == purpose))
    db.add(PasskeyChallenge(
        value=bytes_to_base64url(challenge), user_id=user.id, purpose=purpose, token_version=user.token_version,
        session_family=session_family, expires_at=user_service._now() + _TTL,
    ))
    return challenge


def _consume(db: Session, user: User, value: str, purpose: str, session_family: str | None = None) -> bytes:
    consumed = db.execute(delete(PasskeyChallenge).where(
        PasskeyChallenge.value == value, PasskeyChallenge.user_id == user.id, PasskeyChallenge.purpose == purpose,
        PasskeyChallenge.token_version == user.token_version, PasskeyChallenge.session_family == session_family,
        PasskeyChallenge.expires_at > user_service._now(),
    ).returning(PasskeyChallenge.value)).scalar_one_or_none()
    if consumed is None:
        raise DomainError(_INVALID_CHALLENGE, 401)
    return base64url_to_bytes(consumed)


def _descriptors(existing):
    return [PublicKeyCredentialDescriptor(id=credential.credential_id) for credential in existing]


def registration_options(db: Session, user: User, session_family: str, rp: RelyingParty, password: str, code: str) -> dict:
    _lock_eligible(db, user)
    existing = _credentials(db, user.id)
    if len(existing) >= _MAX_KEYS:
        raise ConflictError("سقف ده گذرکلید برای این حساب پر شده است.")
    user_service.reauthenticate_mfa(db, user, password, code, user_service._now())
    if user.passkey_handle is None:
        user.passkey_handle = secrets.token_bytes(32)
    options = generate_registration_options(
        rp_id=rp.rp_id, rp_name="پسینه", user_id=user.passkey_handle, user_name=user.username,
        user_display_name=user.full_name or user.username, challenge=_issue(db, user, _REGISTRATION, session_family),
        timeout=int(_TTL.total_seconds() * 1000), exclude_credentials=_descriptors(existing),
        authenticator_selection=AuthenticatorSelectionCriteria(
            resident_key=ResidentKeyRequirement.PREFERRED, user_verification=UserVerificationRequirement.REQUIRED,
        ),
    )
    db.commit()
    return options_to_json_dict(options)


def finish_registration(db: Session, user: User, session_family: str, rp: RelyingParty,
                        challenge: str, credential: dict, name: str) -> dict:
    _lock_eligible(db, user)
    expected = _consume(db, user, challenge, _REGISTRATION, session_family)
    try:
        submitted = parse_registration_credential_json(credential)
        if parse_client_data_json(submitted.response.client_data_json).cross_origin:
            raise WebAuthnException("Cross-origin registration")
        verified = verify_registration_response(
            credential=submitted, expected_challenge=expected, expected_origin=rp.origin,
            expected_rp_id=rp.rp_id, require_user_verification=True,
        )
    except (WebAuthnException, ValueError, TypeError):
        db.commit()
        raise ConflictError("ثبت گذرکلید تأیید نشد. دوباره شروع کنید.") from None
    item = PasskeyCredential(user_id=user.id, credential_id=verified.credential_id, public_key=verified.credential_public_key,
                             sign_count=verified.sign_count, name=name, created_at=user_service._now())
    try:
        with db.begin_nested():
            db.add(item)
            db.flush()
    except IntegrityError:
        db.commit()
        raise ConflictError("این گذرکلید از قبل ثبت شده است.") from None
    audit_service.log(db, user, "auth.passkey_added", "گذرکلید برای حساب ثبت شد", target=user)
    db.commit()
    return _summarize(item)


def login_options(db: Session, username: str, password: str, rp: RelyingParty) -> dict:
    user, _ = user_service.password_login_account(db, username, password)
    _lock_eligible(db, user)
    user_service.check_login_lock(user, user_service._now())
    existing = _credentials(db, user.id)
    if not existing:
        raise ConflictError("برای این حساب گذرکلیدی ثبت نشده. از کد شش‌رقمی استفاده کنید.")
    options = generate_authentication_options(
        rp_id=rp.rp_id, challenge=_issue(db, user, _LOGIN), timeout=int(_TTL.total_seconds() * 1000),
        allow_credentials=_descriptors(existing), user_verification=UserVerificationRequirement.REQUIRED,
    )
    db.commit()
    return options_to_json_dict(options)


def finish_login(db: Session, username: str, challenge: str, credential: dict, rp: RelyingParty) -> tuple[User, int]:
    user = user_service.login_account(db, username)
    if user is None:
        raise DomainError(_INVALID_CHALLENGE, 401)
    try:
        user_service.lock_account(db, user)
    except DomainError:
        raise DomainError(_INVALID_CHALLENGE, 401) from None
    expected = _consume(db, user, challenge, _LOGIN)
    now = user_service._now()
    user_service.check_login_lock(user, now)
    user_service.check_login_account(db, user, now)
    if not _eligible(user):
        raise DomainError(_INVALID_CHALLENGE, 401)
    try:
        submitted = parse_authentication_credential_json(credential)
        if parse_client_data_json(submitted.response.client_data_json).cross_origin:
            raise WebAuthnException("Cross-origin authentication")
        if submitted.response.user_handle is not None and submitted.response.user_handle != user.passkey_handle:
            raise WebAuthnException("Wrong user handle")
        item = db.scalar(select(PasskeyCredential).where(
            PasskeyCredential.user_id == user.id, PasskeyCredential.credential_id == submitted.raw_id,
        ))
        if item is None:
            raise WebAuthnException("Unknown credential")
        verified = verify_authentication_response(
            credential=submitted, expected_challenge=expected, expected_origin=rp.origin,
            expected_rp_id=rp.rp_id, credential_public_key=item.public_key,
            credential_current_sign_count=item.sign_count, require_user_verification=True,
        )
    except (WebAuthnException, ValueError, TypeError):
        user_service._count_failure(db, user, now)
        raise DomainError(_INVALID_ASSERTION, 401) from None
    item.sign_count, item.last_used_at = verified.new_sign_count, now
    token_version = user.token_version
    user_service.complete_login(db, user, now, summary="ورود به سامانه با گذرکلید")
    return user, token_version


def revoke(db: Session, user: User, credential_id: int, password: str, code: str) -> None:
    _lock_eligible(db, user)
    item = db.scalar(select(PasskeyCredential).where(PasskeyCredential.user_id == user.id, PasskeyCredential.id == credential_id))
    if item is None:
        raise NotFoundError("گذرکلید پیدا نشد.")
    user_service.reauthenticate_mfa(db, user, password, code, user_service._now())
    db.delete(item)
    db.execute(delete(PasskeyChallenge).where(PasskeyChallenge.user_id == user.id))
    user.token_version += 1
    audit_service.log(db, user, "auth.passkey_removed", "گذرکلید حساب حذف شد", target=user)
    db.commit()
