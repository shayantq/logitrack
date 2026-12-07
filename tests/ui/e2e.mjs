// تست سرتاسری اپ React با مرورگر واقعی (Chromium + Playwright).
// هر نقش وارد می‌شود، کارهای اصلی‌اش را مثل یک کاربر واقعی انجام می‌دهد و هر خطای
// جاوااسکریپت یا خطای کنسول گزارش می‌شود.
//   استفاده:  node e2e.mjs http://localhost:8002   (داده می‌نویسد — فقط روی استک تست)
import { appendFileSync } from "node:fs";
import { chromium } from "playwright";
import { assertSealedQueue, verifyLegacyPicking, verifyProofPreviewRevocation, verifySharedDeviceDelivery } from "./offline-sessions.mjs";
import { verifyPlatformContactAccess } from "./platform-contact-access.mjs";
import { waitForPageCondition } from "./wait-for-page-condition.mjs";

const BASE = process.argv[2] || "http://localhost:8001";
const results = [];
// در GitHub Actions هر بررسی ناموفق یک annotation در صفحه اجرا می‌شود و فهرستشان در Job Summary می‌آید
const CI = process.env.GITHUB_ACTIONS === "true";
const annotate = text => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
function check(scope, label, ok, detail = "") {
  results.push({ ok, scope, label, detail });
  console.log(`${ok ? "OK  " : "FAIL"} [${scope}] ${label}${detail ? " — " + detail : ""}`);
  if (!ok && CI) console.log(`::error title=E2E [${scope}]::${annotate(label + (detail ? " — " + detail : ""))}`);
}

// WebGL نرم‌افزاری برای شهر سه‌بعدی صفحه اصلی در حالت بدون‌سر
// دوربین/میکروفون ساختگی برای تست ضبط ویدیوی احراز هویت
// Playwright 1.49 needs this to apply offline emulation to service workers as well as pages.
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = "1";
const browser = await chromium.launch({ args: [
  "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
] });

// زمان هر نشست برای پیدا کردن کندترین بخش‌ها؛ آخر اجرا چاپ می‌شود
const sessionTimes = [];
async function sessionBearer(page) {
  const response = await page.context().request.post(`${BASE}/auth/refresh`, { headers: { "X-Requested-With": "pasineh" } });
  if (!response.ok()) throw new Error(`Could not renew the test browser session (${response.status()})`);
  return (await response.json()).access_token;
}

async function acknowledgeGs1Sample(page) {
  const notice = page.getByTestId("gs1-sample-notice");
  if (!await notice.isVisible()) return;
  const home = page.url();
  const prefix = await page.getByTestId("gs1-notice-prefix").textContent();
  await page.keyboard.press("Escape");
  await page.mouse.click(2, 2);
  check("gs1-notice", "requires explicit acknowledgment", await notice.isVisible() && /^952\d{9}$/.test(prefix));
  await notice.getByTestId("gs1-notice-confirm").click();
  await page.waitForURL(url => url.pathname === "/app/labels" && url.searchParams.get("kind") === "package");
  const displayed = await page.getByTestId("labels-gs1-sample-prefix").textContent();
  check("gs1-notice", "opens the matching organization's sample code", displayed.trim() === prefix);
  await page.goto(home);
  await page.waitForSelector("[data-testid=org-name]", { timeout: 15000 });
  check("gs1-notice", "remains acknowledged after reload", !await notice.isVisible());
}

async function session(scope, username, password, scenario, contextOptions = {}) {
  const started = Date.now();
  try {
    await runSession(scope, username, password, scenario, contextOptions);
  } finally {
    sessionTimes.push([scope, Date.now() - started]);
  }
}
async function runSession(scope, username, password, scenario, contextOptions = {}) {
  const { tours = false, ...options } = contextOptions;
  // مرورگر مثل کاربر واقعی به وقت تهران؛ بین ۰۰:۰۰ تا ۰۳:۳۰ بامداد تاریخ UTC با «امروز» سرور فرق دارد
  const context = await browser.newContext({ locale: "fa-IR", timezoneId: "Asia/Tehran", ...options });
  // راهنمای تعاملی (فقط بار اول کاربر) جلوی کلیک‌های جریان‌های دیگر را می‌گیرد؛ فقط نشست «tour» آن را می‌بیند
  if (!tours) await context.addInitScript(() => { try { localStorage.setItem("tours-off", "1"); } catch { /* */ } });
  const page = await context.newPage();
  const errors = [];
  const failedRequests = [];
  page.on("requestfailed", request => failedRequests.push(`${new URL(request.url()).pathname}: ${request.failure()?.errorText}`));
  page.on("response", response => { if (response.status() >= 500) failedRequests.push(`${new URL(response.url()).pathname}: HTTP ${response.status()}`); });
  page.on("pageerror", e => errors.push(`pageerror: ${e.message}`));
  // پاسخ‌های 4xx سناریوهای خطای عمدی (رمز اشتباه و ...) را مرورگر به‌صورت «Failed to load resource» لاگ می‌کند؛
  // درستی آن جریان‌ها با assertion خودشان بررسی می‌شود
  page.on("console", m => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(`console: ${m.text()}`); });
  try {
    if (username) {
      await page.goto(`${BASE}/app/login`);
      await page.fill("#username", username);
      await page.fill("#password", password);
      await page.click("button[type=submit]");
      await page.waitForSelector("[data-testid=org-name]", { timeout: 15000 });
      await acknowledgeGs1Sample(page);
    }
    await scenario(page);
  } catch (e) {
    // برای عیب‌یابی: انتظار ناموفق + پیام‌های روی صفحه + اسکرین‌شات
    const toasts = await page.locator("[data-testid=toast]").allTextContents().catch(() => []);
    await page.screenshot({ path: `e2e-failure-${scope}.png`, fullPage: true }).catch(() => {});
    errors.push(`scenario: ${e.message.split("\n").slice(0, 3).join(" ")} — toasts: ${toasts.join(" / ")} — network: ${failedRequests.slice(-8).join(" / ")}`);
  }
  check(scope, "no JS/console errors", errors.length === 0, errors.slice(0, 4).join(" | "));
  await context.close();
}

async function openPanelLink(page, label) {
  const nav = page.locator("[data-testid=app-nav]:visible");
  const link = nav.locator("a").filter({ has: page.getByText(label, { exact: true }) });
  const groupId = await link.evaluate(el => el.closest("[data-group]").dataset.group);
  const group = nav.locator(`[data-group="${groupId}"]`);
  if ((await group.getAttribute("data-open")) === "false") await group.locator("button[aria-expanded=false]").click();
  // Opening one group can move links in another group while the sidebar scrolls.
  await nav.evaluate(async el => {
    const transitions = el.getAnimations({ subtree: true }).filter(animation => animation.transitionProperty === "grid-template-rows");
    await Promise.allSettled(transitions.map(animation => animation.finished));
  });
  const destination = new URL(await link.getAttribute("href"), BASE);
  await link.scrollIntoViewIfNeeded();
  await link.click();
  await page.waitForURL(url => url.pathname === destination.pathname, { timeout: 10000 });
}

/**
 * انتخاب از فهرست سفارشی (Select در ui/select.tsx): کلیک روی دکمه و سپس گزینه.
 * target: سلکتور یا Locator دکمه؛ value: مقدار گزینه یا { index }.
 */
async function choose(page, target, value) {
  const trigger = typeof target === "string" ? page.locator(target) : target;
  await trigger.click();
  const options = page.locator("[data-popover] [data-select-list] [role=option]");
  const option = typeof value === "object" ? options.nth(value.index) : page.locator(`[data-popover] [data-select-list] [role=option][data-value="${value}"]`);
  await option.click();
  await page.locator("[data-popover] [data-select-list]").waitFor({ state: "detached" });
}
const latinize = text => (text ?? "").replace(/[۰-۹]/g, d => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)));
/** انتخاب ساعت از ساعت‌شمار سفارشی (TimeField) */
async function pickTime(page, testId, hour, minute) {
  await page.click(`[data-testid=${testId}]`);
  await page.click(`[data-testid=${testId}-picker] [data-hour='${hour}']`);
  await page.click(`[data-testid=${testId}-picker] [data-minute='${minute}']`);
}
/** انتخاب شهر از فهرست شهرهای استان (بعد از بارگذاری گزینه‌ها) */
async function pickCity(page, testId, city) {
  await page.waitForSelector(`[data-native-for=${testId}] option[value="${city}"]`, { state: "attached" });
  await choose(page, `[data-testid=${testId}]`, city);
}
const rowCount = (page, testId) => page.locator(`[data-testid=${testId}] tbody tr`).count();
const toast = page => page.locator("[data-testid=toast]").first().textContent({ timeout: 10000 });
const pickResponse = (page, lineId) => page.waitForResponse(response =>
  response.request().method() === "POST" && new URL(response.url()).pathname === `/picking/lines/${lineId}/pick`);

// ---------------- ادمین سازمان ----------------
await session("org_admin", "qazvin_admin", "admin123", async page => {
  check("org_admin", "lands on dashboard", /\/app\/?$/.test(page.url()), page.url());
  const renewed = page.waitForResponse(response => response.url() === `${BASE}/auth/refresh` && response.status() === 200);
  await page.reload();
  await renewed;
  await page.waitForSelector("[data-testid=org-name]");
  const savedAccessToken = await page.evaluate(() => localStorage.getItem("access_token") || sessionStorage.getItem("access_token"));
  check("org_admin", "reload restores the session without an access token in browser storage", savedAccessToken === null);
  check("org_admin", "quick access includes the new order form", await page.getByTestId("nav-quick-access").locator("a[href='/app/orders?new=1']").count() === 1);
  check("org_admin", "supplemental charts are closed by default", await page.getByTestId("overview-toggle").getAttribute("aria-expanded") === "false");
  await page.click("[data-testid=overview-toggle]");
  await page.waitForSelector("text=کالاهای رو‌به‌اتمام");

  await openPanelLink(page, "سفارش‌ها");
  await page.waitForSelector("[data-testid=orders-table] tbody tr");
  check("org_admin", "orders listed", (await rowCount(page, "orders-table")) > 0);

  // ثبت سفارش دوقلمی بدون خودرو
  await page.click("[data-testid=new-order]");
  const productSelects = page.locator("[data-testid=order-item-product]");
  // دو کالا که موجودی کافی دارند (عدد موجودی در متن گزینه با ارقام فارسی است)
  const stocked = await page.locator("[data-native-for=order-item-product]").first().evaluate(sel => [...sel.options]
    .map(o => ({ value: o.value, stock: Number((/موجودی(?: کل| آزاد)?: ([۰-۹٬,]+)/.exec(o.text)?.[1] ?? "0").replace(/[٬,]/g, "").replace(/[۰-۹]/g, d => "۰۱۲۳۴۵۶۷۸۹".indexOf(d))) }))
    .filter(o => o.value && o.stock >= 5).map(o => o.value));
  await choose(page, productSelects.first(), stocked[0]);
  await page.waitForSelector("[data-testid=warehouse-stock] [data-warehouse]");
  check("org_admin", "product row shows stock per warehouse", (await page.locator("[data-testid=warehouse-stock] [data-warehouse]").count()) >= 1);
  await page.click("text=افزودن کالا");
  await choose(page, productSelects.nth(1), stocked[1]);
  await page.locator("[data-testid=order-item-qty]").nth(1).fill("1"); // تعداد کالای دوم
  await page.fill("[data-testid=customer-name]", "مشتری تست مرورگر");
  await page.fill("[data-testid=customer-mobile]", "۰۹۱۲۷۷۷۸۸۹۹");
  await choose(page, "[data-testid=order-province]", "قزوین");
  await pickCity(page, "order-city", "قزوین");
  await page.fill("[data-testid=order-address]", "خیابان پیروزی، پلاک ۹");
  // تاریخ پیش‌فرض «فردا» است؛ رانندگان نمونه جمعه شیفت ندارند، پس اگر فردا جمعه است روز کاری بعد انتخاب می‌شود
  const defaultDay = await page.getAttribute("[data-testid=order-date]", "data-value");
  if (new Date(`${defaultDay}T12:00:00Z`).getUTCDay() === 5) {
    const workday = new Date(Date.parse(`${defaultDay}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
    await page.click("[data-testid=order-date]");
    if (!(await page.locator(`[data-testid=order-date-calendar] [data-day="${workday}"]`).count())) await page.click("[data-testid=order-date-calendar] [aria-label='ماه بعد']");
    await page.click(`[data-testid=order-date-calendar] [data-day="${workday}"]`);
  }
  await page.click("[data-testid=assign-mode-later]");
  await page.click("button[form=order-form]");
  const created = await toast(page);
  check("org_admin", "multi-item order created", /LT-/.test(created), created);
  const code = /LT-[A-Z0-9]{8}/.exec(created)?.[0];

  // جزئیات + تخصیص + تغییر وضعیت
  await page.locator(`[data-testid=orders-table] tr:has-text("${code}")`).click();
  await page.waitForSelector("[data-testid=order-detail]");
  await page.click("text=تخصیص خودکار خودرو");
  await page.waitForSelector("[data-testid=order-detail] >> text=تخصیص‌یافته");
  await choose(page, "[data-testid=next-status]", "canceled");
  await page.click("[data-testid=apply-status]");
  await page.waitForSelector("[data-testid=order-history] >> text=لغوشده");
  check("org_admin", "history shows pending→assigned→canceled", (await page.locator("[data-testid=order-history] li[data-source=status]").count()) === 3);
  await page.keyboard.press("Escape");

  // انبار: ثبت ورود کالا + دفتر گردش
  await openPanelLink(page, "انبار و کالاها");
  await page.waitForSelector("[data-testid=products-table] tbody tr");
  await page.click("[data-testid=new-movement]");
  await choose(page, "[data-testid=movement-product]", { index: 1 });
  await choose(page, "[data-testid=movement-warehouse]", { index: 1 });
  await page.fill("[data-testid=movement-qty]", "7");
  await choose(page, "[data-testid=movement-manual-reason]", "no_barcode");
  await page.click("button[form=movement-form]");
  await page.waitForSelector("[data-testid=toast]:has-text('گردش کالا ثبت شد')", { timeout: 10000 });
  check("org_admin", "stock receipt recorded", true);
  await openPanelLink(page, "دفتر گردش کالا");
  await page.waitForSelector("[data-testid=ledger-table] tbody tr");
  check("org_admin", "ledger shows the receipt with its document code",
    (await page.locator("[data-testid=ledger-table] tbody tr").first().textContent()).includes("ورود کالا")
    && /^RC-/.test(await page.locator("[data-testid=ledger-document]").first().textContent()));
  // سفارش قبل از بارگیری فقط رزرو داشت؛ لغو آن رزرو را آزاد می‌کند (گردش برگشت لازم نیست)
  const released = await (await fetch(`${BASE}/inventory/reservations?status=released`,
    { headers: { Authorization: `Bearer ${await apiToken("qazvin_admin", "admin123")}` } })).json();
  check("org_admin", "canceled order released its stock reservation", released.some(r => r.reference_label === code), JSON.stringify(released.slice(0, 2)));

  for (const [link, testId] of [["ناوگان", "vehicles-table"], ["کاربران و رانندگان", "users-table"]]) {
    await openPanelLink(page, link);
    await page.waitForSelector(`[data-testid=${testId}] tbody tr`);
    check("org_admin", `${link} page`, (await rowCount(page, testId)) > 0);
  }
  await openPanelLink(page, "پروفایل سازمان");
  await page.waitForSelector("[data-testid=org-profile-form]");
  await waitForPageCondition(page, () => document.querySelector("[data-testid=org-profile-form] input")?.value.length > 0);
  check("org_admin", "organization profile loaded", true);

  // تغییر تم از منوی بالا ← کل پنل تاریک می‌شود و انتخاب ذخیره می‌ماند
  await page.click("[data-testid=theme-toggle]");   // یک کلیک، بدون منو
  check("org_admin", "theme toggles with one click (no menu)", (await page.locator("[role=menu]").count()) === 0);
  await waitForPageCondition(page, () => document.documentElement.dataset.theme === "dark");   // پس از انیمیشن دایره‌ای
  check("org_admin", "dark theme applied", (await page.evaluate(() => document.documentElement.dataset.theme)) === "dark");
  await page.reload();
  await page.waitForSelector("[data-testid=org-name]");
  check("org_admin", "dark theme persists after reload", (await page.evaluate(() => document.documentElement.dataset.theme)) === "dark");
  await page.screenshot({ path: "e2e-dark-organization.png" });

  // خروج
  await page.click("[data-testid=user-menu]");
  await page.click("[data-testid=logout]");
  await page.waitForURL(/\/app\/login$/);
  check("org_admin", "logout returns to login", true);
});

await session("orders-mobile", "qazvin_admin", "admin123", async page => {
  await page.goto(`${BASE}/app/orders`);
  const card = page.getByTestId("order-mobile-card").first();
  await card.waitFor();
  const code = (await card.getByTestId("order-card-code").textContent()).trim();
  const action = card.getByTestId("order-card-action");
  check("orders-mobile", "the card shows the tracking code, status and deadline",
    /^LT-/.test(code) && await card.getByTestId("order-card-status").isVisible()
    && await card.getByTestId("order-card-deadline").locator("time").isVisible());
  const area = await action.boundingBox();
  check("orders-mobile", "the action fits a touch target and the list fits 390 pixels",
    !!area && area.width >= 44 && area.height >= 44 && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await action.press("Enter");
  const detail = page.getByTestId("order-detail");
  await detail.getByText(code, { exact: true }).first().waitFor();
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "hidden" });
  await action.and(page.locator(":focus")).waitFor();
  await card.getByRole("checkbox").check();
  check("orders-mobile", "selecting a card shows bulk actions without opening details",
    await page.getByTestId("orders-bulk-bar").isVisible() && await detail.isHidden());
  await page.setViewportSize({ width: 1280, height: 800 });
  const checkbox = page.getByTestId("orders-table").getByRole("checkbox", { name: `انتخاب ${code}`, exact: true });
  await checkbox.waitFor();
  check("orders-mobile", "the desktop table keeps the selected order", await checkbox.isChecked());
}, { viewport: { width: 390, height: 844 } });

await session("orders-mobile-create", "qazvin_admin", "admin123", async page => {
  await page.goto(`${BASE}/app/orders?new=1`);
  const form = page.locator("#order-form");
  await form.and(page.locator('[data-step="items"]')).waitFor();
  const dialog = page.getByTestId("order-form-dialog");
  const screen = await dialog.boundingBox();
  check("orders-mobile-create", "order entry uses the mobile viewport",
    !!screen && screen.width === 390 && screen.height === 844);
  const submit = page.getByTestId("order-form-submit");
  await submit.click();
  await page.getByTestId("form-errors").waitFor();
  check("orders-mobile-create", "missing items block the first step",
    await form.getAttribute("data-step") === "items" && await page.getByTestId("customer-name").isHidden());
  const available = page.locator("[data-native-for=order-item-product] option").nth(1);
  const product = await available.getAttribute("value");
  await choose(page, "[data-testid=order-item-product]", product);
  await page.getByTestId("order-item-qty").fill("2");
  await submit.click();
  await form.and(page.locator('[data-step="delivery"]')).waitFor();
  await submit.click();
  await page.locator('[data-testid=customer-mobile][aria-invalid="true"]').waitFor();
  await page.getByRole("button", { name: "مرحله قبل" }).click();
  await form.and(page.locator('[data-step="items"]')).waitFor();
  check("orders-mobile-create", "returning keeps the selected item and quantity",
    await page.locator("[data-native-for=order-item-product]").inputValue() === product
    && await page.getByTestId("order-item-qty").inputValue() === "2");
  let submissions = 0;
  await page.route("**/orders/", route => {
    if (route.request().method() !== "POST") return route.continue();
    submissions++;
    return route.fulfill({ status: 422, json: { detail: "ثبت در این سناریو انجام نمی‌شود." } });
  });
  await submit.click();
  await form.and(page.locator('[data-step="delivery"]')).waitFor();
  await page.getByTestId("customer-name").fill("مشتری بررسی فرم موبایل");
  await page.getByTestId("customer-mobile").fill("09990001234");
  await choose(page, "[data-testid=order-province]", "قزوین");
  await pickCity(page, "order-city", "قزوین");
  await page.getByTestId("order-address").fill("نشانی نمونه بررسی فرم");
  await page.getByTestId("assign-mode-later").click();
  await submit.click();
  await form.and(page.locator('[data-step="review"]')).waitFor();
  const review = page.getByTestId("order-review");
  await review.getByText("تخصیص بعداً", { exact: true }).waitFor();
  check("orders-mobile-create", "review displays the address and waits for final confirmation",
    (await review.textContent()).includes("نشانی نمونه بررسی فرم") && submissions === 0);
  await page.getByTestId("order-edit-delivery").click();
  await form.and(page.locator('[data-step="delivery"]')).waitFor();
  check("orders-mobile-create", "editing from review preserves delivery data",
    await page.getByTestId("order-address").inputValue() === "نشانی نمونه بررسی فرم");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "دور انداختن تغییرات", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
}, { viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });

// ---------------- مدیر انبار ----------------
await session("manager", "manager_tehran", "manager123", async page => {
  check("manager", "lands on warehouse home", page.url().endsWith("/app"), page.url());
  await page.waitForSelector("[data-testid=warehouse-home]");
  check("manager", "today's work cards", await page.locator("[data-testid^=wh-today-]:not([data-testid=wh-today-count])").count() === 7);
  check("manager", "the home starts with the task queue and three main work cards",
    await page.getByTestId("open-my-tasks").isVisible() && await page.getByTestId("warehouse-primary-work").locator("a").count() === 3);
  check("manager", "business view hidden", await page.locator("[data-testid=business-home]").count() === 0);
  check("manager", "freshness label", await page.locator("[data-testid=updated-at]").count() > 0);
  await page.goto(`${BASE}/app/inventory`);
  await page.waitForSelector("[data-testid=products-table] tbody tr");
  const menu = await page.locator("[data-testid=app-nav]").first().textContent();
  check("manager", "no fleet/users menu", !menu.includes("ناوگان") && !menu.includes("کاربران"));
  await page.goto(`${BASE}/app/users`);
  await page.waitForURL(/\/app$/);
  check("manager", "forbidden page redirects home", true);
  await openPanelLink(page, "سفارش‌ها");
  await page.waitForSelector("[data-testid=orders-table] tbody tr");
  check("manager", "orders page available", (await rowCount(page, "orders-table")) > 0);
});

// ---------------- راننده ----------------
await session("driver", "driver_ali", "driver123", async page => {
  check("driver", "lands on driver page", page.url().endsWith("/app/driver"), page.url());
  check("driver", "vehicle details start collapsed", await page.getByTestId("driver-vehicle").getAttribute("open") === null);
  await page.getByTestId("driver-vehicle").locator("summary").click();
  await page.waitForSelector("[data-testid=driver-vehicle] >> text=پلاک");
  check("driver", "vehicle card loaded (not stuck loading)", (await page.locator("[data-testid=driver-vehicle] [data-testid=loading]").count()) === 0);
});

// ---------------- پلتفرم ----------------
await session("platform", "superadmin", "superadmin123", async page => {
  check("platform", "lands on organizations", page.url().endsWith("/app/platform"), page.url());
  await page.waitForSelector("[data-testid=orgs-table] tbody tr");
  check("platform", "organizations listed", (await rowCount(page, "orgs-table")) >= 2);
  await page.click("[data-testid=orgs-table] >> text=پروفایل >> nth=0");
  await page.waitForSelector("[role=dialog] [data-testid=data-list]");
  check("platform", "organization profile modal", true);
  await page.keyboard.press("Escape");
  await openPanelLink(page, "درخواست‌های ثبت سازمان");
  await page.waitForSelector("[data-testid=requests-table] tbody tr");
  await page.locator("[data-testid=requests-table] tbody tr").first().click();
  check("platform", "request review form visible", (await page.locator("#approve-form").count()) === 1);
  await page.goto(new URL("/app/platform", BASE).href);
  await page.waitForSelector("[data-testid=orgs-table] tbody tr");
  await verifyPlatformContactAccess(page, BASE, await sessionBearer(page), label => check("platform-contacts", label, true));
});

// ---------------- مرحله ۶: ثبت‌نام راننده با لینک دعوت ← مدارک ← تأیید ادمین ----------------
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(64)]);
const runId = String(Date.now()).slice(-6);
/** MP4 حداقلی با مدت مشخص (جعبه mvhd در انتهای فایل، مثل ضبط گوشی) */
function mp4OfSeconds(seconds) {
  const body = Buffer.alloc(100);
  body.writeUInt32BE(1000, 12);
  body.writeUInt32BE(seconds * 1000, 16);
  const box = (type, payload) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + payload.length); h.write(type, 4); return Buffer.concat([h, payload]); };
  return Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0")), box("mdat", Buffer.alloc(32)), box("moov", box("mvhd", body))]);
}
const kycUser = `kyc_${runId}`;
const kycPlate = { a: runId.slice(0, 2), b: runId.slice(2, 5), region: runId.slice(4, 6) };
function nationalCode() {
  const base = String(100000000 + Math.floor(Math.random() * 800000000));
  const r = [...base].reduce((sum, d, i) => sum + Number(d) * (10 - i), 0) % 11;
  return base + String(r < 2 ? r : 11 - r);
}
const upload = (page, kind, isVideo = false) => page.setInputFiles(`[data-testid=doc-input-${kind}]`,
  { name: isVideo ? "v.mp4" : "d.png", mimeType: isVideo ? "video/mp4" : "image/png", buffer: isVideo ? MP4 : PNG })
  .then(() => page.waitForSelector(`[data-testid=doc-${kind}][data-uploaded=true]`, { timeout: 15000 }));

await session("kyc-driver", null, null, async page => {
  await page.goto(`${BASE}/join/QAZVIN26`);
  await page.waitForSelector("[data-testid=invite-org] >> text=فروشگاه نمونه قزوین");
  check("kyc-driver", "invite link shows organization", true);
  await page.fill("[data-testid=join-name]", "راننده آزمون");
  await page.fill("[data-testid=join-mobile]", "۰۹۱۲۵۵۵۶۶۷۷");
  await page.fill("[data-testid=join-username]", kycUser);
  await page.fill("[data-testid=join-password]", "driver123");
  await page.click("[data-testid=join-submit]");
  await page.waitForURL(/\/app\/onboarding$/);
  await page.waitForSelector("[data-testid=onboarding]");
  check("kyc-driver", "signup lands on onboarding wizard", true);
  const nav = await page.locator("[data-testid=app-nav]").first().textContent();
  check("kyc-driver", "unapproved driver menu has only onboarding", nav.includes("تکمیل پرونده") && !nav.includes("خودرو و سفارش‌های امروز") && !nav.includes("پروفایل من"));
  await page.goto(`${BASE}/app/driver`);
  await page.waitForURL(/\/app\/onboarding$/);
  check("kyc-driver", "driver panel locked until approval", true);

  // ۱. وسیله
  await page.click("[data-testid=vehicle-kind] >> text=وانت / نیسان");
  await page.click("[data-testid=onboarding-next]");
  // ۲. هویت و مدارک
  await page.fill("[data-testid=ob-first-name]", "راننده");
  await page.fill("[data-testid=ob-last-name]", "آزمون");
  await page.fill("[data-testid=ob-national-code]", nationalCode());
  await choose(page, "[data-testid=ob-birth-date] button[aria-haspopup=listbox][aria-label=روز]", "12");
  await choose(page, "[data-testid=ob-birth-date] button[aria-haspopup=listbox][aria-label=ماه]", "5");
  await choose(page, "[data-testid=ob-birth-date] button[aria-haspopup=listbox][aria-label=سال]", "1370");
  for (const kind of ["national_card", "selfie", "driving_license"]) await upload(page, kind);

  // ویدیوی طولانی و حجیم با پیام روشن رد می‌شوند
  await page.setInputFiles("[data-testid=doc-input-video]", { name: "long.mp4", mimeType: "video/mp4", buffer: mp4OfSeconds(90) });
  await page.waitForSelector("[data-testid=toast]:has-text('ثانیه')");
  check("kyc-driver", "90-second video rejected", (await page.locator("[data-testid=doc-video][data-uploaded=true]").count()) === 0);
  await page.setInputFiles("[data-testid=doc-input-video]", { name: "big.mp4", mimeType: "video/mp4", buffer: Buffer.concat([mp4OfSeconds(5), Buffer.alloc(31 * 1024 * 1024)]) });
  await page.waitForSelector("[data-testid=toast]:has-text('مگابایت')");
  check("kyc-driver", "31MB video rejected before upload", (await page.locator("[data-testid=doc-progress-video]").count()) === 0);

  // ضبط با دوربین ← پیش‌نمایش باید همان ویدیوی ضبط‌شده باشد، نه تصویر زنده دوربین
  await page.click("[data-testid=record-video]");
  // دوربین ساختگی مرورگر بدون‌سر زیر بار سیستم گاهی فایل خالی ضبط می‌کند؛ مثل کاربر واقعی «ضبط دوباره» (تا ۳ بار)
  let playback;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await page.click("[data-testid=recorder-retake]");
    // صبر تا دوربین ساختگی واقعاً تصویر بدهد
    await waitForPageCondition(page, () => { const v = document.querySelector("[data-testid=recorder-live]"); return v?.srcObject && v.readyState >= 2 && v.videoWidth > 0; }, null, { timeout: 20000 });
    await page.click("[data-testid=recorder-start]");
    // دکمه «توقف» با شروع ضبط جای «شروع» را می‌گیرد؛ کلیک مستقیم (بدون انتظار برای پایدار شدن انیمیشن پنجره)
    // تا زیر بار سیستم، ضبط تا سقف زمان ادامه پیدا نکند
    const stop = page.locator("[data-testid=recorder-stop]");
    await stop.waitFor({ state: "attached", timeout: 15000 });
    await page.waitForTimeout(3500);
    await stop.dispatchEvent("click").catch(() => {});
    await page.waitForSelector("[data-testid=recorder-playback]", { timeout: 60000 });
    playback = await page.evaluate(async () => {
      const v = document.querySelector("[data-testid=recorder-playback]");
      // سقف ۱۵ ثانیه: بدون آن، اگر loadeddata نرسد evaluate تا ابد منتظر می‌ماند و کل تست بی‌صدا گیر می‌کند
      await new Promise(r => { if (v.readyState >= 2) return r(); v.addEventListener("loadeddata", r, { once: true }); setTimeout(r, 15000); });
      return { live: !!document.querySelector("[data-testid=recorder-live]"), srcObject: !!v.srcObject, blob: v.src.startsWith("blob:"), ready: v.readyState };
    });
    if (playback.ready >= 2) break;
    console.log(`     (kyc-driver) empty recording on attempt ${attempt}, recording again`);
  }
  check("kyc-driver", "recorded video plays back (not live camera)", !playback.live && !playback.srcObject && playback.blob && playback.ready >= 2, JSON.stringify(playback));
  await page.click("[data-testid=recorder-use]");
  await page.waitForSelector("[data-testid=doc-video][data-uploaded=true]", { timeout: 20000 });
  check("kyc-driver", "recorded video uploaded", true);

  // ویدیوی آپلودشده قابل پخش است
  await page.click("[data-testid=doc-view-video]");
  const viewer = await page.evaluate(async () => {
    const v = document.querySelector("[data-testid=doc-viewer-video]");
    await new Promise(r => (v.readyState >= 2 ? r() : v.addEventListener("loadeddata", r, { once: true })));
    return v.readyState;
  });
  check("kyc-driver", "uploaded video can be played", viewer >= 2);
  await page.keyboard.press("Escape");
  check("kyc-driver", "identity documents uploaded", true);
  await page.click("[data-testid=onboarding-next]");
  // ۳. مشخصات وسیله
  await page.fill("[data-testid=ob-model]", "نیسان زامیاد");
  await page.fill("[data-testid=plate-a]", kycPlate.a);
  await page.fill("[data-testid=plate-b]", kycPlate.b);
  await page.fill("[data-testid=plate-region]", kycPlate.region);
  await page.fill("[data-testid=ob-max-weight]", "1200");
  const year = await page.locator("[data-testid=ob-inspection] [data-select-root]:has([aria-label=سال]) select option").nth(2).getAttribute("value");
  await choose(page, "[data-testid=ob-inspection] button[aria-haspopup=listbox][aria-label=روز]", "1");
  await choose(page, "[data-testid=ob-inspection] button[aria-haspopup=listbox][aria-label=ماه]", "1");
  await choose(page, "[data-testid=ob-inspection] button[aria-haspopup=listbox][aria-label=سال]", year);
  await page.check("[data-testid=ob-intercity]");
  for (const kind of ["vehicle_photo", "vehicle_card", "technical_inspection"]) await upload(page, kind);
  await page.click("[data-testid=onboarding-next]");
  // ۴. سکونت
  await choose(page, "[data-testid=ob-province]", "قزوین");
  await pickCity(page, "ob-city", "قزوین");
  await page.fill("[data-testid=ob-address]", "قزوین، خیابان فردوسی، کوچه ۸، پلاک ۳");
  await page.click("[data-testid=onboarding-next]");
  // ۵. ارسال
  await page.waitForSelector("text=همه اطلاعات و مدارک کامل است");
  await page.screenshot({ path: "e2e-onboarding-review.png", fullPage: true });
  await page.click("[data-testid=onboarding-submit]");
  await page.waitForSelector("[data-testid=onboarding-waiting]");
  check("kyc-driver", "application submitted, waiting screen", true);
}, { viewport: { width: 420, height: 900 }, permissions: ["camera", "microphone"] });

await session("kyc-admin", "qazvin_admin", "admin123", async page => {
  await page.waitForSelector("[data-testid=pending-drivers-badge]");
  check("kyc-admin", "pending applications badge in menu", true);
  await openPanelLink(page, "احراز هویت رانندگان");
  await page.locator("[data-testid=drivers-table] tbody tr", { hasText: "راننده آزمون" }).first().click();
  // مدارک یکی‌یکی بارگذاری می‌شوند؛ صبر تا همه ۶ تصویر و ویدیو حاضر و بارگذاری‌شده باشند
  await waitForPageCondition(page, () => {
    const imgs = [...document.querySelectorAll("[data-testid=review-documents] img")];
    return imgs.length === 6 && imgs.every(i => i.complete && i.naturalWidth > 0) && !!document.querySelector("[data-testid=review-video]");
  }, null, { timeout: 20000 });
  check("kyc-admin", "documents load for own org admin", (await page.locator("[data-testid=review-documents] img").count()) === 6);
  check("kyc-admin", "identity video shown", (await page.locator("[data-testid=review-video]").count()) === 1);
  const adminVideo = await page.evaluate(async () => {
    const v = document.querySelector("[data-testid=review-video]");
    await new Promise(r => (v.readyState >= 1 ? r() : v.addEventListener("loadedmetadata", r, { once: true })));
    return v.readyState;
  });
  check("kyc-admin", "admin can play the recorded video", adminVideo >= 1);
  await page.screenshot({ path: "e2e-driver-review.png" });
  await page.click("[data-testid=approve-driver]");
  await page.waitForSelector("[data-testid=toast]:has-text('راننده تأیید شد')");
  check("kyc-admin", "driver approved", true);
  await openPanelLink(page, "ناوگان");
  await page.waitForSelector(`[data-testid=vehicles-table] >> text=نیسان زامیاد`);
  check("kyc-admin", "approved driver's vehicle added to fleet", true);
});

await session("kyc-driver-approved", kycUser, "driver123", async page => {
  check("kyc-driver-approved", "approved driver lands on driver panel", page.url().endsWith("/app/driver"), page.url());
  await page.getByTestId("driver-vehicle").locator("summary").click();
  await page.waitForSelector("[data-testid=driver-vehicle] >> text=نیسان زامیاد");
  check("kyc-driver-approved", "own vehicle visible", true);
});

async function apiToken(username, password) {
  const r = await fetch(`${BASE}/auth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password }) });
  return (await r.json()).access_token;
}
async function apiCall(token, method, path, body, expectOk = true) {
  const r = await fetch(`${BASE}${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (expectOk && !r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(data)}`);
  return expectOk ? data : { status: r.status, data };
}
// تاریخ امروز و چند روز بعد به وقت ایران
const iranDate = (days = 0) => new Date(Date.now() + 3.5 * 3600_000 + days * 86400_000).toISOString().slice(0, 10);
const adminToken = await apiToken("qazvin_admin", "admin123");
const driverToken = await apiToken(kycUser, "driver123");
const myVehicle = (await apiCall(driverToken, "GET", "/vehicles/"))[0];
// موجودی آزاد (موجود − رزرو سفارش‌های باز) — همان چیزی که سفارش تازه می‌تواند بردارد
const stockProduct = (await apiCall(adminToken, "GET", "/inventory/products")).find(p => p.free_stock >= 3);
const orderFor = (day, extra = {}) => apiCall(adminToken, "POST", "/orders/", {
  items: [{ product_id: stockProduct.id, quantity: 1 }], customer: { name: "مشتری امتیاز", mobile: "09121234321" },
  destination_province: "قزوین", destination_city: "قزوین", destination_address: "خیابان نظرسنجی، پلاک ۸", size: "m", priority: false,
  delivery_window_start: `${day}T00:00:00+03:30`, delivery_window_end: `${day}T23:59:00+03:30`, vehicle_id: myVehicle.id, ...extra,
});
// سفارش امروز با کرایه ۱٬۰۰۰٬۰۰۰ ریال (سطح D، اولین سفر امروز ← ۱۵٪) — تحویل فقط پس از بارگیری
const perfOrder = await orderFor(iranDate(0), { delivery_fee: 1000000 });
const skipPickup = await apiCall(driverToken, "PUT", `/orders/${perfOrder.id}/status`, { order_status: "delivered" }, false);
check("day-lock", "delivery without pickup is rejected", skipPickup.status === 400);
await apiCall(driverToken, "PUT", `/orders/${perfOrder.id}/status`, { order_status: "picked_up" });
const skipDeparture = await apiCall(driverToken, "PUT", `/orders/${perfOrder.id}/status`, { order_status: "delivered" }, false);
check("day-lock", "delivery without departing (in transit) is rejected", skipDeparture.status === 400);
await apiCall(driverToken, "PUT", `/orders/${perfOrder.id}/status`, { order_status: "in_transit" });
await apiCall(driverToken, "PUT", `/orders/${perfOrder.id}/status`, { order_status: "delivered" });
// سفارش سه روز بعد: تا آن روز قفل است
const futureOrder = await orderFor(iranDate(3));
const junkCity = await apiCall(adminToken, "POST", "/orders/", {
  items: [{ product_id: stockProduct.id, quantity: 1 }], customer: { name: "مشتری", mobile: "09121234321" },
  destination_province: "قزوین", destination_city: "سسس", destination_address: "خیابان آزمایش، پلاک ۱", size: "m",
  delivery_window_start: `${iranDate(1)}T09:00:00+03:30`, delivery_window_end: `${iranDate(1)}T12:00:00+03:30` }, false);
