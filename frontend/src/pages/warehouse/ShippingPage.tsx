/**
 * بسته‌بندی و ارسال (فصل ۱۴): سفارش‌های برداشت‌شده در بسته‌هایی با ابعاد و وزن واقعی بسته‌بندی و برگه بسته‌بندی چاپ
 * می‌شود؛ محموله‌ها روی خودرو با کنترل ظرفیت وزنی و حجمی بسته و با «تحویل به راننده» از انبار خارج می‌شوند.
 */
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { Network, Package as PackageIcon, Plus, Printer, Tags, Trash2, Truck } from "lucide-react";
import { api, errorMessage, unwrap, type Schemas } from "@/api/client";
import { useCan } from "@/auth/AuthContext";
import { useToast } from "@/components/Toast";
import { useVehicles } from "@/hooks/data";
import { FULFILLMENT, SHIPMENT_STATUS } from "@/lib/labels";
import { faDateTime, faNumber } from "@/lib/format";
import { confirmDialog } from "@/ui/dialogs";
import { Modal } from "@/ui/overlays";
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Field, Input, PageHeader, Select, Table, TableSkeleton, TruncationNotice, buttonClass } from "@/ui/primitives";
import { WarehousePicker, useInvalidateOperations, useWarehouseChoice } from "./shared";

type QueueOrder = Schemas["PackingQueueOut"];
type Slip = Schemas["PackingSlipOut"];

function UsageBar({ label, pct, value, limit, unit }: { label: string; pct: number | null | undefined; value: number; limit: number | null | undefined; unit: string }) {
  const over = (pct ?? 0) > 100;
  return (
    <div className="min-w-48 flex-1">
      <div className="mb-1 flex justify-between gap-2 text-xs">
        <span className="text-muted">{label}</span>
        <span className={over ? "font-semibold text-danger" : ""}>{faNumber(value)}{limit ? ` از ${faNumber(limit)}` : ""} {unit}{pct != null && ` (٪${faNumber(pct)})`}</span>
      </div>
      <div className="h-1.5 rounded-full bg-surface-2"><div className={`h-full rounded-full ${over ? "bg-danger" : "bg-brand"}`} style={{ width: `${Math.min(pct ?? 0, 100)}%` }} /></div>
    </div>
  );
}

/** خلاصه ظرفیت پیش از ساخت محموله: همان سنجشی که هنگام ساخت و تحویل به راننده اجرا می‌شود */
function CapacitySummary({ data }: { data: Schemas["ShipmentPreviewOut"] }) {
  return (
    <div className="basis-full space-y-2 rounded-xl border border-border bg-surface-2 p-3" data-testid="shipment-preview" data-ok={data.ok}>
      <div className="flex flex-wrap gap-4">
        <UsageBar label="وزن" pct={data.weight_pct} value={data.weight_kg + data.other_weight_kg} limit={data.max_weight_kg} unit="کیلوگرم" />
        <UsageBar label="حجم" pct={data.volume_pct} value={data.volume_m3 + data.other_volume_m3} limit={data.max_volume_m3} unit="مترمکعب" />
      </div>
      {(data.other_weight_kg > 0 || data.other_volume_m3 > 0) && <p className="text-xs text-muted">شامل بار محموله‌های باز دیگر همین خودرو</p>}
      {data.message && <p className="text-sm font-medium text-danger">{data.message}</p>}
      {data.over_orders.length > 0 && <p className="text-xs text-danger" data-testid="shipment-over">سبب اضافه‌بار: {data.over_orders.map(o => o.tracking_code).join("، ")}</p>}
    </div>
  );
}

