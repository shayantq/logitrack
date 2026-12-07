import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock3, Plus, Sparkles, Trash2 } from "lucide-react";
import { api, isServerError, newIdempotencyKey, unwrap, type Schemas } from "@/api/client";
import { useMe } from "@/auth/AuthContext";
import { tokenStore } from "@/auth/session";
import { CitySelect } from "@/components/CitySelect";
import { SuggestionList } from "@/components/dispatch/SuggestionList";
import { useToast } from "@/components/Toast";
import { useProducts, useProvinces, useWarehouses } from "@/hooks/data";
import { PACKAGE_SIZES } from "@/lib/labels";
import { faDate, faNumber, latinDigits, localToIso, normalizeDigits, tomorrowIsoDate } from "@/lib/format";
import { Modal } from "@/ui/overlays";
import { Button, Checkbox, Field, Input, Select, cn } from "@/ui/primitives";
import { DateField, TimeField } from "@/ui/datetime";
import { confirmDialog } from "@/ui/dialogs";
import { FormFeedbackContext } from "@/ui/fieldContext";
import { useFormErrors } from "@/hooks/useFormErrors";
import { OrderFormReview } from "./OrderFormReview";

type Item = { product_id: number | ""; quantity: number };

const EMPTY = {
  customerName: "", customerMobile: "", recipientName: "", recipientMobile: "",
  province: "", city: "", address: "", postal: "",
  date: tomorrowIsoDate(), from: "09:00", to: "13:00",
  size: "m" as Schemas["OrderRequest"]["size"], priority: false, backorder: false, warehouse: "", vehicle: "auto", notes: "", fee: "",
};
type OrderValues = typeof EMPTY;

const ORDER_STEPS = [
  { id: "items", label: "اقلام" },
  { id: "delivery", label: "مقصد و تحویل" },
  { id: "review", label: "مرور و ثبت" },
] as const;
type OrderStep = (typeof ORDER_STEPS)[number]["id"];

// عبور با Back در مسیریاب SPA نباید پیش‌نویس را از بین ببرد. فقط حافظه همین تب؛ بدون localStorage/sessionStorage.
let draft: { owner: number; form: OrderValues; items: Item[]; baseline: string; requestKey: string; step: OrderStep } | null = null;
tokenStore.onBoundary(() => { draft = null; });
export const hasOrderDraft = (owner: number) => draft?.owner === owner;

function Section({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <section className="mb-6">
      {title && <h3 className="mb-3 text-sm font-bold text-text">{title}</h3>}
      {children}
    </section>
  );
}

function duplicateItemErrors(items: Item[]) {
  const seen = new Set<number>();
  const errors: Record<string, string> = {};
  items.forEach((item, index) => {
    if (item.product_id === "") return;
    if (seen.has(item.product_id)) errors[`items.${index}.product_id`] = "این کالا در ردیف دیگری انتخاب شده. تعداد را در همان ردیف وارد کنید.";
    seen.add(item.product_id);
  });
  return errors;
}

function deliveryErrors(form: OrderValues) {
  const errors: Record<string, string> = {};
  const mobilePattern = /^09\d{9}$/;
  if (form.customerMobile && !mobilePattern.test(normalizeDigits(form.customerMobile))) errors["customer.mobile"] = "شمارهٔ همراه مشتری باید ۱۱رقمی و با ۰۹ شروع شود.";
  if (form.recipientMobile && !mobilePattern.test(normalizeDigits(form.recipientMobile))) errors.recipient_mobile = "شمارهٔ همراه تحویل‌گیرنده باید ۱۱رقمی و با ۰۹ شروع شود.";
  if (form.postal && !/^\d{10}$/.test(normalizeDigits(form.postal))) errors.destination_postal_code = "کد پستی باید ۱۰رقمی باشد.";
  if (form.from && form.to && form.to <= form.from) errors.delivery_window_end = "ساعت پایان تحویل باید بعد از ساعت شروع باشد.";
  if (form.fee.trim()) {
    const fee = Number(normalizeDigits(form.fee));
    if (latinDigits(form.fee).trim().startsWith("-") || !Number.isFinite(fee) || fee < 0 || fee > 10_000_000_000) {
      errors.delivery_fee = "کرایهٔ حمل باید عددی از صفر تا ۱۰٬۰۰۰٬۰۰۰٬۰۰۰ ریال باشد.";
    }
  }
  return errors;
}

