/** توکن دسترسی فقط تا پایان عمر همین صفحه در حافظه است. */
let accessToken: string | null = null;
let revision = 0;
let lifetime = new AbortController();
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const boundaries = new Set<() => void>();

export const LOGOUT_PENDING_KEY = "pasineh-logout-pending";
export const SESSION_CHANGED_KEY = "pasineh-session-changed";
const sessionHeaders = { "X-Requested-With": "pasineh" };

function timeoutSignal() {
  return typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(10000) : undefined;
}

try {
  localStorage.removeItem("access_token");
  localStorage.removeItem("demo-link");
} catch { /* storage may be blocked */ }
function clearLegacyStorage() {
  try {
    sessionStorage.removeItem("access_token");
    sessionStorage.removeItem("pasineh-driver-pending-count");
    sessionStorage.removeItem("pasineh-picking-pending-count");
  } catch { /* storage may be blocked */ }
}
clearLegacyStorage();

function updateToken(token: string | null, boundary = false) {
  if (!boundary && token === accessToken) return;
  accessToken = token;
  clearTimeout(expiryTimer);
  const exp = claims(token).exp;
  if (typeof exp === "number") {
    expiryTimer = setTimeout(() => {
      if (accessToken === token) tokenStore.clear();
    }, Math.max(0, exp * 1000 - Date.now()));
  }
  if (boundary) {
    revision += 1;
    const previous = lifetime;
    lifetime = new AbortController();
    previous.abort();
    clearLegacyStorage();
    boundaries.forEach(listener => listener());
  }
  listeners.forEach(listener => listener());
}

function checkExpiry() {
  if (accessToken && (claims(accessToken).exp ?? 0) * 1000 <= Date.now()) tokenStore.clear();
}

export const tokenStore = {
  get: () => accessToken,
  revision: () => revision,
  active(expected: number) {
    syncBrowserSession();
    checkExpiry();
    return expected === revision && !!accessToken && !logoutPending();
  },
  signal: () => lifetime.signal,
  demoSession: () => claims(accessToken).demo_sid,
  set(token: string) {
    updateToken(token, true);
  },
  clear() {
    updateToken(null, true);
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  onBoundary(listener: () => void) {
    boundaries.add(listener);
    return () => { boundaries.delete(listener); };
  },
};

let pendingLogout: boolean | undefined;
function logoutPending(): boolean {
  if (pendingLogout !== undefined) return pendingLogout;
  try { return localStorage.getItem(LOGOUT_PENDING_KEY) === "1"; }
  catch { return false; }
}

function setLogoutPending(pending: boolean) {
  pendingLogout = pending;
  try {
    if (pending) localStorage.setItem(LOGOUT_PENDING_KEY, "1");
    else localStorage.removeItem(LOGOUT_PENDING_KEY);
    pendingLogout = undefined;
  } catch { /* use the in-memory flag */ }
}

function storedSessionMarker() {
  try { return localStorage.getItem(SESSION_CHANGED_KEY); }
  catch { return null; }
}

let sessionMarker = storedSessionMarker();
let browserLogout = logoutPending();
const browserChanges = typeof BroadcastChannel === "function" ? new BroadcastChannel("pasineh-session-boundary") : null;
const browserListeners = new Set<(signingOut: boolean) => void>();

function applyBrowserSession(marker: string | null, signingOut: boolean) {
  const changed = marker !== sessionMarker || (signingOut && !browserLogout);
  sessionMarker = marker;
  browserLogout = signingOut;
  if (changed) {
    tokenStore.clear();
    browserListeners.forEach(listener => listener(signingOut));
  }
}

function syncBrowserSession() {
  const marker = storedSessionMarker();
  applyBrowserSession(marker ?? sessionMarker, logoutPending());
}

function publishBrowserSession(signingOut: boolean) {
  sessionMarker = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  browserLogout = signingOut;
  try { localStorage.setItem(SESSION_CHANGED_KEY, sessionMarker); }
  catch { /* Use the channel when storage is disabled. */ }
  browserChanges?.postMessage({ marker: sessionMarker, signingOut });
}

export function watchBrowserSession(listener: (signingOut: boolean) => void) {
  browserListeners.add(listener);
  return () => { browserListeners.delete(listener); };
}

window.addEventListener("storage", event => {
  if (!event.key || event.key === LOGOUT_PENDING_KEY || event.key === SESSION_CHANGED_KEY) {
    applyBrowserSession(storedSessionMarker(), logoutPending());
  }
});
browserChanges?.addEventListener("message", event => {
  const { marker, signingOut } = event.data as { marker: string; signingOut: boolean };
  // Storage is authoritative when available. Queued channel messages may have been superseded.
  const current = storedSessionMarker();
  if (current && current !== marker) return;
  if (!current) pendingLogout = signingOut;
  applyBrowserSession(marker, current ? logoutPending() : signingOut);
});
function recheckSession() { syncBrowserSession(); checkExpiry(); }
window.addEventListener("focus", recheckSession);
window.addEventListener("pageshow", recheckSession);
document.addEventListener("visibilitychange", recheckSession);

export function acceptSession(token: string) {
  setLogoutPending(false);
  publishBrowserSession(false);
  tokenStore.set(token);
}

// درخواست‌های تغییردهندهٔ کوکی به ترتیب اجرا می‌شوند. Web Locks همین ترتیب را بین زبانه‌ها هم حفظ می‌کند.
let cookieQueue = Promise.resolve();
export function sessionRequest<T>(request: () => Promise<T>): Promise<T> {
  const result = cookieQueue.then(() => navigator.locks
    ? navigator.locks.request("pasineh-session-cookie", request)
    : request());
  cookieQueue = result.then(() => undefined, () => undefined);
  return result;
}

function claims(token: string | null): { exp?: number; sid?: string; sub?: string; demo?: boolean; org?: number | null; demo_sid?: string } {
  if (!token) return {};
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); }
  catch { return {}; }
}

