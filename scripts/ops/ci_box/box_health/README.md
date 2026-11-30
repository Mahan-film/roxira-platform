# One-line box health reporter (`CI_BOX_HEALTH`, B5 / #1555)

Publishes a single machine-readable health line to the GitHub repository variable `CI_BOX_HEALTH` every 10 minutes via `roxira-box-health.timer` (user `mahanfilms`, no LLM, no IP addresses or secrets):

```text
v1 t=<unix> proxy=<ok|fail|unknown> reg=<ok|fail|unknown> pypi=<ok|fail|unknown> disk=<pct> srv=<pct|unknown> ram=<gib|unknown> phone=<up|down|unknown> sip=<yes|no|unknown> gate=<kill|pause|run|unknown> mirror=<date|fail|none|unknown> restic=<date|fail|none|unknown> export=<date|fail|none|unknown> drill=<date|fail|none|unknown>
```

## Install on the box (no sudo)

1. Dry-run:
   `bash scripts/ops/ci_box/box_health/install_user.sh`
2. Apply and start the 10-min user timer:
   `bash scripts/ops/ci_box/box_health/install_user.sh --apply`
3. Verify locally without writing to GitHub:
   `python3 ~/.local/share/roxira-box-health/bin/box_health.py print`
