"""Offline tests for scripts/ops/deploy_local.sh (no ssh, no network)."""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

import pytest



def script_path() -> Path:
    return Path(__file__).resolve().parents[2] / "scripts/ops/deploy_local.sh"


def test_script_exists_with_bash_shebang() -> None:
    path = script_path()
    assert path.is_file()
    assert path.read_text(encoding="utf-8").startswith("#!/usr/bin/env bash")


def test_script_passes_bash_syntax_check() -> None:
    result = subprocess.run(["bash", "-n", str(script_path())], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def test_script_refuses_without_subcommand() -> None:
    result = subprocess.run(
        ["bash", str(script_path())], capture_output=True, text=True, timeout=20
    )
    assert result.returncode != 0
    assert "Usage" in result.stderr


def test_script_text_has_no_password_or_foreign_ip() -> None:
    text = script_path().read_text(encoding="utf-8")
    assert "password" not in text.lower()
    ips = set(re.findall(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", text))
    assert ips <= {"127.0.0.1"}  # host comes from the ROXIRA_HOST ssh alias, never a literal IP


def test_rollback_dry_run_proves_no_execution(tmp_path: Path) -> None:
    state_dir = tmp_path / "state"
    state_dir.mkdir(parents=True)
    (state_dir / "prev_commit").write_text("abcdef1234567890\n", encoding="utf-8")
    (state_dir / "services").write_text("roxira_enterprise_backend\n", encoding="utf-8")

    import os
    env = {
        **os.environ,
        "DEPLOY_SSH_HOST": "local",
        "DEPLOY_STATE_DIR": str(state_dir),
    }
    result = subprocess.run(
        ["bash", str(script_path()), "rollback"],
        capture_output=True,
        text=True,
        env=env,
        timeout=10,
    )
    assert result.returncode == 0
    assert "dry-run: pass --yes to roll back" in (result.stdout + result.stderr)
    assert "rolled back to" not in (result.stdout + result.stderr)


def test_smoke_test_definition_includes_erp_backend_and_tenant_checks() -> None:
    text = script_path().read_text(encoding="utf-8")
    assert "BACKEND_HEALTH_PATH" in text
    assert "/api/backend/enterprise-hub/currency" in text
    assert "SMOKE_TENANT_ROUTE" in text
    assert "/api/backend/tenants/me" in text
    assert "SMOKE_AUTH_TOKEN" in text
    assert "http_code_auth" in text
    assert "smoke test FAILED; rolling back automatically" in text


def test_smoke_test_fails_and_rolls_back_when_erp_unhealthy(tmp_path: Path) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(parents=True)
    fake_curl = bin_dir / "curl"
    fake_curl.write_text(
        """#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    *"https://ghazihoushmand.ir/health"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      echo '{"status":"ONLINE","loaded_routers":[]}'
      exit 0 ;;
    *"https://ghazihoushmand.ir/admin"*|*"https://roxira.ir/admin"*|*"https://roxira.net/admin"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "404"; exit 0; fi
      exit 0 ;;
    *"/api/v1/apps/judge/chat"*)
      printf '{"status":"SUCCESS","reply":"ok"}\n200'
      exit 0 ;;
    *"/chat"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
    *"/pricing/plans"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
    *"/api/backend/enterprise-hub/currency"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "502"; exit 0; fi
      exit 0 ;;
    *"/api/backend/tenants/me"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
  esac
done
echo -n "200"
exit 0
""",
        encoding="utf-8",
    )
    fake_curl.chmod(0o755)

    import os
    env = {
        **os.environ,
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "DEPLOY_SSH_HOST": "local",
        "DEPLOY_SMOKE_AUTH_TOKEN": "test-token",
    }
    result = subprocess.run(
        ["bash", str(script_path()), "smoke"],
        capture_output=True,
        text=True,
        env=env,
        timeout=10,
    )
    assert result.returncode != 0
    assert "backend health" in (result.stdout + result.stderr)
    assert "smoke FAIL" in (result.stdout + result.stderr)


def test_smoke_test_succeeds_when_all_services_healthy(tmp_path: Path) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(parents=True)
    fake_curl = bin_dir / "curl"
    fake_curl.write_text(
        """#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    *"https://ghazihoushmand.ir/health"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      echo '{"status":"ONLINE","loaded_routers":[]}'
      exit 0 ;;
    *"https://ghazihoushmand.ir/admin"*|*"https://roxira.ir/admin"*|*"https://roxira.net/admin"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "404"; exit 0; fi
      exit 0 ;;
    *"/api/v1/apps/judge/chat"*)
      printf '{"status":"SUCCESS","reply":"ok"}\n200'
      exit 0 ;;
    *"/chat"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
    *"/pricing/plans"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
    *"/api/backend/enterprise-hub/currency"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
    *"/api/backend/tenants/me"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
  esac
done
echo -n "200"
exit 0
""",
        encoding="utf-8",
    )
    fake_curl.chmod(0o755)

    import os
    env = {
        **os.environ,
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "DEPLOY_SSH_HOST": "local",
        "DEPLOY_SMOKE_AUTH_TOKEN": "test-token",
    }
    result = subprocess.run(
        ["bash", str(script_path()), "smoke"],
        capture_output=True,
        text=True,
        env=env,
        timeout=10,
    )
    assert result.returncode == 0
    assert "backend health /api/backend/enterprise-hub/currency 200" in (result.stdout + result.stderr)
    assert "authenticated tenant read /api/backend/tenants/me 200" in (result.stdout + result.stderr)


def _write_healthy_fake_curl(bin_dir: Path) -> None:
    bin_dir.mkdir(parents=True, exist_ok=True)
    fake_curl = bin_dir / "curl"
    fake_curl.write_text(
        """#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    *"https://ghazihoushmand.ir/health"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      echo '{"status":"ONLINE","loaded_routers":[]}'
      exit 0 ;;
    *"https://ghazihoushmand.ir/admin"*|*"https://roxira.ir/admin"*|*"https://roxira.net/admin"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "404"; exit 0; fi
      exit 0 ;;
    *"/api/v1/apps/judge/chat"*)
      printf '{"status":"SUCCESS","reply":"ok"}\n200'
      exit 0 ;;
    *"/chat"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
    *"/pricing/plans"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
    *"/api/backend/enterprise-hub/currency"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
    *"/api/backend/tenants/me"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      exit 0 ;;
  esac
done
echo -n "200"
exit 0
""",
        encoding="utf-8",
    )
    fake_curl.chmod(0o755)


def test_smoke_test_skips_tenant_check_when_token_absent_and_no_quoting_error(tmp_path: Path) -> None:
    bin_dir = tmp_path / "bin"
    _write_healthy_fake_curl(bin_dir)
    remote_dir = tmp_path / "remote"
    remote_dir.mkdir()
    state_dir = tmp_path / "state"
    state_dir.mkdir()

    import os
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("SMOKE_AUTH_TOKEN", "DEPLOY_SMOKE_AUTH_TOKEN", "DEPLOY_SMOKE_SKIP_AUTH")
    }
    env.update(
        {
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "DEPLOY_SSH_HOST": "local",
            "DEPLOY_REMOTE_DIR": str(remote_dir),
            "DEPLOY_STATE_DIR": str(state_dir),
        }
    )
    result = subprocess.run(
        ["bash", str(script_path()), "smoke"],
        capture_output=True,
        text=True,
        env=env,
        timeout=10,
    )
    combined = result.stdout + result.stderr
    assert result.returncode == 0, combined
    assert "unexpected EOF" not in combined
    assert "smoke SKIP: SMOKE_AUTH_TOKEN not configured" in combined
    assert "backend health /api/backend/enterprise-hub/currency 200" in combined


def test_smoke_test_reads_quoted_token_from_env_file_without_quoting_error(tmp_path: Path) -> None:
    bin_dir = tmp_path / "bin"
    _write_healthy_fake_curl(bin_dir)
    remote_dir = tmp_path / "remote"
    remote_dir.mkdir()
    (remote_dir / ".env").write_text("SMOKE_AUTH_TOKEN='fake-smoke-val'\n", encoding="utf-8")
    state_dir = tmp_path / "state"
    state_dir.mkdir()

    import os
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("SMOKE_AUTH_TOKEN", "DEPLOY_SMOKE_AUTH_TOKEN", "DEPLOY_SMOKE_SKIP_AUTH")
    }
    env.update(
        {
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "DEPLOY_SSH_HOST": "local",
            "DEPLOY_REMOTE_DIR": str(remote_dir),
            "DEPLOY_STATE_DIR": str(state_dir),
        }
    )
    result = subprocess.run(
        ["bash", str(script_path()), "smoke"],
        capture_output=True,
        text=True,
        env=env,
        timeout=10,
    )
    combined = result.stdout + result.stderr
    assert result.returncode == 0, combined
    assert "unexpected EOF" not in combined
    assert "authenticated tenant read /api/backend/tenants/me 200" in combined
    assert "chat probe /api/v1/apps/judge/chat 200" in combined


def test_compute_services_routes_runtime_src_and_config_yaml_to_enterprise_app() -> None:
    text = script_path().read_text(encoding="utf-8")
    assert "src/*|config/*.yaml) need_app=1 ;;" in text
    assert "docker-compose.walg.yml" in text
    rb = (Path(__file__).resolve().parents[2] / "scripts/ops/rollback.sh").read_text(encoding="utf-8")
    assert "git checkout <prev sha>" in rb


def test_smoke_fails_when_chat_probe_fails(tmp_path: Path) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(parents=True)
    fake_curl = bin_dir / "curl"
    fake_curl.write_text(
        """#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    *"https://ghazihoushmand.ir/health"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "200"; exit 0; fi
      echo '{"status":"ONLINE","loaded_routers":[]}'
      exit 0 ;;
    *"https://ghazihoushmand.ir/admin"*|*"https://roxira.ir/admin"*|*"https://roxira.net/admin"*)
      if [[ "$*" == *"-w %{http_code}"* ]]; then echo -n "404"; exit 0; fi
      exit 0 ;;
    *"/api/v1/apps/judge/chat"*)
      printf '{"detail":"broken"}\\n500'
      exit 0 ;;
  esac
done
echo -n "200"
exit 0
""",
        encoding="utf-8",
    )
    fake_curl.chmod(0o755)
    import os
    env = {
        **os.environ,
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "DEPLOY_SSH_HOST": "local",
        "DEPLOY_SMOKE_AUTH_TOKEN": "test-token",
        "DEPLOY_SMOKE_CHAT_RETRY_DELAY": "0",
    }
    res = subprocess.run(
        ["bash", str(script_path()), "smoke"],
        capture_output=True,
        text=True,
        env=env,
        timeout=10,
    )
    assert res.returncode != 0
    assert "chat probe /api/v1/apps/judge/chat" in (res.stdout + res.stderr)


@pytest.mark.parametrize("code,body", [("429", '{"detail":"rate limited"}')])
def test_smoke_warns_without_rollback_on_slow_free_llm(tmp_path: Path, code: str, body: str) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(parents=True)
    fake_curl = bin_dir / "curl"
    fake_curl.write_text(
        f"""#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    *"https://ghazihoushmand.ir/health"*)
      if [[ "$*" == *"-w %{{http_code}}"* ]]; then echo -n "200"; exit 0; fi
      echo '{{"status":"ONLINE","loaded_routers":[]}}'
      exit 0 ;;
    *"https://ghazihoushmand.ir/admin"*|*"https://roxira.ir/admin"*|*"https://roxira.net/admin"*)
      if [[ "$*" == *"-w %{{http_code}}"* ]]; then echo -n "404"; exit 0; fi
      exit 0 ;;
    *"/api/v1/apps/judge/chat"*)
      printf '%s\\n%s' '{body}' '{code}'
      exit 0 ;;
  esac
done
echo -n "200"
exit 0
""",
        encoding="utf-8",
    )
    fake_curl.chmod(0o755)
    import os
    env = {
        **os.environ,
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "DEPLOY_SSH_HOST": "local",
        "DEPLOY_SMOKE_AUTH_TOKEN": "test-token",
        "DEPLOY_SMOKE_CHAT_RETRY_DELAY": "0",
    }
    res = subprocess.run(
        ["bash", str(script_path()), "smoke"],
        capture_output=True,
        text=True,
        env=env,
        timeout=10,
    )
    combined = res.stdout + res.stderr
    assert res.returncode == 0, combined
    assert "smoke WARN" in combined
    assert "no rollback" in combined


def test_smoke_fails_when_chat_service_unreachable_000(tmp_path: Path) -> None:
    """curl code 000 (service unreachable) is a failed probe after the retries, so deploy rolls back."""
    code, body = "000", ""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(parents=True)
    fake_curl = bin_dir / "curl"
    fake_curl.write_text(
        f"""#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    *"https://ghazihoushmand.ir/health"*)
      if [[ "$*" == *"-w %{{http_code}}"* ]]; then echo -n "200"; exit 0; fi
      echo '{{"status":"ONLINE","loaded_routers":[]}}'
      exit 0 ;;
    *"https://ghazihoushmand.ir/admin"*|*"https://roxira.ir/admin"*|*"https://roxira.net/admin"*)
      if [[ "$*" == *"-w %{{http_code}}"* ]]; then echo -n "404"; exit 0; fi
      exit 0 ;;
    *"/api/v1/apps/judge/chat"*)
      printf '%s\\n%s' '{body}' '{code}'
      exit 0 ;;
  esac
done
echo -n "200"
exit 0
""",
        encoding="utf-8",
    )
    fake_curl.chmod(0o755)
    import os
    env = {
        **os.environ,
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "DEPLOY_SSH_HOST": "local",
        "DEPLOY_SMOKE_AUTH_TOKEN": "test-token",
        "DEPLOY_SMOKE_CHAT_RETRIES": "3",
        "DEPLOY_SMOKE_CHAT_RETRY_DELAY": "0",
    }
    res = subprocess.run(
        ["bash", str(script_path()), "smoke"],
        capture_output=True,
        text=True,
        env=env,
        timeout=10,
    )
    combined = res.stdout + res.stderr
    assert res.returncode != 0, combined
    assert "smoke FAIL" in combined
    assert "code=000" in combined
    assert "unreachable" in combined
    assert "smoke WARN" not in combined


def _git(cwd: Path, *args: str) -> str:
    import os
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@example.invalid",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@example.invalid",
    }
    out = subprocess.run(
        ["git", *args], cwd=cwd, capture_output=True, text=True, check=True, env=env
    )
    return out.stdout.strip()


