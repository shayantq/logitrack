import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "../../frontend/node_modules/vite/dist/node/index.js";
import { waitForPageCondition } from "./wait-for-page-condition.mjs";

const origin = "https://passineh.ir";
const measurement = process.env.PASINEH_ANALYTICS_AUDIT_ID || "G-TEST123456";
const preferenceKey = "pasineh.analytics.consent.v1";
const dist = resolve(process.argv[2] ?? "../../frontend/dist/ga-test");
const fixtures = JSON.parse(readFileSync(resolve(dist, "documents.json"), "utf8").replace(/^\uFEFF/, ""));
const site = JSON.parse(readFileSync(new URL("../../frontend/site-metadata.json", import.meta.url), "utf8"));
const fakeTag = "(" + function () {
  const layer = window.dataLayer;
  const defaults = {};
  let id;
  function collect(name, fields) {
    if (window["ga-disable-" + id]) return;
    const body = new URLSearchParams({ event: name, ...defaults, ...fields });
    body.delete("ads_data_redaction");
    body.delete("url_passthrough");
    void fetch("https://www.google-analytics.com/g/collect", {
      method: "POST", body, keepalive: true, mode: "no-cors",
    }).catch(() => {});
  }
  function command([kind, target, args]) {
    if (kind === "consent") window.__testConsent = args;
    if (kind === "set") Object.assign(defaults, target);
    if (kind === "config") {
      id = target;
      window.__testConfig = args;
      document.cookie = "pasineh_ga4_ga=synthetic; Secure; Path=/";
      if (args.send_page_view !== false) collect("page_view", {});
    }
    if (kind === "event") collect(target, args);
  }
  layer.forEach(entry => command(Array.from(entry)));
  layer.push = entry => { command(Array.from(entry)); return layer.length; };
}.toString() + ")();";

