# Roxira Platform State (2026-12-13)

- **Reference HEAD**: `origin/main` @ `523715c55`
- **Merged Highlights**: `#1771` unified `/app/*`, `#1755` JCS+HMAC copilot, `#1761` opening balance, `#1762` PG17 `REVOKE MAINTAIN` + `NULLIF` RLS, `#1764` FIFO return netting, `#1733`/`#1736`/`#1754` `local_host` kit.
- **Burn-In Node (`roxira-ci`)**: Headless `multi-user.target` burn-in since `2026-12-13 14:07:26`; `CI_RUNNER_MODE=hosted`, `cloudflared` off for live domains, `srv1` live.
- **Runtime & Data Baseline**: 14 active containers memory-capped (~3 GiB total RSS), Asterisk (`GPLv2`) stopped, PostgreSQL 17 with `164` public tables at migration `1789900054000`, and `22` Qdrant collections `green` (`<default_pack>`).
- Security/CSP (#1653): per-request CSP nonce middleware and strict `script-src` Report-Only rollout active in Next.js frontend.