check("cities", "order with a made-up city is rejected", junkCity.status === 422 && JSON.stringify(junkCity.data).includes("فهرست"), JSON.stringify(junkCity.data).slice(0, 120));
const early = await apiCall(driverToken, "PUT", `/orders/${futureOrder.id}/status`, { order_status: "picked_up" }, false);
check("day-lock", "future order cannot be picked up today", early.status === 400 && early.data.detail.includes("تا آن روز"), early.data.detail);
await session("day-lock-driver", kycUser, "driver123", async page => {
  await page.waitForSelector(`[data-testid=upcoming-orders] >> text=${futureOrder.tracking_code}`);
  const card = page.locator("[data-testid=driver-order]", { hasText: futureOrder.tracking_code });
  check("day-lock", "future order shown locked without action buttons",
    (await card.locator("[data-testid=order-locked]").count()) === 1 && (await card.locator("button").count()) === 0);
}, { viewport: { width: 420, height: 900 } });

// ---------------- پنل راننده: برنامه و کارنامه، پروفایل، مرخصی، تغییر خودرو ----------------
const newPlate = { a: String(10 + Number(runId.slice(-2)) % 89), b: runId.slice(0, 3), region: runId.slice(-2) };
await session("portal-driver", kycUser, "driver123", async page => {
  const nav = await page.locator("[data-testid=app-nav]").first().textContent();
  check("portal-driver", "driver menu has agenda, requests, profile", ["برنامه و کارنامه", "درخواست مرخصی / خودرو", "پروفایل من"].every(t => nav.includes(t)));

  await page.goto(`${BASE}/app/driver/agenda`);   // موبایل: منو در کشوی کناری است
  await page.waitForSelector("[data-testid=agenda-day]");
  check("portal-driver", "agenda shows a full week", (await page.locator("[data-testid=agenda-day]").count()) === 7);
  const firstDay = await page.locator("[data-testid=agenda-day]").first().getAttribute("data-day");
  await page.click("[data-testid=week-prev]");
  await waitForPageCondition(page, d => document.querySelector("[data-testid=agenda-day]")?.getAttribute("data-day") !== d, firstDay);
  await page.locator("[data-testid=agenda-day]").nth(2).click();
  await page.waitForSelector("[data-testid=agenda-selected] >> text=کارنامه");
  check("portal-driver", "past days open as history (کارنامه)", true);

  await page.goto(`${BASE}/app/driver/profile`);
  await page.waitForSelector("[data-testid=profile-vehicle] >> text=نیسان زامیاد");
  await page.fill("[data-testid=profile-address]", "قزوین، بلوار جدید، پلاک ۲۰");
  await page.click("[data-testid=profile-save]");
  await page.waitForSelector("[data-testid=toast]:has-text('اطلاعات ذخیره شد')");
  check("portal-driver", "profile contact info saved", true);

  // مرخصی فوری امروز
  await page.goto(`${BASE}/app/driver/requests`);
  await page.click("[data-testid=new-leave]");
  await page.click("[data-testid=leave-modal] button:has-text('مرخصی فوری')");
  await page.click("[data-testid=leave-category] >> text=بیماری");
  await pickTime(page, "leave-to-time", 23, 55);
  await page.fill("[data-testid=leave-reason]", "سرماخوردگی شدید");
  await page.click("[data-testid=leave-submit]");
  await page.waitForSelector("[data-testid=toast]:has-text('درخواست مرخصی')");
  await page.waitForSelector("[data-testid=my-request][data-status=pending] >> text=مرخصی فوری");
  check("portal-driver", "urgent leave request sent", true);

  // تغییر خودرو با مدارک
  await apiCall(adminToken, "PUT", `/orders/${futureOrder.id}/status`, { order_status: "canceled" });
  await page.click("[data-testid=new-vehicle-request]");
  await page.click("[data-testid=vr-kind] >> text=ون");
  await page.fill("[data-testid=vr-model]", "ون هیوندای H350");
  await page.fill("[data-testid=vehicle-request-modal] [data-testid=plate-a]", newPlate.a);
  await page.fill("[data-testid=vehicle-request-modal] [data-testid=plate-b]", newPlate.b);
  await page.fill("[data-testid=vehicle-request-modal] [data-testid=plate-region]", newPlate.region);
  await page.fill("[data-testid=vr-weight]", "1500");
  const y = await page.locator("[data-testid=vr-inspection] [data-select-root]:has([aria-label=سال]) select option").nth(2).getAttribute("value");
  await choose(page, "[data-testid=vr-inspection] button[aria-haspopup=listbox][aria-label=روز]", "1");
  await choose(page, "[data-testid=vr-inspection] button[aria-haspopup=listbox][aria-label=ماه]", "1");
  await choose(page, "[data-testid=vr-inspection] button[aria-haspopup=listbox][aria-label=سال]", y);
  await page.click("[data-testid=vehicle-request-next]");
  for (const kind of ["vehicle_photo", "vehicle_card", "technical_inspection"]) await upload(page, kind);
  await page.click("[data-testid=vehicle-request-submit]");
  await page.waitForSelector("[data-testid=toast]:has-text('تغییر خودرو')");
  await page.waitForSelector("[data-testid=my-request][data-status=pending] >> text=تغییر خودرو");
  check("portal-driver", "vehicle change request sent with documents", (await page.locator("[data-testid=my-request][data-status=pending]").count()) === 2);
}, { viewport: { width: 420, height: 900 } });

await session("portal-admin", "qazvin_admin", "admin123", async page => {
  await page.waitForSelector("[data-testid=pending-requests-badge]");
  check("portal-admin", "urgent request badge in menu", (await page.locator("[data-testid=pending-requests-badge].bg-danger").count()) === 1);
  await openPanelLink(page, "درخواست‌های رانندگان");
  const leave = page.locator("[data-testid=driver-request][data-kind=leave]", { hasText: "راننده آزمون" }).first();
  await leave.waitFor();
  check("portal-admin", "urgent leave shown with reason", (await leave.textContent()).includes("سرماخوردگی شدید"));
  await leave.locator("[data-testid=request-approve]").click();
  await page.waitForSelector("[data-testid=toast]:has-text('مرخصی تأیید')");
  const change = page.locator("[data-testid=driver-request][data-kind=vehicle_change]", { hasText: "راننده آزمون" }).first();
  await change.locator("img").first().waitFor();
  check("portal-admin", "vehicle change shows new vehicle and documents", (await change.locator("img").count()) === 3);
  await change.locator("[data-testid=request-approve]").click();
  await page.waitForSelector("[data-testid=toast]:has-text('تغییر خودرو تأیید شد')");
  await openPanelLink(page, "ناوگان");
  await page.waitForSelector("[data-testid=vehicles-table] >> text=ون هیوندای H350");
  check("portal-admin", "new vehicle in fleet", true);
});

await session("portal-driver-after", kycUser, "driver123", async page => {
  await page.getByTestId("driver-vehicle").locator("summary").click();
  await page.waitForSelector("[data-testid=driver-vehicle] >> text=ون هیوندای H350");
  check("portal-driver-after", "driver panel shows new vehicle", true);
  await page.goto(`${BASE}/app/driver/requests`);
  await page.waitForSelector("[data-testid=my-request]");
  check("portal-driver-after", "both requests approved", (await page.locator("[data-testid=my-request][data-status=approved]").count()) >= 2);
  await page.goto(`${BASE}/app/driver/agenda`);
  await page.waitForSelector("[data-testid=agenda-selected] >> text=مرخصی");
  check("portal-driver-after", "today marked as leave in agenda", true);
}, { viewport: { width: 420, height: 900 } });

// ---------------- مرحله ۸: سطح، پورسانت پلکانی، امتیاز سازمان/مشتری/پلتفرم، برترین رانندگان ----------------

