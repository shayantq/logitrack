import { setTimeout as delay } from "node:timers/promises";

// Playwright's waitForFunction uses eval in the page, which the app's CSP blocks.
export async function waitForPageCondition(page, read, arg, { timeout = 30_000, accepts = Boolean } = {}) {
  const deadline = performance.now() + timeout;
  do {
    const value = await page.evaluate(read, arg);
    if (accepts(value)) return value;
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(`Page condition timed out after ${timeout} ms: ${read}`);
}
