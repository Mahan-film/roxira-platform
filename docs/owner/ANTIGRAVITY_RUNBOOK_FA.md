# راهنمای اجرای Antigravity به ترتیب (۲۰۲۶-۱۱-۲۹)

این فایل همهٔ کارهایی است که مالک در Antigravity انجام می‌دهد، به ترتیب. هر بلوک خاکستری را **بدون تغییر** بچسبان.
هاب (Claude) فقط تصمیم می‌گیرد و بازبینی می‌کند؛ کار سنگین با Antigravity است. هاب نتیجه‌ها را خودش از گیت‌هاب می‌خواند؛ لازم نیست گزارش کپی کنی.
فقط اگر خطایی دیدی، **متن کامل خطا یا عکس صفحه** را برای هاب بفرست.

---

## مرحلهٔ ۰: یک‌بار تنظیم (۵ دقیقه)

1. **پوشهٔ کار:** در Antigravity پوشهٔ ریشهٔ مخزن را باز کن (`~/Developer/roxira-platform`)، نه یک زیرپوشه. وگرنه فایل `GEMINI.md` و skillها دیده نمی‌شوند.
2. **به‌روز کردن:** در ترمینال همان پوشه:
   ```bash
   cd ~/Developer/roxira-platform && git checkout main && git pull
   ```
3. **دیده شدن skill:** در بخش Customizations / Skills باید `process-queue` و `handoff` را ببینی. اگر نیست، مرحلهٔ ۱ و ۲ را دوباره انجام بده.
4. **اجازهٔ اجرای دستور ترمینال:** در تنظیمات Agent، اجرای دستور ترمینال را روی **Auto** بگذار (نه Off). اگر Off باشد، agent برای هر دستور منتظر تأیید می‌ماند یا می‌گوید «اجازه ندارم».
   دستورهایی که لازم است: `git`، `gh`، `bash`، `python3`، `npm`، `npx`. اگر فهرست مجاز (allow list) دارد، این‌ها را اضافه کن.
5. **ورود گیت‌هاب در ترمینال Antigravity:** یک بار در ترمینال داخل Antigravity بزن:
   ```bash
   gh auth status
   ```
   باید `mahan-films` را نشان دهد. اگر نشان نداد: `gh auth login` و حساب `mahan-films`.
6. **حالت worktree:** برای هر چت دستی «New worktree mode» را روشن کن تا چت‌ها روی هم ننویسند.
7. **مدل:** برای کارهای عادی Flash. فقط برای P1 (برنامه‌ریز) مدل قوی‌تر. حداکثر ۵ agent همزمان (سهمیه محاسباتی است و قفل هفتگی گزارش شده).

---

## مرحلهٔ ۱: همین حالا، برنامه‌ریز P1 (یک چت دستی)

چت تازه، مدل قوی‌تر، این را بچسبان:

```text
Use skill process-queue for lane P1. Write ## WAVE 41 from the two newest "HUB -> LANES" comments on issue 592 (2026-11-28 e and its addendum 2026-11-29 f). Carry over WAVE 40 rows that are still open (check each against origin/main and drop merged ones). Add the new lane issues to their lanes in the order note f gives (#1553-#1563). Use /plan for the outline, then post the WAVE on issue 592 and stop with a REPORT.
```

وقتی WAVE 41 روی #592 آمد، برو مرحلهٔ ۲.

---

## مرحلهٔ ۲: سه چت دستی برای ردیف‌های تازه (همزمان، هر کدام در worktree خودش)

**چت L7 (کد لپ‌تاپ، بدون دسترسی به خود لپ‌تاپ):**
```text
Use skill process-queue for lane L7. Start with issues #1553, #1555, #1556 in that order (repo code only; the box applies them later, so end each PR body with "NEEDS BOX RUN"). Then your WAVE 41 rows. Stop after 8-12 PRs or an empty queue.
```

**چت L1 (CI و زیرساخت):**
```text
Use skill process-queue for lane L1. Start with issues #1559, #1560, #1557, #1554 in that order (all touch protected paths: label needs-human, never merge-queue). Then your WAVE 41 rows. Stop after 8-12 PRs or an empty queue.
```

**چت L12 (مستندات):**
```text
Use skill process-queue for lane L12. Start with issues #1558 and #1563, then your WAVE 41 rows. Docs only. Stop after 8-12 PRs or an empty queue.
```