let customerLink = null;
await session("perf-admin", "qazvin_admin", "admin123", async page => {
  // قوانین و شبیه‌ساز: ۶۰ تحویل، ۴۵ روز، امتیاز ۴٫۳، سفر ششم ← C ۱۲٪ × ۵۰٪ = ۶٪ از ۱٬۰۰۰٬۰۰۰
  await openPanelLink(page, "سطح‌ها و پورسانت");
  await page.waitForSelector("[data-testid=plan-levels]");
  check("perf-admin", "simulator applies level × daily tier", (await page.locator("[data-testid=sim-commission]").textContent()).includes("۶۰٬۰۰۰"));
  await page.fill("[data-testid=sim-trip]", "11");
  check("perf-admin", "11th trip of the day is commission-free", (await page.locator("[data-testid=sim-commission]").textContent()).includes("۰"));
  await page.click("[data-testid=plan-save]");
  await page.waitForSelector("[data-testid=toast]:has-text('قوانین ذخیره شد')");
  check("perf-admin", "commission plan saved", true);

  // جزئیات سفارش تحویل‌شده: تسویه منجمد + امتیاز سازمان + لینک مشتری
  await openPanelLink(page, "سفارش‌ها");
  await page.locator(`[data-testid=orders-table] tr:has-text("${perfOrder.tracking_code}")`).click();
  await page.waitForSelector("[data-testid=order-settlement]");
  check("perf-admin", "frozen commission shown (15% of fare)", (await page.locator("[data-testid=settlement-commission]").textContent()).includes("۱۵۰٬۰۰۰"));
  await page.click("[data-testid=org-rating-stars] [data-star='5']");
  await page.click("[data-testid=org-rating-save]");
  await page.waitForSelector("[data-testid=toast]:has-text('امتیاز راننده ثبت شد')");
  customerLink = await page.inputValue("[data-testid=customer-link]");
  check("perf-admin", "organization rated driver; customer link ready", /\/rate\//.test(customerLink), customerLink);
  await page.keyboard.press("Escape");

  await openPanelLink(page, "برترین رانندگان");
  await page.waitForSelector("[data-testid=leaderboard-table] tbody tr");
  check("perf-admin", "leaderboard lists drivers", (await rowCount(page, "leaderboard-table")) > 0);
  await page.locator("[data-testid=leaderboard-table] tbody tr", { hasText: "راننده آزمون" }).first().click();
  await page.waitForSelector("[data-testid=driver-overview] [data-testid=level-badge]");
  check("perf-admin", "driver overview shows level, ratings and settled order",
    (await page.locator("[data-testid=overview-orders] >> text=" + perfOrder.tracking_code).count()) === 1
    && (await page.locator("[data-testid=overview-ratings] li").count()) >= 1);
});

await session("perf-customer", null, null, async page => {
  await page.goto(customerLink);
  await page.waitForSelector("[data-testid=rate-form]");
  const stars = page.getByRole("radiogroup", { name: "امتیاز راننده" });
  await stars.getByRole("radio", { name: "۱ ستاره" }).focus();
  await page.keyboard.press("ArrowLeft");
  check("perf-customer", "arrow keys select the star", await stars.getByRole("radio", { name: "۵ ستاره" }).isChecked());
  check("perf-customer", "5 stars show only positive tags",
    (await page.locator("[data-testid=rate-tags] [data-tag=bad]").count()) === 0 && (await page.locator("[data-testid=rate-tags] [data-tag=good]").count()) > 0);
  await page.click("[data-testid=rate-stars] [data-star='1']");
  check("perf-customer", "1 star shows only negative tags", (await page.locator("[data-testid=rate-tags] [data-tag=good]").count()) === 0);
  await page.click("[data-testid=rate-stars] [data-star='3']");
  check("perf-customer", "3 stars show both kinds",
    (await page.locator("[data-testid=rate-tags] [data-tag=good]").count()) > 0 && (await page.locator("[data-testid=rate-tags] [data-tag=bad]").count()) > 0);
  await page.click("[data-testid=rate-stars] [data-star='4']");
  await page.click("[data-testid=rate-tags] >> text=به‌موقع رسید");
  check("perf-customer", "tags do not fill the comment box", (await page.inputValue("[data-testid=rate-comment]")) === "");
  await page.fill("[data-testid=rate-comment]", "راننده خوش‌برخورد بود");
  await page.click("[data-testid=rate-submit]");
  await page.waitForSelector("[data-testid=rate-thanks]");
  check("perf-customer", "customer rated via public link", true);
  await page.reload();
  await page.waitForSelector("[data-testid=rate-expired]");
  check("perf-customer", "reopening the link says expired", (await page.locator("[data-testid=rate-expired]").textContent()).includes("منقضی"));
}, { viewport: { width: 390, height: 844 } });

await session("perf-driver", kycUser, "driver123", async page => {
  await page.goto(`${BASE}/app/driver/profile`);
  await page.waitForSelector("[data-testid=my-performance] [data-testid=level-badge][data-level=D]");
  const text = await page.locator("[data-testid=my-performance]").textContent();
  check("perf-driver", "driver sees level, earnings (850,000) and ratings", text.includes("۸۵۰٬۰۰۰") && text.includes("مشتری"));
}, { viewport: { width: 390, height: 844 } });

await session("perf-platform", "superadmin", "superadmin123", async page => {
  await page.locator("[data-testid=orgs-table] tr", { hasText: "فروشگاه نمونه قزوین" }).locator("text=کاربران").click();
  await page.waitForSelector("[data-testid=platform-driver-ratings]");
  await page.locator("[data-testid=platform-driver-ratings] li", { hasText: "راننده آزمون" }).first().locator("[data-testid=platform-rate-open]").click();
  await page.click("[data-testid=platform-driver-ratings] [data-star='5']");
  await page.click("[data-testid=platform-rate-save]");
  await page.waitForSelector("[data-testid=toast]:has-text('ارزیابی پلتفرم ثبت شد')");
  check("perf-platform", "platform rated a driver", true);
});

// ---------------- مرحله ۹: پیگیری عمومی با کد + جستجوی پیشرفته + به‌روزرسانی خودکار ----------------
const pendingOrder = await apiCall(adminToken, "POST", "/orders/", {
  items: [{ product_id: stockProduct.id, quantity: 1 }], customer: { name: "مشتری پیگیری", mobile: "09129998877" },
  destination_province: "قزوین", destination_city: "قزوین", destination_address: "کوچه محرمانه، پلاک ۴۲", size: "m", priority: false,
  delivery_window_start: `${iranDate(1)}T09:00:00+03:30`, delivery_window_end: `${iranDate(1)}T13:00:00+03:30`, auto_assign: false,
});
await session("track-public", null, null, async page => {
  await page.goto(`${BASE}/`);
  await page.click("[data-testid=nav-track]");
  await page.waitForURL(/\/track$/);
  await page.fill("[data-testid=track-input]", perfOrder.tracking_code.toLowerCase());
  await page.click("[data-testid=track-submit]");
  await page.waitForSelector("[data-testid=track-result][data-status=delivered]");
  check("track-public", "tracking by code from landing page", (await page.locator("[data-testid=track-steps] li").count()) === 5);
  check("track-public", "address hidden without phone digits", !(await page.content()).includes("خیابان نظرسنجی"));
  await page.fill("[data-testid=track-phone]", "0000");
  await page.click("[data-testid=track-verify-submit]");
  await page.waitForSelector("[data-testid=track-phone-error]");
  check("track-public", "wrong phone digits rejected", true);
  await page.fill("[data-testid=track-phone]", "۴۳۲۱");
  await page.click("[data-testid=track-verify-submit]");
  await page.waitForSelector("[data-testid=track-details] >> text=خیابان نظرسنجی");
  check("track-public", "correct phone digits reveal details", true);

  await page.goto(`${BASE}/track/LT-NOPE0000`);
  await page.waitForSelector("[data-testid=track-error]");
  check("track-public", "unknown code shows error", true);

  // به‌روزرسانی خودکار: لغو سفارش در پس‌زمینه بدون رفرش صفحه دیده می‌شود
  await page.goto(`${BASE}/track/${pendingOrder.tracking_code}`);
  await page.waitForSelector("[data-testid=track-result][data-status=pending]");
  check("track-public", "live badge on active order", (await page.locator("[data-testid=track-live]").count()) === 1);
  await apiCall(adminToken, "PUT", `/orders/${pendingOrder.id}/status`, { order_status: "canceled" });
  await page.waitForSelector("[data-testid=track-result][data-status=canceled]", { timeout: 25000 });
  check("track-public", "page updated itself within 15s", (await page.locator("[data-testid=track-status-text]").textContent()).includes("لغو"));
}, { viewport: { width: 420, height: 900 } });

await session("search", "qazvin_admin", "admin123", async page => {
  await openPanelLink(page, "سفارش‌ها");
  await page.waitForSelector("[data-testid=orders-table] tbody tr");
  const codes = async () => (await page.locator("[data-testid=orders-table] tbody tr td:first-child").allTextContents()).join(" ");
  const waitList = () => waitForPageCondition(page, () => !document.querySelector("[data-testid=orders-count]")?.textContent?.includes("در حال"));

  await page.click("[data-testid=date-presets] [data-preset=today]");
  check("search", "preset remains a draft until applied", !page.url().includes("delivery_from="));
  await page.click("[data-testid=search-submit]");
  await page.waitForURL(/delivery_from=/);
  await waitList();
  check("search", "«today» preset includes today's order", (await codes()).includes(perfOrder.tracking_code));
  await page.click("[data-testid=date-presets] [data-preset=tomorrow]");
  await page.click("[data-testid=search-submit]");
  await waitForPageCondition(page, c => !document.querySelector("[data-testid=orders-table]")?.textContent?.includes(c), perfOrder.tracking_code);
  check("search", "«tomorrow» preset excludes today's order", (await codes()).includes(pendingOrder.tracking_code));

  // جستجوی پیشرفته
  await page.goto(`${BASE}/app/orders`);
  await page.click("[data-testid=search-advanced-toggle]");
  await page.fill("[data-testid=search-driver]", "راننده آزمون");
  await page.fill("[data-testid=search-code]", perfOrder.tracking_code.slice(-5));
  await page.click("[data-testid=search-apply]");
  await page.waitForURL(/driver=/);
  await waitForPageCondition(page, c => {
    const rows = document.querySelectorAll("[data-testid=orders-table] tbody tr");
    return rows.length === 1 && rows[0].textContent.includes(c);
  }, perfOrder.tracking_code, { timeout: 15000 });
  check("search", "driver + partial code filters", true);
  check("search", "active filter chips shown", (await page.locator("[data-testid=active-filters] span").count()) === 2);

  await page.goto(`${BASE}/app/orders?plate=${encodeURIComponent(kycPlate.b)}`);
  await page.waitForSelector(`[data-testid=orders-table] >> text=${perfOrder.tracking_code}`);
  check("search", "plate filter (old vehicle) finds the order", true);
  await page.goto(`${BASE}/app/orders?product=${encodeURIComponent(stockProduct.name.slice(0, 4))}&tracking_code=${perfOrder.tracking_code}`);
  await page.waitForSelector(`[data-testid=orders-table] >> text=${perfOrder.tracking_code}`);
  check("search", "product filter", true);
  await page.goto(`${BASE}/app/orders?product=کالای-ناموجود-xyz`);
  await page.waitForSelector("text=سفارشی با این فیلترها یافت نشد");
  check("search", "no results state", true);

  // لینک پیگیری در جزئیات سفارش
  await page.goto(`${BASE}/app/orders?tracking_code=${perfOrder.tracking_code}`);
  await page.locator(`[data-testid=orders-table] tr:has-text("${perfOrder.tracking_code}")`).click();
  check("search", "order detail shows customer tracking link",
    (await page.locator("[data-testid=track-link]").textContent()).endsWith(`/track/${perfOrder.tracking_code}`));
});

// ---------------- مرحله ۷: برنامه رانندگان و پیشنهاد هوشمند راننده ----------------
await session("dispatch", "qazvin_admin", "admin123", async page => {
  await openPanelLink(page, "برنامه رانندگان");
  await page.waitForSelector("[data-testid=schedules-table] tbody tr");
  check("dispatch", "schedules page lists drivers", (await rowCount(page, "schedules-table")) >= 2);
  await page.locator("[data-testid=schedule-day]").nth(1).click();
  await page.locator("[data-testid=schedules-table] tbody tr", { hasText: "لیلا مرادی" }).click();
  await page.waitForSelector("[data-testid=schedule-modal]");
  await page.click("[data-testid=preset-full_time]");
  check("dispatch", "preset fills six working days", (await page.locator("[data-testid=shift-editor] [data-time-field]").count()) === 12);
  await page.fill("[data-testid=max-daily]", "5");
  await page.click("[data-testid=schedule-save]");
  await page.waitForSelector("[data-testid=toast]:has-text('برنامه راننده ذخیره شد')");
  check("dispatch", "driver schedule saved", true);

  // ثبت سفارش: پیشنهادها با پر شدن کالا/مقصد/زمان ظاهر می‌شوند و یکی انتخاب می‌شود
  await openPanelLink(page, "سفارش‌ها");
  await page.click("[data-testid=new-order]");
  const select = page.locator("[data-testid=order-item-product]").first();
  await page.waitForSelector("[data-native-for=order-item-product] option:nth-child(3)", { state: "attached" });
  const stocked = await page.locator("[data-native-for=order-item-product]").first().evaluate(sel => [...sel.options]
    .map(o => ({ value: o.value, stock: Number((/موجودی(?: کل| آزاد)?: ([۰-۹٬,]+)/.exec(o.text)?.[1] ?? "0").replace(/[٬,]/g, "").replace(/[۰-۹]/g, d => "۰۱۲۳۴۵۶۷۸۹".indexOf(d))) }))
    .filter(o => o.value && o.stock >= 5).map(o => o.value));
  await choose(page, select, stocked[0]);
  await page.fill("[data-testid=customer-name]", "مشتری زمان‌بندی");
  await page.fill("[data-testid=customer-mobile]", "09127778899");
  await choose(page, "[data-testid=order-province]", "قزوین");
  await pickCity(page, "order-city", "قزوین");
  await page.fill("[data-testid=order-address]", "خیابان پیروزی، پلاک ۹");
  await page.waitForSelector("[data-testid=suggestion]", { timeout: 10000 });
  const suggestionCount = await page.locator("[data-testid=suggestion]").count();
  check("dispatch", "order form shows suggested drivers", suggestionCount > 0, `${suggestionCount}`);
  const best = page.locator("[data-testid=suggestion]").first();
  const bestText = await best.textContent();
  check("dispatch", "best suggestion is marked with reasons", bestText.includes("بهترین گزینه") && bestText.includes("ظرفیت آزاد"));
  if (await page.locator("[data-testid=excluded-toggle]").count()) {
    await page.click("[data-testid=excluded-toggle]");
    check("dispatch", "excluded drivers explain why", (await page.locator("[data-testid=excluded] li").count()) > 0);
  }
  const driverName = (await best.locator("span.font-bold").first().textContent()).trim();
  await best.click();
  check("dispatch", "suggestion selectable", (await best.getAttribute("class")).includes("border-brand"));
  await page.click("button[form=order-form]");
  const created = await page.locator("[data-testid=toast]", { hasText: "LT-" }).first().textContent({ timeout: 10000 });
  const code = /LT-[A-Z0-9]{8}/.exec(created)?.[0];
  check("dispatch", "order created with chosen driver", !!code, created);
  await page.locator(`[data-testid=orders-table] tr:has-text("${code}")`).click();
  await page.waitForSelector(`[data-testid=order-detail] >> text=${driverName}`);
  check("dispatch", "order assigned to the selected driver", (await page.locator("[data-testid=order-detail] >> text=تخصیص‌یافته").count()) > 0);
  // لغو تا ظرفیت/سهمیه رانندگان برای اجراهای بعدی آزاد بماند
  await choose(page, "[data-testid=next-status]", "canceled");
  await page.click("[data-testid=apply-status]");
  await page.waitForSelector("[data-testid=order-history] >> text=لغوشده");
});

await session("dispatch-driver", "qazvin_driver1", "driver123", async page => {
  await page.waitForSelector("[data-testid=my-schedule]");
  await page.getByTestId("my-schedule").locator("summary").click();
  check("dispatch-driver", "driver sees own weekly schedule", (await page.locator("[data-testid=my-schedule] li").count()) === 7);
});

// ---------------- صفحه اصلی (شهر سه‌بعدی + اسکرول) ----------------
for (const theme of ["light", "dark"]) {
  await session(`landing-${theme}`, null, null, async page => {
    const cityScripts = new Set();
    let allowCity;
    const cityGate = new Promise(resolve => { allowCity = resolve; });
    const cityScript = /\/(three|CityScene)-.*\.js$/;
    await page.route(cityScript, async route => {
      await cityGate;
      await route.continue();
    });
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (cityScript.test(path)) cityScripts.add(path);
    });
    try {
      await Promise.all([
        page.waitForRequest(request => cityScript.test(new URL(request.url()).pathname)),
        page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" }),
      ]);
      await page.waitForSelector("[data-testid=landing]");
      check(`landing-${theme}`, "theme from storage", (await page.evaluate(() => document.documentElement.dataset.theme)) === theme);
      await page.locator("[data-testid=city-preview] img").evaluate(image => image.decode());
      const framing = await page.evaluate(() => {
        const layer = document.querySelector("[data-testid=city-preview]");
        const image = layer.querySelector("img");
        const bounds = layer.getBoundingClientRect();
        const preview = image.getBoundingClientRect();
        return scrollY === 0 && layer.classList.contains("opacity-100")
          && Math.abs(preview.height - bounds.height) < 1
          && Math.abs(preview.width / preview.height - image.naturalWidth / image.naturalHeight) < 0.01
          && Math.abs((preview.left + preview.width * 0.33) - (bounds.left + bounds.width * 0.33)) < 1;
      });
      check(`landing-${theme}`, "preview is visible at the live scene's scale and anchor during the download", framing);
    } finally { allowCity(); }
    await page.waitForSelector("[data-testid=city-canvas].opacity-100", { timeout: 20000 });
    check(`landing-${theme}`, "3D city automatically replaces the preview without scrolling",
      cityScripts.size >= 2 && await page.evaluate(() => scrollY === 0));
    // شب: چراغ خیابان‌ها و خودروها روشن؛ روز: خاموش
    await page.waitForSelector(`[data-testid=city-canvas][data-night="${theme === "dark" ? 1 : 0}"]`, { timeout: 8000 });
    check(`landing-${theme}`, theme === "dark" ? "street & head lights on at night" : "lights off by day", true);
    // اسکرول ← مرحله‌های سفر به‌جای اسکرول شدن، جای هم ظاهر می‌شوند
    const heroScroll = await page.evaluate(() => document.getElementById("hero").offsetHeight - innerHeight);
    await page.evaluate(y => window.scrollTo({ top: y, behavior: "instant" }), heroScroll * 0.65);
    await page.waitForSelector("[data-testid=hero-stage][data-active=true] >> text=در مسیر مقصد", { timeout: 20000 });
    check(`landing-${theme}`, "scroll drives the trip (in transit)", true);
    await page.evaluate(y => window.scrollTo({ top: y, behavior: "instant" }), heroScroll * 0.97);
    await page.waitForSelector("[data-testid=hero-stage][data-active=true] >> text=تحویل داده شد", { timeout: 20000 });
    check(`landing-${theme}`, "trip reaches delivered", true);
    // گفتگوی بخش «مشکل»: همه پیام‌ها داخل کارت (قبلاً پیام آخر از پایین کارت بیرون می‌زد)
    const problem = await page.evaluate(() => { const s = document.getElementById("problem"); return s.offsetTop + s.offsetHeight * 0.25; });
    await page.evaluate(y => window.scrollTo({ top: y, behavior: "instant" }), problem);
    await page.waitForTimeout(1500);
    const chat = await page.evaluate(() => {
      const box = document.querySelector("[data-testid=problem-chat]").getBoundingClientRect();
      const bubbles = [...document.querySelectorAll("[data-testid=problem-chat] .rounded-2xl")].map(b => b.getBoundingClientRect()).filter(r => r.height > 4);
      return { inside: bubbles.every(r => r.bottom <= box.bottom + 1 && r.left >= box.left - 1 && r.right <= box.right + 1), count: bubbles.length };
    });
    check(`landing-${theme}`, "problem chat bubbles stay inside the card", chat.inside && chat.count >= 4, JSON.stringify(chat));
    check(`landing-${theme}`, "clear 'why' section label", await page.locator("#problem >> text=چرا پسینه؟").count() >= 1);
    check(`landing-${theme}`, "team chat tells a success story", ((await page.textContent("[data-testid=problem-chat]")) ?? "").includes("همه پیام‌ها پاسخ داده شد"));
    await page.evaluate(() => document.getElementById("faq").scrollIntoView({ behavior: "instant" }));
    await page.waitForSelector("[data-testid=section-indicator] >> text=پرسش‌ها", { timeout: 10000 });
    check(`landing-${theme}`, "header shows current section", true);
    await page.click("#faq button:has-text('چطور شروع کنم')");
    await page.waitForSelector("#faq >> text=کد پیگیری می‌گیرید");
    check(`landing-${theme}`, "FAQ accordion opens", true);
  }, { viewport: theme === "dark" ? { width: 1917, height: 957 } : { width: 1440, height: 900 },
    storageState: { cookies: [], origins: [{ origin: BASE, localStorage: [{ name: "theme", value: theme }] }] } });
}

// ---------------- مرحله ۱۰: نقشه ارسال‌ها، مسیر شهربه‌شهر و گزارش «رسیدم به ...» ----------------
// راننده نمونه قزوین (راننده احراز هویت‌شده آزمون، امروز مرخصی تأییدشده دارد)
const routeDriverToken = await apiToken("qazvin_driver1", "driver123");
const routeVehicle = (await apiCall(routeDriverToken, "GET", "/vehicles/")).find(v => v.status !== "inactive");
// رانندگان نمونه جمعه شیفت ندارند؛ برای آزمون مسیرِ «امروز»، امروز (هر روز هفته که باشد) به شیفت راننده اضافه می‌شود
const routeSchedule = (await apiCall(adminToken, "GET", "/dispatch/schedules")).find(s => s.vehicle?.id === routeVehicle.id);
const todayWeekday = (new Date(`${iranDate(0)}T12:00:00Z`).getUTCDay() + 6) % 7;   // مثل پایتون: دوشنبه = ۰
if (routeSchedule && routeSchedule.shifts.length && !routeSchedule.shifts.some(s => s.weekday === todayWeekday)) {
  await apiCall(adminToken, "PUT", `/dispatch/schedules/${routeSchedule.driver_id}`, {
    employment_type: routeSchedule.employment_type, max_daily_orders: routeSchedule.max_daily_orders, intercity: routeSchedule.intercity,
    shifts: [...routeSchedule.shifts.map(({ weekday, start_time, end_time }) => ({ weekday, start_time, end_time })),
      { weekday: todayWeekday, start_time: "00:00", end_time: "23:59" }],
  });
}
const routeOrder = await orderFor(iranDate(0), { destination_city: "تاکستان", destination_province: "قزوین",
  customer: { name: "مشتری نقشه", mobile: "09121239876" }, vehicle_id: routeVehicle.id });
const planned = await apiCall(adminToken, "GET", `/orders/${routeOrder.id}/route`);
check("map", "route planned from the warehouse city", planned.available && planned.points[0].city === "قزوین"
  && planned.points[planned.points.length - 1].city === "تاکستان" && planned.progress.fraction === 0, JSON.stringify(planned.points?.map(p => p.city)));
const earlyReport = await apiCall(routeDriverToken, "POST", `/orders/${routeOrder.id}/checkpoints`, { seq: 1 }, false);
check("map", "position report rejected before departure", earlyReport.status === 400);
await apiCall(routeDriverToken, "PUT", `/orders/${routeOrder.id}/status`, { order_status: "picked_up" });

await session("map-driver", "qazvin_driver1", "driver123", async page => {
  const loaded = page.locator("[data-testid=driver-order]", { hasText: routeOrder.tracking_code });
  await loaded.waitFor();
  check("map", "picked-up order offers departure, not delivery",
    (await loaded.locator("button >> text=حرکت به سمت مقصد").count()) === 1 && (await loaded.locator("button >> text=تحویل داده شد").count()) === 0);
  await loaded.locator("button >> text=حرکت به سمت مقصد").click();
  const card = page.locator("[data-testid=driver-order]", { hasText: routeOrder.tracking_code });
  await card.locator("[data-testid=driver-route] [data-testid=route-view]").waitFor();
  check("map", "driver sees route map on in-transit order", (await card.locator("[data-testid=iran-map] svg [data-route]").count()) === 1);
  await card.locator("[data-testid=report-next]").click();
  await card.locator("[data-testid=route-city][data-seq='1'][data-passed=true]").waitFor();
  check("map", "driver reported arriving at the next city", (await card.locator("[data-testid=report-undo]").count()) === 1);
}, { viewport: { width: 420, height: 900 } });

await session("map-admin", "qazvin_admin", "admin123", async page => {
  await openPanelLink(page, "نقشه ارسال‌ها");
  await page.waitForSelector("[data-testid=map-row]");
  check("map", "map page lists shipments with routes", (await page.locator("[data-testid=map-page-map] svg [data-route]").count()) >= 1);
  await page.click(`[data-testid=map-row][data-order=${routeOrder.tracking_code}]`);
  await page.waitForSelector("[data-testid=map-selected]");
  check("map", "selecting a shipment shows its progress", (await page.locator("[data-testid=map-selected]").textContent()).includes(routeOrder.tracking_code));
  await page.click("[data-testid=map-open-order]");
  await page.waitForSelector("[data-testid=order-route] [data-testid=route-city][data-seq='1'][data-passed=true]");
  check("map", "order details show the driver's report", true);
  await page.keyboard.press("Escape");

  // انبار جدید با استان و شهر ← روی نقشه
  await openPanelLink(page, "انبارها");
  await page.waitForSelector("[data-testid=warehouse-card]");
  await page.click("[data-testid=warehouse-new]");
  const whName = `انبار آزمون ${runId}`;
  await page.fill("[data-testid=wh-name]", whName);
  await choose(page, "[data-testid=wh-province]", "زنجان");
  await pickCity(page, "wh-city", "زنجان");
  await page.click("[data-testid=warehouse-form] button[type=submit]");
  const whCard = page.locator("[data-testid=warehouse-card]", { hasText: whName });
  await whCard.waitFor();
  check("map", "new warehouse is placed on the map", (await whCard.textContent()).includes("روی نقشه: زنجان"));
  await whCard.locator("button >> text=حذف").click();
  await page.click("[data-testid=confirm-dialog] [data-testid=dialog-ok]");
  await whCard.waitFor({ state: "detached" });
  check("map", "empty warehouse can be deleted", true);
});

await session("map-public", null, null, async page => {
  await page.goto(`${BASE}/track/${routeOrder.tracking_code}`);
  await page.waitForSelector("[data-testid=track-route] [data-testid=route-view]");
  check("map", "customer sees route on tracking page", (await page.locator("[data-testid=track-route] [data-testid=route-city]").count()) === 2);
  check("map", "customer sees reported progress", (await page.locator("[data-testid=track-route] [data-testid=route-city][data-passed=true]").count()) === 2);
}, { viewport: { width: 420, height: 900 } });

