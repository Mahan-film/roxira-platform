# دفترچه عملیاتی کارخانه خودکار نسل ۲ و اجرای پایدار (Factory v2 & Durable Workflows — Wave 3)

این دفترچه هم‌راستا با اسناد مرجع `AGENTS.md`، `docs/STRATEGY.md`، `docs/PROJECT_FACTORY.md`، `docs/AGENTS_WORKFORCE.md` و `docs/ops/AUTO_MERGE.md` تدوین شده است.

---

## ۱. خطوط قرمز و معماری کارخانه نسل ۲ (موج ۳)

- **ایزولاسیون Worktree و Fail-Closed:** لانچر `scripts/dev/run_factory_issue.py` پیش‌فرض اکید روی `--dry-run` دارد و فقط با `--apply` اجرای واقعی (`AGENT_RUNTIME=ci-box` + `AGENT_USE_WORKTREE=1`) انجام می‌دهد و در بلوک `finally` ورک‌تری موقت را پاک‌سازی می‌کند.
- **Hydrator دوتایی سریع (Node + Python):**
  - وابستگی‌های Node در `enterprise_hub` از طریق `scripts/dev/hydrate_worktree_deps.sh` (hardlink/reflink بدون دستکاری `package-lock.json`).
  - محیط پایتون از طریق `src/factory_pipeline/python_hydrator.py` با اولویت `uv sync --frozen` روی کش `UV_CACHE_DIR` (`UV_LINK_MODE=hardlink`) و Fallback بدون شبکه به virtualenv آماده محلی (`/home/mahanfilms/venvs/roxira`) — بدون لمس `pyproject.toml` یا `uv.lock`.
- **مسیریابی KeyPool + `.env`:** پروب ۱.۵ ثانیه‌ای `127.0.0.1:4000` ← چرخش خودکار روی اسلات‌های `.env` (صفر model-id هاردکدشده، صفر چاپ سکرت، سانسور خودکار `[REDACTED]`).
- **قفل Burn-in و Merge:** صفر تماس با سرویس‌های زنده (`/srv/data/*`، Postgres/Qdrant زنده، systemd) و ممنوعیت کامل merge خودکار.

---

## ۲. ۳ دستور روشن کردن کارخانه روی `roxira-ci.local`

### دستور ۱ — پیش‌پرواز
```bash
ssh roxira-ci.local '/usr/local/bin/mf-run bash -lc "cd /home/mahanfilms/roxira-platform && /home/mahanfilms/venvs/roxira/bin/python output_apps/ecosystem_core/src/factory/agent_runner.py --preflight --env-file /home/mahanfilms/roxira-platform/.env"'
```

### دستور ۲ — اجرای آزمایشی تک‌فرمانی (پیش‌فرض اکید `--dry-run`)
```bash
ssh roxira-ci.local '/usr/local/bin/mf-run bash -lc "cd /home/mahanfilms/roxira-platform && /home/mahanfilms/venvs/roxira/bin/python scripts/dev/run_factory_issue.py --issue <ISSUE_NUMBER> --executor opencode"'
```

### دستور ۳ — اجرای واقعی تک‌فرمانی (`--apply`) با Hydrator پایتون/نود و Self-Heal
```bash
ssh roxira-ci.local '/usr/local/bin/mf-run bash -lc "cd /home/mahanfilms/roxira-platform && /home/mahanfilms/venvs/roxira/bin/python scripts/dev/run_factory_issue.py --issue <ISSUE_NUMBER> --executor opencode --apply --output-json /tmp/factory_issue_<ISSUE_NUMBER>.json"'
```
*(برای Claude Code headless کافی است `--executor claude` قرار دهید.)*

---

## ۳. موتور اجرای پایدار روی PostgreSQL 17 — موج ۳ (`DurableWorkflowsModule`)

مسیر ماژول: `output_apps/enterprise_hub/modules/durable_workflows/`
مایگریشن رسمی و برگشت‌پذیر: `output_apps/enterprise_hub/migrations/1789900112000-DurableWorkflowsSleepAndDlq.ts`