const browser = await chromium.launch({
  executablePath: process.env.PASINEH_TEST_CHROME || undefined,
  args: [
    "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND",
    "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
  ],
});
let passed = 0;
const ok = name => { passed++; console.log("OK " + name); };
const eventCount = (stats, name) => stats.events.filter(e => e.event === name).length;
const eventFields = {
  page_view: [], pricing_view: [], feature_view: ["feature_id"], cta_click: ["cta_id"],
  contact_click: ["contact_channel"], navigation_click: ["destination"], faq_expand: ["faq_id"],
  scroll_depth: ["scroll_percent"], engagement_milestone: ["active_seconds"],
};
const pageFields = [
  "event", "send_to", "page_location", "page_path", "page_referrer", "page_title",
  "campaign_source", "campaign_medium", "campaign_name", "campaign_content", "campaign_term", "campaign_id",
];
async function until(predicate, label) {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(label);
}
async function scenario(run, {
  mode = "production", choice, blocked, failed, privacySignal, mobile, acceptingRequests = false, authenticated = false,
} = {}) {
  const ctx = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    isMobile: Boolean(mobile), hasTouch: Boolean(mobile), locale: "fa-IR", reducedMotion: "reduce", serviceWorkers: "block" });
  const stats = { scripts: 0, events: [], requests: [], errors: [], sessionOrigins: [], accountReads: 0 };
  const fixtureAccount = "PrivateOnlyTenant";
  const claims = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sub: fixtureAccount })).toString("base64url");
  const accessToken = `fixture.${claims}.signature`;
  await ctx.addInitScript(({ choice, preferenceKey, privacySignal, authenticated }) => {
    // The authenticated fixture serves a reachable API in the network-isolated browser.
    if (authenticated) Object.defineProperty(navigator, "onLine", { value: true });
    window.__documentId = Math.random();
    window.__policyErrors = [];
    window.addEventListener("securitypolicyviolation", e => window.__policyErrors.push(e.blockedURI));
    if (choice && localStorage.getItem(preferenceKey) === null) localStorage.setItem(preferenceKey, choice);
    if (privacySignal === "gpc") Object.defineProperty(navigator, "globalPrivacyControl", { value: true });
    if (privacySignal === "dnt") Object.defineProperty(navigator, "doNotTrack", { value: "1" });
  }, { choice, preferenceKey, privacySignal, authenticated });
  let submits = 0;
  await ctx.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === "https://www.googletagmanager.com" && url.pathname === "/gtag/js") {
      stats.scripts++;
      stats.requests.push({ ...request.headers(), url: url.href });
      assert.equal(url.searchParams.get("id"), measurement, "The GA4 script request must match the offline fixture");
      if (blocked) return route.abort("blockedbyclient");
      return route.fulfill({ contentType: "application/javascript", body: fakeTag });
    }
    if (url.origin === "https://www.google-analytics.com" && url.pathname === "/g/collect") {
      stats.events.push(Object.fromEntries(new URLSearchParams(request.postData() ?? "")));
      stats.requests.push({ ...request.headers(), url: url.href });
      if (failed) return route.abort("failed");
      return route.fulfill({ status: 204 });
    }
    if (![origin, "https://preview.invalid"].includes(url.origin)) return route.abort("blockedbyclient");

    if (request.isNavigationRequest()) {
      const fixture = fixtures[mode]?.[url.pathname];
      return fixture ? route.fulfill({ status: 200, ...fixture }) : route.fulfill({ status: 404 });
    }
    if (url.pathname === "/organization-requests/form-options") {
      return route.fulfill({ json: { ...fixtures.requestOptions, accepting_requests: acceptingRequests } });
    }
    if (url.pathname === "/geo/cities") return route.fulfill({ json: fixtures.requestCities });
    if (url.pathname === "/organization-requests" && request.method() === "POST") {
      if (++submits === 1) return route.fulfill({ status: 422, json: { detail: "Synthetic rejected registration" } });
      return route.fulfill({ status: 201, json: { message: "Synthetic registration", tracking_code: "REQ-SYNTHETIC1" } });
    }
    if (url.pathname === "/auth/refresh") {
      stats.sessionOrigins.push(await request.headerValue("origin"));
      if (authenticated) return route.fulfill({ json: { access_token: accessToken, token_type: "bearer", expires_in: 3600 } });
      return route.fulfill({ status: 401, json: { detail: "Fixture has no authenticated session" } });
    }
    if (url.pathname === "/users/me") {
      stats.accountReads++;
      if (!authenticated || (await request.headerValue("authorization")) !== `Bearer ${accessToken}`) {
        return route.fulfill({ status: 401 });
      }
      return route.fulfill({ json: {
        id: 7001, username: fixtureAccount, full_name: fixtureAccount, email: "private-only@example.test",
        role: "org_admin", organization_id: 7002, organization_name: fixtureAccount,
        is_demo: false, permissions: [],
      } });
    }
    if (url.pathname === "/demo/session") return route.fulfill({ status: 404, json: { detail: "Synthetic invalid demo" } });
    if (url.pathname.startsWith("/public/")) return route.fulfill({ status: 404, json: { detail: "Synthetic private link" } });
    if (/^\/(?:assets\/)?[A-Za-z0-9._-]+$/.test(url.pathname)) {
      const asset = resolve(dist, url.pathname.slice(1));
      if (existsSync(asset)) return route.fulfill({ path: asset });
    }
    return route.fulfill({ status: 404 });
  });
  const page = await ctx.newPage();
  page.on("pageerror", error => stats.errors.push(error.message));
  try {
    await run({ page, ctx, stats });
    assert.deepEqual(stats.errors, [], "Analytics cannot break application rendering");
    const sent = JSON.stringify([stats.events, stats.requests]);
    assert(!sent.includes(fixtureAccount) && !sent.includes(accessToken) && !sent.includes("private-only"),
      "Private fixture account data must never reach Google");
    for (const payload of stats.events) {
      assert(Object.hasOwn(eventFields, payload.event), "Only catalogued event names may reach GA4");
      assert(Object.keys(payload).every(key => pageFields.includes(key) || eventFields[payload.event].includes(key)),
        "Only allowlisted payload fields may reach GA4");
      assert.equal(payload.send_to, measurement);
      const location = new URL(payload.page_location);
      assert.equal(location.origin, origin);
      assert.equal(location.hash, "");
      assert.equal(location.pathname, payload.page_path);
      assert(site.analyticsPages.includes(payload.page_path));
      assert.equal(payload.page_title, site.publicPages[payload.page_path].title);
    }
    for (const request of stats.requests) {
      assert(!request.referer || (new URL(request.url).pathname === "/g/collect" && request.referer === origin + "/"),
        "A Google request may carry only the canonical origin as the browser Referer");
    }
  } finally {
    await ctx.close();
  }
}

