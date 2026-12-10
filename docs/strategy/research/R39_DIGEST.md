# R39 digest: server slimming, tunnel, next-gen tooling (hub, 2026-11-29)

Source: owner-run Gemini answer to `docs/research/prompts/R39_PROMPT.md`. The model had **no web access**: every version, price and benchmark in it is UNVERIFIED.
The hub checked the decision-critical claims against live sources and our repo/prod on 2026-11-29. Rows that conflict with our rules are rejected here. Raw answer: kept by the owner (not committed; it holds no checked facts beyond this digest).

## Live checks by the hub (2026-11-29)
| Claim | Check | Result |
|---|---|---|
| arm64 hosted runners are free on public repos | GitHub changelog 2025-08-07 (GA), runner docs | **TRUE**: `ubuntu-24.04-arm` / `ubuntu-22.04-arm` free and unlimited on public repos (4 vCPU, 16 GB). Not available on private repos. |
| TEI is HFOIL (not open source) | Hugging Face announcement 2024-04-08 | **FALSE**: TGI and TEI went back to Apache-2.0 in April 2024. TEI stays allowed. |
| sing-box has XHTTP for a CDN leg | sing-box changelog, docs mirror, forks | **NOT upstream** (only forks). A CDN leg uses WebSocket (upstream). |
| prod needs zram | `swapon` on srv1 | zram already on: 3.8 GiB, **3.5 GiB used**, plus swapfile 0.8 GiB; `vm.swappiness=60`. The problem is RAM use, not missing zram. |
| builds on prod waste disk | `docker system df` on srv1 | **TRUE**: build cache 13.7 GB (9.1 GB reclaimable), images 15.9 GB. |
| Twenty CRM still costs resources | `docker stats`, logs, code grep | Running, about 115 MB RSS, **0 requests in 48 h**, no live code path (the only hook is a disabled stub). Retired by #1059: stop it (hub/owner prod step). |

## Accepted (rows filed for lanes; protected paths get `needs-human`)
1. **Build off prod on free arm64 runners + GHCR** (A1). Replaces the box/QEMU idea; images by sha, prod `pull` + keep `:prev` for rollback. Watch: public GHCR images expose code (fine while the repo is public; revisit before any private flip, since private GHCR storage is not free beyond a small quota). No secrets in build args or layers.
2. **Python API image diet** (A3): drop torch/torchvision/sentence-transformers/docling from the API image after an import audit (embeddings already run in TEI; PyMuPDF was already replaced by pypdfium2, #1379). Python stays 3.13 (owner choice 3.13 vs 3.14 in #1309), not 3.12 as R39 says.
3. **Right-size data services** (A4): Postgres 17 for a ~150 MB DB, PgBouncer pool, Valkey with `maxmemory` + LRU (#1158), every container with `mem_limit` and Node `--max-old-space-size` matching it.
4. **Qdrant on_disk vectors + int8 scalar quantization** (A4) only behind the retrieval eval gate (Recall@5 must not drop; R25 gates).
5. **bge-m3 INT8 ONNX trial** (A2): already the accepted row T235 (R25); keep TEI until the eval shows parity.
6. **Separate tunnel exit server** (B3): the team tunnel must not end on the production server (production IP reputation, bandwidth, CPU). Small server, owner cost decision (about 4-5 EUR/month class).
7. **Tunnel client** (B1/B2): one sing-box template for Mac, iPhone and the box: `urltest` over Hysteria2 (BBR or Brutal capped below the measured line) + VLESS-REALITY-Vision (TCP, survives UDP blocks) + later a WebSocket-over-CDN leg; `auto_detect_interface`; split routing (local sites and private ranges direct); DoH over the tunnel; no multiplex on Vision/Hysteria2.
8. **Tunnel benchmark script** (B4): throughput, loss and TTFB through the tunnel only, addresses redacted.
9. **Hosted CI as the default** (C3): while the repo is public, hosted runners (x86 and arm64) are free; the laptop becomes optional (heavy jobs, phone, backups). This removes the laptop as a merge blocker. Already in effect (`CI_RUNNER_MODE=hosted`).
10. **Repo map for agents** (C2): a deterministic, generated symbol map (stdlib `ast` for Python, a TS export scan) that lanes read before opening files; complements the codebase-memory MCP and `scripts/dev/live_state.py`.

## Rejected or changed (conflicts with our rules or facts)
- `docker image prune -af` / Watchtower: **never** (rollback needs the `:prev` images). Prune build cache only (#1525 does 24 h).
- `python:3.12-slim`: no (see above).
- PyMuPDF as a parser: AGPL, already removed.
- Vector (MPL-2.0) for logs: outside the runtime licence rule; if observability comes, use VictoriaMetrics/VictoriaLogs native ingestion (Apache-2.0) or journald. Observability stays **TRIAL after** RAM is freed.
- `swappiness=100` and "enable zram": zram already exists; tune only after the RAM fixes, with measurements.
- R2 off-site backups as a new item: we already run restic DR plus Telegram and Neon off-site copies; R2 for the box stays an owner choice.
- A second production server: **HOLD** until rows 1-3 are done and measured (R39 agrees).

## Order
1 (build off prod) and 2 (image diet) first: together they remove the RAM spikes, most of the disk use and the slow deploys. Then 3, then 4/5 behind the eval gate. Tunnel rows 6-8 run in parallel (owner + hub, not lanes).
