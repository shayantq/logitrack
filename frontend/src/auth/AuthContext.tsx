import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { api, ApiError, errorMessage, setUnauthorizedHandler, unwrap, type Schemas } from "@/api/client";
import { acceptSession, endSession, restoreSession, retryLogout, sessionRequest, tokenStore, watchBrowserSession } from "@/auth/session";
import { preparePasskeyLogin, verifyPasskeyLogin } from "@/auth/passkeys";
import { useToast } from "@/components/Toast";
import { PLATFORM_ROLES, type Role } from "@/lib/labels";
import { protectLegacyDeliveries } from "@/pages/driver/deliveryOutbox";
import { pickingOutbox } from "@/pages/warehouse/pickingOutbox";

export type Me = Schemas["MeResponse"] & { role: Role };

interface AuthState {
  me: Me | null;
  loading: boolean;
  login: (username: string, password: string, remember?: boolean, otp?: string) => Promise<Me>;
  loginWithPasskey: (username: string, password: string, remember?: boolean) => Promise<Me>;
  establishSession: (token: string) => void;
  logout: () => void;
  isPlatform: boolean;
}

const AuthContext = createContext<AuthState | null>(null);

let verifiedScope: string | null = null;
tokenStore.onBoundary(() => { verifiedScope = null; });

const meQueryOptions = {
  queryKey: ["me"],
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const revision = tokenStore.revision();
    const request = api.GET("/users/me", { signal }).then(result => {
      if (result.response.status === 403 && tokenStore.active(revision)) tokenStore.clear();
      return result;
    });
    const me = (await unwrap(request)) as Me;
    if (!tokenStore.active(revision)) throw new ApiError("برای ادامه دوباره وارد شوید.", 401);
    const scope = JSON.stringify([me.is_demo, me.organization_id, me.id, me.role, me.warehouse_id, me.driver_status]);
    if (verifiedScope !== null && verifiedScope !== scope) {
      tokenStore.clear();
      throw new ApiError("دسترسی حساب تغییر کرده است. دوباره وارد شوید.", 401);
    }
    verifiedScope = scope;
    return me;
  },
  staleTime: 5 * 60_000,
  retry: false,
};

/** رمز درست بود و کد ورود دومرحله‌ای لازم است (فرم ورود فیلد کد را نشان می‌دهد) */
export class MfaRequiredError extends ApiError {
  constructor(message: string, status: number, readonly passkeyAvailable: boolean) { super(message, status); }
}

/** صفحه اول هر کاربر بعد از ورود (راننده تأییدنشده ← فرم احراز هویت) */
export function homePathFor(user: { role: Role | string; driver_status?: string | null; must_change_password?: boolean; mfa_setup_required?: boolean }): string {
  // ورود با رمز موقت ادمین ← اول تغییر رمز
  if (user.must_change_password) return "/app/change-password";
  // کارکنان پلتفرم در سرور اصلی ← اول راه‌اندازی ورود دومرحله‌ای
  if (user.mfa_setup_required) return "/app/mfa";
  const role = user.role as Role;
  if (PLATFORM_ROLES.includes(role)) return "/app/platform";
  if (role === "driver") return isApprovedDriver(user) ? "/app/driver" : "/app/onboarding";
  if (role === "warehouse_operator") return "/app/my-tasks";
  if (role === "fleet_manager") return "/app/map";
  return "/app";
}

