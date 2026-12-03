import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, ApiError, errorMessage, newIdempotencyKey, unwrap, type Schemas } from "@/api/client";
import { accessTokenForRequest, tokenStore } from "@/auth/session";
import { useToast } from "@/components/Toast";
import { registerOfflinePage } from "@/lib/offlinePage";
import { createOutboxStore, type OutboxEntry } from "@/lib/outbox";
import { useInvalidateOperations } from "@/hooks/useInvalidateOperations";

type Submission = {
  lineId: number;
  listId: number;
  listCode: string;
  productCode: string;
  body: Schemas["PickIn"];
};
type Entry = OutboxEntry & Submission;
type PickList = Schemas["PickListOut"];
const store = createOutboxStore<Entry>("pasineh-picking-outbox", "id");
const summaryKey = "pasineh-picking-pending-count";
const storageErrorText = "ذخیرهٔ اسکن در مرورگر ممکن نشد. فضای ذخیره‌سازی و تنظیمات مرورگر را بررسی کنید.";
const totalForLine = (entries: Entry[], lineId: number) =>
  entries.reduce((sum, entry) => sum + (entry.lineId === lineId ? entry.body.quantity : 0), 0);

function lineHeads(entries: Entry[]) {
  const first = new Map<number, Entry>();
  for (const entry of entries) if (!first.has(entry.lineId)) first.set(entry.lineId, entry);
  return first.values();
}

type PickingOutbox = {
  entries: Entry[];
  sendingId: string | null;
  storageError: boolean;
  queuedQuantity: (lineId: number) => number;
  enqueue: (scan: Submission, remaining: number) => Promise<void>;
  retry: (entry: Entry) => Promise<void>;
  discard: (entry: Entry) => Promise<void>;
};
const Context = createContext<PickingOutbox | null>(null);

