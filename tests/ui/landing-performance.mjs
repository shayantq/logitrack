import { chromium } from "playwright";

const base = new URL(process.argv[2] ?? "http://localhost:8001");
const runs = Number(process.argv[3] ?? 5);
if (!Number.isInteger(runs) || runs < 1 || runs > 20) {
  throw new Error("Pass a run count from 1 to 20 as the second argument.");
}

const profile = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  latency: 150,
  downloadKbps: 1600,
  uploadKbps: 750,
  cpuSlowdown: 4,
};
const browser = await chromium.launch({
  executablePath: process.env.CHROME_EXECUTABLE || undefined,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});

async function sample() {
  const context = await browser.newContext({
    viewport: profile.viewport,
    deviceScaleFactor: profile.deviceScaleFactor,
    isMobile: true,
    hasTouch: true,
    colorScheme: "light",
    reducedMotion: "no-preference",
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    const pending = new Set();
    let lastNetworkActivity = 0;
    page.on("request", request => {
      if (new URL(request.url()).origin !== base.origin) return;
      lastNetworkActivity = Date.now();
      pending.add(request);
    });
    const settled = request => {
      if (pending.delete(request)) lastNetworkActivity = Date.now();
    };
    page.on("requestfinished", settled);
    page.on("requestfailed", settled);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: profile.latency,
      downloadThroughput: profile.downloadKbps * 1000 / 8,
      uploadThroughput: profile.uploadKbps * 1000 / 8,
    });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuSlowdown });
    await page.addInitScript(() => {
      const observed = { lcpMs: 0, lcpElement: "", cls: 0 };
      window.landingMetrics = observed;
      new PerformanceObserver(list => {
        const latest = list.getEntries().at(-1);
        observed.lcpMs = latest.startTime;
        observed.lcpElement = latest.element?.tagName ?? "";
      }).observe({ type: "largest-contentful-paint", buffered: true });
      let first = -Infinity;
      let last = -Infinity;
      let session = 0;
      new PerformanceObserver(list => {
        for (const shift of list.getEntries()) {
          if (shift.hadRecentInput) continue;
          if (shift.startTime - last >= 1000 || shift.startTime - first >= 5000) {
            first = shift.startTime;
            session = 0;
          }
          last = shift.startTime;
          session += shift.value;
          observed.cls = Math.max(observed.cls, session);
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    const response = await page.goto(new URL("/", base).href, { waitUntil: "domcontentloaded", timeout: 60_000 });
    if (!response?.ok()) throw new Error(`Landing page returned ${response?.status()}`);
    await page.locator("main h1").waitFor();
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (!pending.size && Date.now() - lastNetworkActivity >= 1500) {
        const painted = await page.evaluate(() => window.landingMetrics.lcpMs > 0);
        if (painted && !pending.size && Date.now() - lastNetworkActivity >= 1500) break;
      }
      if (Date.now() > deadline) throw new Error("No settled landing-page paint within 30 seconds.");
      await page.waitForTimeout(100);
    }
    return await page.evaluate(() => {
      const navigation = performance.getEntriesByType("navigation")[0];
      const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0;
      const resources = performance.getEntriesByType("resource").filter(entry => new URL(entry.name).origin === location.origin);
      const path = entry => new URL(entry.name).pathname;
      const scriptBytes = resources.filter(entry => path(entry).endsWith(".js"))
        .reduce((sum, entry) => sum + entry.encodedBodySize, 0);
      return {
        fcpMs: Math.round(fcp),
        lcpMs: Math.round(window.landingMetrics.lcpMs),
        lcpElement: window.landingMetrics.lcpElement,
        cls: Number(window.landingMetrics.cls.toFixed(3)),
        requests: resources.length + 1,
        bodyBytes: resources.reduce((sum, entry) => sum + entry.encodedBodySize, navigation.encodedBodySize),
        scriptBytes,
        cityResources: resources.map(path).filter(name => /\/(three|CityScene)-.*\.js$/.test(name)),
      };
    });
  } finally {
    await context.close();
  }
}

try {
  const samples = [];
  for (let i = 0; i < runs; i += 1) samples.push(await sample());
  const median = {};
  for (const key of ["fcpMs", "lcpMs", "cls", "requests", "bodyBytes", "scriptBytes"]) {
    const values = samples.map(result => result[key]).sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    median[key] = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
  }
  console.log(JSON.stringify({ url: base.origin, chromium: browser.version(), profile, median, samples }, null, 2));
} finally {
  await browser.close();
}
