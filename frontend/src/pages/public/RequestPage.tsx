/** فرم عمومی «درخواست دسترسی» سه‌مرحله‌ای + پیگیری وضعیت با کد پیگیری */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Building2, Check, ClipboardCheck, Copy, Search, Settings2, UserRound } from "lucide-react";
import { api, errorMessage, unwrap, type Schemas } from "@/api/client";
import { BRAND } from "@/brand";
import { ORGANIZATION_REQUESTS_PAUSED_MESSAGE } from "@/components/RequestAccessLink";
import { useOrganizationRequestOptions } from "@/hooks/data";
import { BUSINESS_TYPES, EMPLOYEE_RANGES, FEATURES, ORDER_VOLUMES, REFERRAL_SOURCES, REQUEST_STATUS } from "@/lib/labels";
import { faDate, latinDigits, normalizeDigits } from "@/lib/format";
import { Badge, Button, Field, Input, Select, Textarea, buttonClass, cn } from "@/ui/primitives";
import { CitySelect } from "@/components/CitySelect";
import { PublicFooter, PublicHeader } from "./chrome";
import { customFromQuery, customSummary, planById } from "./content/pricing";
import { FORMAT_HINTS } from "@/lib/validation";

type Body = Schemas["OrganizationRequestCreate"];
type FormState = Record<
  "name" | "legal_name" | "business_type" | "national_id" | "economic_code" | "registration_number" | "province" | "city" | "address" |
  "postal_code" | "phone" | "website" | "employee_count" | "monthly_order_volume" | "warehouse_count" | "fleet_size" |
  "contact_name" | "contact_mobile" | "contact_email" | "notes" | "referral_source" | "referral_detail" | "company_fax", string
> & { requested_features: string[] };

const EMPTY: FormState = {
  name: "", legal_name: "", business_type: "", national_id: "", economic_code: "", registration_number: "", province: "", city: "",
  address: "", postal_code: "", phone: "", website: "", employee_count: "", monthly_order_volume: "", warehouse_count: "", fleet_size: "",
  contact_name: "", contact_mobile: "", contact_email: "", notes: "", referral_source: "", referral_detail: "", company_fax: "", requested_features: ["transport", "warehouse"],
};
const DIGITS = ["national_id", "economic_code", "registration_number", "postal_code", "phone", "contact_mobile"] as const;
const STEPS = [
  { title: "کسب‌وکار", hint: "هویت و نشانی", icon: Building2 },
  { title: "عملیات", hint: "ابعاد و نیازها", icon: Settings2 },
  { title: "تماس", hint: "مسئول پیگیری", icon: UserRound },
];
const DRAFT_KEY = "request-draft";

