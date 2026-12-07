import assert from "node:assert/strict";
import { waitForPageCondition } from "./wait-for-page-condition.mjs";

const DELIVERY_DB = "pasineh-delivery-outbox";
const PICKING_DB = "pasineh-picking-outbox";
const PICK_MARKER = "NG-0004 synthetic picking draft";

export async function assertSealedQueue(page, database, minimum, markers) {
  const state = await page.evaluate(({ database, markers }) => new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 2);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => request.transaction.abort();
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(["pending", "sealed"]);
      const pending = tx.objectStore("pending").count();
      const rows = tx.objectStore("sealed").getAll();
      tx.oncomplete = () => {
        db.close();
        resolve({
          plaintext: pending.result,
          count: rows.result.length,
          sealed: rows.result.every(row => {
            if (!(row.data instanceof ArrayBuffer) || row.iv?.length !== 12 || row.owner || row.work || row.body || row.key) return false;
            const contents = JSON.stringify(row) + new TextDecoder().decode(row.data);
            return markers.every(marker => !contents.includes(marker));
          }),
          legacyCount: sessionStorage.getItem("pasineh-driver-pending-count") || sessionStorage.getItem("pasineh-picking-pending-count"),
        });
      };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), { database, markers });
  assert.equal(state.plaintext, 0, "legacy pending store is empty after migration");
  assert.ok(state.count >= minimum && state.sealed, "payloads are encrypted without persisted keys or cleartext identifiers");
  assert.equal(state.legacyCount, null, "signed-out fallback has no saved counter");
}

async function login(page, base, username, password) {
  await page.goto(`${base}/app/login`);
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.locator("button[type=submit]").click();
  await page.getByTestId("org-name").waitFor();
}

async function logout(page, offline = false) {
  const confirmed = offline ? Promise.resolve() : page.waitForResponse(response =>
    new URL(response.url()).pathname === "/auth/logout" && response.status() === 204);
  await page.getByTestId("user-menu").click();
  await page.getByTestId("logout").click();
  await (offline ? page.getByTestId("offline-session-locked") : page.locator("#username")).waitFor();
  await confirmed;
}

export async function verifySharedDeviceDelivery({ page, base, proofOrder, submit, attempts }) {
  const context = page.context();
  const queue = tab => tab.getByTestId("delivery-queue-item").filter({ hasText: proofOrder.tracking_code });
  const peer = await context.newPage();
  const observer = await context.newPage();
  try {
    const openedKey = peer.waitForResponse(response => response.url().endsWith("/auth/offline-queue-key") && response.ok());
    await peer.goto(`${base}/app/driver`);
    await openedKey;
    await observer.goto(`${base}/app/driver`);
    await observer.getByTestId("org-name").waitFor();
    await waitForPageCondition(page, async () => !!(await navigator.serviceWorker.getRegistration("/app/driver"))?.active);
    await context.setOffline(true);
    await submit();
    await queue(page).waitFor();
    await queue(peer).waitFor();
    await queue(observer).waitFor();
    await assertSealedQueue(page, DELIVERY_DB, 1, [proofOrder.tracking_code, "نگهبان ساختمان"]);

    // Playwright's clock is shared by the whole context. Simulate expiry in the resumed tab only.
    await peer.evaluate(() => {
      const now = Date.now.bind(Date);
      Date.now = () => now() + 31 * 60 * 1000;
      window.dispatchEvent(new Event("focus"));
    });
    await peer.getByTestId("offline-session-locked").waitFor();
    assert.equal(await queue(peer).count(), 0, "expired tab no longer renders a private draft");
    await logout(page, true);
    await observer.getByTestId("offline-session-locked").waitFor();
    assert.equal(await queue(observer).count(), 0, "logout clears the other tab's private queue");
    await assertSealedQueue(page, DELIVERY_DB, 1, [proofOrder.tracking_code]);
    const navigation = await peer.goto(`${base}/app/driver`);
    await peer.getByTestId("driver-offline-page").waitFor({ timeout: 8000 }).catch(async () => {
      const state = await peer.evaluate(() => ({
        offline: !navigator.onLine, worker: !!navigator.serviceWorker.controller, title: document.title,
      }));
      throw new Error(`Offline document unavailable (${navigation?.status()}, worker response ${navigation?.fromServiceWorker()}): ${JSON.stringify(state)}`);
    });
    assert.equal(await peer.locator("#pending-count").count(), 0, "offline reload has no account-specific counter");
    assert.equal(await peer.getByText(proofOrder.tracking_code).count(), 0);
    const cachedPaths = await peer.evaluate(async () => {
      const driverCaches = (await caches.keys()).filter(cache => cache.startsWith("pasineh-driver-offline-"));
      return (await Promise.all(driverCaches.map(async name => (await (await caches.open(name)).keys())
        .map(request => new URL(request.url).pathname)))).flat().sort();
    });
    assert.deepEqual(cachedPaths, ["/driver-offline.html", "/driver-offline.js"]);
  } finally {
    await peer.close();
    await observer.close();
    await context.setOffline(false);
  }
  await waitForPageCondition(page, () => !localStorage.getItem("pasineh-logout-pending"));

  let replays = 0;
  const statuses = [];
  const recordReplay = request => {
    if (request.method() === "POST" && new URL(request.url()).pathname.startsWith(`/orders/${proofOrder.id}/`)) replays++;
  };
  const recordSessionResponse = response => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/auth/") || path === "/users/me") statuses.push(`${path} ${response.status()}`);
  };
  context.on("request", recordReplay);
  page.on("response", recordSessionResponse);
  try {
    for (const username of ["qazvin_driver2", "driver_ali"]) {
      const opened = page.waitForResponse(response => response.url().endsWith("/auth/offline-queue-key") && response.ok())
        .catch(() => null);
      try {
        await login(page, base, username, "driver123");
      } catch (error) {
        const state = await page.evaluate(() => ({
          path: location.pathname, online: navigator.onLine,
          alert: document.querySelector("[role=alert]")?.textContent,
        }));
        throw new Error(`Alternate driver ${username} could not sign in. ${statuses.join(", ")} ${JSON.stringify(state)}`, { cause: error });
      }
      assert.ok(await opened, `Could not open the alternate driver's own queue. ${statuses.join(", ")}`);
      assert.equal(await queue(page).count(), 0, "a different driver cannot see or replay the photo draft");
      assert.equal((await attempts()).length, 0, "switching accounts must leave the order untouched");
      await logout(page);
    }
    assert.equal(replays, 0, "neither alternate account sent the original draft");
  } finally {
    context.off("request", recordReplay);
    page.off("response", recordSessionResponse);
  }

  await login(page, base, "qazvin_driver1", "driver123");
  await page.getByTestId("toast").filter({ hasText: "تحویل و عکس ثبت شدند." }).waitFor();
  const saved = await attempts();
  assert.equal(saved.length, 1, "same owner replay creates one attempt");
  assert.equal(saved[0].evidence.length, 1, "same owner replay creates one photo");
}

