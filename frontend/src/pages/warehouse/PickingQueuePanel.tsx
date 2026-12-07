import { CloudUpload } from "lucide-react";
import { faNumber } from "@/lib/format";
import { confirmDialog } from "@/ui/dialogs";
import { Badge, Button, Card } from "@/ui/primitives";
import { usePickingOutbox } from "./PickingOutboxProvider";

export function PickingQueuePanel({ listId }: { listId?: number }) {
  const queue = usePickingOutbox();
  const rows = listId === undefined ? queue.entries : queue.entries.filter(entry => entry.listId === listId);
  if (!rows.length && !queue.storageError) return null;
  const seen = new Set<number>();
  return <Card className="mb-4 space-y-3 p-4" data-testid="picking-queue">
    <div className="flex items-center gap-2"><CloudUpload aria-hidden className="size-5 text-brand" />
      <h2 className="font-bold">صف ارسال برداشت</h2><Badge><span role="status">{faNumber(rows.length)} اسکن</span></Badge></div>
    {queue.storageError && <p role="alert" className="text-sm text-danger">صف در دسترس نیست. پس از اتصال، با همان حساب و سازمان دوباره تلاش کنید.</p>}
    <ul className="divide-y divide-border">
      {rows.map(entry => {
        const waiting = seen.has(entry.lineId);
        seen.add(entry.lineId);
        const sending = queue.sendingId === entry.id;
        const status = sending ? "در حال ارسال…" : entry.error?.blocked ? "نیاز به بررسی"
          : waiting ? "در انتظار اسکن قبلی همین سطر" : "در انتظار ارسال";
        return <li key={entry.id} className="space-y-2 py-2 text-sm" data-testid="picking-queue-item">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <bdi className="font-mono">{entry.listCode}</bdi><bdi>{entry.productCode}</bdi>
            <strong>{faNumber(entry.body.quantity)} عدد</strong><span role="status">{status}</span>
          </div>
          {entry.error && <p className={entry.error.blocked ? "text-danger" : "text-text-2"}>{entry.error.message}</p>}
          {entry.error && !sending && <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={() => void queue.retry(entry)} data-testid="picking-queue-retry">تلاش دوباره</Button>
            {entry.error.blocked && <Button size="sm" variant="ghost" data-testid="picking-queue-discard" onClick={() => {
              void confirmDialog({ title: "اسکن ردشده از صف حذف شود؟", text: "بعد از حذف می‌توانید این سطر را دوباره اسکن کنید.", confirmLabel: "حذف از صف", danger: true })
                .then(confirmed => { if (confirmed) void queue.discard(entry); });
            }}>حذف از صف</Button>}
          </div>}
        </li>;
      })}
    </ul>
  </Card>;
}