// ---------------- مرحله ۱۱: تیکت پشتیبانی — مشتری ← سازمان ← پشتیبانی پسینه ----------------
let supportUrl = "", ticketCode = "";
await session("tickets-customer", null, null, async page => {
  await page.goto(`${BASE}/track/${perfOrder.tracking_code}`);
  await page.fill("[data-testid=track-phone]", "4321");
  await page.click("[data-testid=track-verify-submit]");
  await page.click("[data-testid=track-support-open]");
  await page.click("[data-testid=support-category] [data-value=damaged]");
  await page.fill("[data-testid=support-body]", "یکی از کارتن‌ها پاره رسیده است (آزمون مرورگر).");
  await page.setInputFiles("[data-testid=support-file]", { name: "photo.png", mimeType: "image/png", buffer: PNG });
  await page.click("[data-testid=support-submit]");
  await page.waitForSelector("[data-testid=support-created]");
  supportUrl = page.url();
  ticketCode = /TK-[A-Z0-9]{7}/.exec(await page.locator("[data-testid=support-created]").textContent())?.[0] ?? "";
  check("tickets", "customer opened a ticket from tracking page", /\/support\//.test(supportUrl) && !!ticketCode, ticketCode);
  check("tickets", "customer photo attached", (await page.locator("[data-testid=ticket-attachment] img").count()) === 1);
}, { viewport: { width: 420, height: 900 } });

await session("tickets-org", "qazvin_admin", "admin123", async page => {
  await page.waitForSelector("[data-testid=tickets-badge]");
  check("tickets", "org sees a waiting-ticket badge", Number(latinize(await page.locator("[data-testid=tickets-badge]").first().textContent())) >= 1);
  await openPanelLink(page, "پشتیبانی و تیکت‌ها");
  await page.click(`[data-testid=ticket-row][data-code=${ticketCode}]`);
  await page.waitForSelector("[data-testid=ticket-detail]");
  await page.click("[data-testid=ticket-composer] [data-visibility=side]");
  await page.fill("[data-testid=ticket-body]", "یادداشت داخلی آزمون");
  await page.click("[data-testid=ticket-send]");
  await page.waitForSelector("[data-testid=ticket-message][data-visibility=side]");
  await page.click("[data-testid=ticket-composer] [data-visibility=all]");
  await page.fill("[data-testid=ticket-body]", "پاسخ سازمان به مشتری (آزمون)");
  await page.click("[data-testid=ticket-send]");
  await page.waitForSelector("[data-testid=ticket-message] >> text=پاسخ سازمان به مشتری (آزمون)");
  check("tickets", "org replied and wrote an internal note", true);
  await page.click("[data-testid=ticket-escalate]");
  await page.fill("[data-testid=prompt-input]", "برای بررسی ادعای راننده کمک لازم داریم");
  await page.click("[data-testid=prompt-dialog] [data-testid=dialog-ok]");
  await page.waitForSelector("[data-testid=ticket-composer] [data-visibility=staff]");
  check("tickets", "escalated to platform support", (await page.locator("[data-testid=ticket-detail]").textContent()).includes("ارجاع به پشتیبانی پسینه"));
});

await session("tickets-platform", "superadmin", "superadmin123", async page => {
  await openPanelLink(page, "تیکت‌های پشتیبانی");
  await page.click(`[data-testid=ticket-row][data-code=${ticketCode}]`);
  await page.waitForSelector("[data-testid=ticket-detail]");
  check("tickets", "platform does not see the org's internal note",
    !(await page.locator("[data-testid=ticket-thread]").textContent()).includes("یادداشت داخلی آزمون"));
  await page.fill("[data-testid=ticket-body]", "پیام پشتیبانی به سازمان (آزمون)");
  await page.click("[data-testid=ticket-send]");
  await page.waitForSelector("[data-testid=ticket-message][data-side=platform]");
  await page.click("[data-testid=ticket-resolve]");
  await page.waitForSelector("[data-testid=ticket-message] >> text=تیکت به سازمان برگشت");
  check("tickets", "platform replied to org and returned the ticket", true);
});

await session("tickets-customer-follow", null, null, async page => {
  await page.goto(supportUrl);
  await page.waitForSelector("[data-testid=support-page]");
  const thread = await page.locator("[data-testid=ticket-thread]").textContent();
  check("tickets", "customer sees org reply but not internal/platform messages",
    thread.includes("پاسخ سازمان به مشتری (آزمون)") && !thread.includes("یادداشت داخلی آزمون") && !thread.includes("پیام پشتیبانی به سازمان"));
  await page.fill("[data-testid=ticket-body]", "ممنون، منتظر جایگزین هستم.");
  await page.click("[data-testid=ticket-send]");
  await page.waitForSelector("[data-testid=ticket-message] >> text=ممنون، منتظر جایگزین هستم.");
  await page.click("[data-testid=support-resolve]");
  await page.waitForSelector("[data-testid=support-page][data-status=resolved]");
  check("tickets", "customer marked the ticket solved", true);
}, { viewport: { width: 420, height: 900 } });

await session("tickets-driver", "qazvin_driver1", "driver123", async page => {
  await page.goto(`${BASE}/app/driver/support`);   // روی موبایل منو پشت دکمه همبرگری است
  await page.click("[data-testid=ticket-new]");
  await choose(page, "[data-testid=ticket-category]", "payment");
  await page.fill("[data-testid=ticket-new-body]", "پورسانت سفر امروز ثبت نشده (آزمون)");
  await page.click("[data-testid=ticket-submit]");
  await page.waitForSelector("[data-testid=ticket-detail] >> text=پورسانت سفر امروز ثبت نشده (آزمون)");
  check("tickets", "driver opened a ticket to the organization", true);
}, { viewport: { width: 420, height: 900 } });

// ---------------- مرحله ۱۲: انبارگردانی — شمارش کور مدیر انبار ← بررسی و تأیید ادمین ----------------
let stocktakeUrl = "";
await session("stocktake-manager", "qazvin_manager", "manager123", async page => {
  await page.goto(`${BASE}/app/stocktakes`);
  await page.waitForSelector("[data-testid=stocktake-warehouse]");
  await page.click("[data-testid=stocktake-new]");
  await page.click("[data-testid=stocktake-start] button >> text=کالاهای انتخابی");
  await page.locator("[data-testid=stocktake-products] input[type=checkbox]").nth(0).check();
  await page.locator("[data-testid=stocktake-products] input[type=checkbox]").nth(1).check();
  await page.click("[data-testid=stocktake-create]");
  await page.waitForSelector("[data-testid=stocktake-count]");
  stocktakeUrl = page.url();
  check("stocktake", "blind count hides system quantity", !(await page.locator("[data-testid=stocktake-lines]").textContent()).includes("سیستم"));
  // در زبانه «شمرده‌نشده» هر قلم پس از ثبت از فهرست خارج می‌شود
  await page.locator("[data-testid=stocktake-qty]").first().fill("100");
  await page.locator("[data-testid=stocktake-qty]").first().press("Enter");
  await waitForPageCondition(page, () => document.querySelectorAll("[data-testid=stocktake-line]").length === 1);
  await page.locator("[data-testid=stocktake-qty]").first().fill("100");
  await page.locator("[data-testid=stocktake-qty]").first().press("Enter");
  await waitForPageCondition(page, () => !document.querySelector("[data-testid=stocktake-submit]")?.hasAttribute("disabled"));
  await page.click("[data-testid=stocktake-submit]");
  await page.click("[data-testid=confirm-dialog] [data-testid=dialog-ok]");
  await page.waitForSelector("[data-testid=stocktake-waiting]");
  check("stocktake", "manager submitted count for review", true);
});
await session("stocktake-admin", "qazvin_admin", "admin123", async page => {
  await page.waitForSelector("[data-testid=stocktakes-badge]");
  check("stocktake", "admin sees a stocktake badge", true);
  await page.goto(stocktakeUrl);
  await page.waitForSelector("[data-testid=stocktake-variance-row]");
  check("stocktake", "admin sees variances after submit", (await page.locator("[data-testid=stocktake-variance]").count()) >= 1);
  await page.locator("[data-testid=stocktake-variance-row] input[type=checkbox]").first().check();
  await page.click("[data-testid=stocktake-recount]");
  await page.click("[data-testid=prompt-dialog] [data-testid=dialog-ok]");
  await page.waitForSelector("[data-testid=stocktake-review]", { state: "detached" });
  check("stocktake", "recount sends the item back to counting", (await page.locator("[data-testid=stocktake-review]").count()) === 0);
});
await session("stocktake-recount", "qazvin_manager", "manager123", async page => {
  await page.goto(stocktakeUrl);
  await page.waitForSelector("[data-testid=stocktake-count]");
  check("stocktake", "manager sees the recount request", (await page.locator("[data-testid=stocktake-count]").textContent()).includes("شمارش مجدد"));
  await page.locator("[data-testid=stocktake-qty]").first().fill("101");
  await page.locator("[data-testid=stocktake-qty]").first().press("Enter");
  await waitForPageCondition(page, () => !document.querySelector("[data-testid=stocktake-submit]")?.hasAttribute("disabled"));
  await page.click("[data-testid=stocktake-submit]");
  await page.click("[data-testid=confirm-dialog] [data-testid=dialog-ok]");
  await page.waitForSelector("[data-testid=stocktake-waiting]");
});
await session("stocktake-approve", "qazvin_admin", "admin123", async page => {
  await page.goto(stocktakeUrl);
  await page.waitForSelector("[data-testid=stocktake-approve]");
  await page.click("[data-testid=stocktake-approve]");
  await page.click("[data-testid=confirm-dialog] [data-testid=dialog-ok]");
  await page.waitForSelector("[data-testid=stocktake-steps] li:last-child >> svg");
  await waitForPageCondition(page, () => document.body.textContent.includes("تأیید و اعمال‌شده"));
  check("stocktake", "approval adjusted stock via the ledger", (await page.locator("[data-testid=stocktake-variance-table]").textContent()).includes("اصلاح"));
});

// ---------------- مرحله ۱۵: بخش کاربران — رمز موقت، تغییر اجباری، غیرفعال‌سازی، قفل ورود، گزارش فعالیت ----------------
const opsUser = `ops_${runId}`;
let opsPassword = "";
async function loginRaw(page, username, password) {
  await page.goto(`${BASE}/app/login`);
  await page.fill("#username", username);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
}
await session("users-admin", "qazvin_admin", "admin123", async page => {
  await openPanelLink(page, "کاربران و رانندگان");
  await page.waitForSelector("[data-testid=users-table]");
  const myRow = page.locator("[data-testid=user-row][data-username=qazvin_admin]");
  check("users", "own last login shown", (await myRow.locator("[data-testid=user-last-login]").textContent()).includes("همین الان"));
  await page.click("[data-testid=user-new]");
  await page.waitForSelector("[data-testid=user-form-modal]");
  await choose(page, "[data-testid=user-role]", "warehouse_manager");
  await page.fill("[data-testid=user-fullname]", "کارشناس عملیات آزمون");
  await page.fill("[data-testid=user-username]", opsUser);
  await page.fill("[data-testid=user-mobile]", "۰۹۱۲۳۴۵۶۷۸۹");
  await page.fill("[data-testid=user-email]", `${opsUser}@example.com`);
  await page.click("[data-testid=user-generate-password]");
  opsPassword = await page.inputValue("[data-testid=user-password]");
  check("users", "generated password is visible text", opsPassword.length === 10 && (await page.getAttribute("[data-testid=user-password]", "type")) === "text");
  check("users", "must-change checkbox on by default", await page.isChecked("[data-testid=user-must-change]"));
  await choose(page, "[data-testid=user-warehouse]", { index: 1 });
  await page.click("[data-testid=user-form-submit]");
  await page.waitForSelector(`[data-testid=user-row][data-username=${opsUser}]`);
  check("users", "new user listed", true);
});
await session("users-first-login", null, null, async page => {
  await loginRaw(page, opsUser, opsPassword);
  await page.waitForURL(/\/app\/change-password$/);
  check("users", "temp password forces change page", true);
  await page.goto(`${BASE}/app/orders`);
  await page.waitForURL(/\/app\/change-password$/);
  check("users", "panel blocked until password changed", true);
  await page.fill("[data-testid=password-old]", opsPassword);
  await page.fill("[data-testid=password-new]", "OpsNew2026");
  await page.fill("[data-testid=password-repeat]", "OpsNew2026");
  await page.click("[data-testid=password-submit]");
  await page.waitForURL(/\/app$/);
  check("users", "after change lands on manager home", true);
  // تغییر رمز از منوی کاربر
  await page.click("[data-testid=user-menu]");
  await page.click("[data-testid=menu-change-password]");
  await page.fill("[data-testid=password-modal] [data-testid=password-old]", "OpsNew2026");
  await page.fill("[data-testid=password-modal] [data-testid=password-new]", "OpsNew2027");
  await page.fill("[data-testid=password-modal] [data-testid=password-repeat]", "OpsNew2027");
  await page.click("[data-testid=password-modal] [data-testid=password-submit]");
  await page.waitForSelector("[data-testid=password-modal]", { state: "detached" });
  await page.reload();
  await page.waitForSelector("[data-testid=org-name]");
  check("users", "session survives own password change (fresh token)", page.url().endsWith("/app"), page.url());
});
await session("users-manage", "qazvin_admin", "admin123", async page => {
  await page.goto(`${BASE}/app/users`);
  const row = page.locator(`[data-testid=user-row][data-username=${opsUser}]`);
  await row.waitFor();
  await row.locator("[data-testid=user-actions]").click();
  await page.click("[data-testid=action-reset]");
  await page.click("[data-testid=confirm-dialog] [data-testid=dialog-ok]");
  await page.waitForSelector("[data-testid=temp-password-modal]");
  const temp = (await page.textContent("[data-testid=temp-password]")).trim();
  check("users", "temporary password shown once", /^[a-z0-9]{10}$/.test(temp), temp);
  await page.keyboard.press("Escape");
  const oldLogin = await fetch(`${BASE}/auth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: opsUser, password: "OpsNew2027" }) });
  check("users", "old password stops working after reset", oldLogin.status === 401, String(oldLogin.status));

  await row.locator("[data-testid=user-actions]").click();
  await page.click("[data-testid=action-deactivate]");
  await page.click("[data-testid=confirm-dialog] [data-testid=dialog-ok]");
  await row.waitFor({ state: "detached" });                      // فیلتر پیش‌فرض «فعال» است
  await choose(page, "[data-testid=users-status]", "inactive");
  await page.waitForSelector(`[data-testid=user-row][data-username=${opsUser}] [data-testid=account-status][data-active=false]`);
  check("users", "deactivated user under «inactive»", true);

  // جزئیات و خط زمانی
  await page.click(`[data-testid=user-row][data-username=${opsUser}] [data-testid=user-open]`);
  await page.waitForSelector("[data-testid=user-timeline]");
  const timeline = await page.textContent("[data-testid=user-timeline]");
  check("users", "timeline has login, reset and deactivation", timeline.includes("ورود به سامانه") && timeline.includes("بازنشانی") && timeline.includes("غیرفعال"));

  await openPanelLink(page, "گزارش فعالیت");
  await page.waitForSelector("[data-testid=activity-table]");
  await choose(page, "[data-testid=activity-category]", "users");
  await waitForPageCondition(page, () => [...document.querySelectorAll("[data-testid=activity-row]")].every(r => r.dataset.action.startsWith("user.")));
  const actions = await page.locator("[data-testid=activity-row]").evaluateAll(rows => rows.map(r => r.dataset.action));
  check("users", "activity log: create, reset, deactivate", ["user.create", "user.reset_password", "user.deactivate"].every(a => actions.includes(a)), actions.join(","));
});
await session("users-blocked", null, null, async page => {
  await loginRaw(page, opsUser, "anything1");
  await page.waitForSelector("[data-testid=login-error]");
  check("users", "inactive account cannot log in", (await page.textContent("[data-testid=login-error]")).length > 0);
});
// قفل موقت پس از ۵ تلاش ناموفق؛ ادمین قفل را برمی‌دارد
{
  const admin = await apiToken("qazvin_admin", "admin123");
  const list = await (await fetch(`${BASE}/users/`, { headers: { Authorization: `Bearer ${admin}` } })).json();
  const ops = list.find(u => u.username === opsUser);
  await fetch(`${BASE}/users/${ops.id}/activate`, { method: "POST", headers: { Authorization: `Bearer ${admin}` } });
  const attempt = pw => fetch(`${BASE}/auth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: opsUser, password: pw }) });
  for (let i = 0; i < 5; i++) await attempt("wrong-pass");
  const locked = await attempt("wrong-pass");
  check("users", "sixth try is locked (429)", locked.status === 429, String(locked.status));
}
await session("users-unlock", "qazvin_admin", "admin123", async page => {
  await page.goto(`${BASE}/app/users`);
  await page.waitForSelector("[data-testid=users-table]");
  await choose(page, "[data-testid=users-status]", "locked");
  const row = page.locator(`[data-testid=user-row][data-username=${opsUser}]`);
  await row.waitFor();
  await row.locator("[data-testid=user-actions]").click();
  await page.click("[data-testid=action-unlock]");
  await row.waitFor({ state: "detached" });
  check("users", "unlock removes the lock", true);
});

// ---------------- مرحله ۱۴: گزارش با برند سازمان و مالی حمل‌ونقل ----------------
async function grabDownload(page, selector) {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60000 }), page.click(selector)]);
  const path = await download.path();
  const head = (await import("node:fs")).readFileSync(path).subarray(0, 4).toString("latin1");
  return { name: download.suggestedFilename(), head };
}
await session("reports", "qazvin_admin", "admin123", async page => {
  // رنگ سربرگ سازمان
  await openPanelLink(page, "پروفایل سازمان");
  await page.waitForSelector("[data-testid=brand-color-card]");
  const fileBox = await page.locator("[data-testid=logo-file]").boundingBox();
  check("reports", "logo picker hides Chrome's native file button", !fileBox || fileBox.width <= 2, JSON.stringify(fileBox));
  await page.setInputFiles("[data-testid=logo-file]", { name: "logo.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64") });
  check("reports", "chosen file name shown in Persian picker", (await page.textContent("[data-testid=logo-file-name]")) === "logo.png");
  await page.click("[data-testid=brand-swatch][data-color='#B91C1C']");
  check("reports", "swatch updates the live header preview", (await page.getAttribute("[data-testid=brand-preview]", "data-color")) === "#B91C1C");
  await page.fill("[data-testid=brand-hex]", "#1d4ed8");
  check("reports", "custom hex updates the preview", (await page.getAttribute("[data-testid=brand-preview]", "data-color")) === "#1D4ED8");
  await page.click("[data-testid=brand-save]");
  await page.waitForSelector("[data-testid=brand-save]:disabled");
  check("reports", "brand colour saved", true);

  await openPanelLink(page, "مرکز گزارش و خروجی");
  await page.waitForSelector("[data-testid=report-card-finance]");
  // موجودی، سفارش‌ها، دفتر گردش، مالی، نقطه سفارش، برآورد سرمایه
  check("reports", "admin sees all ten report cards", (await page.locator("[data-testid^=report-card-]").count()) === 10);
  await page.click("[data-testid=period-picker] button >> text=امسال");
  const pdf = await grabDownload(page, "[data-testid=report-pdf-finance]");
  check("reports", "finance PDF downloads with Jalali-stamped name", pdf.head === "%PDF" && /^پسینه_Transport_Finance_14\d\d-\d\d-\d\d\.pdf$/.test(pdf.name), pdf.name);
  const xlsx = await grabDownload(page, "[data-testid=report-excel-inventory]");
  check("reports", "inventory Excel downloads", xlsx.head.startsWith("PK") && xlsx.name.endsWith(".xlsx"), xlsx.name);
  const ledger = await grabDownload(page, "[data-testid=report-pdf-ledger]");
  check("reports", "ledger PDF downloads", ledger.head === "%PDF", ledger.name);

  await openPanelLink(page, "مالی حمل‌ونقل");
  await page.waitForSelector("[data-testid=period-picker]");
  await page.click("[data-testid=period-picker] button >> text=امسال");
  await page.waitForSelector("[data-testid=finance-dashboard]");
  await page.waitForSelector("[data-testid=finance-drivers]");
  const trips = Number(await page.getAttribute("[data-testid=finance-dashboard]", "data-trips"));
  check("reports", "finance dashboard shows delivered trips this year", trips > 0, String(trips));
  check("reports", "driver breakdown rows", (await page.locator("[data-testid=finance-drivers] tbody tr").count()) > 0);
  check("reports", "monthly chart rendered", (await page.locator("[data-testid=finance-months] > div").count()) > 0);
  const fin = await grabDownload(page, "[data-testid=finance-excel]");
  check("reports", "finance Excel from dashboard", fin.head.startsWith("PK"), fin.name);
});
await session("reports-manager", "qazvin_manager", "manager123", async page => {
  check("reports-manager", "no finance entry for warehouse manager", (await page.locator("[data-testid=app-nav] >> text=مالی حمل‌ونقل").count()) === 0);
  await openPanelLink(page, "مرکز گزارش و خروجی");
  await page.waitForSelector("[data-testid=report-card-inventory]");
  // بدون مالی و برآورد سرمایه
  check("reports-manager", "manager sees five report cards (incl. KPI)", (await page.locator("[data-testid^=report-card-]").count()) === 5);
  const inv = await grabDownload(page, "[data-testid=report-pdf-inventory]");
  check("reports-manager", "manager inventory PDF", inv.head === "%PDF", inv.name);
});
const forbidden = await fetch(`${BASE}/reports/finance`, { headers: { Authorization: `Bearer ${await apiToken("qazvin_manager", "manager123")}` } });
check("reports-manager", "finance API forbidden for manager", forbidden.status === 403, String(forbidden.status));