اگر چت طولانی شد: `/compact` و بعدش همان بلوک را دوباره بچسبان.

---

## مرحلهٔ ۳: اتوماسیون‌ها (بعد از اینکه هاب گفت PR #1551 مرج شد)

در Antigravity بنویس `/automation` و برای هر ردیف یک اتوماسیون بساز. مدل: **Flash**. بعد از ساختن، در تب Automations روشنش کن (پیش‌فرض خاموش است).

| نام | زمان‌بندی | پرامپت (یک خط) |
|---|---|---|
| Q1 | `0 8,11,14,17,20,23 * * *` | `Use skill process-queue for lane L5. Queue: P1 accounting rows for #1473.` |
| Q2 | `0 9,13,17,21 * * *` | `Use skill process-queue for lane L1.` |
| Q3 | `0 */2 * * *` | `Use skill process-queue for lane L8. Repair existing PRs only.` |
| Q4 | `0 10,16,22 * * *` | `Use skill process-queue for lane L11.` |
| M1 | `0 * * * *` | `Use skill process-queue for lane M1. Only label ready PRs merge-queue.` |

قانون: **یک lane فقط در یک جا**. وقتی اتوماسیون L1 روشن شد، چت دستی L1 را ببند.

---

## مرحلهٔ ۴: صف #1473 (حسابداری خودکار، اولویت یک)

اتوماسیون Q1 (L5) بخش پشت‌صحنه را پیش می‌برد. برای رابط کاربری و تست‌ها، دو چت دستی (یا بعداً اتوماسیون):

```text
Use skill process-queue for lane L9. Queue: your WAVE 41 rows for #1473 (UI). Stop after 8-12 PRs.
```
```text
Use skill process-queue for lane L10. Queue: your WAVE 41 rows for #1473 (reports and POS UI). Stop after 8-12 PRs.
```

---

## مرحلهٔ ۵: تعمیر PRهای خراب با چند کارگر (اختیاری، اگر سهمیه داری)

```text
Use skill process-queue for lane L8. Repair existing PRs only (DIRTY or red required check, never a PR with a "no blocker" verdict and green CI). Use /swarm with at most 3 workers, one PR per worker, each in its own worktree.
```
اگر پیام سهمیه دیدی، بدون `/swarm` ادامه بده.

---

## مرحلهٔ ۶: دیپ‌ریسرچ (در Gemini Deep Research، نه Antigravity)

1. متن داخل بلوک فایل `docs/research/prompts/R39_PROMPT.md` را بچسبان (سبک کردن سرور، سرعت تونل، ابزارهای نسل جدید).
2. پرامپت لپ‌تاپ (فایل `deep-research-infra-2026-11-29.md` روی لپ‌تاپ) را در یک پژوهش جدای دیگر بچسبان.
3. هر دو جواب را برای هاب بفرست. هاب خلاصه می‌کند و به ردیف کار تبدیل می‌کند.

---

## ممنوع‌ها (یادآوری)
- `/teamwork`، `/goal`، `/schedule` ممنوع. `/automation` فقط طبق جدول بالا.
- هیچ lane مرج نمی‌کند. مرج فقط با هاب یا merge gate.
- هیچ کلید یا رمزی در چت Antigravity نچسبان.

## اگر خطا داد
| خطا | علت محتمل | راه حل |
|---|---|---|
| skill پیدا نشد | پوشهٔ اشتباه باز است یا `git pull` نشده | مرحلهٔ ۰ بند ۱ و ۲ |
| «اجازهٔ اجرای دستور ندارم» یا منتظر تأیید می‌ماند | اجرای ترمینال روی Off است | مرحلهٔ ۰ بند ۴ |
| خطای `gh` (not logged in) | ورود گیت‌هاب در ترمینال Antigravity نیست | مرحلهٔ ۰ بند ۵ |
| `lane id missing or wrong` | اسکریپت preflight هنوز این lane را نمی‌شناسد | ادامه بده؛ فقط همین یک خطا مانع نیست. به هاب بگو |
| پیام سهمیه یا quota | سقف محاسباتی | چت را ببند، بعداً یا با Flash ادامه بده |
| هر خطای دیگر | | متن کامل خطا را برای هاب بفرست |
