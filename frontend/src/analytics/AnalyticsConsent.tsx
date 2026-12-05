import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { Button, Card } from "@/ui/primitives";
import { analyticsConfig, campaignParams, marketingPage } from "./config";
import {
  browserAllowsAnalytics, clearAnalyticsCookies, consentAllowsAnalytics, CONSENT_KEY, GA_SCRIPT_ID,
  readConsent, saveConsent, setTagDisabled, type AnalyticsConsent,
} from "./consent";

const OpenPreferences = createContext<(() => void) | null>(null);

export function AnalyticsSettingsButton({ className }: { className?: string }) {
  const open = useContext(OpenPreferences);
  if (!open) return null;
  return <button type="button" className={className} onClick={open} data-testid="analytics-settings">تنظیمات حریم خصوصی</button>;
}

export function AnalyticsConsentProvider({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const [preference, setPreference] = useState<AnalyticsConsent>(() => analyticsConfig ? readConsent() : "undecided");
  const [settings, setSettings] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [entryCampaign] = useState(() => analyticsConfig?.document === "marketing" ? campaignParams(window.location.search).toString() : "");
  const tracker = useRef<typeof import("./ga4")>();
  const heading = useRef<HTMLHeadingElement>(null);
  const marketing = analyticsConfig?.document === "marketing" && marketingPage(pathname) !== null;
  const openSettings = useCallback(() => { setSaveError(false); setSettings(true); }, []);

  const stop = useCallback((reload: boolean) => {
    if (!analyticsConfig) return;
    setTagDisabled(analyticsConfig.measurementId, true);
    tracker.current?.stopTracking();
    clearAnalyticsCookies();
    if (reload && document.getElementById(GA_SCRIPT_ID)) window.location.reload();
  }, []);

  useEffect(() => {
    if (!analyticsConfig) return;
    const sync = () => {
      setPreference(readConsent());
      if (!consentAllowsAnalytics()) stop(true);
    };
    const onStorage = ({ key }: StorageEvent) => { if (!key || key === CONSENT_KEY) sync(); };
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", sync);
    };
  }, [stop]);

  useEffect(() => {
    if (!marketing || preference !== "accepted" || !consentAllowsAnalytics()) return;
    let active = true;
    void import("./ga4").then(runtime => {
      if (!active || !consentAllowsAnalytics()) return;
      tracker.current = runtime;
      runtime.viewPage(pathname, entryCampaign);
    }).catch(() => { /* The website works independently of analytics. */ });
    return () => { active = false; };
  }, [marketing, pathname, preference, entryCampaign]);

  useEffect(() => { if (settings) heading.current?.focus(); }, [settings]);

  function choose(choice: "accepted" | "rejected") {
    if (!analyticsConfig) return;
    const saved = saveConsent(choice);
    if (choice === "rejected") stop(saved);
    if (choice === "accepted" && saved) setTagDisabled(analyticsConfig.measurementId, false);
    setPreference(readConsent());
    setSaveError(!saved);
    if (saved) setSettings(false);
  }

  const settingsAvailable = Boolean(analyticsConfig && (marketing || pathname === "/privacy"));
  const browserAllows = settingsAvailable && browserAllowsAnalytics();
  const show = settingsAvailable && (settings || (marketing && browserAllows && preference === "undecided"));
  return (
    <OpenPreferences.Provider value={settingsAvailable ? openSettings : null}>
      {children}
      {show && (
        <Card role="region" dir="rtl" aria-labelledby="analytics-consent-title" data-testid="analytics-consent"
          className="fixed inset-x-3 bottom-3 z-50 mx-auto w-auto max-w-2xl space-y-3 border border-border p-4 shadow-float sm:p-5"
          onKeyDown={event => { if (settings && event.key === "Escape") setSettings(false); }}>
          <h2 id="analytics-consent-title" ref={heading} tabIndex={-1} className="text-base font-bold">تنظیمات حریم خصوصی</h2>
          <p className="text-sm leading-7 text-text-2">
            ما برای بررسی بازدیدها و بهبود تجربه کاربری وب‌سایت، از ابزار تحلیل آماری استفاده می‌کنیم. فعال‌سازی این ابزار اختیاری است.
          </p>
          {!browserAllows && <p className="text-sm text-text-2">تنظیمات مرورگر، تحلیل آماری را غیرفعال کرده است.</p>}
          {saveError && <p role="status" className="text-sm text-text-2">مرورگر اجازهٔ ذخیرهٔ این انتخاب را نداد.</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" className="min-h-11 flex-1" data-testid="analytics-accept"
              disabled={!browserAllows} onClick={() => choose("accepted")}>پذیرش</Button>
            <Button type="button" variant="secondary" className="min-h-11 flex-1" data-testid="analytics-reject"
              onClick={() => choose("rejected")}>رد کردن</Button>
            {settings && <Button type="button" variant="ghost" className="min-h-11" onClick={() => setSettings(false)}>بستن</Button>}
          </div>
        </Card>
      )}
    </OpenPreferences.Provider>
  );
}
