import type { ReactNode } from "react";
import { Pencil } from "lucide-react";
import { faNumber } from "@/lib/format";
import { Button } from "@/ui/primitives";

type ReviewField = { label: string; value: ReactNode };

export function OrderFormReview({ items, totals, fields, editItems, editDelivery }: {
  items: { name: string; quantity: number }[];
  totals: { count: number; weight: number; price: number };
  fields: ReviewField[];
  editItems: () => void;
  editDelivery: () => void;
}) {
  return (
    <div className="space-y-4" data-testid="order-review">
      <section className="rounded-2xl border border-border">
        <div className="flex items-center justify-between gap-2 px-4 py-2">
          <h3 className="font-semibold">اقلام سفارش</h3>
          <Button type="button" variant="ghost" className="min-h-11" icon={<Pencil aria-hidden className="size-4" />}
            onClick={editItems} data-testid="order-edit-items">ویرایش اقلام</Button>
        </div>
        <ul className="divide-y divide-border border-y border-border text-sm" role="list">
          {items.map((item, index) => (
            <li key={index} className="flex items-start justify-between gap-3 px-4 py-2.5">
              <span className="min-w-0 [overflow-wrap:anywhere]">{item.name}</span>
              <span className="shrink-0 font-semibold">{faNumber(item.quantity)} عدد</span>
            </li>
          ))}
        </ul>
        <dl className="grid gap-1 px-4 py-3 text-sm">
          <div className="flex justify-between gap-2"><dt className="text-muted">جمع تعداد</dt><dd>{faNumber(totals.count)} عدد</dd></div>
          <div className="flex justify-between gap-2"><dt className="text-muted">وزن کل</dt><dd>{faNumber(totals.weight)} کیلوگرم</dd></div>
          <div className="flex justify-between gap-2"><dt className="text-muted">برآورد مبلغ اقلام</dt><dd>{faNumber(totals.price)} ریال</dd></div>
        </dl>
      </section>
      <section className="rounded-2xl border border-border">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
          <h3 className="font-semibold">مقصد و ارسال</h3>
          <Button type="button" variant="ghost" className="min-h-11" icon={<Pencil aria-hidden className="size-4" />}
            onClick={editDelivery} data-testid="order-edit-delivery">ویرایش تحویل</Button>
        </div>
        <dl className="grid gap-3 border-t border-border px-4 py-3 text-sm min-[360px]:grid-cols-2">
          {fields.map(({ label, value }) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-muted">{label}</dt>
              <dd className="mt-1 [overflow-wrap:anywhere]">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}
