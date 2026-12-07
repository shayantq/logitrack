import assert from "node:assert/strict";

export async function verifyPlatformContactAccess(page, base, token, passed) {
  const headers = { Authorization: `Bearer ${token}` };
  const href = path => new URL(path, base).href;
  async function api(method, path, data) {
    const response = await page.request.fetch(href(path), { method, headers, data });
    assert.ok(response.ok(), `${method} ${path} failed (${response.status()})`);
    return response.json();
  }

  const me = await api("GET", "/users/me");
  const [first, second] = await api("GET", "/platform/organizations");
  assert.ok(first && second, "the contact scenario needs two synthetic organizations");
  const scope = `/platform/organizations/${first.id}`;
  const contactsPath = `${scope}/support-contacts`;
  const show = page.getByRole("button", { name: "مشاهدهٔ اطلاعات تماس", exact: true });
  const shown = page.getByRole("button", { name: "پنهان‌کردن اطلاعات تماس", exact: true });
  const currentGrants = new Set();
  async function grant() {
    const result = await api("POST", `${scope}/support-access`, {
      user_id: me.id, scope: "contacts", reason: "Synthetic browser contact review", minutes: 5,
    });
    currentGrants.add(result.id);
    return result.id;
  }
  async function revoke(id) {
    await api("POST", `/platform/support-access/${id}/revoke`);
    currentGrants.delete(id);
  }
  async function openProfile(org) {
    const row = page.getByTestId("orgs-table").getByRole("row").filter({ hasText: org.name }).first();
    await row.getByRole("button", { name: "پروفایل", exact: true }).click();
    await show.waitFor();
  }
  async function requestContacts(org = first) {
    const url = href(`/platform/organizations/${org.id}/support-contacts`);
    const result = page.waitForResponse(response => response.url() === url && response.request().method() === "GET");
    await show.click();
    return result;
  }
  async function closeProfile() {
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  }

  try {
    await openProfile(first);
    const denied = await requestContacts();
    assert.equal(denied.status(), 403);
    assert.equal(denied.headers()["cache-control"], "no-store");
    assert.equal(await shown.count(), 0);
    passed("ordinary profile does not reveal contact information");

    const grantId = await grant();
    const allowed = await requestContacts();
    assert.equal(allowed.status(), 200);
    assert.equal(allowed.headers()["cache-control"], "no-store");
    const { grant_id: displayedGrant, users } = await allowed.json();
    assert.equal(displayedGrant, grantId);
    await shown.waitFor();
    const email = users.find(user => user.email)?.email;
    assert.ok(email, "the organization should have a synthetic staff email");
    const dialog = page.getByRole("dialog");
    const matchingEmails = dialog.getByText(email, { exact: true });
    // The organization contact and a staff member can share the same email address.
    await dialog.getByRole("cell", { name: email, exact: true }).waitFor();
    passed("a scoped read shows the authorized contact payload");

    async function assertContactsCleared() {
      await shown.waitFor({ state: "hidden" });
      assert.equal(await matchingEmails.count(), 0, "contact data remains in the dialog");
    }

    const checkedUrl = href(`${contactsPath}/${grantId}`);
    const recheck = page.waitForResponse(response => response.url() === checkedUrl
      && response.request().method() === "HEAD" && response.status() === 403, { timeout: 12000 });
    await revoke(grantId);
    await recheck;
    await assertContactsCleared();
    passed("revoking the displayed grant clears the open profile");

    await grant();
    assert.equal((await requestContacts()).status(), 200);
    await shown.waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await assertContactsCleared();
    assert.equal((await requestContacts()).status(), 200);
    await shown.waitFor();
    await closeProfile();
    await openProfile(second);
    assert.equal((await requestContacts(second)).status(), 403);
    await assertContactsCleared();
    passed("focus loss and organization switching clear sensitive DOM state");
    await closeProfile();

    const signingOutTab = await page.context().newPage();
    try {
      await signingOutTab.goto(href("/health"));
      await page.bringToFront();
      await openProfile(first);
      assert.equal((await requestContacts()).status(), 200);
      await shown.waitFor();
      // The app re-reads shared storage when the browser delivers this event.
      // Keep the API session available for revoking the fixture's temporary grants.
      await signingOutTab.evaluate(() => localStorage.setItem("pasineh-logout-pending", "1"));
      await assertContactsCleared();
      await page.waitForURL(url => url.pathname === "/app/login");
      await signingOutTab.evaluate(() => localStorage.removeItem("pasineh-logout-pending"));
      passed("a sign-out notification from another tab clears displayed contacts");
    } finally {
      await signingOutTab.close();
    }
  } finally {
    for (const id of currentGrants) await revoke(id);
  }
}
