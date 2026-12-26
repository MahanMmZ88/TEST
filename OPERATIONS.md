# عملیات — سورس‌های مهرشده (Sealed Store)

سورس اصلی برنامه در گیت به‌صورت رمزنگاری‌شده نگهداری می‌شود:

- `store/server.js.enc` ،`store/package.json.enc` و صفحات پنل (`store/public/*.enc`)
  با AES-256-GCM (کلیدهای جداگانهٔ هر فایل با HKDF-SHA256، gzip قبل از رمزنگاری) مهر شده‌اند.
- `server.js` ریشه یک لودر کوچک است که در حافظه (in-memory) رمزگشایی و اجرا می‌کند؛
  سورس خوانا روی دیسک نوشته نمی‌شود.
- هوک‌های npm (`preinstall`/`postinstall`/`prepare`/`prestart`) به‌صورت خودکار
  `scripts/prepare.cjs --if-needed` را اجرا می‌کنند: فقط صحت مهرها را بررسی می‌کند
  و چیزی روی دیسک نمی‌نویسد (روی فایل‌سیستم read-only هم امن است).

نتیجه: `npm ci` ،`npm start` ،`node server.js` ،`node index.js` و Docker
همه بدون هیچ اقدام دستی روی هر هاستی کار می‌کنند.

## کلیدها — خودش به‌ترتیب امتحان می‌کند

1. فایل secret روی هاست (پیش‌فرض `/run/secrets/app_build_key`)
2. متغیر محیطی `APP_BUILD_KEY` (۶۴ کاراکتر hex)
3. سهم‌های XOR داخلی در `scripts/key-data.cjs` (پیش‌فرض ارسال‌شده)

حالت secret-only: با `APP_BUILD_KEY` مهر بزنید و سهم داخلی غیرفعال می‌شود؛
هاست فقط با همان secret بالا می‌آید.

## ویرایش سورس

```bash
npm run unpack                                    # رمزگشایی در .vault-plain/
# ... ویرایش .vault-plain/server.js ...
node scripts/encrypt-sources.js --generate-embedded --from .vault-plain --force
# یا برای secret-only:
APP_BUILD_KEY=<64hex> node scripts/encrypt-sources.js --from .vault-plain --force
```

مهر زدن plaintext ورودی را حذف می‌کند و لودرها را بازنویسی می‌کند.

## بررسی و تست

```bash
npm run verify     # بررسی مهرها در حافظه (چیزی نوشته نمی‌شود)
npm test           # کل مجموعه تست
node scripts/build-check.cjs --verify
```

## نکته مهم دربارهٔ تاریخچهٔ گیت

مهرشدن سورس جاری را از ریپو پنهان می‌کند، اما کامیت‌های قدیمیِ قبل از مهرشدن
هنوز در تاریخچهٔ گیت وجود دارند و با `git log` قابل بازیابی‌اند. محو کامل
نیاز به خصوصی‌کردن ریپو و بازنویسی تاریخچه دارد؛ مهرکردن به‌تنهایی
محرمانگی در برابر کسی که کلید دارد ایجاد نمی‌کند (هر هاستی که برنامه را
اجرا کند، در زمان اجرا به سورس دسترسی دارد).

## متغیرهای محیطی

همهٔ متغیرهای runtime در `.env.example` توضیح داده شده‌اند.
