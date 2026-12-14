# دفترچه عملیاتی کارخانه خودکار نسل ۲ و اجرای پایدار (Factory v2 & Durable Workflows Runbook)

این دفترچه هم‌راستا با اسناد مرجع `AGENTS.md`، `docs/STRATEGY.md`، `docs/PROJECT_FACTORY.md`، `docs/AGENTS_WORKFORCE.md` و `docs/ops/AUTO_MERGE.md` تدوین شده و روش عملیاتی اجرای یک‌فرمانی **Issue → PR سبز** بدون کپی‌پیست و مدیریت موتور **Durable Workflows روی PostgreSQL 17** را مستند می‌کند.

---

## ۱. هم‌راستایی با استراتژی مخزن و خطوط قرمز امنیتی

- **اصل استراتژیک («مغز گران، دست ارزان، حافظه باز» — `docs/STRATEGY.md` §3a):**
  - برنامه‌ریزی، بازبینی امنیتی و تصمیم Merge بر عهده Hub / بازرس ارشد (با خانواده مدل متفاوت از مجری؛ `check_reviewer_family.py`) است.
  - پیاده‌سازی وظایف محصور (`agent` issues) در worktree ایزوله به دست کارخانه خودکار (`opencode` 1.19.6 یا `claude` 2.1.330 headless) انجام می‌شود.
- **ایزولاسیون Worktree و Fail-Closed:**
  - لانچر `scripts/dev/run_factory_issue.py` به‌صورت پیش‌فرض اکید روی `--dry-run` قفل است و فقط با `--apply` اجرای واقعی انجام می‌دهد.
  - در حالت `AGENT_RUNTIME=ci-box`، تنظیم `AGENT_USE_WORKTREE=1` اجباری است؛ در غیر این صورت رانر بلافاصله با `refused-ci-box-requires-worktree` متوقف می‌شود.
  - پس از اتمام (یا حتی در صورت خطا)، worktree موقت لانچر در بلوک `finally` تمیز پاک‌سازی می‌شود.
- **مسیریابی KeyPool + استخر `.env` (بدون هاردکد مدل یا افشای سکرت):**
  1. ابتدا پروب TCP کوتاه (~1.5s) روی `127.0.0.1:4000`؛ در صورت روشن بودن، ارسال به پروایدر `pool` (`pool/agent-strong-free` ← `pool/agent-free-paid` با `KEYPOOL_MASTER_KEY`).
  2. در صورت خاموش بودن پورت ۴۰۰۰ یا خطای `429/5xx/403`، چرخش خودکار روی اسلات‌های فعال `.env` (`OPENROUTER_API_KEY_AGENTS`/`OPENROUTER_API_KEY`، `MISTRAL_API_KEY[_2..6]`، `GEMINI_API_KEY[_2..4]`، `GROQ_API_KEY[_2..3]`، `SAMBANOVA_API_KEY`). تمام model-idها منحصراً از `config/models.yaml` و `config/key_pool.yaml` خوانده می‌شوند.
  3. در خروجی JSON و کامنت‌های GitHub هرگز مقدار کلید چاپ نمی‌شود (فقط نام اسلات + سانسور خودکار `[REDACTED]`).
- **قفل Burn-in و Merge:** هیچ دستکاری روی `/srv/data/*`، `systemd` یا دیتابیس/وکتور زنده مجاز نیست و کارخانه هرگز PR را merge نمی‌کند (`OWNER-OK` برای مایگریشن/auth/payment الزامی است — `AGENTS.md` §4a).

---

## ۲. ۳ دستور روشن کردن کارخانه روی `roxira-ci.local` (بدون کپی‌پیست)

### دستور ۱ — پیش‌پرواز (بررسی KeyPool، اسلات کلیدها و مسیر مدل‌ها)
```bash
ssh roxira-ci.local '/usr/local/bin/mf-run bash -lc "cd /home/mahanfilms/roxira-platform && /home/mahanfilms/venvs/roxira/bin/python output_apps/ecosystem_core/src/factory/agent_runner.py --preflight --env-file /home/mahanfilms/roxira-platform/.env"'
```

### دستور ۲ — اجرای آزمایشی تک‌فرمانی (پیش‌فرض اکید `--dry-run`)
```bash
ssh roxira-ci.local '/usr/local/bin/mf-run bash -lc "cd /home/mahanfilms/roxira-platform && /home/mahanfilms/venvs/roxira/bin/python scripts/dev/run_factory_issue.py --issue <ISSUE_NUMBER> --executor opencode"'
```

### دستور ۳ — اجرای واقعی تک‌فرمانی (`--apply`) با Hydrate، Self-Heal و پاک‌سازی خودکار Worktree
```bash
ssh roxira-ci.local '/usr/local/bin/mf-run bash -lc "cd /home/mahanfilms/roxira-platform && /home/mahanfilms/venvs/roxira/bin/python scripts/dev/run_factory_issue.py --issue <ISSUE_NUMBER> --executor opencode --apply --output-json /tmp/factory_issue_<ISSUE_NUMBER>.json"'
```
*(برای اجرای با Claude Code headless کافی است `--executor claude` قرار دهید.)*

