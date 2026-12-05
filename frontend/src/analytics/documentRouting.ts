import { marketingPage, SITE_ORIGIN, stripUnapprovedUrlParts, type AnalyticsDocument } from "./config";
import { consentAllowsAnalytics } from "./consent";

/** Use BrowserRouter's window option to keep sensitive URLs out of a marketing document's history. */
export function documentRoutingWindow(win: Window, document: AnalyticsDocument): Window {
  const history = new Proxy(win.history, {
    get(target, key) {
      if (key === "pushState" || key === "replaceState") {
        return (state: unknown, title: string, href?: string | URL | null) => {
          if (href == null) return target[key](state, title);
          const next = new URL(href, win.location.href);
          const page = next.origin === SITE_ORIGIN ? marketingPage(next.pathname) : null;
          if (Boolean(page) !== (document === "marketing")) {
            return key === "pushState" ? win.location.assign(next.href) : win.location.replace(next.href);
          }
          if (page && consentAllowsAnalytics()) stripUnapprovedUrlParts(next, page.path);
          return target[key](state, title, next.href);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(win, {
    get(target, key) {
      if (key === "history") return history;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