const title = page => page.getByTestId("landing").waitFor();
const visit = (page, path = "/") => page.goto(origin + path);
const assertQuiet = async (page, stats) => {
  assert.equal(await page.locator("#pasineh-ga4-tag").count(), 0);
  assert.equal(await page.evaluate(() => typeof window.gtag), "undefined");
  assert.equal(stats.scripts, 0);
  assert.equal(stats.events.length, 0);
};
const config = await createServer({
  root: fileURLToPath(new URL("../../frontend", import.meta.url)), configFile: false, appType: "custom",
  server: { middlewareMode: true, hmr: false, watch: null },
});
try {
  const { getAnalyticsConfig, CAMPAIGN_KEYS, campaignParams, campaignFields, safeReferrer } =
    await config.ssrLoadModule("/src/analytics/config.ts");
  const env = { PROD: true, VITE_GA_ENABLED: "true", VITE_GA_MEASUREMENT_ID: measurement };
  assert.deepEqual(getAnalyticsConfig(env, origin, "marketing"), { document: "marketing", measurementId: measurement });
  assert.equal(getAnalyticsConfig({ ...env, PROD: false }, origin, "marketing"), null);
  assert.equal(getAnalyticsConfig({ ...env, VITE_GA_ENABLED: "false" }, origin, "marketing"), null);
  assert.equal(getAnalyticsConfig({ ...env, VITE_GA_MEASUREMENT_ID: undefined }, origin, "marketing"), null);
  assert.equal(getAnalyticsConfig({ ...env, VITE_GA_MEASUREMENT_ID: "GTM-INVALID" }, origin, "marketing"), null);
  assert.equal(getAnalyticsConfig(env, "https://preview.invalid", "marketing"), null);
  assert.equal(getAnalyticsConfig(env, "http://passineh.ir", "marketing"), null);
  assert.equal(getAnalyticsConfig(env, origin, undefined), null);
  assert.equal(campaignParams("?utm_source=google&utm_source=bing&utm_medium=organic").toString(), "utm_medium=organic");
  const approved = Object.fromEntries(CAMPAIGN_KEYS.map(key => [key, [key + "-approved"]]));
  const allSix = new URLSearchParams(CAMPAIGN_KEYS.map(key => [key, approved[key][0]]));
  assert.equal(campaignParams(allSix.toString() + "&name=private", approved).toString(), allSix.toString());
  assert.deepEqual(campaignFields(allSix), {
    campaign_source: "utm_source-approved", campaign_medium: "utm_medium-approved",
    campaign_name: "utm_campaign-approved", campaign_content: "utm_content-approved",
    campaign_term: "utm_term-approved", campaign_id: "utm_id-approved",
  });
  assert.equal(safeReferrer(origin + "/track/private-code"), "");
  assert.equal(safeReferrer("https://customer.example.net/private-code"), "");
  ok("Frontend configuration, duplicate campaigns, and referrer sanitization");
} finally {
  await config.close();
}

