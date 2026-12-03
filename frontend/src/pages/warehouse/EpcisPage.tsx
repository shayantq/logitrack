import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { Download, Network, Send } from "lucide-react";
import { api, errorMessage, unwrap } from "@/api/client";
import { useToast } from "@/components/Toast";
import { faDateTime, faNumber } from "@/lib/format";
import {
  Badge, Button, Card, EmptyState, ErrorState, Input, PageHeader, SegmentedControl, Select, Table, TableSkeleton, buttonClass,
} from "@/ui/primitives";
import { WarehousePicker, useWarehouseChoice } from "./shared";

type Step = "" | "packing" | "shipping";
type View = "events" | "receiver";
const PAGE_SIZE = 25;

const loadDocument = (ids: number[]) =>
  unwrap(api.GET("/shipping/epcis/document", { params: { query: { event_id: ids } } }));

export default function EpcisPage() {
  const [params, setParams] = useSearchParams();
  const rawOrder = Number(params.get("order"));
  const orderId = Number.isSafeInteger(rawOrder) && rawOrder > 0 ? rawOrder : undefined;
  const choice = useWarehouseChoice(params.get("warehouse"), false);
  const warehouseId = choice.value ? Number(choice.value) : undefined;
  const queryClient = useQueryClient();
  const toast = useToast();
  const [view, setView] = useState<View>("events");
  const [step, setStep] = useState<Step>("");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState<Set<number>>(new Set());

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const events = useQuery({
    queryKey: ["epcis-events", warehouseId, orderId, step, query, view, page],
    queryFn: () => unwrap(api.GET("/shipping/epcis/events", { params: { query: {
      warehouse_id: warehouseId, order_id: orderId, step: step || undefined,
      search: query || undefined, received: view === "receiver", page, limit: PAGE_SIZE,
    } } })),
  });
  const rows = events.data?.items ?? [];
  const pages = Math.max(1, Math.ceil((events.data?.total ?? 0) / PAGE_SIZE));
  const selected = rows.filter(row => picked.has(row.id));
  const ids = selected.map(row => row.id);
  const resetSelection = (nextPage = 1) => { setPage(nextPage); setPicked(new Set()); };
  const toggle = (id: number) => setPicked(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const download = useMutation({
    mutationFn: async () => ({ document: await loadDocument(ids), sample: selected.some(row => row.sample) }),
    onSuccess: ({ document: data, sample }) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/ld+json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = sample ? "pasineh-epcis-sample.jsonld" : "pasineh-epcis.jsonld";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    onError: error => toast.error(errorMessage(error)),
  });
  const capture = useMutation({
    mutationFn: async () => {
      const document = await loadDocument(ids);
      return unwrap(api.POST("/shipping/epcis/test-receiver", { body: document }));
    },
    onSuccess: result => {
      const details = result.duplicates ? ` · ${faNumber(result.duplicates)} رویداد قبلاً دریافت شده بود` : "";
      toast.success(`${faNumber(result.received)} رویداد در گیرندهٔ آزمایشی ثبت شد${details}.`);
      void queryClient.invalidateQueries({ queryKey: ["epcis-events"] });
      setView("receiver");
      resetSelection();
    },
    onError: error => toast.error(errorMessage(error)),
  });

  return (
    <>
      <PageHeader eyebrow="انبار" title="رویدادهای EPCIS"
        subtitle="رویدادهای بسته‌بندی و ارسال با شناسهٔ SSCC، برای تبادل با سامانه‌های سازگار."
        actions={<Link className={buttonClass("secondary")} to="/app/shipping">بسته‌بندی و ارسال</Link>} />
      <Card>
        <div className="space-y-3 border-b border-border p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedControl value={view} onChange={(v: View) => { setView(v); resetSelection(); }} options={[
              { value: "events", label: "رویدادها" }, { value: "receiver", label: "گیرندهٔ آزمایشی" },
            ]} />
            {orderId && <Button variant="secondary" size="sm" onClick={() => {
              const next = new URLSearchParams(params);
              next.delete("order");
              setParams(next, { replace: true });
              resetSelection();
            }}>نمایش همهٔ سفارش‌ها</Button>}
          </div>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,.8fr)_minmax(0,1.6fr)]">
            <WarehousePicker choice={{ ...choice, set: value => { choice.set(value); resetSelection(); } }} allowAll
              testId="epcis-warehouse" />
            <Select value={step} onChange={event => { setStep(event.target.value as Step); resetSelection(); }} aria-label="نوع رویداد">
              <option value="">همهٔ رویدادها</option><option value="packing">بسته‌بندی</option><option value="shipping">ارسال</option>
            </Select>
            <Input placeholder="جست‌وجوی SSCC، سفارش یا محموله" aria-label="جست‌وجوی رویداد"
              value={search} onChange={event => { setSearch(event.target.value); resetSelection(); }} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button icon={<Download className="size-4" />} variant="secondary" disabled={!ids.length || capture.isPending}
              loading={download.isPending} onClick={() => download.mutate()} data-testid="epcis-download">خروجی JSON-LD</Button>
            {view === "events" && <Button icon={<Send className="size-4" />} disabled={!ids.length || download.isPending}
              loading={capture.isPending} onClick={() => capture.mutate()} data-testid="epcis-send-test">ارسال به گیرندهٔ آزمایشی</Button>}
            {ids.length > 0 && <span className="text-sm text-muted">{faNumber(ids.length)} رویداد انتخاب شده</span>}
          </div>
        </div>
        {events.isLoading ? <TableSkeleton /> : events.error ? <ErrorState error={events.error} onRetry={events.refetch} /> : !rows.length ? (
          <EmptyState icon={<Network className="size-5" />} title={view === "receiver" ? "رویدادی در گیرنده پیدا نشد" : "رویدادی پیدا نشد"}
            text={view === "receiver" ? "از زبانهٔ رویدادها یک سند به گیرندهٔ آزمایشی بفرستید."
              : "پس از بسته‌بندی یا ارسال بستهٔ دارای SSCC، رویداد اینجا نمایش داده می‌شود."} />
        ) : (
          <Table testId={view === "receiver" ? "epcis-receiver-table" : "epcis-events-table"}>
            <thead><tr>
              <th className="w-10"><input type="checkbox" aria-label="انتخاب رویدادهای این صفحه" checked={ids.length === rows.length}
                onChange={event => setPicked(event.target.checked ? new Set(rows.map(row => row.id)) : new Set())}
                data-testid="epcis-select-all" /></th>
              <th>رویداد</th><th>بسته و SSCC</th><th>سفارش و محموله</th><th>انبار</th><th>زمان رویداد</th><th>گیرندهٔ آزمایشی</th>
            </tr></thead>
            <tbody>{rows.map(row => (
              <tr key={row.id} data-testid="epcis-row" data-step={row.step} data-sscc={row.sscc}>
                <td><input type="checkbox" checked={picked.has(row.id)} onChange={() => toggle(row.id)}
                  aria-label={`انتخاب رویداد ${row.step === "packing" ? "بسته‌بندی" : "ارسال"} بسته ${row.package_code}`} /></td>
                <td><Badge tone={row.step === "packing" ? "info" : "success"}>{row.step === "packing" ? "بسته‌بندی شد" : "ارسال شد"}</Badge></td>
                <td><bdi dir="ltr" className="font-mono text-xs font-semibold">{row.sscc}</bdi>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <Link to={`/app/shipping?order=${row.order_id}&package=${row.package_id}`} className="text-xs text-brand hover:underline">
                      <bdi dir="ltr">{row.package_code}</bdi>
                    </Link>
                    {row.sample && <Badge tone="warning">آزمایشی</Badge>}
                  </div>
                </td>
                <td><bdi dir="ltr" className="font-mono text-xs">{row.tracking_code}</bdi>
                  {row.shipment_code && <div className="text-xs text-muted"><bdi dir="ltr">{row.shipment_code}</bdi></div>}
                </td>
                <td>{row.warehouse_code ?? "—"}</td>
                <td className="whitespace-nowrap text-xs">{faDateTime(row.event_time)}</td>
                <td>{row.received_at ? <><Badge tone="success">دریافت شد</Badge>
                  <div className="mt-1 whitespace-nowrap text-xs text-muted">{faDateTime(row.received_at)}</div>
                </> : <span className="text-xs text-muted">آمادهٔ ارسال</span>}</td>
              </tr>
            ))}</tbody>
          </Table>
        )}
        {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border p-4">
          <span className="text-sm text-muted">صفحهٔ {faNumber(page)} از {faNumber(pages)}</span>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => resetSelection(page - 1)}>قبلی</Button>
            <Button size="sm" variant="secondary" disabled={page >= pages} onClick={() => resetSelection(page + 1)}>بعدی</Button>
          </div>
        </div>}
      </Card>
    </>
  );
}
