import json
import sys
import tempfile
import unittest
from pathlib import Path

MODULE = None


def setUpModule() -> None:
    global MODULE
    repo_root = Path(__file__).resolve().parents[3]
    ci_dir = str(repo_root / "scripts" / "ci")
    if ci_dir not in sys.path:
        sys.path.insert(0, ci_dir)
    import stryker_accounting_diff  # type: ignore

    MODULE = stryker_accounting_diff


class StrykerAccountingDiffTest(unittest.TestCase):
    def test_select_accounting_targets_filters_specs_and_non_accounting(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            keep_files = [
                "output_apps/enterprise_hub/modules/accounting/money.ts",
                "output_apps/enterprise_hub/modules/accounting/services/accounting.service.ts",
            ]
            ignore_files = [
                "output_apps/enterprise_hub/modules/accounting/money.spec.ts",
                "output_apps/enterprise_hub/modules/accounting/control-accounts.pg.spec.ts",
                "output_apps/enterprise_hub/modules/accounting/entities/journal-entry.entity.ts",
                "output_apps/enterprise_hub/modules/accounting/dto/create-account.dto.ts",
                "output_apps/enterprise_hub/modules/accounting/accounting.module.ts",
                "output_apps/enterprise_hub/modules/accounting/__fixtures__/seed.ts",
                "output_apps/enterprise_hub/modules/auth/services/totp.service.ts",
                "docs/STATE.md",
            ]
            for rel in keep_files + ignore_files:
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text("export const x = 1;\n", encoding="utf-8")

            deleted_path = "output_apps/enterprise_hub/modules/accounting/services/deleted.service.ts"
            result = MODULE.select_accounting_targets(
                keep_files + ignore_files + [deleted_path],
                repo_root=root,
            )
            self.assertEqual(
                result,
                [
                    "modules/accounting/money.ts",
                    "modules/accounting/services/accounting.service.ts",
                ],
            )

    def test_summarize_mutation_report_computes_score_and_table(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            report_path = Path(tmp) / "mutation.json"
            payload = {
                "files": {
                    "modules/accounting/money.ts": {
                        "mutants": [
                            {"status": "Killed"},
                            {"status": "Killed"},
                            {"status": "Timeout"},
                            {"status": "Survived"},
                            {"status": "Ignored"},
                        ]
                    },
                    "modules/accounting/services/accounting.service.ts": {
                        "mutants": [
                            {"status": "Killed"},
                            {"status": "NoCoverage"},
                        ]
                    },
                }
            }
            report_path.write_text(json.dumps(payload), encoding="utf-8")
            md = MODULE.summarize_mutation_report(
                report_path,
                mode="pr-diff",
                targets="modules/accounting/money.ts",
            )
            self.assertIn("**66.7%** (4/6 detected; report-only, no gate)", md)
            self.assertIn("`modules/accounting/money.ts` | 75.0% | 3 | 1 | 0", md)
            self.assertIn("`modules/accounting/services/accounting.service.ts` | 50.0% | 1 | 0 | 1", md)

    def test_summarize_mutation_report_handles_missing_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing.json"
            md = MODULE.summarize_mutation_report(missing, mode="nightly")
            self.assertIn("No mutation report found", md)


if __name__ == "__main__":
    unittest.main()
