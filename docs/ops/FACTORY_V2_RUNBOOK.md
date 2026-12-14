# دفترچه عملیاتی کارخانه خودکار نسل ۲ (Factory v2 Runbook)

این سند مرجع عملیاتی اجرای خودکار Issue → PR سبز روی سرور `roxira-ci.local` با `agent_runner.py` (نسل ۲)، مسیریابی چندمدلی **KeyPool + استخر ۱۹ کلید `.env`**، دو موتور اجرایی **`opencode` (1.19.6)** و **`claude` (2.1.330)**، و چرخه خودترمیمی **Self-Heal / Stop-Hook Loop** (حداکثر ۲ دور با `scripts/dev/local_ci.sh --affected`) است.

---

## پیش‌نیازها و خطوط قرمز امنیتی

- **ایزولاسیون Worktree اجباری (Fail-Closed):** در حالت `AGENT_RUNTIME=ci-box`، مقدار `AGENT_USE_WORKTREE=1` الزامی است؛ در غیر این صورت رانر بدون اجرا متوقف می‌شود (`refused-ci-box-requires-worktree`).
- **ممنوعیت افشای سکرت:** کلیدها فقط از `.env` / محیط خوانده می‌شوند؛ خروجی JSON و لاگ‌ها فقط نام اسلات (مثل `KEYPOOL_MASTER_KEY` یا `GEMINI_API_KEY_2`) را ثبت می‌کنند و هرگونه سکرت قبل از کامنت روی Issue سانسور (`[REDACTED]`) می‌شود.
- **مسیریابی KeyPool + Fallback:**
  1. ابتدا پروب کوتاه TCP روی `127.0.0.1:4000` (~1.5 ثانیه). در صورت روشن بودن، ارسال به پروایدر `pool` (`agent-strong-free` ← `agent-free-paid`).
  2. در صورت خاموش بودن پورت ۴۰۰۰ یا خطای `429/5xx/403`، چرخش خودکار روی اسلات‌های فعال `.env` (`OPENROUTER_API_KEY_AGENTS` / `OPENROUTER_API_KEY`، `MISTRAL_API_KEY[_2..6]`، `GEMINI_API_KEY[_2..4]`، `GROQ_API_KEY[_2..3]`، `SAMBANOVA_API_KEY`). تمام model-idها منحصراً از `config/models.yaml` و `config/key_pool.yaml` خوانده می‌شوند.
- **قفل Burn-in و Merge:** کارخانه هرگز PR را merge نمی‌کند و هیچ تغییری در سرویس‌های زنده (`/srv/data/*`، Postgres/Qdrant زنده، systemd) نمی‌دهد.

---

## ۳ دستور روشن کردن کارخانه روی `roxira-ci.local`

### دستور ۱ — پیش‌پرواز (بررسی KeyPool، اسلات کلیدها و مسیر مدل‌ها بدون چاپ سکرت)
```bash
ssh roxira-ci.local '/usr/local/bin/mf-run bash -lc "cd /home/mahanfilms/roxira-platform && /home/mahanfilms/venvs/roxira/bin/python output_apps/ecosystem_core/src/factory/agent_runner.py --preflight --env-file /home/mahanfilms/roxira-platform/.env"'
```

### دستور ۲ — اجرای آزمایشی (Dry-Run) روی یک Issue مشخص
```bash
ssh roxira-ci.local '/usr/local/bin/mf-run bash -lc "cd /home/mahanfilms/roxira-platform && /home/mahanfilms/venvs/roxira/bin/python output_apps/ecosystem_core/src/factory/agent_runner.py --dry-run --issue <ISSUE_NUMBER> --env-file /home/mahanfilms/roxira-platform/.env"'
```

