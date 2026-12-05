export type AnalyticsConsent = "undecided" | "accepted" | "rejected";
export const CONSENT_KEY = "pasineh.analytics.consent.v1";
export const GA_COOKIE_PREFIX = "pasineh_ga4";
export const GA_SCRIPT_ID = "pasineh-ga4-tag";
let rejectWithoutStorage = false;

export function browserAllowsAnalytics() {
  const navigator = window.navigator as Navigator & { globalPrivacyControl?: boolean };
  return navigator.globalPrivacyControl !== true && navigator.doNotTrack !== "1";
}

export function readConsent(): AnalyticsConsent {
  if (rejectWithoutStorage) return "rejected";
  try {
    const preference = localStorage.getItem(CONSENT_KEY);
    return preference === "accepted" || preference === "rejected" ? preference : "undecided";
  } catch {
    return "undecided";
  }
}

export function consentAllowsAnalytics() {
  return browserAllowsAnalytics() && readConsent() === "accepted";
}

export function saveConsent(preference: Exclude<AnalyticsConsent, "undecided">) {
  try {
    localStorage.setItem(CONSENT_KEY, preference);
    rejectWithoutStorage = false;
    return true;
  } catch {
    if (preference === "rejected") {
      rejectWithoutStorage = true;
      try { localStorage.removeItem(CONSENT_KEY); } catch { /* The current document still honors rejection. */ }
    }
    return false;
  }
}

export function setTagDisabled(measurementId: string, disabled: boolean) {
  Reflect.set(window, `ga-disable-${measurementId}`, disabled);
}

export function clearAnalyticsCookies() {
  try {
    for (const cookie of document.cookie.split(";")) {
      const name = cookie.split("=", 1)[0].trim();
      if (!name.startsWith(`${GA_COOKIE_PREFIX}_`)) continue;
      const expired = `${name}=; Max-Age=0; Path=/; SameSite=Lax; Secure`;
      document.cookie = expired;
      document.cookie = `${expired}; Domain=${window.location.hostname}`;
    }
  } catch { /* Cookie access can be blocked by the browser. */ }
}