### قابلیت‌های موج ۳:
1. **`Durable Sleep` (`ctx.sleep(sleepKey, durationMs)`):** ثبت زمان بیداری در ستون `wakeup_at` و تغییر وضعیت به `SLEEPING`؛ بدون اشغال Worker در حافظه و با بیداری خودکار در `recoverStaleWorkflows` بدون تکرار گام‌های قبلی.
2. **مدیریت و بازپخش Dead-Letter چندمستأجری:** انتقال خودکار به `DEAD_LETTER` پس از پایان `max_attempts` یا خطای `NonRetryableWorkflowError`؛ همراه با `listDeadLetters(tenantId)`، `replayDeadLetter(tenantId, workflowId)` و `cancelWorkflow(tenantId, workflowId)` با ایزولاسیون سخت `TenantScope` + `FORCE ROW LEVEL SECURITY`.
3. **پل‌های سازمانی (`adapters/enterprise-bridges.ts`):**
   - `createMoadianEnterpriseBridge`: اتصال به امضای `MoadianService.processSend`/`processPoll` و `TaxTransmissionService.process` با `ctx.sleep()` برای تاخیر استعلام و اعتبارسنجی دقیق `bigint` minor-unit (`modules/accounting/money.ts`).
   - `createXRechnungEnterpriseBridge`: محاسبه جمع خالص/مالیات/ناخالص با `bigint` minor-unit، اعتبارسنجی Schematron و ارسال Peppol با `NonRetryableWorkflowError` روی خطاهای ساختاری.
   - `createHeavyQueueDurableBridge`: اجرای قطعه‌ای (chunked) برای Workerهای سنگین BullMQ (`bulk-import`، `package-import`، `damages-queue`) همراه با `durable sleep` بین چانک‌ها.

### راستی‌آزمایی ایزوله (بدون تماس با Postgres زنده):
```bash
# مایگریشن از صفر + RLS coverage + بازگشت کامل روی کانتینر موقت tmpfs
bash scripts/dev/fresh_db_migrate.sh

# تست واحد Jest (شبیه‌ساز RLS)
npm --prefix output_apps/enterprise_hub test -- --runInBand modules/durable_workflows/durable-workflows.spec.ts

# تست واقعی Postgres 17 روی کانتینر موقت تست (roxira_app + FORCE RLS)
ROXIRA_TEST_PG_HOST=127.0.0.1 ROXIRA_TEST_PG_PORT=<PORT> ROXIRA_TEST_PG_ADMIN_USER=rx ROXIRA_TEST_PG_ADMIN_PASSWORD=rx \
  npm --prefix output_apps/enterprise_hub test -- --runInBand modules/durable_workflows/durable-workflows.pg.spec.ts
```
---

## ۴. قابلیت‌های موج ۵ (ممیزی خودکار داخل Self-Heal، ابزارهای `ty`/`oxfmt`، زمان‌بند `SKIP LOCKED` و داشبورد تله‌متری)

- **سیم‌کشی `pre_pr_auditor` و اسکنر `ty`/`oxfmt` در `run_factory_issue.py`:**
  پیش از تأیید هر اجرا، `src/factory_pipeline/local_quality.py` به‌صورت خودکار `pre_pr_auditor` و (در صورت نصب بودن روی سیستم) ابزارهای Rust **`ty`** و **`oxfmt`** را اجرا می‌کند؛ در صورت نبود آن‌ها با وضعیت `skipped` عبور کرده و در صورت خطا فیدبک ساختاریافته را به دور بعدی Self-Heal می‌دهد.
- **داشبورد فقط‌خواندنی تله‌متری ۳ خط (`scripts/dev/factory_dashboard.py`):**
```bash
# نمایش گزارش Markdown تجمیعی ۳ خط + نرخ موفقیت دور اول + هزینه هر PR
python3 scripts/dev/factory_dashboard.py --reports-dir /tmp/factory-reports --format markdown

# خروجی JSON ساختاریافته
python3 scripts/dev/factory_dashboard.py --reports-dir /tmp/factory-reports --format json
```
- **فعال‌سازی زمان‌بند پس‌زمینه Durable Workflows (فقط پس از پایان Burn-in در `2026-12-16T14:07:26Z`):**
  زمان‌بند `DurableWorkflowSchedulerService` به‌صورت پیش‌فرض خاموش است و فقط با `DURABLE_WORKFLOW_SCHEDULER_ENABLED=1` فعال می‌شود. اندپوینت فقط‌خواندنی متریک صف: `GET /enterprise-hub/ops/durable-workflows/metrics` (تحت `@Roles(UserRole.ADMIN)` و `TenantScope`).
### حالت آفلاین سرور (اجرای محلی روی مک‌بوک بدون SSH/Docker)
در زمان قطعی سرور `roxira-ci.local`، ممیزی پیش-از-پوش، تست‌های واحد پایتون و داشبورد تله‌متری مستقیماً از کلون مک‌بوک (`$HOME/dev/roxira-mac`) قابل اجرا هستند:
```bash
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
python3 -m src.factory_pipeline.pre_pr_auditor --base origin/main
python3 scripts/dev/factory_dashboard.py --docs-ops-dir docs/ops --format both
```
