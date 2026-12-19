# Third-Party Notices & SBOM Attribution Ledger — R47 Stage-2 Verification

**Date:** 2026-12-19
**Scope:** R47 Stage-2 primary-source license, attribution, and SBOM hygiene rulings for the Roxira platform.
**Note:** This document records verified upstream licenses and required attribution notices. It does **not** claim a live SBOM scan has been executed against production images (see [SBOM.md](../ops/SBOM.md) and `scripts/ops/sbom/sbom_scan.sh` for the scheduled container scan pipeline).

---

## Summary Matrix

| Component | Verified License(s) | Notice / Disclosure Obligation | Repository Touchpoints |
| --- | --- | --- | --- |
| `modelcontextprotocol` (MCP specs, SDKs, docs) | `MIT` (prior) + `Apache-2.0` (new code/specs) + `CC-BY-4.0` (docs) | Retain both `MIT` and `Apache-2.0` notices; credit docs under `CC-BY-4.0` | `output_apps/enterprise_hub/mcp/mcp-sdk.ts`, `docs/ops/MCP_SERVER.md` |
| `Next.js v16.5.0` (R47 baseline; repo pin `16.5.1`) + vendored `client-only@0.0.1` | `MIT` | Retain `Next.js` and `client-only@0.0.1` `MIT` attribution records | `output_apps/enterprise_hub/frontend/package.json`, `output_apps/enterprise_hub/frontend/package-lock.json` |
| `microsoft/onnxruntime` + transitive `Eigen` + `ONNX` | `MIT` (core) + `MPL-2.0` (`Eigen`) + `Apache-2.0` (`ONNX`) | Disclose `Eigen` `MPL-2.0` source location; retain `ONNX` `Apache-2.0` `NOTICE`; exclude upstream `testdata` fixtures | `output_apps/generated_modules/smartjudge/legal_graph/onnx_bge_m3.py` |
| `livekit/sip` & `livekit-server` | `Apache-2.0` | Retain `Apache-2.0` notices; replaces retired GPLv2 `Asterisk` | `docs/ops/PHONE_MONITORING.md`, `docs/ops/SIP_NAT_TRUNK_RUNBOOK.md` |
| `cloudflare/cloudflared` | `Apache-2.0` (since `2022.1.3`) | Retain `Apache-2.0` notice; enforce `protocol: http2` loopback-only ingress | `scripts/ops/ci_box/local_host/render_cloudflared.py`, `scripts/ops/ci_box/local_host/cloudflared-config.yml.tmpl`, `scripts/ops/ci_box/local_host/cutover_contract.py`, `scripts/ops/ci_box/cloudflared/r47_http2_profile.py` |
| `maximhq/bifrost` | `Apache-2.0` | Retain `Apache-2.0` notice | `scripts/infra/gateway_next/render_bifrost.py`, `scripts/infra/gateway_next/docker-compose.bifrost.yml`, `scripts/infra/gateway_next/cutover_bifrost.py` |

---

## 1. `modelcontextprotocol` (`MIT` + `Apache-2.0` + `CC-BY-4.0`)

- **Upstream licensing transition:** The Model Context Protocol repositories are transitioning from `MIT` to `Apache-2.0` for code and protocol specifications, with documentation licensed under `CC-BY-4.0`.
- **Attribution obligation:**
  - Preserve both the prior `MIT` copyright/permission notice and the `Apache-2.0` license notice for any MCP SDK or spec-derived code.
  - Attribute documentation excerpts and specification references under `CC-BY-4.0` (with link to the canonical spec version, e.g., `2025-06-18` and `2026-07-28` Streamable HTTP).
- **Architectural alignment (R47):** Roxira targets dual compatibility: legacy `2025-06-18` `initialize` handshake alongside `2026-07-28` stateless HTTP `POST`, `server/discover`, `Mcp-*` headers, strict `Origin` validation (`403 Forbidden` on disallowed origin), and `202 Accepted` for notifications.
- **Repository references:** `output_apps/enterprise_hub/mcp/mcp-sdk.ts`, `docs/ops/MCP_SERVER.md`.

---

## 2. `Next.js v16.5.0` (`MIT`) and Vendored `client-only@0.0.1` (`MIT`)

- **Next.js:**
  - R47 Stage-2 audited baseline: `Next.js v16.5.0` (`MIT`).
  - Current pinned dependency in `output_apps/enterprise_hub/frontend/package.json`: `"next": "16.5.1"` (`MIT`).
  - Obligation: Retain the Vercel `MIT` copyright and permission notice in bundled distributions and SBOM records.
- **Vendored `client-only@0.0.1`:**
  - Verified entry in `output_apps/enterprise_hub/frontend/package-lock.json` (`node_modules/client-only`): version `0.0.1`, license `MIT`.
  - Attribution record: Maintain an explicit SBOM ledger entry for `client-only@0.0.1` (`MIT`) so automated scanners do not lose visibility into vendored/transitive boundary packages.

---

## 3. `microsoft/onnxruntime` (`MIT`), `Eigen` (`MPL-2.0`), `ONNX` (`Apache-2.0`), and `testdata` Exclusion