---

## ۳. چک‌لیست عملیاتی Issue → PR سبز

1. **Issue استاندارد:** دارای برچسب `agent`، بدون برچسب `agent-pr-open` و خارج از مسیرهای حساس denylist (`.env*`، `docker-compose*`، `.github/`، `auth`، `zibal`).
2. **پیش‌پرواز سالم (دستور ۱):** `status == "preflight-ok"` و `route_count > 0` (هم با KeyPool روشن و هم در حالت Fallback مستقیم روی `.env`).
3. **پیش‌نمایش ایمن (دستور ۲):** بررسی نام شاخه `agent/<issue>-<slug>` و مسیر مدل منتخب پیش از اجرا.
4. **اجرای واقعی و Self-Heal (دستور ۳):**
   - لانچر worktree ایزوله از `origin/main` می‌سازد، `node_modules` را با `scripts/dev/hydrate_worktree_deps.sh` بدون لمس `package-lock.json` آماده می‌کند و `agent_runner.py` را با `AGENT_RUNTIME=ci-box` و `AGENT_USE_WORKTREE=1` اجرا می‌کند.
   - پس از ویرایش، `denylist_violations`، `py_compile`/`ruff` و `scripts/dev/local_ci.sh --affected` اجرا می‌شوند؛ در صورت شکست تا **۲ دور Self-Heal** (با قطع زودهنگام `task_caps.py`) انجام می‌شود.
   - در پایان، worktree موقت لانچر در بلوک `finally` حذف می‌شود و خروجی JSON شامل `status`، `provider`، `model`، `key_slot`، `self_heal_rounds`، `ci_passed`، `cost_usd`، `cost_breakdown`، `tokens_in`، `tokens_out`، `duration_secs` و `pr_url` چاپ می‌شود.
5. **بازبینی و Merge:** CI گیت‌هاب (شامل `.github/workflows/agent-task.yml` هم‌تراز با OpenCode `1.19.6` و `AGENT_SELF_HEAL_ROUNDS=2`) و `agent-review` بررسی شده و ادغام نهایی صرفاً توسط بازرس ارشد / مالک انجام می‌شود.

---

## ۴. موتور اجرای پایدار روی PostgreSQL 17 (`DurableWorkflowsModule`)

- **مسیر ماژول:** `output_apps/enterprise_hub/modules/durable_workflows/` (ثبت‌شده در `app.module.ts`).
- **مایگریشن رسمی و برگشت‌پذیر:** `output_apps/enterprise_hub/migrations/1789900111000-CreateDurableWorkflowsTables.ts` شامل جداول `durable_workflows` و `durable_workflow_steps` با `ENABLE` و `FORCE ROW LEVEL SECURITY` روی `NULLIF(current_setting('app.tenant_id', true), '')::uuid`.
- **آداپتورهای آماده:** ارسال فاکتور مؤدیان (`tax.moadian.submit_invoice`)، XRechnung/Peppol (`tax.xrechnung.dispatch_invoice`) و صف‌های سنگین (`queue.heavy_batch.process`).
- **راستی‌آزمایی ایزوله (بدون تماس با Postgres زنده):**
```bash
# تست مایگریشن از صفر + RLS coverage + بازگشت کامل (کانتینر موقت tmpfs)
bash scripts/dev/fresh_db_migrate.sh

# تست واحد Jest (شبیه‌ساز RLS)
npm --prefix output_apps/enterprise_hub test -- --runInBand modules/durable_workflows/durable-workflows.spec.ts

# تست واقعی Postgres 17 (نیازمند کانتینر تست موقت و ROXIRA_TEST_PG_HOST)
ROXIRA_TEST_PG_HOST=127.0.0.1 ROXIRA_TEST_PG_PORT=<PORT> ROXIRA_TEST_PG_ADMIN_USER=rx ROXIRA_TEST_PG_ADMIN_PASSWORD=rx \
  npm --prefix output_apps/enterprise_hub test -- --runInBand modules/durable_workflows/durable-workflows.pg.spec.ts
```
---

## ۵. یادداشت مالک برای `.github/workflows/agent-task.yml` (نیازمند اسکوپ `workflow`)

در `origin/main` (کامیت `b80f4e6b6`) فایل `.github/workflows/agent-task.yml` به‌عنوان ورک‌فلو غیرفعال حذف شده است و PAT سرور `roxira-ci.local` اسکوپ `workflow` ندارد (گیت‌هاب پوش فایل زیر `.github/workflows/` را بدون این اسکوپ رد می‌کند). در صورت نیاز به فعال‌سازی مجدد اجرای ابری GitHub Actions کنار لانچر محلی `run_factory_issue.py`، مالک با توکن دارای اسکوپ `workflow` این فایل را از `b80f4e6b6^` بازیابی کرده و دو خط زیر را اعمال کند:
- `OPENCODE_VERSION: "1.19.6"` (به‌جای `1.18.30`)
- `AGENT_SELF_HEAL_ROUNDS: "2"` در بخش `env:` گام `Run agent task`
- سپس `python3 scripts/gen_system_inventory.py` و `python3 scripts/ci/check_pinned_actions.py` اجرا شود.
