const count = document.getElementById("pending-count");
const button = document.getElementById("reconnect");
const status = document.getElementById("connection-status");
const warehousePage = ["/app/picking", "/app/my-tasks"].includes(window.location.pathname.replace(/\/$/, ""));
if (warehousePage) {
  document.title = "وضعیت اتصال انبار — پسینه";
  document.querySelector("main").dataset.testid = "picking-offline-page";
  document.getElementById("offline-message").textContent = "اسکن‌های ذخیره‌شدهٔ برداشت، پس از برقراری اتصال و بازیابی نشست همین حساب ارسال می‌شوند.";
}
try {
  const pending = Number(sessionStorage.getItem(warehousePage ? "pasineh-picking-pending-count" : "pasineh-driver-pending-count"));
  if (Number.isSafeInteger(pending) && pending > 0) {
    count.textContent = `${new Intl.NumberFormat("fa-IR").format(pending)} مورد در صف ارسال`;
    count.hidden = false;
  }
} catch { /* The offline page still works with storage disabled. */ }

async function reconnect(manual = false) {
  if (button.disabled || (!manual && navigator.onLine === false)) return;
  button.disabled = true;
  if (manual) status.textContent = "در حال بررسی اتصال…";
  try {
    const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(6000) : undefined;
    const response = await fetch("/health", { cache: "no-store", credentials: "omit", signal });
    if (response.ok && (await response.json()).status === "ok") {
      window.location.replace(window.location.pathname === "/driver-offline.html" ? "/app/driver" : window.location.href);
      return;
    }
  } catch { /* Wait for another check. */ }
  button.disabled = false;
  if (manual) status.textContent = "اتصال هنوز برقرار نشده است.";
}

button.addEventListener("click", () => { void reconnect(true); });
window.addEventListener("online", () => { void reconnect(); });
window.setInterval(() => { void reconnect(); }, 8000);