def _setup_deploy_sandbox(tmp_path: Path, files: dict[str, str], docker_script: str) -> dict:
    import os
    origin = tmp_path / "origin.git"
    server = tmp_path / "server"
    operator = tmp_path / "operator"
    state_dir = tmp_path / "state"
    bin_dir = tmp_path / "bin"
    state_dir.mkdir()
    bin_dir.mkdir()

    subprocess.run(["git", "init", "-q", "-b", "main", "--bare", str(origin)], check=True)
    subprocess.run(["git", "init", "-q", "-b", "main", str(operator)], check=True)
    _git(operator, "remote", "add", "origin", str(origin))
    (operator / ".gitignore").write_text(".env\n", encoding="utf-8")
    (operator / "Dockerfile.prod").write_text("FROM python:3.13-slim\n", encoding="utf-8")
    (operator / "docker-compose.prod.yml").write_text("services: {}\n", encoding="utf-8")
    (operator / ".env.example").write_text("JWT_SECRET=\n", encoding="utf-8")
    _git(operator, "add", "-A")
    _git(operator, "commit", "-q", "-m", "base")
    _git(operator, "push", "-q", "origin", "main")

    subprocess.run(["git", "clone", "-q", "-b", "main", str(origin), str(server)], check=True)
    (server / ".env").write_text(
        "GOOGLE_CLIENT_ID=a\nGOOGLE_CLIENT_SECRET=b\nADMIN_HEALTH_KEY=c\nJWT_SECRET=d\nKAVENEGAR_API_KEY=e\n",
        encoding="utf-8",
    )

    for rel, content in files.items():
        p = operator / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
    _git(operator, "add", "-A")
    _git(operator, "commit", "-q", "-m", "change")
    _git(operator, "push", "-q", "origin", "main")
    target_sha = _git(operator, "rev-parse", "HEAD")

    _write_healthy_fake_curl(bin_dir)
    docker_log = tmp_path / "docker.log"
    docker_log.write_text("", encoding="utf-8")
    fake_docker = bin_dir / "docker"
    fake_docker.write_text(docker_script, encoding="utf-8")
    fake_docker.chmod(0o755)

    env = {
        **os.environ,
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "DEPLOY_SSH_HOST": "local",
        "DEPLOY_REMOTE_DIR": str(server),
        "DEPLOY_STATE_DIR": str(state_dir),
        "DEPLOY_SETTLE_SECONDS": "0",
        "DEPLOY_EVAL_GATE": "0",
        "DEPLOY_SMOKE_SKIP_AUTH": "1",
        "FAKE_DOCKER_LOG": str(docker_log),
    }
    return {
        "operator": operator,
        "server": server,
        "state_dir": state_dir,
        "docker_log": docker_log,
        "target_sha": target_sha,
        "target_short": target_sha[:8],
        "env": env,
    }