let refreshing: { revision: number; result: Promise<boolean> } | undefined;
function refreshSession(): Promise<boolean> {
  const requestedRevision = revision;
  if (refreshing?.revision === requestedRevision) return refreshing.result;
  const previous = claims(accessToken);
  const result = sessionRequest(async () => {
    if (revision !== requestedRevision || logoutPending()) return false;
    const response = await fetch("/auth/refresh", {
      method: "POST", credentials: "same-origin", headers: sessionHeaders, signal: timeoutSignal(),
    });
    if (!response.ok) {
      if (response.status === 401 && revision === requestedRevision && accessToken) tokenStore.clear();
      return false;
    }
    const { access_token: token } = await response.json();
    if (typeof token !== "string" || revision !== requestedRevision || logoutPending()) return false;
    const next = claims(token);
    if (accessToken && (previous.sid !== next.sid || previous.sub !== next.sub || previous.demo !== next.demo
      || (previous.org !== undefined && previous.org !== next.org)
      || (previous.demo_sid !== undefined && previous.demo_sid !== next.demo_sid))) {
      tokenStore.clear();
      return false;
    }
    updateToken(token);
    return true;
  }).catch(() => false).finally(() => {
    if (refreshing?.result === result) refreshing = undefined;
  });
  refreshing = { revision: requestedRevision, result };
  return result;
}

export async function accessTokenForRequest(): Promise<string | null> {
  recheckSession();
  const requestedRevision = revision;
  const { exp } = claims(accessToken);
  if (navigator.onLine && typeof exp === "number" && exp * 1000 - Date.now() < 60_000) await refreshSession();
  return tokenStore.active(requestedRevision) ? accessToken : null;
}

export async function restoreSession() {
  recheckSession();
  if (logoutPending()) await retryLogout();
  else if (!accessToken) await refreshSession();
}

let ending: Promise<void> | null = null;
export function retryLogout(): Promise<void> {
  if (!logoutPending()) return Promise.resolve();
  if (ending) return ending;
  ending = sessionRequest(async () => {
    if (!logoutPending()) return;
    const response = await fetch("/auth/logout", {
      method: "POST", credentials: "same-origin", headers: sessionHeaders, keepalive: true, signal: timeoutSignal(),
    });
    if (response.ok) setLogoutPending(false);
  }).catch(() => { /* retry on reconnect or reload */ }).finally(() => { ending = null; });
  return ending;
}

export function endSession() {
  setLogoutPending(true);
  publishBrowserSession(true);
  tokenStore.clear();
  return retryLogout();
}
