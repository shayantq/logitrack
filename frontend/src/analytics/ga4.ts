import { BRAND } from "@/brand";
import { ALL_FAQ } from "@/pages/public/content/faq";
import { PRICING_FAQ } from "@/pages/public/content/pricing";
import {
  analyticsConfig, campaignFields, campaignParams, marketingAnchor, marketingPage, safeReferrer, SITE_ORIGIN,
  stripUnapprovedUrlParts,
} from "./config";
import { consentAllowsAnalytics, GA_COOKIE_PREFIX, GA_SCRIPT_ID, setTagDisabled } from "./consent";

const scrollThresholds = [25, 50, 75, 90] as const;
const engagementThresholds = [15, 45] as const;
const faqIds = new Set([...ALL_FAQ, ...PRICING_FAQ].map(item => item.id));
const ctaIds = ["pricing", "request_access"] as const;
const contactChannels = new Map<string, "email" | "phone">([
  [`mailto:${BRAND.supportEmail}`, "email"],
  [`tel:${BRAND.phone}`, "phone"],
]);

interface Events {
  page_view: Record<string, never>;
  pricing_view: Record<string, never>;
  feature_view: { feature_id: "overview" };
  cta_click: { cta_id: typeof ctaIds[number] };
  contact_click: { contact_channel: "email" | "phone" };
  navigation_click: { destination: string };
  faq_expand: { faq_id: string };
  scroll_depth: { scroll_percent: typeof scrollThresholds[number] };
  engagement_milestone: { active_seconds: typeof engagementThresholds[number] };
}

type EventName = keyof Events;
type Fields = Record<string, string | number | boolean>;
type Command = ["consent", "default", Fields] | ["js", Date] | ["set", Fields]
  | ["config", string, Fields] | ["event", EventName, Fields];
type GoogleWindow = Window & { dataLayer?: IArguments[]; gtag?: (...command: Command) => void };
type View = { path: string; fields: Fields; events: Set<string>; clicks: Map<string, number>; stop?: () => void };

const google = window as GoogleWindow;
let tagState: "idle" | "loading" | "ready" | "failed" = "idle";
let view: View | undefined;
let pending: [EventName, Fields][] = [];

function maySend() {
  return analyticsConfig?.document === "marketing" && window.location.origin === SITE_ORIGIN
    && Boolean(marketingPage(window.location.pathname)) && consentAllowsAnalytics();
}

function startTag(fields: Fields) {
  if (tagState === "loading" || tagState === "ready") return true;
  if (!analyticsConfig || tagState === "failed" || !maySend()) return false;
  if (google.gtag || google.dataLayer || document.getElementById(GA_SCRIPT_ID)) {
    tagState = "failed";
    return false;
  }

  const { measurementId } = analyticsConfig;
  tagState = "loading";
  setTagDisabled(measurementId, false);
  const layer: IArguments[] = [];
  google.dataLayer = layer;
  // The Google tag consumes the arguments objects of the official gtag command queue.
  const gtag = function (..._command: Command) { layer.push(arguments); };
  google.gtag = gtag;
  gtag("consent", "default", {
    analytics_storage: "granted", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied",
  });
  gtag("set", { ads_data_redaction: true, url_passthrough: false, ...fields });
  gtag("js", new Date());
  gtag("config", measurementId, {
    send_page_view: false, allow_google_signals: false, allow_ad_personalization_signals: false,
    cookie_domain: "none", cookie_prefix: GA_COOKIE_PREFIX, cookie_flags: "SameSite=Lax;Secure",
    cookie_expires: 90 * 24 * 60 * 60, cookie_update: false,
  });

  const script = document.createElement("script");
  script.id = GA_SCRIPT_ID;
  script.async = true;
  script.referrerPolicy = "no-referrer";
  script.src = `https://www.googletagmanager.com/gtag/js?id=${measurementId}`;
  const failed = () => {
    window.clearTimeout(timeout);
    tagState = "failed";
    pending = [];
    setTagDisabled(measurementId, true);
    script.remove();
    stopTracking();
  };
  const timeout = window.setTimeout(failed, 10_000);
  script.addEventListener("error", failed, { once: true });
  script.addEventListener("load", () => {
    window.clearTimeout(timeout);
    if (tagState !== "loading" || !maySend()) return failed();
    tagState = "ready";
    for (const [name, payload] of pending) gtag("event", name, payload);
    pending = [];
  }, { once: true });
  document.head.append(script);
  return true;
}

function emit<Name extends EventName>(name: Name, params: Events[Name], interaction = false) {
  if (!analyticsConfig || !view || tagState === "failed" || !maySend()
      || marketingPage(window.location.pathname)?.path !== view.path) return;

  const key = `${name}:${Object.values(params).join("/")}`;
  if (interaction) {
    const now = performance.now();
    if (now - (view.clicks.get(key) ?? -Infinity) < 750) return;
    view.clicks.set(key, now);
  } else {
    if (view.events.has(key)) return;
    view.events.add(key);
  }
  const payload = { ...view.fields, ...params, send_to: analyticsConfig.measurementId };
  if (tagState === "ready") google.gtag?.("event", name, payload);
  else if (pending.length < 50) pending.push([name, payload]);
}

