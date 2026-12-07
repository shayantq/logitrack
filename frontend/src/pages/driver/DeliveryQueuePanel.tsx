import { CloudUpload } from "lucide-react";
import { faNumber } from "@/lib/format";
import { confirmDialog } from "@/ui/dialogs";
import { Badge, Button, Card } from "@/ui/primitives";
import { useDeliveryOutbox } from "./DeliveryOutboxProvider";

export function DeliveryQueuePanel() {
  const { entries, sendingId, storageError, retry, discard } = useDeliveryOutbox();
  if (!entries.length && !storageError) return null;
  return (
    <Card className="mb-6 space-y-3 p-4" data-testid="delivery-queue">
      <div className="flex flex-wrap items-center gap-2">
        <CloudUpload aria-hidden className="size-5 text-brand" />
        <h2 className="font-bold">صف ارسال تحویل</h2>
        <Badge><span role="status">{faNumber(entries.length)} مورد</span></Badge>
      </div>
      {storageError && <p role="alert" className="text-sm text-danger">صف در دسترس نیست. پس از اتصال، با همان حساب و سازمان دوباره تلاش کنید.</p>}
      <ul className="divide-y divide-border" role="list">
        {entries.map(entry => {
          const sending = sendingId === entry.id;
          const photo = entry.work.kind === "photo";
          return (
            <li key={entry.id} className="space-y-2 py-2.5 text-sm" data-testid="delivery-queue-item" data-phase={entry.work.kind}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <bdi className="font-mono font-semibold">{entry.trackingCode}</bdi>
                <span role="status">
                  {photo && "نتیجه ثبت شد. "}
                  {sending ? (photo ? "در حال ارسال عکس…" : "در حال ارسال نتیجه…")
                    : entry.error?.blocked ? (photo ? "عکس نیاز به بررسی دارد" : "نتیجه نیاز به بررسی دارد")
                    : photo ? "عکس در صف ارسال است" : "نتیجه در صف ارسال است"}
                </span>
              </div>
              {entry.error && <p className={entry.error.blocked ? "text-danger" : "text-text-2"}>{entry.error.message}</p>}
              {entry.error && !sending && (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" onClick={() => void retry(entry)} data-testid="delivery-queue-retry">تلاش دوباره</Button>
                  {entry.error.blocked && <Button size="sm" variant="ghost" onClick={() => {
                    void confirmDialog({ title: photo ? "عکس از صف حذف شود؟" : "نتیجه از صف حذف شود؟", confirmLabel: "حذف از صف", danger: true })
                      .then(confirmed => { if (confirmed) void discard(entry); });
                  }}>حذف از صف</Button>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
