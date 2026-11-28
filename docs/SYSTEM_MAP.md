# System map (what exists)

> Architecture overview with diagrams: `docs/ARCHITECTURE.md`. This file is the detailed inventory.

Canonical inventory for a fresh chat. Written 2026-09-30; §1-§5 re-verified against the repo and production on 2026-11-28 (key table rows may be older and say so). Live state (PRs, CI, box, prod, domains) comes from `python3 scripts/dev/live_state.py --all`, not from this file. Current status and rules: `docs/STATE.md`;
the derivable facts (compose, nginx, workflows, versions, model ids) are in `docs/SYSTEM_INVENTORY.generated.md`
(regenerate: `python3 scripts/gen_system_inventory.py`). Anything not checked is marked UNVERIFIED. Key NAMES only, never values.

## 1. Products and domains
| Product | Domain | What it is | Served by |
| --- | --- | --- | --- |
| Smart Judge | ghazihoushmand.ir (+www) | Legal-AI: RAG over Qdrant + LightRAG, petitions, damages, voice, Zibal payments, SMS OTP login | nginx -> frontend (3001) + AI core (8000) |
| Roxira OS | roxira.net, roxira.ir (+www) | Multi-tenant enterprise SaaS (tax/Moadian, accounting, ERP, CRM); Smart Judge runs on it | nginx -> frontend/backend |
| Other names | roxirad.ir, roxirad.net | Appear only in `nginx_split.conf`, NOT in the live config (see below) | UNVERIFIED whether DNS points here |

- Live nginx config is the compose mount `output_apps/nginx_config/nginx.conf` (server_names: ghazihoushmand.ir, roxira.ir, roxira.net, localhost + www). `nginx.conf`, `nginx_split.conf`, `production_bundle/nginx/nginx.conf` at repo root/bundle are older variants.
- Priority 1 (owner, 2026-11): default-pack automatic accounting, gate #1473 (S1-S12). Smart Judge reliability stays a hard floor (a broken chat is an urgent incident).
- TLS (Cloudflare edge, Google Trust Services) renews automatically; days left: `python3 scripts/dev/live_state.py --sites`.
- Owner-facing FAQ in Persian: `docs/OWNER_GUIDE_FA.md`.