function clicked(event: MouseEvent) {
  if (!event.isTrusted || event.button !== 0 || !(event.target instanceof Element)) return;
  const target = event.target.closest<HTMLElement>("a, button");
  if (!target || target.matches(":disabled, [aria-disabled=true]")) return;

  const faq = target.dataset.gaFaq;
  if (faq && faqIds.has(faq) && target.getAttribute("aria-expanded") === "false") {
    const clickedView = view;
    requestAnimationFrame(() => {
      if (view === clickedView && target.getAttribute("aria-expanded") === "true") emit("faq_expand", { faq_id: faq });
    });
    return;
  }
  if (!(target instanceof HTMLAnchorElement)) return;

  const channel = contactChannels.get(target.getAttribute("href") ?? "");
  if (channel) return emit("contact_click", { contact_channel: channel }, true);

  const url = new URL(target.href, SITE_ORIGIN);
  if (url.origin !== SITE_ORIGIN) return;
  const cta = ctaIds.find(id => id === target.dataset.gaCta);
  if ((cta === "pricing" && url.pathname === "/pricing") || (cta === "request_access" && url.pathname === "/request")) {
    return emit("cta_click", { cta_id: cta }, true);
  }
  if (target.closest("[data-ga-navigation]")) {
    const page = marketingPage(url.pathname);
    if (page) {
      emit("navigation_click", { destination: page.path + marketingAnchor(page.path, url.hash) }, true);
    }
  }
}

function observeView() {
  const listeners = new AbortController();
  const options = { passive: true, signal: listeners.signal };
  let frame = 0;
  let lastActivity: number | undefined;
  let lastTick = performance.now();
  let activeMilliseconds = 0;
  const activity = (event: Event) => { if (event.isTrusted) lastActivity = performance.now(); };

  window.addEventListener("scroll", () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const height = document.documentElement.scrollHeight - window.innerHeight;
      if (height <= 0 || document.hidden) return;
      const progress = 100 * window.scrollY / height;
      for (const threshold of scrollThresholds) {
        if (progress >= threshold) emit("scroll_depth", { scroll_percent: threshold });
      }
    });
  }, options);
  window.addEventListener("wheel", activity, options);
  window.addEventListener("pointerdown", activity, options);
  window.addEventListener("keydown", activity, options);
  document.addEventListener("click", clicked, { capture: true, ...options });
  document.addEventListener("visibilitychange", () => {
    lastTick = performance.now();
    if (document.hidden) lastActivity = undefined;
  }, options);
  window.addEventListener("blur", () => { lastActivity = undefined; }, options);

  const timer = window.setInterval(() => {
    const now = performance.now();
    const elapsed = Math.min(now - lastTick, 1000);
    lastTick = now;
    if (document.hidden || !document.hasFocus() || lastActivity === undefined || now - lastActivity > 30_000) return;
    activeMilliseconds += elapsed;
    for (const threshold of engagementThresholds) {
      if (activeMilliseconds >= threshold * 1000) emit("engagement_milestone", { active_seconds: threshold });
    }
  }, 1000);

  return () => {
    listeners.abort();
    window.clearInterval(timer);
    cancelAnimationFrame(frame);
  };
}

export function viewPage(pathname: string, entryCampaign: string) {
  if (!maySend() || tagState === "failed") return;
  const page = marketingPage(pathname);
  if (!page || page.path !== marketingPage(window.location.pathname)?.path || view?.path === page.path) return;

  const referrer = view ? SITE_ORIGIN + view.path : safeReferrer(document.referrer);
  view?.stop?.();
  const url = new URL(window.location.href);
  const currentCampaign = stripUnapprovedUrlParts(url, page.path);
  // Keep the address bar free of unapproved query parameters and fragments before loading the tag.
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
  const campaign = currentCampaign.size ? currentCampaign : campaignParams(entryCampaign);
  const location = new URL(page.path, SITE_ORIGIN);
  location.search = campaign.toString();
  const fields: Fields = {
    page_location: location.href, page_path: page.path, page_title: page.title, page_referrer: referrer,
    ...campaignFields(campaign),
  };
  view = { path: page.path, fields, events: new Set(), clicks: new Map() };
  if (!startTag(fields)) return stopTracking();
  google.gtag?.("set", fields);
  emit("page_view", {});
  if (page.path === "/pricing") emit("pricing_view", {});
  if (page.path === "/features") emit("feature_view", { feature_id: "overview" });
  view.stop = observeView();
}

export function stopTracking() {
  view?.stop?.();
  view = undefined;
  pending = [];
}
