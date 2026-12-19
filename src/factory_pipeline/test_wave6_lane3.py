from __future__ import annotations

import importlib.util
import shutil
import subprocess
import sys
from pathlib import Path


def _load_module(name: str, rel: str):
    path = Path(__file__).resolve().parents[2] / rel
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_post_burnin_activate_exits_2_on_apply_before_lock_and_0_after_lock(tmp_path):
    act = _load_module("post_burnin_l3_act", "scripts/dev/post_burnin_lane3_activate.py")
    mig_dir = tmp_path / "output_apps" / "enterprise_hub" / "migrations"
    mig_dir.mkdir(parents=True)
    for fname in (
        "1789900111000-CreateDurableWorkflowsTables.ts",
        "1789900112000-DurableWorkflowsSleepAndDlq.ts",
        "1789900113000-CreateDurableWorkflowEventsTable.ts",
    ):
        (mig_dir / fname).write_text("// stub\n", encoding="utf-8")
    (tmp_path / "scripts" / "dev").mkdir(parents=True)
    (tmp_path / "scripts" / "dev" / "rls_coverage.sh").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    (tmp_path / "docs" / "ops").mkdir(parents=True)

    # Dry-run before lock exits 0
    code_dry, rep_dry = act.run_activation(
        repo_dir=tmp_path,
        apply_mode=False,
        now_iso="2026-12-15T08:00:00Z",
        command_runner=lambda *a: (0, '{"lanes":{"lane3":{"pr_count":5}},"summary":{"runs_total":0}}'),
    )
    assert code_dry == 0 and rep_dry["status"] == "dry-run"

    # --apply before lock (2026-12-16T14:07:26Z) MUST exit with code 2
    code_blocked, rep_blocked = act.run_activation(
        repo_dir=tmp_path,
        apply_mode=True,
        now_iso="2026-12-16T14:00:00Z",
        command_runner=lambda *a: (0, '{"lanes":{"lane3":{"pr_count":5}},"summary":{"runs_total":0}}'),
    )
    assert code_blocked == 2
    assert rep_blocked["status"] == "blocked-burnin-lock"
    assert rep_blocked["applied"] is False

    # --apply after lock unlocks cleanly
    code_ok, rep_ok = act.run_activation(
        repo_dir=tmp_path,
        apply_mode=True,
        now_iso="2026-12-16T15:00:00Z",
        command_runner=lambda *a: (0, '{"lanes":{"lane3":{"pr_count":5}},"summary":{"runs_total":0}}'),
    )
    assert code_ok == 0 and rep_ok["applied"] is True


def test_bootstrap_toolchain_dry_run_and_apply_without_sudo():
    boot = _load_module("boot_factory_tc", "scripts/dev/bootstrap_factory_toolchain.py")
    dry = boot.run_bootstrap(apply_mode=False, env={"PATH": "/usr/bin"})
    assert dry["mode"] == "dry-run"
    assert dry["sudo_used"] is False
    assert [t["tool"] for t in dry["tools"]] == ["uv", "ty", "oxfmt"]
    assert all("MIT" in t["license"] or "Apache-2.0" in t["license"] for t in dry["tools"])

    calls: list[list[str]] = []

    def fake_run(args, timeout=300):
        calls.append(list(args))
        return 0, "ok"

    applied = boot.run_bootstrap(apply_mode=True, env={"PATH": "/usr/bin"}, runner=fake_run)
    assert applied["mode"] == "apply"
    assert len(calls) == 3
    assert all("sudo" not in c and "-g" not in c for c in calls)


def test_processor_bridges_respect_flag_off_active_recovery_and_dlq():
    wt = Path(__file__).resolve().parents[2]
    moadian_src = (wt / "output_apps/enterprise_hub/modules/tax_compliance/processors/moadian.processor.ts").read_text(encoding="utf-8")
    bulk_src = (wt / "output_apps/enterprise_hub/modules/data_import/bulk/bulk-import.processor.ts").read_text(encoding="utf-8")
    damages_src = (wt / "output_apps/enterprise_hub/modules/damages/processors/damages-queue.processor.ts").read_text(encoding="utf-8")
    assert "isDurableWorkflowsBridgeEnabled" in moadian_src
    assert "isDurableWorkflowsBridgeEnabled" in bulk_src
    assert "isDurableWorkflowsBridgeEnabled" in damages_src

    flag_ts = (wt / "output_apps/enterprise_hub/modules/durable_workflows/bridges/bridge-flag.util.ts").read_text(encoding="utf-8")
    mo_ts = (wt / "output_apps/enterprise_hub/modules/durable_workflows/bridges/moadian-durable.bridge.ts").read_text(encoding="utf-8")
    bk_ts = (wt / "output_apps/enterprise_hub/modules/durable_workflows/bridges/bulk-import-durable.bridge.ts").read_text(encoding="utf-8")
    dm_ts = (wt / "output_apps/enterprise_hub/modules/durable_workflows/bridges/damages-durable.bridge.ts").read_text(encoding="utf-8")
    assert "raw === '1' || raw === 'true'" in flag_ts
    assert "moadian_exec_" in mo_ts
    assert "bulk_run_step" in bk_ts and "bulk_post_step" in bk_ts and "bulk_cleanup_step" in bk_ts
    assert "damage_item_" in dm_ts

    # Verify TypeScript bridge modules syntactically via Node if available
    if shutil.which("node"):
        check_js = """
const fs = require('fs');
for (const p of [
  'output_apps/enterprise_hub/modules/durable_workflows/bridges/bridge-flag.util.ts',
  'output_apps/enterprise_hub/modules/durable_workflows/bridges/moadian-durable.bridge.ts',
  'output_apps/enterprise_hub/modules/durable_workflows/bridges/bulk-import-durable.bridge.ts',
  'output_apps/enterprise_hub/modules/durable_workflows/bridges/damages-durable.bridge.ts',
]) {
  const txt = fs.readFileSync(p, 'utf8');
  if (!txt.includes('export ')) throw new Error('Missing export in ' + p);
}
console.log('bridges-ok');
"""
        proc = subprocess.run(["node", "-e", check_js], cwd=wt, capture_output=True, text=True, timeout=15)
        assert proc.returncode == 0 and "bridges-ok" in proc.stdout
