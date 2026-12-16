# دفترچه پیگیری استراتژی خط ۳ (کارخانه خودکار و اجرای پایدار — Lane 3 Ledger)

این سند وضعیت کلان استراتژی خط ۳ پروژه Roxira Platform، زنجیره PRها، مایگریشن‌های PostgreSQL 17، آمار تست‌ها و نقشه فعال‌سازی پس از پایان قفل Burn-in (`2026-12-16T14:07:26Z`) را ثبت می‌کند.

---

## ۱. جدول وضعیت زنجیره تحویل‌های خط ۳

| موج / بسته | PR | شاخه | پایه (Base) | مایگریشن PostgreSQL 17 | وضعیت |
|---|---|---|---|---|---|
| **موج ۱ (پایه F1/F2/F3)** | `#1791` | `agent/mahan/factory-v2-and-dbos` | `main` | — (اسکیما مرجع ایزوله) | جایگزین‌شده توسط `#1794` |
| **موج ۲ (لانچر + اتصال Postgres)** | `#1794` | `agent/mahan/factory-v2-autonomous-and-dbos` | `main` | `1789900111000-CreateDurableWorkflowsTables.ts` | `OPEN` (آماده مرج پس از `#1792` و `OWNER-OK`) |
| **موج ۳ (Durable Sleep + DLQ + uv)** | `#1795` | `agent/mahan/lane3-wave3-dbos-dlq-uv` | `main` | `1789900112000-DurableWorkflowsSleepAndDlq.ts` | `OPEN` (مرج ترتیبی پس از `#1794`) |
| **موج ۴ (Pre-PR Auditor + Batch + Events + Admin API)** | PR موج ۴ (Stacked) | `agent/mahan/lane3-wave4-factory-batch-and-events` | `agent/mahan/lane3-wave3-dbos-dlq-uv` | `1789900113000-CreateDurableWorkflowEventsTable.ts` | `OPEN` (مرج ترتیبی پس از `#1795`) |

---

## ۲. پوشش قابلیت‌ها و آمار راستی‌آزمایی

| محور فنی | فایل‌های کلیدی | پوشش تست و گیت |
|---|---|---|
| **کارخانه V2/V3 — مسیریابی چندمدلی و Self-Heal** | `output_apps/ecosystem_core/src/factory/agent_runner.py`, `src/factory_pipeline/provider_pool.py`, `src/factory_pipeline/self_heal.py` | KeyPool (`127.0.0.1:4000`) + چرخش ۱۹ کلید `.env`، صفر model-id هاردکدشده، Self-Heal تا ۲ دور با `task_caps.py` |
| **لانچر تک‌فرمانی و Hydrator سریع پایتون** | `scripts/dev/run_factory_issue.py`, `src/factory_pipeline/python_hydrator.py` | پیش‌فرض اکید `--dry-run`، `AGENT_RUNTIME=ci-box` + `AGENT_USE_WORKTREE=1`، `uv sync --frozen` (`UV_LINK_MODE=hardlink`) با Fallback محلی ۳ms |
| **ممیز پیش-از-پوش (Pre-PR Auditor)** | `src/factory_pipeline/pre_pr_auditor.py`, `src/factory_pipeline/test_pre_pr_auditor.py` | شکار لینک Markdown خراب، `stdout + stderr` ناامن، ماژول ثبت‌نشده NestJS، نقض قفل مسیر، سکرت و model-id هاردکدشده |
| **ارکستراتور اجرای دسته‌ای (Batch)** | `scripts/dev/run_factory_batch.py`, `src/factory_pipeline/test_run_factory_batch.py` | پیش‌فرض `--dry-run`، سقف `--max-batch-usd`، تشخیص خودکار هم‌پوشانی مسیرها (`task_contract.parallel_safe`) و تبدیل خودکار به صف ترتیبی |
| **موتور Durable Workflows (DBOS-style MIT)** | `output_apps/enterprise_hub/modules/durable_workflows/` | Checkpoint، Idempotency، `durable sleep` (`SLEEPING`/`wakeup_at`)، `durable recv/sendEvent` (`WAITING_EVENT` + جدول `durable_workflow_events`)، DLQ + Replay چندمستأجری |
| **پل‌های سازمانی و کنترلر ادمین** | `adapters/enterprise-bridges.ts`, `controllers/durable-workflows-admin.controller.ts` | مؤدیان (`MoadianService`/`TaxTransmissionService`)، XRechnung (`bigint` minor-unit)، صف‌های سنگین BullMQ، کنترلر `@Roles(UserRole.ADMIN)` با `TenantScope` و DTO سخت‌گیرانه |
| **راستی‌آزمایی PostgreSQL 17 و امنیت** | `durable-workflows.pg.spec.ts`, `fresh_db_migrate.sh`, `Squawk`, `gitleaks` | `roxira_app` (`NOSUPERUSER NOBYPASSRLS`) + `FORCE ROW LEVEL SECURITY` + `rls-coverage: OK` + بازگشت کامل تک‌فرایندی همه مایگریشن‌ها + صفر نشت سکرت |

---

## ۳. نقشه فعال‌سازی پس از پایان قفل Burn-in (`2026-12-16T14:07:26Z`)

1. **ادغام ترتیبی زنجیره خط ۳ (با `OWNER-OK` به دلیل مایگریشن‌ها):**
   - ادغام `#1794` ← بازپایه و ادغام `#1795` ← بازپایه و ادغام PR موج ۴ (بر پایه `main`).
2. **اجرای مایگریشن‌های Postgres 17 روی محیط استقرار:**
   - اعمال `1789900111000`، `1789900112000` و `1789900113000` از طریق پایپ‌لاین استاندارد (`npm run migration:run`) و تأیید `rls_coverage.sh`.
3. **روشن کردن درگاه نسل بعد KeyPool (`Bifrost` روی `127.0.0.1:4000` — خط ۲):**
   - به محض بالا آمدن پورت `4000`، `provider_pool.py` بدون تغییر کد به‌طور خودکار ترافیک کارخانه را از `pool/agent-strong-free` ← `pool/agent-free-paid` عبور می‌دهد.
4. **به‌روزرسانی ابزارهای Rust / Permissive روی `roxira-ci.local` (بدون `sudo`):**
   - نصب user-space **`uv`** و **`ty 1.0`** (MIT/Apache-2.0) برای فعال‌سازی مسیر `uv-sync-frozen` در `python_hydrator.py` و تایپ‌چک فوق‌سریع در حلقه Self-Heal.
   - جایگزینی `prettier` با **`oxfmt`** (Rust, MIT) کنار `oxlint` و `TypeScript 7`.
   - مهاجرت ایمیج کش/صف از `redis:7` به **`valkey`** (`BSD-3-Clause`).
5. **مهاجرت تدریجی Workerهای حساس به `DurableWorkflowEngine`:**
   - فعال‌سازی پل‌های `createMoadianEnterpriseBridge`، `createXRechnungEnterpriseBridge` و `createHeavyQueueDurableBridge` همراه با وب‌هوک‌های `emitWorkflowEvent` برای کالبک زیبال و استعلام مؤدیان.
