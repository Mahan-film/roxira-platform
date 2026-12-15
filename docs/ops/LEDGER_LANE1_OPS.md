# Lane 1 Operations & Infrastructure Velocity Ledger

Owner: Lane 1 (Chief Inspector, CI Velocity, Merge Queue & Post-Burn-in Cutover)
Burn-in Lock: `2026-12-16T14:07:26Z` (strict — zero live service changes until unlock)

## Strategic Track Status

| Track ID | Scope | Status | Reference | Verification |
|---|---|---|---|---|
| L1-CI-1 | Fix Chromium CSP Report-Only `upgrade-insecure-requests` smoke false positive | IN_PROGRESS | PR #1792 | `Smoke + axe gate` & `review-desk` |
| L1-CI-2 | Eliminate 120s flake in `financial-reports.pg.spec.ts` & cut wasted M1 polling under 100 req/min | IN_PR | `lane1-ci-velocity-flake-fix` | Single-CTE 100k seed + 150ms pre-poll in `import-ui.ts` |
| L1-INFRA-1 | Valkey 8 (`BSD-3-Clause`) side-by-side migration & BullMQ compatibility pack | MERGED_READY_POST_BURNIN | PR #1796 (`main`) | 4/4 pytest + RESP/Lua mock + compose audit |
| L1-QUEUE | Merge queue serialization (`#1793` merged -> `#1792` -> `#1794` -> `#1795`) | ACTIVE | GitHub PRs | Directory-lock + full CI green |

## Post-Burn-in Hour-Zero Cutover Checklist (`>= 2026-12-16T14:07:26Z`)

1. Run `python3 scripts/infra/valkey_next/cutover_valkey.py --json` (dry-run audit).
2. Spin up side-by-side `scripts/infra/valkey_next/docker-compose.valkey.yml` on `127.0.0.1:6389` and run `--probe-port 6389`.
3. Take verified `restic` snapshot of Redis data volume before swapping `docker-compose.prod.yml` (`redis_prod`) and `docker-compose.modern-stack.yml` (`twenty_redis`) to pinned `public.ecr.aws/valkey/valkey:8-alpine@sha256:9971099af41c36e887aabdfe22b80c0fe45df949163dfc9cb434febc57cfc3fc`.
4. Confirm `valkey-cli INFO persistence` (`aof_enabled:1`), `maxmemory_policy:noeviction`, and BullMQ queue health.