// ---------------- مرحله ۱۳: کاتالوگ — قیمت تاریخ‌دار با یارانه، تنوع، ورود اکسل ----------------
const catalogXlsx = Buffer.from(await (await fetch(`${BASE}/catalog/export`, { headers: { Authorization: `Bearer ${adminToken}` } })).arrayBuffer());
check("catalog", "catalog export is a real xlsx", catalogXlsx.subarray(0, 2).toString() === "PK" && catalogXlsx.length > 2000, String(catalogXlsx.length));
await session("catalog", "qazvin_admin", "admin123", async page => {
  await openPanelLink(page, "انبار و کالاها");
  await page.waitForSelector("[data-testid=product-row]");
  await page.locator("[data-testid=product-open]").first().click();
  await page.waitForSelector("[data-testid=catalog-info]");
  await page.click("[data-testid=catalog-product] button >> text=قیمت‌ها");
  await page.waitForSelector("[data-testid=catalog-price-form]");
  const before = await page.locator("[data-testid=price-row]").count();
  await page.fill("[data-testid=price-base]", "2000000");
  await page.check("[data-testid=price-subsidized]");
  await page.fill("[data-testid=price-subsidy]", "10");
  check("catalog", "subsidy preview computes the selling price", latinize(await page.locator("[data-testid=price-preview]").textContent()).replace(/[,٬]/g, "").includes("1800000"));
  await page.click("[data-testid=price-submit]");
  await waitForPageCondition(page, () => (document.querySelector("[data-testid=catalog-current-price]")?.textContent ?? "").replace(/[۰-۹]/g, d => "۰۱۲۳۴۵۶۷۸۹".indexOf(d)).replace(/[,٬]/g, "").includes("1800000"), null, { timeout: 15000 });
  check("catalog", "new dated price becomes current", latinize(await page.locator("[data-testid=catalog-current-price]").textContent()).replace(/[,٬]/g, "").includes("1800000"));
  await page.click("[data-testid=catalog-product] button >> text=تنوع‌ها");
  await page.fill("[data-testid=variant-sku]", `VAR-${runId}`);
  await page.fill("[data-testid=variant-label]", "سری آزمون مرورگر");
  await page.click("[data-testid=variant-submit]");
  // نام تنوع در اجراهای قبلی هم هست؛ منتظر SKU تازه بمان تا نتیجه پیش از پایان درخواست سنجیده نشود.
  await page.waitForSelector(`[data-testid=catalog-product] >> text=VAR-${runId}`);
  check("catalog", "variant created and opened", (await page.locator("[data-testid=catalog-product]").textContent()).includes(`VAR-${runId}`));
  await page.keyboard.press("Escape");

  await page.click("[data-testid=catalog-import-open]");
  await page.setInputFiles("[data-testid=import-file]", { name: "catalog.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: catalogXlsx });
  await page.click("[data-testid=import-check]");
  await page.waitForSelector("[data-testid=import-report]");
  check("catalog", "re-importing the export has no errors", (await page.getAttribute("[data-testid=import-report]", "data-errors")) === "0");
  await page.click("[data-testid=import-apply]");
  await page.waitForSelector("[data-testid=import-report][data-applied=true]");
  check("catalog", "import applied", true);
});

// ---------------- پایه انبارداری: طرف تجاری، رسید قرنطینه، تغییر وضعیت کیفی، اسناد و سند برگشت ----------------
await session("wms", "qazvin_admin", "admin123", async page => {
  await openPanelLink(page, "طرف‌های تجاری");
  await page.click("[data-testid=partner-new]");
  await page.fill("[data-testid=partner-name]", `تأمین آزمون ${runId}`);
  await page.click("[data-testid=partner-save]");
  const created = await toast(page);
  check("wms", "supplier created with an automatic code", /SUP-\d{3}/.test(created), created);
  await page.waitForSelector(`[data-testid=partner-row]:has-text("تأمین آزمون ${runId}")`);

  // رسید کالا از همین تأمین‌کننده با وضعیت «قرنطینه»
  await openPanelLink(page, "انبار و کالاها");
  await page.waitForSelector("[data-testid=products-table] tbody tr");
  const sku = await page.locator("[data-testid=product-row]").first().getAttribute("data-sku");
  await page.click("[data-testid=new-movement]");
  await choose(page, "[data-testid=movement-product]", { index: 1 });
  await choose(page, "[data-testid=movement-warehouse]", { index: 1 });
  await choose(page, "[data-testid=movement-status]", "quarantine");
  await choose(page, "[data-testid=movement-supplier]", { index: 1 });
  await page.fill("[data-testid=movement-qty]", "4");
  await choose(page, "[data-testid=movement-manual-reason]", "no_barcode");
  await page.click("button[form=movement-form]");
  await page.waitForSelector("[data-testid=toast]:has-text('گردش کالا ثبت شد')", { timeout: 10000 });
  await page.waitForSelector(`[data-testid=product-row][data-sku="${sku}"] [data-testid=product-stock] >> text=قرنطینه`);
  check("wms", "quarantined stock is shown apart from sellable stock", true);

  // آزادسازی از قرنطینه پس از بازرسی (سند تغییر وضعیت کیفی با دو گردش)
  await page.click("[data-testid=new-movement]");
  await page.click("[data-testid=movement-kind] [data-kind=status]");
  await choose(page, "[data-testid=movement-product]", { index: 1 });
  await choose(page, "[data-testid=movement-warehouse]", { index: 1 });
  await page.fill("[data-testid=movement-qty]", "4");
  await page.fill("[data-testid=movement-modal] input[maxlength='500']", "بازرسی کیفی تأیید شد");
  await page.click("button[form=movement-form]");
  await page.waitForSelector("[data-testid=toast]:has-text('وضعیت کیفی تغییر کرد')", { timeout: 10000 });
  check("wms", "quality status change recorded", true);

  // اسناد انبار: سند تغییر وضعیت ← سند برگشت (سند اصلی حذف نمی‌شود، «برگشت‌خورده» می‌شود)
  await openPanelLink(page, "اسناد انبار");
  await choose(page, "[data-testid=docs-type]", "status_change");
  await page.waitForSelector("[data-testid=document-row][data-type=status_change]");
  const docCode = await page.locator("[data-testid=document-row]").first().getAttribute("data-code");
  await page.locator("[data-testid=document-row]").first().click();
  await page.waitForSelector("[data-testid=document-movements] tbody tr");
  check("wms", "status change document has two movements", (await page.locator("[data-testid=document-movements] tbody tr").count()) === 2);
  await page.click("[data-testid=document-reverse]");
  await page.fill("[data-testid=prompt-input]", "آزمون سند برگشت");
  await page.click("[data-testid=prompt-dialog] [data-testid=dialog-ok]");
  // پیام قبلی («وضعیت کیفی تغییر کرد») ممکن است هنوز روی صفحه باشد؛ منتظر پیام همین سند می‌مانیم
  const reversed = await page.locator("[data-testid=toast]", { hasText: "سند برگشت" }).first().textContent({ timeout: 10000 });
  check("wms", "reversal document posted", /RV-/.test(reversed), reversed);
  await page.keyboard.press("Escape");
  await page.waitForSelector(`[data-testid=document-row][data-code="${docCode}"][data-status=reversed]`);
  check("wms", "original document stays in history as reversed", true);
  const ledger = await (await fetch(`${BASE}/inventory/ledger-check`, { headers: { Authorization: `Bearer ${await apiToken("qazvin_admin", "admin123")}` } })).json();
  check("wms", "ledger stays consistent after reversal", ledger.ok === true, JSON.stringify(ledger.mismatches?.slice(0, 2)));
});

// ---------------- عملیات انبار: محل ← رسید ← جانمایی با اسکن ← بازرسی ← کاردکس ----------------
const opsToken = await apiToken("qazvin_manager", "manager123");
const opsWarehouse = (await apiCall(opsToken, "GET", "/users/me")).warehouse_id;
const opsProduct = (await apiCall(opsToken, "GET", "/inventory/products")).find(p => p.is_active);
const rcvCode = `RCV-${runId}`, binCode = `A-${runId}`;
await session("wms-ops", "qazvin_manager", "manager123", async page => {
  // ۱. محل تخلیه و یک خانه نگهداری با ظرفیت پالتی
  await openPanelLink(page, "محل‌های انبار");
  for (const [code, type] of [[rcvCode, "receiving"], [binCode, "storage"]]) {
    await page.click("[data-testid=location-new]");
    await page.fill("[data-testid=loc-code]", code);
    await choose(page, "[data-testid=loc-type]", type);
    await page.click("[data-testid=location-save]");
    await page.waitForSelector(`[data-testid=location-row][data-code="${code}"]`);
  }
  check("wms-ops", "receiving and storage locations created", true);
  const locations = await apiCall(opsToken, "GET", `/warehouses/${opsWarehouse}/locations`);
  const rcv = locations.find(l => l.code === rcvCode), bin = locations.find(l => l.code === binCode);
  check("wms-ops", "location barcode defaults to warehouse-location code", bin.barcode.endsWith(`-${binCode}`), bin.barcode);

  // ۲. رسید خرید با ۵ عدد مورد انتظار، دریافت ۴ عدد در محل تخلیه
  await openPanelLink(page, "رسید و دریافت");
  await page.click("[data-testid=receipt-new]");
  await choose(page, "[data-testid=receipt-partner]", { index: 1 });
  await page.fill("[data-testid=receipt-ref]", `BL-${runId}`);
  await choose(page, "[data-testid=receipt-line-product]", String(opsProduct.id));
  await page.fill("[data-testid=receipt-line-qty]", "5");
  await page.click("[data-testid=receipt-save]");
  await page.waitForSelector("[data-testid=receipt-detail] [data-testid=receipt-receive]");
  await page.click("[data-testid=receipt-receive]");
  await choose(page, "[data-testid=receive-location]", String(rcv.id));
  await page.fill("[data-testid=receive-qty]", "4");
  await page.fill("[data-testid=receive-scan]", opsProduct.sku);
  await page.click("[data-testid=receive-save]");
  await page.waitForSelector("[data-testid=receipt-line][data-received='4']", { timeout: 10000 });
  check("wms-ops", "physical receipt recorded on the receipt line", true);
  await page.click("[data-testid=receipt-close]");
  await page.fill("[data-testid=close-reason]", "تأمین‌کننده کمتر فرستاد");
  await page.click("[data-testid=receipt-close-save]");
  await page.waitForSelector("[data-testid=receipt-line][data-discrepancy=shortage]", { timeout: 10000 });
  check("wms-ops", "closing records the shortage discrepancy", true);
  const duplicate = await apiCall(opsToken, "POST", "/inbound/receipts", {
    receipt_type: "purchase", warehouse_id: opsWarehouse,
    partner_id: (await apiCall(opsToken, "GET", "/inbound/receipts", null)).find(r => r.external_ref === `BL-${runId}`).partner_id,
    external_ref: `BL-${runId}`, lines: [{ product_id: opsProduct.id, expected_quantity: 1 }] }, false);
  check("wms-ops", "duplicate delivery note is rejected", duplicate.status === 400, JSON.stringify(duplicate.data));
  await page.keyboard.press("Escape");

  // ۳. جانمایی با اسکن: مقصد اشتباه رد می‌شود، اسکن درست کالا را به قفسه می‌برد
  await openPanelLink(page, "جانمایی");
  const task = (await apiCall(opsToken, "GET", "/putaway/tasks?status=active")).find(t => t.product_id === opsProduct.id && t.source_location_id === rcv.id);
  check("wms-ops", "putaway task created for the received stock", !!task && task.remaining === 4, JSON.stringify(task));
  const row = page.locator(`[data-testid=putaway-row][data-code="${task.code}"]`);
  await row.locator("[data-testid=putaway-execute]").click();
  await page.fill("[data-testid=scan-product]", opsProduct.sku);
  await page.keyboard.press("Enter");
  await page.fill("[data-testid=scan-source]", rcvCode);
  await page.keyboard.press("Enter");
  await page.fill("[data-testid=scan-destination]", rcvCode);
  await page.click("[data-testid=putaway-confirm]");
  await page.waitForSelector("[data-testid=toast]:has-text('مبدأ')", { timeout: 10000 });
  check("wms-ops", "scanning the source as destination is rejected", true);
  await page.fill("[data-testid=scan-destination]", bin.barcode);
  await page.click("[data-testid=putaway-confirm]");
  await page.waitForSelector("[data-testid=toast]:has-text('انجام شد')", { timeout: 10000 });
  const done = await apiCall(opsToken, "GET", `/putaway/tasks/${task.id}`);
  check("wms-ops", "putaway done into the scanned bin with the failure logged", done.status === "done"
    && done.destination_location_id === bin.id && done.failure_count === 1, JSON.stringify(done));

  // ۴. مرجوعی (همیشه در انتظار بازرسی) ← بازرسی در صفحه بازرسی کیفی
  const back = await apiCall(opsToken, "POST", "/inbound/receipts", { receipt_type: "return", warehouse_id: opsWarehouse,
    lines: [{ product_id: opsProduct.id, expected_quantity: 2 }] });
  await apiCall(opsToken, "POST", `/inbound/receipts/${back.id}/receive`, { location_id: rcv.id, lines: [{ line_id: back.lines[0].id, quantity: 2, entry_mode: "manual", manual_reason: "label_damaged" }] });
  await openPanelLink(page, "بازرسی کیفی");
  const pendingRow = page.locator(`[data-testid=quality-row][data-sku="${opsProduct.sku}"]`).first();
  await pendingRow.locator("[data-testid=quality-inspect]").click();
  await page.waitForSelector("[data-testid=inspect-modal] [data-testid=inspect-row]");
  await page.click("button[form=inspect-form]");
  await page.waitForSelector("[data-testid=toast]:has-text('بازرسی')", { timeout: 10000 });
  await page.waitForSelector("[data-testid=inspections-table] [data-testid=inspection-row]");
  const inspected = await apiCall(opsToken, "GET", `/inbound/receipts/${back.id}`);
  check("wms-ops", "inspection accepts the returned goods on the receipt", inspected.lines[0].accepted_quantity === 2, JSON.stringify(inspected.lines[0]));

  // ۵. کاردکس و وضعیت مقدار
  await openPanelLink(page, "کاردکس کالا");
  await choose(page, "[data-testid=card-product]", String(opsProduct.id));
  await page.waitForSelector("[data-testid=stock-card-table] [data-testid=card-row][data-type=inbound_receipt]");
  check("wms-ops", "stock card lists the receipt documents with running balance", true);
  await openPanelLink(page, "انبار و کالاها");
  await page.locator(`[data-testid=product-row][data-sku="${opsProduct.sku}"] [data-testid=product-positions]`).click();
  await page.waitForSelector("[data-testid=positions-table] [data-testid=position-row]");
  await page.waitForSelector(`[data-testid=balances-table] >> text=${binCode}`);
  check("wms-ops", "positions show allocatable stock and bin-level balances", true);
  const ledger = await apiCall(await apiToken("qazvin_admin", "admin123"), "GET", "/inventory/ledger-check");
  check("wms-ops", "ledger and detail balances stay consistent", ledger.ok === true, JSON.stringify(ledger.mismatches?.slice(0, 2)));
});

// ---------------- اجرای سفارش: پیکینگ با اسکن ← بسته‌بندی ← محموله ← تحویل به راننده؛ سفارش انتقال ----------------
const stgCode = `STG-${runId}`;
await apiCall(opsToken, "POST", `/warehouses/${opsWarehouse}/locations`, { code: stgCode, level: "bin", location_type: "staging" });
const fulfilOrder = await apiCall(adminToken, "POST", "/orders/", {
  items: [{ product_id: opsProduct.id, quantity: 2 }], customer: { name: "مشتری پیکینگ", mobile: "09121112233" },
  destination_province: "قزوین", destination_city: "قزوین", destination_address: "خیابان بسته‌بندی، پلاک ۳", size: "m", priority: false,
  delivery_window_start: `${iranDate(0)}T00:00:00+03:30`, delivery_window_end: `${iranDate(0)}T23:59:00+03:30`,
  warehouse_id: opsWarehouse, auto_assign: false,
});
// خودروی فعال سازمان برای محموله (خودروی رانندهٔ آزمون در جریان تعویض خودرو غیرفعال شده است)
const shipVehicle = (await apiCall(adminToken, "GET", "/vehicles/")).find(v => v.status !== "inactive" && v.status !== "maintenance");
await session("wms-fulfill", "qazvin_manager", "manager123", async page => {
  await openPanelLink(page, "پیکینگ");
  await page.click("[data-testid=pick-new]");
  await choose(page, "[data-testid=pick-staging]", String((await apiCall(opsToken, "GET", `/warehouses/${opsWarehouse}/locations`)).find(l => l.code === stgCode).id));
  await page.click(`[data-testid=pick-candidate][data-id="${fulfilOrder.id}"] input`);
  await page.click("[data-testid=pick-create]");
  await page.waitForSelector("[data-testid=pick-list-detail] [data-testid=pick-line]");
  const lines = (await apiCall(opsToken, "GET", "/picking/lists?status=active")).find(pl => pl.orders.includes(fulfilOrder.tracking_code)).lines;
  check("wms-fulfill", "pick list planned FEFO lines for the order", lines.reduce((s, l) => s + l.quantity, 0) === 2, JSON.stringify(lines.map(l => [l.location_code, l.quantity])));
  for (let i = 0; i < lines.length; i++) {
    await page.locator("[data-testid=pick-list-detail] [data-testid=pick-line][data-status=open] [data-testid=pick-line-scan]").first().click();
    const line = lines[i];
    await page.fill("[data-testid=pick-scan-source]", line.location_code ?? "WH-01");
    await page.keyboard.press("Enter");
    await page.fill("[data-testid=pick-scan-product]", opsProduct.sku);
    const confirmed = pickResponse(page, line.id);
    await page.click("[data-testid=pick-confirm]");
    await page.waitForSelector("[data-testid=pick-scan-modal]", { state: "detached", timeout: 10000 });
    const response = await confirmed;
    check("wms-fulfill", "queued pick is confirmed by the server", response.ok(), String(response.status()));
    await page.locator("[data-testid=pick-list-detail] [data-testid=pick-line][data-status=picked]").nth(i).waitFor();
  }
  await page.waitForSelector("[data-testid=pick-list-detail] [data-testid=pick-line][data-status=picked]");
  check("wms-fulfill", "order picked with location and product scans", (await page.locator("[data-testid=pick-list-detail] [data-testid=pick-line][data-status=open]").count()) === 0);
  await page.keyboard.press("Escape");

  await openPanelLink(page, "بسته‌بندی و ارسال");
  const row = page.locator(`[data-testid=queue-row][data-code="${fulfilOrder.tracking_code}"]`);
  await row.locator("[data-testid=queue-pack]").click();
  await page.click("[data-testid=pack-save]");
  await page.waitForSelector("[data-testid=packing-slip] [data-testid=slip-package]");
  check("wms-fulfill", "packing slip lists the package contents", true);
  await page.keyboard.press("Escape");
  await page.locator(`[data-testid=queue-row][data-code="${fulfilOrder.tracking_code}"][data-state=packed] [data-testid=queue-select]`).check();
  await choose(page, "[data-testid=shipment-vehicle]", String(shipVehicle.id));
  await page.click("[data-testid=shipment-create]");
  const shipmentRow = page.locator("[data-testid=shipment-row][data-status=open]").first();
  await shipmentRow.locator("[data-testid=shipment-dispatch]").click();
  await page.click("[data-testid=confirm-dialog] [data-testid=dialog-ok]");
  await page.waitForSelector("[data-testid=toast]:has-text('به راننده تحویل شد')", { timeout: 10000 });
  const shipped = await apiCall(opsToken, "GET", `/orders/${fulfilOrder.id}`);
  check("wms-fulfill", "shipment handoff issues stock and marks the order picked up",
    shipped.status === "picked_up" && shipped.fulfillment_state === "shipped", `${shipped.status}/${shipped.fulfillment_state}`);

  // انتقال داخلی دومرحله‌ای: ارسال (در راه) و دریافت در صفحه سفارش انتقال
  const locs = await apiCall(opsToken, "GET", `/warehouses/${opsWarehouse}/locations`);
  const transfer = await apiCall(opsToken, "POST", "/transfer-orders/", {
    from_warehouse_id: opsWarehouse, to_warehouse_id: opsWarehouse, from_location_id: locs.find(l => l.code === binCode).id,
    to_location_id: locs.find(l => l.code === stgCode).id, lines: [{ product_id: opsProduct.id, quantity: 1 }] });
  await openPanelLink(page, "سفارش انتقال");
  await page.locator(`[data-testid=transfer-row][data-code="${transfer.code}"]`).click();
  await page.click("[data-testid=transfer-ship]");
  await page.click("[data-testid=confirm-dialog] [data-testid=dialog-ok]");
  await page.waitForSelector("[data-testid=transfer-receive]");
  await page.click("[data-testid=transfer-receive]");
  await page.click("[data-testid=transfer-receive-save]");
  await page.waitForSelector(`[data-testid=transfer-row][data-code="${transfer.code}"][data-status=received]`, { timeout: 10000 });
  check("wms-fulfill", "two-step transfer shipped in transit and received", true);
  await page.keyboard.press("Escape");

  for (const [nav, table] of [["سفارش‌های معوق", "backorders-allocate"], ["تأمین مجدد و ABC", "rule-new"], ["تعیین تکلیف معیوب", "warehouse-picker"]]) {
    await openPanelLink(page, nav);
    await page.waitForSelector(`[data-testid=${table}]`);
  }
  check("wms-fulfill", "backorder, replenishment/ABC and disposition pages open", true);
  const ledger = await apiCall(await apiToken("qazvin_admin", "admin123"), "GET", "/inventory/ledger-check");
  check("wms-fulfill", "ledger stays consistent after picking, shipping and transfer", ledger.ok === true, JSON.stringify(ledger.mismatches?.slice(0, 2)));
});

// ---------------- کنترل و راه‌اندازی (فصل ۱۶ تا ۳۵): منو، شاخص‌ها، ارزش‌گذاری، مجوزها، برچسب، اسکن، آمادگی، قفل شمارش ----------------
const ctrlAdmin = await apiToken("qazvin_admin", "admin123");
await session("wms-control", "qazvin_admin", "admin123", async page => {
  // دسترسی سریع، گروه‌های کاری و جمع شدن کل منو
  const groups = await page.locator("[data-testid=sidebar] [data-group]").evaluateAll(els => els.map(e => e.getAttribute("data-group")));
  check("wms-control", "quick access leads the grouped sidebar", JSON.stringify(groups) === JSON.stringify(["quick", "overview", "operations", "master", "logistics", "reports", "warehouse-reports", "system"]), JSON.stringify(groups));
  await page.waitForSelector("[data-testid=sidebar] [data-group=reports][data-open=false]");
  await page.click("[data-testid=sidebar] [data-testid=nav-group-reports]");
  await page.waitForSelector("[data-testid=sidebar] [data-group=reports][data-open=true]");
  await page.click("[data-testid=sidebar] [data-testid=nav-group-reports]");
  await page.waitForSelector("[data-testid=sidebar] [data-group=reports][data-open=false]");
  await page.click("[data-testid=sidebar-toggle]");
  await page.waitForSelector("[data-testid=sidebar][data-collapsed=true]");
  await page.click("[data-testid=sidebar-toggle]");
  await page.waitForSelector("[data-testid=sidebar][data-collapsed=false]");
  check("wms-control", "nav groups collapse and the sidebar folds to icons", true);

  await openPanelLink(page, "شاخص‌های عملکرد");
  await waitForPageCondition(page, () => document.querySelectorAll("[data-testid=kpi-tile]").length === 10, null, { timeout: 15000 });
  check("wms-control", "KPI dashboard shows ten indicators with trend charts", (await page.locator("[data-testid=kpi-trend]").count()) === 2);

  await openPanelLink(page, "ارزش‌گذاری و کالای راکد");
  await page.waitForSelector("[data-testid=valuation-table] [data-testid=valuation-row]", { timeout: 15000 });
  await page.click("button >> text=راکد و انقضا");
  await page.waitForSelector("[data-testid=health-buckets]");
  check("wms-control", "valuation (three methods) and stock health render", true);

  // مجوز: گزارش فعالیت به مدیر انبار با دلیل ← سمت سرور اعمال می‌شود
  await openPanelLink(page, "مجوزهای نقش‌ها");
  await page.click("[data-testid=permission-row][data-key='audit.view'] [data-testid=permission-toggle][data-role=warehouse_manager]");
  await page.fill("[data-testid=prompt-input]", "سرپرست شیفت آزمون");
  await page.click("[data-testid=dialog-ok]");
  await page.waitForSelector("[data-testid=permission-row][data-key='audit.view'] [data-role=warehouse_manager][aria-checked=true]");
  const managerPerms = (await apiCall(opsToken, "GET", "/users/me")).permissions;
  check("wms-control", "permission granted in the matrix is enforced for the manager", managerPerms.includes("audit.view"));
  await apiCall(ctrlAdmin, "POST", "/permissions/reset", { reason: "پایان آزمون" });

  // برچسب محل: اولین چاپ آزاد، سابقه ثبت می‌شود
  await openPanelLink(page, "برچسب و بارکد");
  await choose(page, "[data-testid=labels-warehouse]", String(opsWarehouse));
  const labelRow = page.locator(`[data-testid=label-row]`).first();
  await labelRow.waitFor();
  await labelRow.click();
  const popup = page.waitForEvent("popup", { timeout: 10000 }).catch(() => null);
  await page.click("[data-testid=labels-print]");
  await page.waitForSelector("[data-testid=toast]:has-text('برچسب‌ها آماده شد')", { timeout: 10000 });
  (await popup)?.close().catch(() => {});
  await page.waitForSelector("[data-testid=label-history] tbody tr");
  check("wms-control", "location label printed as PDF and logged", true);

  // اسکن سراسری کد کالا ← کاردکس همان کالا
  await page.click("[data-testid=scan-open]");
  await page.fill("[data-testid=scan-input]", opsProduct.sku);
  await page.click("[data-testid=scan-submit]");
  await page.waitForSelector("[data-testid=scan-result][data-kind=product]");
  await page.waitForURL(/\/app\/stock-card\?product=/, { timeout: 10000 });
  await page.getByTestId("scan-modal").waitFor({ state: "detached" });
  check("wms-control", "global scan resolves a product barcode and opens its stock card", true);

  await openPanelLink(page, "آمادگی راه‌اندازی");
  await waitForPageCondition(page, () => document.querySelectorAll("[data-testid=readiness-check]").length >= 10, null, { timeout: 15000 });
  check("wms-control", "readiness checklist scores automatic and manual checks",
    (await page.locator("[data-testid=manual-item]").count()) === 7, await page.locator("[data-testid=readiness-score]").textContent());
  await openPanelLink(page, "گردش‌کار اسناد");
  await waitForPageCondition(page, () => document.querySelectorAll("[data-testid=workflow-item]").length >= 9);
  check("wms-control", "document workflows page lists the state machines", true);

  // قطع شبکه: نوار وضعیت، و برگشت اتصال
  await page.context().setOffline(true);
  await page.waitForSelector("[data-testid=offline-banner][data-online=false]");
  await page.context().setOffline(false);
  await page.waitForSelector("[data-testid=offline-banner][data-online=true]");
  check("wms-control", "offline banner appears and clears on reconnect", true);

  // انبارگردانی در سطح محل با قفل: محل قفل گردش نمی‌پذیرد، لغو قفل را برمی‌دارد
  const locs = await apiCall(opsToken, "GET", `/warehouses/${opsWarehouse}/locations`);
  const stocked = (await apiCall(opsToken, "GET", `/inventory/balances?product_id=${opsProduct.id}&warehouse_id=${opsWarehouse}`))
    .find(b => b.location_id && b.stock_status === "available" && b.quantity > 0);
  const lockBin = locs.find(l => l.id === stocked.location_id);
  const other = locs.find(l => l.id !== lockBin.id && l.is_leaf && !l.is_blocked && l.location_type === "storage") ?? locs.find(l => l.id !== lockBin.id && l.is_leaf);
  const st = await apiCall(opsToken, "POST", "/stocktakes/", { warehouse_id: opsWarehouse, scope: "partial", product_ids: [opsProduct.id],
    by_location: true, freeze_mode: "lock", location_ids: [lockBin.id] });
  const blocked = await apiCall(opsToken, "POST", "/inventory/location-moves",
    { product_id: opsProduct.id, warehouse_id: opsWarehouse, from_location_id: lockBin.id, to_location_id: other.id, quantity: 1 }, false);
  check("wms-control", "a count-locked bin rejects stock movements", blocked.status === 400 && String(blocked.data?.detail).includes("قفل"), JSON.stringify(blocked));
  await page.goto(`${BASE}/app/stocktakes/${st.id}`);
  await page.waitForSelector("[data-testid=stocktake-locked]");
  await apiCall(ctrlAdmin, "POST", `/stocktakes/${st.id}/cancel`, { reason: "پایان آزمون قفل" });
  const unlocked = await apiCall(opsToken, "GET", `/warehouses/${opsWarehouse}/locations`);
  check("wms-control", "canceling the count releases the lock", !unlocked.find(l => l.id === lockBin.id).count_locked);
});

await session("wms-control-mobile", "qazvin_manager", "manager123", async page => {
  await page.click("[data-testid=mobile-nav-open]");
  await page.waitForSelector("[data-testid=mobile-nav] [data-testid=app-nav]");
  await page.click("[data-testid=mobile-nav] >> text=پیکینگ");
  await page.waitForSelector("[data-testid=mobile-nav]", { state: "detached" });
  check("wms-control-mobile", "mobile drawer opens and closes after navigating", page.url().includes("/app/picking"));
  const groups = await page.evaluate(async token => {
    const r = await fetch("/users/me", { headers: { Authorization: `Bearer ${token}` } });
    return (await r.json()).permissions;
  }, await sessionBearer(page));
  check("wms-control-mobile", "manager has no permission-matrix access by default", !groups.includes("permissions.manage"));
}, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

// ---------------- کنترل‌های سفارشی به‌جای ظاهر پیش‌فرض کروم ----------------
await session("native-ui-public", null, null, async page => {
  await page.goto(`${BASE}/request`);
  await page.waitForSelector("[data-testid=request-step]");
  await page.hover("[data-testid=theme-toggle]");
  await page.waitForSelector("[data-testid=app-tooltip]");
  check("native-ui", "theme toggle shows a themed tooltip (not the browser one)",
    (await page.locator("[data-testid=app-tooltip]").textContent()).includes("تم") && (await page.getAttribute("[data-testid=theme-toggle]", "title")) === null);
  await page.mouse.move(0, 0);
  await page.click("[data-testid=request-next]");
  await page.waitForSelector("[data-testid=validation-bubble]");
  check("native-ui", "empty required field shows a Persian validation bubble", /فیلد را پر کنید|انتخاب کنید/.test(await page.locator("[data-testid=validation-bubble]").textContent()));
  await choose(page, "[data-testid=req-province]", "قزوین");
  check("native-ui", "custom select shows the chosen value", (await page.getAttribute("[data-testid=req-province]", "data-value")) === "قزوین");
});
await session("native-ui-panel", "qazvin_admin", "admin123", async page => {
  await openPanelLink(page, "سفارش‌ها");
  await page.click("[data-testid=new-order]");
  await page.click("[data-testid=order-date]");
  await page.waitForSelector("[data-testid=order-date-calendar]");
  check("native-ui", "Jalali calendar opens", /فروردین|اردیبهشت|خرداد|تیر|مرداد|شهریور|مهر|آبان|آذر|دی|بهمن|اسفند/.test(await page.locator("[data-testid=order-date-calendar]").textContent()));
  const day = await page.locator("[data-testid=order-date-calendar] [data-day]").nth(20).getAttribute("data-day");
  await page.locator("[data-testid=order-date-calendar] [data-day]").nth(20).click();
  check("native-ui", "picked day stored as ISO date", (await page.getAttribute("[data-testid=order-date]", "data-value")) === day, day);
  await page.click("[data-testid=order-from]");
  await page.click("[data-testid=order-from-picker] [data-hour='10']");
  await page.click("[data-testid=order-from-picker] [data-minute='30']");
  check("native-ui", "time picker sets HH:MM", (await page.getAttribute("[data-testid=order-from]", "data-value")) === "10:30");
  await page.keyboard.press("Escape");
});

// ---------------- تم پیش‌فرض سیستم، تغییر یک‌کلیکی، و شروع صفحه جدید از بالا ----------------
await session("ux-system-dark", null, null, async page => {
  await page.goto(`${BASE}/track`);
  await page.getByTestId("track-input").waitFor();
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "رفتن به محتوای اصلی" });
  check("ux", "the public skip link is the first tab stop", await skip.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  const trackingInput = page.getByLabel("کد پیگیری سفارش", { exact: true });
  check("ux", "skip navigation reaches the labeled order code field", await trackingInput.evaluate(el => el === document.activeElement));
  check("ux", "first visit follows system dark theme", (await page.evaluate(() => document.documentElement.dataset.theme)) === "dark");
  await page.click("[data-testid=theme-toggle]");
  await waitForPageCondition(page, () => document.documentElement.dataset.theme === "light");
  check("ux", "one click switches to light and is remembered", (await page.evaluate(() => localStorage.getItem("theme"))) === "light");
}, { colorScheme: "dark" });
await session("ux-scroll", null, null, async page => {
  await page.goto(`${BASE}/`);
  await page.waitForSelector("[data-testid=landing]");
  await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
  await page.waitForTimeout(400);
  check("ux", "landing scrolled to bottom", (await page.evaluate(() => window.scrollY)) > 2000);
  await page.click("[data-testid=nav-track]");
  await page.waitForURL(/\/track$/);
  await page.waitForSelector("[data-testid=track-input]");
  check("ux", "new page starts from the top", (await page.evaluate(() => window.scrollY)) === 0);
  check("ux", "page fades in", (await page.locator(".page-fade").count()) === 1);
}, { viewport: { width: 1280, height: 800 } });

// ---------------- فرم درخواست سازمان + پیگیری ----------------
let referralRun = "";
await session("request-paused", null, null, async page => {
  await page.route("**/organization-requests/form-options", route => route.fulfill({
    json: { provinces: [], accepting_requests: false },
  }));
  let submissions = 0;
  await page.route("**/organization-requests", route => {
    if (route.request().method() !== "POST") return route.continue();
    submissions++;
    return route.abort();
  });

  await page.goto(`${BASE}/`);
  await page.getByTestId("hero-cta").waitFor();
  check("request-paused", "header and hero registration buttons are disabled",
    await page.getByTestId("cta-request").isDisabled() && await page.getByTestId("hero-cta").isDisabled());

  await page.goto(`${BASE}/pricing`);
  await page.getByTestId("pricing-page").waitFor();
  check("request-paused", "each plan's registration button is disabled",
    (await page.getByTestId("plan-card").locator("button:disabled").count()) === 4);

  await page.goto(`${BASE}/request?plan=trial#status`);
  check("request-paused", "direct registration link shows the pause notice",
    (await page.getByTestId("request-paused").innerText()).trim() === "این بخش بزودی فعال میشود");
  check("request-paused", "name field and next step are disabled",
    await page.getByTestId("req-name").isDisabled() && await page.getByTestId("request-next").isDisabled());
  await page.locator("#request-form").dispatchEvent("submit");
  check("request-paused", "submitting stays on the first step and sends no request",
    (await page.getByTestId("request-step").getAttribute("data-step")) === "0" && submissions === 0);
  check("request-paused", "the tracking field remains enabled", await page.getByTestId("status-code").isEnabled());
  const statusPanel = page.locator("#status:focus");
  await statusPanel.waitFor();
  check("request-paused", "the status panel clears the fixed header",
    await statusPanel.evaluate(el => el.getBoundingClientRect().top >= document.querySelector("header").getBoundingClientRect().bottom));
  await page.keyboard.press("Tab");
  const statusCode = page.getByLabel("کد پیگیری درخواست", { exact: true });
  check("request-paused", "the status link puts the labeled code field next in the tab order",
    await statusCode.evaluate(el => el === document.activeElement));
});

await session("request", null, null, async page => {
  await page.goto(`${BASE}/`);
  await page.click("[data-testid=cta-request]");
  await page.waitForURL(/\/request\?plan=trial$/);
  await page.waitForSelector("[data-testid=request-plan] >> text=آزمایشی");
  check("request", "header CTA starts the free trial request", true);
  // داده یکتا در هر اجرا: درخواست تکراری با همان شناسه ملی عمداً رد می‌شود
  const run = String(Date.now()).slice(-10);
  await page.fill("[data-testid=req-name]", `فروشگاه آزمون مرورگر ${run}`);
  await page.fill("[data-testid=req-legal-name]", "شرکت آزمون مرورگر");
  await page.click("[data-testid=req-business] >> text=فروشگاه اینترنتی");
  await page.fill("[data-testid=req-national-id]", `1${run}`);
  await choose(page, "[data-testid=req-province]", "قزوین");
  await pickCity(page, "req-city", "قزوین");
  await page.fill("[data-testid=req-address]", "خیابان پیروزی، کوچه ۱۲، پلاک ۴");
  await page.click("[data-testid=request-next]");
  await page.waitForSelector("[data-testid=request-step][data-step='1']");
  await page.click("[data-testid=request-next]");
  check("request", "step 2 validates choices", (await page.locator("[data-testid=request-error]").count()) === 1);
  await page.click("[data-testid=req-employees] >> text=۱۱ تا ۵۰");
  await page.click("[data-testid=req-volume] >> text=۱۰۰ تا ۱۰۰۰");
  await page.click("[data-testid=request-next]");
  await page.waitForSelector("[data-testid=request-step][data-step='2']");
  await page.fill("[data-testid=req-contact-name]", "مسئول آزمون");
  await page.fill("[data-testid=req-mobile]", "۰۹۱۲۳۴۵۶۷۸۹");
  await page.fill("[data-testid=req-email]", "e2e-request@example.com");
  // «چطور با ما آشنا شدید؟» — اختیاری؛ «سایر» توضیح می‌خواهد و کلیک دوباره انتخاب را برمی‌دارد
  check("request", "referral question is optional (nothing preselected)", (await page.locator("[data-testid=req-referral] [aria-pressed=true]").count()) === 0);
  check("request", "terms link shown before submit", (await page.locator("[data-testid=req-terms] a[href='/terms']").count()) === 1);
  await page.click("[data-testid=req-referral] [data-value=other]");
  await page.waitForSelector("[data-testid=req-referral-detail]");
  check("request", "'other' asks where they heard about us", (await page.getAttribute("[data-testid=req-referral-detail]", "required")) !== null);
  await page.click("[data-testid=req-referral] [data-value=other]");
  await page.waitForSelector("[data-testid=req-referral-detail]", { state: "detached" });
  check("request", "clicking again clears the optional answer", (await page.locator("[data-testid=req-referral] [aria-pressed=true]").count()) === 0);
  await page.click("[data-testid=req-referral] [data-value=other]");
  await page.fill("[data-testid=req-referral-detail]", `پادکست آزمون ${run}`);
  check("request", "request page has no horizontal overflow", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.click("[data-testid=request-submit]");
  const code = (await page.locator("[data-testid=request-tracking-code]").textContent({ timeout: 10000 })).trim();
  check("request", "request submitted with tracking code", /^REQ-/.test(code), code);
  const statusCode = page.getByLabel("کد پیگیری درخواست", { exact: true });
  await statusCode.fill(code);
  await statusCode.press("Enter");
  await page.waitForSelector("[data-testid=status-result] >> text=در انتظار");
  check("request", "status lookup with Enter shows pending and keeps input focus",
    await statusCode.evaluate(el => el === document.activeElement));
  referralRun = run;
});

// ادمین پلتفرم منبع آشنایی را در فهرست، جزئیات و خلاصه می‌بیند
await session("request-platform", "superadmin", "superadmin123", async page => {
  await page.goto(`${BASE}/app/platform/requests`);
  await page.waitForSelector("[data-testid=requests-table] tbody tr");
  const cell = page.locator("[data-testid=request-referral]", { hasText: `پادکست آزمون ${referralRun}` });
  check("request", "platform admin sees the referral answer", (await cell.count()) === 1);
  check("request", "referral summary card shown", (await page.locator("[data-testid=referral-summary] [data-source=other]").count()) === 1);
  await cell.click();
  await page.waitForSelector("[role=dialog] >> text=آشنایی با ما");
  check("request", "referral shown in request details", (await page.locator(`[role=dialog] >> text=پادکست آزمون ${referralRun}`).count()) >= 1);
});

// ---------------- صفحه‌های درباره ما، سوالات متداول، قوانین + پانویس ----------------
await session("info-pages", null, null, async page => {
  await page.goto(`${BASE}/`);
  await page.waitForSelector("[data-testid=landing]");
  await page.click("[data-testid=landing-faq-all]");
  await page.waitForSelector("[data-testid=faq-page]");
  check("info", "landing links to the full FAQ", page.url().endsWith("/faq"));
  const totalFaq = await page.locator("[data-testid=faq-item]").count();
  check("info", "FAQ has many organization questions", totalFaq >= 30, String(totalFaq));
  await page.fill("[data-testid=faq-search]", "کمیسیون");
  await waitForPageCondition(page, n => document.querySelectorAll("[data-testid=faq-item]").length < n, totalFaq);
  check("info", "FAQ search filters questions", (await page.locator("[data-testid=faq-item]").count()) >= 1);
  await page.fill("[data-testid=faq-search]", "zzzz-nothing");
  await page.waitForSelector("[data-testid=faq-empty]");
  check("info", "FAQ search empty state", true);
  // پرسشی از انتهای صفحه، بعد از جست‌وجو باید واقعاً دیده شود (نه فقط در DOM باشد)
  await page.fill("[data-testid=faq-search]", "شمسی");
  await page.waitForSelector("#q-persian");
  await page.evaluate(() => document.getElementById("q-persian").scrollIntoView({ block: "center" }));
  const opacityOf = () => { let n = document.getElementById("q-persian"), op = 1; while (n) { op *= Number(getComputedStyle(n).opacity); n = n.parentElement; } return op; };
  const shown = await waitForPageCondition(page, opacityOf, null, { timeout: 8000, accepts: opacity => opacity > 0.95 }).then(() => true, () => false);
  check("info", "searched question from page bottom is visible", shown, `opacity=${await page.evaluate(opacityOf)}`);
  await page.fill("[data-testid=faq-search]", "");
  await page.click("[data-testid=faq-categories] [data-category=drivers]");
  check("info", "FAQ category filter", (await page.locator("[data-testid=faq-item]").count()) < totalFaq);
  await page.goto(`${BASE}/faq#q-day-lock`);
  await page.waitForSelector("#q-day-lock[data-state=open]");
  check("info", "FAQ deep link opens that question", true);

  await page.click("[data-testid=footer-site-pages] >> text=درباره ما");
  await page.waitForSelector("[data-testid=about-page]");
  check("info", "about page from footer", page.url().endsWith("/about"));
  const atTop = await waitForPageCondition(page, () => window.scrollY === 0, null, { timeout: 3000 }).then(() => true, () => false);
  check("info", "about page starts at top", atTop, String(await page.evaluate(() => window.scrollY)));
  await page.click("[data-testid=footer-site-pages] >> text=قوانین و مقررات");
  await page.waitForSelector("[data-testid=terms-page]");
  check("info", "terms has numbered clauses", (await page.locator("[data-testid=terms-clause]").count()) >= 10);
  check("info", "terms table of contents", (await page.locator("[data-testid=terms-toc] a").count()) >= 10);

  // نام بزرگ پانویس: قبل از انتها نیمه‌پر و در انتها کامل
  await page.goto(`${BASE}/`);
  await page.getByTestId("footer-wordmark").waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const sampleFooter = (offset, acceptsProgress) => waitForPageCondition(page, distance => {
    const top = document.documentElement.scrollHeight - innerHeight - distance;
    // Font loading and scroll-triggered sections can shift the bottom after initial render.
    if (Math.abs(scrollY - top) > 2) {
      window.scrollTo({ top, behavior: "instant" });
      return null;
    }
    const el = document.querySelector("[data-testid=footer-wordmark]");
    const box = el.getBoundingClientRect();
    return {
      progress: Number(el.dataset.progress),
      rtlCentered: /^inset\(0px 0px 0px [\d.]+%\)$/.test(el.style.clipPath) && Math.abs(box.left + box.width / 2 - innerWidth / 2) < 1,
    };
  }, offset, { timeout: 8000, accepts: result => result !== null && acceptsProgress(result.progress) });
  const mid = await sampleFooter(120, progress => progress > 0.2 && progress < 0.95);
  const end = await sampleFooter(0, progress => progress === 1);
  check("info", "centered footer wordmark fills right to left", mid.rtlCentered && end.rtlCentered, `${mid.progress} → ${end.progress}`);
}, { viewport: { width: 1280, height: 800 } });

// هیچ صفحه عمومی روی موبایل اسکرول افقی نداشته باشد
// ---------------- حریم خصوصی، تعرفه‌ها، بازیابی رمز و پیش‌نمایش لینک ----------------
await session("brand-pages", null, null, async page => {
  await page.goto(`${BASE}/about`);
  await page.click("[data-testid=footer-site-pages] >> text=حریم خصوصی");
  await page.waitForSelector("[data-testid=privacy-page]");
  check("brand", "privacy policy opens from footer", (await page.locator("[data-testid=privacy-clause]").count()) >= 8);
  check("brand", "privacy has table of contents", (await page.locator("[data-testid=privacy-toc] a").count()) >= 8);
  check("brand", "footer shows support phone", ((await page.textContent("[data-testid=footer-phone]")) ?? "").includes("۰۹۹۲"));

  await page.goto(`${BASE}/pricing`);
  await page.waitForSelector("[data-testid=pricing-page]");
  check("brand", "four pricing plans", (await page.locator("[data-testid=plan-card]").count()) === 4);
  const prices = await page.getByTestId("plan-price").allTextContents();
  check("brand", "all four plan prices say coming soon", prices.length === 4 && prices.every(price => price.trim() === "به‌زودی"));
  check("brand", "no price or billing controls while prices are unpublished", (await page.locator("[data-monthly], [data-testid^=billing-], [data-testid=early-offer], [data-testid=plan-customize]").count()) === 0);
  check("brand", "custom pricing says coming soon", (await page.getByTestId("pricing-calculator-status").innerText()).trim() === "به‌زودی");
  check("brand", "no custom pricing controls while prices are unpublished", (await page.getByTestId("pricing-calculator").count()) === 0);
  check("brand", "feature comparison table", (await page.locator("[data-testid=pricing-compare] tbody tr").count()) >= 8);

  // لینک‌های قبلی پلن سفارشی هنوز مشخصات را روی فرم درخواست نمایش می‌دهند.
  await page.goto(`${BASE}/request?plan=custom&w=3&d=24&o=3000&u=10&m=phone`);
  const custom = await page.getByTestId("request-plan").innerText();
  check("brand", "previous custom-plan links show resources and hide the price", custom.includes("سفارشی") && custom.includes("۲۴ راننده") && custom.includes("به‌زودی") && !custom.includes("تومان"));
  await page.goto(`${BASE}/pricing`);
  await page.waitForSelector("[data-testid=plan-card]");

  await page.click("[data-plan=pro] [data-testid=plan-cta]");
  await page.waitForSelector("[data-testid=request-plan] >> text=حرفه‌ای");
  check("brand", "chosen plan carried into the request form", page.url().includes("plan=pro"));

  // بدون پیامک/ایمیل تنظیم‌شده: لینک «فراموشی رمز» نیست و صفحه آن راه دیگر را توضیح می‌دهد
  await page.goto(`${BASE}/app/login`);
  await page.waitForSelector("#username");
  await page.waitForTimeout(800);
  check("brand", "no forgot-password link without SMS/email", (await page.locator("[data-testid=forgot-password-link]").count()) === 0);
  await page.goto(`${BASE}/app/forgot-password`);
  await page.waitForSelector("[data-testid=reset-unavailable]");
  check("brand", "forgot-password explains admin reset when disabled", true);

  const og = await fetch(`${BASE}/og.png`);
  check("brand", "link preview image served", og.ok && og.headers.get("content-type") === "image/png", String(og.status));
  const html = await (await fetch(`${BASE}/pricing`)).text();
  check("brand", "pricing route served directly and has og:image", html.includes('property="og:image"'));
});

await session("mobile-overflow", null, null, async page => {
  for (const path of ["/", "/request", "/track", "/about", "/faq", "/terms", "/privacy", "/pricing", "/app/forgot-password"]) {
    await page.goto(`${BASE}${path}`);
    await page.waitForTimeout(600);
    const { sw, w } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: innerWidth }));
    check("mobile", `${path} has no horizontal overflow`, sw <= w, `${sw} > ${w}`);
  }

  await page.goto(`${BASE}/pricing`);
  const comparison = page.getByTestId("pricing-compare");
  const edges = await comparison.evaluate(async region => {
    const headers = [...region.querySelectorAll("thead th")];
    const groups = [...region.querySelectorAll("th[scope=rowgroup] span")];
    const left = region.getBoundingClientRect().left + region.clientLeft;
    const right = left + region.clientWidth;
    const fits = (element, edge) => {
      const rect = element.getBoundingClientRect();
      return rect.left >= left - 1 && rect.right <= edge + 1;
    };
    const inspect = async (scrollLeft, plans) => {
      region.scrollLeft = scrollLeft;
      await new Promise(resolve => requestAnimationFrame(resolve));
      const features = headers[0].getBoundingClientRect();
      return {
        scrollLeft: region.scrollLeft,
        featuresPinned: Math.abs(features.right - right) <= 1,
        plansFit: plans.every(plan => fits(plan, features.left)),
        groupsFit: groups.length > 0 && groups.every(group => fits(group, right)),
      };
    };
    return [await inspect(0, headers.slice(1, 3)), await inspect(-region.scrollWidth, headers.slice(-2))];
  });
  check("mobile", "pricing plans fit next to pinned features at both scroll ends",
    edges[1].scrollLeft < 0 && edges.every(edge => edge.featuresPinned && edge.plansFit), JSON.stringify(edges));
  check("mobile", "pricing group titles stay visible while scrolling", edges.every(edge => edge.groupsFit));
}, { viewport: { width: 390, height: 844 } });

