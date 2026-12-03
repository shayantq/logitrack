/** خانه مدیر انبار: کار امروز انبار. هر کارت به صفحه همان کار می‌رود. */
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ClipboardCheck } from "lucide-react";
import { api, unwrap, type Schemas } from "@/api/client";
import { UpdatedAt } from "@/components/UpdatedAt";
import { faNumber } from "@/lib/format";
import { Badge, ErrorState, Skeleton } from "@/ui/primitives";

const MAIN_TASKS = new Set(["receipts", "picks", "shipments"]);

function WorkCard({ item }: { item: Schemas["WarehouseTodayItem"] }) {
  return (
    <Link to={item.link} data-testid={`wh-today-${item.key}`} className="card flex min-h-24 flex-col justify-between gap-2 p-4 transition hover:border-brand">
      <span className="text-sm font-medium">{item.label}</span>
      <span className="flex items-center justify-between">
        <Badge tone={item.count ? "warning" : "muted"} className="text-base"><span data-testid="wh-today-count">{faNumber(item.count)}</span></Badge>
        <ArrowLeft className="size-4 text-muted" aria-hidden />
      </span>
    </Link>
  );
}

export function WarehouseHome() {
  const q = useQuery({ queryKey: ["home-warehouse"], queryFn: () => unwrap(api.GET("/home/warehouse")), refetchInterval: 30_000 });
  if (q.error) return <ErrorState error={q.error} onRetry={q.refetch} />;
  if (!q.data) return <Skeleton className="mb-6 h-44 rounded-2xl" />;
  const mainTasks = q.data.items.filter(item => MAIN_TASKS.has(item.key));
  const otherTasks = q.data.items.filter(item => !MAIN_TASKS.has(item.key));
  return (
    <section className="mb-6" data-testid="warehouse-home" aria-label="کار امروز انبار">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base font-bold"><ClipboardCheck className="size-5 text-brand" />کار امروز انبار</h2>
        <UpdatedAt at={`${q.data.generated_at}Z`} />
      </div>
      <div className="grid gap-3 sm:grid-cols-3" data-testid="warehouse-primary-work">
        {mainTasks.map(item => <WorkCard key={item.key} item={item} />)}
      </div>
      {otherTasks.length > 0 && (
        <details className="mt-3">
          <summary className="tap-target cursor-pointer rounded-lg px-3 py-2 text-sm font-medium text-text-2 hover:bg-surface-2">کارهای دیگر انبار</summary>
          <div className="mt-2 grid grid-cols-2 gap-3 xl:grid-cols-4">
            {otherTasks.map(item => <WorkCard key={item.key} item={item} />)}
          </div>
        </details>
      )}
    </section>
  );
}
