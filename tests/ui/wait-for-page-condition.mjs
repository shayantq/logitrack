import { setTimeout as delay } from "node:timers/promises";

// Playwright's waitForFunction uses eval in the page, which the app's CSP blocks.
export async function waitForPageCondition(page, read, arg, { timeout = 30_000, accepts = Boolean } = {}) {
  const deadline = performance.now() + timeout;
  do {
    if (accepts(await page.evaluate(read, arg))) return;
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(`Page condition timed out after ${timeout} ms: ${read}`);
}
