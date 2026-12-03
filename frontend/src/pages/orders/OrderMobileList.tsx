import { ArrowLeft } from "lucide-react";
import type { Schemas } from "@/api/client";
import { OrderStatusBadge } from "@/components/StatusBadges";
import { faShortDateTime } from "@/lib/format";
import { ACTIVE_ORDER_STATUSES, type OrderStatus } from "@/lib/labels";
import { Badge, Button, Skeleton, cn } from "@/ui/primitives";

type Order = Schemas["OrderResponse"];

const ORDER_ACTIONS: Partial<Record<OrderStatus, string>> = {
  pending: "بررسی تخصیص خودرو",
  assigned: "پیگیری بارگیری",
  picking_up: "پیگیری بارگیری",
  picked_up: "پیگیری ارسال",
  in_transit: "پیگیری تحویل",
  failed: "بررسی تحویل ناموفق",
};

function actionFor(order: Order) {
  const status = order.status as OrderStatus;
  if (order.stock_state === "held" && ACTIVE_ORDER_STATUSES.includes(status)) return "بررسی رزرو کالا";
  return ORDER_ACTIONS[status] ?? "مشاهده جزئیات";
}

export function OrderMobileList({ orders, selected, selectionReady, flash, onSelect, onOpen }: {
  orders: Order[];
  selected: ReadonlySet<number>;
  selectionReady: boolean;
  flash: number | null;
  onSelect: (id: number) => void;
  onOpen: (id: number) => void;
}) {
  return (
    <ul className="grid gap-3 px-3 py-3" aria-label="سفارش‌های این صفحه" data-testid="orders-mobile-list" role="list">
      {orders.map(order => {
        const checked = selected.has(order.id);
        const deadline = faShortDateTime(order.delivery_window_end);
        const action = actionFor(order);
        const destination = [order.destination_province === order.destination_city ? null : order.destination_province, order.destination_city]
          .filter(Boolean).join("، ");
        return (
          <li key={order.id} data-focus={`order-${order.id}`} data-testid="order-mobile-card"
            className={cn("min-w-0 rounded-2xl border border-border bg-surface px-3 pb-3", checked && "border-brand bg-brand-soft/25",
              flash === order.id && "focus-flash")}>
            <div className="flex min-h-12 items-center justify-between gap-2">
              <h2 className="min-w-0 font-mono text-sm font-bold text-text [overflow-wrap:anywhere]">
                <bdi dir="ltr" data-testid="order-card-code">{order.tracking_code}</bdi>
              </h2>
              <label className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-lg hover:bg-surface-2 has-disabled:cursor-default">
                <input type="checkbox" checked={checked} disabled={!selectionReady} onChange={() => onSelect(order.id)}
                  aria-label={`انتخاب ${order.tracking_code}`} data-testid="order-select" className="size-5 accent-[var(--brand)]" />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-2" data-testid="order-card-status">
              <OrderStatusBadge status={order.status} />
              {order.priority && <Badge tone="danger">فوری</Badge>}
            </div>
            <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-border pt-3">
              <div className="min-w-0">
                <dt className="text-xs text-muted">مشتری</dt>
                <dd className="mt-0.5 text-sm font-medium [overflow-wrap:anywhere]" data-testid="order-card-customer">{order.customer?.name || order.recipient_name || "—"}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-muted">مقصد</dt>
                <dd className="mt-0.5 text-sm font-medium [overflow-wrap:anywhere]">{destination || "—"}</dd>
              </div>
              <div className="col-span-2">
                <dt className="text-xs text-muted">موعد تحویل</dt>
                <dd className="mt-0.5 text-sm font-semibold tnum" data-testid="order-card-deadline">
                  {deadline === "—" ? deadline : <time dateTime={order.delivery_window_end}>تا {deadline}</time>}
                </dd>
              </div>
            </dl>
            <Button type="button" variant="secondary" className="mt-3 min-h-11 w-full"
              onClick={() => onOpen(order.id)} aria-label={`${action}، سفارش ${order.tracking_code}`} data-testid="order-card-action">
              {action}<ArrowLeft aria-hidden className="size-4" />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

export function OrderMobileSkeleton() {
  return (
    <div className="grid gap-3 p-3" role="status" aria-label="در حال دریافت سفارش‌ها" data-testid="loading">
      {[0, 1, 2].map((row) => (
        <div key={row} className="space-y-3 rounded-2xl border border-border p-3">
          <Skeleton className="h-5 w-28" />
          <Skeleton className="h-6 w-24" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      ))}
    </div>
  );
}
