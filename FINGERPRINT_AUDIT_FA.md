#گزارش ممیزی و سخت‌سازی اثرانگشت‌ها (Fingerprint Audit & Hardening)

این گزارش بر اساس **اجرای واقعی** سرور روی حلقه محلی (`127.0.0.1`) و بررسی کد منبع تهیه شده است. هیچ نتیجه‌ای بدون اجرا گزارش نشده است.

## ۱. خلاصه اجرایی

پروژه یک سرویس Node.js است که چهار مسیر اصلی دارد: پنل مدیریتی (Express + HTML)، تونل WebSocket (`/ws`)، تونل XHTTP (`/xhttp`) و REALITY اختیاری از طریق Xray جداگانه. سرویس به‌صورت پیش‌فرض چندین نشانهٔ نرم‌افزاری قابل مشاهده از بیرون دارد که برای یک classifier کافی است.

تغییرات انجام‌شده **ماژولار، قابل بازگشت و بدون شکستن قابلیت‌ها** هستند. در حالت پیش‌فرض، مسیرها و UUIDها و APIهای موجود حفظ شده‌اند. همهٔ ۱۷۶ تست خودکار (شامل ۳ تست جدید) پاس شدند.

## ۲. اثرانگشت‌های شناسایی‌شده در نسخهٔ اولیه

### الف) اثرانگشت‌های سطح HTTP (قابل مشاهده با یک درخواست ساده)
| مورد | مقدار قبلی | روش مشاهده | وضعیت |
|---|---|---|---|
| هدر `ETag` | در همه پاسخ‌ها (`W/"..."`) | `GET /` / `/health` | غیرفعال شد |
| `Keep-Alive: timeout=5` | مقدار پیش‌فرض Node (۵ ثانیه) | هر پاسخ HTTP | به `65` تغییر کرد (قابل تنظیم) |
| صفحهٔ خطای پیش‌فرض Express | `Cannot GET /x` با HTML و `Content-Security-Policy` | هر مسیر ناموجود | جایگزین با `404` متنی کوتاه |
| بدنهٔ متفاوت 404ها | `/sub/*` متن متفاوت از سایرین | `/sub/none` | یکسان‌سازی شد |
| CORS سراسری روی XHTTP | `Access-Control-Allow-Origin: *` روی هر پاسخ XHTTP | `OPTIONS /xhttp/*` | فقط با `XHTTP_CORS=1` |
| `x-accel-buffering: no` | روی پاسخ‌های XHTTP | پیش‌فرض پروتکل باقی ماند | حفظ شد (برای عملکرد لازم است) |
| `/health` عمومی | `ok - optional-reality-r1` | بدون احراز هویت | در production فقط `ok` |
| `/api/health` عمومی | نشت نسخه Node، مسیر DB، تنظیمات حافظه، شمارنده‌ها | بدون احراز هویت | در production فقط `{"ok":true}`، جزئیات پس از ورود مدیر |
| فایل `dashboard.html` | بدون احراز هویت از طریق `express.static` قابل دریافت بود | `GET /dashboard.html` | مسدود شد (404)؛ فقط از `/panel` با لاگین |

### ب) اثرانگشت‌های محتوایی (HTML/JS/داده)
| مورد | مقدار قبلی | وضعیت |
|---|---|---|
| عنوان صفحه | `Mahan Gateway` / `Mahan WS Dashboard` | `Sign In` / `Dashboard` |
| برند در صفحه‌ها | `MAHAN PANEL`، `Mahan Control Center`، `Mahan Panel v2` | عبارات عمومی (`CONTROL PANEL`، `Control Center`، `Panel v2`) |
| لینک بیرونی | `github.com/MahanMmZ88` | حذف شد |
| فونت Google | `fonts.googleapis.com` (وابستگی بیرونی + beacon) | حذف شد |
| اسکریپت باقی‌ماندهٔ Cloudflare | `cdn-cgi/challenge-platform/...` انتهای `dashboard.html` | حذف شد |
| `<!-- BUILD_MARKER -->` | در صفحهٔ اشتراک | حذف شد |
| برند صفحهٔ اشتراک | `MAHAN PANEL` | `PANEL_BRAND` (پیش‌فرض `Subscription`) |
| برچسب پیش‌فرض لینک‌ها | `*-WS`/`*-XHTTP`/`*-REALITY` با نام `Mahan` | `user` |
| نام بسته | `mahan-panel-vless-ws-node` در `package.json/lock` | `service-runtime` |
| لاگ‌های راه‌اندازی | `[INFO] Mahan Panel VLESS-WS/XHTTP active...` و مسیرها همیشه | متن خنثی؛ مسیرها فقط با `LOG_SENSITIVE_DETAILS=1` |