export function isApprovedDriver(user: { driver_status?: string | null }): boolean {
  return (user.driver_status ?? "approved") === "approved";
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const hasToken = !!useSyncExternalStore(tokenStore.subscribe, tokenStore.get);
  const [bootstrapDone, setBootstrapDone] = useState(false);
  const shouldRestore = (pathname === "/app" || pathname.startsWith("/app/")) && !pathname.startsWith("/app/d/");
  const meQuery = useQuery({ ...meQueryOptions, enabled: hasToken, refetchOnWindowFocus: "always", refetchOnReconnect: "always" });

  useEffect(() => {
    if (!shouldRestore || bootstrapDone) return;
    let current = true;
    void restoreSession().finally(() => { if (current) setBootstrapDone(true); });
    return () => { current = false; };
  }, [shouldRestore, bootstrapDone]);

  useLayoutEffect(() => tokenStore.onBoundary(() => queryClient.clear()), [queryClient]);

  useEffect(() => {
    if (!shouldRestore) return;
    let active = true;
    const protect = () => {
      void Promise.all([protectLegacyDeliveries(), pickingOutbox.protectLegacy()]).catch(() => {
        if (active) toast.error("آماده‌سازی صف‌های قبلی کامل نشد. زبانه‌های قدیمی پسینه را ببندید و دوباره صفحه را باز کنید.");
      });
    };
    protect();
    window.addEventListener("online", protect);
    return () => { active = false; window.removeEventListener("online", protect); };
  }, [shouldRestore, toast]);

  useEffect(() => {
    const unsubscribe = watchBrowserSession(signingOut => setBootstrapDone(signingOut));
    const online = () => { void retryLogout(); };
    const hide = (event: PageTransitionEvent) => {
      if (event.persisted && tokenStore.get()) {
        document.documentElement.style.visibility = "hidden";
        tokenStore.clear();
      }
    };
    const show = (event: PageTransitionEvent) => {
      if (event.persisted && document.documentElement.style.visibility === "hidden") {
        setBootstrapDone(false);
        document.documentElement.style.removeProperty("visibility");
      }
    };
    window.addEventListener("online", online);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      unsubscribe();
      window.removeEventListener("online", online);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, []);

  const logout = useCallback(() => {
    void endSession();
    setBootstrapDone(true);
    navigate(meQuery.data?.is_demo ? "/" : "/app/login", { replace: true });
  }, [meQuery.data?.is_demo, navigate]);

  useEffect(() => setUnauthorizedHandler(() => {
    setBootstrapDone(true);
    tokenStore.clear();
    navigate(meQuery.data?.is_demo ? "/" : "/app/login", { replace: true });
  }), [meQuery.data?.is_demo, navigate]);

  const establishSession = useCallback((token: string) => {
    setBootstrapDone(true);
    acceptSession(token);
  }, []);

  const finishLogin = useCallback(async (send: () => Promise<Response>, attempt: number) => {
    await sessionRequest(async () => {
      if (attempt !== tokenStore.revision()) throw new ApiError("نشست مرورگر عوض شد. دوباره وارد شوید.");
      const response = await send();
      const body = await response.json().catch(() => ({}));
      if (response.headers.get("X-MFA-Required")) {
        throw new MfaRequiredError(errorMessage(body), response.status, response.headers.get("X-Passkey-Available") === "1");
      }
      if (!response.ok || typeof body.access_token !== "string") {
        throw new ApiError(errorMessage(body, "نام کاربری یا رمز عبور نامعتبر است."), response.status);
      }
      if (attempt !== tokenStore.revision()) throw new ApiError("نشست مرورگر عوض شد. دوباره وارد شوید.");
      establishSession(body.access_token);
    });
    return queryClient.fetchQuery(meQueryOptions);
  }, [establishSession, queryClient]);

  const login = useCallback((username: string, password: string, remember = false, otp?: string) =>
    finishLogin(() => fetch("/auth/token", {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password, remember: String(remember), ...(otp ? { otp } : {}) }),
    }), tokenStore.revision()), [finishLogin]);

  const loginWithPasskey = useCallback(async (username: string, password: string, remember = false) => {
    const attempt = tokenStore.revision();
    const verification = await preparePasskeyLogin(username, password);
    return finishLogin(() => verifyPasskeyLogin(verification, remember), attempt);
  }, [finishLogin]);

  const loading = (shouldRestore && !bootstrapDone) || (hasToken && meQuery.isPending);
  const value = useMemo<AuthState>(() => {
    const me = hasToken ? meQuery.data ?? null : null;
    return {
      me,
      loading,
      login,
      loginWithPasskey,
      establishSession,
      logout,
      isPlatform: !!me && PLATFORM_ROLES.includes(me.role),
    };
  }, [hasToken, meQuery.data, loading, login, loginWithPasskey, establishSession, logout]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}

/** کاربر جاری که حتماً وارد شده است (داخل صفحات محافظت‌شده). */
export function useMe(): Me {
  const { me } = useAuth();
  if (!me) throw new Error("useMe used outside a protected route");
  return me;
}

/** آیا کاربر جاری مجوز ریز key را دارد؟ (فقط برای نمایش؛ بررسی اصلی سمت سرور است) */
export function useCan(key: string): boolean {
  return useMe().permissions?.includes(key) ?? false;
}
