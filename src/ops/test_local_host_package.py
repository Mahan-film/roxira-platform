import hashlib
import importlib.util
import json
import pathlib
import subprocess
import tarfile
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
PKG_PY = ROOT / "scripts" / "ops" / "ci_box" / "local_host" / "package_cutover_kit.py"
PKG_SH = ROOT / "scripts" / "ops" / "ci_box" / "local_host" / "package_cutover.sh"


def _load_pkg():
    spec = importlib.util.spec_from_file_location("package_cutover_kit_test", PKG_PY)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestLocalHostPackageKit(unittest.TestCase):
    def test_package_excludes_secrets_and_writes_sha256_manifest(self):
        mod = _load_pkg()
        with tempfile.TemporaryDirectory() as tmp:
            t = pathlib.Path(tmp)
            src = t / "local_host"
            src.mkdir()
            (src / "verify_cutover.sh").write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
            (src / ".env").write_text("SECRET=never\n", encoding="utf-8")
            (src / "tunnel.key").write_text("KEY=never\n", encoding="utf-8")
            out = t / "kit.tar.gz"

            manifest = mod.package_kit(src, out)
            self.assertIn("local_host/verify_cutover.sh", manifest)
            self.assertNotIn("local_host/.env", manifest)
            self.assertNotIn("local_host/tunnel.key", manifest)

            expected_sha = hashlib.sha256(
                (src / "verify_cutover.sh").read_bytes()
            ).hexdigest()
            self.assertEqual(manifest["local_host/verify_cutover.sh"], expected_sha)

            with tarfile.open(out, "r:gz") as tf:
                names = tf.getnames()
                self.assertIn("local_host/verify_cutover.sh", names)
                self.assertIn("MANIFEST.sha256.json", names)
                self.assertNotIn("local_host/.env", names)
                parsed = json.loads(tf.extractfile("MANIFEST.sha256.json").read().decode())
                self.assertEqual(parsed, manifest)

    def test_package_sh_runs_cleanly(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = pathlib.Path(tmp) / "bundle.tar.gz"
            res = subprocess.run(
                ["bash", str(PKG_SH), str(out)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertTrue(out.is_file())
            self.assertIn("PACKAGED", res.stdout)


if __name__ == "__main__":
    unittest.main()
