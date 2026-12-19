# Lane 2 Strategic Infrastructure Ledger (Rust, Native Ops & Bifrost Gateway)

> **Scope:** Authoritative status, measured benchmarks, supply-chain audit, and post-Burn-In zero-hour runbook for Lane 2 (`crates/`, `scripts/infra/gateway_next/`).
> **Burn-In Lock:** Strictly enforced until `2026-12-16T14:07:26Z` (zero live `systemd` restarts, zero `/srv/data/*` writes, zero DB/Qdrant mutations).
> **License Policy:** 100% Permissive (`MIT`, `Apache-2.0`, `BSD-2/3-Clause`, `ISC`, `Unicode-3.0`, `Zlib`, `CC0-1.0`). Zero `GPL`/`AGPL`/`LGPL`/`MPL`/`SSPL`/`BUSL`.

---

## 1. Strategic Objective Mapping

| Strategic Goal (Source Doc) | Lane 2 Deliverable | Status | PR / Commit Ref |
| --- | --- | --- | --- |
| Native Rust ops CLI with zero secret leaks & Burn-In preflight (`docs/STATE.md`, `AGENTS.md §4/§6`) | `crates/roxira-ops` v0.1 (`preflight`, `probe`, `license-check`) | `DONE` | PR `#1793` (`a603cda74`) |
| Side-by-side low-RAM AI Gateway kit replacing LiteLLM (`docs/STRATEGY.md §3`, `docs/STATE.md`) | `scripts/infra/gateway_next/` upgraded to **Bifrost `v2.9.1`** pinned by multi-arch OCI digest (`@sha256:f258ac00...`), `256m` RAM cap, loopback `127.0.0.1:4010` | `READY_POST_BURNIN` | PR `#1799` (`a33b794dd`, merged) |
| Zero-cost gateway load & failover testing without API spend (`docs/STRATEGY.md §3b`) | `mock_openai_provider.py` (backlog=128, 429/500 fault injection) + `bench_vs_litellm.py --mock` (p50/p95/p99, RPS, JSON + Markdown) | `DONE` | PR `#1799` (`a33b794dd`, merged) |
| Safe post-Burn-In cutover & instant rollback (`docs/STATE.md` Burn-In lock) | `cutover_bifrost.py` (strict `--dry-run` default, unbypassable Burn-In lock exit code `2`, Canary plan & instant `:4000` rollback) | `READY_POST_BURNIN` | PR `#1799` (`a33b794dd`, merged) |
| Native ops V2: unified cutover scorecard, diff guard scanner & lightweight host telemetry (`docs/STRATEGY.md`) | `crates/roxira-ops` v0.2 (`cutover-check`, `guard-scan`, `host-health`), zero-dep UTC `timeutil` (removed unmaintained `chrono` / `RUSTSEC-2026-0543`), `[profile.release]` optimization | `DONE` | PR `#1799` (`a33b794dd`, merged) |
| Rust supply-chain & advisory enforcement (`AGENTS.md §4`) | `crates/deny.toml` (v2) + `cargo-deny 0.22.3` verified (`advisories/bans/licenses/sources ok`) + updated `scripts/infra/gateway_next/rust-ci.workflow.yml` (all actions SHA-pinned) | `DONE` (`workflow` copy pending owner PAT) | PR `#1799` (`a33b794dd`, merged) |
| Close W6 legal article-level chunking gap for Smart Judge (`docs/STRATEGY.md` line 121: `1,305` Qdrant points vs `1,335` Civil Code articles) | `crates/roxira-chunker` v0.1 (`#![forbid(unsafe_code)]`): deterministic Persian Unicode normalizer (ZWNJ-safe), structure-aware `ماده`/`تبصره`/`بند` chunker with `1.5x` logical atomicity & breadcrumbs, pure-Rust FIPS 180-4 SHA-256 deduplicator, JSONL CLI & `bench` | `DONE` | PR `#1799` (`a33b794dd`, merged) |
| Live Bifrost `:4010` bake-off, Canary routing & systemd timer migration to `roxira-ops` release binary | Execute post-Burn-In runbook (§3) and wire `roxira-chunker` into Smart Judge ingestion pipeline (PyO3 or JSONL pipe) | `NEXT_WAVE` | Post `2026-12-16T14:07:26Z` |

| Shadow/Canary response schema parity & 429/500/503/timeout failover matrix (`docs/STRATEGY.md §3b`) | `scripts/infra/gateway_next/replay_canary.py` (strict `--mock`/`--dry-run` default, secret redaction, JSON + Markdown) | `DONE` | Wave 3A (`agent/mahan/lane2-wave3a-canary-and-burnin-ops`) |
| Rust `v0.3.0` (`burnin-plan`, `scrub-log`, `host-budget`) + `roxira-chunker` `v0.2.0` (`audit-corpus`, `export-qdrant-jsonl`) | Staged on `roxira-ci` during power outage; final build, tests & PR right after server power returns | `READY_WAVE_3B` | Wave 3B (post-outage on `roxira-ci`) |

---

