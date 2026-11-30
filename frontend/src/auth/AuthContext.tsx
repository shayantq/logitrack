import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { api, ApiError, errorMessage, setUnauthorizedHandler, unwrap, type Schemas } from "@/api/client";
import { acceptSession, endSession, LOGOUT_PENDING_KEY, restoreSession, retryLogout, SESSION_CHANGED_KEY,
  sessionRequest, tokenStore } from "@/auth/session";
import { preparePasskeyLogin, verifyPasskeyLogin } from "@/auth/passkeys";
import { PLATFORM_ROLES, type Role } from "@/lib/labels";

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

const meQueryOptions = {
  queryKey: ["me"],
  queryFn: async () => (await unwrap(api.GET("/users/me"))) as Me,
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
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const hasToken = !!useSyncExternalStore(tokenStore.subscribe, tokenStore.get);
  const [bootstrapDone, setBootstrapDone] = useState(false);
  const shouldRestore = (pathname === "/app" || pathname.startsWith("/app/")) && !pathname.startsWith("/app/d/");
  const meQuery = useQuery({ ...meQueryOptions, enabled: hasToken });

  useEffect(() => {
    if (!shouldRestore || bootstrapDone) return;
    let current = true;
    void restoreSession().finally(() => { if (current) setBootstrapDone(true); });
    return () => { current = false; };
  }, [shouldRestore, bootstrapDone]);

  useEffect(() => {
    function storageChanged(event: StorageEvent) {
      const signingOut = event.key === LOGOUT_PENDING_KEY && event.newValue === "1";
      if (!signingOut && event.key !== SESSION_CHANGED_KEY) return;
      setBootstrapDone(signingOut);
      tokenStore.clear();
      queryClient.clear();
    }
    const online = () => { void retryLogout(); };
    window.addEventListener("storage", storageChanged);
    window.addEventListener("online", online);
    return () => {
      window.removeEventListener("storage", storageChanged);
      window.removeEventListener("online", online);
    };
  }, [queryClient]);

  const logout = useCallback(() => {
    void endSession();
    setBootstrapDone(true);
    queryClient.clear();
    navigate(meQuery.data?.is_demo ? "/" : "/app/login", { replace: true });
  }, [meQuery.data?.is_demo, navigate, queryClient]);

  useEffect(() => setUnauthorizedHandler(() => {
    setBootstrapDone(true);
    tokenStore.clear();
    queryClient.clear();
    navigate(meQuery.data?.is_demo ? "/" : "/app/login", { replace: true });
  }), [meQuery.data?.is_demo, navigate, queryClient]);

  const establishSession = useCallback((token: string) => {
    queryClient.clear();
    setBootstrapDone(true);
    acceptSession(token);
  }, [queryClient]);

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
