/** توکن دسترسی فقط تا پایان عمر همین صفحه در حافظه است. */
let accessToken: string | null = null;
let revision = 0;
const listeners = new Set<() => void>();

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
try { sessionStorage.removeItem("access_token"); }
catch { /* storage may be blocked */ }

function updateToken(token: string | null) {
  if (token === accessToken) return;
  accessToken = token;
  listeners.forEach(listener => listener());
}

export const tokenStore = {
  get: () => accessToken,
  revision: () => revision,
  set(token: string) {
    revision += 1;
    updateToken(token);
  },
  clear() {
    revision += 1;
    updateToken(null);
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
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

export function acceptSession(token: string) {
  setLogoutPending(false);
  tokenStore.set(token);
  try { localStorage.setItem(SESSION_CHANGED_KEY, `${Date.now()}-${Math.random()}`); }
  catch { /* other tabs can pick up the cookie on reload */ }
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

function claims(token: string | null): { exp?: number; sid?: string; sub?: string; demo?: boolean } {
  if (!token) return {};
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); }
  catch { return {}; }
}

let refreshing: Promise<boolean> | null = null;
function refreshSession(): Promise<boolean> {
  if (refreshing) return refreshing;
  const requestedRevision = revision;
  const previous = claims(accessToken);
  refreshing = sessionRequest(async () => {
    if (revision !== requestedRevision || logoutPending()) return false;
    const response = await fetch("/auth/refresh", {
      method: "POST", credentials: "same-origin", headers: sessionHeaders, signal: timeoutSignal(),
    });
    if (!response.ok) return false;
    const { access_token: token } = await response.json();
    if (typeof token !== "string" || revision !== requestedRevision || logoutPending()) return false;
    const next = claims(token);
    if (accessToken && (previous.sid !== next.sid || previous.sub !== next.sub || previous.demo !== next.demo)) {
      tokenStore.clear();
      return false;
    }
    updateToken(token);
    return true;
  }).catch(() => false).finally(() => { refreshing = null; });
  return refreshing;
}

export async function accessTokenForRequest(): Promise<string | null> {
  const requestedRevision = revision;
  const { exp } = claims(accessToken);
  if (typeof exp === "number" && exp * 1000 - Date.now() < 60_000) await refreshSession();
  return revision === requestedRevision && !logoutPending() ? accessToken : null;
}

export async function restoreSession() {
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
  tokenStore.clear();
  return retryLogout();
}