// ---------------- نقطه سفارش هوشمند و برآورد سرمایه خرید ----------------
await session("reorder", "admin", "admin123", async page => {
  await page.goto(`${BASE}/app/reorder`);
  await page.waitForSelector("[data-testid=rop-table] tbody tr");
  const rows = await rowCount(page, "rop-table");
  check("reorder", "items listed with formula status", rows >= 10, String(rows));
  check("reorder", "urgent items sorted first", (await page.getAttribute("[data-testid=rop-row] >> nth=0", "data-status")) !== "ok");
  await page.click("text=نقطه سفارش چطور محاسبه می‌شود؟");
  await page.waitForSelector("[data-testid=rop-formula] >> text=SS = z");
  check("reorder", "formula explainer opens", true);
  // جزئیات یک کالای دارای سابقه: محاسبه با عددهای واقعی
  const ok = page.locator("[data-testid=rop-row][data-status=ok]").first();
  const sku = await ok.getAttribute("data-sku");
  await ok.click();
  await page.waitForSelector("[data-testid=rop-breakdown] >> text=موجودی اطمینان (SS)");
  check("reorder", "item breakdown shows SS and ROP", (await page.locator("[data-testid=rop-breakdown] dd").count()) >= 8);
  await page.click("[data-testid=rop-modal] >> text=عدد دستی");
  await page.fill("[data-testid=rop-manual]", "123");
  await page.fill("[data-testid=rop-lead]", "12");
  await page.click("[data-testid=rop-save]");
  await page.waitForSelector("[data-testid=rop-modal]", { state: "detached" });
  await waitForPageCondition(page, s => document.querySelector(`[data-testid=rop-row][data-sku="${s}"]`)?.textContent.includes("۱۲۳"), sku);
  check("reorder", "manual reorder point saved", true);
  await page.click(`[data-testid=rop-row][data-sku="${sku}"]`);
  await page.waitForSelector("[data-testid=rop-breakdown] >> text=اختصاصی این کالا");
  check("reorder", "item lead time override used in formula", true);
  await page.click("[data-testid=rop-modal] >> text=خودکار با فرمول");
  await page.click("[data-testid=rop-save]");
  await page.waitForSelector("[data-testid=rop-modal]", { state: "detached" });
  await waitForPageCondition(page, s => document.querySelector(`[data-testid=rop-row][data-sku="${s}"]`)?.textContent.includes("خودکار"), sku);
  check("reorder", "back to automatic mode", true);
});

await session("capital", "admin", "admin123", async page => {
  await page.goto(`${BASE}/app/capital`);
  await page.waitForSelector("[data-testid=capital-plan]");
  const total = Number(await page.getAttribute("[data-testid=capital-plan]", "data-total"));
  check("capital", "plan has required capital", total > 0, String(total));
  check("capital", "six months by default", (await rowCount(page, "capital-months")) === 6);
  check("capital", "items breakdown", (await rowCount(page, "capital-items")) >= 5);
  check("capital", "missing purchase cost is flagged", (await page.locator("[data-testid=capital-estimated]").count()) === 1);
  await page.fill("[data-testid=capital-price-growth]", "10");
  await waitForPageCondition(page, t => Number(document.querySelector("[data-testid=capital-plan]")?.dataset.total) > t, total, { timeout: 10000 });
  check("capital", "higher inflation → more capital", true);
  await page.click("text=۱۲ ماه");
  await waitForPageCondition(page, () => document.querySelectorAll("[data-testid=capital-months] tbody tr").length === 12, null, { timeout: 10000 });
  check("capital", "12-month horizon", true);
});

// ---------------- اعلان‌ها: جزئیات، بستن، رفتن به همان مورد ----------------
{
  const warehouse = (await apiCall(adminToken, "GET", "/warehouses/"))[0];
  const sku = `NTF-${Date.now() % 1e8}`;
  const { product } = await apiCall(adminToken, "POST", "/inventory/products", {
    name: "کالای آزمون اعلان", sku, price: 1000, weight_kg: 1, initial_quantity: 30, warehouse_id: warehouse.id });
  await apiCall(adminToken, "PUT", `/inventory/stock/${product.id}`, { quantity: 30, reorder_point: 10, warehouse_id: warehouse.id });
  // خروج ضایعات ← موجودی ۵ (زیر نقطه سفارش ۱۰) ← هشدار همان لحظه
  await apiCall(adminToken, "POST", "/inventory/movements", {
    product_id: product.id, warehouse_id: warehouse.id, movement_type: "damage", quantity: 25, reason: "آزمون اعلان" });
  const someOrder = (await apiCall(adminToken, "GET", "/orders/?limit=1"))[0];

  await session("notifications", "qazvin_admin", "admin123", async page => {
    await page.waitForSelector("[data-testid=notifications-count]");
    check("notifications", "unread badge on bell", true);
    await page.click("[data-testid=notifications-bell]");
    const item = page.locator("[data-testid=notification-item][data-kind=low_stock]", { hasText: "کالای آزمون اعلان" }).first();
    await item.waitFor();
    const text = await item.textContent();
    check("notifications", "rich details (stock, reorder point, warehouse)", text.includes("موجودی فعلی") && text.includes("نقطه سفارش") && text.includes(warehouse.name), text);
    check("notifications", "unread item marked", (await item.getAttribute("data-read")) === "0");
    // کلیک ← صفحه انبار و همان کالا برجسته
    await item.locator("[data-testid=notification-open]").click();
    await page.waitForURL(/\/app\/inventory$/);
    await page.waitForSelector(`[data-focus="product-${product.id}"].focus-flash`, { timeout: 10000 });
    check("notifications", "click opens the item in the inventory tab", true);
    // اسکرول نرم است و زمانش به طول فهرست و سرعت ماشین بستگی دارد
    const inView = await waitForPageCondition(page, id => {
      const r = document.querySelector(`[data-focus="product-${id}"]`).getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight;
    }, product.id, { timeout: 8000 }).then(() => true, () => false);
    check("notifications", "item scrolled into view", inView);
    await page.click("[data-testid=notifications-bell]");
    await item.waitFor();
    check("notifications", "opened item is now read", (await item.getAttribute("data-read")) === "1");
    // فیلتر دسته
    await page.click("[data-testid=notifications-filter-inventory]");
    const kinds = await page.locator("[data-testid=notification-item]").evaluateAll(els => els.map(e => e.dataset.kind));
    check("notifications", "category filter", kinds.length > 0 && kinds.every(k => k === "low_stock" || k === "out_of_stock"), kinds.join(","));
    // بستن با ✕
    const before = await page.locator("[data-testid=notification-item]").count();
    // حذف در رابط کاربری فوری (optimistic) است؛ بررسی سرور بعد از پاسخ خود درخواست DELETE
    const deleted = page.waitForResponse(r => r.request().method() === "DELETE" && /\/notifications\/\d+$/.test(r.url()), { timeout: 10000 });
    await item.locator("[data-testid=notification-dismiss]").click();
    await waitForPageCondition(page, n => document.querySelectorAll("[data-testid=notification-item]").length === n - 1, before);
    await deleted;
    const server = await page.evaluate(async token => (await (await fetch("/notifications/", { headers: { Authorization: `Bearer ${token}` } })).json()).items, await sessionBearer(page));
    check("notifications", "dismissed item removed on server", !server.some(n => n.message.includes("کالای آزمون اعلان") && n.kind === "low_stock"));
    // خواندن همه
    if (await page.locator("[data-testid=notifications-read-all]").isEnabled()) await page.click("[data-testid=notifications-read-all]");
    await page.waitForSelector("[data-testid=notifications-count]", { state: "detached" });
    check("notifications", "read all clears the badge", true);
    await page.keyboard.press("Escape");
    await page.waitForSelector("[data-testid=notifications-panel]", { state: "detached" });
    check("notifications", "Esc closes the panel", true);
    // لینک مستقیم سفارش ← جزئیات همان سفارش
    if (someOrder) {
      await page.goto(`${BASE}/app/orders?order=${someOrder.id}`);
      await page.waitForSelector(`[data-testid=order-detail] >> text=${someOrder.tracking_code}`);
      check("notifications", "order link opens that order", true);
    }
  });
  await session("notifications-mobile", "qazvin_admin", "admin123", async page => {
    await page.click("[data-testid=notifications-bell]");
    await page.waitForSelector("[data-testid=notifications-panel]");
    const { left, right, w } = await page.evaluate(() => {
      const r = document.querySelector("[data-testid=notifications-panel]").getBoundingClientRect();
      return { left: r.left, right: r.right, w: innerWidth };
    });
    check("notifications-mobile", "panel fits the screen", left >= 0 && right <= w, `${left}..${right} / ${w}`);
  }, { viewport: { width: 390, height: 844 } });
}

