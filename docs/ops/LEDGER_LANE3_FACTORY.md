# دفترچه پیگیری استراتژی خط ۳ (کارخانه خودکار و اجرای پایدار — Lane 3 Ledger)

این سند وضعیت کلان استراتژی خط ۳ پروژه Roxira Platform، زنجیره PRها، مایگریشن‌های PostgreSQL 17، آمار تست‌ها و نقشه فعال‌سازی پس از پایان قفل Burn-in (`2026-12-16T14:07:26Z`) را ثبت می‌کند.

---

## ۱. جدول وضعیت زنجیره تحویل‌های خط ۳

| موج / بسته | PR | شاخه | پایه (Base) | مایگریشن PostgreSQL 17 | وضعیت |
|---|---|---|---|---|---|
| **موج ۱ (پایه F1/F2/F3)** | `#1791` | `agent/mahan/factory-v2-and-dbos` | `main` | — (اسکیما مرجع ایزوله) | جایگزین‌شده توسط `#1794` |
<<<<<<< HEAD
| **موج ۲ (لانچر + اتصال Postgres)** | `#1794` | `agent/mahan/factory-v2-autonomous-and-dbos` | `main` | `1789900111000-CreateDurableWorkflowsTables.ts` | `MERGED` (`a2653031c`) |
| **موج ۳ (Durable Sleep + DLQ + uv)** | `#1795` | `agent/mahan/lane3-wave3-dbos-dlq-uv` | `main` | `1789900112000-DurableWorkflowsSleepAndDlq.ts` | `MERGED` (`0e0f535c0`) |
| **موج ۴ (Pre-PR Auditor + Batch + Events + Admin API)** | `#1797` | `agent/mahan/lane3-wave4-factory-batch-and-events` | `agent/mahan/lane3-wave3-dbos-dlq-uv` | `1789900113000-CreateDurableWorkflowEventsTable.ts` | `OPEN` (پس از `#1795`) |
| **موج ۵ (Scheduler SKIP LOCKED + Metrics + Self-Heal Audit + Telemetry)** | `#1800` | `agent/mahan/lane3-wave5-scheduler-and-telemetry` | `agent/mahan/lane3-wave4-factory-batch-and-events` | — (بدون نیاز به مایگریشن جدید) | `OPEN` (پس از `#1797`) |
=======
| **موج ۲ (لانچر + اتصال Postgres)** | `#1794` | `agent/mahan/factory-v2-autonomous-and-dbos` | `main` | `1789900111000-CreateDurableWorkflowsTables.ts` | `OPEN` (صف ادغام ترتیبی) |
| **موج ۳ (Durable Sleep + DLQ + uv)** | `#1795` | `agent/mahan/lane3-wave3-dbos-dlq-uv` | `main` | `1789900112000-DurableWorkflowsSleepAndDlq.ts` | `OPEN` (رفع ۲ ایراد `review-desk` انجام شد — پس از `#1794`) |
| **موج ۶ (Worker Bridges Flag-Off + Post-Burn-in L3 + Toolchain Bootstrap)** | `#1804` | `agent/mahan/lane3-wave6-worker-bridges-and-activation` | `agent/mahan/lane3-wave5-scheduler-and-telemetry` | — (بدون مایگریشن جدید) | `OPEN` (پس از `#1800`) |
>>>>>>> 5d3464186 (feat(durable,factory): Wave 7 FORCE RLS (app.tenant_id) Saga compensation & compliance adapters rebased on #1804)

---

## ۲. پوشش قابلیت‌ها و آمار راستی‌آزمایی

| محور فنی | فایل‌های کلیدی | پوشش تست و گیت |
|---|---|---|
| **کارخانه V2/V3 — مسیریابی و Self-Heal** | `agent_runner.py`, `provider_pool.py`, `self_heal.py`, `local_quality.py` | KeyPool (`127.0.0.1:4000`) + چرخش `.env`، سیم‌کشی مستقیم `pre_pr_auditor` + اسکنر اختیاری `ty`/`oxfmt` (graceful skip) داخل Self-Heal |
| **لانچر، Hydrator و اجرای دسته‌ای** | `scripts/dev/run_factory_issue.py`, `scripts/dev/run_factory_batch.py`, `python_hydrator.py` | پیش‌فرض `--dry-run`، `uv` hardlink + fallback محلی، سقف `--max-batch-usd` و صف‌بندی ضدتداخل مسیر |
| **تله‌متری و داشبورد ۳ خط** | `src/factory_pipeline/factory_telemetry.py`, `scripts/dev/factory_dashboard.py` | گزارش فقط‌خواندنی JSON/Markdown از ۳ خط، نرخ موفقیت دور اول، میانگین دورهای Self-Heal و هزینه برآوردی هر PR |
| **موتور Durable Workflows و زمان‌بند پس‌زمینه** | `durable-workflow.engine.ts`, `durable-workflow-scheduler.service.ts` | Checkpoint، `durable sleep`، `durable recv/sendEvent`، DLQ/Replay، و زمان‌بند `FOR UPDATE SKIP LOCKED` (خاموش پیش‌فرض؛ فعال با `DURABLE_WORKFLOW_SCHEDULER_ENABLED=1`) |
| **کنترلر ادمین و متریک‌های عملیاتی** | `controllers/durable-workflows-admin.controller.ts` | `@Roles(UserRole.ADMIN)` + `TenantScope`: `GET metrics`, `GET dlq`, `GET :id/steps`, `POST replay/cancel/events` |
| **راستی‌آزمایی PostgreSQL 17 (هم‌زمانی + RLS)** | `durable-workflows.pg.spec.ts`, `fresh_db_migrate.sh`, `Squawk`, `gitleaks` | تست Race Condition دو Worker هم‌زمان (`SKIP LOCKED` با صفر اجرای تکراری)، متریک‌های چندمستأجری بدون نشت، `roxira_app` + `FORCE RLS` |

---

## ۳. نقشه فعال‌سازی پس از پایان قفل Burn-in (`2026-12-16T14:07:26Z`)

1. **ادغام ترتیبی زنجیره خط ۳ (با `OWNER-OK` برای PRهای دارای مایگریشن):**
<<<<<<< HEAD
   - `#1794` ← `#1795` ← `#1797` ← `#1800`.
=======
   - `#1794` ← `#1795` ← `#1797` ← `#1800` ← `#1804` ← `#1805`.
>>>>>>> 5d3464186 (feat(durable,factory): Wave 7 FORCE RLS (app.tenant_id) Saga compensation & compliance adapters rebased on #1804)
2. **اجرای مایگریشن‌های Postgres 17:** اعمال `1789900111000`، `1789900112000` و `1789900113000` + تایید `rls_coverage.sh`.
3. **فعال‌سازی زمان‌بند پایدار:** تنظیم `DURABLE_WORKFLOW_SCHEDULER_ENABLED=1` (و در صورت نیاز `DURABLE_WORKFLOW_POLL_INTERVAL_MS=5000`) در `.env` پس از Burn-in.
4. **به‌روزرسانی ابزارهای Rust / Permissive روی `roxira-ci.local`:** نصب user-space `uv`، `ty 1.0` و `oxfmt` (که خودکار توسط `local_quality.py` و `python_hydrator.py` شناسایی می‌شوند) و مهاجرت کش به `valkey`.
5. **پایش مستمر با داشبورد تله‌متری:** اجرای `python3 scripts/dev/factory_dashboard.py --reports-dir <DIR> --format both`.
