"""Standard-library unittest suite for scripts/ops/post_burnin_cutover.py (works offline on macOS & Linux)."""

from __future__ import annotations

import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from post_burnin_cutover import (
    BURN_IN_UNLOCK_UTC,
    REQUIRED_ARTIFACTS,
    audit_artifacts,
    build_cutover_report,
    check_burn_in_lock,
)


class PostBurnInCutoverTests(unittest.TestCase):
    def test_burn_in_lock_blocks_before_unlock_and_opens_at_unlock(self) -> None:
        before = datetime(2026, 12, 16, 14, 7, 25, tzinfo=timezone.utc)
        locked, rem = check_burn_in_lock(before)
        self.assertTrue(locked)
        self.assertEqual(rem, 1)

        locked_after, rem_after = check_burn_in_lock(BURN_IN_UNLOCK_UTC)
        self.assertFalse(locked_after)
        self.assertEqual(rem_after, 0)

    def test_apply_is_hard_blocked_before_burn_in_unlock(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for rel in REQUIRED_ARTIFACTS.values():
                target = root / rel
                if "." in target.name:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text("ok\n", encoding="utf-8")
                else:
                    target.mkdir(parents=True, exist_ok=True)

            before = datetime(2026, 12, 15, 8, 0, 0, tzinfo=timezone.utc)
            code, report = build_cutover_report(root, apply=True, mode="macbook-offline", now_utc=before)
            self.assertEqual(code, 2)
            self.assertEqual(report["status"], "BLOCKED_BY_BURN_IN")
            self.assertEqual(report["execution_mode"], "macbook-offline")

    def test_dry_run_and_post_unlock_apply_succeed_when_artifacts_present(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for rel in REQUIRED_ARTIFACTS.values():
                target = root / rel
                if "." in target.name:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text("# Header\n| col |\n| --- |\n| val |\n", encoding="utf-8")
                else:
                    target.mkdir(parents=True, exist_ok=True)

            before = datetime(2026, 12, 15, 8, 0, 0, tzinfo=timezone.utc)
            code_dry, rep_dry = build_cutover_report(root, apply=False, mode="macbook-offline", now_utc=before)
            self.assertEqual(code_dry, 0)
            self.assertEqual(rep_dry["status"], "DRY_RUN_OK")

            code_apply, rep_apply = build_cutover_report(root, apply=True, mode="ci-host", now_utc=BURN_IN_UNLOCK_UTC)
            self.assertEqual(code_apply, 0)
            self.assertEqual(rep_apply["status"], "READY_TO_APPLY")

    def test_missing_artifacts_returns_exit_code_1(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            res = audit_artifacts(Path(tmp))
            self.assertFalse(res["ok"])
            self.assertGreater(len(res["missing"]), 0)


if __name__ == "__main__":
    unittest.main()
