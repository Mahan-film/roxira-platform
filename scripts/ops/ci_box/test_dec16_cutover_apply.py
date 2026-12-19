"""Offline unit tests for scripts/ops/ci_box/dec16_cutover_apply.py."""
from __future__ import annotations

import json
import os
import pathlib
import stat
import sys
import time
from datetime import datetime, timezone

import pytest

HERE = pathlib.Path(__file__).resolve()
CI_BOX_DIR = HERE.parent
PROXY_DIR = CI_BOX_DIR / "proxy"
for p in (str(CI_BOX_DIR), str(PROXY_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

import dec16_cutover_apply as apply_mod


def _write_sources(tmp_path: pathlib.Path) -> tuple[pathlib.Path, pathlib.Path, pathlib.Path]:
    xray = {
        "outbounds": [
            {
                "protocol": "vless",
                "tag": "proxy",
                "settings": {
                    "vnext": [
                        {
                            "address": "example.net",
                            "port": 443,
                            "users": [{"id": "00000000-0000-0000-0000-000000000000", "encryption": "none"}],
                        }
                    ]
                },
                "streamSettings": {
                    "network": "tcp",
                    "security": "tls",
                    "tlsSettings": {"serverName": "example.net"},
                },
            }
        ]
    }
    hy2 = {
        "server": "hy2.example.net",
        "server_port": 443,
        "server_ports": ["20000:50000"],
        "hop_interval": "30s",
        "password": "aaaa1111",
        "obfs": {"type": "salamander", "password": "bbbb2222"},
        "tls": {"enabled": True, "server_name": "hy2.example.net"},
    }
    xray_p = tmp_path / "xray.json"
    hy2_p = tmp_path / "hy2.json"
    suf_p = tmp_path / "direct-suffixes.txt"
    xray_p.write_text(json.dumps(xray), encoding="utf-8")
    hy2_p.write_text(json.dumps(hy2), encoding="utf-8")
    suf_p.write_text("example.ir\n", encoding="utf-8")
    return xray_p, hy2_p, suf_p


def _make_fake_repo(tmp_path: pathlib.Path) -> pathlib.Path:
    repo = tmp_path / "repo"
    svc = repo / "services" / "voice_phone_agent"
    (svc / "src").mkdir(parents=True)
    (svc / "dist").mkdir(parents=True)
    (svc / "package.json").write_text('{"name":"voice"}\n', encoding="utf-8")
    (svc / "src" / "stt.ts").write_text("export const ok = true;\n", encoding="utf-8")
    main_js = svc / "dist" / "main.js"
    main_js.write_text("// built\n", encoding="utf-8")
    future = time.time() + 10
    os.utime(main_js, (future, future))
    (repo / "scripts" / "infra" / "key_pool").mkdir(parents=True)
    (repo / "scripts" / "infra" / "key_pool" / "docker-compose.keypool.yml").write_text("services: {}\n", encoding="utf-8")
    return repo


def _make_env_file(tmp_path: pathlib.Path) -> pathlib.Path:
    rows = [
        ("KEYPOOL_MASTER_KEY", "aaaa1111"),
        ("GROQ_API_KEY", "bbbb1111"),
        ("GROQ_API_KEY_2", "bbbb2222"),
        ("ZAI_API_KEY", "cccc1111"),
        ("RUNCRATE_API_KEY", "dddd1111"),
        ("ASSEMBLYAI_API_KEYS", "eeee1,eeee2,eeee3,eeee4,eeee5"),
        ("KEYPOOL_HTTP_PROXY", "http://usr:ffff9999@host.docker.internal:10809"),
    ]
    env_p = tmp_path / "cutover.env"
    env_p.write_text("".join(f"{k}={v}\n" for k, v in rows), encoding="utf-8")
    return env_p


def _build_paths(tmp_path: pathlib.Path) -> apply_mod.CutoverPaths:
    xray_p, hy2_p, suf_p = _write_sources(tmp_path)
    repo = _make_fake_repo(tmp_path)
    env_p = _make_env_file(tmp_path)
    sb_target = tmp_path / "etc-proxy" / "sing-box.json"
    sb_target.parent.mkdir(parents=True)
    sb_target.write_text('{"previous":"singbox-v1"}\n', encoding="utf-8")
    kp_gen = tmp_path / "kp-generated"
    kp_gen.mkdir(parents=True)
    (kp_gen / "keypool.env").write_text("OLD_KEY=old1111\n", encoding="utf-8")
    (kp_gen / "config.yaml").write_text("old: true\n", encoding="utf-8")
    return apply_mod.CutoverPaths(
        repo_root=repo,
        singbox_config=sb_target,
        xray_config=xray_p,
        hy2_config=hy2_p,
        direct_suffixes=suf_p,
        env_file=env_p,
        keypool_generated_dir=kp_gen,
        snapshot_root=tmp_path / "snapshots",
    )


def test_burnin_lock_hard_blocks_apply_and_has_no_bypass_flag(tmp_path: pathlib.Path, monkeypatch, capsys) -> None:
    paths = _build_paths(tmp_path)
    before = datetime(2026, 12, 16, 14, 7, 25, tzinfo=timezone.utc)
    cmds: list[list[str]] = []

    res = apply_mod.run_cutover(
        paths=paths,
        apply=True,
        now=before,
        process_env={},
        runner=lambda cmd, _cwd: (cmds.append(list(cmd)) or 0, "ok"),
    )
    assert res["overall_ok"] is False
    assert "Burn-in lock active" in res["error"]
    assert cmds == []
    assert paths.singbox_config.read_text(encoding="utf-8") == '{"previous":"singbox-v1"}\n'

    # CLI must refuse --apply before burn-in deadline and must not accept bypass flags
    monkeypatch.setattr(apply_mod, "utc_now", lambda: before)
    rc = apply_mod.main(["--apply", "--env-file", str(paths.env_file), "--singbox-config", str(paths.singbox_config), "--json"])
    assert rc == 1
    out = capsys.readouterr().out
    assert json.loads(out)["overall_ok"] is False

    with pytest.raises(SystemExit):
        apply_mod.main(["--apply", "--allow-pre-burnin"])


def test_dry_run_is_default_makes_zero_mutations_and_leaks_zero_secrets(tmp_path: pathlib.Path) -> None:
    paths = _build_paths(tmp_path)
    after = datetime(2026, 12, 16, 14, 8, 0, tzinfo=timezone.utc)
    cmds: list[list[str]] = []

    res = apply_mod.run_cutover(
        paths=paths,
        apply=False,
        now=after,
        process_env={},
        runner=lambda cmd, _cwd: (cmds.append(list(cmd)) or 0, "ok"),
    )
    assert res["overall_ok"] is True
    assert res["mode"] == "dry-run"
    assert cmds == []
    assert paths.singbox_config.read_text(encoding="utf-8") == '{"previous":"singbox-v1"}\n'
    assert not paths.snapshot_root.exists()
    dumped = json.dumps(res)
    for forbidden in ("aaaa1111", "bbbb1111", "cccc1111", "dddd1111", "eeee1", "ffff9999"):
        assert forbidden not in dumped


def test_apply_succeeds_writes_mode600_keypool_env_and_supports_explicit_rollback(tmp_path: pathlib.Path) -> None:
    paths = _build_paths(tmp_path)
    after = datetime(2026, 12, 16, 14, 10, 0, tzinfo=timezone.utc)
    cmds: list[list[str]] = []

    res = apply_mod.run_cutover(
        paths=paths,
        apply=True,
        now=after,
        process_env={},
        runner=lambda cmd, _cwd: (cmds.append(list(cmd)) or 0, "ok"),
        probes={
            "egress": lambda _u: (True, "HTTP 204"),
            "keypool": lambda _u: (True, "HTTP 200"),
            "voice": lambda _u: (True, "HTTP 200"),
        },
    )
    assert res["overall_ok"] is True, res
    assert res["rolled_back"] is False
    assert any(c[:2] == ["systemctl", "restart"] for c in cmds)
    assert any(c[:2] == ["docker", "compose"] for c in cmds)
    assert any(c == ["npm", "run", "build"] for c in cmds)

    # New sing-box config written
    new_sb = json.loads(paths.singbox_config.read_text(encoding="utf-8"))
    assert len(new_sb["inbounds"]) == 4

    # keypool.env written mode 0600 with mandatory NO_PROXY hosts
    kp_env = paths.resolved_keypool_gen_dir() / "keypool.env"
    assert stat.S_IMODE(kp_env.stat().st_mode) == 0o600
    kp_text = kp_env.read_text(encoding="utf-8")
    assert "NO_PROXY=" in kp_text
    assert "roxira_qdrant_prod" in kp_text

    # Zero secret leakage in report or snapshot manifest
    snap_dir = pathlib.Path(res["snapshot_dir"])
    manifest_text = (snap_dir / "manifest.json").read_text(encoding="utf-8")
    dumped = json.dumps(res) + manifest_text
    for forbidden in ("aaaa1111", "bbbb1111", "cccc1111", "dddd1111", "eeee1", "ffff9999"):
        assert forbidden not in dumped

    # Explicit --rollback restores previous sing-box and keypool.env byte-for-byte
    rb_cmds: list[list[str]] = []
    rb = apply_mod.rollback_snapshot(snap_dir, dry_run=False, runner=lambda cmd, _cwd: (rb_cmds.append(list(cmd)) or 0, "ok"))
    assert rb["overall_ok"] is True
    assert paths.singbox_config.read_text(encoding="utf-8") == '{"previous":"singbox-v1"}\n'
    assert kp_env.read_text(encoding="utf-8") == "OLD_KEY=old1111\n"
    assert any(c == ["systemctl", "restart", "roxira-singbox"] for c in rb_cmds)


def test_automatic_rollback_when_egress_probe_fails(tmp_path: pathlib.Path) -> None:
    paths = _build_paths(tmp_path)
    after = datetime(2026, 12, 16, 14, 15, 0, tzinfo=timezone.utc)
    cmds: list[list[str]] = []

    res = apply_mod.run_cutover(
        paths=paths,
        apply=True,
        now=after,
        process_env={},
        runner=lambda cmd, _cwd: (cmds.append(list(cmd)) or 0, "ok"),
        probes={
            "egress": lambda _u: (False, "simulated upstream timeout"),
            "keypool": lambda _u: (True, "HTTP 200"),
            "voice": lambda _u: (True, "HTTP 200"),
        },
    )
    assert res["overall_ok"] is False
    assert res["rolled_back"] is True
    assert res["rollback_result"]["overall_ok"] is True
    # Previous sing-box config MUST be restored automatically
    assert paths.singbox_config.read_text(encoding="utf-8") == '{"previous":"singbox-v1"}\n'
    # KeyPool and voice steps must never have run after egress probe failed
    assert not any(c[:2] == ["docker", "compose"] for c in cmds)
    assert not any(c == ["npm", "run", "build"] for c in cmds)
    # Previous proxy service must have been restarted during rollback
    assert cmds.count(["systemctl", "restart", "roxira-singbox"]) == 2
