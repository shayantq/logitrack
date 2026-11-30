from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Path, Request, Response
from pydantic import BaseModel, Field, StringConstraints

from app.core.rate_limit import login_failure_limiter
from app.database import db_dependency
from app.dependencies import current_user_dependency
from app.services import passkey_service, session_service
from app.services.exceptions import DomainError

router = APIRouter(prefix="/auth/passkeys", tags=["گذرکلید"])

Challenge = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{43}$")]
CredentialId = Annotated[str, StringConstraints(min_length=1, max_length=1400)]


class Reauthentication(BaseModel):
    password: str = Field(min_length=1, max_length=128)
    code: str = Field(min_length=6, max_length=12)


class LoginOptions(BaseModel):
    username: str = Field(min_length=1, max_length=128)
    password: str = Field(min_length=1, max_length=128)


class ClientData(BaseModel):
    clientDataJSON: str = Field(min_length=1, max_length=8192)


class Attestation(ClientData):
    attestationObject: str = Field(min_length=1, max_length=65536)


class Assertion(ClientData):
    authenticatorData: str = Field(min_length=1, max_length=16384)
    signature: str = Field(min_length=1, max_length=8192)
    userHandle: str | None = Field(default=None, max_length=86)


class Credential(BaseModel):
    id: CredentialId
    rawId: CredentialId
    type: Literal["public-key"]


class RegistrationCredential(Credential):
    response: Attestation


class LoginCredential(Credential):
    response: Assertion


class RegistrationFinish(BaseModel):
    challenge: Challenge
    credential: RegistrationCredential
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]


class LoginFinish(BaseModel):
    username: str = Field(min_length=1, max_length=128)
    challenge: Challenge
    credential: LoginCredential
    remember: bool = False


def _write_origin(request: Request) -> passkey_service.RelyingParty:
    rp = passkey_service.relying_party()
    if rp is None:
        raise HTTPException(404, "گذرکلید در این محیط فعال نیست.")
    if request.headers.get("origin") != rp.origin or request.headers.get("x-requested-with") != "pasineh":
        raise HTTPException(403, "درخواست از مبدأ نامعتبر است.")
    return rp


def _session_family(request: Request) -> str:
    family = getattr(request.state, "session_family", None)
    if not family:
        raise HTTPException(401, "برای مدیریت گذرکلید دوباره وارد شوید.")
    return family


def _call(operation, *args):
    try:
        return operation(*args)
    except DomainError as exc:
        raise HTTPException(exc.status_code, exc.message) from None


def _login(request: Request, operation, *args):
    ip = request.client.host if request.client else "unknown"
    if login_failure_limiter.blocked(ip):
        raise HTTPException(429, "تلاش ناموفق ورود از این شبکه زیاد بوده است؛ چند دقیقه دیگر امتحان کنید.")
    try:
        return operation(*args)
    except DomainError as exc:
        if exc.status_code == 401:
            login_failure_limiter.allow(ip)
        raise HTTPException(exc.status_code, exc.message) from None


@router.get("")
def list_my_passkeys(request: Request, user: current_user_dependency, db: db_dependency):
    rp = passkey_service.relying_party()
    available = rp is not None and str(request.base_url).rstrip("/") == rp.origin
    return {"available": available, "items": passkey_service.list_credentials(db, user) if available else []}


@router.post("/registration/options")
def registration_options(data: Reauthentication, request: Request, user: current_user_dependency, db: db_dependency):
    rp = _write_origin(request)
    return _call(passkey_service.registration_options, db, user, _session_family(request), rp, data.password, data.code)


@router.post("/registration/verify", status_code=201)
def registration_verify(data: RegistrationFinish, request: Request, user: current_user_dependency, db: db_dependency):
    rp = _write_origin(request)
    return _call(passkey_service.finish_registration, db, user, _session_family(request), rp, data.challenge,
                 data.credential.model_dump(exclude_none=True), data.name)


@router.post("/login/options")
def login_options(data: LoginOptions, request: Request, db: db_dependency):
    rp = _write_origin(request)
    return _login(request, passkey_service.login_options, db, data.username, data.password, rp)


@router.post("/login/verify")
def login_verify(data: LoginFinish, request: Request, response: Response, db: db_dependency):
    rp = _write_origin(request)
    user, version = _login(request, passkey_service.finish_login, db, data.username, data.challenge,
                           data.credential.model_dump(exclude_none=True), rp)
    issued = session_service.start(db, user, data.remember, version)
    session_service.set_cookie(request, response, issued)
    return session_service.access_payload(issued)


@router.post("/{credential_id}/revoke", status_code=204)
def revoke(data: Reauthentication, request: Request, response: Response, user: current_user_dependency,
           db: db_dependency, credential_id: int = Path(gt=0)):
    _write_origin(request)
    _session_family(request)
    _call(passkey_service.revoke, db, user, credential_id, data.password, data.code)
    session_service.clear_cookie(request, response)
