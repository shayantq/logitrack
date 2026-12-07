"""
ورود به نسخه نمایشی خصوصی با لینک مخفی — در مستندات API دیده نمی‌شود و بدون توکن درست، مثل مسیری ناموجود 404 می‌دهد.
"""
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from app.core import demo
from app.services import session_service

router = APIRouter(prefix="/demo", include_in_schema=False)


class DemoSessionIn(BaseModel):
    token: str = Field(min_length=1, max_length=200)


@router.post("/session")
def start_session(data: DemoSessionIn, request: Request, response: Response):
    if not demo.token_matches(data.token):
        raise HTTPException(status_code=404, detail="Not Found")
    cookie, deadline = demo.new_browser_session()
    payload = demo.access_payload(deadline, cookie)
    session_service.set_refresh_cookie(request, response, cookie)
    response.headers["Cache-Control"] = "no-store"
    return {**payload, "reset_minutes": demo.RESET_MINUTES}
