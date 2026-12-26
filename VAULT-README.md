# قفل‌کردن سورس با Vault — رمزنگاری خودکار server.js و package.json

کد واقعی برنامه **به‌صورت متن ساده در گیت نیست**. داخل ریپو فقط این‌هاست:

```
server.js                  ← بوت‌استرپ کوچک (چند خط، بدون هیچ منطق برنامه)
package.json               ← استاب مینیمال (وابستگی‌ها + هوک‌های خودکار npm)
vault/server.js.enc        ← باینری رمزنگاری‌شده (AES-256-GCM)
vault/package.json.enc     ← باینری رمزنگاری‌شده (AES-256-GCM)
scripts/auto-decrypt.cjs        ← تأیید/رمزگشایی خودکار (هوک‌های npm)
scripts/vault-crypto.cjs        ← هسته رمز (فرمت + HKDF + AES-256-GCM)
scripts/vault-bootstrap-server.js ← قالب بوت‌استرپ روت
scripts/encrypt-sources.js      ← ابزار مالک برای رمزکردن نسخه جدید
scripts/vault-embedded-key.cjs  ← اشتراک‌های XOR کلید (حالت پیش‌فرض embedded)
```

## روی **هر** هاستی خودکار کار می‌کند — بدون هیچ کاری از طرف تو

هر روشی که هاست برنامه را اجرا کند، خودش رمز را باز می‌کند:

| روش اجرا روی هاست | چه اتفاقی می‌افتد |
|---|---|
| `npm ci` / `npm install` | هوک‌های `preinstall`/`postinstall`/`prepare` در استاب package.json خودکار `auto-decrypt --if-needed` را اجرا می‌کنند (تأیید رمزگشایی در حافظه، بدون نوشتن فایل) |
| `npm run build` | اسکریپت build استاب اول auto-decrypt می‌کند، بعد چک‌های سینتکس |
| `npm start` | هوک `prestart` خودکار تأیید می‌کند، بعد `node server.js` |
| `node server.js` مستقیم (Docker CMD، PM2،…) | بوت‌استرپ روت خودش بلاب را در **حافظه** رمزگشایی و اجرا می‌کند |
| Docker (`Dockerfile` این ریپو) | `npm ci` + `CMD node server.js` — همین مسیرهای بالا |
| Nixpacks / Coolify / Railway / Abasthan / Deplexo / blitz | چون `package.json` واقعی (استاب با وابستگی‌های درست) سر جایش است، تشخیص Node و `npm ci` عادی کار می‌کند |

> چرا قبلاً بیلد دو سایت fail شد؟ چون `package.json` اصلاً در روت نبود و هر هاستی که اول `npm ci` می‌زد با `ENOENT` می‌مرد، و Dockerfile قبلی هم فقط برای بیلدهای BuildKit بود. طراحی استاب+بوت‌استرپ دقیقاً برای رفع همین است.

نام/vرژن/وابستگی‌های استاب دقیقاً با `package-lock.json` یکی است (تست در `test/vault-deep.test.js`)، پس `npm ci` روی هر هاستی قبولش می‌کند. محتوای کامل `package.json` واقعی (همه اسکریپت‌ها) داخل بلاب است و موقع `--materialize` برمی‌گردد.

## رمزنگاری چطور است؟

1. **gzip سطح ۹**
2. **کلید جدا برای هر فایل** — HKDF-SHA256 از کلید اصلی + نمک تصادفی ۱۶ بایتی هر فایل
3. **AES-256-GCM** — IV تصادفی ۱۲ بایتی هر بار، تگ احراز اصالت ۱۶ بایتی
4. **AAD چسبنده + SHA-256** — دست‌کاری حتی یک بایت (هدر، نمک، تگ، متن، جابه‌جایی دو بلاب) رمزگشایی را ناموفق می‌کند؛ در حالت خطا هیچ خروجی‌ای تحویل داده نمی‌شود (fail-closed)

## ترتیب کلیدها — خودش می‌فهمد

به ترتیب امتحان می‌شوند تا یکی بلاب را درست باز کند:

1. فایل Secret بیلد (`/run/secrets/app_build_key` — اگر هاست/CI داده باشد)
2. متغیر محیطی `APP_BUILD_KEY` (اگر روی هاست ست شده باشد و معتبر باشد)
3. اشتراک‌های embedded داخل `scripts/vault-embedded-key.cjs` ← **حالت پیش‌فرض فعلی؛ صفر تنظیم**

مقادیر نامعتبر/اشتباه candidateهای اول رد می‌شوند و بعدی امتحان می‌شود — مثلاً env اشتباه روی یک هاست، برنامه را نمی‌خواباند. در حالت secret-only (candidate سوم غیرفعال) فقط کلید واقعی کار می‌کند و بقیه fail می‌شوند.

**صداقت امنیتی:** candidate سوم (embedded) فقط «خوانا نبودن در GitHub» است — هرکس بتواند برنامه/بیلد را اجرا کند متن را دارد. برای محرمانگی واقعی: ریپوی Private + حالت secret-only (پایین). ایمیج نهایی داکر هم حالا متن ساده روی دیسک ندارد (بوت‌استرپ در حافظه اجرا می‌کند)، ولی embedded key در ایمیج هست — پس ایمیج را هم private نگه دار.

## Humanizer الگوی ترافیک

دو سطح، هر دو با env کنترل می‌شوند و پیش‌فرض‌شان **فعال** است:

**سطح ۱ — self-ping خود سرور** (`KEEPALIVE_HUMANIZER=full|light|off`، پیش‌فرض `full`)
به‌جای پینگ ثابت هر ۴ دقیقه با UA ثابت، سشن‌های بازدید شبیه‌سازی می‌شود: انتخاب پرسونا منسجم (UA+زبان+پلتفرم مرورگر) در هر سشن و چرخش بین سشن‌ها، سکانس لندینگ/لاگین/favicon/health، زمان مکث (dwell) بین درخواست‌ها و گپ لاگ‌نرمال بین سشن‌ها که به `[12%, 98%]` بازه `KEEPALIVE_INTERVAL_MS` محدود شده تا پینگ همیشه داخل همان بازه اتفاق بیفتد. حالت `light` فقط یک health ping در هر چرخه با همان گپ‌های تصادفی و چرخش پرسونا دارد؛ `off` رفتار قدیمی (فاصله ثابت + UA ثابت) است. اگر `KEEPALIVE_USER_AGENT` صریحاً ست شده باشد، در همه حالت‌ها همان UA استفاده می‌شود.

**سطح ۲ — ترافیک عبوری کلاینت‌ها** (`TRANSPORT_HUMANIZER=light|full|off`، پیش‌فرض `light`)
فقط مسیر **سرور ← کلاینت** (داون‌لینک WS/XHTTP و خروجی reality-bridge): چانک‌های TCP به تکه‌های با اندازه متغیر تقسیم و با تأخیرهای کوچک (light: ‏۰–۲ms؛ full: غالباً ۰–۶ و گاهی ۶–۲۴ms) ارسال می‌شوند تا شکل اندازه/زمان بسته‌ها روی سیم ثابت نباشد. محتوای بایت‌ها، ترتیب و accounting دقیقاً حفظ می‌شود. دیتاگرام‌های UDP عمداً دست نمی‌خورند (معنای دیتاگرام و تأخیر تعاملی). مسیر آپ‌لینک (کلاینت ← سرور) هم دست نخورده می‌ماند چون سرعتش را کلاینت تعیین می‌کند.

`KEEPALIVE_HUMANIZER_SEED` و `TRANSPORT_HUMANIZER_SEED` فقط برای تست/دیباگ‌اند (تصادفی‌بودن قطعی) و در پروداکشن نباید ست شوند. تست‌ها: `test/keepalive-humanizer.test.js` و `test/transport-humanizer.test.js`.

## حالت قوی‌تر (اختیاری) — Secret-only

```bash
openssl rand -hex 32        # روی سیستم خودت بساز
# همان مقدار را به‌عنوان APP_BUILD_KEY در Secret گیت‌هاب یا env هاست بگذار
node scripts/auto-decrypt.cjs --materialize --out .vault-plain   # نسخه ساده لوکال
APP_BUILD_KEY=<کلید> node scripts/encrypt-sources.js --from .vault-plain --force
```

بعد از این، embedded به stub تبدیل می‌شود (`enabled:false`) و فقط کلید واقعی بلاب‌ها را باز می‌کند؛ بوت‌استرپ و هوک‌ها خودکار همان env را می‌خوانند — باز هم هیچ دستور دستی لازم نیست، فقط مقدار Secret باید روی هاست ست شده باشد.
⚠️ ترتیب مهم است: اول بلاب‌ها را با کلید جدید رمز کن، بعد Secret را روی هاست بگذار؛ وگرنه بیلد fail می‌شود (عمدی).

## ⚠️ هشدار مهم: تاریخچه گیت

متن ساده در کامیت‌های قدیمی `main` (قبل از vault) هست و ریپو public است. برای حذف واقعی از تاریخچه: ریپو را Private کن و/یا تاریخچه را با `git filter-repo` بازنویسی کن یا ریپوی تازه بساز (روی کلون جدا، force-push به main). تا وقتی این کار را نکرده‌ای، سورس از راه تاریخچه قابل دسترسی است.

## بعد از ویرایش کد

```bash
node scripts/auto-decrypt.cjs --materialize --out .vault-plain  # ۱) نسخه ساده لوکال (gitignore شده)
# ۲) ویرایش server.js / package.json در .vault-plain
node scripts/encrypt-sources.js --from .vault-plain              # ۳) رمزکردن مجدد + برگرداندن استاب‌های روت (embedded)
# یا با APP_BUILD_KEY=... برای secret-only
git status   # باید فقط vault/*.enc و استاب‌ها تغییر کرده باشند، نه متن ساده
```

## تست‌ها

```bash
npm ci                      # هوک‌ها خودکار vault را تأیید می‌کنند
npm test                    # کل سوئیت (روی استاب‌ها اجرا می‌شود، نیاز به materialize نیست)
node --test test/vault-deep.test.js   # تست عمیق رمزنگاری + بوت واقعی بوت‌استرپ
node scripts/auto-decrypt.cjs --verify
```

نکته blitz: اگر در لاگ بیلد دیدی `Building with the recipe blitz.cloud wrote`، یعنی blitz به‌جای Dockerfile ریپو از recipe خودش استفاده می‌کند؛ از تنظیمات اپ در blitz بیلد روی Dockerfile خود ریپو را فعال کن. (تغییرات workflow برای پاس‌دادن Secret در کامیت `13c7715` این پروژه حفظ شده‌اند و با اکانت مالک قابل اعمال‌اند — بدون آن‌ها هم مسیر embedded خودکار کار می‌کند.)