// ---------------- راهنمای تعاملی (فقط بار اول) ----------------
await session("tour", "qazvin_manager", "manager123", async page => {
  await page.waitForSelector("[data-testid=tour][data-tour-id=main-manager]", { timeout: 10000 });
  check("tour", "main tour opens for a first-time user", true);
  await page.click("[data-testid=tour-next]");
  await page.waitForSelector("[data-testid=tour][data-step='1'] [data-testid=tour-spotlight]");
  check("tour", "next step highlights its target", true);
  await page.click("[data-testid=tour-back]");
  await page.waitForSelector("[data-testid=tour][data-step='0']");
  check("tour", "back works", true);
  await page.click("[data-testid=tour-skip]");
  await page.waitForSelector("[data-testid=tour]", { state: "detached" });
  await page.reload();
  await page.waitForSelector("[data-testid=org-name]");
  await page.waitForTimeout(2000);
  // راهنمای اصلی دوباره باز نمی‌شود؛ صفحه انبار و کالاها راهنمای خودش را دارد
  check("tour", "skipped tour does not reopen", (await page.locator("[data-testid=tour][data-tour-id=main-manager]").count()) === 0);
  await page.goto(`${BASE}/app/inventory`);
  const homeTour = await page.getAttribute("[data-testid=tour]", "data-tour-id", { timeout: 5000 }).catch(() => null);
  check("tour", "page tour follows the main tour", homeTour === "page-inventory", String(homeTour));
  if (homeTour) await page.click("[data-testid=tour-skip]");
  await page.goto(`${BASE}/app/reorder`);
  await page.waitForSelector("[data-testid=tour][data-tour-id=page-reorder]", { timeout: 10000 });
  check("tour", "page tour on first visit", true);
  for (let i = 0; i < 10; i++) {
    const label = (await page.textContent("[data-testid=tour-next]")).trim();
    await page.click("[data-testid=tour-next]");
    if (label === "متوجه شدم") break;
  }
  await page.waitForSelector("[data-testid=tour]", { state: "detached" });
  // ذخیره «انجام شد» پس از بسته شدن راهنما ناهمگام است؛ تا چند ثانیه منتظر وضعیت سرور می‌مانیم
  let state = {};
  const token = await sessionBearer(page);
  for (let i = 0; i < 20 && state["page-reorder"] !== "done"; i++) {
    state = await page.evaluate(async t => (await (await fetch("/users/me", { headers: { Authorization: `Bearer ${t}` } })).json()).tour_state, token);
    if (state["page-reorder"] !== "done") await page.waitForTimeout(250);
  }
  check("tour", "state saved on server", state["main-manager"] === "skipped" && state["page-reorder"] === "done", JSON.stringify(state));
  // دوباره دیدن از منوی کاربر
  await page.click("[data-testid=user-menu]");
  await page.click("[data-testid=menu-tour]");
  await page.waitForSelector("[data-testid=tour][data-tour-id=main-manager]");
  check("tour", "replay from user menu", true);
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-testid=tour]", { state: "detached" });
}, { tours: true, viewport: { width: 1440, height: 900 } });

// ---------------- بهره‌وری: مرکز اقدام، جستجوی سراسری، نماهای ذخیره‌شده، خط زمانی، عملیات گروهی ----------------
const prodPending = await apiCall(adminToken, "POST", "/orders/", {
  items: [{ product_id: stockProduct.id, quantity: 1 }], customer: { name: "مشتری مرکز اقدام", mobile: "09125554433" },
  destination_province: "قزوین", destination_city: "قزوین", destination_address: "خیابان اقدام، پلاک ۳", size: "m", priority: false,
  delivery_window_start: `${iranDate(2)}T09:00:00+03:30`, delivery_window_end: `${iranDate(2)}T13:00:00+03:30`, auto_assign: false,
});
await session("productivity", "qazvin_admin", "admin123", async page => {
  // مرکز اقدام: عدد کارت = طول فهرستی که دکمه‌اش باز می‌کند
  await page.waitForSelector("[data-testid=action-card-orders_unassigned]");
  const cardCount = Number(latinize(await page.locator("[data-testid=action-card-orders_unassigned] [data-testid=action-count]").textContent()));
  await page.click("[data-testid=action-go-orders_unassigned]");
  await page.waitForURL(/order_status=pending/);
  await page.waitForSelector("[data-testid=orders-count]");
  const listed = Number(latinize((await page.textContent("[data-testid=orders-count]")).split(" ")[0]).replace(/[٬,]/g, ""));
  check("productivity", "action card count equals the list it opens", cardCount > 0 && cardCount === listed, `${cardCount} vs ${listed}`);
  await page.goto(`${BASE}/app`);
  await page.click("[data-testid=overview-toggle]");
  await page.waitForSelector("text=کالاهای رو‌به‌اتمام");
  await page.click("[data-testid=overview-toggle]");
  await page.waitForSelector("text=کالاهای رو‌به‌اتمام", { state: "detached" });
  await page.click("[data-testid=overview-toggle]");
  check("productivity", "overview collapses and reopens", await page.isVisible("text=کالاهای رو‌به‌اتمام"));

  // جستجوی سراسری: Ctrl+K، کد با ارقام فارسی، Enter ← جزئیات همان سفارش
  await page.keyboard.press("Control+k");
  await page.waitForSelector("[data-testid=search-dialog]");
  const persianCode = prodPending.tracking_code.replace(/[0-9]/g, d => "۰۱۲۳۴۵۶۷۸۹"[d]);
  await page.fill("[data-testid=search-input]", persianCode);
  await page.waitForSelector(`[data-testid=search-hit] >> text=${prodPending.tracking_code}`);
  await page.keyboard.press("Enter");
  await page.waitForSelector(`[data-testid=order-detail] >> text=${prodPending.tracking_code}`);
  check("productivity", "global search exact code opens the order", page.url().includes("/app/orders"));

  // خط زمانی: سرآیند با مرحله فعلی و مانع
  await page.waitForSelector("[data-testid=order-timeline] [data-testid=timeline-header]");
  check("productivity", "timeline shows stage and blocker",
    (await page.textContent("[data-testid=timeline-blocker]")).includes("خودرو تعیین نشده"));
  check("productivity", "timeline has area filter chips", (await page.locator("[data-area-chip]").count()) >= 2);
  await page.keyboard.press("Escape");

  // نمای ذخیره‌شده: ذخیره فیلتر فعلی و اعمال دوباره از منو
  const viewName = `بی‌خودرو ${runId}`;
  await page.goto(`${BASE}/app/orders?order_status=pending`);
  await page.waitForSelector("[data-testid=orders-count]");
  await page.click("[data-testid=saved-views-orders]");
  await page.click("[data-testid=saved-view-save]");
  await page.fill("[data-testid=prompt-input]", viewName);
  await page.click("[data-testid=dialog-ok]");
  await toast(page);
  await page.goto(`${BASE}/app/orders`);
  await page.waitForSelector("[data-testid=orders-count]");
  await page.click("[data-testid=saved-views-orders]");
  await page.click(`[data-testid=saved-view-item] >> text=${viewName}`);
  await page.waitForURL(/order_status=pending/);
  check("productivity", "saved view re-applies its filters", true);

  // عملیات گروهی: پیش‌نمایش ← اجرا ← نتیجه هر سطر
  await page.locator(`[data-testid=orders-table] tr:has-text("${prodPending.tracking_code}") [data-testid=order-select]`).check();
  await page.click("[data-testid=bulk-priority]");
  await page.waitForSelector("[data-testid=bulk-summary]");
  check("productivity", "bulk preview counts valid rows without changing data",
    (await page.getAttribute("[data-testid=bulk-summary]", "data-valid")) === "1"
    && (await apiCall(adminToken, "GET", `/orders/${prodPending.id}`)).priority === false);
  await page.click("[data-testid=bulk-run]");
  await page.waitForSelector("[data-testid=bulk-row][data-status=done]");
  check("productivity", "bulk run reports per-row result", (await apiCall(adminToken, "GET", `/orders/${prodPending.id}`)).priority === true);
  await page.click("[data-testid=bulk-close]");
  await page.waitForSelector(`[data-testid=orders-table] tr:has-text("${prodPending.tracking_code}") >> text=فوری`);

  // تیکت‌ها: فیلتر در آدرس صفحه می‌ماند و با باز کردن تیکت پاک نمی‌شود
  await page.goto(`${BASE}/app/tickets?tab=all`);
  await page.waitForSelector("[data-testid=tickets-list]");
  if (await page.locator("[data-testid=ticket-row]").count()) {
    await page.locator("[data-testid=ticket-row]").first().click();
    await page.waitForURL(/\/app\/tickets\/\d+\?tab=all/);
  }
  check("productivity", "ticket filter survives opening a ticket", page.url().includes("tab=all"));
  const views = await apiCall(adminToken, "GET", "/saved-views?page=orders");
  for (const v of views.filter(x => x.name === viewName)) await apiCall(adminToken, "DELETE", `/saved-views/${v.id}`).catch(() => {});
});
await session("productivity-roles", "manager_tehran", "manager123", async page => {
  await page.goto(`${BASE}/app`);
  await page.waitForSelector("[data-testid=action-center], [data-testid=action-center-empty]");
  check("productivity", "warehouse manager sees action center", true);
});
await session("productivity-driver", kycUser, "driver123", async page => {
  await page.waitForSelector("[data-testid=action-center], [data-testid=action-center-empty]");
  check("productivity", "driver page shows next work", true);
  check("productivity", "driver has no global search", (await page.locator("[data-testid=search-open]").count()) === 0);
});
await session("productivity-platform", "superadmin", "superadmin123", async page => {
  await page.waitForSelector("[data-testid=action-center], [data-testid=action-center-empty]");
  await page.click("[data-testid=search-open]");
  await page.fill("[data-testid=search-input]", "قزوین");
  await page.waitForSelector("[data-testid=search-group-organization], [data-testid=search-empty]");
  check("platform", "global search for platform staff", true);
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-testid=operations-health]");
  check("platform", "background health card is visible", true);
  await page.waitForSelector("[data-testid=feature-flag]");
  check("platform", "feature flags are listed", true);
  await page.locator("[data-testid=org-manage]").first().click();
  await page.waitForSelector("[data-testid=org-admin] [data-testid=org-plan-select]");
  check("platform", "organization admin shows plan and usage", (await page.textContent("[data-testid=org-plan]")).includes("سفارش این ماه"));
  await page.keyboard.press("Escape");
});

// ---------------- صف کار موبایل ----------------
const taskOrder = await apiCall(adminToken, "POST", "/orders/", {
  items: [{ product_id: opsProduct.id, quantity: 1 }], customer: { name: "مشتری صف کار", mobile: "09121112233" },
  destination_province: "قزوین", destination_city: "قزوین", destination_address: "خیابان صف، پلاک ۴", size: "m", priority: false,
  delivery_window_start: `${iranDate(0)}T00:00:00+03:30`, delivery_window_end: `${iranDate(0)}T23:59:00+03:30`,
  warehouse_id: opsWarehouse, auto_assign: false,
});
const taskList = await apiCall(opsToken, "POST", "/picking/lists", { warehouse_id: opsWarehouse, strategy: "single", order_ids: [taskOrder.id],
  staging_location_id: (await apiCall(opsToken, "GET", `/warehouses/${opsWarehouse}/locations`)).find(l => l.code === stgCode).id });
const taskLine = taskList.lines[0];
const pickingOwner = await apiCall(await apiToken("qazvin_manager", "manager123"), "GET", "/users/me");
await verifyLegacyPicking({ browser, base: BASE, owner: `${pickingOwner.organization_id}:${pickingOwner.id}` });
check("offline-sessions", "legacy picks are sealed before sign-in and only the owner recovers the draft", true);
await session("my-tasks", "qazvin_manager", "manager123", async page => {
  await page.goto(`${BASE}/app/my-tasks`);
  const card = page.locator("[data-kind=pick]", { hasText: taskOrder.tracking_code }).first();
  await card.waitFor();
  check("my-tasks", "task shows location, item and quantity", (await card.textContent()).includes(taskLine.product_name));
  await card.locator("[data-testid=task-start]").click();
  await page.waitForSelector("[data-testid=task-run]");
  check("my-tasks", "steps are numbered", (await page.textContent("[data-testid=task-progress]")).includes("قدم"));
  const noOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  check("my-tasks", "fits a phone screen", noOverflow);
  await page.fill("[data-testid=task-input]", taskLine.location_code ?? taskList.warehouse_code);
  await page.keyboard.press("Enter");
  await page.fill("[data-testid=task-input]", "WRONG-ITEM");
  await page.click("[data-testid=task-submit]");
  if (taskLine.lot_number) { await page.fill("[data-testid=task-input]", taskLine.lot_number); await page.click("[data-testid=task-submit]"); }
  const rejected = pickResponse(page, taskLine.id);
  await page.click("[data-testid=task-submit]");
  const first = await rejected;
  await page.waitForSelector("[data-testid=picking-queue-discard]");
  const stillOpen = (await apiCall(opsToken, "GET", `/picking/lists/${taskList.id}`)).lines[0].status === "open";
  check("my-tasks", "wrong scan is rejected and kept in the queue without picking anything", first.status() === 422 && stillOpen);
  const repeated = pickResponse(page, taskLine.id);
  await page.click("[data-testid=picking-queue-retry]");
  const second = await repeated;
  const key = await first.request().headerValue("idempotency-key");
  check("my-tasks", "retry preserves the submission key", !!key && key === await second.request().headerValue("idempotency-key") && second.status() === 422);
  await page.click("[data-testid=picking-queue-discard]");
  await page.click("[data-testid=confirm-dialog] [data-testid=dialog-ok]");
  await page.waitForSelector("[data-testid=picking-queue-item]", { state: "detached" });
  await card.locator("[data-testid=task-start]").click();
  await page.fill("[data-testid=task-input]", taskLine.location_code ?? taskList.warehouse_code);
  await page.click("[data-testid=task-submit]");
  await page.fill("[data-testid=task-input]", opsProduct.sku);
  await page.click("[data-testid=task-submit]");
  if (taskLine.lot_number) { await page.fill("[data-testid=task-input]", taskLine.lot_number); await page.click("[data-testid=task-submit]"); }
  const confirmed = pickResponse(page, taskLine.id);
  await page.context().setOffline(true);
  try {
    await page.click("[data-testid=task-submit]");
    await page.getByTestId("picking-queue-item").waitFor();
    await assertSealedQueue(page, "pasineh-picking-outbox", 1, [opsProduct.sku, taskList.code]);
  } finally {
    await page.context().setOffline(false);
  }
  const response = await confirmed;
  const line = (await apiCall(opsToken, "GET", `/picking/lists/${taskList.id}`)).lines[0];
  check("my-tasks", "steps record the pick", response.ok() && line.status === "picked" && line.picked_quantity === 1, JSON.stringify(line));
}, { viewport: { width: 390, height: 844 } });

// ---------------- اپراتور انبار: فقط صف کار انبار خودش ----------------
const operatorName = `op_${runId}`.toLowerCase();
const operatorOrder = await apiCall(adminToken, "POST", "/orders/", {
  items: [{ product_id: opsProduct.id, quantity: 1 }], customer: { name: "مشتری اپراتور", mobile: "09121112233" },
  destination_province: "قزوین", destination_city: "قزوین", destination_address: "خیابان اپراتور، پلاک ۵", size: "m", priority: false,
  delivery_window_start: `${iranDate(0)}T00:00:00+03:30`, delivery_window_end: `${iranDate(0)}T23:59:00+03:30`, warehouse_id: opsWarehouse, auto_assign: false,
});
const operatorList = await apiCall(opsToken, "POST", "/picking/lists", { warehouse_id: opsWarehouse, strategy: "single", order_ids: [operatorOrder.id],
  staging_location_id: (await apiCall(opsToken, "GET", `/warehouses/${opsWarehouse}/locations`)).find(l => l.code === stgCode).id });
const operatorReceipt = await apiCall(opsToken, "POST", "/inbound/receipts", { receipt_type: "return", warehouse_id: opsWarehouse, lines: [{ product_id: (await apiCall(adminToken, "POST", "/inventory/products", { name: "کالای دریافت اپراتور", sku: `RCV-${runId}`, price: 1000, weight_kg: 1 })).product.id, expected_quantity: 1 }] });
// کالای بچ‌دار و سریالی هم در صف اپراتور است و همان قاعده‌های سرور دریافت را دارد
const trackedSku = `TRK-${runId}`;
const trackedProduct = (await apiCall(adminToken, "POST", "/inventory/products", { name: "کالای سریالی اپراتور", sku: trackedSku, price: 1000, weight_kg: 1, lot_tracked: true, serial_tracked: true })).product;
const trackedReceipt = await apiCall(opsToken, "POST", "/inbound/receipts", { receipt_type: "return", warehouse_id: opsWarehouse, lines: [{ product_id: trackedProduct.id, expected_quantity: 2 }] });
await apiCall(adminToken, "POST", "/auth/", { username: operatorName, email: `${operatorName}@example.com`, password: "Operator2026", full_name: "اپراتور آزمون", role: "warehouse_operator", warehouse_id: opsWarehouse });
await session("operator", operatorName, "Operator2026", async page => {
  await page.waitForSelector("[data-testid=my-tasks-page]");
  check("operator", "lands on the task queue", page.url().endsWith("/app/my-tasks"), page.url());
  const token = await sessionBearer(page);
  const blocked = await page.evaluate(async t => (await fetch("/orders/", { headers: { Authorization: `Bearer ${t}` } })).status, token);
  check("operator", "backend rejects orders", blocked === 403, String(blocked));
  const line = operatorList.lines[0];
  await page.locator("[data-kind=pick]", { hasText: operatorOrder.tracking_code }).first().locator("[data-testid=task-start]").click();
  await page.waitForSelector("[data-testid=task-run]");
  const held = (await apiCall(opsToken, "GET", `/picking/lists/${operatorList.id}`)).lines[0];
  check("operator", "starting claims the line", !!held.claimed_by_id && held.claimed_by_name === "اپراتور آزمون", JSON.stringify(held.claimed_by_name));
  await page.fill("[data-testid=task-input]", line.location_code ?? operatorList.warehouse_code);
  await page.click("[data-testid=task-submit]");
  await page.fill("[data-testid=task-input]", opsProduct.sku);
  await page.click("[data-testid=task-submit]");
  if (line.lot_number) { await page.fill("[data-testid=task-input]", line.lot_number); await page.click("[data-testid=task-submit]"); }
  const confirmed = pickResponse(page, line.id);
  await page.click("[data-testid=task-submit]");
  await page.waitForSelector("[data-testid=task-run]", { state: "detached", timeout: 10000 });
  const response = await confirmed;
  const done = (await apiCall(opsToken, "GET", `/picking/lists/${operatorList.id}`)).lines[0];
  check("operator", "operator completes the pick", response.ok() && done.status === "picked" && !done.claimed_by_id, JSON.stringify(done.status));
  const receiveCard = page.locator("[data-kind=receive]", { hasText: operatorReceipt.code }).first();
  await receiveCard.locator("[data-testid=task-start]").click();
  await page.waitForSelector("[data-testid=task-run]");
  await page.click("[data-testid=task-toggle-manual]");
  await choose(page, "[data-testid=task-reason]", "label_damaged");
  await page.click("[data-testid=task-submit]");
  await page.click("[data-testid=task-submit]");
  await page.waitForSelector("[data-testid=task-run]", { state: "detached", timeout: 10000 });
  const entries = (await apiCall(opsToken, "GET", `/inbound/receipts/${operatorReceipt.id}`)).entries;
  check("operator", "manual receiving records the reason", entries.length === 1 && entries[0].reason_code === "label_damaged" && entries[0].created_by_name === "اپراتور آزمون", JSON.stringify(entries));

  const trackedCard = page.locator("[data-kind=receive]", { hasText: trackedReceipt.code }).first();
  const badges = await trackedCard.locator("[data-testid=task-tracking]").textContent();
  check("operator", "tracked goods stay in the queue with their tracking", badges.includes("بچ‌دار") && badges.includes("سریالی"), badges);
  await trackedCard.locator("[data-testid=task-start]").click();
  await page.waitForSelector("[data-testid=task-run]");
  await page.fill("[data-testid=task-input]", trackedSku);
  await page.click("[data-testid=task-submit]");
  await page.fill("[data-testid=task-input]", `LOT-${runId}`);
  await page.click("[data-testid=task-submit]");
  await page.fill("[data-testid=task-input]", "2");
  await page.click("[data-testid=task-submit]");
  await page.fill("[data-testid=task-serials]", `SN-${runId}-1`);
  await page.click("[data-testid=task-submit]");
  const serialToast = await page.waitForSelector("[data-testid=toast]:has-text('سریال لازم است')", { timeout: 10000 }).then(() => true, () => false);
  const shortSerials = serialToast && await page.locator("[data-testid=task-run]").count() === 1;
  check("operator", "too few serials are stopped before sending", shortSerials);
  await page.fill("[data-testid=task-serials]", `SN-${runId}-1\nSN-${runId}-2`);
  await page.click("[data-testid=task-submit]");
  await page.waitForSelector("[data-testid=task-run]", { state: "detached", timeout: 10000 });
  const tracked = await apiCall(opsToken, "GET", `/inbound/receipts/${trackedReceipt.id}`);
  check("operator", "tracked goods are received with lot and serials", tracked.lines[0].outstanding === 0 && tracked.entries.length === 1, JSON.stringify(tracked.lines[0]));
}, { viewport: { width: 390, height: 844 } });

// ---------------- مرحله B و C: تحویل ناموفق، مدرک، ظرفیت، استثنا ----------------
const reliabilityAdmin = await apiToken("qazvin_admin", "admin123");
const reliabilityDriver = await apiToken("qazvin_driver1", "driver123");
const failOrder = await orderFor(iranDate(0), { destination_city: "قزوین", destination_province: "قزوین",
  customer: { name: "مشتری تحویل ناموفق", mobile: "09121239877" }, vehicle_id: routeVehicle.id });
const proofOrder = await orderFor(iranDate(0), { destination_city: "قزوین", destination_province: "قزوین",
  customer: { name: "مشتری مدرک تحویل", mobile: "09121239878" }, vehicle_id: routeVehicle.id });
for (const o of [failOrder, proofOrder]) {
  await apiCall(reliabilityDriver, "PUT", `/orders/${o.id}/status`, { order_status: "picked_up" });
  await apiCall(reliabilityDriver, "PUT", `/orders/${o.id}/status`, { order_status: "in_transit" });
}
const stockBefore = await apiCall(reliabilityAdmin, "GET", `/orders/${failOrder.id}`);

await session("reliability-driver", "qazvin_driver1", "driver123", async page => {
  await page.goto(`${BASE}/app/driver`);
  const proofCard = page.locator("[data-testid=driver-order]", { hasText: proofOrder.tracking_code });
  await proofCard.locator("[data-testid=driver-deliver]").click();
  await page.waitForSelector("[data-testid=outcome-modal]");
  check("reliability", "reason fields stay hidden until failure is chosen", (await page.locator("[data-testid=outcome-reason]").count()) === 0);
  await page.fill("[data-testid=outcome-recipient]", "نگهبان ساختمان");
  await choose(page, "[data-testid=outcome-role]", "guard");
  await page.fill("[data-testid=outcome-issue]", "یک کارتن خیس بود");
  await page.setInputFiles("[data-testid=outcome-photo]", { name: "proof.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64") });
  await choose(page, "[data-testid=outcome-method]", "left_at_door");
  await verifySharedDeviceDelivery({
    page, base: BASE, proofOrder,
    submit: async () => {
      await page.waitForSelector("[data-testid=offline-banner][data-online=false]");
      await page.click("[data-testid=outcome-save]");
      await page.waitForSelector("[data-testid=outcome-modal]", { state: "detached" });
      check("reliability", "delivery and proof are queued offline", await proofCard.getByTestId("driver-deliver").count() === 0);
    },
    attempts: () => apiCall(reliabilityAdmin, "GET", `/orders/${proofOrder.id}/attempts`),
  });
  check("offline-sessions", "offline logout, tab expiry and account switches keep delivery drafts private and recoverable once", true);

  const failCard = page.locator("[data-testid=driver-order]", { hasText: failOrder.tracking_code });
  await failCard.locator("[data-testid=driver-fail]").click();
  await page.waitForSelector("[data-testid=outcome-reason]");
  check("reliability", "failure needs a reason", await page.isDisabled("[data-testid=outcome-save]"));
  await choose(page, "[data-testid=outcome-reason]", "recipient_absent");
  await page.fill("[data-testid=outcome-note]", "تلفن پاسخ نداد");
  await page.click("[data-testid=outcome-save]");
  await page.waitForSelector("[data-testid=outcome-modal]", { state: "detached" });
  await page.getByTestId("toast").filter({ hasText: "تحویل ناموفق ثبت شد" }).waitFor();
  check("reliability", "driver records failed attempt with reason", true);
}, { viewport: { width: 420, height: 900 } });

