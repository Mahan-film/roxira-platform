# R41–R45 Digest: Software Factory, Unified `/app/*`, Bi-Temporal Retrieval, PG 17 / Valkey & 1405 Default-Pack Statutory Decisions

> **Status:** Sanitized architecture digest (R41–R45, `2026-12-10`, lane `L12` against `origin/main` @ `d7795441f`)  
> **Scope:** Consolidates accepted decisions from R41–R45 (`HUB -> LANES 2026-12-10 r1` and `WAVE 45`), separating what is already landed on `origin/main` from queued implementation rows.  
> **Guardrails:** Strictly zero country names (`the default pack` only), zero IPs, zero ports, zero VPN/proxy recipes, and zero secrets. Every runtime dependency must use a permissive SPDX licence: `MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `PostgreSQL`, or `CC0-1.0` (`GPL`, `LGPL`, `AGPL`, `MPL`, `SSPL`, and `BUSL` are banned in runtime).

---

## 1. Software Factory & CI Throughput (R41–R45)

### Landed on `origin/main`
- **Token-lean lane control plane:** `scripts/dev/live_state.py --lane <LANE>` extracts WIP counts, lane issues, the matching `## WAVE` section, newer `HUB -> LANES` notes, and recent 2 h claims; `.agents/skills/process-queue/SKILL.md`, `docs/antigravity/LANE_RULES.md`, and `docs/antigravity/AUTOMATIONS.md` standardize stateless execution; `scripts/dev/claim.sh`, `scripts/dev/lane_env.sh`, and `scripts/dev/lane_preflight.sh` enforce per-PR worktrees on the external SSD and pre-flight checks.
- **Planning, reporting & guardrails:** `scripts/dev/wave_gen.py` drafts wave queues, `scripts/dev/verify_agent_report.py` verifies report PR SHAs/CI/reviews against live GitHub, `scripts/dev/repo_map.py` builds deterministic symbol maps, `scripts/ci/pick_runner.sh` selects runners, and `scripts/ops/ci_box/merge_gate/merge_gate.py` drives the box merge gate.

### Accepted / Queued (WAVE 45)
- **Fast local pre-push & multi-arch builds (`L1`, `needs-human` on workflows):** Add a `<90s` `--affected` `pre-push` mode, a hotspot-split registry design for `app.module.ts` and `nav-menu.ts`, `linux/amd64` / multi-arch support in `.github/workflows/build-images.yml`, and a permissive runtime SPDX licence gate (`#1071`).
- **Automated benchmarks (`L1`):** Measure `uv` vs `pip` and `tsgo` vs `tsc` (`TECH_RADAR §2` `>= 30%` speedup gate) in doc-only PRs before any workflow change.

---

## 2. Unified `/app/*` & Dual-Domain `CountryPack` Architecture

### Landed on `origin/main`
- **Single Next.js multi-host app:** `output_apps/enterprise_hub/frontend/src/middleware.ts`, `output_apps/enterprise_hub/frontend/src/lib/seo/site-domains.ts`, and `output_apps/enterprise_hub/frontend/src/lib/seo/canonical.ts` route three distinct brand experiences (`ghazihoushmand.ir`, `roxira.ir`, `roxira.net`) from one deployment without brand leakage.
- **Unified `/app/*` shell & pack contract:** `output_apps/enterprise_hub/frontend/src/app/app/layout.tsx` and `output_apps/enterprise_hub/frontend/src/lib/nav-menu.ts` host the unified workspace; `output_apps/enterprise_hub/modules/country_packs/country-pack.types.ts`, `country-pack.registry.ts`, `country-pack.context.ts`, and `country-pack.interceptor.ts` isolate locale, calendar, currency exponents, chart templates, and statutory parameter keys behind `CountryPack` ports (zero hardcoded statutory figures in pack interfaces).
- **Manifest baseline:** `output_apps/enterprise_hub/frontend/src/app/manifest.ts` currently serves a full manifest only for the legal brand and a minimal manifest for Roxira hosts.

