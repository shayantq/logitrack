from html.parser import HTMLParser
from pathlib import Path
from urllib.robotparser import RobotFileParser
from xml.etree import ElementTree

import pytest
from fastapi.testclient import TestClient

from app import main


ORIGIN = "https://passineh.ir"
PUBLIC_PAGES = (
    "/", "/features", "/pricing", "/about", "/solutions", "/industries", "/integrations",
    "/security", "/guide", "/faq", "/terms", "/privacy",
)
OPERATIONAL_PAGES = (
    "/app", "/app/login", "/app/orders", "/app/d/sample-demo-code", "/track",
    "/track/sample-tracking-code", "/join/sample-invite-code", "/rate/sample-rating-code",
    "/support/sample-support-code", "/request",
)


class DocumentHead(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.in_head = False
        self.in_title = False
        self.titles = []
        self.meta = {}
        self.canonicals = []
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == "head":
            self.in_head = True
        if not self.in_head:
            return
        if tag == "title":
            self.in_title = True
            self.titles.append("")
        if tag == "meta":
            key = values.get("name") or values.get("property")
            if key:
                self.meta.setdefault(key, []).append(values.get("content", ""))
        if tag == "link" and values.get("rel") == "canonical":
            self.canonicals.append(values.get("href"))

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False
        if tag == "head":
            self.in_head = False

    def handle_data(self, data):
        if self.in_title:
            self.titles[-1] += data


@pytest.fixture
def site_client(monkeypatch):
    source = Path(__file__).resolve().parents[2] / "frontend" / "index.html"
    monkeypatch.setattr(main, "SPA_INDEX", source)
    with TestClient(main.app) as client:
        yield client


def test_public_pages_have_distinct_metadata_in_initial_html(site_client):
    titles = set()
    descriptions = set()
    for path in PUBLIC_PAGES:
        response = site_client.get(path, params={"utm_source": "example"}, headers={"Host": "preview.local"})
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/html")
        assert "no-cache" in response.headers["cache-control"]
        head = DocumentHead(response.text)
        [title] = head.titles
        [description] = head.meta["description"]
        assert "پسینه" in title and title not in titles
        assert description.strip() and description not in descriptions
        assert head.canonicals == [ORIGIN + path]
        assert head.meta["og:url"] == head.canonicals
        assert head.meta["og:title"] == [title]
        assert head.meta["og:description"] == [description]
        assert head.meta["og:image"] == [ORIGIN + "/og.png"]
        assert "noindex" not in response.headers.get("x-robots-tag", "").lower()
        assert not any("noindex" in value.lower() for value in head.meta.get("robots", []))
        if path == "/pricing":
            assert "به‌زودی" in description
        titles.add(title)
        descriptions.add(description)


def test_sitemap_and_robots_identify_only_the_public_site_urls(site_client):
    response = site_client.get("/sitemap.xml", headers={"Host": "preview.local"})
    assert response.status_code == 200
    assert "xml" in response.headers["content-type"]
    namespace = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9"}
    root = ElementTree.fromstring(response.content)
    urls = [node.text for node in root.findall("s:url/s:loc", namespace)]
    assert sorted(urls) == sorted(ORIGIN + path for path in PUBLIC_PAGES)

    robots = site_client.get("/robots.txt")
    assert robots.status_code == 200
    assert robots.headers["content-type"].startswith("text/plain")
    rules = RobotFileParser()
    rules.parse(robots.text.splitlines())
    assert rules.site_maps() == [f"{ORIGIN}/sitemap.xml"]
    # Crawlers need to read these HTML responses to see the noindex directive.
    assert all(rules.can_fetch("Googlebot", ORIGIN + path) for path in OPERATIONAL_PAGES)


@pytest.mark.parametrize("path", OPERATIONAL_PAGES)
def test_operational_pages_deliver_spa_with_noindex_without_exposing_link_values(site_client, path):
    response = site_client.get(path, params={"token": "sample-query-token"})
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["cache-control"] == "no-store"
    assert '<div id="root"></div>' in response.text
    head = DocumentHead(response.text)
    assert "noindex" in response.headers["x-robots-tag"].lower()
    assert any("noindex" in value.lower() for value in head.meta["robots"])
    assert not head.canonicals
    assert "og:url" not in head.meta
    assert "sample-" not in response.text
    assert "sample-" not in str(response.headers)


def test_spa_metadata_preserves_theme_bootstrap_and_leaves_json_endpoints_alone(site_client, monkeypatch):
    source = main.SPA_INDEX.read_text(encoding="utf-8")
    original_script = source.split("<script>", 1)[1].split("</script>", 1)[0]
    page = site_client.get("/features")
    assert f"<script>{original_script}</script>" in page.text
    assert '<div id="root"></div>' in page.text
    assert '<script type="module" src="/src/main.tsx"></script>' in page.text
    csp = page.headers["content-security-policy"]
    scripts = next(directive for directive in csp.split("; ") if directive.startswith("script-src "))
    assert "'unsafe-inline'" not in scripts

    monkeypatch.setenv("PUBLIC_ORGANIZATION_REQUESTS_ENABLED", "false")
    options = site_client.get("/organization-requests/form-options")
    assert options.status_code == 200
    assert options.json()["accepting_requests"] is False
    assert site_client.get("/unknown-marketing-page").status_code == 404
