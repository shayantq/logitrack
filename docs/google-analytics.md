# راهنمای Google Analytics 4 پسینه

## وضعیت و معماری

پسینه یک برنامهٔ React و TypeScript است که خروجی Vite را از FastAPI سرو می‌کند. پراکسی فعال سرور Caddy است و سیاست امنیت محتوا در FastAPI ساخته می‌شود. در ممیزی دامنهٔ زنده، HTTP با ۳۰۸ به HTTPS و `https://www.passineh.ir` با ۳۰۱ به `https://passineh.ir` رفت. مسیر و query در هدایت حفظ شدند. بازیابی نشست در مسیرهای پنل انجام می‌شود و دسترسی نقش‌ها و جداسازی دادهٔ سازمان‌ها در برنامه و لایهٔ داده اعمال می‌شود.

هدف این اتصال، سنجش بازدید، تعامل و مبدأ ورود به صفحات بازاریابی است. Prometheus و Grafana همچنان برای سلامت، خطای API، تأخیر، صف و زیرساخت استفاده می‌شوند. گزارش‌ها و داده‌های عملیاتی داخل پسینه در همان جریان فعلی پردازش می‌شوند.

| تنظیم | مقدار |
|---|---|
| وب‌سایت | `https://passineh.ir` |
| جریان وب | `Pasineh Web` |
| Measurement ID | `G-R8B7YR767C` |
| Stream ID | `16472211660` |
| اتصال | مستقیم و غیرهم‌زمان با `gtag.js` |
| وضعیت پیش‌فرض | `VITE_GA_ENABLED=false` |
| گزینهٔ فعال‌سازی | `VITE_GA_ENABLED=true` همراه شناسهٔ معتبر در زمان بیلد |

شناسهٔ اندازه‌گیری عمومی است. تنظیمات CI و Docker فقط همین شناسه و پرچم قابلیت را به Vite می‌دهند. فایل‌های فرانت‌اند و سیاست پاسخ FastAPI با همین دو مقدار از یک ایمیج می‌آیند. در داشبورد گوگل، جریان وب مقصد کافی است. این انتشار به کانتینر GTM، کلید Measurement Protocol یا سرویس و جدول تحلیلی جدید احتیاج ندارد.

### محدودهٔ صفحات

- مسیرهای قابل اندازه‌گیری شامل `/`، `/features`، `/pricing`، `/about`، `/solutions`، `/industries`، `/integrations`، `/security`، `/guide` و `/faq` هستند. مسیرها و عنوان‌های ثابت در `frontend/site-metadata.json` تعریف شده‌اند.
- محدودهٔ عملیاتی شامل همهٔ `/app` و `/app/*`، ورود، بازیابی، پنل پلتفرم و سازمان، انبار، راننده، دمو با توکن، سفارش و گزارش‌ها است. `/request`، `/track`، `/track/*`، `/join/*`، `/rate/*`، `/support/*`، `/privacy`، `/terms` و APIها نیز بیرون از محدودهٔ جمع‌آوری هستند.
- FastAPI نوع سند را در HTML مشخص می‌کند. React Router برای گذر از محدودهٔ بازاریابی به سند کاربردی یا برعکس، یک سند تازه از سرور می‌گیرد. جا‌به‌جایی بین صفحات بازاریابی داخل SPA می‌ماند. سند عملیاتی اجازهٔ اجرای دامنهٔ اسکریپت گوگل را در CSP ندارد.
- در کد مرورگر، فعال‌سازی به خروجی production Vite، نوع سند بازاریابی، مسیر مجاز و مبدأ دقیق HTTPS وابسته است. FastAPI نیز `APP_ENV=production`، HTTPS روی مبدأ اصلی با پورت استاندارد، مقدار `true` و قالب `G-` با ده حرف بزرگ یا رقم را بررسی می‌کند. سرور محلی، preview و دامنه‌های دیگر بیرون از محدوده هستند.

### رضایت، عملکرد و خطا