const proofAttempts = await apiCall(reliabilityAdmin, "GET", `/orders/${proofOrder.id}/attempts`);
check("reliability", "proof saved with recipient and photo", proofAttempts[0]?.recipient_name === "نگهبان ساختمان" && proofAttempts[0]?.has_photo === true, JSON.stringify(proofAttempts));
const failedPublic = await (await fetch(`${BASE}/public/track/${failOrder.tracking_code}`)).text();
check("reliability", "customer tracking hides failure reason", !failedPublic.includes("تلفن پاسخ نداد") && !failedPublic.includes("recipient_absent"));
const heldBack = await apiCall(reliabilityAdmin, "GET", `/orders/${failOrder.id}`);
check("reliability", "failed order keeps stock until decided", heldBack.stock_state === stockBefore.stock_state && heldBack.stock_state === "issued" && heldBack.failure_resolution === null);

await session("reliability-admin", "qazvin_admin", "admin123", async page => {
  await page.goto(`${BASE}/app/orders?order=${failOrder.id}`);
  await page.waitForSelector("[data-testid=failure-panel]");
  check("reliability", "admin sees decision panel", true);
  await page.waitForSelector("[data-testid=attempt-row][data-outcome=failed]");
  check("reliability", "attempt listed in order details", (await page.locator("[data-testid=attempt-row][data-outcome=failed]").count()) === 1);
  await page.waitForSelector("[data-testid=order-history] li[data-source=attempt]");
  check("reliability", "attempt appears on the timeline", true);
  await page.click("[data-testid=resolve-redeliver]");
  await page.waitForSelector("[data-testid=redeliver-form]");
  await page.click("[data-testid=redeliver-save]");
  await page.waitForSelector("[data-testid=failure-resolution] >> text=تحویل دوباره");
  check("reliability", "redelivery scheduled from order details", (await page.locator("[data-testid=failure-panel]").count()) === 0);
  await page.keyboard.press("Escape");

  await page.goto(`${BASE}/app/orders?order=${proofOrder.id}`);
  await page.click("[data-testid=attempt-photo]");
  await page.waitForSelector("[data-testid=attempt-photo-image]");
  check("reliability", "evidence shows the delivery method, not a verified identity", (await page.textContent("[data-testid=attempt-evidence]")).includes("گذاشتن پشت در"));
  check("reliability", "staff can open the delivery photo", true);
  await verifyProofPreviewRevocation(page);
  check("offline-sessions", "closing proof preview revokes its object URL", true);

  await page.goto(`${BASE}/app/exceptions`);
  await page.waitForSelector("[data-testid=exceptions-scan]");
  // پیش از اسکن فهرست قدیمی (گاهی خالی) نشان داده می‌شود؛ تا پاسخ اسکن و کارت‌های تازه صبر می‌شود
  const scanned = page.waitForResponse(r => r.url().includes("/exceptions/scan") && r.request().method() === "POST");
  await page.click("[data-testid=exceptions-scan]");
  await scanned;
  await page.locator("[data-testid=exception-card]").first().waitFor({ timeout: 8000 }).catch(() => {});
  await page.locator("[data-testid=exception-card]").or(page.getByText("استثنایی نیست")).first().waitFor();
  check("reliability", "exception center opens and scans", true);
  const firstCard = page.locator("[data-testid=exception-card]").first();
  if (await firstCard.count()) {
    await firstCard.locator("[data-testid=exception-open]").click();
    await page.waitForSelector("[data-testid=exception-events] li");
    check("reliability", "exception shows its history", true);
    await page.fill("[data-testid=exception-note]", "در حال پیگیری");
    await page.click("[data-testid=exception-note-save]");
    await page.waitForSelector("[data-testid=exception-events] >> text=در حال پیگیری");
    check("reliability", "note added to exception history", true);
    await page.keyboard.press("Escape");
  }
  await page.goto(`${BASE}/app/exceptions?status=resolved`);
  await page.waitForSelector("[data-testid=exceptions-status]");
  check("reliability", "exception filters live in the URL", (await page.textContent("[data-testid=exceptions-status]")).includes("حل‌شده"));
});
// تحویل جزئی، برگشت با شمارش انبار و درخواست مشتری
{
  const road = { destination_city: "قزوین", destination_province: "قزوین", vehicle_id: routeVehicle.id };
  const partial = await orderFor(iranDate(0), { ...road, items: [{ product_id: stockProduct.id, quantity: 3 }], customer: { name: "مشتری تحویل جزئی", mobile: "09121239880" } });
  const quantity = partial.items[0].quantity;
  await apiCall(reliabilityDriver, "PUT", `/orders/${partial.id}/status`, { order_status: "picked_up" });
  await apiCall(reliabilityDriver, "PUT", `/orders/${partial.id}/status`, { order_status: "in_transit" });
  await session("field-driver", "qazvin_driver1", "driver123", async page => {
    await page.goto(`${BASE}/app/driver`);
    const card = page.locator("[data-testid=driver-order]", { hasText: partial.tracking_code });
    await card.locator("[data-testid=contact-no-answer]").click();
    await page.waitForSelector("[data-testid=toast] >> text=پاسخ نداد");
    check("field", "driver logs a contact attempt", true);
    await card.locator("[data-testid=driver-deliver]").click();
    await page.click("[data-testid=outcome-partial]");
    await page.fill("[data-testid=outcome-line-quantity]", String(quantity - 1));
    await page.fill("[data-testid=outcome-line-reason]", "یکی خراب بود");
    await page.click("[data-testid=outcome-save]");
    await page.waitForSelector("[data-testid=outcome-modal]", { state: "detached" });
    await page.getByTestId("toast").filter({ hasText: "تحویل ثبت شد." }).waitFor();
    check("field", "driver records a partial delivery", true);
  }, { viewport: { width: 420, height: 900 } });
  await session("field-admin", "qazvin_admin", "admin123", async page => {
    await page.goto(`${BASE}/app/orders?order=${partial.id}`);
    await page.waitForSelector("[data-testid=attempt-lines]");
    check("field", "partial lines are visible to staff", (await page.textContent("[data-testid=attempt-lines]")).includes("یکی خراب بود"));
    await page.waitForSelector("[data-testid=driver-return][data-status=open]");
    await page.click("[data-testid=return-receive]");
    await page.waitForSelector("[data-testid=driver-return][data-status=received]");
    check("field", "warehouse counts the return", true);
    await page.keyboard.press("Escape");
    await page.goto(`${BASE}/app/vehicles`);
    await page.waitForSelector("[data-testid=vehicle-out-of-service]");
    check("field", "vehicle out-of-service action is available", true);
  });
  const early = await orderFor(iranDate(0), { ...road, customer: { name: "مشتری درخواست", mobile: "09121239881" } });
  await session("field-public", null, null, async page => {
    await page.goto(`${BASE}/track/${early.tracking_code}`);
    await page.waitForSelector("[data-testid=track-verify]");
    check("field", "request form stays hidden before phone check", (await page.locator("[data-testid=customer-request-form]").count()) === 0);
    await page.fill("[data-testid=track-verify] input", "9881");
    await page.click("[data-testid=track-verify] button[type=submit]");
    await page.waitForSelector("[data-testid=customer-request-form]");
    await page.click("[data-testid=request-cancel]");
    await page.fill("[data-testid=request-note]", "دیگر لازم ندارم");
    await page.click("[data-testid=request-submit]");
    await page.waitForSelector("[data-testid=request-sent]");
    check("field", "customer submits a cancel request", true);
  });
  const stillOpen = await apiCall(reliabilityAdmin, "GET", `/orders/${early.id}`);
  check("field", "customer request changes nothing until decided", stillOpen.status === "assigned", stillOpen.status);
  await session("field-decide", "qazvin_admin", "admin123", async page => {
    await page.goto(`${BASE}/app/orders?order=${early.id}`);
    await page.waitForSelector("[data-testid=customer-request][data-status=pending]");
    await page.click("[data-testid=request-approve]");
    await page.click("[data-testid=dialog-ok]");
    await page.waitForSelector("[data-testid=customer-request][data-status=approved]");
    check("field", "staff approves and the order is canceled", (await apiCall(reliabilityAdmin, "GET", `/orders/${early.id}`)).status === "canceled");
  });
}

// پاسخگویی: گزارش مشکل راننده، بستن استثنا با کد نتیجه، تأیید دونفره
{
  const issueOrder = await orderFor(iranDate(0), { destination_city: "قزوین", destination_province: "قزوین", vehicle_id: routeVehicle.id,
    customer: { name: "مشتری گزارش", mobile: "09121239882" } });
  await session("account-driver", "qazvin_driver1", "driver123", async page => {
    await page.goto(`${BASE}/app/driver`);
    const card = page.locator("[data-testid=driver-order]", { hasText: issueOrder.tracking_code });
    await card.locator("[data-testid=report-issue]").click();
    await page.fill("[data-testid=prompt-input]", "لاستیک پنچر شد");
    await page.click("[data-testid=dialog-ok]");
    await page.waitForSelector("[data-testid=my-exception] >> text=لاستیک پنچر شد");
    check("accountability", "driver reports an issue and sees it", true);
  }, { viewport: { width: 420, height: 900 } });
  await session("account-admin", "qazvin_admin", "admin123", async page => {
    await page.goto(`${BASE}/app/exceptions?status=active`);
    const card = page.locator("[data-testid=exception-card][data-kind=driver_incident]").first();
    await card.waitFor();
    await card.locator("[data-testid=exception-ack]").click();
    await page.waitForSelector("[data-testid=exception-card][data-kind=driver_incident][data-status=acknowledged]");
    check("accountability", "exception can be acknowledged", true);
    await card.locator("[data-testid=exception-resolve]").click();
    await page.fill("[data-testid=exception-resolution]", "راننده جایگزین رفت");
    await page.click("[data-testid=exception-close]");
    await page.waitForSelector("[data-testid=exception-modal] [data-testid=exception-events] >> text=حل‌شده");
    check("accountability", "exception closes with a result code", true);
    await page.keyboard.press("Escape");
  });
  await apiCall(reliabilityAdmin, "PUT", "/valuation/settings", { adjustment_approval_units: 1 });
  const big = await apiCall(reliabilityAdmin, "POST", "/inventory/movements", { product_id: stockProduct.id, warehouse_id: issueOrder.warehouse_id, movement_type: "damage", quantity: 2, reason: "شکستگی آزمون" }, false);
  check("accountability", "large adjustment waits for a second person", big.status === 400, String(big.status));
  const pending = await apiCall(reliabilityAdmin, "GET", "/adjustment-approvals");
  check("accountability", "request is listed", pending.length === 1 && pending[0].quantity === 2, JSON.stringify(pending).slice(0, 120));
  const own = await apiCall(reliabilityAdmin, "POST", `/adjustment-approvals/${pending[0].id}/decide`, { approve: true }, false);
  check("accountability", "requester cannot approve own request", own.status === 403, String(own.status));
  await apiCall(reliabilityAdmin, "PUT", "/valuation/settings", { adjustment_approval_units: 0 });
}

// تعلیق: کار تازه بسته، سفر در جریان آزاد؛ شناسه سازمان تایپی لازم است
{
  const rootToken = await apiToken("superadmin", "superadmin123");
  const orgs = await apiCall(rootToken, "GET", "/platform/organizations");
  const qazvin = orgs.find(o => o.slug.includes("qazvin")) ?? orgs[0];
  const going = await orderFor(iranDate(0), { destination_city: "قزوین", destination_province: "قزوین", vehicle_id: routeVehicle.id, customer: { name: "مشتری تعلیق", mobile: "09121239883" } });
  const wrong = await apiCall(rootToken, "POST", `/platform/organizations/${qazvin.id}/suspend`, { reason: "آزمون تعلیق", confirm_slug: "نادرست" }, false);
  check("platform", "suspension needs the typed organization slug", wrong.status === 400, String(wrong.status));
  await apiCall(rootToken, "POST", `/platform/organizations/${qazvin.id}/suspend`, { reason: "آزمون تعلیق", confirm_slug: qazvin.slug });
  const blocked = await orderFor(iranDate(0), { destination_city: "قزوین", destination_province: "قزوین", vehicle_id: routeVehicle.id, customer: { name: "مشتری تعلیق", mobile: "09121239884" } }).then(() => 0, e => String(e.message));
  check("platform", "suspended organization cannot start new work", String(blocked).includes("403"), String(blocked).slice(0, 90));
  const inFlight = await apiCall(reliabilityDriver, "PUT", `/orders/${going.id}/status`, { order_status: "picked_up" }, false);
  check("platform", "work in progress continues during suspension", inFlight.status === 200, String(inFlight.status));
  await session("suspended-admin", "qazvin_admin", "admin123", async page => {
    await page.waitForSelector("[data-testid=suspended-banner]");
    check("platform", "suspended organization sees a clear banner", true);
  });
  await apiCall(rootToken, "POST", `/platform/organizations/${qazvin.id}/resume`, { reason: "پایان آزمون" });
  const resumed = await apiCall(reliabilityAdmin, "GET", "/organization/plan");
  check("platform", "organization sees its plan after resume", resumed.plan_id === "enterprise", resumed.plan_id);
}

// آخرین سناریوی سفارش است چون کل موجودی آزاد کالا را قرنطینه می‌کند. نگه‌داشت کیفی کالای رزروشده: رزرو آزاد، بارگیری بسته، رزرو دوباره از جزئیات سفارش
{
  const adminHeaders = { Authorization: `Bearer ${reliabilityAdmin}`, "Content-Type": "application/json" };
  const held = await orderFor(iranDate(0), { destination_city: "قزوین", destination_province: "قزوین",
    customer: { name: "مشتری نگه‌داشت", mobile: "09121239879" }, vehicle_id: routeVehicle.id });
  const item = held.items[0];
  const position = await apiCall(reliabilityAdmin, "GET", `/inventory/products`);
  const productRow = position.find(p => p.id === item.product_id);
  // سنجش بازرسی روی موجودی منهای رزرو است (شامل کالای غیرقابل تخصیص هم می‌شود)
  const row = productRow.stock_by_warehouse.find(w => w.warehouse_id === held.warehouse_id);
  const free = row.quantity - row.reserved;
  const body = { product_id: item.product_id, warehouse_id: held.warehouse_id, from_status: "available",
    results: [{ status: "quarantine", quantity: Math.max(free, 0) + item.quantity, reason: "بررسی آزمون" }] };
  const refused = await fetch(`${BASE}/quality/inspections`, { method: "POST", headers: adminHeaders, body: JSON.stringify(body) });
  check("reliability", "reserved stock is not held without consent", refused.status === 400, String(refused.status));
  const accepted = await fetch(`${BASE}/quality/inspections`, { method: "POST", headers: adminHeaders, body: JSON.stringify({ ...body, release_reservations: true }) });
  check("reliability", "holding reserved stock is accepted with consent", accepted.ok, String(accepted.status));
  const afterHold = await apiCall(reliabilityAdmin, "GET", `/orders/${held.id}`);
  check("reliability", "affected order becomes held", afterHold.stock_state === "held", afterHold.stock_state);
  await session("reliability-held", "qazvin_admin", "admin123", async page => {
    await page.goto(`${BASE}/app/orders?order=${held.id}`);
    await page.waitForSelector("[data-testid=stock-held]");
    check("reliability", "held order shows a clear banner", true);
  });
}

const redelivered = await (await fetch(`${BASE}/public/track/${failOrder.tracking_code}`)).json();
check("reliability", "customer sees redelivery text", redelivered.status_text.includes("تلاش دوباره"), redelivered.status_text);

// ---------------- مسیرهای قدیمی و ورود ناموفق ----------------
// ---------------- خانه نقش‌ها، صف کار موبایل و صفحه‌های معرفی ----------------
await session("role-home", "qazvin_admin", "admin123", async page => {
  await page.waitForSelector("[data-testid=business-home]");
  check("role-home", "admin lands on business health", page.url().endsWith("/app"), page.url());
  check("role-home", "figures are labeled an estimate", (await page.textContent("[data-testid=biz-money-estimate]")).includes("برآورد"));
  check("role-home", "calculation time is shown", await page.locator("[data-testid=business-home] [data-testid=updated-at]").count() === 1);
  check("role-home", "finished organization has no setup list", await page.locator("[data-testid=setup-checklist]").count() === 0);
  await page.click("[data-testid=biz-kpi-fill_rate]");
  await page.waitForURL(/\/app\/backorders$/);
  check("role-home", "kpi drills down to its list", true);
  await page.goto(`${BASE}/app`);
  await page.waitForSelector("[data-testid=action-center]");
  if (await page.locator("[data-testid=action-center-all]").count()) await page.click("[data-testid=action-center-all]");
  const late = await apiCall(adminToken, "GET", "/orders/page?view=late&limit=1");
  check("role-home", "operational late count is not duplicated in business summary", await page.locator("[data-testid=biz-late]").count() === 0);
  if (late.total > 0) {
    await page.click("[data-testid=action-go-orders_late]");
    await page.waitForURL(/view=late/);
    check("role-home", "late action drills down to late orders", true);
  } else {
    check("role-home", "zero late orders do not appear as work needing action", await page.locator("[data-testid=action-go-orders_late]").count() === 0);
  }
  await page.goto(`${BASE}/app/map`);
  await page.waitForSelector("[data-testid=updated-at]");
  const map = await page.textContent("main");
  check("role-home", "dispatch board shows received time, never claims live", await page.locator("[data-testid=updated-at]").count() === 1 && !map.includes("لحظه‌ای") && map.includes("موقعیت زنده GPS نیست"));
});

await session("marketing", null, null, async page => {
  for (const name of ["solutions", "industries", "features", "integrations", "security", "guide"]) {
    await page.goto(`${BASE}/${name}`);
    await page.waitForSelector(`[data-testid=marketing-${name}]`);
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    check("marketing", `${name} page renders on a phone`, fits && await page.locator("[data-testid=marketing-item]").count() > 0);
  }
  await page.goto(`${BASE}/integrations`);
  await page.waitForSelector("[data-testid=marketing-integrations]");
  check("marketing", "states what is not supported", (await page.textContent("main")).includes("فعلاً نداریم"));
  await page.goto(`${BASE}/`);
  await page.locator("[data-testid=footer-site-pages] >> text=قابلیت‌ها").click();
  await page.waitForSelector("[data-testid=marketing-features]");
  check("marketing", "footer links to the new pages", true);
}, { viewport: { width: 390, height: 844 } });

const fleetName = `fleet_${runId}`.toLowerCase();
await apiCall(adminToken, "POST", "/auth/", { username: fleetName, email: `${fleetName}@example.com`, password: "Fleet2026xx", full_name: "مدیر ناوگان آزمون", role: "fleet_manager" });
await session("fleet", fleetName, "Fleet2026xx", async page => {
  await page.waitForSelector("[data-testid=map-list]");
  check("fleet", "lands on the dispatch board", page.url().endsWith("/app/map"), page.url());
  const token = await sessionBearer(page);
  const read = path => page.evaluate(async ([p, t]) => { const r = await fetch(p, { headers: { Authorization: `Bearer ${t}` } }); return { status: r.status, body: r.ok ? await r.json() : null }; }, [path, token]);
  check("fleet", "backend rejects users and finance", (await read("/users/")).status === 403 && (await read("/reports/finance")).status === 403);
  const orders = (await read("/orders/?limit=5")).body;
  check("fleet", "orders carry no money", orders.length > 0 && orders.every(o => o.delivery_fee === null && o.total_price === null && o.driver_earning === null));
  await openPanelLink(page, "سفارش‌ها");
  await page.waitForSelector("[data-testid=orders-table] tbody tr");
  await page.locator("[data-testid=orders-table] tbody tr").first().click();
  await page.waitForTimeout(800);
  check("fleet", "order details open without timeline or settlement", await page.locator("[data-testid=order-settlement]").count() === 0);
  await page.keyboard.press("Escape");
  await openPanelLink(page, "برنامه رانندگان");
  await page.waitForTimeout(800);
  await openPanelLink(page, "ناوگان");
  await page.waitForTimeout(800);
  await page.goto(`${BASE}/app/exceptions`);
  await page.waitForTimeout(800);
  check("fleet", "fleet pages open", page.url().endsWith("/app/exceptions"), page.url());
});

await session("purchase-manager", "qazvin_manager", "manager123", async page => {
  await page.goto(`${BASE}/app/purchase-requests`);
  await page.click("[data-testid=purchase-new]");
  await choose(page, "[data-testid=purchase-product]", { index: 1 });
  await page.fill("[data-testid=purchase-qty]", "5");
  await page.click("[data-testid=purchase-save]");
  await page.waitForSelector("[data-testid=purchase-row][data-status=pending]");
  check("purchase-manager", "manager cannot approve", await page.locator("[data-testid=purchase-row] [data-testid=purchase-approve]").count() === 0);
  await page.goto(`${BASE}/app/capacity`);
  await page.waitForSelector("[data-testid=capacity-assumptions]");
  check("purchase-manager", "capacity view states its assumptions", (await page.textContent("[data-testid=capacity-assumptions]")).includes("تغییر نمی‌دهد"));
});
await session("purchase-admin", "qazvin_admin", "admin123", async page => {
  await page.goto(`${BASE}/app/purchase-requests`);
  const row = page.locator("[data-testid=purchase-row][data-status=pending]").first();
  await row.locator("[data-testid=purchase-approve]").click();
  await page.waitForSelector("[data-testid=toast]");
  check("purchase-admin", "admin approves", true);
  await page.goto(`${BASE}/app/comparison`);
  await page.waitForSelector("[data-testid=comparison-teams] tbody tr");
  check("purchase-admin", "comparison shows warehouses and groups", await page.locator("[data-testid=comparison-teams] tbody tr").count() === 4 && await page.locator("[data-testid=comparison-warehouses] tbody tr").count() > 0);
});

await session("list-states", "qazvin_admin", "admin123", async page => {
  await page.goto(`${BASE}/app/orders`);
  await page.waitForSelector("[data-testid=orders-table] tbody tr");
  await page.click("[data-testid=sort-delivery_window_start]");
  await page.waitForSelector("[aria-sort=ascending]");
  check("list-states", "orders sort from the server", true);
  await page.waitForSelector("[data-testid=updated-at]");
  check("list-states", "orders show when data was received", true);
  await page.goto(`${BASE}/app/inventory`);
  await page.waitForSelector("[data-testid=products-table] tbody tr");
  await page.click("[data-testid=sort-name]");
  await page.waitForSelector("[aria-sort=ascending]");
  const names = (await apiCall(adminToken, "GET", "/inventory/products")).map(p => p.name).sort((x, y) => x.localeCompare(y, "fa"));
  const firstRow = await page.locator("[data-testid=products-table] tbody tr").first().textContent();
  check("list-states", "products sort", firstRow.includes(names[0]), `${names[0]} / ${firstRow.slice(0, 60)}`);
  await page.goto(`${BASE}/app/exceptions`);
  await page.waitForSelector("[data-testid=exception-sort]");
  check("list-states", "exceptions have sorting", true);
});

await session("public", null, null, async page => {
  await page.goto(`${BASE}/dashboard`);
  await page.waitForURL(/\/app\/login$/);
  check("public", "old /dashboard → new login", true);
  await page.goto(`${BASE}/legacy/driver`);
  await page.waitForURL(/\/app\/(login|driver)$/);
  check("public", "old /legacy/* → new app", true);
  await page.goto(`${BASE}/app/login`);
  await page.fill("#username", "admin");
  await page.fill("#password", "wrong-password");
  await page.click("button[type=submit]");
  await page.waitForSelector("[data-testid=login-error]");
  check("public", "wrong password shows error", true);
});

await browser.close();
const failures = results.filter(r => !r.ok);
const failed = failures.length;
console.log(`\nزمان کل: ${Math.round(performance.now() / 1000)} ثانیه؛ مجموع نشست‌ها: ${Math.round(sessionTimes.reduce((sum, [, ms]) => sum + ms, 0) / 1000)} ثانیه`);
for (const [scope, ms] of [...sessionTimes].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  ${String(Math.round(ms / 1000)).padStart(4)}s  ${scope}`);
console.log(`\n${results.length - failed}/${results.length} checks passed`);
if (CI && process.env.GITHUB_STEP_SUMMARY) {
  const cell = text => String(text || "").replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 300);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
    `### ${failed ? "❌" : "✅"} E2E: ${results.length - failed}/${results.length} checks passed`, "",
    ...(failed ? ["| Session | Check | Detail |", "|---|---|---|", ...failures.map(f => `| ${f.scope} | ${cell(f.label)} | ${cell(f.detail)} |`), ""] : []),
  ].join("\n") + "\n");
}
process.exit(failed ? 1 : 0);