### دستور ۳ — اجرای واقعی یک Issue در Worktree ایزوله تا PR سبز (با Self-Heal تا ۲ دور)
```bash
ssh roxira-ci.local '/usr/local/bin/mf-run bash -lc "cd /home/mahanfilms/roxira-platform && AGENT_ENABLED=1 AGENT_RUNTIME=ci-box AGENT_USE_WORKTREE=1 AGENT_EXECUTOR=opencode AGENT_SELF_HEAL_ROUNDS=2 AGENT_CI_COMMAND=\"bash scripts/dev/local_ci.sh --affected\" AGENT_ENV_FILE=/home/mahanfilms/roxira-platform/.env AGENT_WORKTREES_ROOT=/home/mahanfilms/roxira-wt/factory-runs AGENT_LEDGER_PATH=/home/mahanfilms/.local/state/roxira/agent_ledger.jsonl GITHUB_AGENT_TOKEN=\$(gh auth token) /home/mahanfilms/venvs/roxira/bin/python output_apps/ecosystem_core/src/factory/agent_runner.py --issue <ISSUE_NUMBER> --output-json /tmp/factory_issue_<ISSUE_NUMBER>.json"'
```
*(برای استفاده از Claude Code headless به جای OpenCode، کافی است `AGENT_EXECUTOR=claude` قرار دهید.)*

---

## چک‌لیست عملیاتی Issue → PR سبز

1. **برچسب‌گذاری Issue:** Issue دارای برچسب `agent` و بدون برچسب `agent-pr-open` باشد و در محدوده مسیرهای مجاز (خارج از denylist مثل `.env*`، `docker-compose*`، `.github/`، `auth`، `zibal`) تعریف شده باشد.
2. **پیش‌پرواز سالم (دستور ۱):** خروجی `status: "preflight-ok"` باشد، `route_count > 0` باشد و وضعیت `keypool_reachable` مشخص باشد (در حالت خاموش بودن پورت ۴۰۰۰، مسیر Fallback روی اسلات‌های `.env` باید در `route_preview` دیده شود).
3. **پیشنمایش امن (دستور ۲):** نام شاخه `agent/<issue>-<slug>`، مدل منتخب از `config/models.yaml` و پیش‌نمایش پرامپت بررسی شود.
4. **اجرا و خودترمیمی (دستور ۳):**
   - رانر worktree ایزوله از `origin/main` می‌سازد و محیط حداقلی (بدون `GITHUB_AGENT_TOKEN`) به `opencode` یا `claude` می‌دهد.
   - پس از هر دور ویرایش، `denylist_violations`، `py_compile`/`ruff` و `scripts/dev/local_ci.sh --affected` اجرا می‌شوند.
   - در صورت خطای CI، حداکثر **۲ دور Self-Heal** اجرا می‌شود؛ در صورت تکرار خطای یکسان (`strike_limit=2`) یا عبور از سقف هزینه (`AGENT_MAX_TASK_USD`)، چرخه با `task_caps.py` متوقف می‌شود.
5. **بررسی گزارش JSON نهایی:** فیلدهای `status == "pr-opened"`, `ci_passed == true`, `provider`, `model`, `key_slot`, `self_heal_rounds`, `cost_usd`, `cost_breakdown`, `tokens_in`, `tokens_out`, `duration_secs` و `pr_url` بررسی شوند.
6. **بازبینی و Merge انسانی:** پس از سبز شدن CI و `agent-review` روی GitHub، بازرس ارشد PR را بررسی و تایید/merge می‌کند.

---

## یادداشت هماهنگی بعدی برای Workflow (`.github/workflows/agent-task.yml`)

در این بسته به دلیل قفل ضدتداخل، به `.github/workflows/agent-task.yml` دست زده نشده است. پس از تایید این PR، در یک PR کوچک جداگانه مقدار `OPENCODE_VERSION` در `.github/workflows/agent-task.yml` از `1.18.30` به `1.19.6` به‌روزرسانی و در صورت نیاز `AGENT_SELF_HEAL_ROUNDS=2` اضافه شود.
