# System overview: one shared map (refreshed 2026-11-28)

Every Claude account (Mac hub, box hub) and every lane reads this first. It states what exists, who does what and why. Older briefs
(`MAIN_HUB_MASTER_BRIEF.md`, `BOX_HUB_MASTER_BRIEF.md`) keep their details but this file wins where they differ. Live data beats all files: `bash scripts/dev/auto_handoff.sh`.
Never put keys, IPs, hostnames, phone numbers or personal names in git. Never name the owners' country ("the default pack").

## 1. The product and the plan
- **Roxira**: SaaS for accounting/tax, CRM, ERP, HR and an AI legal assistant **Smart Judge** (web and phone). Product first. **Priority 1: default-pack automatic accounting** (gate #1473, S1-S12);
  after it: Germany/EU, then the Gulf, then Malaysia/secondary (all frozen until #1473 is green). Digests R1-R36: `docs/strategy/research/`; rows on GitHub (newest `## WAVE` on #592).
- **Rules of the build:** free models first, paid only as a capped fallback; open source with permissive licences (MIT/Apache/BSD/ISC/CC0, no AGPL/GPL/SSPL/ELv2
  at runtime); reuse before writing; no rewrites without a measured gain; newer or faster tech only through the monthly radar (`docs/strategy/TECH_RADAR.md`, #1098).
- **Spend and decisions:** business, pricing and spend are the owners' decisions. Since 2026-11-26 the owners gave the hub blanket approval authority for production steps and protected-path merges (the gate's `OWNER-OK` still needs account id 243877284).

## 2. People, accounts, machines
| Who/what | Is | Does |
|---|---|---|
| Two owners | two people, each with their own Claude Code Pro account and their own Antigravity account | decide, relay secrets by hand, run sudo on the box |
| **Mac hub** | Claude Code on the Mac (gh `mahan-films`) | chief architect, strategy, review routing, merges, production steps, research digests, WAVE posts |
| **Box hub** | Claude Code on the Linux laptop (gh `mahansudo`) | builds and runs the laptop's infrastructure; never touches production |
| Antigravity chats | Gemini 3.8 Flash in the Antigravity app, interactive, one account per person, never automated or rotated | stateless lane workers L1-L12, P1, M1-M3 on the Mac (`GEMINI.md` + `.agents/skills/process-queue`; rules in `LANE_RULES.md`) |
| Mac | the hub's machine | hub chats, Antigravity chats, `ir.roxira.*` launchd jobs (backups pull, law watch, disk guard) |
| Linux laptop `roxira-ci` | Ubuntu 26.04, meant to be always on, home LAN, no public IP, egress locked to a local proxy, 24 GB RAM. Single point of failure: offline 2026-11-26 06:51 to 2026-11-28 21:25 UTC, which stalled all merges | **the build server** (section 4); CI falls back to hosted runners when its heartbeat is stale |
| Production `srv1` | Docker Compose stack, autodeploy pulls `main` every 5 min | the live product; read-only for everyone except the Mac hub |
Claude accounts and Antigravity are **interactive only**. No consumer login on any automated path (R22).

## 3. Stack (inventory: `docs/strategy/TECH_RADAR.md`)
NestJS/TypeScript backend (`output_apps/enterprise_hub`), Next.js frontend, Python FastAPI AI core and Smart Judge, PostgreSQL 17 with PgBouncer and RLS, Redis
(licence audit #1122; Valkey in places), Qdrant + TEI embeddings (bge-m3), LiteLLM key-pool gateway, nginx, Docker Compose, GitHub Actions, OpenCode + taskq
(SQLite) for agent runs, LiveKit + Asterisk phone stack, restic/WAL-G backups, Telegram alerts. Country packs in `modules/country_packs`.

## 4. What the Linux laptop does (target)
1. **Lanes L5-L7** without any Claude login: `roxira-orch` (issues -> taskq, WIP, REPORT comments, draft PRs, never merge) -> OpenCode -> loopback tunnel -> the
   gateway on srv1 (free providers first, capped paid last). Key `box-lanes`: agent groups only, 1 USD/day. Orch stays dry-run until #1092 (gateway health) is closed.
2. **CI/CD**: JIT runner pool and runner picker (needed before any private flip; the repo stays public for now); polling merge gate (enqueues into the GitHub merge queue);
   review desk on the box later (hosted minutes); direct-push alert.
3. **Phone stack** (LiveKit SIP + Asterisk) and nightly Smart Judge/voice evals.
4. **Backups and mirror** (`/srv/data`), egress allowlist, builder users without write tokens, redaction hook, status page, Telegram alerts only for failures.
5. Production is NOT reachable from the box except through one forwarding-only tunnel account to the gateway port.

## 5. How work flows
- Queue = GitHub issues with lane labels ordered by the newest `## WAVE` on #592 (WIP 8 open PRs per lane, rounds of 8-12 PRs). Claim with `scripts/dev/claim.sh`;
  the draft PR is the lock. Review desk (cross-family, 2-hourly cron); ready PRs get `merge-queue`; the gate (or the hub) enqueues them into the GitHub merge queue on a desk "no blocker" at the PR head (rule: `docs/STATE.md`).
  B1 core needs the hub review; protected paths need `OWNER-OK #<PR> <sha7>` from the owner approver account. The hub is a role in any tool (`docs/hub/HUB_ROLE.md`); Claude is optional.
- Mac <-> box talk through GitHub only: notes `HUB -> BOX` and `BOX:` on #592, `ASK-HUB:` and `HUB-ANSWER` on #965. No SSH from the Mac to the box.
- Secrets move only by the clipboard relay (see STATE.md "Hub discipline"); never to files outside `~/Secrets/roxira` or the box's mode-600 env files.
- Subagents (hub) work in isolated worktrees on claimed branches; hooks forbid writing into another worktree. One acting Mac hub chat at a time.

## 6. State of the build
Numbers and next steps live in `docs/STATE.md` (curated) and `scripts/dev/live_state.py` (live). This file only changes when the map changes.

## 7. Where things are
`docs/STATE.md` (now), `docs/STRATEGY_NOW.md`, `docs/ARCHITECTURE.md`, `docs/SYSTEM_MAP.md`, `docs/hub/HUB_START.md`, `docs/hub/BOX_INFRA_MISSION_PROMPT.md`,
`docs/hub/HUB_ROLE.md`, `docs/ops/BOX_LANE_RUNNER.md`, `docs/ops/ORCH.md`, `docs/ops/BUILDER_EGRESS.md`, `docs/antigravity/LANE_RULES.md`, `docs/agents/LESSONS.md`, `docs/strategy/research/`.

## 8. Future-proof operating principles (BOX-HANDBACK 2026-11-29)
1. **No single path:** CI, alerts and upstream access keep a fallback path (for example, `pick_runner.sh` falls back to hosted runners when the box is down or registry pulls fail).
2. **Self-healing first:** automated checks detect, flag and recover degraded paths with deduped alerts instead of waiting on manual checks.
3. **Proof over liveness:** heartbeats and health checks prove the dependencies the work actually needs (registries, package indexes, proxies), not only that a process runs.
4. **One machine-readable state per machine:** each host exposes a single deterministic, secret-free health/state line or view rather than prose scattered across docs.
5. **Reversible dry-run-first root changes:** privileged/box changes validate with `--dry-run` first, keep rollback notes/backups, and apply one surgical command at a time.
6. **Compliant unattended AI:** automated/unattended loops never use interactive consumer logins; they run through approved free/gateway keys with explicit spend and data-policy guards.
7. **Swap-ready:** pin image digests and tool versions, isolate runtime interfaces, and avoid lock-in so hosts, runners or model providers can be swapped cleanly.
