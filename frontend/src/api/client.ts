/**
 * کلاینت API تایپ‌شده — مسیرها و بدنه‌ها از schema.d.ts (تولیدشده از OpenAPI سرور) می‌آیند،
 * پس صدا زدن مسیر/فیلدی که در بک‌اند وجود ندارد، در زمان build خطا می‌دهد.
 * برای به‌روزرسانی بعد از تغییر بک‌اند:  npm run gen:api
 */
import createClient, { type Middleware } from "openapi-fetch";
import type { components, paths } from "./schema";
import { accessTokenForRequest, tokenStore } from "@/auth/session";

export type Schemas = components["schemas"];

/** وقتی سرور 401 داد (توکن منقضی و تمدید هم ممکن نبود)، کاربر به صفحه ورود برمی‌گردد. */
let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(handler: () => void) {
  onUnauthorized = handler;
}

export function handleUnauthorizedAuthorization(authorization: string | null) {
  const token = tokenStore.get();
  if (token && authorization === `Bearer ${token}`) onUnauthorized();
}

function privateSignal(caller?: AbortSignal | null) {
  const session = tokenStore.signal();
  if (!caller) return session;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([caller, session]);
  const merged = new AbortController();
  const abort = () => merged.abort();
  for (const signal of [session, caller]) {
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true, signal: merged.signal });
  }
  return merged.signal;
}

function assertRevision(expected: number) {
  if (expected !== tokenStore.revision()) throw new DOMException("Session changed", "AbortError");
}

const authMiddleware: Middleware = {
  async onRequest({ request }) {
    const revision = tokenStore.revision();
    if (!request.headers.has("Authorization")) {
      const token = await accessTokenForRequest();
      assertRevision(revision);
      if (token) request.headers.set("Authorization", `Bearer ${token}`);
    }
    if (!request.headers.has("Authorization")) return request;
    if (!tokenStore.active(revision)) throw new DOMException("Session changed", "AbortError");
    return new Request(request, { cache: "no-store", signal: privateSignal(request.signal) });
  },
  onResponse({ request, response }) {
    if (request.signal.aborted) throw new DOMException("Request canceled", "AbortError");
    if (response.status === 401) handleUnauthorizedAuthorization(request.headers.get("Authorization"));
    return response;
  },
};

export const api = createClient<paths>({ baseUrl: "" });
api.use(authMiddleware);

/** درخواست خام با توکن (برای فایل، FormData و endpointهایی که پاسخ تایپ‌شده ندارند). */
export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const revision = tokenStore.revision();
  const headers = new Headers(init.headers);
  if (!headers.has("Authorization")) {
    const token = await accessTokenForRequest();
    assertRevision(revision);
    if (token) headers.set("Authorization", `Bearer ${token}`);
  }
  const authenticated = headers.has("Authorization");
  if (authenticated && !tokenStore.active(revision)) throw new DOMException("Session changed", "AbortError");
  const response = await fetch(input, {
    ...init, headers,
    ...(authenticated && { cache: "no-store", signal: privateSignal(init.signal) }),
  });
  if (authenticated) assertRevision(revision);
  if (response.status === 401) handleUnauthorizedAuthorization(headers.get("Authorization"));
  return response;
}

/** خطای API با پیام قابل نمایش به کاربر. */
export class ApiError extends Error {
  constructor(message: string, public status?: number, public validationErrors: ValidationItem[] = []) {
    super(message);
  }
}

export type ValidationItem = { msg?: string; loc?: (string | number)[] };

export function errorMessage(error: unknown, fallback = "خطایی رخ داد؛ دوباره تلاش کنید."): string {
  if (error instanceof ApiError) return error.message;
  if (error && typeof error === "object" && "detail" in error) {
    const detail = (error as { detail: unknown }).detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      // سرور پیام هر خطا را فارسی و همراه نام فیلد می‌فرستد (app/core/validation_messages.py)؛ پیام تکراری یک بار می‌آید
      const lines = (detail as ValidationItem[]).map(d => (d.msg ?? "").replace(/^Value error, /, "")).filter(Boolean);
      return [...new Set(lines)].join(" | ") || fallback;
    }
  }
  if (error instanceof Error) return error.message;
  return fallback;
}

/**
 * نتیجه openapi-fetch را باز می‌کند: data را برمی‌گرداند یا ApiError با پیام فارسی سرور پرتاب می‌کند.
 * استفاده: const orders = await unwrap(api.GET("/orders/", {...}))
 */
export async function unwrap<T>(promise: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  let result: { data?: T; error?: unknown; response: Response };
  try {
    result = await promise;
  } catch {
    // قطع شبکه یا سرور در دسترس نیست (پاسخی نرسیده) — status خالی می‌ماند تا کلید یکتایی ثبت عوض نشود
    throw new ApiError(navigator.onLine === false ? "اتصال اینترنت قطع است؛ پس از وصل شدن دوباره تلاش کنید."
      : "سرور در دسترس نیست؛ چند لحظه بعد دوباره تلاش کنید.");
  }
  const { data, error, response } = result;
  if (error !== undefined || !response.ok) {
    let message = errorMessage(error, `خطای سرور (${response.status})`);
    // خطای پیش‌بینی‌نشده سرور: کد پیگیری برای پشتیبانی (اگر در خود پیام نیامده باشد)
    const requestId = (error as { request_id?: string } | undefined)?.request_id ?? response.headers.get("x-request-id");
    if (response.status >= 500 && requestId && !message.includes(requestId)) message += ` (کد پیگیری: ${requestId})`;
    const detail = (error as { detail?: unknown } | undefined)?.detail;
    throw new ApiError(message, response.status, response.status === 422 && Array.isArray(detail) ? detail as ValidationItem[] : []);
  }
  return data as T;
}

/**
 * کلید یکتایی درخواست (هدر Idempotency-Key): اگر ثبت یک سند یا سفارش به‌خاطر قطع شبکه دوباره فرستاده شود،
 * سرور همان نتیجه قبلی را برمی‌گرداند و سند دوم نمی‌سازد. برای هر «تلاش ثبت» یک کلید تازه بسازید و بعد از
 * پاسخ سرور (موفق یا خطا) عوضش کنید؛ فقط وقتی پاسخی نرسیده همان کلید را دوباره بفرستید.
 */
export function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** خطایی که از خود سرور آمده (نه قطع شبکه) — بعد از آن کلید یکتایی باید عوض شود. */
export const isServerError = (error: unknown) => error instanceof ApiError && error.status !== undefined;
