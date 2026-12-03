import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, ApiError, authFetch, errorMessage, newIdempotencyKey, unwrap } from "@/api/client";
import { accessTokenForRequest, tokenStore } from "@/auth/session";
import { useToast } from "@/components/Toast";
import { registerOfflinePage } from "@/lib/offlinePage";
import { addDelivery, listDeliveries, OFFLINE_SUMMARY_KEY, updateDelivery, type DeliveryEntry, type DeliverySubmission } from "./deliveryOutbox";

const STORAGE_ERROR = "ذخیرهٔ صف در مرورگر در دسترس نیست. فضای ذخیره‌سازی و تنظیمات مرورگر را بررسی کنید.";
const online = () => navigator.onLine !== false;
const timeout = (ms: number) => typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined;

async function sendPhoto(entry: DeliveryEntry, authorization: string) {
  if (entry.work.kind !== "photo") return;
  const { attemptNo, photo } = entry.work;
  const form = new FormData();
  form.append("file", photo.file, "delivery-photo");
  form.append("delivery_method", photo.method);
  if (photo.note) form.append("method_note", photo.note);
  const response = await authFetch(`/orders/${entry.orderId}/attempts/${attemptNo}/photo?photo_type=${photo.type}`, {
    method: "POST", body: form, signal: timeout(45_000), headers: { Authorization: authorization, "Idempotency-Key": entry.id },
  }).catch(() => { throw new ApiError("ارتباط هنگام ارسال عکس قطع شد. ارسال دوباره خودکار انجام می‌شود."); });
  if (!response.ok) throw new ApiError(errorMessage(await response.json().catch(() => undefined), "ارسال عکس انجام نشد."), response.status);
}

type Outbox = {
  entries: DeliveryEntry[];
  sendingId: string | null;
  storageError: boolean;
  enqueue: (data: DeliverySubmission) => Promise<void>;
  retry: (entry: DeliveryEntry) => Promise<void>;
  discard: (entry: DeliveryEntry) => Promise<void>;
};

const DeliveryOutboxContext = createContext<Outbox | null>(null);