export async function verifyProofPreviewRevocation(page) {
  const image = page.getByTestId("attempt-photo-image");
  await image.waitFor();
  await waitForPageCondition(page, () => document.querySelector('[data-testid="attempt-photo-image"]')?.naturalWidth > 0);
  const url = await image.getAttribute("src");
  assert.ok(url?.startsWith("blob:"));
  await page.evaluate(expected => {
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = function (value) {
      revoke.call(URL, value);
      if (value === expected) {
        URL.revokeObjectURL = revoke;
        document.documentElement.dataset.proofUrlRevoked = "true";
      }
    };
  }, url);
  await page.keyboard.press("Escape");
  await image.waitFor({ state: "detached" });
  await waitForPageCondition(page, () => document.documentElement.dataset.proofUrlRevoked === "true");
}

export async function verifyLegacyPicking({ browser, base, owner }) {
  const context = await browser.newContext({ locale: "fa-IR", timezoneId: "Asia/Tehran" });
  await context.addInitScript(() => localStorage.setItem("tours-off", "1"));
  const page = await context.newPage();
  try {
    await page.goto(`${base}/health`);
    await page.evaluate(({ database, owner, marker }) => new Promise((resolve, reject) => {
      const request = indexedDB.open(database, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("pending", { keyPath: ["owner", "id"] }).createIndex("owner", "owner");
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction("pending", "readwrite");
        const store = tx.objectStore("pending");
        for (const namespace of [owner, "99999:99999"]) {
          store.add({
            owner: namespace, id: crypto.randomUUID(), createdAt: Date.now(), revision: 0, attempts: 1, retryAt: 0,
            error: namespace === owner ? undefined : { message: "Synthetic rejected scan", blocked: true },
            lineId: 98765, listId: 98765, listCode: marker, productCode: "NG0004-PRIVATE-SKU", body: { quantity: 1 },
          });
        }
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    }), { database: PICKING_DB, owner, marker: PICK_MARKER });
    await page.goto(`${base}/app/login`);
    await waitForPageCondition(page, database => new Promise(resolve => {
      const request = indexedDB.open(database, 2);
      request.onupgradeneeded = () => request.transaction.abort();
      request.onerror = () => resolve(false);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction("sealed");
        const count = tx.objectStore("sealed").count();
        tx.oncomplete = () => { db.close(); resolve(count.result === 2); };
      };
    }), PICKING_DB);
    await assertSealedQueue(page, PICKING_DB, 2, [PICK_MARKER, "NG0004-PRIVATE-SKU", owner]);

    const otherKey = page.waitForResponse(response => response.url().endsWith("/auth/offline-queue-key") && response.ok()
      && response.request().postDataJSON().legacy_public_key);
    await login(page, base, "manager_tehran", "manager123");
    await otherKey;
    await page.goto(`${base}/app/my-tasks`);
    await page.getByTestId("my-tasks-page").waitFor();
    assert.equal(await page.getByText(PICK_MARKER).count(), 0);
    await logout(page);

    await login(page, base, "qazvin_manager", "manager123");
    await page.goto(`${base}/app/my-tasks`);
    const draft = page.getByTestId("picking-queue-item").filter({ hasText: PICK_MARKER });
    await draft.waitFor();
    assert.equal(await draft.count(), 1, "the owner recovers only its blocked draft");
    assert.ok((await draft.textContent()).includes("از نسخهٔ قبلی بازیابی شد"));
    await page.reload();
    await draft.waitFor();
    assert.equal(await draft.getByTestId("picking-queue-retry").count(), 1);
  } finally {
    await context.close();
  }
}
