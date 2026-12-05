import site from "../../site-metadata.json";

export const SITE_ORIGIN = site.origin;
export const CAMPAIGN_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "utm_id"] as const;
type CampaignKey = typeof CAMPAIGN_KEYS[number];
type ApprovedCampaignValues = Record<CampaignKey, readonly string[]>;
const pages: Record<string, { title: string } | undefined> = site.publicPages;
const trackedPaths = new Set(site.analyticsPages);
const homeAnchors = new Set(["#hero", "#problem", "#inventory", "#product", "#how", "#trust", "#faq"]);
const allowedReferrers = new Set([
  "google.com", "www.google.com", "www.google.co.uk", "www.google.de", "www.google.ae",
  "bing.com", "www.bing.com", "search.yahoo.com", "duckduckgo.com",
  "linkedin.com", "www.linkedin.com", "lnkd.in", "instagram.com", "www.instagram.com",
  "l.instagram.com", "facebook.com", "www.facebook.com", "l.facebook.com", "lm.facebook.com",
  "x.com", "t.co", "t.me", "telegram.me", "youtube.com", "www.youtube.com", "aparat.com", "www.aparat.com",
]);

export type AnalyticsDocument = "marketing" | "application";

export function getAnalyticsConfig(
  env: { PROD?: boolean; VITE_GA_ENABLED?: string; VITE_GA_MEASUREMENT_ID?: string },
  origin: string,
  document: string | undefined,
): { measurementId: string; document: AnalyticsDocument } | null {
  const measurementId = env.VITE_GA_MEASUREMENT_ID ?? "";
  if (env.PROD !== true || env.VITE_GA_ENABLED !== "true" || origin !== SITE_ORIGIN || !/^G-[A-Z0-9]{10}$/.test(measurementId)) return null;
  if (document !== "marketing" && document !== "application") return null;
  return { measurementId, document };
}

export const analyticsConfig = typeof window === "undefined" ? null : getAnalyticsConfig({
  PROD: import.meta.env.PROD,
  VITE_GA_ENABLED: import.meta.env.VITE_GA_ENABLED,
  VITE_GA_MEASUREMENT_ID: import.meta.env.VITE_GA_MEASUREMENT_ID,
}, window.location.origin, document.documentElement.dataset.gaDocument);

export function marketingPage(pathname: string) {
  const path = pathname.replace(/\/+$/, "") || "/";
  const page = trackedPaths.has(path) ? pages[path] : undefined;
  return page ? { path, title: page.title } : null;
}

export function marketingAnchor(path: string, hash: string) {
  if (hash === "#public-main") return hash;
  if (path === "/" && homeAnchors.has(hash)) return hash;
  return path === "/pricing" && hash === "#custom-plan" ? hash : "";
}

export function campaignParams(search: string, valuesByKey: ApprovedCampaignValues = site.analyticsCampaignValues) {
  const input = new URLSearchParams(search);
  const approved = new URLSearchParams();
  for (const key of CAMPAIGN_KEYS) {
    const values = input.getAll(key);
    const allowed = valuesByKey[key];
    if (values.length === 1 && /^[a-z0-9][a-z0-9_-]{0,59}$/.test(values[0]) && allowed.includes(values[0])) {
      approved.set(key, values[0]);
    }
  }
  return approved;
}

export function campaignFields(params: URLSearchParams) {
  const names: Record<CampaignKey, string> = {
    utm_source: "campaign_source", utm_medium: "campaign_medium", utm_campaign: "campaign_name",
    utm_content: "campaign_content", utm_term: "campaign_term", utm_id: "campaign_id",
  };
  return Object.fromEntries(CAMPAIGN_KEYS.flatMap(key => {
    const value = params.get(key);
    return value ? [[names[key], value]] : [];
  }));
}

export function stripUnapprovedUrlParts(url: URL, path: string) {
  const campaign = campaignParams(url.search);
  url.search = campaign.toString();
  url.hash = marketingAnchor(path, url.hash);
  return campaign;
}

export function safeReferrer(raw: string) {
  try {
    const url = new URL(raw);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return "";
    if (url.origin === SITE_ORIGIN) {
      const page = marketingPage(url.pathname);
      return page ? SITE_ORIGIN + page.path : "";
    }
    return allowedReferrers.has(url.hostname) && !url.port ? `${url.protocol}//${url.hostname}/` : "";
  } catch {
    return "";
  }
}
