# R39 deep research prompt (owner runs it in Gemini Deep Research; the hub digests the answer)

Paste everything inside the fence. Ask for the answer as one Markdown document. Then save it as
`docs/strategy/research/R39_GEMINI.md` (or give it to the hub chat), and the hub writes `R39_DIGEST.md`.

```text
You are a senior infrastructure and platform architect. Research the current state of the art
(late 2026) and give decisions for OUR situation, not generic advice. Prefer primary sources
(official docs, release notes, benchmarks with method). For every claim give a link and the date
you checked it. Mark anything you could not verify as UNVERIFIED. Do not invent version numbers.

OUR SITUATION
- Product: multi-tenant SaaS (accounting/ERP/CRM/HR/tax, NestJS + Next.js) plus a legal AI
  assistant (Python FastAPI, RAG on Qdrant with BM25 + dense hybrid, TEI bge-m3 embeddings on CPU,
  LiteLLM key-pool gateway, free LLM tiers first, paid fallback). Postgres 17 + PgBouncer, Redis 7
  (moving to Valkey), nginx, Docker Compose, about 20 containers.
- ONE production server: 4 vCPU arm64, 7.5 GiB RAM, 75 GB disk; swap about 4 GiB used, disk 75%.
  It pulls `main` every 5 minutes and BUILDS the Docker images on the server itself (Next.js and
  NestJS builds spike RAM). Python image still ships torch/docling although embeddings run in TEI.
- CI: GitHub Actions on a public repo plus ephemeral self-hosted JIT runners on one consumer
  laptop (x86_64, 24 GB) at home. The laptop is a single point of failure (it was offline 2.5 days
  and nothing merged).
- Builders: AI coding agents (Gemini in Antigravity as stateless queue workers, Claude Code as
  the hub). Token cost matters. State lives in git, GitHub issues/PRs and docs.
- Network: the team works from a network with heavy DPI, TLS-SNI and IP allowlisting, and
  periodic UDP/QUIC throttling. The team uses a self-hosted tunnel (sing-box client; Hysteria2
  with salamander obfs and port hopping, plus a VLESS-REALITY server and an SSH fallback). Today
  the tunnel server is the SAME machine as production.
- Hard rules: lowest cost; runtime licences MIT/Apache-2.0/BSD/ISC/PostgreSQL only (no AGPL, SSPL,
  BSL, ELv2 at runtime); no consumer logins on unattended agent paths; no secrets in git.

QUESTIONS (answer each with: recommendation, why for us, cost, licence, risk, effort S/M/L,
how to measure success, rollback; then a verdict ADOPT / TRIAL / HOLD / REJECT)

A. Production server slimming (target: swap under 500 MB, disk under 60%, deploy under 60 s):
  1. Build off the server: CI builds multi-arch (arm64) images and pushes to GHCR; the server only
     pulls. Compare plain docker buildx + GHCR, Depot-like free tiers, Kaniko/BuildKit rootless on
     the laptop, and cross-building arm64 on x86 (QEMU cost) vs native arm64 hosted runners.
  2. Embeddings: keep TEI bge-m3 (about 2.8 GB) vs INT8 ONNX in-process vs a smaller multilingual
     model vs a free embedding API, for Persian legal text retrieval quality (recall@5).
  3. Python image diet: remove torch/torchvision/sentence-transformers/docling from the API image
     when embeddings and OCR run elsewhere; measured size and RAM wins in similar projects.
  4. Right-size Postgres 17 + PgBouncer for a small DB (about 150 MB), Valkey vs Redis memory,
     Qdrant 1.20 memory settings (on-disk vectors, quantization) for about 20k-200k points.
  5. Swap/zram tuning for a 7.5 GiB arm64 host running containers with memory limits.
  6. When is a second small server (or splitting the AI core) cheaper than squeezing one box?

B. Fast, resilient tunnel for a team on a DPI-heavy network:
  1. Best protocols late 2026 for speed and survival under SNI/IP allowlisting and UDP throttling:
     Hysteria2 (Brutal vs BBR, port hopping, salamander), TUIC v5, VLESS-REALITY (with/without
     XTLS Vision), Shadowsocks-2022, ShadowTLS v3, AnyTLS, naiveproxy, WebSocket/gRPC/XHTTP over a
     CDN. Which combination in one sing-box `urltest` group gives the best speed with automatic
     failover when UDP is blocked?
  2. sing-box client best practice (1.13-1.14): DNS (DoH over the tunnel, fakeip or not), split
     routing for local sites, `auto_detect_interface`, TUN vs system proxy on macOS and iOS,
     multiplex, MTU, congestion control, keeping the config identical on Mac, iPhone and a Linux box.
  3. Should the tunnel exit run on a separate cheap VPS instead of the production server (risk of
     the production IP being flagged, bandwidth and CPU contention)? Typical cost, and how to keep
     its IP healthy (rotation, CDN fronting, low profile).
  4. How to measure: a repeatable speed and loss test that does not leak addresses.

C. Next-generation tools we may not know yet (late 2026), only where they fit our rules:
  1. AI coding agent orchestration: stateless queue workers, skills, scheduled automations,
     merge queues, review bots by a different model family; what new tools or patterns cut tokens
     and human relay (context engineering, auto-handoff, memory, MCP servers, repo maps).
  2. Session continuity for agents: the best way to give a fresh agent the live state cheaply
     (generated state snapshots, knowledge graphs of the repo, summaries), with examples.
  3. CI: resilient self-hosted runners at home (watchdogs, registry caches, offline fallback),
     cheap arm64 builds, merge-queue friendly CI.
  4. Ops: lightweight observability for one server (OpenTelemetry to a small backend,
     VictoriaMetrics/Logs, Grafana alternatives) under 300 MB RAM.
  5. Anything else that is a clear win for a two-person team running this stack at near-zero cost.

OUTPUT
1. A one-page executive summary: the 10 actions ranked by impact per effort.
2. Sections A, B, C with the per-question format above.
3. A table of every tool: name | category | licence | cost | verdict | source link | date checked.
4. Open questions you could not answer.
```