export function PickingOutboxProvider({ owner, children }: { owner: string; children: ReactNode }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const invalidate = useInvalidateOperations();
  const revision = useRef(tokenStore.revision()).current;
  const [entries, setEntries] = useState<Entry[]>([]);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [storageError, setStorageError] = useState(false);
  const notify = useRef(() => {});

  useEffect(() => {
    registerOfflinePage("/app/picking");
    registerOfflinePage("/app/my-tasks");
  }, []);

  useEffect(() => {
    let active = true;
    let running = false;
    let wakeAgain = false;
    let resume = true;
    let timer: number | undefined;
    const current = () => active && tokenStore.revision() === revision;
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(`pasineh-picking:${owner}`) : null;
    const broadcast = (kind: "changed" | "confirmed") => { if (current()) channel?.postMessage(kind); };

    async function read() {
      const saved = await store.list(owner);
      if (current()) {
        setEntries(saved);
        setStorageError(false);
        try { sessionStorage.setItem(summaryKey, String(saved.length)); } catch { /* private browsing */ }
      }
      return saved;
    }

    async function send(entry: Entry) {
      const token = await accessTokenForRequest();
      if (!current() || !token || !navigator.onLine) return false;
      setSendingId(entry.id);
      let result: PickList;
      try {
        result = await unwrap(api.POST("/picking/lines/{line_id}/pick", {
          params: { path: { line_id: entry.lineId }, header: { "Idempotency-Key": entry.id } },
          body: entry.body, headers: { Authorization: `Bearer ${token}` },
          signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(15_000) : undefined,
        }));
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const status = error.status;
        const blocked = !!status && status < 500 && ![401, 408, 425, 429].includes(status);
        const saved = await store.update(entry, { attempts: entry.attempts + 1,
          retryAt: Date.now() + Math.min(60_000, 1500 * 2 ** Math.min(entry.attempts, 6)),
          error: { message: errorMessage(error), blocked } });
        if (saved.updated) broadcast("changed");
        return false;
      }
      if (current()) {
        queryClient.setQueryData(["pick-list", entry.listId], result);
        queryClient.setQueriesData<PickList[]>({ queryKey: ["pick-lists"] }, lists =>
          lists?.map(list => list.id === result.id ? result : list));
      }
      const completed = await store.update(entry, null);
      if (completed.updated) broadcast("changed");
      return true;
    }

    async function run() {
      if (!current()) return;
      if (running) { wakeAgain = true; return; }
      running = true;
      window.clearTimeout(timer);
      let delay: number | undefined;
      try {
        const force = resume;
        resume = false;
        const saved = await read();
        const flush = async () => {
          const held = new Set<number>();
          let confirmed = false;
          for (const entry of await store.list(owner)) {
            if (!current() || !navigator.onLine) break;
            if (held.has(entry.lineId)) continue;
            if (entry.error?.blocked || (!force && entry.retryAt > Date.now()) || !(await send(entry))) held.add(entry.lineId);
            else confirmed = true;
          }
          if (confirmed && current()) {
            toast.success("برداشت در انبار ثبت شد.");
            invalidate();
            broadcast("confirmed");
          }
        };
        if (saved.length && current() && navigator.onLine) {
          if (navigator.locks) await navigator.locks.request(`pasineh-picking:${owner}`, { ifAvailable: true }, lock => lock ? flush() : undefined);
          else await flush();
          const next = await read();
          for (const head of lineHeads(next)) {
            if (!head.error?.blocked) delay = Math.min(delay ?? Infinity, Math.max(1000, head.retryAt - Date.now()));
          }
        }
      } catch {
        if (current()) setStorageError(true);
        delay = 5000;
      } finally {
        running = false;
        if (current()) {
          setSendingId(null);
          if (wakeAgain) { wakeAgain = false; void run(); }
          else if (navigator.onLine && delay !== undefined) timer = window.setTimeout(run, delay);
        }
      }
    }

    const wake = () => { void run(); };
    const reconnect = () => { resume = true; wake(); };
    notify.current = () => { broadcast("changed"); wake(); };
    if (channel) channel.onmessage = event => {
      if (event.data === "confirmed" && current()) invalidate();
      wake();
    };
    window.addEventListener("online", reconnect);
    window.addEventListener("offline", wake);
    window.addEventListener("focus", wake);
    wake();
    return () => {
      active = false;
      window.clearTimeout(timer);
      channel?.close();
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", wake);
      window.removeEventListener("focus", wake);
      try { sessionStorage.removeItem(summaryKey); } catch { /* private browsing */ }
    };
  }, [owner, queryClient, revision, toast, invalidate]);

  const enqueue = async (scan: Submission, remaining: number) => {
    if (!tokenStore.get() || tokenStore.revision() !== revision) throw new ApiError("برای ادامه دوباره وارد شوید.", 401);
    const entry: Entry = { ...scan, owner, id: newIdempotencyKey(), createdAt: Date.now(), attempts: 0, retryAt: 0, revision: 0 };
    try {
      let count = 0;
      const saved = await store.add(entry, pending => {
        count = pending.length + 1;
        const available = remaining - totalForLine(pending, scan.lineId);
        if (!Number.isSafeInteger(scan.body.quantity) || scan.body.quantity < 1 || scan.body.quantity > Math.min(available, 10_000_000))
          throw new ApiError("تعداد برداشت از ماندهٔ قابل اسکن بیشتر است یا معتبر نیست.");
        // Concurrent tabs append in transaction order, including scans in the same millisecond.
        return { ...entry, createdAt: pending.reduce((time, row) => Math.max(time, row.createdAt + 1), entry.createdAt) };
      });
      if (tokenStore.revision() === revision) {
        setEntries(previous => previous.some(row => row.id === saved.id) ? previous : [...previous, saved]);
        try { sessionStorage.setItem(summaryKey, String(count)); } catch { /* private browsing */ }
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(storageErrorText);
    }
    if (tokenStore.revision() === revision) notify.current();
  };

  const change = async (entry: Entry, remove: boolean) => {
    if (entry.owner !== owner || tokenStore.revision() !== revision || !entry.error || (remove && !entry.error.blocked)) return;
    try {
      await store.update(entry, remove ? null : { error: undefined, attempts: 0, retryAt: 0 });
      notify.current();
    } catch { toast.error(storageErrorText); }
  };

  return <Context.Provider value={{ entries, sendingId, storageError, queuedQuantity: id => totalForLine(entries, id),
    enqueue, retry: entry => change(entry, false), discard: entry => change(entry, true) }}>{children}</Context.Provider>;
}

export function usePickingOutbox() {
  const queue = useContext(Context);
  if (!queue) throw new Error("Picking outbox provider required");
  return queue;
}
