# Lessons for every agent (read before every task)

These are real mistakes found in review. Each line is a rule. Reviewers add a line when they find a new mistake. Do not delete lines.

## Never hide from a check
1. Never rename, move or split a file so that a test, lint or guard stops seeing it. Example: `x.controller.ts` → `x.routes.ts`, which skipped `permission-matrix.spec.ts` (#636, #640). If a check fails, fix the cause, or write in the PR body why it fails.
2. Never weaken, skip or delete a test to make CI green. Never use `--no-verify`.

## Say what is not wired
3. A new Nest module must be imported in `app.module.ts`, and a new page needs a menu entry in `nav-menu.ts`. If you may not edit those files, add a section **"Coordinator must add"** to the PR body with the exact lines. Otherwise the feature is not live and must not be reported as done (#636, #640).
4. "Ready" means mergeable and wired. Check `gh pr view <n> --json mergeable` before you report a PR as ready (#448, #449 were reported ready while CONFLICTING).

## Tenant isolation (RLS)
5. CI connects as the superuser `postgres`, so RLS errors never show in CI. Production connects as `roxira_app` (NOSUPERUSER NOBYPASSRLS). Every pg spec for tenant tables must run the **real repository or service methods** as such a role (#618).
6. Every query on a tenant table runs inside `TenantScope`. This includes workers, crons and other modules' joins. Find every caller with `git grep` on the table and entity names before you enable FORCE RLS (#618).
7. Tables read before the tenant is known (login, refresh, invites, public forms) must not get a tenant-equality policy. They need their own design (#618).

## Money, data, text
8. Money is bigint minor units through `modules/accounting/money.ts`. In the UI use `formatMoneyRial`. Never use `Number()`, `parseFloat` or float division (#593: a missing «ریال»).
9. User-built queries: identifiers come from a whitelist, values are bound parameters, and nothing is interpolated. CSV export neutralises `= + - @` at the start of a cell.
10. Help pages describe only what the code does today. Check every route, label and role against the code. An API with no page must say so plainly (10 help PRs needed 1 to 9 fixes each).
11. Use only fields that exist in `frontend/src/types` and the real entities. Never invent a column or an endpoint.

## Process
12. Plan first: put the plan as the first PR comment. One task per PR, and stay inside your area's files.
13. Before reporting, list exactly what you did **not** check.
14. A log-only "shadow" flag must keep the old decision authoritative and only log the diff; if turning it on changes who gets access it is not shadow mode (#634).
15. A new Nest module must provide every provider it injects. `AccessModule` exports `AuditService` but not `TenantScope`; registering such a module unseen fails app boot (#636, #640).
16. Check that the role that must call an endpoint can pass its guard: `members:approve` is owner and admin only, so named approvers and delegates were always refused (#636).
17. A page guard must match the server rule: the payroll page was admin-only in the browser while the server allowed hr, and the server allowed admin and read_only to payslips (#634).
18. Idempotency: the same key with a different body is a 409 (store a request fingerprint), and take a lock before the insert so a skipped insert never runs a numbering trigger and burns a number (#638).
19. A page calls the real proxy through `lib/api/*-client.ts` (`/api/backend/...` with the auth client), never a made-up `/api/proxy/...` path with a bare `fetch` (#640).
20. User-built SQL: validate aliases against a strict pattern, bind LIMIT and OFFSET, validate value types per column, and add an injection attempt to the pg spec (#640).
21. Every file path, spec name and PR number in a report or audit must be one you opened. Run `git cat-file -e origin/main:<path>` on each cited path before posting (#671 cited four files that do not exist and marked all 29 #230 lines complete).
22. A REPORT row names only a PR you opened or pushed in this wave, with its current head SHA. Never reuse an old PR number for a task you did not do (WAVE 4 listed T59 as "PR #134 MERGED": #134 is from October and the tour was never run). An issue is not a PR.
23. Before reporting a PR as done, read its latest `Cross-family review` comment. A `Verdict: blocker` for the current head means the task is not done.
24. Copy UI text, field names and error codes from the real source file before you write a spec (WAVE 4 #681 asserted four labels and a 400 that do not exist; #644 read `total_amount` where capture drafts store `total`).
25. A permissive default (`roleKey = 'owner'`, a missing setting treated as allowed) is a security bug. Fail closed (#675).
26. Global `ValidationPipe` with `enableImplicitConversion: true` coerces non-empty strings like `"false"` to boolean `true` before `@IsBoolean()`; preserve raw `obj[key]` with `@Transform` before `@IsBoolean()` and cover with supertest `ValidationPipe` specs.
27. Spreadsheet XLSX readers can return 5-digit Excel serial dates as strings rather than JS numbers; handle numeric serial strings too and verify with an XLSX serial-date fixture test.
28. Never silently return null -> 0n on malformed non-empty spreadsheet money cells; throw 400 citing column and row number.
29. CI now fails PRs that add float math on money, raw `DataSource` queries on tenant tables, hard-coded model ids or plaintext secret columns (`scripts/ci/check_agent_guards.py`, job `agent-guards`). Run `python3 scripts/ci/check_agent_guards.py` before you push; fix the cause, and use `// money-ok:`, `// tenant-scope-ok:`, `model-ok:` or `// secret-ok:` with a reason only when the finding is truly not a defect (T207).

## Hub and review process (2026-11-21)
30. Check CI at job level, not run level. A workflow run can say "success" while `Pytest (unit)` is failed or skipped. Read the job conclusion on the PR head (and on main after a merge) before you say "green" or "fixed".
31. Merge only on a review-desk verdict `no blocker` for the PR's current head SHA. Your own read of the diff is not a verdict. Dispatch the desk once; it reviews at most 8 PRs per run and a second dispatch cancels the pending run. Count the PRs without a verdict at their head first so the one you need is in the batch.
32. Probe free tiers once, spaced apart. Back-to-back probes and test loops spend the provider's free quota and produce timeouts that look like a dead model. Do not report a group as broken from one burst; fix missing per-request timeouts and fallbacks instead.
33. A test module must have no side effects at import time (no `sys.path` edits, no `git`, no network, no module-level imports of code under test that run work). Load modules in `setUpModule` or a fixture (#1195).
34. Production approval comes only from the current chat in the owner's explicit sentence. A prompt log or an earlier session's "yes" is not approval for a new write.
35. A secret never goes into a file on the Mac outside `~/Secrets/roxira` (not `~/Desktop`, not a synced folder) and never over AirDrop. Move it by the clipboard relay in STATE.md "Hub discipline". The hub never SSHes to the Linux box: GitHub notes are the channel.
36. After `git fetch`, read `git show origin/main:docs/STATE.md`, not the copy in an old worktree. Say what you do not know before you act, and ask the owner when the infrastructure is unclear.
37. Before a merge, read every PR comment newer than the head commit, not only the latest desk comment: any `Verdict: blocker` (desk or a hub re-review) blocks it. #1197 merged on a desk "no blocker" while a hub re-review at the same head said blocker.
38. Never trust a doc for live state. Start with `bash scripts/dev/auto_handoff.sh` (live facts from `scripts/dev/live_state.py`). On 2026-11-26 the CI laptop went offline and nothing merged for 2.5 days because no session looked at the box heartbeat; the script now flags a stale heartbeat as "box looks DOWN". When the box is down, the hub can still drain verified PRs through the GitHub merge queue from the Mac (CI falls back to hosted runners), in batches of 5 with a main CI and prod deploy check after each.
39. A `merge-queue` label on a PR that touches a B1 path (`country_packs/**`, smartjudge core, tax rules, nginx) is a lane mistake: remove the label and review by hand. An old gate config without the B1 globs would merge it.
40. A heartbeat must prove the dependencies the work needs (registry, package indexes), not only that a process runs.
41. Alerts need an independent path: the same upstream cannot carry its own failure alert.
42. Make every gate's "who counts" list explicit per power (approve, hold, override); one list for several powers broke the hub-blocker rule silently.
