import importlib.util
import sys
import os
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CONTRACT_PATH = ROOT / "scripts" / "ops" / "ci_box" / "local_host" / "cutover_contract.py"
VERIFY_SH = ROOT / "scripts" / "ops" / "ci_box" / "local_host" / "verify_cutover.sh"


def _load_contract():
    spec = importlib.util.spec_from_file_location("cutover_contract_test", CONTRACT_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


class TestLocalHostCutoverContract(unittest.TestCase):
    def test_golden_contract_passes_and_rejects_bad_probe(self):
        mod = _load_contract()
        good = mod.CutoverProbeInput(
            pg_version_num=170002,
            app_role="roxira_app",
            rolsuper=False,
            rolbypassrls=False,
            maintain_count=0,
            pgbouncer_alias="roxira_rls",
            server_reset_query_always=1,
            valkey_pong="PONG",
            qdrant_path="/srv/data/qdrant/storage",
            qdrant_ready_http=200,
            restic_root="/srv/data/backups",
            cloudflared_ready_http=200,
        )
        self.assertEqual(mod.validate_cutover_probe(good), [])

        bad = mod.CutoverProbeInput(
            pg_version_num=160000,
            app_role="enterprise_admin",
            rolsuper=True,
            rolbypassrls=True,
            maintain_count=3,
            pgbouncer_alias="enterprise_db",
            server_reset_query_always=0,
            valkey_pong="ERR",
            qdrant_path="/tmp/qdrant",
            qdrant_ready_http=503,
            restic_root="/tmp/data",
            cloudflared_ready_http=502,
        )
        errs = mod.validate_cutover_probe(bad)
        self.assertGreaterEqual(len(errs), 8)

    def test_verify_cutover_script_with_fake_binaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            bindir = pathlib.Path(tmp) / "bin"
            bindir.mkdir()

            def stub(name: str, body: str):
                p = bindir / name
                p.write_text("#!/usr/bin/env bash\n" + body, encoding="utf-8")
                p.chmod(0o755)

            stub(
                "psql",
                'case "$*" in *server_version_num*) echo 170002;; *rolsuper*) echo "roxira_app|f|f";; *MAINTAIN*) echo 0;; esac\n',
            )
            stub("valkey-cli", "echo PONG\n")
            stub("curl", "printf 200\n")
            stub("restic", "exit 0\n")

            env = os.environ.copy()
            env["PATH"] = f"{bindir}:{env['PATH']}"
            res = subprocess.run(
                ["bash", str(VERIFY_SH)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn("CUTOVER_CONTRACT_OK", res.stdout)


if __name__ == "__main__":
    unittest.main()
