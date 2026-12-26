# قفل‌کردن سورس با Vault — رمزنگاری server.js و package.json

از این به بعد `server.js` و `package.json` به‌صورت متن ساده در گیت **وجود ندارند**.
داخل ریپو فقط این‌ها هست:

```
vault/server.js.enc       ← باینری رمزنگاری‌شده (AES-256-GCM)
vault/package.json.enc    ← باینری رمزنگاری‌شده (AES-256-GCM)
scripts/vault-crypto.cjs        ← هسته رمز (فرمت + HKDF + AES-256-GCM)
scripts/decrypt-for-build.cjs   ← رمزگشای مرحله build
scripts/encrypt-sources.js      ← ابزار مالک برای رمزکردن نسخه جدید
scripts/vault-embedded-key.cjs  ← اشتراک‌های XOR کلید (فقط در حالت embedded)
```

## رمزنگاری چطور انجام می‌شود؟

هر فایل، این لایه‌ها را طی می‌کند:

1. **gzip سطح ۹** — فشرده‌سازی
2. **کلید جدا برای هر فایل** — از کلید اصلی با HKDF-SHA256 + نمک تصادفی ۱۶ بایتی هر فایل مشتق می‌شود (کلید اصلی مستقیم استفاده نمی‌شود)
3. **AES-256-GCM** — IV تصادفی ۱۲ بایتی برای هر بار رمزکردن، تگ احراز اصالت ۱۶ بایتی
4. **AAD چسبنده** — هدر فایل (نام فایل + نمک + هش SHA-256 متن ساده) داخل احراز اصالت قفل می‌شود؛ دست‌کاری حتی یک بایت هدر یا متن، رمزگشایی را ناموفق می‌کند
5. بعد از رمزگشایی هم طول و **SHA-256** متن چک می‌شود — fail-closed، یعنی در صورت هر خطا بیلد با خطا متوقف می‌شود و هیچ فایلی تحویل داده نمی‌شود

هدر هر بلاب ۹۴ بایت باینری است و هیچ کلمه خوانایی داخل فایل‌ها نیست (تستش در `test/vault-build.test.js`).

## فقط موقع build روی GitHub اجرا می‌شود

`Dockerfile` دو مرحله دارد:

- **مرحله builder** (موقت، داخل ایمیج نهایی نیست): بلاب‌ها رمزگشایی می‌شوند، `package.json` ساخته می‌شود و `npm ci` اجرا می‌شود.
- **مرحله نهایی**: فقط فایل‌های برنامه + `node_modules` کپی می‌شوند. نه بلاب vault، نه رمزگشا، نه ابزار رمزکننده و نه هیچ ماده‌کلیدی داخل ایمیج نهایی وجود ندارد.

در ورک‌فلوی blitz (`blitz-cloud.yml`) کلید — اگر Secret ست شده باشد — فقط با **BuildKit secret mount** به بیلد داده می‌شود: نه build-arg، نه داخل هیچ لایه‌ای، نه در history ایمیج و نه در لاگ‌ها.

> ⚠️ نکته مهم: ایمیج نهایی blitz برای اجرا شدن، خودِ `server.js` ساده را دارد (Node بدون کلید runtime نمی‌تواند اجرا شود). پس هرکس به **ایمیج** دست پیدا کند سورس را دارد — رجیستری ایمیج را private نگه دارید. چیزی که قفل شده، «مشاهده سورس در ریپو» است.

> نکته blitz: اگر در لاگ بیلد دیدی `Building with the recipe blitz.cloud wrote`، یعنی blitz به‌جای Dockerfile ریپو از recipe خودش استفاده کرده و بیلد با vault کار نمی‌کند (recipe قدیمی `npm ci` را قبل از رمزگشایی اجرا می‌کند). از تنظیمات اپ در blitz گزینه‌ای که بیلد را روی Dockerfile خود ریپو می‌گذارد فعال کن / recipe را خاموش کن تا همین Dockerfile دولایه اجرا شود.

## کلید کجا می‌رود؟ دو حالت

### حالت ۱ — حالت فعلی ریپو: Embedded (بدون نیاز به تنظیم)

کلید اصلی تصادفی موقع ساخت این بلاب‌ها تولید و به ۵ اشتراک XOR تقسیم شده و بین چند آرایه گمراه‌کننده در `scripts/vault-embedded-key.cjs` پخش شده است. بیلد blitz/GitHub بدون هیچ تنظیمی کار می‌کند.