export default function RequestPage() {
  const { search } = useLocation();
  const plan = planById(new URLSearchParams(search).get("plan"));
  // پلن سفارشی از ماشین‌حساب تعرفه‌ها
  const custom = customFromQuery(search);
  const planLabel = plan ? plan.name : custom ? "سفارشی" : null;
  const { data: requestOptions, isSuccess, isPending } = useOrganizationRequestOptions();
  const acceptingRequests = isSuccess && requestOptions.accepting_requests === true;
  const provinces = requestOptions?.provinces ?? [];
  const [step, setStep] = useState(0);
  const [form, setForm] = useState<FormState>(() => {
    let draft: FormState = EMPTY;
    try { draft = { ...EMPTY, ...JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? "{}") }; } catch { /* پیش‌نویس خراب */ }
    // تعداد انبار و ناوگان از پلن سفارشی، اگر کاربر قبلاً چیزی ننوشته
    if (custom) draft = { ...draft, warehouse_count: draft.warehouse_count || String(custom.warehouses), fleet_size: draft.fleet_size || String(custom.drivers) };
    return draft;
  });
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Schemas["OrganizationRequestSubmitted"] | null>(null);
  const stepContent = useRef<HTMLDivElement>(null);
  const previousStep = useRef(step);

  useEffect(() => { document.title = `درخواست دسترسی — ${BRAND.nameFa}`; }, []);
  useEffect(() => {
    if (!acceptingRequests) return;
    try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ ...form, company_fax: "" })); } catch { /* حالت خصوصی */ }
  }, [acceptingRequests, form]);
  useEffect(() => {
    if (step === previousStep.current) return;
    previousStep.current = step;
    stepContent.current?.focus();
  }, [step]);

  const set = (k: keyof FormState) => (e: { target: { value: string } }) => setForm(f => ({ ...f, [k]: e.target.value }));
  const pick = (k: keyof FormState, v: string) => setForm(f => ({ ...f, [k]: v }));
  const toggleFeature = (key: string) => setForm(f => ({
    ...f, requested_features: f.requested_features.includes(key) ? f.requested_features.filter(x => x !== key) : [...f.requested_features, key],
  }));

  const submit = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = { ...form };
      for (const k of DIGITS) body[k] = normalizeDigits(form[k].trim());
      if (!form.referral_source) body.referral_detail = null;
      const planNote = plan ? `پلن انتخابی: ${plan.name}` : custom ? `پلن سفارشی: ${customSummary(custom)}` : null;
      if (planNote) body.notes = [planNote, form.notes.trim()].filter(Boolean).join("\n");
      for (const [k, v] of Object.entries(body)) if (typeof v === "string" && v.trim() === "") body[k] = null;
      body.warehouse_count = form.warehouse_count === "" ? null : Number(normalizeDigits(form.warehouse_count));
      body.fleet_size = form.fleet_size === "" ? null : Number(normalizeDigits(form.fleet_size));
      return unwrap(api.POST("/organization-requests", { body: body as unknown as Body }));
    },
    onSuccess: result => { setDone(result); try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* */ } },
    onError: e => setError(errorMessage(e)),
  });

  function next(e: FormEvent) {
    e.preventDefault();
    if (!acceptingRequests) return;
    setError(null);
    if (step === 0 && (!form.business_type)) return setError("حوزه فعالیت را انتخاب کنید.");
    if (step === 1) {
      if (!form.employee_count || !form.monthly_order_volume) return setError("تعداد کارکنان و حجم سفارش ماهانه را انتخاب کنید.");
      if (form.requested_features.length === 0) return setError("حداقل یک بخش مورد نیاز را انتخاب کنید.");
    }
    if (step === 2 && form.referral_source === "other" && form.referral_detail.trim().length < 2) return setError("لطفاً بنویسید از کجا با ما آشنا شدید.");
    if (step < 2) setStep(step + 1);
    else submit.mutate();
  }

  return (
    <div className="min-h-svh bg-bg text-text">
      <PublicHeader />
      <main id="public-main" tabIndex={-1} className="mx-auto max-w-7xl px-4 pb-24 pt-28 sm:px-6">
        <div className="grid gap-10 lg:grid-cols-[minmax(0,4fr)_minmax(0,8fr)]">
          <aside className="lg:sticky lg:top-28 lg:h-fit">
            {acceptingRequests && <div className="eyebrow mb-4">درخواست دسترسی</div>}
            <h1 className="text-3xl font-black leading-tight tracking-tight sm:text-4xl">{acceptingRequests ? "فضای اختصاصی سازمانتان را درخواست کنید." : "درخواست دسترسی سازمان"}</h1>
            {acceptingRequests && <p className="mt-4 leading-8 text-text-2">پر کردن فرم حدود ۳ دقیقه طول می‌کشد. پس از بررسی، سازمان شما ساخته و اطلاعات ورود ادمین برایتان ارسال می‌شود.</p>}
            {acceptingRequests && !done && (
              <ol className="mt-8 space-y-1" data-testid="request-stepper">
                {STEPS.map((s, i) => (
                  <li key={s.title} aria-current={i === step ? "step" : undefined}
                    className={cn("flex items-center gap-3 rounded-2xl p-3 transition", i === step && "bg-surface shadow-[var(--shadow)]")}>
                    <span className={cn("grid size-10 place-items-center rounded-xl transition",
                      i < step ? "bg-brand text-brand-ink" : i === step ? "bg-brand-soft text-brand" : "bg-surface-2 text-muted")}>
                      {i < step ? <Check className="size-5" /> : <s.icon className="size-5" />}
                    </span>
                    <div><div className={cn("font-bold", i > step && "text-muted")}>{s.title}</div><div className="text-xs text-muted">{s.hint}</div></div>
                    <span className="ms-auto font-mono text-xs text-muted">0{i + 1}</span>
                  </li>
                ))}
              </ol>
            )}
          </aside>

          <div>
            {done ? <Success result={done} onAgain={acceptingRequests ? () => { setDone(null); setForm(EMPTY); setStep(0); } : undefined} /> : (
              <form id="request-form" onSubmit={next} className="card relative p-6 sm:p-8" data-testid="request-step" data-step={step}>
                {!isPending && !acceptingRequests && (
                  <p role="status" data-testid="request-paused" className="absolute inset-x-4 top-6 z-10 rounded-2xl border border-border bg-surface px-4 py-4 text-center font-bold shadow-[var(--shadow)] sm:inset-x-8">
                    {ORGANIZATION_REQUESTS_PAUSED_MESSAGE}
                  </p>
                )}
                <fieldset disabled={!acceptingRequests} ref={element => { if (element) element.inert = !acceptingRequests; }}
                  className={cn("min-w-0", !acceptingRequests && "opacity-50 grayscale")}>
                  {planLabel && (
                    <div className="mb-5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-brand-soft px-4 py-2.5 text-sm text-brand-strong" data-testid="request-plan">
                      <span>پلن انتخابی: <b>{planLabel}</b>{custom && <span className="mt-1 block text-xs leading-5">{customSummary(custom)}</span>}</span>
                      <Link to="/pricing" className="text-xs font-medium hover:underline">تغییر پلن</Link>
                    </div>
                  )}
                  <div className="mb-6 h-1 overflow-hidden rounded-full bg-surface-2">
                    <div className="h-full rounded-full bg-linear-to-l from-brand to-accent transition-all duration-500" style={{ width: `${((step + 1) / 3) * 100}%` }} />
                  </div>
                  {/* تله ربات — برای انسان دیده نمی‌شود */}
                  <input type="text" name="company_fax" tabIndex={-1} autoComplete="off" value={form.company_fax} onChange={set("company_fax")} className="sr-only" aria-hidden="true" />

                  <div key={step} ref={stepContent} tabIndex={-1} role="group" aria-label={STEPS[step].title} className="animate-rise scroll-mt-20">
                    {step === 0 && (
                      <div className="grid gap-5 sm:grid-cols-2">
                        <Field label="نام تجاری *"><Input required minLength={2} maxLength={200} value={form.name} onChange={set("name")} placeholder="مثلاً فروشگاه نمونه" data-testid="req-name" /></Field>
                        <Field label="نام ثبتی شرکت *"><Input required minLength={2} maxLength={200} value={form.legal_name} onChange={set("legal_name")} data-testid="req-legal-name" /></Field>
                        <Choice label="حوزه فعالیت *" className="sm:col-span-2" options={BUSINESS_TYPES} value={form.business_type} onPick={v => pick("business_type", v)} testId="req-business" />
                        <Field label="شناسه ملی *" hint="۱۱ رقم"><Input className="ltr" required inputMode="numeric" pattern="[0-9۰-۹]{11}" title={FORMAT_HINTS.nationalId} value={form.national_id} onChange={set("national_id")} data-testid="req-national-id" /></Field>
                        <Field label="کد اقتصادی" hint="اختیاری — ۱۱ تا ۱۴ رقم"><Input className="ltr" inputMode="numeric" pattern="[0-9۰-۹]{11,14}" title={FORMAT_HINTS.economicCode} value={form.economic_code} onChange={set("economic_code")} /></Field>
                        <Field label="استان *">
                          <Select required value={form.province} onChange={set("province")} data-testid="req-province">
                            <option value="">انتخاب کنید</option>{provinces.map(p => <option key={p} value={p}>{p}</option>)}
                          </Select>
                        </Field>
                        <Field label="شهر *"><CitySelect required province={form.province} value={form.city} onChange={v => pick("city", v)} testId="req-city" /></Field>
                        <Field label="نشانی *" className="sm:col-span-2"><Input required minLength={10} maxLength={500} value={form.address} onChange={set("address")} data-testid="req-address" /></Field>
                        <Field label="کد پستی" hint="اختیاری — ۱۰ رقم"><Input className="ltr" inputMode="numeric" pattern="[0-9۰-۹]{10}" title={FORMAT_HINTS.postalCode} value={form.postal_code} onChange={set("postal_code")} /></Field>
                        <Field label="وب‌سایت" hint="اختیاری"><Input className="ltr" value={form.website} onChange={set("website")} placeholder="example.ir" /></Field>
                      </div>
                    )}
                    {step === 1 && (
                      <div className="grid gap-6">
                        <Choice label="تعداد کارکنان *" options={EMPLOYEE_RANGES} value={form.employee_count} onPick={v => pick("employee_count", v)} testId="req-employees" />
                        <Choice label="حجم سفارش ماهانه *" options={ORDER_VOLUMES} value={form.monthly_order_volume} onPick={v => pick("monthly_order_volume", v)} testId="req-volume" />
                        <div className="grid gap-5 sm:grid-cols-2">
                          <Field label="تعداد انبار" hint="اختیاری"><Input type="number" min={0} max={10000} value={form.warehouse_count} onChange={set("warehouse_count")} /></Field>
                          <Field label="تعداد خودرو / راننده" hint="اختیاری"><Input type="number" min={0} max={100000} value={form.fleet_size} onChange={set("fleet_size")} /></Field>
                        </div>
                        <fieldset className="min-w-0">
                          <legend className="mb-2 text-sm font-medium text-text-2">بخش‌های مورد نیاز *</legend>
                          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                            {Object.entries(FEATURES).map(([key, label]) => {
                              const on = form.requested_features.includes(key);
                              return (
                                <button type="button" key={key} onClick={() => toggleFeature(key)} data-testid="req-feature" aria-pressed={on}
                                  className={cn("flex items-center gap-2 rounded-xl border px-3 py-3 text-sm transition",
                                    on ? "border-brand bg-brand-soft font-semibold text-brand-strong" : "border-border bg-surface text-text-2 hover:border-border-strong")}>
                                  <span className={cn("grid size-5 place-items-center rounded-md border transition", on ? "border-brand bg-brand text-brand-ink" : "border-border-strong")}>{on && <Check className="size-3.5" strokeWidth={3} />}</span>
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                        </fieldset>
                        <Field label="توضیحات" hint="اختیاری — نیاز خاص یا سؤالی که دارید"><Textarea rows={3} maxLength={2000} value={form.notes} onChange={set("notes")} /></Field>
                      </div>
                    )}
                    {step === 2 && (
                      <div className="grid gap-5 sm:grid-cols-2">
                        <Field label="نام و نام خانوادگی مسئول *" className="sm:col-span-2"><Input required minLength={2} maxLength={100} value={form.contact_name} onChange={set("contact_name")} data-testid="req-contact-name" /></Field>
                        <Field label="شماره همراه *" hint="مثل ۰۹۱۲۱۲۳۴۵۶۷"><Input className="ltr" required inputMode="tel" pattern="[0۰][9۹][0-9۰-۹]{9}" title={FORMAT_HINTS.mobile} value={form.contact_mobile} onChange={set("contact_mobile")} data-testid="req-mobile" /></Field>
                        <Field label="ایمیل *"><Input className="ltr" type="email" required value={form.contact_email} onChange={set("contact_email")} data-testid="req-email" /></Field>
                        <Field label="تلفن ثابت" hint="اختیاری"><Input className="ltr" inputMode="tel" value={form.phone} onChange={set("phone")} /></Field>
                        <div className="sm:col-span-2">
                          <Choice label={<>چطور با ما آشنا شدید؟ <span className="text-xs font-normal text-muted">(اختیاری — با انتخاب دوباره، پاسخ پاک می‌شود)</span></>}
                            options={REFERRAL_SOURCES} value={form.referral_source} testId="req-referral" clearable
                            onPick={v => setForm(f => ({ ...f, referral_source: v, referral_detail: v === f.referral_source ? f.referral_detail : "" }))} />
                          {(form.referral_source === "other" || form.referral_source === "referral") && (
                            <div className="mt-3 animate-rise">
                              <Field label={form.referral_source === "other" ? "از کجا با ما آشنا شدید؟ *" : "معرف شما"} hint={form.referral_source === "other" ? undefined : "اختیاری — نام شخص یا شرکت معرف"}>
                                <Input required={form.referral_source === "other"} minLength={form.referral_source === "other" ? 2 : undefined} maxLength={200}
                                  value={form.referral_detail} onChange={set("referral_detail")} data-testid="req-referral-detail"
                                  placeholder={form.referral_source === "other" ? "مثلاً پادکست، وبلاگ، آپارات، …" : "مثلاً شرکت نمونه"} />
                              </Field>
                            </div>
                          )}
                        </div>
                        <div className="rounded-2xl border border-border bg-surface-2 p-4 text-sm sm:col-span-2">
                          <div className="mb-2 font-bold">خلاصه</div>
                          <div className="grid gap-1.5 text-text-2 sm:grid-cols-2">
                            <span>{form.name || "—"} · {BUSINESS_TYPES[form.business_type] ?? "—"}</span>
                            <span>{form.province} / {form.city}</span>
                            <span>سفارش ماهانه: {ORDER_VOLUMES[form.monthly_order_volume] ?? "—"}</span>
                            <span>{form.requested_features.map(f => FEATURES[f]).join("، ")}</span>
                          </div>
                        </div>
                        <p className="text-xs leading-6 text-muted sm:col-span-2" data-testid="req-terms">
                          با ثبت درخواست، <Link to="/terms" target="_blank" className="font-medium text-brand hover:underline">قوانین و مقررات</Link> و <Link to="/privacy" target="_blank" className="font-medium text-brand hover:underline">سیاست حریم خصوصی</Link> {BRAND.nameFa} را می‌پذیرید.
                        </p>
                      </div>
                    )}
                  </div>

                  {error && <p role="alert" className="mt-6 rounded-xl bg-danger-soft px-4 py-3 text-sm text-danger" data-testid="request-error">{error}</p>}
                  <div className="mt-8 flex items-center justify-between gap-3 border-t border-border pt-6">
                    {step > 0 ? <Button type="button" variant="ghost" icon={<ArrowRight className="size-4" />} onClick={() => { setError(null); setStep(step - 1); }}>مرحله قبل</Button> : <span />}
                    <Button type="submit" size="lg" loading={submit.isPending} data-testid={step < 2 ? "request-next" : "request-submit"}>
                      {step < 2 ? <>مرحله بعد<ArrowLeft className="size-4" /></> : <>ثبت درخواست<ClipboardCheck className="size-4" /></>}
                    </Button>
                  </div>
                </fieldset>
              </form>
            )}
            <StatusLookup />
          </div>
        </div>
      </main>
      <PublicFooter />
    </div>
  );
}

function Choice({ label, options, value, onPick, className, testId, clearable = false }: {
  label: ReactNode; options: Record<string, string>; value: string; onPick: (v: string) => void; className?: string; testId?: string;
  /** انتخاب دوبارهٔ همان گزینه، پاسخ اختیاری را پاک می‌کند. */
  clearable?: boolean;
}) {
  const group = useId();
  return (
    <fieldset className={cn("min-w-0", className)} data-testid={testId}>
      <legend className="mb-2 text-sm font-medium text-text-2">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {Object.entries(options).map(([key, text]) => {
          const selected = value === key;
          const optionClass = cn("rounded-xl border px-3.5 py-2 text-sm transition",
            selected ? "border-brand bg-brand text-brand-ink" : "border-border bg-surface text-text-2 hover:border-border-strong hover:text-text");
          return clearable ? (
            <button type="button" key={key} aria-pressed={selected} data-value={key} className={optionClass} onClick={() => onPick(selected ? "" : key)}>
              {text}
            </button>
          ) : (
            <label key={key} data-value={key} className="relative cursor-pointer">
              <input type="radio" name={group} value={key} checked={selected} onChange={() => onPick(key)} className="peer sr-only" />
              <span className={cn("block peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-brand", optionClass)}>
                {text}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function Success({ result, onAgain }: { result: Schemas["OrganizationRequestSubmitted"]; onAgain?: () => void }) {
  const [copied, setCopied] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return (
    <div className="card overflow-hidden" data-testid="request-success">
      <div className="bg-linear-to-l from-brand to-brand-strong p-8 text-brand-ink">
        <div className="grid size-14 animate-rise place-items-center rounded-2xl bg-white/20"><Check className="size-7" strokeWidth={3} /></div>
        <h2 ref={heading} tabIndex={-1} className="mt-5 scroll-mt-20 text-2xl font-black">درخواست شما ثبت شد</h2>
        <p className="mt-2 opacity-90">{result.message}</p>
      </div>
      <div className="p-8">
        <div className="text-sm text-muted">کد پیگیری — آن را نگه دارید</div>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <span className="rounded-xl border border-dashed border-border-strong bg-surface-2 px-4 py-2 font-mono text-2xl font-bold tracking-wider ltr" data-testid="request-tracking-code">{result.tracking_code}</span>
          <Button variant="secondary" icon={copied ? <Check className="size-4" /> : <Copy className="size-4" />}
            onClick={() => navigator.clipboard?.writeText(result.tracking_code).then(() => setCopied(true))}>{copied ? "کپی شد" : "کپی"}</Button>
        </div>
        <div className="mt-8 flex flex-wrap gap-3">
          <Link to="/" className={buttonClass("secondary")}>بازگشت به صفحه اصلی</Link>
          <Button variant="ghost" disabled={!onAgain} onClick={onAgain}>ثبت درخواست دیگر</Button>
        </div>
      </div>
    </div>
  );
}

function StatusLookup() {
  const { hash, key } = useLocation();
  const section = useRef<HTMLElement>(null);
  const [code, setCode] = useState("");
  const lookup = useMutation({
    mutationFn: (c: string) => unwrap(api.GET("/organization-requests/status/{tracking_code}", { params: { path: { tracking_code: c } } })),
  });
  const status = lookup.data && REQUEST_STATUS[lookup.data.status];

  useEffect(() => {
    const target = section.current;
    if (hash !== "#status" || !target) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ behavior: "instant" });
  }, [hash, key]);

  return (
    <section id="status" ref={section} tabIndex={-1} aria-labelledby="request-status-title" className="card mt-8 scroll-mt-20! p-6 sm:p-8">
      <h2 id="request-status-title" className="flex items-center gap-2 text-lg font-bold"><Search aria-hidden className="size-5 text-brand" />پیگیری درخواست</h2>
      <p id="status-code-hint" className="mt-1 text-sm text-muted">کد پیگیری‌ای را که پس از ثبت گرفتید وارد کنید.</p>
      <form aria-labelledby="request-status-title" className="mt-4 grid max-w-md items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto]"
        onSubmit={e => {
          e.preventDefault();
          const submittedCode = latinDigits(code.trim()).toUpperCase();
          if (submittedCode && !lookup.isPending) lookup.mutate(submittedCode);
        }}>
        <Field label="کد پیگیری درخواست">
          <Input dir="ltr" required autoCapitalize="characters" spellCheck={false} aria-describedby="status-code-hint"
            className="font-mono text-base focus-visible:ring-2 focus-visible:ring-brand" placeholder="REQ-..." value={code}
            onChange={e => setCode(e.target.value)} data-testid="status-code" />
        </Field>
        <Button type="submit" variant="soft" aria-disabled={lookup.isPending || undefined}>پیگیری</Button>
      </form>
      <div role="status" aria-atomic="true">
        {lookup.isPending ? (
          <p className="mt-4 text-sm text-muted">در حال پیگیری درخواست…</p>
        ) : lookup.error ? (
          <p className="mt-4 text-sm text-danger" data-testid="status-error">{errorMessage(lookup.error)}</p>
        ) : lookup.data && <span className="sr-only">وضعیت درخواست: {status?.label ?? lookup.data.status}</span>}
      </div>
      {lookup.data && (
        <div className="mt-5 grid animate-rise gap-3 rounded-2xl border border-border bg-surface-2 p-5 text-sm sm:grid-cols-2" data-testid="status-result">
          <div><span className="text-muted">سازمان: </span><b>{lookup.data.name}</b></div>
          <div><span className="text-muted">وضعیت: </span><Badge tone={status?.tone ?? "muted"} dot>{status?.label ?? lookup.data.status}</Badge></div>
          <div><span className="text-muted">تاریخ ثبت: </span>{faDate(lookup.data.created_at)}</div>
          {lookup.data.reviewed_at && <div><span className="text-muted">تاریخ بررسی: </span>{faDate(lookup.data.reviewed_at)}</div>}
          {lookup.data.rejection_reason && <div className="text-danger sm:col-span-2">دلیل: {lookup.data.rejection_reason}</div>}
        </div>
      )}
    </section>
  );
}
