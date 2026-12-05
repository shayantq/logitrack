"""Metadata for documents and crawlers, shared with the React router."""
import json
from html import escape
from pathlib import Path
from xml.etree import ElementTree

_catalog = json.loads((Path(__file__).resolve().parents[2] / "frontend" / "site-metadata.json").read_text(encoding="utf-8"))
SITE_ORIGIN: str = _catalog["origin"]
PUBLIC_PAGES: dict[str, dict[str, str]] = _catalog["publicPages"]
ANALYTICS_PAGES = frozenset(_catalog["analyticsPages"])
_brand: str = _catalog["brand"]
_operational_titles: dict[str, str] = _catalog["operationalTitles"]
INDEX_TITLE = f"<title>{_brand}</title>"
NO_INDEX = "noindex, nofollow"


def _meta(attribute: str, name: str, content: str) -> str:
    return f'<meta {attribute}="{name}" content="{escape(content, quote=True)}" data-page-meta>'


def page_head(path: str) -> str:
    page = PUBLIC_PAGES.get(path)
    if page is None:
        parent = path.split("/", 3)
        section = "/".join(parent[:2])
        prefix = "/".join(parent[:3]) if section == "/app" else section
        title = _operational_titles.get(prefix, _operational_titles.get(section))
        return "\n    ".join((
            f"<title>{escape(f'{title} — {_brand}' if title else _brand)}</title>",
            _meta("name", "robots", NO_INDEX),
        ))

    canonical = SITE_ORIGIN + path
    title, description = page["title"], page["description"]
    return "\n    ".join((
        f"<title>{escape(title)}</title>",
        _meta("name", "description", description),
        f'<link rel="canonical" href="{escape(canonical, quote=True)}" data-page-meta>',
        _meta("property", "og:type", "website"),
        _meta("property", "og:site_name", _brand),
        _meta("property", "og:locale", "fa_IR"),
        _meta("property", "og:title", title),
        _meta("property", "og:description", description),
        _meta("property", "og:url", canonical),
        _meta("property", "og:image", SITE_ORIGIN + "/og.png"),
        _meta("property", "og:image:width", "1200"),
        _meta("property", "og:image:height", "630"),
        _meta("name", "twitter:card", "summary_large_image"),
    ))


def sitemap_xml() -> bytes:
    urlset = ElementTree.Element("urlset", xmlns="http://www.sitemaps.org/schemas/sitemap/0.9")
    for path in PUBLIC_PAGES:
        url = ElementTree.SubElement(urlset, "url")
        ElementTree.SubElement(url, "loc").text = SITE_ORIGIN + path
    return ElementTree.tostring(urlset, encoding="utf-8", xml_declaration=True)