export default function ShippingPage() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const invalidate = useInvalidateOperations();
  const choice = useWarehouseChoice();
  const warehouseId = choice.value ? Number(choice.value) : null;
  const [params, setParams] = useSearchParams();
  const scannedOrderId = Number(params.get("order"));
  const scannedPackageId = Number(params.get("package"));
  const hasScannedPackage = Number.isSafeInteger(scannedOrderId) && scannedOrderId > 0
    && Number.isSafeInteger(scannedPackageId) && scannedPackageId > 0;
  const [packing, setPacking] = useState<QueueOrder | null>(null);
  const [slipFor, setSlipFor] = useState<number | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [vehicle, setVehicle] = useState("");
  const { data: vehicles = [] } = useVehicles();
  const queue = useQuery({
    queryKey: ["packing-queue", warehouseId],
    queryFn: () => unwrap(api.GET("/shipping/queue", { params: { query: { warehouse_id: warehouseId } } })),
    enabled: !!warehouseId,
  });
  const shipments = useQuery({
    queryKey: ["shipments", warehouseId],
    queryFn: () => unwrap(api.GET("/shipping/shipments", { params: { query: { warehouse_id: warehouseId } } })),
    enabled: !!warehouseId,
  });
  const refresh = () => { invalidate(); queue.refetch(); shipments.refetch(); };
  const create = useMutation({
    mutationFn: () => unwrap(api.POST("/shipping/shipments", { body: { warehouse_id: warehouseId, vehicle_id: Number(vehicle), order_ids: selected } })),
    onSuccess: s => { toast.success(`محموله ${s.code} ساخته شد (${faNumber(s.weight_kg)} کیلوگرم).`); setSelected([]); refresh(); },
    onError: e => toast.error(errorMessage(e)),
  });
  const dispatch = useMutation({
    mutationFn: (id: number) => unwrap(api.POST("/shipping/shipments/{shipment_id}/dispatch", { params: { path: { shipment_id: id } }, body: {} })),
    onSuccess: s => { toast.success(`محموله ${s.code} به راننده تحویل شد.`); refresh(); },
    onError: e => toast.error(errorMessage(e)),
  });
  const cancel = useMutation({
    mutationFn: (id: number) => unwrap(api.POST("/shipping/shipments/{shipment_id}/cancel", { params: { path: { shipment_id: id } } })),
    onSuccess: () => { toast.success("محموله لغو شد."); refresh(); },
    onError: e => toast.error(errorMessage(e)),
  });
  const closeTrip = useMutation({
    mutationFn: (id: number) => unwrap(api.POST("/shipping/shipments/{shipment_id}/close", { params: { path: { shipment_id: id } } })),
    onSuccess: s => { toast.success(`سفر ${s.code} بسته شد.`); refresh(); },
    onError: e => toast.error(errorMessage(e)),
  });
  const packed = (queue.data ?? []).filter(o => o.fulfillment_state === "packed" && !o.shipment_id);
  const preview = useQuery({
    queryKey: ["shipment-preview", warehouseId, vehicle, selected],
    queryFn: () => unwrap(api.POST("/shipping/shipments/preview", { body: { warehouse_id: warehouseId, vehicle_id: Number(vehicle), order_ids: selected } })),
    enabled: !!vehicle && selected.length > 0,
  });

  function closeSlip() {
    setSlipFor(null);
    if (hasScannedPackage) {
      const next = new URLSearchParams(params);
      next.delete("order");
      next.delete("package");
      setParams(next, { replace: true });
    }
  }

  return (
    <>
      <PageHeader eyebrow="انبار" title="بسته‌بندی و ارسال"
        actions={<Link className={buttonClass("secondary")} to="/app/shipping/epcis" data-testid="shipping-epcis">
          <Network className="size-4" /> رویدادهای EPCIS
        </Link>}
        subtitle="بسته‌بندی با ابعاد و وزن، برگه بسته‌بندی، و محموله با کنترل ظرفیت خودرو تا تحویل به راننده." />
      <div className="mb-4 w-64"><WarehousePicker choice={choice} /></div>
      <Card className="mb-5">
        <CardHeader title="سفارش‌های آماده بسته‌بندی و ارسال" icon={<PackageIcon className="size-4" />}
          subtitle="سفارش برداشت‌شده (یا بدون پیکینگ) را بسته‌بندی کنید؛ سفارش بسته‌بندی‌شده را برای محموله انتخاب کنید." />
        {queue.isLoading ? <TableSkeleton /> : queue.error ? <ErrorState error={queue.error} onRetry={queue.refetch} /> : !queue.data?.length ? (
          <EmptyState title="سفارش آماده‌ای نیست" />
        ) : (
          <Table testId="packing-queue">
            <thead><tr><th className="w-1" /><th>سفارش</th><th>آماده‌سازی</th><th>گیرنده</th><th>اقلام</th><th>بار بسته‌ها</th><th className="w-1" /></tr></thead>
            <tbody>
              {queue.data.map(o => (
                <tr key={o.id} data-testid="queue-row" data-code={o.tracking_code} data-state={o.fulfillment_state}>
                  <td>{o.fulfillment_state === "packed" && !o.shipment_id &&
                    <input type="checkbox" className="size-4 accent-[var(--brand)]" checked={selected.includes(o.id)} aria-label="انتخاب برای محموله"
                      onChange={() => setSelected(s => s.includes(o.id) ? s.filter(x => x !== o.id) : [...s, o.id])} data-testid="queue-select" />}</td>
                  <td className="whitespace-nowrap font-mono text-xs font-semibold ltr text-start">{o.tracking_code}</td>
                  <td><Badge tone={FULFILLMENT[o.fulfillment_state]?.tone ?? "muted"}>{o.fulfillment_label}</Badge>{o.shipment_id && <Badge className="ms-1">در محموله</Badge>}</td>
                  <td className="text-xs text-text-2">{o.recipient_name} · {o.destination_city}</td>
                  <td className="text-xs">{o.items.map(i => `${i.product_name} × ${faNumber(i.quantity)}`).join("، ")}</td>
                  <td className="whitespace-nowrap tnum text-xs">{o.packed_weight_kg ? `${faNumber(o.packed_weight_kg)} کیلو · ${faNumber(o.packed_volume_m3)} م³` : "—"}</td>
                  <td>
                    <div className="flex gap-1">
                      {!o.shipment_id && <Button size="sm" variant="soft" onClick={() => setPacking(o)} data-testid="queue-pack">{o.fulfillment_state === "packed" ? "بسته‌بندی دوباره" : "بسته‌بندی"}</Button>}
                      {o.fulfillment_state === "packed" && <Button size="icon" variant="ghost" aria-label="برگه بسته‌بندی" onClick={() => setSlipFor(o.id)} data-testid="queue-slip"><Printer className="size-4" /></Button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {packed.length > 0 && (
          <div className="flex flex-wrap items-end gap-3 border-t border-border p-4">
            <Field label="خودرو" className="w-72">
              <Select value={vehicle} onChange={e => setVehicle(e.target.value)} data-testid="shipment-vehicle">
                <option value="">انتخاب خودرو...</option>
                {vehicles.filter(v => v.status !== "inactive" && v.status !== "maintenance").map(v => (
                  <option key={v.id} value={v.id}>{v.license_plate} — {faNumber(v.capacity_kg ?? 0)} کیلو</option>
                ))}
              </Select>
            </Field>
            <Button icon={<Truck className="size-4" />} disabled={!vehicle || !selected.length} loading={create.isPending} onClick={() => create.mutate()} data-testid="shipment-create">
              محموله با {faNumber(selected.length)} سفارش
            </Button>
            {preview.data && <CapacitySummary data={preview.data} />}
          </div>
        )}
      </Card>
      <Card>
        <CardHeader title="محموله‌ها" icon={<Truck className="size-4" />} subtitle="ظرفیت وزنی و حجمی خودرو هنگام ساخت و تحویل دوباره کنترل می‌شود." />
        {!shipments.data?.length ? <EmptyState title="هنوز محموله‌ای نیست" /> : (
          <>
          <Table testId="shipments-table">
            <thead><tr><th>کد</th><th>وضعیت</th><th>خودرو / راننده</th><th>سفارش‌ها</th><th>بار</th><th>زمان</th><th className="w-1" /></tr></thead>
            <tbody>
              {shipments.data.map(s => (
                <tr key={s.id} data-testid="shipment-row" data-code={s.code} data-status={s.status}>
                  <td className="whitespace-nowrap font-mono text-xs font-semibold ltr text-start">{s.code}</td>
                  <td><Badge tone={SHIPMENT_STATUS[s.status]?.tone ?? "muted"} dot>{s.status_label}</Badge></td>
                  <td className="text-xs">{s.vehicle_plate ?? "—"}{s.driver_name ? ` · ${s.driver_name}` : ""}</td>
                  <td className="font-mono text-[11px] ltr text-start">{s.orders.map(o => o.tracking_code).join("، ")}</td>
                  <td className="whitespace-nowrap tnum text-xs">{faNumber(s.weight_kg)}{s.max_weight_kg ? ` / ${faNumber(s.max_weight_kg)}` : ""} کیلو
                    {s.max_volume_m3 ? ` · ${faNumber(s.volume_m3)} / ${faNumber(s.max_volume_m3)} م³` : ""}</td>
                  <td className="whitespace-nowrap text-xs text-text-2">{faDateTime(s.dispatched_at ?? s.created_at)}</td>
                  <td>{s.status === "open" && (
                    <div className="flex gap-1">
                      <Button size="sm" loading={dispatch.isPending && dispatch.variables === s.id} data-testid="shipment-dispatch"
                        onClick={() => confirmDialog({ title: `تحویل ${s.code} به راننده؟`, text: "حواله خروج همه سفارش‌ها صادر و وضعیتشان «بارگیری شد» می‌شود.", confirmLabel: "تحویل به راننده" })
                          .then(ok => ok && dispatch.mutate(s.id))}>تحویل به راننده</Button>
                      <Button size="sm" variant="ghost" onClick={() => cancel.mutate(s.id)}>لغو</Button>
                    </div>
                  )}{s.status === "dispatched" && <Button size="sm" variant="secondary" loading={closeTrip.isPending && closeTrip.variables === s.id} onClick={() => closeTrip.mutate(s.id)} data-testid="shipment-close">بستن سفر</Button>}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          <TruncationNotice count={shipments.data.length} limit={100} />
          </>
        )}
      </Card>
      {packing && <PackModal order={packing} onClose={() => setPacking(null)} onDone={id => {
        void queryClient.invalidateQueries({ queryKey: ["packing-slip", id] });
        void queryClient.invalidateQueries({ queryKey: ["label-packages"] });
        refresh();
        setSlipFor(id);
      }} />}
      <SlipModal orderId={hasScannedPackage ? scannedOrderId : slipFor} warehouseId={warehouseId}
        packageId={hasScannedPackage ? scannedPackageId : undefined} onClose={closeSlip} />
    </>
  );
}

type Box = { length: string; width: string; height: string; weight: string; items: Record<number, string> };

function PackModal({ order, onClose, onDone }: { order: QueueOrder; onClose: () => void; onDone: (id: number) => void }) {
  const toast = useToast();
  const [boxes, setBoxes] = useState<Box[]>([{ length: "40", width: "30", height: "30", weight: "",
    items: Object.fromEntries(order.items.map(i => [i.product_id, String(i.quantity)])) }]);
  const update = (i: number, patch: Partial<Box>) => setBoxes(bs => bs.map((b, j) => (j === i ? { ...b, ...patch } : b)));
  const totals = Object.fromEntries(order.items.map(i => [i.product_id, boxes.reduce((s, b) => s + (Number(b.items[i.product_id]) || 0), 0)]));
  const balanced = order.items.every(i => totals[i.product_id] === i.quantity);
  const save = useMutation({
    mutationFn: () => unwrap(api.POST("/shipping/orders/{order_id}/pack", { params: { path: { order_id: order.id } }, body: {
      packages: boxes.map(b => ({
        length_cm: Number(b.length), width_cm: Number(b.width), height_cm: Number(b.height), weight_kg: b.weight ? Number(b.weight) : null,
        items: order.items.filter(i => Number(b.items[i.product_id]) > 0).map(i => ({ product_id: i.product_id, quantity: Number(b.items[i.product_id]) })),
      })).filter(p => p.items.length) } })),
    onSuccess: () => { toast.success(`سفارش ${order.tracking_code} بسته‌بندی شد.`); onClose(); onDone(order.id); },
    onError: e => toast.error(errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} size="lg" title={`بسته‌بندی ${order.tracking_code}`} testId="pack-modal"
      description="ابعاد و وزن هر بسته؛ وزن خالی = وزن اقلام. مجموع اقلام بسته‌ها باید با سفارش برابر باشد."
      footer={<><Button variant="secondary" onClick={onClose}>انصراف</Button>
        <Button type="submit" form="pack-form" loading={save.isPending} disabled={!balanced} data-testid="pack-save">ثبت بسته‌بندی</Button></>}>
      <form id="pack-form" className="space-y-3" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        {boxes.map((b, i) => (
          <div key={i} className="space-y-3 rounded-xl border border-border p-3" data-testid="pack-box">
            <div className="flex items-center justify-between"><span className="text-sm font-semibold">بسته {faNumber(i + 1)}</span>
              <Button type="button" variant="ghost" size="icon" disabled={boxes.length === 1} onClick={() => setBoxes(boxes.filter((_, j) => j !== i))} aria-label="حذف بسته"><Trash2 className="size-4" /></Button></div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Field label="طول (س‌م)"><Input type="number" min={1} required value={b.length} onChange={e => update(i, { length: e.target.value })} /></Field>
              <Field label="عرض (س‌م)"><Input type="number" min={1} required value={b.width} onChange={e => update(i, { width: e.target.value })} /></Field>
              <Field label="ارتفاع (س‌م)"><Input type="number" min={1} required value={b.height} onChange={e => update(i, { height: e.target.value })} /></Field>
              <Field label="وزن (کیلو)"><Input type="number" min={0.01} step="0.01" placeholder="خودکار" value={b.weight} onChange={e => update(i, { weight: e.target.value })} /></Field>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {order.items.map(item => (
                <label key={item.product_id} className="flex items-center gap-2 text-sm">
                  <span className="flex-1 truncate">{item.product_name}</span>
                  <Input type="number" min={0} max={item.quantity} className="w-24" value={b.items[item.product_id] ?? ""}
                    onChange={e => update(i, { items: { ...b.items, [item.product_id]: e.target.value } })} data-testid="pack-qty" />
                </label>
              ))}
            </div>
          </div>
        ))}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button type="button" size="sm" variant="soft" icon={<Plus className="size-4" />}
            onClick={() => setBoxes([...boxes, { length: "40", width: "30", height: "30", weight: "", items: {} }])}>بسته دیگر</Button>
          <span className={`text-xs ${balanced ? "text-success" : "text-danger"}`}>
            {order.items.map(i => `${i.product_name}: ${faNumber(totals[i.product_id])} از ${faNumber(i.quantity)}`).join(" · ")}
          </span>
        </div>
      </form>
    </Modal>
  );
}

function SlipModal({ orderId, warehouseId, packageId, onClose }: { orderId: number | null; warehouseId: number | null; packageId?: number; onClose: () => void }) {
  const canPrintLabels = useCan("labels.print");
  const { data: slip, error, refetch } = useQuery({
    queryKey: ["packing-slip", orderId],
    queryFn: () => unwrap(api.GET("/shipping/orders/{order_id}/packing-slip", { params: { path: { order_id: orderId! } } })),
    enabled: orderId != null,
  });
  const item = slip?.packages.find(p => p.id === packageId);
  const labelsUrl = slip && warehouseId != null
    ? `/app/labels?${new URLSearchParams({ kind: "package", warehouse: String(warehouseId), q: slip.tracking_code })}`
    : null;
  const title = packageId != null ? (item ? `بسته ${item.code}` : "جزئیات بسته")
    : slip ? `برگه بسته‌بندی ${slip.tracking_code}` : "برگه بسته‌بندی";
  return (
    <Modal open={orderId != null} onClose={onClose} size="lg" testId="packing-slip" title={title}
      footer={packageId == null && slip && <>
        {slip.packages.some(p => p.sscc) && <Link className={buttonClass("secondary")}
          to={`/app/shipping/epcis?order=${slip.order_id}`} data-testid="slip-epcis">
          <Network className="size-4" /> رویدادهای سفارش
        </Link>}
        {canPrintLabels && labelsUrl && slip.packages.length > 0 &&
          <Link className={buttonClass("secondary")} to={labelsUrl} data-testid="slip-package-labels">
            <Tags className="size-4" /> برچسب بسته‌ها
          </Link>}
        <Button icon={<Printer className="size-4" />} onClick={() => window.print()}>چاپ</Button>
      </>}>
      {error ? <ErrorState error={error} onRetry={() => void refetch()} />
        : !slip ? <div className="h-32 animate-pulse rounded-xl bg-surface-2" />
          : packageId != null && !item ? <EmptyState title="این بسته در سفارش یافت نشد." />
            : <SlipBody slip={slip} packageItem={item} />}
    </Modal>
  );
}

function SlipBody({ slip, packageItem }: { slip: Slip; packageItem?: Slip["packages"][number] }) {
  return (
    <div className="space-y-4 text-sm">
      <div className="grid gap-2 sm:grid-cols-2">
        {packageItem && <div><span className="text-muted">سفارش </span><bdi dir="ltr" className="font-mono">{slip.tracking_code}</bdi></div>}
        <div><span className="text-muted">گیرنده: </span>{slip.recipient_name} — <span className="ltr">{slip.recipient_mobile}</span></div>
        <div><span className="text-muted">مقصد: </span>{slip.destination}</div>
        {!packageItem && <div><span className="text-muted">جمع: </span>{faNumber(slip.packages.length)} بسته · {faNumber(slip.total_weight_kg)} کیلو · {faNumber(slip.total_volume_m3)} م³</div>}
      </div>
      {(packageItem ? [packageItem] : slip.packages).map(p => (
        <div key={p.id} className="rounded-xl border border-border p-3" data-testid="slip-package" data-package-id={p.id}>
          <div className="mb-2 flex flex-wrap justify-between gap-2 font-semibold"><span className="font-mono ltr">{p.code}</span>
            <span className="text-xs font-normal text-muted">{faNumber(p.length_cm)}×{faNumber(p.width_cm)}×{faNumber(p.height_cm)} س‌م · {faNumber(p.weight_kg)} کیلو</span></div>
          {p.sscc && <div className="mb-2 flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted">شناسهٔ بسته (SSCC)</span>
            <bdi dir="ltr" className="font-mono" data-testid="slip-package-sscc">{p.sscc}</bdi>
            {p.sscc_test && <Badge tone="warning">آزمایشی</Badge>}
          </div>}
          <ul className="space-y-1">{p.items.map(i => <li key={i.product_id} className="flex justify-between"><span>{i.product_name} <span className="font-mono text-xs text-muted">{i.product_sku}</span></span><span className="tnum">× {faNumber(i.quantity)}</span></li>)}</ul>
        </div>
      ))}
    </div>
  );
}