پنجرهٔ فارسی و راست‌به‌چپ روی صفحات بازاریابی، دکمه‌های «پذیرش» و «رد کردن» را با اندازه و ظاهر هم‌ارزش نشان می‌دهد. کاربر می‌تواند مستقیم کارش را در سایت ادامه دهد. انتخاب در `localStorage` با کلید `pasineh.analytics.consent.v1` برای همان مرورگر و دامنه ذخیره می‌شود. تنظیمات از فوتر و بخش «کوکی و ذخیره در مرورگر» صفحهٔ حریم خصوصی در دسترس است. علامت‌های GPC و DNT بر پذیرش ذخیره‌شده مقدم‌اند.

پس از پذیرش ذخیره‌شده، کد تحلیلی به‌صورت lazy و تگ Google به‌صورت async بارگیری می‌شوند. پیش از پذیرش، مرورگر حتی برای بارگیری تگ یا ping رضایت به Google درخواست نمی‌زند. بعد از رد یا لغو، ارسال متوقف می‌شود، کوکی‌های تحلیلی همین اتصال با پیشوند `pasineh_ga4_` پاک می‌شوند و سندی که تگ فعال دارد دوباره بارگیری می‌شود. لغو در تب‌های باز همان دامنه نیز اعمال می‌شود. داده‌ای که پیش‌تر در GA4 ثبت شده تابع سیاست نگه‌داری آن Property است. [کنترل حریم خصوصی تگ گوگل](https://developers.google.com/tag-platform/security/guides/privacy)

هر سند یک تگ دارد. بارگیری حداکثر ۱۰ ثانیه فرصت دارد و صف انتظار به ۵۰ رویداد محدود است. خطا، قطع شبکه یا مسدود شدن تگ مانع نمایش صفحه و ناوبری نمی‌شود. گزارش برای دستگاه‌هایی که رضایت نمی‌دهند، کنترل حریم خصوصی دارند یا به دامنه‌های Google دسترسی ندارند نمونه‌گیری محدودی خواهد داشت. رفتار اتصال در شبکه‌های ایران به دسترسی همان مرورگر بستگی دارد.

### داده‌های مجاز و CSP

- `page_location` از مبدأ ثابت، مسیر عمومی و UTMهای تأییدشده ساخته می‌شود. `page_path` و `page_title` از فهرست ثابت می‌آیند. fragment به گوگل ارسال نمی‌شود. پیش از بارگیری تگ، query و fragment ناشناخته از نشانی سند بازاریابی نیز حذف می‌شوند. لنگرهای واقعی صفحه مانند `/#product` برای ناوبری مرورگر حفظ می‌شوند.
- `page_referrer` برای ارجاع داخلی به یک مسیر بازاریابی ثابت محدود است. ارجاع خارجی برای موتور جست‌وجو یا شبکهٔ اجتماعی شناخته‌شده فقط مبدأ را نگه می‌دارد. مسیر، query، fragment و مبدأ ناشناخته کنار گذاشته می‌شوند. برای افزودن یک همکار بازاریابی، نام میزبان عمومی دقیق او را در `frontend/src/analytics/config.ts` بررسی و ثبت کنید.
- کاتالوگ ثابت رویداد و پارامتر هر رویداد مشخص است. برنامه شناسهٔ کاربر یا نشست پسینه، شناسهٔ سازمان یا انبار، نام و اطلاعات تماس، فیلد فرم، رمز، توکن، کد پیگیری، جزئیات سفارش و موجودی، مبلغ یا GPS را به تگ نمی‌دهد. `link_url` در رویدادهای این نسخه وجود ندارد. GA4 بعد از رضایت از کوکی آماری میزبان با عمر حداکثر ۹۰ روز برای شناخت مرورگر و نشست‌های آماری استفاده می‌کند. اطلاعات کلی فناوری و منطقه را GA4 از اتصال مرورگر به دست می‌آورد. [پارامترهای پیکربندی GA4](https://developers.google.com/analytics/devguides/collection/ga4/reference/config)
- روی سندهای محدوده‌بندی‌شده `Referrer-Policy: strict-origin` و متای همسان اعمال می‌شوند. مرورگر در هدر ارجاع حداکثر مبدأ عمومی را می‌فرستد و هدر `Origin` لازم برای کنترل امنیتی بازیابی نشست حفظ می‌شود. تگ با سیاست `no-referrer` درخواست می‌شود. آمار ارجاع بر پایهٔ مقدار پالایش‌شده در payload به GA4 می‌رسد.

| دستور CSP | مبدأهای اضافه‌شده فقط به سند بازاریابی فعال |
|---|---|
| `script-src` | `https://www.googletagmanager.com` برای دریافت `gtag.js` |
| `connect-src` | `https://www.googletagmanager.com`، `https://www.google-analytics.com` و `https://region1.google-analytics.com`. دو مسیر هم‌مبدأ `/organization-requests/form-options` و `/auth/logout` برای نمایش وضعیت ثبت‌نام و تکمیل خروج مجازند. |
| `img-src` | `https://www.google-analytics.com` و `https://region1.google-analytics.com` |

مجوزها میزبان صریح دارند. CSP سند بازاریابی API حساب و عملیات را از `connect-src` حذف می‌کند و frame و worker را در همان سند می‌بندد. هش اسکریپت تم، محدودیت اسکریپت درون‌خطی و سیاست پنل و API در FastAPI برقرارند. اجرای Google tag در مبدأ سند عمومی به اعتماد به ناشر تگ و تنظیمات Property وابسته است. [راهنمای CSP تگ گوگل](https://developers.google.com/tag-platform/security/guides/csp)

## کاتالوگ رویداد

بازدید صفحه به‌صورت دستی ثبت می‌شود. `send_page_view` غیرفعال است و Enhanced Measurement در جریان وب نیز باید خاموش بماند. تغییر لنگر یا query به تنهایی بازدید تازه نمی‌سازد. ورود دوباره به مسیر از مسیری دیگر یا reload کامل یک بازدید است. React StrictMode بارگیری تگ یا بازدید را تکرار نمی‌کند. رویدادهای پایهٔ خود GA4 مثل `session_start` و `first_visit` را Google برای گزارش‌های استاندارد پردازش می‌کند. [ثبت دستی page view](https://developers.google.com/analytics/devguides/collection/ga4/views)

| رویداد | زمان ثبت | پارامتر اختصاصی |
|---|---|---|
| `page_view` | ورود به هر مسیر مجاز | — |
| `pricing_view` | بازدید از تعرفه | — |
| `feature_view` | بازدید از نمای کلی امکانات در `/features` | `feature_id=overview` |
| `cta_click` | کلیک روی تعرفه در هروی اصلی یا لینک شروع در صورت فعال بودن ثبت‌نام | `cta_id=pricing\|request_access` |
| `contact_click` | کلیک روی راه تماس عمومی تنظیم‌شده | `contact_channel=phone\|email` |
| `navigation_click` | کلیک روی مقصد بازاریابی در منوی عمومی یا فوتر | `destination` از مسیر و لنگرهای مجاز |
| `faq_expand` | باز شدن یک پاسخ در خانه، FAQ یا تعرفه | `faq_id` ثابت برای سؤال |
| `scroll_depth` | عبور از ۲۵، ۵۰، ۷۵ یا ۹۰ درصد ارتفاع قابل اسکرول | `scroll_percent` عددی |
| `engagement_milestone` | ۱۵ یا ۴۵ ثانیه در صفحهٔ قابل مشاهده و دارای فوکوس، پس از تعامل در ۳۰ ثانیهٔ اخیر | `active_seconds` عددی |

برای هر بازدید، یک رویداد در هر آستانه و یک ثبت برای بازشدن هر سؤال انجام می‌شود. تکرار سریع همان کلیک ظرف ۷۵۰ میلی‌ثانیه ثبت دوباره ندارد. CTA و تلفن یا ایمیل، سیگنال قصد تماس‌اند. سایت فعلی فرم عمومی دمو یا تماس واجد شرایط و لینک خروجی بازاریابی تأییدشده ندارد. فرم `/request` فرایند ثبت سازمان است. `demo_request_click`، `generate_lead`، `form_start`، `form_submit_success` و `outbound_click` در این نسخه ثبت نمی‌شوند. موفقیت و خطای ثبت سازمان هر دو خارج از GA4 هستند.

## کمپین‌ها و گزارش جذب

هر پارامتر باید فقط یک بار در URL آمده باشد، بین ۱ تا ۶۰ نویسهٔ ASCII کوچک با عدد، خط فاصله یا زیرخط داشته باشد و با فهرست همان کلید منطبق باشد. مقدارهای ناشناخته و کلیدهای اضافی حذف می‌شوند. مقصد نمونه با مقدارهای موجود `https://passineh.ir/pricing?utm_source=newsletter&utm_medium=email` است.

| ورودی URL | فیلد Google | تعریف |
|---|---|---|
| `utm_source` | `campaign_source` | مبدأ عمومی بازدید مانند `newsletter` یا `linkedin` |
| `utm_medium` | `campaign_medium` | کانال مانند `email`، `organic` یا `paid-social` |
| `utm_campaign` | `campaign_name` | نام کوتاه کمپین منتشرشده |
| `utm_content` | `campaign_content` | کد خلاقه یا جایگاه لینک |
| `utm_term` | `campaign_term` | کلمهٔ کلیدی از پیش تأییدشدهٔ کمپین |
| `utm_id` | `campaign_id` | شناسهٔ عمومی کمپین |

فهرست‌های چهار کلید آخر فعلاً خالی‌اند. قبل از انتشار هر کمپین، مقدار عمومی آن را در `analyticsCampaignValues` اضافه و دوباره بیلد کنید. برای این فهرست، نام مشتری، شناسهٔ سازمان، متن جست‌وجوی کاربر و توکن تبلیغاتی انتخاب نکنید. دادهٔ مبدأ ورود در رفت‌وآمد SPA همان سند حفظ می‌شود. GA4 مبدأ اولین جذب کاربر و مبدأ نشست جاری را در گزارش‌های جداگانه محاسبه می‌کند. [تفاوت User acquisition و Traffic acquisition](https://support.google.com/analytics/answer/14731736)

## تنظیمات دستی در GA4

برای تنظیم Property و جریان وب با دسترسی Editor یا بالاتر وارد Google Analytics شوید.

1. در `Admin → Data collection and modification → Data streams → Pasineh Web`، URL جریان، Stream ID و Measurement ID را با جدول بالا تطبیق دهید. در همین صفحه `Enhanced measurement` را خاموش بگذارید. [Enhanced measurement](https://support.google.com/analytics/answer/9216061)
2. در `Events → Redact data` همان جریان، `Redact email addresses` روشن و `Redact URL query parameters` مطابق تنظیم فعلی خاموش بماند. پالایش ناشناخته‌ها در خود برنامه انجام می‌شود. [Data redaction](https://support.google.com/analytics/answer/13544947)
3. در `Admin → Data collection and modification → Data collection`، `Google signals data collection` و `User-provided data collection` را خاموش کنید. `Ads personalization` را برای همهٔ مناطق غیرفعال کنید. در تنظیمات Google tag، مقصدهای متصل را با جریان `Pasineh Web` تطبیق دهید و اتصال تبلیغاتی و سنجش بین‌دامنه‌ای را غیرفعال نگه دارید. کد هم `ad_storage`، `ad_user_data` و `ad_personalization` را denied و Google Signals را غیرفعال تنظیم می‌کند. [تنظیم Signals](https://support.google.com/analytics/answer/9445345) · [دادهٔ ارائه‌شدهٔ کاربر](https://support.google.com/analytics/answer/14077171) · [کنترل‌های حریم خصوصی GA](https://support.google.com/analytics/answer/9019185)
4. از `Admin → Data collection and modification → Data retention` مدت نگه‌داری دادهٔ سطح رویداد برای Explore را با سیاست سازمان تطبیق دهید. این تنظیم مستقل از عمر ۹۰روزهٔ کوکی در مرورگر است. [Data retention](https://support.google.com/analytics/answer/7667196)
5. اگر گزارش جزئیات دستگاه و منطقه لازم است، تنظیم `Granular location and device data collection` را در `Data collection` با سیاست Property تطبیق دهید. اطلاعات جغرافیایی GA تقریبی و تابع پوشش داده و تنظیمات گوگل است. [جزئیات منطقه و دستگاه](https://support.google.com/analytics/answer/12002752)

### مسیر گزارش‌ها

برای بازهٔ روزانه، هفتگی یا ماهانه ابتدا بازهٔ تاریخ را از بالای گزارش انتخاب کنید. اگر مجموعهٔ `Life cycle` در فهرست دیده نمی‌شود، نام انگلیسی گزارش را جست‌وجو کنید یا از Editor بخواهید مجموعه را در `Reports → Library` منتشر کند. [مجموعهٔ Life cycle](https://support.google.com/analytics/answer/12924233)

| نیاز | مسیر و معیار |
|---|---|
| بازدیدکننده و نشست | `Reports → Life cycle → Acquisition → Overview` برای Active users و New users. در `Traffic acquisition` ستون Sessions و Active users را ببینید. برای Total users، بازگشتی‌ها و روند روز، هفته یا ماه از `Explore → Free form` با معیارهای Total users، Active users، New users و Returning users و بُعد Date، Week یا Month استفاده کنید. |
| منابع ورودی | `Reports → Life cycle → Acquisition → Traffic acquisition` و بُعد `Session source / medium`، `Session campaign` یا `Session default channel group` برای Direct، Organic Search، Referral و Social. در `User acquisition` بعدهای `First user source / medium` و `First user campaign` را برای اولین جذب ببینید. |
| صفحه و تعامل | `Reports → Life cycle → Engagement → Pages and screens` برای Views و Average engagement time. در `Events` رویدادهای اختصاصی پسینه را پیدا کنید. |
| جغرافیا | `Reports → User → User attributes → Demographic details` و سپس Country یا Region. |
| دستگاه و مرورگر | `Reports → User → Tech → Tech details` و سپس Device category، Browser یا Operating system. |
| نرخ سرنخ | بعد از وجود فرم عمومی واجد شرایط، `Session key event rate` را با انتخاب `generate_lead` در Traffic acquisition ببینید. در انتشار فعلی این نرخ داده‌ای ندارد. |

[Acquisition overview](https://support.google.com/analytics/answer/13410671) · [Traffic acquisition](https://support.google.com/analytics/answer/12923437) · [Pages and screens](https://support.google.com/analytics/answer/12926732) · [User collection](https://support.google.com/analytics/answer/12925132)

برای بررسی پارامترهای اختصاصی در گزارش‌های معمول، در `Admin → Data display → Custom definitions → Create custom dimension` بُعد Event برای پارامتر موردنیاز، مانند `cta_id`، `contact_channel` یا `destination` بسازید. برای پارامترهای عددی همان بخش امکان تعریف Custom metric دارد. تا ثبت رویداد و پردازش گزارش فاصله وجود دارد.

### Key event

وقتی رویداد موفقیت یک فرم عمومی دمو یا تماس با تأیید سمت سرور و بدون دادهٔ فرم پیاده شد، از `Admin → Data display → Events` گزینهٔ ستاره یا `Mark as key event` را برای `generate_lead` فعال کنید. در نسخهٔ فعلی برای ارزیابی علاقه به تماس و شروع، تعداد `cta_click` و `contact_click` را در گزارش Events ببینید. [Mark events as key events](https://support.google.com/analytics/answer/13128484)

### بررسی زنده پس از انتشار

1. در یک پروفایل تازه DevTools → Network را باز و `Preserve log` را روشن کنید. `gtag/js` و `collect` را فیلتر کنید. پیش از پذیرش، بعد از رد و پس از reload با رضایت ردشده باید هر دو خالی بمانند. پس از پذیرش، یک بار بارگیری تگ با `G-R8B7YR767C` و برای هر مسیر یک `page_view` بررسی کنید. خانه، تعرفه و Back مرورگر برای این بررسی کافی‌اند. تغییر لنگر در همان مسیر بازدید تازه ندارد.
2. به `Reports → Realtime` بروید و کارت‌های Views by page title و Event count by event name را بررسی کنید. صفحهٔ اصلی و سپس تعرفه را در همان تب باز کنید تا `page_view` و `pricing_view` را ببینید. [Realtime](https://support.google.com/analytics/answer/9271392)
3. در Google Tag Assistant گزینهٔ `Add domain` یا `Connect` را بزنید و `https://passineh.ir` را وارد کنید. در مرورگر آزمایشی رضایت بدهید و دستورهای Config و Event مربوط به Measurement ID را بررسی کنید. اگر پالایش URL یا بارگیری دیرهنگام مانع اتصال شد، از افزونهٔ Chrome مربوط به Tag Assistant، `Retry` و در صورت نیاز گزینهٔ `Include debug signal in the URL` در حالت خاموش استفاده کنید. برای مشاهدهٔ رویدادهای آن مرورگر از `Admin → Data display → DebugView → Debug device` استفاده کنید. با پایان تست، ارتباط Tag Assistant را قطع کنید. کد پسینه debug mode سراسری ندارد. اگر Developer traffic filter فعال باشد، ترافیک اشکال‌زدایی ممکن است در گزارش‌های معمول دیده نشود. [باز کردن Tag Assistant](https://tagassistant.google.com/) · [راهنمای اتصال](https://support.google.com/tagmanager/answer/10039345) · [DebugView](https://support.google.com/analytics/answer/7201382)
4. در Network ابتدا Query String Parameters و بعد Payload را در درخواست جمع‌آوری بررسی کنید. `tid` باید Measurement ID باشد. `en` نام رویداد، `dl` مکان صفحه و `dr` ارجاع را نشان می‌دهند. از نشانی ساختگی `/pricing?utm_source=newsletter&utm_medium=email&probe=sample#sample` استفاده کنید و فقط UTMهای تأییدشده را در مکان صفحه ببینید. در DebugView هم `page_location`، `page_title`، `page_referrer` و پارامتر اختصاصی رویداد را مقایسه کنید.
5. با یک حساب آزمایشی تأییدشده، از صفحهٔ عمومی به پنل بروید و بازگشت را بررسی کنید. در مسیرهای ورود، پنل، ثبت درخواست سازمان و پیگیری، سند تازه و نبود درخواست Google را بررسی کنید. برای این مرحله باز کردن صفحه کافی است. سپس از حریم خصوصی رضایت را لغو کنید، در تب باز بازاریابی یک مسیر دیگر را باز کنید و در Network توقف ارسال و در Application حذف کوکی‌های `pasineh_ga4_` را ببینید.

## اجرای محلی تست

همان محیط اصلی پسینه روی `localhost:8001` با تنظیم پیش‌فرض تحلیل خاموش قابل استفاده است. برای تست خود اتصال، Playwright سند و CSP واقعی FastAPI را با مبدأ مجازی تولید می‌کند. تگ و مقصد جمع‌آوری در مرورگر شبیه‌سازی می‌شوند و تست payload درخواست شبکه را بررسی می‌کند. در CI مقدار `G-TEST123456` و کانتینر بدون شبکه استفاده می‌شوند. در ممیزی بیلد واقعی، `PASINEH_ANALYTICS_AUDIT_ID=G-R8B7YR767C` شناسهٔ مورد انتظار را به همان رانر رهگیری‌شده می‌دهد. این تست‌ها به Property واقعی داده نمی‌فرستند.

دستور زیر از ریشهٔ مخزن در Git Bash ویندوز، با محیط Python فعلی پروژه و Chrome نصب‌شده قابل اجراست.

```bash
npm --prefix frontend ci --no-audit --no-fund
npm --prefix tests/ui ci --no-audit --no-fund
VITE_GA_ENABLED=true VITE_GA_MEASUREMENT_ID=G-TEST123456 \
  npm --prefix frontend run build -- --outDir dist/ga-test
.venv/Scripts/python.exe -m tests.ui.render_analytics_documents \
  < frontend/dist/ga-test/index.html > frontend/dist/ga-test/documents.json
PASINEH_TEST_CHROME='C:/Program Files/Google/Chrome/Application/chrome.exe' \
  node tests/ui/analytics.mjs frontend/dist/ga-test
```

تنظیمات زندهٔ Property، اتصال تگ Google در شبکهٔ کاربران و دریافت واقعی در Realtime و DebugView پس از فعال‌سازی باید با مراحل بالا بررسی شوند. آمار پذیرفته‌شدهٔ GA4 تنها بخشی از بازدیدهای عمومی را پوشش می‌دهد.

### نتیجهٔ اعتبارسنجی محلی

- بررسی TypeScript، بیلد production در هر دو حالت، Ruff و اعتبارسنجی YAML و ورودی‌های Compose موفق بودند. قطعهٔ محلی GA4 که پس از رضایت بارگیری می‌شود حدود ۲٫۵ کیلوبایت gzip است.
- مجموعهٔ واحد، API و یکپارچگی `894 passed, 1 skipped` بود. تست توقف worker به pool نوع prefork نیاز دارد و روی ویندوز اجرا نشد.
- در ممیزی نهایی پس از محدودسازی CSP، هر ۳۳ تست API مربوط به فراداده، کش و امنیت پاسخ پاس شدند.
- هر ۲۰ سناریوی GA4 با بیلد دارای شناسهٔ production و تگ شبیه‌سازی‌شده گذشت. تست‌ها شامل رضایت و لغو در چند تب، CSP، payload، بازگشت از پنل با نشست آزمایشی، هدر `Origin` بازیابی نشست، دو نتیجهٔ فرم ثبت سازمان و اختلال شبکه‌اند.
- بررسی زندهٔ Property و عملکرد تگ Google به تست پس از استقرار وابسته است. درخواست عادی دریافت `gtag.js` از شبکهٔ فعلی در ممیزی به خطای TLS رسید. ادامهٔ ناوبری هنگام مسدود شدن تگ در مرورگر تأیید شد.

## انتشار دستی و برگشت

تغییرات را از یک commit بازبینی‌شده با اجرای سبز GitHub Actions منتشر کنید. در صورت استفاده از push مستقیم به `main` برای بررسی، عبارت `[ci only]` در پیام commit از اجرای Deploy جلوگیری می‌کند. مسیر دستی زیر از محیط فعلی Docker Desktop و دستور انتشار موجود برای پروژهٔ `logitrack` در `/opt/logitrack` استفاده می‌کند. Caddy با تنظیم فعال سرور حفظ می‌شود. [Runbook انتشار](runbooks.md#انتشار-ایمیج-و-برگشت-نسخه)

۱. در Git Bash روی سیستم سازنده، `COMMIT_SHA` را با SHA کامل commit سبزشده جایگزین کنید. پرچم و شناسه در خود ایمیج ثبت می‌شوند. تغییر `.env` سرویس در زمان اجرا به‌تنهایی بیلد Vite را به‌روز نمی‌کند.

```bash
set -euo pipefail
commit=COMMIT_SHA
test "$(git rev-parse "$commit^{commit}")" = "$commit"
tag="pasineh-app:ga4-${commit:0:12}"
git archive --format=tar "$commit" | docker --context desktop-linux build \
  --platform linux/amd64 --provenance=false \
  --build-arg VITE_GA_ENABLED=true \
  --build-arg VITE_GA_MEASUREMENT_ID=G-R8B7YR767C \
  --label "org.opencontainers.image.revision=$commit" \
  --tag "$tag" -
docker --context desktop-linux image save "$tag" | gzip -3 | \
  ssh ats-server 'bash -o pipefail -c "gzip -dc | docker load"'
```

۲. پس از تأیید انتشار، با `ssh ats-server` وارد سرور شوید. در ممیزی خواندنی، استک `logitrack` در `/opt/logitrack`، Caddy 2.11.7، وب روی `127.0.0.1:8001` و `APP_ENV=production` تأیید شدند. `Caddyfile` و `docker-compose.prod.yml` تغییرهای ویژهٔ سرور دارند. وضعیت Git را مرور کنید و در صورت هر تعارض انتشار را متوقف کنید. `COMMIT_SHA` همان SHA مرحلهٔ قبل است.

```bash
set -euo pipefail
cd /opt/logitrack
commit=COMMIT_SHA
git status --short --branch
git fetch --no-tags origin main
git merge --ff-only "$commit"
test "$(git rev-parse HEAD)" = "$commit"
tag="pasineh-app:ga4-${commit:0:12}"
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$tag")" = "$commit"
image_id="$(docker image inspect --format '{{.Id}}' "$tag")"
web_id="$(docker ps -q --filter label=com.docker.compose.project=logitrack --filter label=com.docker.compose.service=web)"
test -n "$web_id"
previous_image_id="$(docker inspect --format '{{.Image}}' "$web_id")"
printf 'Previous image: %s\n' "$previous_image_id"
python3 scripts/release.py --production --project logitrack \
  --health-url http://127.0.0.1:8001/health apply "$image_id"
curl -fsS http://127.0.0.1:8001/health
curl -fsS -D - -o /dev/null https://passineh.ir/pricing
curl -fsS -D - -o /dev/null https://passineh.ir/app/login
```

اسکریپت انتشار یک بکاپ رمزگذاری‌شده می‌گیرد و نقش دیتابیس، وضعیت نسخهٔ Alembic، سلامت وب و صف را بررسی می‌کند. GA4 مایگریشن تازه ندارد. اگر انتشار از مسیر Compose یا workflow دیگری انجام شود، همین پرچم و Measurement ID باید به `docker build` برسند. workflow متغیرهای GitHub Repository Variables با این دو نام را می‌خواند.

اگر بعد از انتشار نیاز به برگشت بود، اسکریپت وضعیت را از `.pasineh-release/logitrack/state.json` می‌خواند، ایمیج قبلی را بازمی‌گرداند و بررسی سلامت وب و صف را انجام می‌دهد. سپس پاسخ دامنهٔ عمومی و توقف بارگیری تگ را در یک سند تازه کنترل کنید.

```bash
cd /opt/logitrack
python3 scripts/release.py --production --project logitrack \
  --health-url http://127.0.0.1:8001/health rollback
curl -fsS http://127.0.0.1:8001/health
curl -fsS -D - -o /dev/null https://passineh.ir/pricing
```

برای حفظ کد و خاموش کردن جمع‌آوری، همان commit را با `--build-arg VITE_GA_ENABLED=false` و یک tag تازه بسازید و با شناسهٔ همان ایمیج منتشر کنید. برگشت یا غیرفعال‌سازی از سند تازه اعمال می‌شود. برای تب بازِ دارای تگ، بازخوانی صفحه یا لغو رضایت در همان مرورگر لازم است. بررسی Network پس از reload و سپس باز کردن مسیر عمومی، خاموش‌شدن را تأیید می‌کند. این انتشار مایگریشن GA4 ندارد و برگشت قبلی در حالت معمول جابه‌جایی ایمیج است.

### عیب‌یابی

| نشانه | بررسی |
|---|---|
| تگ در صفحهٔ عمومی بارگیری نمی‌شود | HTTPS دامنهٔ اصلی، نوع سند `marketing`، بیلد فعال، Measurement ID، رضایت مرورگر، GPC/DNT و خطاهای Network را بررسی کنید. |
| تگ لود می‌شود و داده در گزارش نیست | Measurement ID و Property انتخاب‌شده، Network collector، فیلتر Developer/Internal traffic، بازهٔ زمانی و امکان اتصال همان مرورگر به Google را بررسی کنید. |
| تعداد `page_view` دو برابر است | Enhanced Measurement، History-based page changes و تگ‌های دیگر متصل به همان جریان را بررسی کنید. |
| کمپین ناشناخته دیده نمی‌شود | مقدار دقیق را در `analyticsCampaignValues` و payload بررسی کنید. هر کلید تکراری کنار گذاشته می‌شود. |
| پیام CSP دیده می‌شود | دامنه و دستور مسدودشده را در مرورگر بررسی کنید. اتصال GA4 مستقیماً به مبدأهای دقیق جدول CSP محدود است. DebugView یا Tag Assistant ممکن است در بعضی مرورگرها یا شبکه‌ها پوشش کامل نداشته باشند. |

## نقشهٔ فایل‌های تغییر

| بخش | فایل‌ها |
|---|---|
| هسته | `frontend/src/analytics/config.ts`، `consent.ts`، `documentRouting.ts`، `AnalyticsConsent.tsx` و `ga4.ts` در همان پوشه |
| ناوبری و رابط عمومی | `frontend/site-metadata.json`، `frontend/src/main.tsx`، `frontend/src/App.tsx`، `frontend/src/components/RequestAccessLink.tsx` |
| صفحات بازاریابی | `frontend/src/pages/public/chrome.tsx`، `FaqPage.tsx`، `PricingPage.tsx`، `PrivacyPage.tsx`، `content/pricing.ts`، `landing/Hero.tsx` و `landing/ProductSections.tsx` در همان شاخه |
| پاسخ FastAPI و CSP | `app/main.py`، `app/core/site_metadata.py`، `app/core/http_security.py` |
| بیلد و انتشار | `.env.example`، `Dockerfile`، `docker-compose.yml`، `docker-compose.db-roles.yml`، `.github/workflows/ci-cd.yml` |
| تست و راهنما | `tests/api/test_site_metadata.py`، `tests/ui/analytics.mjs`، `tests/ui/render_analytics_documents.py`، `docs/google-analytics.md` |