def test_plan_and_dry_run_show_ghcr_pull_and_fallback(tmp_path: Path) -> None:
    docker_script = """#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "manifest" ] && [ "$2" = "inspect" ]; then
  case "$3" in
    *"roxira-app:"*) exit 0 ;;
    *) exit 1 ;;
  esac
fi
exit 0
"""
    sb = _setup_deploy_sandbox(
        tmp_path,
        {
            "Dockerfile.prod": "FROM python:3.13-slim\n# edit\n",
            "output_apps/enterprise_hub/src/app.ts": "// edit\n",
        },
        docker_script,
    )
    res_plan = subprocess.run(
        ["bash", str(script_path()), "plan"],
        cwd=sb["operator"],
        env=sb["env"],
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert res_plan.returncode == 0, res_plan.stderr
    assert "5a. GHCR pull + retag (:prev, :latest) for: enterprise_app" in res_plan.stdout
    assert "5b. local build (GHCR fallback) for: roxira_enterprise_backend" in res_plan.stdout

    res_dry = subprocess.run(
        ["bash", str(script_path()), "deploy"],
        cwd=sb["operator"],
        env=sb["env"],
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert res_dry.returncode == 0, res_dry.stderr
    assert "5a. GHCR pull + retag (:prev, :latest) for: enterprise_app" in res_dry.stdout
    assert "dry-run only" in res_dry.stdout
    log_text = sb["docker_log"].read_text(encoding="utf-8")
    assert "pull " not in log_text
    assert "compose" not in log_text

    res_off = subprocess.run(
        ["bash", str(script_path()), "plan"],
        cwd=sb["operator"],
        env={**sb["env"], "DEPLOY_GHCR_PULL": "0"},
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert res_off.returncode == 0, res_off.stderr
    assert "5a. GHCR pull" not in res_off.stdout
    assert (
        "5b. local build (GHCR fallback) for: enterprise_app roxira_enterprise_backend"
        in res_off.stdout
    )


def test_deploy_yes_pulls_retags_prev_latest_and_rollback_works(tmp_path: Path) -> None:
    docker_script = """#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "compose" ]; then
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      -f) shift 2 ;;
      config) echo "name: roxira_platform"; exit 0 ;;
      ps) echo "cid123"; exit 0 ;;
      *) exit 0 ;;
    esac
  done
fi
if [ "$1" = "inspect" ]; then
  echo "roxira_platform-enterprise_app:latest"
  exit 0
fi
if [ "$1" = "manifest" ] && [ "$2" = "inspect" ]; then
  exit 0
fi
exit 0
"""
    sb = _setup_deploy_sandbox(
        tmp_path,
        {"Dockerfile.prod": "FROM python:3.13-slim\n# edit\n"},
        docker_script,
    )
    res = subprocess.run(
        ["bash", str(script_path()), "deploy", "--yes"],
        cwd=sb["operator"],
        env=sb["env"],
        input=sb["target_short"] + "\n",
        capture_output=True,
        text=True,
        timeout=20,
        start_new_session=True,
    )
    assert res.returncode == 0, res.stdout + res.stderr
    assert "DEPLOY_MODES pulled=enterprise_app built=none" in res.stdout
    log_lines = sb["docker_log"].read_text(encoding="utf-8").splitlines()
    sha = sb["target_sha"]
    assert f"pull ghcr.io/mahan-film/roxira-app:{sha}" in log_lines
    assert (
        "tag roxira_platform-enterprise_app:latest roxira_platform-enterprise_app:prev"
        in log_lines
    )
    assert (
        f"tag ghcr.io/mahan-film/roxira-app:{sha} ghcr.io/mahan-film/roxira-app:latest"
        in log_lines
    )
    assert (
        f"tag ghcr.io/mahan-film/roxira-app:{sha} roxira_platform-enterprise_app:latest"
        in log_lines
    )
    assert (
        "compose -f docker-compose.prod.yml up -d --no-deps --no-build enterprise_app"
        in log_lines
    )
    assert not any("compose -f docker-compose.prod.yml build" in ln for ln in log_lines)

    res_rb = subprocess.run(
        ["bash", str(script_path()), "rollback", "--yes"],
        cwd=sb["operator"],
        env=sb["env"],
        capture_output=True,
        text=True,
        timeout=20,
        start_new_session=True,
    )
    assert res_rb.returncode == 0, res_rb.stdout + res_rb.stderr
    rb_lines = sb["docker_log"].read_text(encoding="utf-8").splitlines()
    assert (
        "tag roxira_platform-enterprise_app:prev roxira_platform-enterprise_app:latest"
        in rb_lines
    )
    assert "compose -f docker-compose.prod.yml up -d --no-deps enterprise_app" in rb_lines


def test_deploy_yes_falls_back_to_build_when_ghcr_pull_fails(tmp_path: Path) -> None:
    docker_script = """#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "compose" ]; then
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      -f) shift 2 ;;
      config) echo "name: roxira_platform"; exit 0 ;;
      ps) echo "cid123"; exit 0 ;;
      *) exit 0 ;;
    esac
  done
fi
if [ "$1" = "inspect" ]; then
  echo "roxira_platform-enterprise_app:latest"
  exit 0
fi
if [ "$1" = "pull" ]; then
  exit 1
fi
exit 0
"""
    sb = _setup_deploy_sandbox(
        tmp_path,
        {"Dockerfile.prod": "FROM python:3.13-slim\n# edit\n"},
        docker_script,
    )
    res = subprocess.run(
        ["bash", str(script_path()), "deploy", "--yes"],
        cwd=sb["operator"],
        env=sb["env"],
        input=sb["target_short"] + "\n",
        capture_output=True,
        text=True,
        timeout=20,
        start_new_session=True,
    )
    assert res.returncode == 0, res.stdout + res.stderr
    assert "DEPLOY_MODES pulled=none built=enterprise_app" in res.stdout
    log_lines = sb["docker_log"].read_text(encoding="utf-8").splitlines()
    assert "compose -f docker-compose.prod.yml build enterprise_app" in log_lines
    assert "compose -f docker-compose.prod.yml up -d --no-deps --no-build enterprise_app" in log_lines


def test_ghcr_prefix_rejects_shell_injection(tmp_path: Path) -> None:
    docker_script = "#!/usr/bin/env bash\nexit 0\n"
    sb = _setup_deploy_sandbox(
        tmp_path,
        {"Dockerfile.prod": "FROM python:3.13-slim\n# edit\n"},
        docker_script,
    )
    env = {**sb["env"], "DEPLOY_GHCR_PREFIX": "ghcr.io/evil; reboot; #"}
    res = subprocess.run(
        ["bash", str(script_path()), "plan"],
        cwd=sb["operator"],
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert res.returncode != 0
    assert "invalid DEPLOY_GHCR_PREFIX" in (res.stdout + res.stderr)


def test_validate_git_sha_rejects_shell_injection(tmp_path: Path) -> None:
    lines = script_path().read_text(encoding="utf-8").splitlines()
    cutoff = next(i for i, line in enumerate(lines) if line.startswith('[ "$#" -ge 1 ]'))
    funcs_file = tmp_path / "funcs.sh"
    funcs_file.write_text("\n".join(lines[:cutoff]) + "\n", encoding="utf-8")
    res = subprocess.run(
        ["bash", "-c", f"source '{funcs_file}'; ghcr_image_exists enterprise_app \"abc'def\""],
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert res.returncode != 0
    assert "invalid git SHA" in (res.stdout + res.stderr)