### Accepted / Queued (WAVE 45)
- **Bi-directional CSS discipline (`L6`, `L9`):** All `/app/*` UI parity work (`#1473` S1–S12) must use logical Tailwind CSS properties (`ms-*`, `me-*`, `ps-*`, `pe-*`, `text-start`) and `formatMoneyRial` so `/app/*` works cleanly in both RTL and LTR.
- **Installable 3-brand PWA & SEO/accessibility budgets (`L6`, `L11`, `L3`):** Add PNG `180`/`192`/`512`/maskable icons and host-aware `appleWebApp` metadata (`#1652`), per-host SEO contract tests (`#1656`), Lighthouse/axe budgets (`#1654`, `needs-human`), and nonce-based CSP removing `'unsafe-inline'` (`#1653`, `needs-human`).
- **Scope freeze:** Non-default country packs remain frozen until `#1473` (default-pack automatic accounting E2E gate) is green on `main`.

---

## 3. 500-Law Bi-Temporal Retrieval & GPL-Free Voice Prep (`smartjudge/**`, B1 Core)

### Landed on `origin/main`
- **Retrieval & normalisation core:** `output_apps/generated_modules/smartjudge/smartjudge_module.py` orchestrates retrieval/inference; `output_apps/generated_modules/smartjudge/persian_norm.py` and `output_apps/generated_modules/smartjudge/legal_tokenize.py` align search text normalisation (`text_display` vs `text_search_norm`); `output_apps/generated_modules/smartjudge/legal_graph/law_ingester_pipeline.py`, `lightrag_engine.py`, `qdrant_cloud.py`, `onnx_bge_m3.py`, and `reranker.py` implement the graph/vector/ONNX/reranker seams (feature-flagged off by default where unvalidated).

### Accepted / Queued (WAVE 45, all `needs-human`)
- **3-head `BAAI/bge-m3` ONNX INT8 + Qdrant `ColBERT MaxSim` (`L4`, `#1532`):** Advance behind the 70-question Recall@5 evaluation gate; finish `#1528` (T255 strangler-fig part 1), `#1432` (pinned safetensors/ONNX revisions via `embed_revisions.py`), and `#1437` (unified search normalisation preserving legacy `_md5`/`point_id` hashing).
- **Standards-based bi-temporal corpus (`L4`):** Add deterministic `AKN 3.1 / ELI` `unit_urn` parser and bi-temporal validity schema offline unit tests (zero paid API calls), followed by `#982` (1-hop citation CTE), `#983` (version-safe L0/L1 cache), `#984` (`rag_traces` monthly partitions + `FORCE RLS`), `#1063`/`#1064` (strict collection separation & outbox reconciliation), and `#1562` (Qdrant on-disk + scalar int8 behind the eval gate).
- **GPL-free voice stack:** Runtime TTS/phonemisation keeps permissive Apache-2.0/MIT components only (no GPL runtime dependencies).

---

## 4. PostgreSQL 17 RLS, Valkey Right-Sizing & Local Box Host Kit

### Landed on `origin/main`
- **Production stack & RLS verification:** `docker-compose.prod.yml` pins PostgreSQL 17 and resource bounds (`Twenty CRM` services already removed from `docker-compose.prod.yml`); `scripts/dev/rls_coverage.sh`, `scripts/dev/rls_allowlist.txt`, `docs/security/FORCE_RLS_GAP.md`, and `output_apps/enterprise_hub/modules/access/rls/tenant-rls-all-tables.pg.spec.ts` enforce `FORCE ROW LEVEL SECURITY` and `roxira_app` (`NOSUPERUSER NOBYPASSRLS`) verification; `scripts/ops/ci_box/root_runner/roxira-root`, `scripts/ops/ci_box/02_root_disk_proxy.sh`, and `scripts/ops/ci_box/03_root_phone_user_proxy.sh` manage the box runner host.

