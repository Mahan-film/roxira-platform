# Hotspot Split Design: `app.module.ts` & `nav-menu.ts` (#1739, Refs #1473)

## Problem
Parallel lane PRs repeatedly conflict on two central registration files:
1. `output_apps/enterprise_hub/app.module.ts` (NestJS root module imports)
2. `output_apps/enterprise_hub/frontend/src/lib/nav-menu.ts` (sidebar navigation groups)

## Target Modular Split
1. **Backend (`app.module.ts`):**
   - Extract domain-scoped feature barrels under `output_apps/enterprise_hub/modules/barrels/`:
     - `accounting.barrel.ts` (Accounting, FiscalYear, CostCentres, Reports)
     - `tax.barrel.ts` (TaxCompliance, Moadian, SeasonalReports)
     - `treasury.barrel.ts` (Treasury, Cheques, CashBoxes, PettyCash)
     - `operations.barrel.ts` (Invoicing, Inventory, HR, Payroll, Contracting)
   - `app.module.ts` imports only the 4–6 stable domain barrel arrays, so new modules inside a domain register in their domain barrel without touching `app.module.ts`.
   - `permission-matrix.spec.ts` continues to discover controllers via module metadata unchanged.

2. **Frontend (`nav-menu.ts`):**
   - Split `NAV_GROUPS` into per-domain modules under `output_apps/enterprise_hub/frontend/src/lib/nav-groups/`:
     - `accounting.nav.ts`, `tax.nav.ts`, `treasury.nav.ts`, `sales.nav.ts`, `inventory.nav.ts`, `hr.nav.ts`, `settings.nav.ts`
   - `nav-menu.ts` re-exports `NAV_GROUPS` in fixed order from the domain files, preserving `nav-menu.test.ts`, `orphan-pages.test.ts`, and `scripts/ci/audit_frontend_routes.py` contracts.