- **Core runtime (`microsoft/onnxruntime`):** Licensed under `MIT`. Retain the Microsoft `MIT` license text and copyright notice.
- **Transitive `Eigen` (`MPL-2.0` — source-location disclosure):**
  - `MPL-2.0` is a file-level weak-copyleft license. Unmodified consumption is permitted alongside proprietary or permissively licensed code, **provided** the source location of the `Eigen` distribution used is disclosed and any modified `MPL-2.0` files remain available under `MPL-2.0`.
  - Upstream source location: `https://gitlab.com/libeigen/eigen` (exact pinned revision to be recorded from the container/wheel SBOM at release time).
  - Roxira does **not** patch `Eigen` source files.
- **Transitive `ONNX` (`Apache-2.0` — `NOTICE` retention):**
  - Retain the upstream `ONNX` `Apache-2.0` `LICENSE` and `NOTICE` files in release artifacts and SBOM bundles.
- **Explicit exclusion of upstream `testdata` fixtures:**
  - Upstream `microsoft/onnxruntime` `testdata` fixture assets are **excluded** from Roxira runtime images, model bundles, and SBOM redistributions due to heterogeneous third-party provenance across test fixtures.
- **R47 model-export provenance ruling:**
  - **Rejected:** `yuniko-software/bge-m3-onnx` (no verified `LICENSE` file in repository) and single-head `optimum-cli export onnx` output (drops `sparse_vecs` and `colbert_vecs`).
  - **Verified replacement path:** Custom `torch.onnx.export` three-head wrapper built strictly against `FlagOpen/FlagEmbedding` (`MIT`) and `BAAI/bge-m3` (`MIT`), slicing `out["colbert_vecs"][:, 1:, :]` with external data files and `onnxruntime.quantization.quantize_dynamic` (`MatMul`, `per_channel=True`, `reduce_range=False`, `QuantType.QInt8`, `use_external_data_format=True`).
- **Repository reference:** `output_apps/generated_modules/smartjudge/legal_graph/onnx_bge_m3.py`.

---

## 4. `livekit/sip` & `livekit-server` (`Apache-2.0`) — Replacing Retired GPLv2 `Asterisk`

- **License verification (R47 Stage-2):**
  - `livekit/sip` carries explicit `Apache-2.0` license headers (verified in `pkg/sip/types.go` and `magefile.go`).
  - `livekit-server` is licensed under `Apache-2.0`.
- **Retirement of GPLv2 `Asterisk`:**
  - Legacy deployments documented a transitional `Asterisk` bridge (`lk-sabanet-bridge`) for carrier SIP registration (see `docs/ops/PHONE_MONITORING.md` and `docs/ops/SIP_NAT_TRUNK_RUNBOOK.md`).
  - `Asterisk` (GPLv2) is marked retired from the target R47 voice stack in favor of the `Apache-2.0` `livekit/sip` + `livekit-server` stack to eliminate copyleft distribution obligations in the voice signaling path.
- **Attribution obligation:** Retain `Apache-2.0` license and `NOTICE` files for both `livekit/sip` and `livekit-server` in packaged images and SBOM outputs.

---

## 5. `cloudflare/cloudflared` (`Apache-2.0`) and `maximhq/bifrost` (`Apache-2.0`)

- **`cloudflare/cloudflared` (`Apache-2.0`, since `2022.1.3`):**
  - Verified permissive `Apache-2.0` license for tunnel ingress termination.
  - Declarative configuration and validators:
    - `scripts/ops/ci_box/local_host/cloudflared-config.yml.tmpl`
    - `scripts/ops/ci_box/local_host/render_cloudflared.py`
    - `scripts/ops/ci_box/local_host/cutover_contract.py`
    - `scripts/ops/ci_box/cloudflared/r47_http2_profile.py` (enforces `protocol: http2`, `connectTimeout: 10s`, `keepAliveTimeout: 1m30s`, loopback-only `127.0.0.1` origins on `:3000`, `:3001`, `:8000`, `:7880`, and trailing `service: http_status:404`).
  - Obligation: Retain `Apache-2.0` license and copyright notice alongside any redistributed binary or container layer.
- **`maximhq/bifrost` (`Apache-2.0`):**
  - Verified permissive `Apache-2.0` license for the LLM gateway replacement stack.
  - Repository touchpoints:
    - `scripts/infra/gateway_next/render_bifrost.py`
    - `scripts/infra/gateway_next/docker-compose.bifrost.yml`
    - `scripts/infra/gateway_next/cutover_bifrost.py`
  - Obligation: Retain `Apache-2.0` license and copyright notice alongside any redistributed binary or container layer.

---

## 6. SBOM & Verification Hygiene Checklist

- Daily container SPDX SBOM generation is configured via `scripts/ops/sbom/sbom_scan.sh` (documented in `docs/ops/SBOM.md`).
- Release artifacts MUST verify:
  1. No `yuniko-software/bge-m3-onnx` weights or unverified-license artifacts are present.
  2. No upstream `onnxruntime` `testdata` fixtures are copied into runtime images or model archives.
  3. `Eigen` `MPL-2.0` source location, `ONNX` `Apache-2.0` `NOTICE`, and `client-only@0.0.1` `MIT` entries are preserved in the SBOM ledger.
  4. Both `MIT` and `Apache-2.0` notices are preserved for `modelcontextprotocol`, plus `CC-BY-4.0` attribution for docs.
  5. Retired GPLv2 `Asterisk` images are excluded from target R47 voice-stack bundles.
