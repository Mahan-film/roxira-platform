# `box_daily` (B7, #1556)

Scripted `BOX: daily <date>` reporter on `#592` (stdlib-only, zero LLM tokens).

- Runs daily at `08:00` via `roxira-box-daily.timer` (`Persistent=true`).
- Reads `CI_BOX_HEALTH`, last-24h PR opened/merged counts per box lane, sheds, and failed systemd units.
- Deduplicates at most once per day via `~/.local/state/roxira/box-daily.last` and `#592` comment check.

Install on the CI box:
```bash
bash scripts/ops/ci_box/box_daily/install_user.sh
```
