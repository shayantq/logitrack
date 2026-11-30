/**
 * ورود به نسخه نمایشی خصوصی با لینک مخفی /app/d/<توکن> — بدون فرم ورود، مستقیم داشبورد ادمین سازمان فرضی.
 * توکن نادرست هیچ نشانه‌ای از وجود دمو نمی‌دهد و به صفحه اصلی می‌رود.
 */
import { useEffect, useRef } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useAuth } from "@/auth/AuthContext";
import { sessionRequest, tokenStore } from "@/auth/session";
import { Spinner } from "@/ui/primitives";

export default function DemoEntryPage() {
  const { token = "" } = useParams();
  const navigate = useNavigate();
  const { establishSession } = useAuth();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const attempt = tokenStore.revision();
    void sessionRequest(async () => {
      const response = await fetch("/demo/session", {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (!response.ok) throw new Error(String(response.status));
      const body = await response.json();
      if (typeof body.access_token !== "string" || attempt !== tokenStore.revision()) throw new Error("Session changed");
      try { localStorage.setItem("tours-off", "1"); } catch { /* پیام خوش‌آمد دمو جای راهنمای خودکار را می‌گیرد */ }
      establishSession(body.access_token);
      navigate("/app", { replace: true });
    }).catch(() => navigate("/", { replace: true }));
  }, [token, navigate, establishSession]);

  return <div className="grid min-h-dvh place-items-center bg-bg"><Spinner /></div>;
}