try {
  for (const mode of ["disabled", "development", "missing", "invalid", "preview"]) {
    await scenario(async ({ page, stats }) => {
      await page.goto(mode === "preview" ? "https://preview.invalid/" : origin);
      await title(page);
      assert.equal(await page.getByTestId("analytics-consent").count(), 0);
      await assertQuiet(page, stats);
      ok(mode + " documents cannot initialize GA4");
    }, { mode, choice: "accepted" });
  }

  await scenario(async ({ page, stats }) => {
    await visit(page);
    await title(page);
    await assertQuiet(page, stats);
    const yes = await page.getByTestId("analytics-accept").boundingBox();
    const no = await page.getByTestId("analytics-reject").boundingBox();
    assert(yes.height >= 44 && no.height >= 44 && Math.abs(yes.width - no.width) < 1);
    await page.getByTestId("analytics-reject").click();
    await page.reload();
    await title(page);
    assert.equal(await page.getByTestId("analytics-consent").count(), 0);
    await assertQuiet(page, stats);
    ok("Explicit reject persists and both consent choices have equal reach");
  });

  await scenario(async ({ page, stats }) => {
    await visit(page);
    await title(page);
    const accept = page.getByTestId("analytics-accept");
    const reject = page.getByTestId("analytics-reject");
    assert((await accept.boundingBox()).height >= 44 && (await reject.boundingBox()).height >= 44);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await reject.focus();
    await page.keyboard.press("Enter");
    await page.getByTestId("analytics-consent").waitFor({ state: "hidden" });
    await assertQuiet(page, stats);
    ok("Persian consent fits a narrow touch screen and supports keyboard rejection");
  }, { mobile: true });

  for (const privacySignal of ["gpc", "dnt"]) {
    await scenario(async ({ page, stats }) => {
      await visit(page);
      await title(page);
      assert.equal(await page.getByTestId("analytics-consent").count(), 0);
      await assertQuiet(page, stats);
      ok(privacySignal.toUpperCase() + " overrides persisted acceptance");
    }, { choice: "accepted", privacySignal });
  }

  await scenario(async ({ page, ctx, stats }) => {
    await page.goto(origin + "/?utm_source=google&utm_medium=organic&utm_campaign=synthetic-private"
      + "&email=synthetic%40example.test&session_token=synthetic-token#synthetic-fragment",
    { referer: "https://www.google.com/search?q=synthetic-query" });
    await title(page);
    await assertQuiet(page, stats);
    await page.getByTestId("analytics-accept").click();
    await until(() => eventCount(stats, "page_view") === 1, "The first consented page view must be collected");
    assert.equal(stats.scripts, 1);
    assert.equal(stats.events[0].page_location, origin + "/?utm_source=google&utm_medium=organic");
    assert.equal(stats.events[0].page_referrer, "https://www.google.com/");
    assert.equal(stats.events[0].campaign_source, "google");
    assert.equal(stats.events[0].campaign_medium, "organic");
    assert.equal(stats.events[0].campaign_name, undefined);
    assert.equal(stats.events[0].page_path, "/");
    assert.equal(page.url(), origin + "/?utm_source=google&utm_medium=organic");
    assert.equal((await page.evaluate(() => window.__testConfig)).send_page_view, false);
    assert.equal((await page.evaluate(() => window.__testConfig)).allow_google_signals, false);
    assert.equal((await page.evaluate(() => window.__testConsent)).ad_user_data, "denied");
    const documentId = await page.evaluate(() => window.__documentId);
    await page.getByTestId("nav-pricing-landing").click();
    await page.waitForURL("**/pricing");
    await until(() => eventCount(stats, "page_view") === 2 && eventCount(stats, "pricing_view") === 1, "SPA pricing visit");
    assert.equal(await page.evaluate(() => window.__documentId), documentId);
    assert.equal(stats.scripts, 1, "StrictMode and SPA transitions share one tag");
    const pricing = stats.events.find(event => event.event === "pricing_view");
    assert.equal(pricing.campaign_source, "google");
    await page.evaluate(() => { location.hash = "custom-plan"; });
    await page.waitForURL("**/pricing#custom-plan");
    assert.equal(eventCount(stats, "page_view"), 2, "Hash-only moves are not separate views");
    assert.deepEqual(await page.evaluate(() => window.__policyErrors), []);
    assert(!JSON.stringify(stats.events).includes("synthetic"), "No secret query, fragment, or referrer content");
    await page.reload();
    await until(() => eventCount(stats, "page_view") === 3, "One page view for a new document after refresh");
    assert.equal(await page.getByTestId("analytics-consent").count(), 0);
    assert.equal(stats.scripts, 2);

    await ctx.addCookies([{ name: "unrelated_cookie", value: "kept", url: origin }]);
    await page.getByTestId("analytics-settings").click();
    const responses = page.waitForEvent("framenavigated", frame => frame === page.mainFrame());
    await page.getByTestId("analytics-reject").click();
    await responses;
    await page.getByTestId("analytics-settings").waitFor();
    assert.equal(stats.scripts, 2);
    assert.equal(eventCount(stats, "page_view"), 3);
    assert.equal(await page.evaluate(() => typeof window.gtag), "undefined");
    const cookies = await ctx.cookies(origin);
    assert(cookies.some(cookie => cookie.name === "unrelated_cookie"));
    assert(!cookies.some(cookie => cookie.name.startsWith("pasineh_ga4_")));
    ok("Consent, one tag per document, sanitized real requests, SPA navigation, refresh, withdrawal, and cookie cleanup");
  });

  await scenario(async ({ page, stats }) => {
    await visit(page);
    await title(page);
    await until(() => eventCount(stats, "page_view") === 1, "Initial marketing view");
    const marketingDocument = await page.evaluate(() => window.__documentId);
    await page.getByTestId("nav-track").click();
    await page.waitForURL("**/track");
    await page.getByTestId("track-input").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.gaDocument), "application");
    assert.notEqual(await page.evaluate(() => window.__documentId), marketingDocument);
    assert.equal(await page.evaluate(() => typeof window.gtag), "undefined");
    assert.equal(stats.scripts, 1);
    const privateDocument = await page.evaluate(() => window.__documentId);
    await page.getByRole("link", { name: "پسینه", exact: true }).click();
    await title(page);
    await until(() => eventCount(stats, "page_view") === 2, "Returning to marketing creates a fresh marketing view");
    assert.notEqual(await page.evaluate(() => window.__documentId), privateDocument);
    assert.equal(stats.scripts, 2);
    ok("Marketing and private links cross a real document boundary in both directions");
  }, { choice: "accepted" });

  await scenario(async ({ page, ctx, stats }) => {
    await visit(page);
    await title(page);
    await until(() => eventCount(stats, "page_view") === 1, "The original tab starts with consent");
    const privacy = await ctx.newPage();
    await visit(privacy, "/privacy");
    await privacy.locator("#browser").getByTestId("analytics-settings").click();
    assert.equal(await privacy.evaluate(() => typeof window.gtag), "undefined");
    const reload = page.waitForEvent("framenavigated", frame => frame === page.mainFrame());
    await privacy.getByTestId("analytics-reject").click();
    await reload;
    await title(page);
    assert.equal(await page.evaluate(() => typeof window.gtag), "undefined");
    await page.getByTestId("nav-pricing-landing").click();
    await page.waitForURL("**/pricing");
    await page.locator('[data-ga-faq="pricing-after-trial"]').click();
    assert.equal(stats.scripts, 1);
    assert.equal(eventCount(stats, "page_view"), 1);
    ok("Withdrawing from the privacy policy also disables an open marketing tab");
  }, { choice: "accepted" });

  await scenario(async ({ page, stats }) => {
    await visit(page);
    await title(page);
    await until(() => eventCount(stats, "page_view") === 1, "Consented marketing page");
    const marketingDocument = await page.evaluate(() => window.__documentId);
    const publicOptions = await page.evaluate(async () => {
      const options = await fetch("/organization-requests/form-options");
      const accountAvailable = await fetch("/users/me", { credentials: "omit" }).then(() => true, () => false);
      return { options: options.ok, accountAvailable };
    });
    assert.deepEqual(publicOptions, { options: true, accountAvailable: false });
    assert.equal(stats.accountReads, 0, "CSP blocks the account API in the marketing document");

    await page.getByRole("link", { name: "ورود", exact: true }).click();
    await page.waitForURL("**/app");
    await page.getByRole("heading", { name: /PrivateOnlyTenant/ }).waitFor();
    const applicationDocument = await page.evaluate(() => window.__documentId);
    assert.notEqual(applicationDocument, marketingDocument);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.gaDocument), "application");
    assert.equal(await page.evaluate(() => typeof window.gtag), "undefined");
    assert.equal(stats.scripts, 1);
    assert.equal(stats.accountReads, 1);

    await page.goBack();
    await title(page);
    assert.notEqual(await page.evaluate(() => window.__documentId), applicationDocument);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.gaDocument), "marketing");
    assert.equal(stats.accountReads, 1);
    assert(!stats.events.some(event => event.page_path.startsWith("/app")));
    ok("Authenticated sessions stay out of analytics, including Back to marketing");
  }, { choice: "accepted", authenticated: true });

  await scenario(async ({ page, stats }) => {
    const excluded = Object.keys(fixtures.production).filter(path =>
      /^\/(?:app|track|join|rate|support|request|privacy|terms)(?:\/|$)/.test(path) && !path.includes("/app/d/"));
    for (const path of excluded) {
      await visit(page, path);
      if (["/app", "/app/orders", "/app/driver", "/app/platform", "/app/inventory"].includes(path)) {
        await page.waitForURL("**/app/login");
      }
      assert.equal(await page.evaluate(() => document.documentElement.dataset.gaDocument), "application", path);
      await assertQuiet(page, stats);
    }
    // Keep the protected demo exchange pending to inspect the document before its intentional redirect.
    await page.route("**/demo/session", () => {}, { times: 1 });
    const demoExchange = page.waitForRequest("**/demo/session");
    await visit(page, "/app/d/synthetic-private-demo");
    await demoExchange;
    assert.equal(await page.evaluate(() => document.documentElement.dataset.gaDocument), "application");
    await assertQuiet(page, stats);
    assert(stats.sessionOrigins.length > 0);
    assert(stats.sessionOrigins.every(value => value === origin), "Analytics must preserve the same-origin anti-CSRF checks");
    ok("Authentication, admin and driver routes, tracking, token URLs and legal pages exclude the Google tag");
  }, { choice: "accepted" });

  await scenario(async ({ page, stats }) => {
    await visit(page);
    await title(page);
    await until(() => eventCount(stats, "page_view") === 1, "The marketing view is available before request entry");
    await page.getByTestId("cta-request").click();
    await page.waitForURL("**/request?plan=trial");
    await until(() => eventCount(stats, "cta_click") === 1, "The approved request CTA was captured on the marketing page");
    assert.equal(stats.events.find(e => e.event === "cta_click").cta_id, "request_access");
    const assertPrivateForm = async () => {
      assert.equal(await page.locator("#pasineh-ga4-tag").count(), 0);
      assert.equal(await page.evaluate(() => typeof window.gtag), "undefined");
      assert.equal(stats.scripts, 1);
      assert(stats.events.every(event => event.page_path === "/"));
      assert(!JSON.stringify(stats.events).includes("Synthetic"));
    };
    await page.getByTestId("req-name").fill("Synthetic Organization");
    await page.getByTestId("req-legal-name").fill("Synthetic Company");
    await page.getByTestId("req-business").getByText("فروشگاه اینترنتی").click();
    await page.getByTestId("req-national-id").fill("10001230000");
    async function choose(id, value) {
      await page.getByTestId(id).click();
      await page.locator('[role="option"][data-value="' + value + '"]').click();
    }
    await choose("req-province", "قزوین");
    await page.locator('[data-native-for="req-city"] option[value="قزوین"]').waitFor({ state: "attached" });
    await choose("req-city", "قزوین");
    await page.getByTestId("req-address").fill("Synthetic address");
    await page.getByTestId("request-next").click();
    await page.getByTestId("req-employees").getByText("۱۱ تا ۵۰").click();
    await page.getByTestId("req-volume").getByText("۱۰۰ تا ۱۰۰۰").click();
    await page.getByTestId("request-next").click();
    await page.getByTestId("req-contact-name").fill("Synthetic Person");
    await page.getByTestId("req-mobile").fill("09123456789");
    await page.getByTestId("req-email").fill("synthetic@example.test");
    await page.getByTestId("request-submit").click();
    await page.getByText("Synthetic rejected registration").waitFor();
    await assertPrivateForm();
    await page.getByTestId("request-submit").click();
    const code = page.getByTestId("request-tracking-code");
    await code.waitFor();
    assert.equal((await code.textContent()).trim(), "REQ-SYNTHETIC1");
    await assertPrivateForm();
    ok("A failed and a completed organization registration both remain outside GA4");
  }, { choice: "accepted", acceptingRequests: true });

  await scenario(async ({ page, stats }) => {
    await visit(page);
    await title(page);
    await until(() => eventCount(stats, "page_view") === 1, "CTA test initialization");
    const cta = page.locator('[data-ga-cta="pricing"]');
    await cta.evaluate(el => el.addEventListener("click", event => event.preventDefault()));
    await cta.dblclick();
    await until(() => eventCount(stats, "cta_click") === 1, "Rapid repeats produce a single CTA event");
    await page.getByTestId("nav-pricing-landing").click();
    await page.waitForURL("**/pricing");
    await until(() => eventCount(stats, "pricing_view") === 1, "Pricing view");
    assert.equal(eventCount(stats, "cta_click"), 1);
    assert.equal(eventCount(stats, "navigation_click"), 1);
    await page.locator('[data-ga-faq="pricing-after-trial"]').click();
    await until(() => eventCount(stats, "faq_expand") === 1, "Pricing FAQ event");
    assert.equal(stats.events.find(e => e.event === "faq_expand").faq_id, "pricing-after-trial");
    const contact = page.getByTestId("footer-phone");
    await contact.evaluate(el => el.addEventListener("click", event => event.preventDefault()));
    await contact.click();
    await until(() => eventCount(stats, "contact_click") === 1, "Public contact click");
    assert.equal(stats.events.find(e => e.event === "contact_click").contact_channel, "phone");
    await page.locator('footer a[href="/features"]').click();
    await until(() => eventCount(stats, "feature_view") === 1, "Feature overview event");
    assert(!JSON.stringify(stats.events).includes("09929534190"));
    ok("CTA deduplication, navigation, contact channel, pricing, and feature views");
  }, { choice: "accepted" });

  await scenario(async ({ page, stats }) => {
    await page.clock.install();
    await visit(page, "/faq");
    await page.getByTestId("faq-search").waitFor();
    await until(() => eventCount(stats, "page_view") === 1, "FAQ view");
    await page.clock.fastForward(60_000);
    assert.equal(eventCount(stats, "engagement_milestone"), 0);
    await page.bringToFront();
    const question = page.locator('[data-ga-faq][aria-expanded="false"]').first();
    await question.click();
    await page.clock.runFor(16_000);
    await until(() => eventCount(stats, "faq_expand") === 1, "FAQ expansion");
    await until(() => eventCount(stats, "engagement_milestone") === 1, "Active engagement");
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.clock.fastForward(90_000);
    assert.equal(eventCount(stats, "engagement_milestone"), 1);
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
    });
    const scroll = async edge => {
      await page.evaluate(async edge => {
        const top = edge === "top" ? 0 : document.documentElement.scrollHeight - window.innerHeight;
        if (window.scrollY === top) return;
        const scrolled = new Promise(resolve => window.addEventListener("scroll", resolve, { once: true }));
        window.scrollTo({ top, behavior: "instant" });
        await scrolled;
      }, edge);
      await page.clock.runFor(100);
    };
    await scroll("bottom");
    await until(() => eventCount(stats, "scroll_depth") === 4, "Four scroll thresholds");
    await scroll("top");
    await scroll("bottom");
    assert.equal(eventCount(stats, "scroll_depth"), 4);
    assert.deepEqual(stats.events.filter(event => event.event === "scroll_depth").map(e => Number(e.scroll_percent)), [25, 50, 75, 90]);
    ok("FAQ expansion, active engagement, hidden-tab exclusion, and scroll deduplication");
  }, { choice: "accepted" });

  for (const [label, mode] of [["blocked tag", { blocked: true }], ["collector network error", { failed: true }]]) {
    await scenario(async ({ page, stats }) => {
      await visit(page);
      await title(page);
      await until(() => stats.scripts === 1, label + " attempted");
      await page.getByTestId("nav-pricing-landing").click();
      await page.waitForURL("**/pricing");
      await page.getByTestId("analytics-settings").waitFor();
      assert.equal(stats.scripts, 1);
      assert.deepEqual(await page.evaluate(() => window.__policyErrors), []);
      ok(label + " leaves public navigation functional");
    }, { ...mode, choice: "accepted" });
  }
  console.log("PASS " + passed + " GA4 scenarios");
} finally {
  await browser.close();
}
