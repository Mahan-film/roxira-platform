# CI Box Scripts (`scripts/ops/ci_box/`)

Operational scripts, systemd units, and runbooks for the Linux CI & phone box (`roxira-ci`).

| Directory / script | Purpose |
|---|---|
| `01_root_*.sh` – `11_runner_register.sh` | Idempotent host bootstrap scripts (`--dry-run` first) |
| `jit_pool/` | Ephemeral JIT CI runner controller (`CI_BOX_HEARTBEAT`) and launchers |
| `merge_gate/` | Polling merge gate (`roxira-merge-gate.timer`) |
| `status_page/` | Static HTML status page and Telegram alerts (`roxira-status-*`) |
| `box_health/` | One-line `CI_BOX_HEALTH` reporter (`roxira-box-health.timer`, every 10 min, `#1555`) |
| `box_backup/` | Restic user-data backup and restore drill (`box_backup.sh`, `restore_drill.sh`) |
| `agent_bridge/` | Issue `#965` bridge |
| `lane_runner/` | Local lane runner (`lane-run`) and readiness checks |
| `builder_egress/` | Egress allowlist proxy and sandbox wrappers |
| `source_watcher/` | R22 watcher unit & daily report |

## Installing the `CI_BOX_HEALTH` 10-min user timer (`#1555`)

```bash
bash scripts/ops/ci_box/box_health/install_user.sh          # dry-run
bash scripts/ops/ci_box/box_health/install_user.sh --apply  # install & start timer
```

Tests live under `src/ops/` (run offline via `pytest -m "not integration"`).
