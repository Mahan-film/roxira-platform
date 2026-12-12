# Local Laptop Hosting Kit (`scripts/ops/ci_box/local_host/`)

Slimmed Docker Compose override and operational helpers for running the Roxira stack on the Linux laptop (`roxira-ci`).

## Storage Layout
- **Hot NVMe (`ROXIRA_HOT_NVME_DIR=/var/lib/roxira-hot`):** PostgreSQL data/WAL, Redis, and Qdrant live storage.
- **Cold HDD (`ROXIRA_COLD_HDD_DIR=/srv/data/roxira-host`):** Cold backup archives, Qdrant snapshots, and restore-drill staging.

## Quick Commands
```bash
python3 scripts/ops/ci_box/local_host/local_host_stack.py config --dry-run
python3 scripts/ops/ci_box/local_host/local_host_stack.py up --env-file /etc/roxira/local_host.env
python3 scripts/ops/ci_box/local_host/local_host_stack.py status
```
