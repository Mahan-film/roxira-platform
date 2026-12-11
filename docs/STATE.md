# Current state (read this first)

> **Last update: 2026-11-29 ~15:30 UTC (main hub, Claude Opus 5.5 on the Mac).**
> **Start of every session, any tool:** `bash scripts/dev/auto_handoff.sh --all` (Mac hub; others without `--all`).
> It prints live facts (main, CI, PRs, merge queue, box runners, prod, domains) from `scripts/dev/live_state.py`. **Live facts beat this file.**
> Then this file, then the newest entry at the bottom of `docs/progress.md` (the journal). Role docs: `docs/hub/HUB_START.md` (Mac hub), `docs/hub/BOX_HUB_MASTER_BRIEF.md` (laptop), `GEMINI.md` + `.agents/skills/process-queue` (Antigravity lanes).
> Continuity rule: live numbers come from the script; this file holds rules, priorities, decisions and next steps; the journal holds what each session did. Replace lines here, never append history.

Owner speaks Persian: reply in Persian; code, commits, docs in English. Never name the owners' country ("the default pack"). Never raise the hosting-location topic.

## Products and priority
- **Roxira OS** (roxira.ir default pack, roxira.net global): multi-tenant ERP/accounting/CRM/HR/tax on NestJS + Next.js. 38 backend modules (`output_apps/enterprise_hub/modules/`).
- **Smart Judge** (ghazihoushmand.ir): legal AI on the Python AI core (`output_apps/generated_modules/smartjudge/`), hybrid retrieval (BM25 + dense + as-of filters), post-answer verifier, voice/phone line.
- **Priority 1 (owner):** automatic accounting for the default pack. Gate: **#1473** (S1-S12 end-to-end acceptance, green CI job link on `main`). Frozen until it is green: non-default packs (DE, Gulf, secondary), billing R31, R27/R28, R33 upgrades.
- Smart Judge reliability stays a hard floor (a broken chat is an urgent incident).
- Business work (entity, pricing, pilots) is paused until the product is done (owner, 2026-11-16).

## Owner decisions in force
- **Blanket approval authority to the hub (2026-11-26).** The gate's `OWNER-OK #<PR> <sha7>` still needs account id `243877284`; otherwise the hub quotes the owner's sentence and merges.
- Repo stays **PUBLIC** until the heavy product work is done; no GitHub Team plan; the box takes CI before any private flip (`docs/ops/PRIVATE_FLIP_CHECKLIST.md`).
- Free models first, paid only as fallback; customer data may improve the service (terms must say so); private-data option = ZDR providers only (`docs/strategy/research/PROVIDER_DATA_POLICY.md`).
- Lowest cost; open-source runtime licences only (MIT/Apache/BSD/ISC); no consumer login on unattended agent paths (R22).
- Deep research runs in the owner's Gemini; the hub writes prompts and light-checks results.

## Merge rule (lesson 37) — every merge is a production write
- Autodeploy pulls `main` about every 5 min (smoke + auto-rollback; it requires `Pytest (unit)` green even though the ruleset does not).
- Valid VERDICT: a `github-actions[bot]` comment starting `Cross-family review` that names a prefix of the CURRENT head, family not google/gemini for lane accounts (`mahan-films`, `mahansudo`), last line `Verdict: no blocker`. No truncated critical file.
- CI green at job level; read EVERY comment newer than the head (any author) and stop on `Verdict: blocker` or `BLOCKER:`.
- Not Held: **#1309 #943** (`do-not-merge`). Not draft, `needs-human` or `[needs owner]` unless the hub reviewed it by hand.
- Protected paths (migrations, auth, payment, Dockerfile.prod, deploy scripts, workflows, nginx, prod compose) and **B1 core** (Smart Judge core prompts/algorithms, billing, pricing, tax rules, all `country_packs/**`) are hub-reviewed only, never via the `merge-queue` label.
- How: GitHub merge queue (ruleset `main-protection`: squash, ALLGREEN, 5 per group): `gh pr merge N --auto --match-head-commit <full sha>`.
  Fast evaluation of the whole queue: run the real gate in dry-run from the Mac with a scratch copy of `scripts/ops/ci_box/merge_gate/merge_gate.example.toml` (`dry_run = true`, `proxy = ""`, `dispatch_review_desk = false`, `approver_ids = []`, `owner_approver_ids = [243877284]`): `python3 scripts/ops/ci_box/merge_gate/merge_gate.py --config <copy> --dry-run`.