## 2. Measured Metrics (Release Build & Isolated Benchmarks on `roxira-ci`)

| Metric | Target / Component | Measured Value | Verification Command |
| --- | --- | --- | --- |
| Release binary size (`opt-level="s"`, thin LTO, stripped) | `roxira-ops` v0.2.0 | **`3.1 MB`** | `cargo build --workspace --release` |
| Release binary size (`opt-level="s"`, thin LTO, stripped) | `roxira-chunker` v0.1.0 | **`772 KB`** | `cargo build --workspace --release` |
| Cold-start execution latency (5 runs) | `roxira-ops host-health --json` | **`10.48–11.27 ms`** (median `10.91 ms`) | `target/release/roxira-ops host-health --json` |
| Persian legal corpus throughput (`5,000` docs, `15,000` chunks, `5.37 MB` UTF-8) | `roxira-chunker bench --docs 5000` | **`45,918.26 docs/s`** / **`137,754.78 chunks/s`** / **`47.07 MB/s`** (`108.89 ms`) | `target/release/roxira-chunker bench --docs 5000 --json` |
| Loopback mock OpenAI load test (`200` reqs, `16` concurrent, `0ms` sim latency) | `bench_vs_litellm.py --mock` | **`1,437.80 req/s`**, **`0.00%` error**, `p50=10.20ms`, `p95=12.33ms`, `p99=13.24ms` | `python3 scripts/infra/gateway_next/bench_vs_litellm.py --mock --requests 200 --concurrency 16 --mock-latency-ms 0 --format both` |
| Workspace unit test suite | `roxira-ops` (7) + `roxira-chunker` (5) + `gateway_next` (6) | **`18/18` passed** (`0` failures, `0` clippy warnings) | `cargo test --workspace --all-targets` + `pytest -q scripts/infra/gateway_next/` |
| Permissive license & supply-chain audit | Entire Rust dependency graph | **`156` crates audited, `0` violations**; `cargo-deny 0.22.3`: **`advisories ok, bans ok, licenses ok, sources ok`** | `roxira-ops license-check` + `cargo-deny --manifest-path Cargo.toml check` |
| Bifrost image digest pin (multi-arch OCI index, `x86_64` + `arm64`) | `maximhq/bifrost:v2.9.1` | `sha256:f258ac001ad64e708be5b477f1648683cc1edc6dbe693aa48195a0526caa7fac` | Verified via Docker Hub registry v2 manifest HEAD |

| Shadow replay parity & latency (`100` reqs, `8` conc, MacBook Air loopback mock) | `replay_canary.py --mock --failover-matrix` | **`100.00%` schema parity** (`100/100`), **`884.23 req/s`**, `0.00%` error, primary `p50=3.97ms`/`p99=9.68ms`, canary `p50=3.67ms`/`p99=8.54ms` | `python3 scripts/infra/gateway_next/replay_canary.py --mock --requests 100 --concurrency 8 --failover-matrix --format both` |
| Failover matrix (`429`, `500`, `503`, `timeout`; `12` reqs/scenario) | `replay_canary.py --mock --failover-matrix` | **`100.00%` recovery** across all 4 scenarios (`6/6`, `6/6`, `6/6`, `12/12` failovers succeeded) | `python3 scripts/infra/gateway_next/replay_canary.py --mock --failover-matrix` |
| Gateway Next test suite (MacBook Air offline run) | `test_gateway_next.py` (`8` tests) | **`8/8` passed** (`0` failures, zero secret leaks) | `python3 -m pytest -q scripts/infra/gateway_next/` (or stdlib runner) |

> **Supply-Chain Audit Highlight:** Running `cargo-deny 0.22.3` caught `RUSTSEC-2026-0543` (`chrono` marked unmaintained). Instead of suppressing the advisory, `chrono` was replaced with a zero-dependency pure-Rust UTC RFC3339 module (`crates/roxira-ops/src/timeutil.rs`), dropping transitive dependencies from `168` to `156` crates with zero advisory ignores in `crates/deny.toml`.

---

## 3. Zero-Hour Post-Burn-In Runbook (`>= 2026-12-16T14:07:26Z`)

Execute only **after** `2026-12-16T14:07:26Z` and owner confirmation (`OWNER-OK`):

1. **Install Rust CI workflow (owner token with `workflow` scope):**
   Copy `scripts/infra/gateway_next/rust-ci.workflow.yml` to `.github/workflows/rust-ci.yml` (all actions already SHA-pinned: `actions/checkout`, `actions/cache`, `EmbarkStudios/cargo-deny-action@bb119f768ea239e765aeaef5769558d4f21213aa`).

2. **Verify Burn-In unlock & unified readiness scorecard:**
~~~bash
crates/target/release/roxira-ops cutover-check \
  --env-file /opt/roxira_platform/.env \
  --keypool-config config/key_pool.yaml \
  --manifest-path crates/Cargo.toml --json
~~~
   Confirm `burnin.burnin_locked == false`, `host.overall_ok == true`, `licenses.overall_ok == true`, and `total_active_key_slots > 0`.

