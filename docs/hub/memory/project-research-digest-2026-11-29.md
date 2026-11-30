---
name: project-research-digest-2026-11-29
description: "Condensed decisions from all deep research (R1-R36, infra, accounting, Smart Judge, business) as of 2026-11-29"
metadata:
  node_type: memory
  type: project
  originSessionId: a1ed5a27-b7d7-43ba-bcd1-21168bea5501
  modified: 2026-11-28T21:24:33.855Z
---

Four read-only digests of docs/strategy/research + docs/research (2026-11-29). Winners where reports conflict:

Infra: prod stays one compose host, autodeploy; Valkey replaces Redis (prod still redis:7); Qdrant 1.20.2 pending; WAL-G built but off; licence rule MIT/Apache/BSD/ISC only (Twenty CRM AGPL: unmodified only, still running on prod). CI on the box via JIT runners + polling merge gate; private flip needs box CI (hosted ~6k min/month vs 2k free). R22: NO consumer login (Claude Pro, Antigravity, consumer Gemini) on unattended paths; unattended = OpenCode + LiteLLM key pool, free first. Rejected: OpenHands, Mergify, Langfuse, Temporal, Biome, Tailscale/ZeroTier free tiers, Forgejo (mirror only). Open: Dockerfile.prod python 3.11 vs >=3.13 (owner choice in #1309), build-off-prod, phone stack off the laptop (R20 D6), heartbeat alert.

Accounting: Postgres modular monolith, append-only ledger, BIGINT minor units + NUMERIC rates, AI never posts, packs are data. #1473 S1-S12 gates everything; non-default packs frozen. Gaps: gapless per-company numbering (fin_document_sequences), company_id, hash chain (#964 trigger not attached), migration_batch_id + 24h rollback, several reports.

Smart Judge: hybrid BM25+dense with as-of filters, verifier, authority tiers DONE; open: rag_traces, answer cache, ColBERT p95, nightly eval on box (#987), corpus to 500 laws, voice targets 1.5s p50 (R30 wins: small paid voice under owner cap), name collision (rename question).

Business: product first; no entity/pricing/pilot asks until product done. Pending owner ask: #857 PgBouncer.

**Why:** owner asked for full understanding of all research; rebuilding it costs ~500k subagent tokens.
**How to apply:** use as a map, verify against the repo before acting. Related: [[project-state-2026-11-29]].
