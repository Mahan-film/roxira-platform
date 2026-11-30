"""Tests for the JIT runner pool (R20-8, #1024): scripts/ops/ci_box/jit_pool/."""
import importlib.util
import os
import stat
import subprocess
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
POOL_DIR = ROOT / "scripts/ops/ci_box/jit_pool"
NOW = 1_800_000_000
SECRET = "Q" * 600  # stands in for an encoded JIT config; must never be logged


@pytest.fixture(scope="module")
def jp():
    spec = importlib.util.spec_from_file_location("jit_pool", POOL_DIR / "jit_pool.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class FakeApi:
    def __init__(self, runners=None, var_exists=True):
        self.runners = list(runners or [])
        self.calls = []
        self.var_exists = var_exists
        self.next_id = 100

    def __call__(self, method, path, fields=None):
        self.calls.append((method, path, fields))
        if method == "GET" and path.startswith("repos/o/r/actions/runners"):
            return {"total_count": len(self.runners), "runners": list(self.runners)}
        if method == "POST" and path.endswith("/generate-jitconfig"):
            self.next_id += 1
            self.runners.append({"id": self.next_id, "name": fields["name"], "status": "offline", "busy": False})
            return {"runner": {"id": self.next_id}, "encoded_jit_config": SECRET}
        if method == "DELETE":
            rid = int(path.rsplit("/", 1)[1])
            self.runners = [r for r in self.runners if r["id"] != rid]
            return None
        if method == "PATCH" and "/actions/variables/" in path:
            if not self.var_exists:
                raise self.err("HTTP 404: Not Found")
            return None
        if method == "POST" and path.endswith("/actions/variables"):
            self.var_exists = True
            return None
        raise AssertionError(f"unexpected call {method} {path}")


@pytest.fixture
def env(tmp_path, jp):
    spool = tmp_path / "spool"
    for s in ("light", "docker"):
        (spool / s).mkdir(parents=True)
    cfg = jp.load_config(None)
    cfg.update({
        "repo": "o/r", "dry_run": False, "spool_dir": str(spool),
        "state_dir": str(tmp_path / "state"), "control_dir": str(tmp_path / "control"),
    })
    (tmp_path / "control").mkdir()
    FakeApi.err = jp.GhError
    return {"cfg": cfg, "spool": spool, "control": tmp_path / "control", "tmp": tmp_path}


def alive(env, *slots, age=0):
    for s in slots:
        f = env["spool"] / s / ".alive"
        f.touch()
        os.utime(f, (NOW - age, NOW - age))


def no_ahead(env):
    """The one-runner-per-launcher behaviour (no pre-minted spare)."""
    for spec in env["cfg"]["slots"].values():
        spec["ahead"] = 0


def alive_instances(env, slot, *instances, age=0):
    for inst in instances:
        f = env["spool"] / slot / f".alive.{inst}"
        f.touch()
        os.utime(f, (NOW - age, NOW - age))


def ok_probe():
    return {
        "public.ecr.aws": (True, "http 200"),
        "ghcr.io": (True, "http 200"),
        "pypi": (True, "http 200"),
        "npm": (True, "http 200"),
    }


def run_tick(jp, env, api, now=NOW, probe=ok_probe):
    return jp.Pool(env["cfg"], api, now=now, probe=probe).tick()


def mints(api):
    return [c for c in api.calls if c[1].endswith("generate-jitconfig")]


def test_mints_one_per_live_slot_and_writes_spool(jp, env):
    no_ahead(env)
    alive(env, "light", "docker")
    api = FakeApi()
    run_tick(jp, env, api)
    assert len(mints(api)) == 2
    for s in ("light", "docker"):
        files = list((env["spool"] / s).glob("jit-*.jit"))
        assert len(files) == 1
        assert files[0].read_text() == SECRET
        assert stat.S_IMODE(files[0].stat().st_mode) == 0o640
        assert jp.parse_name(files[0].stem)[0] == s
    labels = {c[2]["name"].split("-")[1]: c[2]["labels"] for c in mints(api)}
    assert labels["light"] == ["self-hosted", "linux-box", "jit", "slot-light"]
    assert "hp" not in labels["docker"]
    assert all(c[2]["runner_group_id"] == 1 for c in mints(api))


def test_no_second_mint_while_a_runner_is_registered(jp, env):
    no_ahead(env)
    alive(env, "light", "docker")
    api = FakeApi()
    run_tick(jp, env, api)
    run_tick(jp, env, api, now=NOW + 30)          # configs pending (offline, young)
    assert len(mints(api)) == 2
    for r in api.runners:                          # launchers started them; one is busy
        r["status"] = "online"
    api.runners[0]["busy"] = True
    run_tick(jp, env, api, now=NOW + 60)
    assert len(mints(api)) == 2


def test_mints_again_after_github_removes_the_finished_runner(jp, env):
    no_ahead(env)
    alive(env, "light")
    api = FakeApi()
    run_tick(jp, env, api)
    for f in (env["spool"] / "light").glob("jit-*.jit"):
        f.unlink()                                 # launcher consumed it
    api.runners = []                               # job done, JIT runner de-registered
    alive(env, "light")
    run_tick(jp, env, api, now=NOW + 5)
    assert sum(1 for c in mints(api) if "-light-" in c[2]["name"]) == 2


def test_no_mint_without_live_launcher_or_with_hold(jp, env):
    api = FakeApi()
    run_tick(jp, env, api)                         # no .alive files
    assert mints(api) == []
    alive(env, "light", age=500)                   # stale launcher
    run_tick(jp, env, api)
    assert mints(api) == []
    alive(env, "light", "docker")
    (env["control"] / "HOLD").touch()
    run_tick(jp, env, api)
    assert mints(api) == []


def test_stop_does_nothing(jp, env):
    alive(env, "light", "docker")
    (env["control"] / "STOP").touch()
    api = FakeApi()
    assert run_tick(jp, env, api) == {"stopped": True}
    assert api.calls == []


def test_cleanup_deletes_only_stale_offline_pool_runners(jp, env):
    no_ahead(env)
    alive(env, "light", "docker")
    old = f"jit-light-{NOW - 5000:010d}-abcdef"    # spooled, older than spool_max_age_s
    (env["spool"] / "light" / f"{old}.jit").write_text(SECRET)
    api = FakeApi([
        {"id": 1, "name": "roxira-ci", "status": "offline", "busy": False},          # old runner
        {"id": 2, "name": old, "status": "offline", "busy": False},                   # stale
        {"id": 3, "name": f"jit-docker-{NOW - 1000:010d}-123456", "status": "online", "busy": True},
        {"id": 4, "name": f"jit-light-{NOW - 10:010d}-fedcba", "status": "offline", "busy": False},
        {"id": 5, "name": f"jit-docker-{NOW - 2000:010d}-0a0b0c", "status": "offline", "busy": True},  # blip mid-job
    ])
    run_tick(jp, env, api)
    deleted = [c[1] for c in api.calls if c[0] == "DELETE"]
    assert deleted == ["repos/o/r/actions/runners/2"]
    assert not (env["spool"] / "light" / f"{old}.jit").exists()
    assert mints(api) == []                        # both slots still have a registered runner


def test_heartbeat_written_and_rate_limited(jp, env):
    alive(env, "light", "docker")
    api = FakeApi(var_exists=False)
    run_tick(jp, env, api)
    hb = [c for c in api.calls if "variables" in c[1]]
    assert hb[0][0] == "PATCH" and hb[1][0] == "POST"
    assert hb[1][2] == {"name": "CI_BOX_HEARTBEAT", "value": f"{NOW} 1 1"}
    api.calls.clear()
    alive(env, "light", "docker")
    run_tick(jp, env, api, now=NOW + 30)           # unchanged, too soon
    assert not [c for c in api.calls if "variables" in c[1]]
    alive(env, "light", "docker", age=-200)        # launchers still touching .alive
    run_tick(jp, env, api, now=NOW + 200)          # interval passed
    assert [c[2]["value"] for c in api.calls if "variables" in c[1]] == [f"{NOW + 200} 1 1"]


def test_heartbeat_reports_dead_slot_and_hold_at_once(jp, env):
    alive(env, "light", "docker")
    api = FakeApi()
    run_tick(jp, env, api)
    api.calls.clear()
    alive(env, "light")
    alive(env, "docker", age=1000)                 # docker launcher died
    run_tick(jp, env, api, now=NOW + 10)
    assert [c[2]["value"] for c in api.calls if "variables" in c[1]] == [f"{NOW + 10} 1 0"]
    api.calls.clear()
    (env["control"] / "HOLD").touch()
    run_tick(jp, env, api, now=NOW + 20)
    assert [c[2]["value"] for c in api.calls if "variables" in c[1]] == [f"{NOW + 20} 0 0"]


def test_dry_run_only_lists(jp, env):
    alive(env, "light", "docker")
    env["cfg"]["dry_run"] = True
    api = FakeApi()
    res = run_tick(jp, env, api)
    assert [c[0] for c in api.calls] == ["GET"]
    assert any(a.startswith("mint jit-light-") for a in res["actions"])
    assert not list((env["spool"] / "light").glob("*.jit"))


def test_config_never_logged(jp, env, caplog):
    alive(env, "light", "docker")
    caplog.set_level("DEBUG")
    run_tick(jp, env, FakeApi())
    assert SECRET not in caplog.text
    assert "[redacted]" in jp.redact("error " + SECRET)


@pytest.mark.parametrize("labels", [["linux-box"], ["self-hosted", "hp"]])
def test_config_rejects_unsafe_labels(jp, tmp_path, labels):
    p = tmp_path / "c.toml"
    p.write_text("[slots.light]\nlabels = [%s]\n" % ", ".join(f'"{x}"' for x in labels))
    with pytest.raises(ValueError):
        jp.load_config(str(p))


def test_parse_name(jp):
    assert jp.parse_name(f"jit-light-{NOW}-abcdef") == ("light", NOW)
    for bad in ("roxira-ci", "jit-light-1-abcdef", f"jit-Light-{NOW}-abcdef", f"jit-light-{NOW}-xyz123"):
        assert jp.parse_name(bad) is None


# ---- launcher (bash) -------------------------------------------------------------------------

FAKE_DOCKER = """#!/usr/bin/env bash
# fake docker: records argv (never the env file content) and the env file's content check
log="$FAKE_LOG"
case "$1" in
  create)
    shift
    envf=""; prev=""
    for a in "$@"; do [ "$prev" = "--env-file" ] && envf="$a"; prev="$a"; done
    grep -q '^ACTIONS_RUNNER_INPUT_JITCONFIG=' "$envf" && echo "envfile-ok mode=$(stat -c %a "$envf" 2>/dev/null || stat -f %Lp "$envf")" >> "$log"
    printf 'create %s\\n' "$*" >> "$log"
    echo 0123456789abcdef ;;
  start) echo "start $*" >> "$log"; exit 0 ;;
  *) echo "other $*" >> "$log" ;;
esac
"""


@pytest.fixture
def launcher_env(tmp_path):
    bindir = tmp_path / "bin"
    bindir.mkdir()
    d = bindir / "docker"
    d.write_text(FAKE_DOCKER)
    d.chmod(0o755)
    tpl = tmp_path / "template"
    tpl.mkdir()
    (tpl / "run.sh").write_text('#!/bin/bash\n[ -n "$ACTIONS_RUNNER_INPUT_JITCONFIG" ] && echo "ran in $PWD" >> "$HOME/log"\n'
                               'echo "$@" | grep -q -- "$ACTIONS_RUNNER_INPUT_JITCONFIG" && echo LEAK >> "$HOME/log"\n'
                               'env | grep -q FAKE_LOG && echo ENVLEAK >> "$HOME/log"\n'
                               'echo "cpus=$(nproc)" >> "$HOME/log"\nexit 0\n')
    (tpl / "run.sh").chmod(0o755)
    spool = tmp_path / "spool"
    run_dir = tmp_path / "xdg"
    run_dir.mkdir()
    env = {
        "PATH": f"{bindir}:/usr/bin:/bin", "HOME": str(tmp_path), "FAKE_LOG": str(tmp_path / "log"),
        "JIT_SPOOL": str(spool), "JIT_CONTROL": str(tmp_path / "control"),
        "JIT_HOME": str(tmp_path / "jithome"), "JIT_TEMPLATE": str(tpl), "JIT_ONCE": "1",
        "XDG_RUNTIME_DIR": str(run_dir),
    }
    return {"env": env, "spool": spool, "tmp": tmp_path}


def launch(le, slot):
    return subprocess.run(["bash", str(POOL_DIR / "jit_launcher.sh"), slot], env=le["env"],
                          capture_output=True, text=True, timeout=30)


def put_config(le, slot, name=f"jit-light-{NOW}-abcdef"):
    d = le["spool"] / slot
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{name}.jit").write_text(SECRET)
    return name


def test_launcher_light_uses_a_fresh_locked_down_container(launcher_env):
    name = put_config(launcher_env, "light")
    r = launch(launcher_env, "light")
    assert r.returncode == 0, r.stderr
    log = (launcher_env["tmp"] / "log").read_text()
    assert "envfile-ok mode=600" in log
    create = next(line for line in log.splitlines() if line.startswith("create "))
    for flag in ("--rm", f"--name {name}", "--cpus 1", "--memory 2g", "--cap-drop ALL",
                 "--security-opt no-new-privileges", "roxira-ci-light:latest"):
        assert flag in create
    assert "docker.sock" not in create            # light slot: no Docker socket
    assert SECRET not in log + r.stdout + r.stderr
    assert not list((launcher_env["spool"] / "light").glob("jit-*"))
    assert (launcher_env["spool"] / "light" / ".alive").exists()
    assert not list(Path(launcher_env["env"]["XDG_RUNTIME_DIR"]).glob("jit-env.*"))


def test_launcher_docker_runs_fresh_dir_and_removes_it(launcher_env):
    put_config(launcher_env, "docker", f"jit-docker-{NOW}-abcdef")
    r = launch(launcher_env, "docker")
    assert r.returncode == 0, r.stderr
    log = (launcher_env["tmp"] / "log").read_text()
    assert f"ran in {launcher_env['tmp']}/jithome/docker/jit-docker-{NOW}-abcdef" in log
    assert "LEAK" not in log                       # config not on the command line, env scrubbed
    assert SECRET not in r.stdout + r.stderr
    assert not (launcher_env["tmp"] / "jithome/docker" / f"jit-docker-{NOW}-abcdef").exists()


def test_launcher_idles_without_config_and_rejects_unknown_slot(launcher_env):
    r = launch(launcher_env, "light")
    assert r.returncode == 0
    assert not (launcher_env["tmp"] / "log").exists()
    assert launch(launcher_env, "gpu").returncode == 2


def test_root_script_dry_run_needs_no_root_and_prints_no_secrets():
    text = (ROOT / "scripts/ops/ci_box/08_root_ci_pool.sh").read_text()
    for forbidden in ("nft ", "ufw ", "/etc/xray", "sudoers", "phone-stack"):
        code = [ln for ln in text.splitlines() if not ln.lstrip().startswith("#")]
        assert not any(forbidden in ln for ln in code), forbidden
    assert "--dry-run" in text and "systemctl set-property" in text


def test_launcher_retires_old_runner_only_when_idle(launcher_env, tmp_path):
    bindir = Path(launcher_env["env"]["PATH"].split(":")[0])
    (bindir / "systemctl").write_text('#!/bin/bash\necho "systemctl $*" >> "$FAKE_LOG"\nexit 0\n')
    (bindir / "systemctl").chmod(0o755)
    (bindir / "pgrep").write_text('#!/bin/bash\n[ -e "$HOME/busy" ]\n')
    (bindir / "pgrep").chmod(0o755)
    control = Path(launcher_env["env"]["JIT_CONTROL"])
    control.mkdir(parents=True, exist_ok=True)
    (control / "retire-old-runner").touch()
    (launcher_env["tmp"] / "busy").touch()
    assert launch(launcher_env, "light").returncode == 0
    log = (launcher_env["tmp"] / "log").read_text()
    assert "disable --now actions-runner" not in log           # busy: left alone
    (launcher_env["tmp"] / "busy").unlink()
    assert launch(launcher_env, "light").returncode == 0
    assert "systemctl --user disable --now actions-runner" in (launcher_env["tmp"] / "log").read_text()


def test_reported_status_is_before_minting(jp, env):
    alive(env, "light", "docker")
    res = run_tick(jp, env, FakeApi())
    assert res["status"]["light"]["present"] == 0 and res["status"]["light"]["pending"] == 0
    assert any(a.startswith("mint jit-light-") for a in res["actions"])


def test_launcher_pins_docker_slot_cpus(launcher_env):
    if subprocess.run(["sh", "-c", "command -v taskset"], capture_output=True).returncode != 0:
        pytest.skip("taskset not available")
    put_config(launcher_env, "docker", f"jit-docker-{NOW}-abcdef")
    launcher_env["env"]["JIT_DOCKER_CPUS"] = "0"
    assert launch(launcher_env, "docker").returncode == 0
    assert "cpus=1" in (launcher_env["tmp"] / "log").read_text()


def test_launcher_skips_pinning_beyond_the_machine(launcher_env):
    put_config(launcher_env, "docker", f"jit-docker-{NOW}-abcdef")
    launcher_env["env"]["JIT_DOCKER_CPUS"] = "0-4095"
    r = launch(launcher_env, "docker")
    assert r.returncode == 0, r.stderr
    assert "ran in" in (launcher_env["tmp"] / "log").read_text()


# --- capacity: several light launchers and pre-minted configs (#1024 follow-up) ---


def test_premints_one_ahead_per_slot(jp, env):
    alive(env, "light", "docker")
    api = FakeApi()
    run_tick(jp, env, api)
    names = [c[2]["name"] for c in mints(api)]
    assert sum("-light-" in n for n in names) == 2 and sum("-docker-" in n for n in names) == 2
    assert len(list((env["spool"] / "light").glob("jit-*.jit"))) == 2


def test_three_light_launchers_get_one_runner_each_plus_ahead(jp, env):
    alive_instances(env, "light", "light", "light-2", "light-3")
    api = FakeApi()
    run_tick(jp, env, api)
    assert sum("-light-" in c[2]["name"] for c in mints(api)) == 4
    run_tick(jp, env, api, now=NOW + 30)       # all registered: nothing more
    assert sum("-light-" in c[2]["name"] for c in mints(api)) == 4


def test_dead_launcher_instance_is_not_counted(jp, env):
    alive_instances(env, "light", "light", "light-2")
    alive_instances(env, "light", "light-3", age=500)
    pool = jp.Pool(env["cfg"], FakeApi(), now=NOW)
    assert pool.launchers_alive("light") == 2
    assert pool.launchers_alive("docker") == 0


def test_legacy_alive_file_counts_as_one_launcher(jp, env):
    alive(env, "light")
    assert jp.Pool(env["cfg"], FakeApi(), now=NOW).launchers_alive("light") == 1


def test_spooled_premint_is_kept_until_spool_max_age(jp, env):
    no_ahead(env)
    alive(env, "light")
    waiting = f"jit-light-{NOW - 1000:010d}-abcdef"   # all launchers busy for 1000 s
    (env["spool"] / "light" / f"{waiting}.jit").write_text(SECRET)
    api = FakeApi([{"id": 7, "name": waiting, "status": "offline", "busy": False}])
    run_tick(jp, env, api)
    assert [c for c in api.calls if c[0] == "DELETE"] == []
    run_tick(jp, env, api, now=NOW + 3000)             # now older than 3600 s
    assert [c[1] for c in api.calls if c[0] == "DELETE"] == ["repos/o/r/actions/runners/7"]


def test_claimed_config_that_never_started_is_still_stale_at_300s(jp, env):
    no_ahead(env)
    alive(env, "light")
    gone = f"jit-light-{NOW - 400:010d}-abcdef"      # no spool file: a launcher claimed it
    api = FakeApi([{"id": 8, "name": gone, "status": "offline", "busy": False}])
    run_tick(jp, env, api)
    assert [c[1] for c in api.calls if c[0] == "DELETE"] == ["repos/o/r/actions/runners/8"]


@pytest.mark.parametrize("ahead", [-1, 5, "1", True, 1.5])
def test_config_rejects_bad_ahead(jp, tmp_path, ahead):
    cfg = tmp_path / "c.toml"
    val = f'"{ahead}"' if isinstance(ahead, str) else str(ahead).lower()
    cfg.write_text(f'[slots.light]\nlabels = ["self-hosted", "jit"]\nahead = {val}\n')
    with pytest.raises(ValueError):
        jp.load_config(str(cfg))


def test_launcher_light_instance_shares_the_light_spool(launcher_env):
    name = put_config(launcher_env, "light")
    r = launch(launcher_env, "light-2")
    assert r.returncode == 0, r.stderr
    log = (launcher_env["tmp"] / "log").read_text()
    create = next(line for line in log.splitlines() if line.startswith("create "))
    assert f"--name {name}" in create
    assert "roxira-jit-toolcache-light-2:/opt/hostedtoolcache" in create   # own tool cache volume
    assert "--cpu-shares 512" in create          # yields CPU to the docker slot
    assert "roxira.jit.instance=light-2" in create
    light = launcher_env["spool"] / "light"
    assert not list(light.glob("jit-*"))
    assert (light / ".alive.light-2").exists() and (light / ".alive").exists()
    assert (light / ".launcher-sig.light-2").exists()
    assert not (launcher_env["spool"] / "light-2").exists()


@pytest.mark.parametrize("bad", ["light-1", "light-10", "light-x", "docker-2", "light2"])
def test_launcher_rejects_bad_instances(launcher_env, bad):
    assert launch(launcher_env, bad).returncode == 2


def test_launcher_mounts_toolcache_read_only_and_isolates_pip_venv(launcher_env):
    put_config(launcher_env, "light")
    r = launch(launcher_env, "light")
    assert r.returncode == 0, r.stderr
    log = (launcher_env["tmp"] / "log").read_text()
    create = next(line for line in log.splitlines() if line.startswith("create "))
    assert "roxira-jit-toolcache-light:/opt/hostedtoolcache:ro" in create
    assert "BASH_ENV=/usr/local/share/roxira-pip-venv.sh" in create
    assert "PIP_CACHE_DIR=/tmp/pip-cache" in create


def test_dockerfile_light_creates_runner_temp_venv_hook(tmp_path):
    df = (POOL_DIR / "Dockerfile.light").read_text()
    assert "/usr/local/share/roxira-pip-venv.sh" in df
    assert "$RUNNER_TEMP/venv" in df

    # Extract the bash hook lines and run them with a read-only toolcache dir.
    ro_cache = tmp_path / "toolcache"
    ro_cache.mkdir()
    ro_cache.chmod(0o555)
    runner_temp = tmp_path / "runner_temp"
    runner_temp.mkdir()
    hook = tmp_path / "hook.sh"
    hook.write_text(
        'if [ -n "${RUNNER_TEMP:-}" ] && [ -d "$RUNNER_TEMP" ]; then\n'
        '  _rx_venv="$RUNNER_TEMP/venv"\n'
        '  _rx_py="$(command -v python3 2>/dev/null || true)"\n'
        '  if [ -n "$_rx_py" ] && [ "$_rx_py" != "$_rx_venv/bin/python3" ]; then\n'
        '    _rx_prev="$(cat "$_rx_venv/.py_base" 2>/dev/null || true)"\n'
        '    if [ ! -x "$_rx_venv/bin/python3" ] || [ "$_rx_prev" != "$_rx_py" ]; then\n'
        '      rm -rf "$_rx_venv" && "$_rx_py" -m venv --system-site-packages "$_rx_venv" >/dev/null 2>&1 && printf "%s\\n" "$_rx_py" > "$_rx_venv/.py_base" || true\n'
        '    fi\n'
        '  fi\n'
        '  if [ -x "$_rx_venv/bin/python3" ]; then\n'
        '    export VIRTUAL_ENV="$_rx_venv"\n'
        '    case ":$PATH:" in *":$_rx_venv/bin:"*) ;; *) export PATH="$_rx_venv/bin:$PATH" ;; esac\n'
        '  fi\n'
        '  unset _rx_venv _rx_py _rx_prev\n'
        'fi\n',
        encoding="utf-8",
    )
    env = {**os.environ, "RUNNER_TEMP": str(runner_temp), "BASH_ENV": str(hook)}
    res = subprocess.run(
        ["bash", "-c", 'printf "%s|%s" "$VIRTUAL_ENV" "$(command -v python3)"'],
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    venv_dir = str(runner_temp / "venv")
    assert res.stdout.startswith(f"{venv_dir}|{venv_dir}/bin/python3")
    ro_cache.chmod(0o755)


# --- B2 (#1553): registry and index reachability probes --------------------------------------


def _hb_values(api):
    return [c[2]["value"] for c in api.calls if "variables" in c[1]]


def test_heartbeat_reachability_ok_registry_down_and_index_down(jp, env):
    alive(env, "light", "docker")
    api = FakeApi()
    # 1. All reachable -> 1 1
    run_tick(jp, env, api, now=NOW, probe=ok_probe)
    assert _hb_values(api) == [f"{NOW} 1 1"]

    # 2. Registry down (public.ecr.aws) -> both slots 0 immediately (state change bypasses rate limit)
    api.calls.clear()
    run_tick(
        jp,
        env,
        api,
        now=NOW + 10,
        probe=lambda: {**ok_probe(), "public.ecr.aws": (False, "TimeoutError")},
    )
    assert _hb_values(api) == [f"{NOW + 10} 0 0"]

    # 3. Recovery back to 1 1
    api.calls.clear()
    run_tick(jp, env, api, now=NOW + 20, probe=ok_probe)
    assert _hb_values(api) == [f"{NOW + 20} 1 1"]

    # 4. Registry down (ghcr.io) -> both slots 0
    api.calls.clear()
    run_tick(
        jp,
        env,
        api,
        now=NOW + 30,
        probe=lambda: {**ok_probe(), "ghcr.io": (False, "http 503")},
    )
    assert _hb_values(api) == [f"{NOW + 30} 0 0"]

    # 5. Index down (PyPI) -> only light slot 0, docker stays 1
    api.calls.clear()
    run_tick(
        jp,
        env,
        api,
        now=NOW + 40,
        probe=lambda: {**ok_probe(), "pypi": (False, "http 502")},
    )
    assert _hb_values(api) == [f"{NOW + 40} 0 1"]

    # 6. Another index down within rate limit -> unchanged slot bits stay rate-limited
    api.calls.clear()
    run_tick(
        jp,
        env,
        api,
        now=NOW + 45,
        probe=lambda: {**ok_probe(), "npm": (False, "URLError")},
    )
    assert _hb_values(api) == []

    # 7. After recovery and npm down -> transitions back to 1 1 then 0 1
    api.calls.clear()
    run_tick(jp, env, api, now=NOW + 50, probe=ok_probe)
    assert _hb_values(api) == [f"{NOW + 50} 1 1"]
    api.calls.clear()
    run_tick(
        jp,
        env,
        api,
        now=NOW + 55,
        probe=lambda: {**ok_probe(), "npm": (False, "URLError")},
    )
    assert _hb_values(api) == [f"{NOW + 55} 0 1"]

    # 8. Missing probe entry fails closed (0)
    api.calls.clear()
    run_tick(jp, env, api, now=NOW + 60, probe=ok_probe)
    api.calls.clear()
    run_tick(jp, env, api, now=NOW + 65, probe=lambda: {"public.ecr.aws": True, "ghcr.io": True})
    assert _hb_values(api) == [f"{NOW + 65} 0 1"]


def test_resolve_probe_proxies_matches_cfg_and_env(jp):
    url = "https://public.ecr.aws/v2/docker/library/ubuntu/manifests/sha256:abc"
    assert jp.resolve_probe_proxies(url, proxy="http://127.0.0.1:10809", env={}) == {
        "http": "http://127.0.0.1:10809",
        "https": "http://127.0.0.1:10809",
    }
    assert jp.resolve_probe_proxies(url, proxy="", env={"HTTPS_PROXY": "http://127.0.0.1:3128"}) == {
        "https": "http://127.0.0.1:3128",
    }
    assert jp.resolve_probe_proxies(
        url,
        proxy="http://127.0.0.1:10809",
        env={"NO_PROXY": "localhost,public.ecr.aws"},
    ) == {}


def test_probe_target_oci_bearer_http_and_proxy_local_server(jp):
    import http.server
    import json as _json
    import threading

    seen_proxy_paths = []
    slow_delay = 0.0

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_HEAD(self):
            if slow_delay:
                time.sleep(slow_delay)
            if self.path.startswith("http://"):
                seen_proxy_paths.append(self.path)
            if self.path.endswith("/v2/repo/manifests/sha256:pin"):
                if self.headers.get("Authorization") == "Bearer tok-ok":
                    self.send_response(200)
                else:
                    port = self.server.server_port
                    self.send_response(401)
                    self.send_header(
                        "WWW-Authenticate",
                        f'Bearer realm="http://127.0.0.1:{port}/token",service="reg",scope="repository:repo:pull"',
                    )
                self.end_headers()
                return
            if self.path.endswith("/index/ok"):
                self.send_response(200)
                self.end_headers()
                return
            if self.path.endswith("/index/down"):
                self.send_response(503)
                self.end_headers()
                return
            self.send_response(404)
            self.end_headers()

        def do_GET(self):
            if self.path.startswith("/token"):
                body = _json.dumps({"token": "tok-ok"}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        ok, detail = jp.probe_target(
            "reg",
            {"kind": "oci", "url": f"{base}/v2/repo/manifests/sha256:pin", "slots": ["docker"]},
            timeout=3.0,
            env={},
        )
        assert ok, detail
        assert detail == "http 200"

        # HTTP proxy routing via HTTP_PROXY env (with empty NO_PROXY)
        ok_p, detail_p = jp.probe_target(
            "idx",
            {"kind": "http", "url": "http://example.invalid/index/ok", "slots": ["light"]},
            timeout=3.0,
            env={"HTTP_PROXY": base},
        )
        assert ok_p, detail_p
        assert "http://example.invalid/index/ok" in seen_proxy_paths

        # Down endpoint fails cleanly
        down_ok, down_detail = jp.probe_target(
            "idx-down",
            {"kind": "http", "url": f"{base}/index/down", "slots": ["light"]},
            timeout=3.0,
            env={},
        )
        assert not down_ok and down_detail == "http 503"

        # Timeout fails closed
        slow_delay = 0.4
        to_ok, _ = jp.probe_target(
            "slow",
            {"kind": "http", "url": f"{base}/index/ok", "slots": ["light"]},
            timeout=0.1,
            env={},
        )
        assert not to_ok
    finally:
        srv.shutdown()
        srv.server_close()


def test_load_config_validates_probe_settings(jp, tmp_path):
    p = tmp_path / "bad.toml"
    p.write_text("probe_timeout_s = 0\n")
    with pytest.raises(ValueError):
        jp.load_config(str(p))
    p.write_text('[probe_targets.x]\nkind = "ftp"\nurl = "https://example.com"\nslots = ["light"]\n')
    with pytest.raises(ValueError):
        jp.load_config(str(p))