3. **Render Bifrost config (`--dry-run` first, then `--apply`):**
~~~bash
python3 scripts/infra/gateway_next/render_bifrost.py --env-file /opt/roxira_platform/.env --json
python3 scripts/infra/gateway_next/render_bifrost.py --env-file /opt/roxira_platform/.env --apply --json
~~~
   Verify `scripts/infra/gateway_next/generated/bifrost.env` is mode `0600` and contains no leaked stdout values.

4. **Launch Bifrost `v2.9.1` side-by-side on `127.0.0.1:4010` (256 MiB cap):**
~~~bash
docker compose -f scripts/infra/gateway_next/docker-compose.bifrost.yml up -d
curl -fsS --noproxy '*' http://127.0.0.1:4010/health
~~~

5. **Run read-only live bake-off (LiteLLM `:4000` vs Bifrost `:4010`):**
~~~bash
python3 scripts/infra/gateway_next/bench_vs_litellm.py \
  --requests 100 --concurrency 8 --docker-rss --format both
~~~
   Confirm Bifrost RSS is under `200 MiB` and error rate is `0%`.

6. **Execute cutover validation & Canary stage:**
~~~bash
python3 scripts/infra/gateway_next/cutover_bifrost.py --env-file /opt/roxira_platform/.env --json
python3 scripts/infra/gateway_next/cutover_bifrost.py --env-file /opt/roxira_platform/.env --apply --json
~~~
   Route non-production/factory calls to `127.0.0.1:4010` for 15 minutes; keep `roxira_keypool` (`:4000`) stopped (not removed) for 24h after promotion.

7. **Instant Rollback to LiteLLM (`:4000`) if any anomaly occurs:**
~~~bash
docker compose -f scripts/infra/gateway_next/docker-compose.bifrost.yml stop bifrost
docker start roxira_keypool
curl -fsS --noproxy '*' http://127.0.0.1:4000/health/liveliness
~~~

## Wave 3B — Rust Corpus Auditor, Qdrant Exporter & Ops v0.3.0 (`agent/mahan/lane2-wave3b-rust-corpus-and-ops`)

| Deliverable | Details | Status |
| --- | --- | --- |
| `roxira-chunker v0.2.0` | Pure-Rust SHA-256, `audit-corpus` (gaps, duplicates, truncated, `repealed_articles`, qualified headers), `export-qdrant-jsonl` (RFC 4122 UUIDv5 + optional staged legal/temporal metadata) | `DONE` |
| `roxira-ops v0.3.0` | Dual Linux+macOS `host.rs`, `burnin-plan` (aligned with PR #1803 10 artifacts & 3-stage reverse rollback), `host-budget` (dual-run RAM delta & risk level), `scrub-log` (JWT, Cloudflare Tunnel, Roxira env/JSON keys, DSN, PEM + MB/s bench) | `DONE` |
| Cross-Arch & Compliance | Verified on both macOS `arm64` and Linux `x86_64` (`fmt`, `clippy -D warnings`, `18/18` tests, `cargo-deny`, `gitleaks`, `#![forbid(unsafe_code)]`, Burn-in lock `2026-12-16T14:07:26Z` intact) | `DONE` |

## Wave 4 — Isolated Bifrost v2.9.1 Container Rehearsal (`agent/mahan/lane2-wave4-bifrost-rehearsal`)

| Verification / Fix | Measured Evidence (`roxira-ci` `x86_64`, Docker 29.1.3) | Status |
| --- | --- | --- |
| Offline cold boot & `/health` | `1.338s` cold boot (`READY=1`, `db_pings: ok`), zero DNS timeout behind `nftables` | `DONE` |
| Drop-in LiteLLM header & 429 failover | `Authorization: Bearer sk-bf-...` -> `200 OK` (`1ms`); 20-req burst **`20/20`** (`MOCK_STATS ok=21, fail429=10`) | `DONE` |
| Real loaded RSS memory | **`72.43 MiB / 256 MiB`** (`28.29%` of cap, `cpu=0.01%`) | `DONE` |
| Pre-cutover bugs fixed | Named volume `bifrost_data:/app/data` (fixes `UID 1000:0` vs `1002:1002`), `0644` non-secret JSONs, `framework.pricing` `file://` seeds, `APP_HOST=0.0.0.0`, `rehearse_bifrost_local.py` (`--dry-run` default) | `DONE` |

## Lane 2B — roxira-embed v0.2.0 Loopback HTTP & ONNX INT8 Contract (`agent/antigravity-l2/roxira-embed-v02-http-onnx`)

| Deliverable | Details | Status |
| --- | --- | --- |
| `roxira-embed v0.2.0` | Loopback HTTP server (`127.0.0.1:8089` default via `ROXIRA_EMBED_BIND`) serving `/health`, `/embed`, `/v1/embeddings`, `/v1/embed-hybrid`; pluggable `deterministic`/`onnx` backend (`ROXIRA_EMBED_MODEL_DIR` default `/srv/data/models/bge-m3-int8`) with safe offline fallback & `#![forbid(unsafe_code)]` | `READY` |
