/**
 * برچسب و بارکد (فصل ۲۷): چاپ برچسب PDF کالا، محل و بسته‌های سفارش، با پشتیبانی از GS1-128 برای بسته.
 * اولین چاپ هر برچسب آزاد است؛ چاپ دوباره همان برچسب دلیل و مجوز جدا می‌خواهد و در سابقه و گزارش فعالیت می‌ماند.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { ExternalLink, Printer, Search, Settings, Tags } from "lucide-react";
import { api, authFetch, errorMessage, unwrap } from "@/api/client";
import { useCan, useMe } from "@/auth/AuthContext";
import { useToast } from "@/components/Toast";
import { useProducts } from "@/hooks/data";
import { faDateTime, faNumber, latinDigits } from "@/lib/format";
import { promptDialog } from "@/ui/dialogs";
import { Modal } from "@/ui/overlays";
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Field, Input, PageHeader, SegmentedControl, Table, TableSkeleton, buttonClass } from "@/ui/primitives";
import { WarehousePicker, useWarehouseChoice } from "../warehouse/shared";

type Kind = "product" | "location" | "package";
type PackageFormat = "gs1" | "legacy";
const KINDS: Record<Kind, string> = { product: "کالا", location: "محل", package: "بسته" };
type Row = { id: number; code: string; title: string; sub?: string; printed?: boolean; ssccPending?: boolean; ssccTest?: boolean };

async function printPdf(body: { label_type: Kind; ids: number[]; copies: number; label_format?: PackageFormat; reason?: string | null }) {
  const r = await authFetch("/labels/print", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) {
    throw Object.assign(new Error(errorMessage(await r.json().catch(() => null), "چاپ برچسب ناموفق بود.")), { status: r.status });
  }
  const url = URL.createObjectURL(await r.blob());
  window.open(url, "_blank", "noopener");
  return url;
}

export default function LabelsPage() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const initialSearch = params.get("q") ?? "";
  const isOrgAdmin = useMe().role === "org_admin";
  const canReprint = useCan("labels.reprint");
  const requestedKind = params.get("kind");
  const kind: Kind = requestedKind === "package" || requestedKind === "product" ? requestedKind : "location";
  const [packageFormat, setPackageFormat] = useState<PackageFormat>("gs1");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [copies, setCopies] = useState("1");
  const [q, setQ] = useState(initialSearch);
  const [packageSearch, setPackageSearch] = useState(() => latinDigits(initialSearch.trim()));
  const [busy, setBusy] = useState(false);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const choice = useWarehouseChoice(params.get("warehouse"));
  const wid = choice.value ? Number(choice.value) : null;
  const { data: products = [] } = useProducts();
  useEffect(() => {
    if (kind !== "package") return;
    const timer = window.setTimeout(() => setPackageSearch(latinDigits(q.trim())), 250);
    return () => window.clearTimeout(timer);
  }, [kind, q]);
  useEffect(() => () => { if (pdfUrl) URL.revokeObjectURL(pdfUrl); }, [pdfUrl]);

  const locations = useQuery({
    queryKey: ["locations", wid], enabled: kind === "location" && !!wid,
    queryFn: () => unwrap(api.GET("/warehouses/{warehouse_id}/locations", { params: { path: { warehouse_id: wid! } } })),
  });
  const packages = useQuery({
    queryKey: ["label-packages", wid, packageSearch], enabled: kind === "package" && !!wid,
    queryFn: () => unwrap(api.GET("/labels/packages", { params: { query: { warehouse_id: wid, search: packageSearch || undefined } } })),
  });
  const gs1 = useQuery({
    queryKey: ["labels-gs1"], enabled: kind === "package",
    queryFn: () => unwrap(api.GET("/labels/gs1")),
  });
  const history = useQuery({ queryKey: ["label-history"], queryFn: () => unwrap(api.GET("/labels/history", { params: { query: { limit: 50 } } })) });
  const printed = useMemo(() => new Set((history.data ?? []).filter(h => h.label_type === kind && h.label_format !== "gs1").map(h => h.target_id)), [history.data, kind]);

  const gs1Selected = kind === "package" && packageFormat === "gs1";
  const gs1Ready = Boolean(gs1.data?.company_prefix || gs1.data?.test_mode);
  const rows: Row[] = kind === "product" ? products.map(p => ({ id: p.id, code: p.barcode || p.sku, title: p.name, sub: p.sku }))
    : kind === "location" ? (locations.data ?? []).filter(l => l.is_leaf).map(l => ({ id: l.id, code: l.barcode, title: l.code, sub: l.location_type_label }))
      : (packages.data ?? []).map(p => ({
        id: p.id, code: gs1Selected && p.sscc ? p.sscc : p.code, title: `بسته ${faNumber(p.sequence)} · ${p.code}`,
        sub: [`سفارش ${p.tracking_code}`, p.destination_city].filter(Boolean).join(" · "),
        printed: gs1Selected ? p.gs1_printed : printed.has(p.id),
        ssccPending: gs1Selected && !p.sscc,
        ssccTest: gs1Selected && !!p.sscc_test,
      }));
  const filtered = (kind === "package" ? rows : rows.filter(r =>
    `${r.code} ${r.title} ${r.sub ?? ""}`.toUpperCase().includes(q.trim().toUpperCase()))).slice(0, 300);
  const results = kind === "package" ? packages : kind === "location" ? locations : null;
  const toggle = (id: number) => setPicked(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const switchKind = (k: Kind) => {
    const next = new URLSearchParams(params);
    next.set("kind", k);
    setParams(next, { replace: true });
    setPicked(new Set());
  };

  async function run() {
    setBusy(true);
    try {
      const body = {
        label_type: kind, ids: [...picked], copies: Math.max(1, Number(copies) || 1),
        label_format: kind === "package" ? packageFormat : undefined,
      };
      let url: string;
      try {
        url = await printPdf(body);
      } catch (e) {
        const err = e as Error & { status?: number };
        if (err.status === 400 && err.message.includes("دلیل")) {
          const reason = await promptDialog({ title: "چاپ مجدد برچسب", label: "دلیل چاپ مجدد", placeholder: "مثلاً برچسب قبلی پاره شد", required: true, confirmLabel: "چاپ مجدد" });
          if (!reason) return;
          url = await printPdf({ ...body, reason });
        } else throw err;
      }
      setPdfUrl(url);
      toast.success("فایل چاپ برچسب‌ها آماده شد.");
      queryClient.invalidateQueries({ queryKey: ["label-history"] });
      if (kind === "package") {
        queryClient.invalidateQueries({ queryKey: ["label-packages"] });
        queryClient.invalidateQueries({ queryKey: ["packing-slip"] });
        queryClient.invalidateQueries({ queryKey: ["epcis-events"] });
      }
      setPicked(new Set());
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader eyebrow="انبار" title="برچسب و بارکد"
        subtitle="چاپ PDF برچسب کالا و محل و برچسب GS1 با شناسهٔ SSCC برای بسته‌ها" />
      <Card className="mb-5">
        <div className="flex flex-wrap items-end gap-3 border-b border-border p-4">
          <SegmentedControl value={kind} onChange={switchKind} options={(Object.keys(KINDS) as Kind[]).map(k => ({ value: k, label: KINDS[k] }))} />
          {kind !== "product" && <div className="w-56"><WarehousePicker choice={{ ...choice, set: value => { choice.set(value); setPicked(new Set()); } }} testId="labels-warehouse" /></div>}
          <label className="relative min-w-48 flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
            <input value={q} onChange={e => setQ(e.target.value)} placeholder={kind === "package" ? "جست‌وجوی بسته، سفارش یا SSCC" : "جست‌وجوی کد یا نام"}
              className="h-10 w-full rounded-xl border border-border bg-surface pe-3 ps-9 text-sm outline-none focus:border-brand" />
          </label>
          <Field label="تعداد نسخه" className="w-28"><Input type="number" min={1} max={50} value={copies} onChange={e => setCopies(e.target.value)} data-testid="labels-copies" /></Field>
          <Button icon={<Printer className="size-4" />} disabled={!picked.size || (gs1Selected && !gs1Ready)} loading={busy} onClick={run} data-testid="labels-print">
            چاپ {picked.size ? faNumber(picked.size) : ""} برچسب</Button>
          {pdfUrl && <a className={buttonClass("secondary")} href={pdfUrl} target="_blank" rel="noopener" data-testid="labels-open-pdf">
            <ExternalLink className="size-4" /> باز کردن PDF
          </a>}
        </div>
        {kind === "package" && (
          <div className="flex flex-wrap items-center gap-3 border-b border-border p-4">
            <SegmentedControl value={packageFormat} onChange={setPackageFormat} options={[
              { value: "gs1", label: "GS1 / SSCC" }, { value: "legacy", label: "بارکد داخلی" },
            ]} />
            {gs1.data && (
              <p className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm text-text-2">
                کد آزمایشی سازمان
                <bdi dir="ltr" className="font-mono font-semibold text-text" data-testid="labels-gs1-sample-prefix">
                  {gs1.data.sample_prefix}
                </bdi>
              </p>
            )}
            {gs1Selected && gs1.data && (
              <p className="text-sm text-text-2" data-testid="labels-gs1-mode">
                {gs1.data.company_prefix ? <>پیش‌شمارهٔ سازمان <bdi dir="ltr" className="font-mono">{gs1.data.company_prefix}</bdi></>
                  : gs1.data.test_mode ? <><Badge tone="warning">آزمایشی</Badge> شناسه‌های آزمایشی فقط برای بررسی داخلی‌اند.</>
                    : "برای صدور SSCC، پیش‌شمارهٔ معتبر سازمان باید ثبت شود."}
              </p>
            )}
            {gs1Selected && gs1.error && <ErrorState error={gs1.error} onRetry={() => void gs1.refetch()} />}
            {isOrgAdmin && gs1.data && <Button variant="secondary" size="sm" icon={<Settings className="size-4" />}
              onClick={() => setSettingsOpen(true)} data-testid="labels-gs1-settings">پیش‌شمارهٔ GS1</Button>}
          </div>
        )}
        {results?.isLoading ? <TableSkeleton />
          : results?.error ? <ErrorState error={results.error} onRetry={() => void results.refetch()} />
          : !filtered.length ? (
          <EmptyState icon={<Tags className="size-5" />} title={kind === "package" && !packageSearch ? "بسته‌ای برای چاپ پیدا نشد" : "موردی پیدا نشد"} />
        ) : (
          <Table testId="labels-table">
            <thead><tr><th className="w-10"><input type="checkbox" aria-label="انتخاب همه" checked={filtered.every(r => picked.has(r.id))}
              onChange={e => setPicked(e.target.checked ? new Set(filtered.map(r => r.id)) : new Set())} /></th><th>{KINDS[kind]}</th><th>{gs1Selected ? "SSCC" : "کد بارکد"}</th><th>سابقه</th></tr></thead>
            <tbody>{filtered.map(r => (
              <tr key={r.id} className="clickable" onClick={() => toggle(r.id)} data-testid="label-row" data-code={r.code}>
                <td><input type="checkbox" checked={picked.has(r.id)} onChange={() => toggle(r.id)} onClick={e => e.stopPropagation()} aria-label={r.title} /></td>
                <td>{r.title}{r.sub && <div className="text-xs text-muted">{r.sub}</div>}</td>
                <td>{r.ssccPending ? <span className="text-xs text-muted">شناسه صادر نشده</span>
                  : <div className="flex flex-wrap items-center gap-2"><bdi dir="ltr" className="font-mono text-xs">{r.code}</bdi>
                    {r.ssccTest && <Badge tone="warning">آزمایشی</Badge>}</div>}</td>
                <td>{(r.printed ?? printed.has(r.id)) ? <Badge tone={canReprint ? "warning" : "muted"}>{canReprint ? "چاپ‌شده — مجدد با دلیل" : "چاپ‌شده"}</Badge> : <Badge tone="success">چاپ نشده</Badge>}</td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </Card>
      <Card>
        <CardHeader title="سابقه چاپ" icon={<Printer className="size-4" />} />
        {!history.data?.length ? <EmptyState title="هنوز برچسبی چاپ نشده" /> : (
          <Table testId="label-history">
            <thead><tr><th>نوع</th><th>کد</th><th>نسخه</th><th>چاپ مجدد</th><th>دلیل</th><th>کاربر</th><th>زمان</th></tr></thead>
            <tbody>{history.data.map(h => (
              <tr key={h.id}>
                <td>{KINDS[h.label_type as Kind]}{h.label_format === "gs1" && <Badge className="ms-2">GS1</Badge>}</td>
                <td className="font-mono text-xs ltr text-start">{h.target_code}</td>
                <td className="tnum">{faNumber(h.copies)}</td><td>{h.is_reprint ? <Badge tone="warning">بله</Badge> : "—"}</td>
                <td className="max-w-56 text-xs text-text-2">{h.reason ?? "—"}</td><td className="text-xs">{h.printed_by ?? "—"}</td>
                <td className="whitespace-nowrap text-xs text-text-2">{faDateTime(h.printed_at)}</td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </Card>
      {settingsOpen && gs1.data && <Gs1SettingsModal prefix={gs1.data.company_prefix ?? ""} locked={gs1.data.prefix_locked}
        onClose={() => setSettingsOpen(false)} />}
    </>
  );
}

function Gs1SettingsModal({ prefix, locked, onClose }: { prefix: string; locked: boolean; onClose: () => void }) {
  const [value, setValue] = useState(prefix);
  const queryClient = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: () => unwrap(api.PUT("/labels/gs1", { body: { company_prefix: value.trim() || null } })),
    onSuccess: data => {
      queryClient.setQueryData(["labels-gs1"], data);
      toast.success("تنظیمات GS1 ذخیره شد.");
      onClose();
    },
  });
  const submit = (event: FormEvent) => { event.preventDefault(); if (!locked) save.mutate(); };
  return (
    <Modal open onClose={onClose} title="پیش‌شمارهٔ GS1"
      description="پیش‌شمارهٔ رسمی GS1 همین سازمان را وارد کنید. صفرهای ابتدای پیش‌شماره را حفظ کنید."
      footer={<><Button variant="secondary" onClick={onClose}>{locked ? "بستن" : "انصراف"}</Button>
        {!locked && <Button type="submit" form="labels-gs1-form" loading={save.isPending} data-testid="labels-gs1-save">ذخیره</Button>}</>}>
      <form id="labels-gs1-form" className="space-y-3" onSubmit={submit}>
        <Field label="پیش‌شماره" hint={locked ? "این پیش‌شماره برای صدور شناسهٔ رسمی استفاده شده و ثابت می‌ماند." : "در صورت خالی بودن، پیش‌شمارهٔ سازمان پاک می‌شود."}>
          <Input autoFocus dir="ltr" inputMode="numeric" autoComplete="off" maxLength={12} readOnly={locked}
            value={value} onChange={e => setValue(latinDigits(e.target.value))}
            data-testid="labels-gs1-prefix" />
        </Field>
        {save.error && <p className="text-sm text-danger" role="alert">{errorMessage(save.error)}</p>}
      </form>
    </Modal>
  );
}
