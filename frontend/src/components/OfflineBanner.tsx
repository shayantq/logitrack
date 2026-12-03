/**
 * وضعیت اتصال و تازه‌کردن داده‌ها هنگام اتصال مجدد.
 */
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Wifi, WifiOff } from "lucide-react";
import { cn } from "@/ui/primitives";

export function OfflineBanner({ driver = false, picking = false }: { driver?: boolean; picking?: boolean }) {
  const queryClient = useQueryClient();
  const [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine !== false);
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    let timer: number | undefined;
    const down = () => { window.clearTimeout(timer); setOnline(false); setRestored(false); };
    const up = () => {
      window.clearTimeout(timer);
      setOnline(true);
      setRestored(true);
      queryClient.invalidateQueries();
      timer = window.setTimeout(() => setRestored(false), 3000);
    };
    window.addEventListener("offline", down);
    window.addEventListener("online", up);
    return () => { window.clearTimeout(timer); window.removeEventListener("offline", down); window.removeEventListener("online", up); };
  }, [queryClient]);
  if (online && !restored) return null;
  return (
    <div role="status" data-testid="offline-banner" data-online={online}
      className={cn("sticky top-0 z-50 flex items-center justify-center gap-2 px-4 py-2 text-center text-xs font-medium text-white transition-colors",
        online ? "bg-success" : "bg-danger")}>
      {online ? <Wifi className="size-4" /> : <WifiOff className="size-4" />}
      {online ? "اتصال برقرار شد." : driver ? "اینترنت قطع است. نتیجهٔ تحویل و عکس پس از زدن «ثبت» در صف ارسال می‌مانند."
        : picking ? "اینترنت قطع است. اسکن‌های برداشت پس از ثبت در صف می‌مانند و با اتصال دوباره ارسال می‌شوند."
        : "اینترنت قطع است. پس از برقراری اتصال دوباره تلاش کنید."}
    </div>
  );
}
