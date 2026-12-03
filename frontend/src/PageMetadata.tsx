import { useLayoutEffect } from "react";
import { useLocation } from "react-router-dom";
import site from "../site-metadata.json";

const publicPages: Record<string, { title: string; description: string } | undefined> = site.publicPages;
const operationalTitles: Record<string, string | undefined> = site.operationalTitles;

/** Match the server's metadata after navigating within the React document. */
export function PageMetadata() {
  const { pathname } = useLocation();

  useLayoutEffect(() => {
    const path = pathname.replace(/\/+$/, "") || "/";
    const page = publicPages[path];
    document.head.querySelectorAll("[data-page-meta]").forEach(node => node.remove());
    const head = document.createDocumentFragment();
    const meta = (attribute: "name" | "property", name: string, content: string) => {
      const element = document.createElement("meta");
      element.setAttribute(attribute, name);
      element.content = content;
      element.setAttribute("data-page-meta", "");
      head.append(element);
    };

    if (page) {
      const canonical = site.origin + path;
      document.title = page.title;
      const link = document.createElement("link");
      link.rel = "canonical";
      link.href = canonical;
      link.setAttribute("data-page-meta", "");
      head.append(link);
      meta("name", "description", page.description);
      meta("property", "og:type", "website");
      meta("property", "og:site_name", site.brand);
      meta("property", "og:locale", "fa_IR");
      meta("property", "og:title", page.title);
      meta("property", "og:description", page.description);
      meta("property", "og:url", canonical);
      meta("property", "og:image", `${site.origin}/og.png`);
      meta("property", "og:image:width", "1200");
      meta("property", "og:image:height", "630");
      meta("name", "twitter:card", "summary_large_image");
    } else {
      const parts = path.split("/");
      const section = parts.slice(0, 2).join("/");
      const prefix = section === "/app" ? parts.slice(0, 3).join("/") : section;
      const title = operationalTitles[prefix] ?? operationalTitles[section];
      document.title = title ? `${title} — ${site.brand}` : site.brand;
      meta("name", "robots", "noindex, nofollow");
    }

    document.head.append(head);
  }, [pathname]);

  return null;
}
