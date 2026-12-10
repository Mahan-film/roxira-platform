"""Tests for the nightly box-mirror.sh job embedded in scripts/ops/ci_box/07_user_mirror_export.sh.

Stdlib unittest. The job is cut out of the installer heredoc and run against a local mirror clone in a temp dir:
no network, no real data. Regression for 2026-11-22..28, when `git remote update --prune -q` failed every night
("unknown switch `q'").
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
INSTALLER = ROOT / "scripts/ops/ci_box/07_user_mirror_export.sh"


def mirror_job() -> str:
    text = INSTALLER.read_text()
    m = re.search(r"put \"\$LIB/box-mirror\.sh\" 755 <<'JOB'\n(.*?)\nJOB\n", text, re.S)
    assert m, "box-mirror.sh heredoc not found in the installer"
    return m.group(1) + "\n"


def git(*args, cwd=None):
    env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@example.invalid",
               GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.invalid")
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout


class MirrorJob(unittest.TestCase):
    def setUp(self):
        if not sys.platform.startswith("linux") or shutil.which("git") is None:
            self.skipTest("Linux with git only")
        self.tmp = Path(tempfile.mkdtemp(prefix="boxmirror."))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.src = self.tmp / "src"
        git("init", "-q", "-b", "main", str(self.src))
        (self.src / "a.txt").write_text("1\n")
        git("add", "a.txt", cwd=self.src)
        git("commit", "-q", "-m", "one", cwd=self.src)
        self.dest = self.tmp / "mirror" / "repo.git"
        self.dest.parent.mkdir()
        git("clone", "-q", "--mirror", str(self.src), str(self.dest))
        self.job = self.tmp / "box-mirror.sh"
        self.job.write_text(mirror_job())
        self.job.chmod(0o755)
        self.state = self.tmp / "state"

    def run_job(self):
        env = dict(os.environ, MIRROR_DIR=str(self.dest), XDG_STATE_HOME=str(self.state), HOME=str(self.tmp))
        return subprocess.run(["bash", str(self.job)], env=env, capture_output=True, text=True)

    def test_update_fetches_new_commits_and_prunes(self):
        git("branch", "gone", cwd=self.src)
        r = self.run_job()
        self.assertEqual(r.returncode, 0, r.stderr)
        (self.src / "a.txt").write_text("2\n")
        git("commit", "-q", "-am", "two", cwd=self.src)
        git("branch", "-D", "gone", cwd=self.src)
        r = self.run_job()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(" OK newest-commit=", r.stdout)
        self.assertEqual(git("rev-parse", "main", cwd=self.dest), git("rev-parse", "main", cwd=self.src))
        self.assertNotIn("gone", git("branch", "--list", cwd=self.dest))
        self.assertTrue((self.state / "roxira-box/mirror.last").read_text().startswith("OK "))

    def test_job_has_no_invalid_remote_update_switch(self):
        code = [ln for ln in mirror_job().splitlines() if not ln.lstrip().startswith("#")]
        self.assertFalse([ln for ln in code if re.search(r"remote update.*\s-q\b", ln)])


if __name__ == "__main__":
    unittest.main()