export function OrderFormModal({ open, onClose, mobile }: { open: boolean; onClose: () => void; mobile: boolean }) {
  const me = useMe();
  const sessionRevision = useRef(tokenStore.revision()).current;
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data: products = [] } = useProducts();
  const { data: allWarehouses = [] } = useWarehouses();
  // سفارش فقط از انبارهای فعالی ارسال می‌شود که نوعشان ارسال سفارش دارد (عمومی، محصول نهایی، توزیع)
  const warehouses = useMemo(() => allWarehouses.filter(w => w.ships_orders && w.is_active), [allWarehouses]);
  const { data: provinces = [] } = useProvinces();
  const [form, setForm] = useState(EMPTY);
  const [requestKey, setRequestKey] = useState(newIdempotencyKey);
  const [items, setItems] = useState<Item[]>([{ product_id: "", quantity: 1 }]);
  const [step, setStep] = useState<OrderStep>("items");
  const formRef = useRef<HTMLFormElement>(null);
  const itemsPanel = useRef<HTMLDivElement>(null);
  const deliveryPanel = useRef<HTMLDivElement>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const formErrors = useFormErrors(formRef, {
    revealField: mobile ? field => setStep(field.startsWith("items.") ? "items" : "delivery") : undefined,
    validationTitle: mobile ? "موارد مشخص‌شده را بررسی کنید." : undefined,
  });
  const baseline = useRef("");
  const initializedFor = useRef<number | null>(null);
  const confirming = useRef(false);
  const [recovered, setRecovered] = useState(false);
  const dirty = JSON.stringify({ form, items }) !== baseline.current;
  const set = <K extends keyof typeof EMPTY>(key: K, value: (typeof EMPTY)[K]) => setForm(f => ({ ...f, [key]: value }));

  // Commit the in-memory draft before a browser history navigation can unmount the form.
  useLayoutEffect(() => {
    if (!open || !tokenStore.active(sessionRevision)) {
      initializedFor.current = null;
      return;
    }
    if (initializedFor.current !== me.id) {
      initializedFor.current = me.id;
      if (draft?.owner === me.id) {
        baseline.current = draft.baseline;
        setForm(draft.form); setItems(draft.items); setRequestKey(draft.requestKey); setStep(draft.step);
        setRecovered(true); formErrors.reset(); return;
      }
      draft = null;
      const fresh = { ...EMPTY, date: tomorrowIsoDate() };
      const freshItems: Item[] = [{ product_id: "", quantity: 1 }];
      baseline.current = JSON.stringify({ form: fresh, items: freshItems });
      setForm(fresh); setItems(freshItems); setRequestKey(newIdempotencyKey()); setStep("items"); setRecovered(false); formErrors.reset();
      return;
    }
    if (dirty) draft = { owner: me.id, form, items, baseline: baseline.current, requestKey, step };
    else if (draft?.owner === me.id) draft = null;
  }, [open, dirty, form, items, me.id, requestKey, sessionRevision, step]);
  useEffect(() => {
    if (!open || !dirty) return;
    const leave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", leave);
    return () => window.removeEventListener("beforeunload", leave);
  }, [open, dirty]);

  const totals = useMemo(() => items.reduce((acc, item) => {
    const p = products.find(x => x.id === item.product_id);
    if (!p) return acc;
    return { count: acc.count + item.quantity, weight: acc.weight + (p.weight_kg ?? 0) * item.quantity, price: acc.price + p.price * item.quantity };
  }, { count: 0, weight: 0, price: 0 }), [items, products]);
  const chosen = items.filter(i => i.product_id !== "" && i.quantity > 0);
  const fulfilling = useMemo(() => warehouses.map(w => w.id).filter(wid => chosen.every(i => {
    const p = products.find(x => x.id === i.product_id);
    return (p?.stock_by_warehouse.find(s => s.warehouse_id === wid)?.free ?? 0) >= i.quantity;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  })), [items, products, warehouses]);

  const { data: plan } = useQuery({ queryKey: ["commission-plan"], queryFn: () => unwrap(api.GET("/commission-plan")), enabled: open, staleTime: 300_000 });
  const defaultFee = plan ? Math.round((plan.base_fare + plan.fare_per_kg * totals.weight) / 1000) * 1000 : 0;

  // پیشنهاد راننده با هر تغییر وزن/زمان/مقصد (با کمی تأخیر تا هنگام تایپ شهر درخواست زیادی نرود)
  const [query, suggestionDebouncing] = useDebounced({
    weight: totals.weight, city: form.city.trim(), province: form.province,
    start: form.date && form.from ? localToIso(form.date, form.from) : "", end: form.date && form.to ? localToIso(form.date, form.to) : "",
  }, 400);
  const canSuggest = open && query.weight > 0 && query.city.length >= 2 && !!query.start && query.end > query.start;
  const suggestions = useQuery({
    queryKey: ["suggest", query],
    queryFn: () => unwrap(api.POST("/dispatch/suggest", { body: {
      total_weight_kg: query.weight, destination_city: query.city, destination_province: query.province || null,
      delivery_window_start: query.start, delivery_window_end: query.end,
    } })),
    enabled: canSuggest,
    placeholderData: keepPreviousData,
  });
  const suggestionData = suggestionDebouncing || suggestions.isPlaceholderData ? undefined : suggestions.data;
  const checkingAssignment = /^\d+$/.test(form.vehicle) && (suggestionDebouncing || suggestions.isFetching);
  // اگر راننده انتخاب‌شده با تغییر زمان/مقصد دیگر مناسب نبود، به «خودکار» برگرد
  useEffect(() => {
    if (canSuggest && /^\d+$/.test(form.vehicle) && suggestionData
      && !suggestionData.candidates.some(c => String(c.vehicle_id) === form.vehicle)) {
      setForm(f => ({ ...f, vehicle: "auto" }));
    }
  }, [canSuggest, suggestionData, form.vehicle]);

  const create = useMutation({
    mutationFn: (body: Schemas["OrderRequest"]) => unwrap(api.POST("/orders/", { body, params: { header: { "Idempotency-Key": requestKey } } })),
    onSuccess: order => {
      draft = null;
      toast.success(`سفارش ${order.tracking_code} ثبت شد.`);
      for (const key of ["orders", "products", "vehicles", "stats"]) queryClient.invalidateQueries({ queryKey: [key] });
      onClose();
    },
    onError: e => { formErrors.serverError(e); if (isServerError(e)) setRequestKey(newIdempotencyKey()); },
  });
  async function requestClose() {
    if (create.isPending || confirming.current) return;
    if (!dirty) { draft = null; onClose(); return; }
    confirming.current = true;
    const discard = await confirmDialog({ title: "تغییرات ذخیره‌نشده کنار گذاشته شود؟", text: "اطلاعات این سفارش هنوز ثبت نشده است.", confirmLabel: "دور انداختن تغییرات", cancelLabel: "ادامه ویرایش", danger: true });
    confirming.current = false;
    if (discard) { draft = null; onClose(); }
  }

  function moveStep(next: OrderStep) {
    setStep(next);
    requestAnimationFrame(() => {
      stepHeading.current?.focus({ preventScroll: true });
      stepHeading.current?.scrollIntoView({ block: "start", behavior: "instant" });
    });
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (create.isPending || (mobile && step !== "items" && checkingAssignment)) return;
    if (mobile && step !== "review") {
      if (step === "items" && formErrors.validate(itemsPanel.current, duplicateItemErrors(items))) moveStep("delivery");
      if (step === "delivery" && formErrors.validate(deliveryPanel.current, deliveryErrors(form))) moveStep("review");
      return;
    }
    if (!formErrors.validate(formRef.current, { ...duplicateItemErrors(items), ...deliveryErrors(form) })) return;
    const validItems = items.filter((i): i is { product_id: number; quantity: number } => i.product_id !== "" && i.quantity > 0);
    if (!validItems.length) { toast.error("حداقل یک کالا با تعداد معتبر انتخاب کنید."); return; }
    create.mutate({
      items: validItems,
      customer: { name: form.customerName, mobile: normalizeDigits(form.customerMobile) },
      recipient_name: form.recipientName || null,
      recipient_mobile: form.recipientMobile ? normalizeDigits(form.recipientMobile) : null,
      destination_province: form.province, destination_city: form.city, destination_address: form.address,
      destination_postal_code: form.postal ? normalizeDigits(form.postal) : null,
      size: form.size, priority: form.priority,
      delivery_window_start: localToIso(form.date, form.from), delivery_window_end: localToIso(form.date, form.to),
      notes: form.notes || null,
      warehouse_id: form.warehouse ? Number(form.warehouse) : null,
      vehicle_id: /^\d+$/.test(form.vehicle) ? Number(form.vehicle) : null,
      delivery_fee: form.fee.trim() ? Number(normalizeDigits(form.fee)) : null,
      auto_assign: form.vehicle === "auto", allow_backorder: form.backorder,
    });
  }

  function review() {
    const warehouseId = me.role === "warehouse_manager" ? me.warehouse_id : Number(form.warehouse);
    const warehouseName = warehouses.find(warehouse => warehouse.id === warehouseId)?.name;
    const candidate = suggestionData?.candidates.find(option => String(option.vehicle_id) === form.vehicle);
    const assignment = form.vehicle === "auto" ? "خودکار" : form.vehicle === "later" ? "تخصیص بعداً"
      : [candidate?.driver_name, candidate?.license_plate].filter(Boolean).join(" · ") || "خودروی انتخاب‌شده";
    const fee = form.fee.trim() ? `${faNumber(Number(normalizeDigits(form.fee)))} ریال` : plan ? `${faNumber(defaultFee)} ریال طبق قانون سازمان` : "طبق قانون سازمان";
    const place = [form.province === form.city ? "" : form.province, form.city, form.address].filter(Boolean).join("، ");
    const fields = [
      { label: "مشتری", value: <>{form.customerName} · <bdi dir="ltr">{normalizeDigits(form.customerMobile)}</bdi></> },
      { label: "تحویل‌گیرنده", value: <>{form.recipientName || form.customerName} · <bdi dir="ltr">{normalizeDigits(form.recipientMobile || form.customerMobile)}</bdi></> },
      { label: "نشانی مقصد", value: place },
      ...(form.postal ? [{ label: "کد پستی", value: <bdi dir="ltr">{normalizeDigits(form.postal)}</bdi> }] : []),
      { label: "بازهٔ تحویل", value: <>{faDate(`${form.date}T12:00:00Z`)}، <bdi dir="ltr">{form.from}</bdi> تا <bdi dir="ltr">{form.to}</bdi></> },
      { label: "سایز بسته", value: PACKAGE_SIZES[form.size] },
      { label: "انبار مبدأ", value: warehouseName ?? (me.role === "warehouse_manager" ? "انبار حساب" : form.warehouse ? "انبار انتخاب‌شده" : "خودکار بر اساس موجودی") },
      { label: "تخصیص راننده", value: assignment },
      { label: !form.fee.trim() && plan ? "برآورد کرایهٔ حمل" : "کرایهٔ حمل", value: fee },
      { label: "اولویت", value: form.priority ? "فوری" : "عادی" },
      { label: "تأمین موجودی", value: form.backorder ? "پذیرش تأمین جزئی" : "تأمین کامل" },
      ...(form.notes.trim() ? [{ label: "توضیحات", value: form.notes }] : []),
    ];
    const reviewItems = chosen.map(item => ({
      name: products.find(product => product.id === item.product_id)?.name ?? "کالای انتخاب‌شده",
      quantity: item.quantity,
    }));
    return <OrderFormReview items={reviewItems} totals={totals} fields={fields} editItems={() => moveStep("items")} editDelivery={() => moveStep("delivery")} />;
  }

  const stepIndex = ORDER_STEPS.findIndex(stage => stage.id === step);
  return (
    <Modal open={open} onClose={requestClose} title="ثبت سفارش جدید" size="lg" mobileFullscreen closeDisabled={create.isPending} testId="order-form-dialog"
      description={mobile ? `مرحلهٔ ${faNumber(stepIndex + 1)} از ۳` : "کالاها، مشتری، مقصد و زمان تحویل را وارد کنید."}
      footer={<>
        <Button type="button" variant="secondary" className="max-md:min-h-11" disabled={create.isPending}
          onClick={mobile && step !== "items" ? () => moveStep(step === "review" ? "delivery" : "items") : requestClose}>
          {mobile && step !== "items" ? "مرحله قبل" : "انصراف"}
        </Button>
        <Button type="submit" form="order-form" className="max-md:min-h-11" loading={create.isPending || (mobile && step !== "items" && checkingAssignment)} data-testid="order-form-submit">
          {!mobile || step === "review" ? "ثبت سفارش" : step === "delivery" ? "مرور سفارش" : "ادامه"}
        </Button>
      </>}>
      <FormFeedbackContext.Provider value={{ errors: formErrors.errors, clear: formErrors.clear }}>
      <form ref={formRef} id="order-form" noValidate onSubmit={onSubmit} aria-busy={create.isPending} data-dirty={dirty}
        data-step={mobile ? step : undefined}>
        {mobile && (
          <ol className="mb-5 grid grid-cols-3 gap-2 text-center text-xs" role="list" aria-label="مراحل ثبت سفارش">
            {ORDER_STEPS.map((stage, index) => (
              <li key={stage.id} aria-current={stage.id === step ? "step" : undefined}
                className={cn("rounded-lg border px-1.5 py-2", stage.id === step ? "border-brand bg-brand-soft font-bold text-brand-strong" : "border-border text-muted")}>
                {faNumber(index + 1)}. {stage.label}
              </li>
            ))}
          </ol>
        )}
        {formErrors.feedback}
        {recovered && <p role="status" className="mb-4 text-sm text-text-2" data-testid="order-draft-restored">پیش‌نویس ثبت‌نشده قبلی در همین تب بازیابی شد.</p>}
        <fieldset disabled={create.isPending} className="min-w-0">
        <div ref={itemsPanel} hidden={mobile && step !== "items"}>
        {mobile && <h2 ref={step === "items" ? stepHeading : undefined} tabIndex={-1} className="mb-3 scroll-mt-4 font-bold">اقلام سفارش</h2>}
        <Section title={mobile ? undefined : "اقلام سفارش"}>
          <div className="space-y-2">
            {items.map((item, index) => (
              <div className="grid grid-cols-[minmax(0,1fr)_80px_44px] gap-2 sm:grid-cols-[minmax(0,1fr)_96px_40px]" key={index}>
                <Field label="کالا *" name={`items.${index}.product_id`}><Select required value={item.product_id} data-testid="order-item-product" aria-label="کالا"
                  onChange={e => setItems(list => list.map((x, i) => i === index ? { ...x, product_id: e.target.value ? Number(e.target.value) : "" } : x))}>
                  <option value="">انتخاب کالا...</option>
                  {products.map(p => <option key={p.id} value={p.id}>{p.name} ({p.sku}) — موجودی آزاد: {faNumber(p.free_stock)}</option>)}
                </Select></Field>
                <Field label="تعداد *" name={`items.${index}.quantity`}><Input type="number" min={1} max={100000} required value={item.quantity} aria-label="تعداد" data-testid="order-item-qty"
                  onChange={e => setItems(list => list.map((x, i) => i === index ? { ...x, quantity: Number(e.target.value) } : x))} /></Field>
                <Button type="button" variant="ghost" size="icon" aria-label="حذف ردیف" disabled={items.length === 1}
                  onClick={() => { setItems(list => list.filter((_, i) => i !== index)); formErrors.reset(); }}><Trash2 className="size-4" /></Button>
                <WarehouseStockLine product={products.find(p => p.id === item.product_id)} quantity={item.quantity} warehouses={warehouses} ownOnly={me.role === "warehouse_manager"}
                  selected={form.warehouse ? Number(form.warehouse) : (fulfilling[0] ?? null)} />
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <Button type="button" variant="soft" size="sm" icon={<Plus className="size-4" />} disabled={items.length >= 100}
              onClick={() => setItems(list => [...list, { product_id: "", quantity: 1 }])}>افزودن کالا</Button>
            {totals.count > 0 && <span className="text-xs text-muted">جمع: {faNumber(totals.count)} عدد · {faNumber(totals.weight)} کیلوگرم · {faNumber(totals.price)} ریال</span>}
          </div>
        </Section>
        </div>

        <div ref={deliveryPanel} hidden={mobile && step !== "delivery"}>
        {mobile && <h2 ref={step === "delivery" ? stepHeading : undefined} tabIndex={-1} className="mb-4 scroll-mt-4 font-bold">مقصد و تحویل</h2>}
        <Section title="مشتری و تحویل‌گیرنده">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field name="customer.name" label="نام مشتری *"><Input required minLength={2} maxLength={150} value={form.customerName} onChange={e => set("customerName", e.target.value)} data-testid="customer-name" /></Field>
            <Field name="customer.mobile" label="موبایل مشتری *"><Input className="ltr" inputMode="tel" required placeholder="09121234567" value={form.customerMobile} onChange={e => set("customerMobile", e.target.value)} data-testid="customer-mobile" /></Field>
            <Field name="recipient_name" label="نام تحویل‌گیرنده" hint="خالی = خود مشتری"><Input minLength={2} maxLength={150} value={form.recipientName} onChange={e => set("recipientName", e.target.value)} /></Field>
            <Field name="recipient_mobile" label="موبایل تحویل‌گیرنده"><Input className="ltr" inputMode="tel" value={form.recipientMobile} onChange={e => set("recipientMobile", e.target.value)} /></Field>
          </div>
        </Section>

        <Section title="مقصد">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field name="destination_province" label="استان *">
              <Select required value={form.province} onChange={e => set("province", e.target.value)} data-testid="order-province">
                <option value="">انتخاب کنید...</option>{provinces.map(p => <option key={p} value={p}>{p}</option>)}
              </Select>
            </Field>
            <Field name="destination_city" label="شهر *"><CitySelect required province={form.province} value={form.city} onChange={v => set("city", v)} testId="order-city" /></Field>
            <Field name="destination_postal_code" label="کد پستی"><Input className="ltr" inputMode="numeric" value={form.postal} onChange={e => set("postal", e.target.value)} /></Field>
            <Field name="destination_address" label="نشانی کامل *" className="sm:col-span-3"><Input required minLength={5} maxLength={500} value={form.address} onChange={e => set("address", e.target.value)} data-testid="order-address" /></Field>
          </div>
        </Section>

        <Section title="زمان و نحوه ارسال">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field name="delivery_window_start" label="تاریخ تحویل *"><DateField required value={form.date} onChange={v => set("date", v)} testId="order-date" /></Field>
            <Field name="delivery_window_start_time" label="از ساعت *"><TimeField required value={form.from} onChange={v => set("from", v)} testId="order-from" /></Field>
            <Field name="delivery_window_end" label="تا ساعت *"><TimeField required value={form.to} onChange={v => set("to", v)} testId="order-to" /></Field>
            <Field name="size" label="سایز بسته">
              <Select value={form.size} onChange={e => set("size", e.target.value as typeof form.size)}>
                {Object.entries(PACKAGE_SIZES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </Select>
            </Field>
            {me.role === "org_admin" && (
              <Field name="warehouse_id" label="انبار مبدأ">
                <Select value={form.warehouse} onChange={e => set("warehouse", e.target.value)}>
                  <option value="">خودکار{chosen.length && fulfilling.length ? ` (${warehouses.find(w => w.id === fulfilling[0])?.name ?? ""})` : ""}</option>
                  {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}{chosen.length ? (fulfilling.includes(w.id) ? " — موجودی کافی" : " — موجودی ناکافی") : ""}</option>)}
                </Select>
                {chosen.length > 0 && fulfilling.length === 0 && <p className={`mt-1 text-xs ${form.backorder ? "text-warning" : "text-danger"}`}>{form.backorder ? "موجودی کامل نیست؛ آنچه هست ارسال و باقی‌مانده «سفارش معوق» ثبت می‌شود." : "هیچ انباری به‌تنهایی موجودی کافی برای همه اقلام ندارد."}</p>}
              </Field>
            )}
            <Field name="delivery_fee" label="کرایه حمل (ریال)" hint={plan ? `خالی = ${faNumber(defaultFee)} ریال طبق قانون سازمان` : undefined}>
              <Input inputMode="numeric" className="ltr" placeholder={plan ? faNumber(defaultFee) : ""} value={form.fee} onChange={e => set("fee", e.target.value)} data-testid="order-fee" />
            </Field>
            <div className="sm:col-span-3 flex flex-wrap gap-x-6 gap-y-2"><Checkbox label="فوری / اورژانسی" checked={form.priority} onChange={e => set("priority", e.target.checked)} />
              <Checkbox label="پذیرش تأمین جزئی: کمبود موجودی «سفارش معوق» شود" checked={form.backorder} onChange={e => set("backorder", e.target.checked)} data-testid="order-backorder" /></div>
            <Field name="notes" label="توضیحات" className="sm:col-span-3"><Input maxLength={1000} value={form.notes} onChange={e => set("notes", e.target.value)} /></Field>
          </div>
        </Section>

        <Section title="تخصیص راننده">
          <div className="mb-3 grid grid-cols-2 gap-2" role="radiogroup" aria-label="نحوه تخصیص راننده" data-testid="assign-mode">
            {[["auto", Sparkles, "بهترین پیشنهاد، خودکار", "هنگام ثبت، مناسب‌ترین راننده انتخاب می‌شود"],
              ["later", Clock3, "بعداً تخصیص می‌دهم", "سفارش «در انتظار تخصیص» می‌ماند"]].map(([value, Icon, title, hint]) => {
              const I = Icon as typeof Sparkles;
              const active = form.vehicle === value;
              return (
                <label key={value as string} data-testid={`assign-mode-${value}`}
                  className={cn("flex cursor-pointer items-start gap-2 rounded-xl border p-3 text-start transition focus-within:ring-2 focus-within:ring-brand", active ? "border-brand bg-brand-soft" : "border-border hover:border-border-strong")}>
                  <input type="radio" name="order-assignment-mode" className="sr-only" value={value as string} checked={active} onChange={() => set("vehicle", value as string)} />
                  <I className={cn("mt-0.5 size-4 shrink-0", active ? "text-brand" : "text-muted")} />
                  <span><span className="block text-sm font-semibold">{title as string}</span><span className="text-xs text-muted">{hint as string}</span></span>
                </label>
              );
            })}
          </div>
          {canSuggest ? (
            <>
              <p className="mb-2 text-xs text-muted">یا یکی از رانندگان پیشنهادی را خودتان انتخاب کنید ({faNumber(Math.round(totals.weight))} کیلوگرم):</p>
              <SuggestionList data={suggestionData} loading={suggestionDebouncing || suggestions.isFetching} weightKg={totals.weight}
                selected={/^\d+$/.test(form.vehicle) ? Number(form.vehicle) : null} onSelect={id => set("vehicle", String(id))} />
            </>
          ) : (
            <p className="rounded-xl bg-surface-2 px-4 py-3 text-sm text-muted">برای دیدن رانندگان پیشنهادی، کالا، شهر مقصد و زمان تحویل را وارد کنید.</p>
          )}
        </Section>
        </div>
        {mobile && step === "review" && (
          <section>
            <h2 ref={stepHeading} tabIndex={-1} className="mb-4 scroll-mt-4 font-bold">مرور و ثبت</h2>
            {review()}
          </section>
        )}
        </fieldset>
      </form>
      </FormFeedbackContext.Provider>
    </Modal>
  );
}

/** مقدار با تأخیر — برای جلوگیری از درخواست به ازای هر حرف تایپ‌شده */
function useDebounced<T>(value: T, ms: number): [T, boolean] {
  const [debounced, setDebounced] = useState(value);
  const key = JSON.stringify(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ms]);
  return [debounced, JSON.stringify(debounced) !== key];
}

/** زیر هر ردیف کالا: موجودی این کالا در هر انبار (انبار مبدأ پررنگ؛ کمتر از تعداد سفارش قرمز؛ صفر کم‌رنگ) */
function WarehouseStockLine({ product, quantity, selected, warehouses, ownOnly = false }: {
  product?: Schemas["ProductResponse"]; quantity: number; selected: number | null; warehouses: Schemas["WarehouseOut"][];
  /** مدیر انبار فقط موجودی انبار خودش را می‌بیند */
  ownOnly?: boolean;
}) {
  if (!product) return null;
  // موجودی آزاد = موجودی سالم − رزرو سفارش‌های باز
  const rows = warehouses.filter(w => !ownOnly || product.stock_by_warehouse.some(s => s.warehouse_id === w.id)).map(w => ({ id: w.id, name: w.name, city: w.city, quantity: product.stock_by_warehouse.find(s => s.warehouse_id === w.id)?.free ?? 0 }));
  return (
    <div className="col-span-3 -mt-0.5 flex flex-wrap gap-1.5 pb-1 text-[11px]" data-testid="warehouse-stock">
      {rows.map(r => (
        <span key={r.id} data-warehouse={r.id} data-quantity={r.quantity}
          className={cn("inline-flex items-center gap-1 rounded-md border px-2 py-0.5",
            r.id === selected ? "border-brand bg-brand-soft font-semibold text-brand-strong" : "border-border text-text-2",
            r.quantity === 0 ? "opacity-55" : r.quantity < quantity && "border-danger/40 text-danger")}>
          {r.name}{r.city && !r.name.includes(r.city) ? ` (${r.city})` : ""}: <b className="tnum">{faNumber(r.quantity)}</b>
        </span>
      ))}
    </div>
  );
}