### ج) اثرانگشت‌های سطح پروتکل و شبکه
| مورد | توضیح | وضعیت |
|---|---|---|
| `User-Agent` خودپینگ | `Mahan-Panel-Keepalive/2.0` | پیش‌فرض `health-check/1.0` (قابل تنظیم) |
| دلیل بسته‌شدن WebSocket (Close Reason) | رشته‌هایی مثل `bad vless request`، `client limit exceeded`، `udp idle timeout` روی wire | در production فقط کد بسته می‌شود؛ رشته‌ها فقط با `WS_CLOSE_REASON_DETAIL=1` |
| مسیرهای ثابت `/ws` و `/xhttp` | قابل fingerprint با اسکن مسیر | قابل تنظیم با `WS_PATH` و `XHTTP_PATH`؛ لینک‌های تولیدشده خودکار به‌روزرسانی می‌شوند |
| `Server` / `X-Powered-By` | از قبل حذف بودند | بررسی شد: موجود نیستند |
| درخواست‌های خروجی REALITY به `REALITY_SNI` | رفتار استاندارد REALITY؛ خودش اثرانگشت است | دست‌نخورده (تغییر پروتکل مجاز نبود) |

## ۳. ویژگی‌هایی که باعث طبقه‌بندی می‌شدند (اولویت‌بندی)
1. **صفحهٔ `/api/health` عمومی** — با یک GET ساده نسخه Node، مسیر دیتابیس، حالت حافظه، تعداد باز/بسته‌شده‌ها و شمارنده‌های XHTTP را لو می‌داد. قوی‌ترین نشانه.
2. **`/health` با شناسهٔ build (`optional-reality-r1`)** — رشتهٔ ثابت و قابل جست‌وجو.
3. **مسیرهای ثابت `/ws` و `/xhttp`** — قابل حدس/اسکن.
4. **دلیل بسته‌شدن WebSocket** — شناسه‌های متنی اختصاصی روی wire.
5. **برند و مارکرها در HTML و اسکریپت Cloudflare** و **لینک گیت‌هاب** — کافی برای جست‌وجوی امضای نرم‌افزار.
6. **`dashboard.html` بدون احراز هویت** — حتی محتوای پنل را بدون ورود افشا می‌کرد.
7. **`Access-Control-Allow-Origin: *`** روی XHTTP.
8. **ETag/Keep-Alive/صفحهٔ خطای Express** — اثرانگشت عمومی «سرور Express/Node».
9. **`User-Agent` خودپینگ** و **نام بسته**.
10. **CORS و هدرهای XHTTP** به شکل پیش‌فرض.

## ۴. نقاط ضعف و وابستگی‌های غیرضروری
- وابستگی بیرونی به Google Fonts در هر دو صفحه (حریم خصوصی + beacon + وابستگی شبکه).
- اسکریپت باقی‌ماندهٔ Cloudflare در `dashboard.html` که هیچ استفاده‌ای ندارد.
- سرو کردن `public/` با `express.static` بدون کنترل؛ `dashboard.html` مستقیماً قابل دانلود بود.
- تولید `ETag` تکراری بر اساس محتوای پاسخ‌ها (نشت متادیتا و fingerprint).
- CORS سراسری در پاسخ‌های XHTTP.
- استفاده از کدهای وضعیت/رشته‌های خطای پیش‌فرض Express.
- **وابستگی‌های واقعی پروژه حداقلی است**: `express`, `cookie-session`→`cookie-parser`, `qrcode`, `ws` — همه لازم؛ چیزی حذف نشد.

## ۵. تغییرات انجام‌شده (ماژولار)
همه تغییرات در `server.js`، `public/login.html`، `public/dashboard.html`، `scripts/reality-bridge.js`، `package.json/lock`، `.env.example` و افزودن تست جدید است:

1. **ماژول مسیرها**: `WS_PATH` / `XHTTP_PATH` از env با اعتبارسنجی؛ مسیر در `buildWsVlessLink`, `buildXhttpVlessLink`, هندلر upgrade و صفحهٔ اشتراک استفاده می‌شود. داشبورد مسیرها را از `/api/stats` می‌گیرد.
2. **ماژول health**: `PUBLIC_HEALTH_MINIMAL` در `NODE_ENV=production` به‌طور پیش‌فرض فعال؛ `PUBLIC_HEALTH_MINIMAL=0` رفتار قبلی را برمی‌گرداند.
3. **ماژول 404/خطا**: هندلر 404 متنی کوتاه و هندلر خطای JSON بدون stack.
4. **ماژول CORS**: `XHTTP_CORS=1` برای بازگرداندن هدرهای قبلی.
5. **ماژول close reason**: `safeCloseWebSocket` در production فقط کد را می‌فرستد؛ `WS_CLOSE_REASON_DETAIL=1` رفتار قبلی را برمی‌گرداند. منطق شمارنده‌ها و لاگ داخلی دست‌نخورده است.
6. **ماژول HTTP timeouts**: `server.keepAliveTimeout=65s`، `headersTimeout=66s` (جلوگیری از اثرانگشت پیش‌فرض Node 5 ثانیه و پایداری تونل‌ها).
7. **ماژول برندینگ**: `PANEL_BRAND`؛ حذف برند/لینک/فونت/اسکریپت؛ `BUILD_ID` از env.
8. **ماژول امنیت ایستا**: مسدودسازی مستقیم `dashboard.html`؛ `etag:false` و `lastModified:false`؛ `index:false`.
9. **ماژول خودپینگ**: UA عمومی پیش‌فرض.
10. **ماژول بسته**: نام بسته خنثی (سازگاری `package.json` و `package-lock.json` حفظ شد).

## ۶. اعتبارسنجی
- `npm test` (قبل از تغییرات): **172 پاس، 0 خطا**.
- `npm test` (بعد از تغییرات، شامل ۳ تست جدید در `test/fingerprint-hardening.test.js`): **176 پاس، 0 خطا**.
- تست دود واقعی production روی loopback با `WS_PATH=/media/stream`, `XHTTP_PATH=/content/sync`, `NODE_ENV=production`:
  - `/health` → `ok`
  - WS echo → موفق
  - XHTTP packet-up echo → موفق و `access-control-allow-origin` = `undefined`
  - UDP echo روی WS → موفق

## ۷. محدودیت‌های باقی‌مانده (شفافیت)
- **اثرانگشت TLS/JA3/JA4**: این سرویس TLS پایانی ندارد (پشت reverse proxy میزبان است). REALITY با Xray انجام می‌شود و اثرانگشت TLS آن متعلق به Xray و تنظیم `fp=chrome` در کانفیگ کلاینت است.
- **گواهی، دامنه، IP و ASN میزبان** قابل پنهان‌سازی از سمت برنامه نیستند.
- **اثرانگشت‌های سطح سیستم‌عامل/فرایند** (خط فرمان `node server.js`، `/proc/*/cmdline`، `package.json` روی دیسک، پورت‌های listen) از دید میزبان مخفی نمی‌شوند؛ این موارد خارج از کنترل کد برنامه‌اند و در سند آمده‌اند.
- **`PASSWORD_SALT`** ثابت و بخشی از فرمت هش است؛ تغییر آن همهٔ رمزهای موجود را نامعتبر می‌کرد، بنابراین دست‌نخورده ماند.
- **الگوی ترافیک** (حجم، زمان‌بندی، نسبت up/down، مقصدها) با کد برنامه قابل پنهان‌سازی کامل نیست.
- **REALITY** همچنان وابسته به یک Xray جداگانه است و تا وقتی `REALITY_ENABLED=1` نباشد فعال نمی‌شود؛ رفتار آن تغییر نکرده است.
- **UUIDها، رمزها و داده‌های کاربران** دست‌نخورده‌اند؛ `db.json` تغییر نکرد.
- **`x-accel-buffering: no`** عمداً حفظ شد چون برای عملکرد XHTTP در پشت proxy لازم است؛ حذف آن می‌تواند استریم را خراب کند.

## ۸. بازگشت تغییرات
همهٔ رفتارهای قبلی با متغیرهای محیطی قابل بازگشت‌اند:
```
PUBLIC_HEALTH_MINIMAL=0     # health کامل مثل قبل
XHTTP_CORS=1               # CORS ستاره‌ای قبلی
WS_CLOSE_REASON_DETAIL=1   # رشته‌های Close Reason قبلی
WS_PATH=/ws
XHTTP_PATH=/xhttp
PANEL_BRAND=MAHAN PANEL    # برندینگ قبلی
KEEPALIVE_USER_AGENT=Mahan-Panel-Keepalive/2.0
BUILD_ID=optional-reality-r1
NODE_ENV=development       # کلیه defaultهای production غیرفعال
```
برای بازگشت کامل کد، کافی است تغییرات همین commit معکوس شوند؛ هیچ وابستگی جدیدی اضافه نشده است.