- Ruleset required checks: Detect changes, Secret scan (new commits only), Undefined names, System inventory up to date, Frontend gate, Backend (tsc + jest + Postgres specs). Aligning them with `check_ci.py` and the gate is open in #1517.

## Machines and control plane
- **Mac** (owner): main hub (this role, any tool; `docs/hub/HUB_ROLE.md`), Antigravity lanes, worktrees on the external SSD via `scripts/dev/lane_env.sh`. GitHub is the control plane: #592 (WAVE / HUB -> LANES / REPORT), #965 (ASK-BOX / BOX-HANDBACK).
- **Laptop `roxira-ci`** (box hub, gh `mahansudo`): JIT CI runners, polling merge gate, backups, phone stack. The Mac hub never SSHes into it.
  Outage 2026-11-26 06:52 -> 11-28 21:12 UTC: the box proxy upstream died (alerts could not leave on the same path), then a clean poweroff. BOX-HANDBACK on #965 (2026-11-29); HUB-ANSWER decisions on #965:
  - Gate **KILL stays on** until the hub posts `HUB: box gate may resume` (after the hub's drain). Gate synced to #1484 (`queue_mode = "github"`, B1/nginx globs, `owner_approver_ids = [243877284]`, `approver_ids = []`). Until `hub_ids` (#1557) lands, the hub stops a PR by removing its `merge-queue` label, not with a `BLOCKER:` comment.
  - R22: the `roxira-bridge` write runs are stopped (consumer login); orch v0 (#1079) on the free gateway replaces it later.
  - Nightly mirror was broken since 11-22, fixed (#1552). Static runner `roxira-ci` retired and deregistered; only JIT runners remain.
  - Box rows: owner + box B1 dockerd proxy drop-in, B4 registry cache, B6 restore drill, B8 resource limits, B10 phone fix. Lane issues: B2 #1553, B3 #1554, B5 #1555, B7 #1556, `hub_ids` #1557, lessons #1558.
- **`CI_RUNNER_MODE=hosted`** since 2026-11-28 22:00 UTC (box dockerd pulled registries direct, now blocked from this network). Back to `main` only after B1 plus a box `runner registry pulls OK` on #965, preferably after B2. `scripts/ci/pick_runner.sh` sends PR and merge_group jobs to hosted runners anyway. Never set `CI_RUNS_ON`.
- **Production `srv1`** (`ssh roxira-prod`, read-only for inspection): 4 vCPU arm64, 7.5 GiB RAM, 75 GB disk, about 20 containers (incl. Twenty CRM still running, licence: unmodified only), 32 roxira timers, backups (restic DR, Telegram and Neon off-site). Never `docker image prune -a` (rollback needs `:prev`).
- Domains behind Cloudflare; TLS renews automatically (check days left with `live_state.py --sites`).

## Fleet (Antigravity)
- Lanes are stateless queue workers: `GEMINI.md` rules + `.agents/skills/process-queue` (claim, worktree, test, PR, `merge-queue` label, never merge). Active: L1-L12, P1, M1 (labeler), M2 (conflicts/red CI), M3 (main/deploy health). DQ and RV1-RV8 retired; L8 takes orphaned PRs.
- WIP 8 open PRs per lane; rounds of 8-12 PRs; one push per PR per round; lanes never reply to ruff/ESLint inline comments and never dispatch the review desk.
- Owner guide: `docs/owner/ANTIGRAVITY_GUIDE_FA.md`. Prompts: `docs/antigravity/PROMPTS_FA.md`.

## Research map (owner-run deep research, digested 2026-11-29)
Source files: `docs/strategy/research/` (R1-R36 digests win over RAW/GEMINI), `docs/research/`. Winners where reports conflict:
- Infra: one compose prod host; Valkey replaces Redis (prod still redis:7); Qdrant 1.20.2 pending; WAL-G built but off; build images off prod (design `#1529`); phone stack moves off the CI laptop before real calls (R20 D6). Rejected: OpenHands, Mergify, Langfuse, Temporal, Biome, Tailscale/ZeroTier free tiers.
- Accounting: Postgres modular monolith, append-only ledger, money = BIGINT minor units, AI never posts, packs are data. Gaps: gapless per-company numbering, `company_id`, hash chain trigger (#964), import batch rollback, some reports.
- Smart Judge: open rows are `rag_traces`, version-safe answer cache, ColBERT p95 benchmark, nightly eval on the box (#987), corpus to 500 laws, voice 1.5 s p50 (small paid voice under an owner cap).

## Open decisions and known issues
- Python runtime: `Dockerfile.prod` is `python:3.11-slim` while `pyproject.toml` needs >=3.13 (owner choice 3.13 vs 3.14 in Held #1309).
- Prod: swap about 4 GiB used, disk about 75%; builds run on prod (fix: build off prod). #1200 Postgres/PgBouncer recreate not done.
- `[needs owner]` CI/ops PRs from the Gemini audit wait for hub review: #1495 #1500 #1514 #1517 #1521 #1522 #1524 #1525, plus #1410 (auth + migration).
- 164 OSV findings (#1031); CSP enforced on all 3 domains (T216; strict nonce script-src Report-Only rollout in Next.js middleware #1653); Ruff about 14k violations (non-blocking, report-only).
- Box CI port 5432 collisions until #1524 lands. Mac: many worktrees; clean per branch only, never bulk.

## Next steps (hub)
1. Done 2026-11-29: drain finished (17 merged), `HUB: box gate may resume` posted on #965, round-2 pack (#1591, round-agnostic) and notes g/h on #592; cross-family review of ~40 held PRs: hub `BLOCKER:` comments on #868 #1410 #1428 #831 #963 #1229 #1514 #1517 #1521 #1531 #1532 #1578.
2. Owner sentence pending (protected, reviewed as correct): #1446 #1495 #1522 #1524 #1525 #1500 #1452 #1536 #1573 #1574 #1565 #1570 #1513. Merge one at a time in that order with deploy checks; #1568 after #1565 + fresh desk; #1427 after a Qdrant snapshot.
3. Mac LaunchAgent `ir.roxira.reviewdesk` (hourly, `~/Library/Application Support/roxira-hub/hourly.sh`) dispatches the review desk and enqueues green data-only `relay/*` PRs (GitHub cron fired only every 6-9 h: that was the review bottleneck). Durable fix in repo: relay_publish.sh should update one open relay PR instead of opening supersets.
4. Set `CI_RUNNER_MODE=main` once the box reports registry pulls OK; tick #1473 boxes only from the L11 coverage map.
5. Infra: build off prod (#1565/#1568), image diet (#1570), Valkey, Qdrant 1.20.2, phone stack off the laptop.
- Antigravity: Claude never drives `agy` (official FAQ: wrapping agy in Claude Code/OpenCode on consumer plans is a ToS breach; account risk). Hand work over via #592 notes + the pack.

## Key documents
`docs/hub/SYSTEM_OVERVIEW.md` (map), `docs/SYSTEM_MAP.md` (inventory), `docs/antigravity/LANE_RULES.md`, `docs/agents/LESSONS.md`, `docs/ops/PRIVATE_FLIP_CHECKLIST.md`, `docs/strategy/research/R36_DIGEST.md`.