**صداقت امنیتی:** این فقط جلوی چشمِ کنجکاو را می‌گیرد. هرکس بتواند بیلد را اجرا کند (مثلاً همین Dockerfile را لوکال اجرا کند) می‌تواند متن ساده را برگرداند. پس این حالت «خوانا نبودن در GitHub» است، نه «مخفی ماندن از مهاجم مصمم».

### حالت ۲ — Secret-only (حالت قوی، توصیه‌شده)

```bash
# ۱) یک کلید قوی بساز (روی سیستم خودت، هیچ‌جا چاپش نکن جز مقصد نهایی)
openssl rand -hex 32
# ۲) همان را در GitHub بگذار:
#    Settings → Secrets and variables → Actions → New repository secret
#    نام: APP_BUILD_KEY    مقدار: همان ۶۴ کاراکتر هگز
# ۳) بلاب‌ها را با همان کلید دوباره بساز (از روی نسخه ساده‌ای که لوکال داری):
APP_BUILD_KEY=<کلید> node scripts/encrypt-sources.js --from .vault-plain --force
git add vault scripts/vault-embedded-key.cjs
git commit -m "vault: secret-only build key"
```

بعد از این کار فایل `vault-embedded-key.cjs` به‌صورت stub درمی‌آید (`enabled:false`) و بیلد **بدون** Secret گیت‌هاب عمداً fail می‌شود. اگر Secret اشتباه باشد هم بیلد متوقف می‌شود و fallback ساکت به embedded وجود ندارد.

تأثیر Secret روی بیلدهای دیگر: ورک‌فلوی `vault-build-check.yml` و Dockerfile هر دو اول Secret/bind-mount، بعد env و بعد (فقط اگر فعال باشد) embedded را امتحان می‌کنند.

## ⚠️ هشدار خیلی مهم: تاریخچه گیت

`server.js` و `package.json` ساده **قبلاً** با کامیت‌های قبلی (برنچ `main`) منتشر شده‌اند و این ریپو **public** است.
حذف فعلی آن‌ها از آخرین کامیت، نسخه‌های قبلی را پاک نمی‌کند؛ هرکس تاریخچه را ببیند متن ساده را دارد.

برای حذف واقعی از تاریخچه یکی از این راه‌ها لازم است (عمدی و جدا از این تغییر انجامش بده):

- ریپو را **Private** کن، و/یا
- تاریخچه را با `git filter-repo` بازنویسی کن (روی کلون تازه، force-push به `main`)، و/یا
- یک ریپوی تازه بساز و فقط همین وضعیت قفل‌شده را به آن منتقل کن (تمیزترین راه)

تا وقتی این کار را نکرده‌ای، قفل فعلی فقط جلوی مشاهده مستقیم فایل‌ها در صفحه اصلی ریپو را می‌گیرد و سورس از راه تاریخچه قابل دسترسی است. بعد از بازنویسی تاریخچه، از پشتیبانی GitHub هم پاک‌شدن کش/commits قبلی را پیگیری کن.

## بعد از ویرایش کد چه کار کنم؟

```bash
# ۱) رمزگشایی لوکال (فایل‌های ساده می‌آیند ولی gitignore هستند و کامیت نمی‌شوند)
node scripts/decrypt-for-build.cjs --out .            # با embedded
# یا برای حالت secret-only:
APP_BUILD_KEY=<کلید> node scripts/decrypt-for-build.cjs --out .vault-plain --secret-file /nonexistent
# ۲) ویرایش server.js / package.json
# ۳) رمزکردن دوباره و حذف نسخه ساده
node scripts/encrypt-sources.js --force               # embedded تازه
# یا:
APP_BUILD_KEY=<کلید> node scripts/encrypt-sources.js --from .vault-plain --force
# ۴) چک کن فقط بلاب‌ها تغییر کرده باشند و نسخه ساده‌ای کامیت نشود
git status
```

`server.js` و `package.json` ساده در `.gitignore` هستند؛ ابزار رمزکننده هم اگر هنوز tracked باشند بدون `--force` کار نمی‌کند تا اشتباهی کامیت نشوند.

## تست‌ها

```bash
node --test test/vault-build.test.js           # بلاب‌ها، رمزگشایی، کلید اشتباه، دست‌کاری
node --test test/protected-release.test.js     # خروجی protected-release از روی vault
```

بقیه تست‌ها `node server.js` را مستقیم اجرا می‌کنند؛ برای اجرای لوکال اول یک بار
`node scripts/decrypt-for-build.cjs --out .` بزن (فایل‌ها gitignore هستند)، تست بگیر،
و در پایان دوباره `node scripts/encrypt-sources.js --force` اجرا کن تا نسخه ساده از درخت کاری حذف شود.