export function DeliveryOutboxProvider({ owner, children }: { owner: string; children: ReactNode }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const sessionRevision = useRef(tokenStore.revision()).current;
  const [entries, setEntries] = useState<DeliveryEntry[]>([]);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [storageError, setStorageError] = useState(false);
  const notify = useRef(() => {});

  useEffect(() => { registerOfflinePage("/app/driver"); }, []);

  useEffect(() => {
    let active = true;
    let running = false;
    let pendingWake = false;
    let resume = true;
    let timer: number | undefined;
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("pasineh-delivery-outbox") : null;
    const currentSession = () => active && tokenStore.revision() === sessionRevision;
    const markChange = () => { if (active) channel?.postMessage("changed"); };
    async function readEntries() {
      const saved = await listDeliveries(owner);
      if (currentSession()) {
        setEntries(saved);
        setStorageError(false);
        try { sessionStorage.setItem(OFFLINE_SUMMARY_KEY, String(saved.length)); } catch { /* private browsing */ }
      }
      return saved;
    }

    async function authorization() {
      if (!currentSession() || !online()) return null;
      const token = await accessTokenForRequest();
      return token && currentSession() && online() ? `Bearer ${token}` : null;
    }

    async function process(entry: DeliveryEntry) {
      let job = entry;
      let afterStatus = job.work.kind === "photo";
      const outcome = job.work.kind === "outcome" ? job.work.body.order_status : "delivered";
      try {
        const auth = await authorization();
        if (!auth) return;
        setSendingId(job.id);
        if (job.work.kind === "outcome") {
          const { body, photo } = job.work;
          const saved = await unwrap(api.POST("/orders/{order_id}/delivery-outcome", {
            params: { path: { order_id: job.orderId }, header: { "Idempotency-Key": job.id } },
            headers: { Authorization: auth }, signal: timeout(15_000), body,
          }));
          if (saved.attempt_no !== body.expected_attempt_no) throw new ApiError("سرور شمارهٔ تلاش را تأیید نکرد. ارسال دوباره خودکار انجام می‌شود.", 502);
          void queryClient.invalidateQueries({ queryKey: ["orders"] });
          void queryClient.invalidateQueries({ queryKey: ["vehicles"] });
          void queryClient.invalidateQueries({ queryKey: ["action-center"] });
          if (photo) {
            const checkpoint = await updateDelivery(job, { work: { kind: "photo", attemptNo: saved.attempt_no, photo }, attempts: 0, retryAt: 0, error: undefined });
            if (!checkpoint.updated || !checkpoint.next) return;
            job = checkpoint.next;
            afterStatus = true;
            markChange();
            await readEntries();
          }
        }
        if (job.work.kind === "photo") {
          const photoAuth = await authorization();
          if (!photoAuth) return;
          await sendPhoto(job, photoAuth);
        }
        const completed = await updateDelivery(job, null);
        if (completed.updated) {
          markChange();
          if (currentSession()) toast.success(outcome === "failed" ? "تحویل ناموفق ثبت شد. سازمان دربارهٔ ادامهٔ کار تصمیم می‌گیرد."
            : afterStatus ? "تحویل و عکس ثبت شدند." : "تحویل ثبت شد.");
        }
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const status = error.status;
        const blocked = !!status && status < 500 && ![401, 408, 425, 429].includes(status);
        const updated = await updateDelivery(job, {
          attempts: job.attempts + 1, retryAt: Date.now() + Math.min(60_000, 1500 * 2 ** Math.min(job.attempts, 6)),
          error: { message: errorMessage(error), blocked },
        });
        if (updated.updated) markChange();
      } finally {
        if (currentSession()) setSendingId(null);
      }
    }

    async function run() {
      if (!currentSession()) return;
      if (running) { pendingWake = true; return; }
      running = true;
      window.clearTimeout(timer);
      let nextDelay: number | undefined;
      try {
        const force = resume;
        resume = false;
        const flush = async () => {
          const saved = await readEntries();
          const due = saved.filter(entry => !entry.error?.blocked && (force || entry.retryAt <= Date.now()));
          for (const entry of due) {
            if (!currentSession() || !online()) break;
            await process(entry);
          }
        };
        if (online() && navigator.locks) {
          await navigator.locks.request(`pasineh-delivery:${owner}`, { ifAvailable: true }, lock => lock ? flush() : undefined);
        } else if (online()) {
          await flush();
        }
        const saved = await readEntries();
        const nextRetry = Math.min(...saved.filter(entry => !entry.error?.blocked).map(entry => entry.retryAt));
        if (Number.isFinite(nextRetry)) nextDelay = Math.max(1000, nextRetry - Date.now());
      } catch {
        if (currentSession()) setStorageError(true);
        nextDelay = 5000;
      } finally {
        running = false;
        if (currentSession()) {
          if (pendingWake) { pendingWake = false; void run(); }
          else if (online() && nextDelay !== undefined) timer = window.setTimeout(run, nextDelay);
        }
      }
    }

    const wake = () => { void run(); };
    const reconnect = () => { resume = true; wake(); };
    notify.current = () => { markChange(); wake(); };
    if (channel) channel.onmessage = wake;
    window.addEventListener("online", reconnect);
    window.addEventListener("offline", wake);
    window.addEventListener("focus", wake);
    wake();
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", wake);
      window.removeEventListener("focus", wake);
      channel?.close();
      try { sessionStorage.removeItem(OFFLINE_SUMMARY_KEY); } catch { /* private browsing */ }
    };
  }, [owner, queryClient, sessionRevision, toast]);

  const enqueue = async ({ orderId, trackingCode, body, photo }: DeliverySubmission) => {
    if (!tokenStore.get() || tokenStore.revision() !== sessionRevision) throw new ApiError("برای ادامه دوباره وارد شوید.", 401);
    const entry: DeliveryEntry = {
      owner, id: newIdempotencyKey(), orderId, trackingCode, createdAt: Date.now(), revision: 0, attempts: 0, retryAt: 0,
      work: { kind: "outcome", body, photo },
    };
    try { await addDelivery(entry); }
    catch (error) {
      if (error instanceof DOMException && error.name === "ConstraintError") throw new ApiError("نتیجهٔ این سفارش در صف ارسال است.");
      throw new ApiError(STORAGE_ERROR);
    }
    if (tokenStore.revision() !== sessionRevision) return;
    setEntries(saved => [...saved.filter(row => row.orderId !== orderId), entry]);
    try { sessionStorage.setItem(OFFLINE_SUMMARY_KEY, String(new Set([...entries.map(row => row.orderId), orderId]).size)); } catch { /* private browsing */ }
    notify.current();
  };

  const changeEntry = async (entry: DeliveryEntry, discard: boolean) => {
    try {
      if (entry.owner !== owner || tokenStore.revision() !== sessionRevision) return;
      await updateDelivery(entry, discard ? null : { error: undefined, attempts: 0, retryAt: 0 });
      notify.current();
    } catch { toast.error(STORAGE_ERROR); }
  };

  return (
    <DeliveryOutboxContext.Provider value={{ entries, sendingId, storageError, enqueue,
      retry: entry => changeEntry(entry, false), discard: entry => changeEntry(entry, true) }}>
      {children}
    </DeliveryOutboxContext.Provider>
  );
}

export function useDeliveryOutbox() {
  const outbox = useContext(DeliveryOutboxContext);
  if (!outbox) throw new Error("Delivery-outbox provider required");
  return outbox;
}