## 2. Production server (refreshed 2026-11-20)
| Item | Value |
| --- | --- |
| Host | `roxira-prod` (alias from `scripts/ops/ssh_config.example`; srv1, Ubuntu 26.04 arm64, 4 vCPU / 7.5 GiB RAM / swap 7.8 GiB (zram + swapfile) / 75 GB disk; re-checked 2026-11-28). The old host is ignored (unpaid; `docs/ops/OLD_SERVER_DECOMMISSION.md`) |
| Repo | `/opt/roxira_platform`, deployed automatically: `roxira-autodeploy.timer` every 5 min (backup, migrate, smoke against the local origin, legal gate, auto-rollback; `docs/ops/AUTODEPLOY.md`); status `/root/deploy-state/autodeploy-last.json`. Pull-based: no deploy key or production key lives on the CI box. Stall on a dirty checkout: fix is T232 (#961) |
| Exposed ports | 22, 80, 443 only (ufw; Cloudflare-only on 80/443). Compose publishes app ports on 127.0.0.1 only |
| Secrets | `/opt/roxira_platform/.env` (set with `scripts/ops/set_server_env.sh`); backups in `/root/env-backups/` (never in repo) |
| Resource plan | `docs/strategy/LEAN_ARCHITECTURE_2026-10-22.md`: memory caps on every compose service, query embeddings on Cloudflare Workers AI, disk guard, `vm.swappiness=20` |

Compose services (`docker-compose.prod.yml`, 11 incl. `roxira_flagd` feature flags) plus the key pool and side stacks (about 20 containers live on 2026-11-28):
| Container | Image / origin | Role |
| --- | --- | --- |
| roxira_nginx_prod | nginx:alpine (compose) | TLS gateway for all domains; edge-cache headers for /laws, /regulations, /guides, sitemaps |
| roxira_app_prod | enterprise_app (compose) | Python AI core (FastAPI 8000), Smart Judge; `EMBED_BACKEND=cf` |
| roxira_enterprise_frontend | compose | Next.js site (3001): ghazihoushmand.ir, roxira.ir (incl. business suite `/app`), roxira.net |
| roxira_enterprise_backend | compose | NestJS enterprise API (3000): tenants, CRM, HR, accounting, inventory, invoicing, tax compliance, data import |
| roxira_postgres_prod / roxira_pgbouncer | postgres:17-alpine / pgbouncer (compose) | Main DB `enterprise_db` + pooling (6432) |
| roxira_redis_prod | redis:7-alpine (compose) | Cache, rate limits, daily caps |
| roxira_qdrant_prod | qdrant v1.19 (compose) | Vectors: laws collection v6 (16 laws, served; v7b with 60 laws waits for T212), `iran_regulations_v2`, `iran_rulings_v1`; 8 stale collections to delete (T213); replica to Qdrant Cloud |
| roxira_embeddings | TEI bge-m3 (compose, CPU) | Query embedder (~40 ms warm) and corpus builds |
| roxira_keypool (+ roxira_keypool_db) | LiteLLM (loopback :4000; separate compose project `roxira-keypool`) | Model key pool / ladders (`config/key_pool.yaml`) |
| roxira_research, research-stack-searxng/valkey | services/research | Research service 127.0.0.1:8090 |
| roxira_umami | umami 3.4 | Analytics |
| roxira_mail | boky/postfix | Verification mail (DKIM rx1) |
| roxira_docker_socket_proxy | tecnativa | Read-only docker API for the owner console |
Retired: Twenty CRM by decision (#1059, `docs/ops/TWENTY_CRM_AUDIT.md`: remove and replace; our own CRM replaced it). Its 3 containers (`roxira_twenty_crm`, `_db`, `_redis`) were STILL RUNNING on srv1 on 2026-11-28: stopping them (data volumes kept) is a pending hub step that frees RAM. crawl4ai was removed 2026-11-25 (8.6 GB).

Timers (32 on 2026-11-28; list with `systemctl list-timers | grep roxira`): autodeploy (5 min), disk-guard (hourly), monitor-synthetic / monitor-logs (5 min), monitor-daily, usdt-poll (1 min), telegram-offsite (04:15 UTC, encrypted pg dump to the owner's Telegram), neon-offsite (nightly restore check), codeberg-mirror (hourly), qdrant-replica, backup-dr-run/check/report (restic), admin-snapshot, marketing-publish, kpi-weekly, credit-watch, cf-refresh, sbom, selfimprove, radar, docker-prune, agentdb-gc, autodaemon. Agent queue: `roxira-taskq.service` (`scripts/infra/server_agents/taskq.py`).

NOT automated: kernel reboot, `.env` changes (owner runs `set_server_env.sh` for secrets), installing new systemd units (hub does it after merge), restore drills of the restic DR set (Neon restore is automatic), key rotation.

## 3. Architecture
| Layer | Tech | Where | Versions (repo) |
| --- | --- | --- | --- |
| AI core | Python FastAPI, LightRAG, langgraph, sentence-transformers (bge-m3 embeddings), faster-whisper, edge-tts, docling | `output_apps/generated_modules/smartjudge/`, `src/`, `run_unified_server.py`; image `Dockerfile.prod` | Image `python:3.11-slim`; `pyproject.toml` says `>=3.13` (see contradictions); pydantic >=2.13.4, httpx >=0.28.1; fastapi and qdrant-client unpinned |
| Enterprise backend | NestJS (Controller-Service-DTO-Repository), TypeORM, BullMQ | `output_apps/enterprise_hub/` (`@roxira/enterprise-hub` 1.0.0); modules in `modules/`, country packs `de`, `ir`, `my`, `xx` in `modules/country_packs/` | @nestjs/core ^10.4.4, typeorm ^0.3.20, bullmq ^5.12.0, typescript ^5.9.3 |
| Frontend | Next.js App Router, Tailwind, shadcn/ui, standalone build | `output_apps/enterprise_hub/frontend/` (`@roxira/enterprise-hub-frontend` 0.1.0) | next 16.4.6, react 19.3.1, tailwindcss ^4, typescript ^5 |
| Gateway | nginx | `output_apps/nginx_config/nginx.conf` | nginx:alpine |
| CI | GitHub Actions + local pre-push CI (`scripts/dev/local_ci.sh`); self-hosted runner on the CI box | `.github/workflows/` | Python 3.13, Node 26; `CI_RUNNER_MODE=main`: `scripts/ci/pick_runner.sh` uses hosted runners for PR/merge_group jobs and when the box heartbeat is stale |

Data stores:
| Store | Detail |
| --- | --- |
| Postgres 17 | `enterprise_db` via PgBouncer (transaction pool); every new table needs a tenant/owner column |
| SQLite | `roxira_auth.db` (`ROXIRA_AUTH_DB_URL`, in the AI-core container) |
| Redis 7 | cache, BullMQ |
| Qdrant | Answers use collection v6 (16 laws, R@1 0.729, R@5 0.929) set by env `LIGHTRAG_QDRANT_COLLECTION` (STATE 2026-11-19); v7b (60 laws) after T212 #926. If the env var is unset the engine silently falls back to `iran_laws_v2` (R@5 0.44): T212 makes it fail fast. Stale collections are removed by T213 #927. Citation guard collection: env `ROXIRA_CITATION_QDRANT_COLLECTION` |

Other components:
| Area | Detail |
| --- | --- |
| Phone line | Node agent `services/voice_phone_agent/` with LiveKit and a SIP bridge on the CI box under user `phone` (deploy kit `scripts/ops/ci_box/05_root_phone_stack.sh`); diagram in `docs/ARCHITECTURE.md` §7 |
| Voice | STT `openai/whisper-large-v3` (first `stt` model in `config/models.yaml`; OpenRouter; AssemblyAI keys in template), TTS edge-tts `fa-IR-FaridNeural`; optional Gemini Live realtime (`voice_realtime` role, off by default, W20/#84). Docs `docs/W20_realtime_voice.md` |
| Payments | Zibal live (`ZIBAL_MERCHANT` env-only, `ZIBAL_CALLBACK_URL`, `PAYMENTS_LIVE`; result page with receipts, activation retry, verify rate limits); verify via `payment_orders`. USDT-TRC20 self-custody checkout live (`CRYPTO_PAY_ENABLED=1`, poller `roxira-usdt-poll.timer` inside the app container, `docs/ops/CRYPTO_PAYMENTS.md`). Pricing (2026-10-20): Free / Basic $4 / Pro $10 / Premium $29, annual = 10x, toman = USD x max(Tetherland rate, 280,000 floor) + optional margin; older `PRICE_TOMAN_*` values are historical. Token packs are "coming soon" |
| SMS / OTP | Kavenegar (templates `ghazi-verify`, `roxira-verify`) |
| Auth | JWT, Google OAuth (optional), WebAuthn passkeys in the NestJS backend; Smart Judge: phone OTP (auto-submit, WebOTP) and email+password accounts with verification via the self-hosted mail relay `roxira_mail` (Postfix + DKIM rx1) |
| Model routing | Tiered per plan (free-only for free users; vip-product / vip-pro / vip-premium paid ladders, all ending in the free ladder): `docs/strategy/MODEL_ROUTING_DECISION_2026-10-17.md`; bake-off `scripts/eval/model_bakeoff.py` on srv1 |
| Search/crawl | Brave, Exa, Firecrawl, Jina, Tavily used by radar/crawlers (keys below) |

## 4. Models and keys
Roles (`config/models.yaml`, first model of each role; see the generated inventory for full fallback lists):
| Role | First model | Used for |
| --- | --- | --- |
| free | qwen/qwen3.8-27b:free | non-sensitive background only, never customer data |
| cheap | deepseek/deepseek-v4.1-flash | default chat, classification (sends `reasoning: {enabled:false}` since #135, not deployed) |
| strong | deepseek/deepseek-v4.1-flash-1017 | harder answers |
| drafting | deepseek/deepseek-v4-pro | final legal drafting |
| stt / tts | openai/whisper-large-v3 / edge-tts:fa-IR-FaridNeural | voice |
| architect | anthropic/claude-opus-5 | builder: decisions only |
| executor | deepseek/deepseek-v4.1-flash | builder: implementation (OpenCode) |
| reviewer | meta-llama/llama-3.3-70b-instruct:free | builder: review (the review desk picks a non-author family itself) |
| mechanical | google/gemini-3.1-flash-lite | builder: trivial edits |
| voice_realtime | gemini-3.8-live | optional live voice |

Keys and secrets by NAME (values are never in this repo or in chat):
| Name | Lives in | Purpose | Cap |
| --- | --- | --- | --- |
| OPENROUTER_API_KEY | prod `.env` (OpenRouter key label `roxira-prod-chat`) | product LLM calls | $3/day |
| OPENROUTER_AGENT_KEY | GitHub Actions secret (only secret that exists); same OpenRouter key `roxira-agent` also in the Mac LiteLLM pool | GitHub agents, rx on the Mac | $4/day now; owner should set back to $2 |
| OPENROUTER_RESEARCH_KEY | referenced by workflows, no such secret exists | radar/research workflows | n/a (gap) |
| GEMINI_API_KEY, KIRA_API_KEY | prod `.env` | Gemini voice/LLM, Kira fallback engine | UNVERIFIED |
| ZIBAL_MERCHANT, ZIBAL_CALLBACK_URL, PAYMENTS_LIVE | prod `.env` | payments | n/a |
| CRYPTO_PAY_ENABLED, CRYPTO_USDT_TRC20_ADDRESS, TRONGRID_API_KEY | prod `.env` | USDT checkout | n/a |
| CHAT_PREMIUM_TOP_DAILY_LIMIT, SMARTJUDGE_ADMIN_PHONES | prod `.env` (config) | Opus answers/day for Premium; owner console admins | n/a |
| TWENTY_API_KEY, TWENTY_API_URL | `/etc/roxira-crm.env` (not yet created) | CRM sync | n/a |
| KAVENEGAR_API_KEY | prod `.env` | OTP SMS | UNVERIFIED |
| JWT_SECRET, JWT_SECRET_KEY | prod `.env` | token signing | n/a |
| POSTGRES_PASSWORD | prod `.env` | Postgres, PgBouncer | n/a |
| BRAVE_API_KEY, EXA_API_KEY, FIRECRAWL_API_KEY, JINA_API_KEY, TAVILY_KEYS | prod `.env`; workflows reference them as GitHub secrets that do NOT exist | search/crawl/rerank | UNVERIFIED |
| TWENTY_APP_SECRET, TWENTY_ENCRYPTION_KEY | prod `.env` | Twenty CRM | n/a |
| DEFAULT_LLM_MODEL, LIGHTRAG_QDRANT_COLLECTION, USD_TO_TOMAN_RATE | prod `.env` (config, not secrets) | model default, Qdrant collection, FX rate | n/a |
| SiliconFlow, Groq, Mistral keys | Mac LiteLLM pool (`~/.config/litellm`) | dspro/glm, gptoss/qwen, codestral/mmedium | key names and caps UNVERIFIED |

Known gap: only ONE Actions secret exists, so workflows that read BRAVE_API_KEY, EXA_API_KEY, FIRECRAWL_API_KEY, JINA_API_KEY, TAVILY_KEYS (and OPENROUTER_RESEARCH_KEY) get empty values. Keys remain in git history (owner chose not to rotate); old keys were revoked.

## 5. Builder toolchain (refreshed 2026-11-28)
Work is queued as GitHub issues with lane labels (order: latest `## WAVE` comment on #592) and built by Antigravity lanes as stateless queue workers (`GEMINI.md`, `.agents/skills/process-queue`): L1-L12, P1 planner, M1 labeler, M2 conflicts/red CI, M3 main/deploy health (DQ and RV1-RV8 retired). A draft PR is the lock (`scripts/dev/claim.sh`); ready PRs get the `merge-queue` label.
| Machine | Lanes and builders | Hub (Claude Code) |
| --- | --- | --- |
| Mac | Antigravity lanes (all lane ids above), worktrees on the external SSD | main hub (any tool, `docs/hub/HUB_ROLE.md`): strategy, WAVEs, reviews, merges, all production steps |
| Linux box `roxira-ci` | JIT CI runners, polling merge gate, backups, phone stack; Gemini CLI fallback lanes (`scripts/ops/ci_box/gemini_lanes.sh`) | box hub (gh `mahansudo`): box upkeep, phone stack, `BOX:` reports; never touches production |
Older tooling below (`rx`, OpenCode, GitHub `agent` label, ADR 0003 `docs/decisions/0003-agent-operating-model.md`) is the earlier model and may be unused; check before relying on it.

Mac toolchain:
| Tool | Detail |
| --- | --- |
| rx / rxall | `scripts/dev/` (README there): `rx <issue> [model] [base]`, max 3 parallel, fallback dsflash -> dspro -> codestral, ruff F821/F811/E9 gate, logs `~/rx-logs/` |
| LiteLLM pool | Docker, `127.0.0.1:4000`, config `~/.config/litellm`. Names: dsflash (OpenRouter deepseek-v4.1-flash), dspro and glm (SiliconFlow), gptoss and qwen (Groq), codestral and mmedium (Mistral) |
| OpenCode | `~/.opencode/bin`, config `~/.config/opencode/opencode.json`; repo `opencode.json` has agents plan/free/build; no shell tool |
| Other CLIs | gemini CLI, agy, rtk (wraps git/pytest; use `rtk proxy <cmd>` or `python3 -m pytest <file>`), qmd, engram, uv, node, docker |
| MCP in Claude Code | engram (memory), qmd (docs search), codebase-memory (code graph), context7 (library docs; `.mcp.json`) |
| Claude subagents | `.claude/agents/`: implementer (sonnet), tester (haiku), reviewer (opus) |
| Network | Mac is flaky to GitHub/OpenRouter (retry); OpenRouter may refuse the Mac's address (VPN); some official legal sites are reachable only intermittently or are blocked from this network |

GitHub: org `Mahan-film`, repo `roxira-platform`, PUBLIC (owner: stays public until the heavy product work is done). Squash merge, delete branch on merge. Ruleset `main-protection` (id 26448221): PR required; checks Detect changes, Secret scan (new commits only), Undefined names, System inventory up to date, Frontend gate, Backend (tsc + jest + Postgres specs); GitHub merge queue ON (squash, ALLGREEN, 5 per group). Autodeploy also requires `Pytest (unit)` (`scripts/ops/autodeploy/check_ci.py`). Merge: `gh pr merge <n> --auto --match-head-commit <sha>`. Server pulls via a deploy key (org "Allow deploy keys" must stay on). Advanced Security (paid) deliberately off.

Workflows (`.github/workflows/`, triggers in the generated inventory):
| File | Purpose |
| --- | --- |
| ci.yml | Main CI: pick runner, change detection, secret scan, undefined names, system inventory, unit pytest, agent guards, licence gate, Semgrep/OSV/Trivy (report-only parts), backend (tsc + jest + Postgres), frontend lint/build/gate, Playwright M1, migrations + Squawk |
| zap-baseline-nightly.yml | Nightly OWASP ZAP baseline (target URL needs a check, #1521 proposes removal) |
| agent-task.yml | OpenCode agent does one labelled issue on an ephemeral runner, opens a PR |
| agent-review.yml | AI reviewer verdict on `agent/*` PRs |
| agent-automerge.yml | Auto-merge `agent/*` PRs when gates hold; only if var AUTO_MERGE_ENABLED is "true" (`docs/ops/AUTO_MERGE.md`) |
| factory-research/plan/build/status.yml | Project Factory pipeline (brief, approve, build, status) |
| deps-audit-weekly.yml | Weekly npm + pip-audit sweep, opens one issue |
| e2e-smoke.yml | Daily production smoke |
| uptime.yml | Production uptime check every 15 min, opens an `incident` issue |
| model-registry-check.yml | Weekly diff of `config/models.yaml` against the OpenRouter catalogue |
| model-eval.yml | Manual coding-smoke eval for a candidate model |
| tech-radar-weekly.yml | Weekly tech radar on `cheap`/`strong` roles |
| review-desk.yml | Cross-family review of all open PRs at their heads (dispatch once, without `-f pr`) |
| deploy-prod.yml, preview-e2e.yml, codeql.yml, model-tournament.yml, project-pages.yml, rx-automerge.yml | Deploy helper, preview E2E, code scanning, model comparison, project pages, rx auto-merge (see the generated inventory for triggers) |

## 6. Hard rules and permissions
| Actor | Allowed alone | Needs owner's explicit yes | Blocked |
| --- | --- | --- | --- |
| Hub (any model; owner gave blanket approval authority 2026-11-26) | write issues, review PRs, merge under the STATE merge rule, read-only ssh inspection, update docs, approve prod steps under the blanket authority | spending beyond caps, pricing and business choices, key rotation (owner) | implementing B1 core without review, running model/agent code on prod, entering or pasting keys, pytest over `src/`/repo root |
| Workers (rx, agents) | branch + PR only | n/a | prod access, secrets, migrations |
- Migrations land only via reviewed PRs; never directly on the production DB. Free-first model routing applies to product data too (owner decisions 2026-10-14 and 2026-11-16); tenants with the private data option use paid models with data collection denied. Never send secrets to any model.
- Never put a service key in frontend code. Secrets from the environment only; no defaults in code.
- Run only CI-collected tests (`src/ci_quarantine.py`); many `src/test_*.py` run git or paid APIs at import.
- Never read `repomix-output.xml`, `database_snapshots/`, `*.sql`, `*.tar.gz`. `git fetch && git checkout origin/main` before work.
- Owner replies in Persian; code, commits, docs in English.

## 7. Legal corpus and source policy
| Pointer | Content |
| --- | --- |
| `docs/LEGAL_COVERAGE_ROADMAP.md` | Measured gap (8 laws, no circulars/opinions/rulings) and the W25 plan |
| `docs/LEGAL_COVERAGE_MANIFEST.md` | Auto-generated coverage (`scripts/legal_coverage_report.py`, `data/legal/coverage_manifest.json`): 8 laws, 4,216 article rows |
| `docs/W25_phase1_acquisition.md` | Phase 1 acquisition; written when no official site was reachable from the agent sandbox |
- Source policy: `rc.majlis.ir` first (official; reachable from the owner's Mac on 2026-09-30 afternoon, unreachable from the earlier agent sandbox probe). `ekhtebar.ir` is tier `secondary` (crawler `src/legal_intelligence/ekhtebar_crawler.py`; the tier label itself is UNVERIFIED in code). Never ingest invented or unofficial text as primary.
- Open risk: `لایحه اصلاحی قانون تجارت` may be a bill stored as active; lawyer review pending.

## 8. How this file stays true
- Regenerate the derivable part after any change to compose, nginx, workflows, package.json or `config/models.yaml`: `python3 scripts/gen_system_inventory.py` (`--check` exits 1 on drift).
- Hand-maintained parts (sections 2 host facts, 4 key table, 5, 6) are updated on every `/handoff`; put the date of any prod re-check in the change.
- Prod facts re-observed 2026-11-28; for anything live run `python3 scripts/dev/live_state.py --prod` (read-only, fixed fields).