### Accepted / Queued (WAVE 45)
- **Compose slimming & Valkey `9.2.1` (`L1`, `#1578`, `needs-human`):** Standardize on Valkey `9.2.1` (`BSD-3-Clause`) with `mem_limit: 384m` and `maxmemory 144mb` so `BGREWRITEAOF` `fork()` never OOMs, and remove unused `Twenty CRM`, `LiteLLM` + `keypool_db`, and `SearXNG` references from compose files.
- **PostgreSQL 17 RLS hardening (`L3`, `needs-human`):** Complete `#1637`, `#1537` (`user_totp` `FORCE RLS`), `#1192` (system-posted control accounts), and `#831` (zero-downtime `roxira_rls` PgBouncer alias, `server_reset_query_always = 1`, `REVOKE MAINTAIN` from `roxira_app`, and empty-string-safe `NULLIF(current_setting('app.current_tenant', true), '')::uuid` policy audit).
- **Linux `roxira-ci` local host kit (`L7`, offline unit-tested, `NEEDS BOX RUN`):** Add `local_host` Compose + Postgres/Qdrant restore scripts from `/opt/roxira_backups` onto `/srv/data/roxira-host` (keeping hot DB/WAL on NVMe and cold snapshots/backups on `/srv/data` HDD), declarative `cloudflared` (`Apache-2.0`) tunnel templates for `ghazihoushmand.ir`, `roxira.ir`, and `roxira.net` (zero secrets/IPs), plus Ubuntu 26.04 headless drop-ins (`99-headless.conf`, `UPower` guard) and a `registry:3.1.2` pull-through cache script under `scripts/ops/ci_box/`.

---

## 5. 1405 Default-Pack Statutory & Accounting Decisions

### Landed on `origin/main`
- **Payroll & statutory export scaffolding:** `output_apps/enterprise_hub/modules/hr/statutory/payroll-rates.ts`, `output_apps/enterprise_hub/modules/hr/services/payroll-calculator.ts`, `annual-close.ts`, `wage-tax-files.ts`, `dbf-file.ts`, and `insurance-list.ts` implement pure integer-rial payroll calculation and year-end close reconciliation while keeping unverified export layouts gated (`uploadReady: false`).
- **Tax & seasonal reporting:** `output_apps/enterprise_hub/modules/tax_compliance/services/moadian.service.ts`, `moadian-compliance-policy.service.ts`, and `output_apps/enterprise_hub/modules/tax_compliance/controllers/seasonal-report.controller.ts` handle e-invoice preflight/transmission policy and seasonal compliance exports.

### Accepted / Queued (WAVE 45, `needs-human` on tax rules & migrations)
- **1405 payroll & withholding thresholds (`L5`):**
  - Art. 84 wage-tax table: `4,800,000,000` annual ceiling (`400,000,000`/month) in minor units with progressive `10 / 15 / 20 / 25 / 30%` brackets.
  - Art. 91 Cl. 10 year-end bonus exemption cap: `1/12` (`400,000,000`); Art. 91 Cl. 13 non-cash benefit cap: `2/12` (`800,000,000`).
  - Art. 101 civil-partnership relief: `2,800,000,000` single / `5,600,000,000` max 2-partner cap (spouses count as 1 partner).
  - Separate the 4 statutory exempt allowances (housing `30,000,000`, food `22,000,000`, child `16,625,550`, family `5,000,000` minor units/month) from taxable discretionary welfare.
  - Art. 163 medical contract withholding: `10%` rate without Art. 199 penalty.
- **Statutory file exports & byte-level gating (`L2`):** Produce UTF-8 comma-delimited salary tax `WP` (`23` cols) and `WH` (`39` cols) sanitizing ASCII `,` to `،` and neutralising spreadsheet formulas (`=`, `+`, `-`, `@`); gate binary `DBF` v6 (`DSK_RATE = 27`) strictly behind a byte-level header fixture check (never invent unverified header bytes).
- **Seasonal VAT & e-invoice credit integrity (`L10`):** Forbid e-invoice input-credit reductions in the manual purchase-decrease adjustment row (restricting that row to pre-cutover off-system adjustments only), while retaining Art. 169 (`ttms`) seasonal export for off-system/petty trades.
- **Gapless numbering (`L2`, `L5`):** Replace random/sequence gaps (`#1242`, `#1289`, `#1648`) with table-driven Late-Assignment gapless numbering (`fin_document_counters`) so rolled-back transactions leave zero gaps.
