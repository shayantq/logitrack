import { createContext, useContext, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { CheckCircle2, XCircle } from "lucide-react";
import { tokenStore } from "@/auth/session";

type Toast = { id: number; message: string; error: boolean };
type ToastApi = { success: (message: string) => void; error: (message: string) => void };

const ToastContext = createContext<ToastApi | null>(null);
let nextId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const revision = useSyncExternalStore(tokenStore.subscribe, tokenStore.revision);
  useLayoutEffect(() => tokenStore.onBoundary(() => setToasts([])), []);

  const api = useMemo<ToastApi>(() => {
    const push = (message: string, error: boolean) => {
      if (tokenStore.revision() !== revision) return;
      const id = nextId++;
      setToasts(list => [...list, { id, message, error }]);
      setTimeout(() => setToasts(list => list.filter(t => t.id !== id)), error ? 6000 : 3500);
    };
    return { success: m => push(m, false), error: m => push(m, true) };
  }, [revision]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed bottom-[max(1.25rem,env(safe-area-inset-bottom))] left-5 z-[60] flex max-w-[calc(100vw-2.5rem)] flex-col gap-2" role="status" aria-live="polite">
        {toasts.map(t => (
          <div key={t.id} data-testid="toast"
            className={`lt-toast pointer-events-auto flex items-center gap-2.5 rounded-xl border px-4 py-3 text-sm font-medium shadow-float animate-rise ${
              t.error ? "border-danger/30 bg-danger-soft text-danger" : "border-success/30 bg-success-soft text-success"}`}>
            {t.error ? <XCircle className="size-4 shrink-0" /> : <CheckCircle2 className="size-4 shrink-0" />}
            {t.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used inside ToastProvider");
  return ctx;
}
