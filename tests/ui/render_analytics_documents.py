"""Render the real SPA responses for the offline GA4 Playwright checks."""

import json
import os
import sys
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi.testclient import TestClient


def render(index_html: str) -> dict:
    with TemporaryDirectory() as dist:
        Path(dist, "index.html").write_text(index_html, encoding="utf-8")
        os.environ.update(
            FRONTEND_DIST=dist, APP_ENV="testing", VITE_GA_ENABLED="true",
            VITE_GA_MEASUREMENT_ID="G-TEST123456", PUBLIC_ORGANIZATION_REQUESTS_ENABLED="true",
        )
        from app import main

        with TestClient(main.app, base_url=main.SITE_ORIGIN) as client:
            def document(url: str) -> dict:
                response = client.get(url)
                response.raise_for_status()
                return {"body": response.text, "headers": dict(response.headers)}

            def documents() -> dict:
                return {path: document(path) for path in (
                    *main.PUBLIC_PAGES, "/app", "/app/login", "/app/forgot-password", "/app/orders", "/app/driver",
                    "/app/platform", "/app/inventory", "/app/d/synthetic-private-demo", "/request", "/track",
                    "/track/synthetic-private-code", "/rate/synthetic-private-code", "/join/synthetic-private-code",
                    "/support/synthetic-private-code",
                )}

            main._PRODUCTION = True
            data = {"production": documents(), "preview": {"/": document("https://preview.invalid/")}}
            main._PRODUCTION = False
            data["development"] = {"/": document("/")}
            main._PRODUCTION = True
            for mode, flag, measurement in (
                ("disabled", "false", "G-TEST123456"), ("missing", "true", ""), ("invalid", "true", "GTM-INVALID"),
            ):
                os.environ.update(VITE_GA_ENABLED=flag, VITE_GA_MEASUREMENT_ID=measurement)
                data[mode] = {"/": document("/")}
            data["requestOptions"] = client.get("/organization-requests/form-options").json()
            cities = client.get("/geo/cities", params={"province": "قزوین"})
            cities.raise_for_status()
            data["requestCities"] = cities.json()
            return data


if __name__ == "__main__":
    # Keep FastAPI's request logs visible without mixing them into the JSON fixture.
    with redirect_stdout(sys.stderr):
        documents = render(sys.stdin.buffer.read().decode("utf-8"))
    print(json.dumps(documents))
