# Roxira Platform State (2026-12-13)

- **Reference HEAD**: `origin/main` @ `523715c55`
- **Merged Highlights**: `#1771` unified `/app/*`, `#1755` JCS+HMAC copilot, `#1761` opening balance, `#1762` PG17 `REVOKE MAINTAIN` + `NULLIF` RLS, `#1764` FIFO return netting, `#1733`/`#1736`/`#1754` `local_host` kit.
- **Burn-In Node (`roxira-ci`)**: Headless `multi-user.target` burn-in since `2026-12-13 14:07:26`; `CI_RUNNER_MODE=hosted`, `cloudflared` off for live domains, `srv1` live.
- **Runtime & Data Baseline**: 14 active containers memory-capped (~3 GiB total RSS), Asterisk (`GPLv2`) stopped, PostgreSQL 17 with `164` public tables at migration `1789900054000`, and `22` Qdrant collections `green` (`<default_pack>`).
- Security/CSP (#1653): per-request CSP nonce middleware and strict `script-src` Report-Only rollout active in Next.js frontend.

## Three-Lane Execution & Burn-in Lock Status (2026-12-15)

- **Production Burn-in Lock:** Active until `2026-12-16T14:07:26Z` (no restarts of live systemd units, no writes to `/srv/data/*`, and no changes to live PostgreSQL/Qdrant/Redis/LiteLLM).
- **License Policy:** Permissive-only across runtime dependencies (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `PostgreSQL`).
- **Hour-Zero Preflight Command:** `python3 scripts/ops/post_burnin_cutover.py --json` (defaults to `--dry-run`; `--apply` blocks until `2026-12-16T14:07:26Z`).

### Lane Ownership & Delivered Milestones

| Lane | Exclusive Scope | Delivered / Active PRs | Ledger |
|---|---|---|---|
| **Lane 1 (Chief Inspector & CI Velocity)** | `docs/STATE.md`, `scripts/ops/`, `scripts/infra/valkey_next/`, `e2e/`, CI flake fixes | PR #1796 (`Valkey 8 BSD-3-Clause`) & PR #1801 merged; PR #1798 (CI flake + M1 speedup + #1792 smoke fix) | `docs/ops/LEDGER_LANE1_OPS.md` |
| **Lane 2 (Rust Core & Bifrost Gateway)** | `crates/`, `scripts/infra/gateway_next/` | PR #1793 & PR #1799 (`Bifrost v2.9.1` pinned digest + `roxira-ops v0.2.0` + `cargo-deny` + `roxira-chunker`) merged | `docs/ops/LEDGER_LANE2_INFRA.md` |
| **Lane 3 (Autonomous Factory & Durable Workflows)** | `output_apps/enterprise_hub/modules/durable_workflows/`, `src/factory*`, `scripts/dev/run_factory*` | PR #1794 -> PR #1795 (`durable sleep` + DLQ) -> PR #1797 (`pre_pr_auditor` + `run_factory_batch` + `durable recv`) -> PR #1800 (`SKIP LOCKED` scheduler + telemetry) | `docs/ops/LEDGER_LANE3_FACTORY.md` |
