"""Offline unit tests for scripts/ops/ci_box/dec16_cutover_preflight.py."""
from __future__ import annotations

import json
import os
import pathlib
import sys
import time

HERE = pathlib.Path(__file__).resolve()
CI_BOX_DIR = HERE.parent
PROXY_DIR = CI_BOX_DIR / "proxy"
for p in (str(CI_BOX_DIR), str(PROXY_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

import dec16_cutover_preflight as pf
import singbox_config


def _make_valid_singbox_cfg(path: pathlib.Path) -> pathlib.Path:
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
        "password": "dummy-hy2-password",
        "obfs": {"type": "salamander", "password": "dummy-obfs-password"},
        "tls": {"enabled": True, "server_name": "hy2.example.net"},
    }
    cfg = singbox_config.build(
        xray,
        hy2,
        suffixes=["example.ir"],
        http_port=10809,
        socks_port=10808,
        probe_ports=(10820, 10821),
        api_port=9095,
        api_secret="dummy-clash-secret",
    )
    assert len(singbox_config.shape(cfg)) >= 4
    path.write_text(json.dumps(cfg), encoding="utf-8")
    return path


def _make_fake_repo(tmp_path: pathlib.Path, *, built: bool = True, stale: bool = False) -> pathlib.Path:
    svc = tmp_path / "services" / "voice_phone_agent"
    (svc / "src").mkdir(parents=True)
    (svc / "package.json").write_text('{"name":"voice"}', encoding="utf-8")
    stt = svc / "src" / "stt.ts"
    stt.write_text("export const ok = true;\n", encoding="utf-8")
    if built:
        (svc / "dist").mkdir(parents=True)
        main_js = svc / "dist" / "main.js"
        main_js.write_text("// compiled\n", encoding="utf-8")
        if stale:
            old_t = time.time() - 3600
            os.utime(main_js, (old_t, old_t))
        else:
            new_t = time.time() + 10
            os.utime(main_js, (new_t, new_t))
    return tmp_path


def _make_env_file(path: pathlib.Path, extra: str = "") -> pathlib.Path:
    rows = [
        ("KEYPOOL_MASTER_KEY", "aaaaaaa1"),
        ("GROQ_API_KEY", "bbbbbbb1"),
        ("GROQ_API_KEY_2", "bbbbbbb2"),
        ("ZAI_API_KEY", "ccccccc1"),
        ("RUNCRATE_API_KEY", "ddddddd1"),
        ("ASSEMBLYAI_API_KEYS", "eeee1,eeee2,eeee3"),
    ]
    content = "".join(f"{k}={v}\n" for k, v in rows) + extra
    path.write_text(content, encoding="utf-8")
    return path


def test_burnin_lock_before_and_after_deadline():
    before = pf.parse_utc("2026-12-16T14:07:25Z")
    after = pf.parse_utc("2026-12-16T14:07:26Z")

    r_fail = pf.gate_burnin_lock(before)
    assert r_fail.status == "FAIL"
    assert r_fail.details["remaining_seconds"] == 1

    r_warn = pf.gate_burnin_lock(before, allow_pre_burnin=True)
    assert r_warn.status == "WARN"
    assert r_warn.ok is True

    r_pass = pf.gate_burnin_lock(after)
    assert r_pass.status == "PASS"
    assert r_pass.details["remaining_seconds"] == 0


def test_all_five_gates_pass_and_zero_secrets_printed(tmp_path, capsys):
    sb_path = _make_valid_singbox_cfg(tmp_path / "sing-box.json")
    env_path = _make_env_file(
        tmp_path / "cutover.env",
        extra="KEYPOOL_HTTP_PROXY=http://user:supersecretpass@host.docker.internal:10809\n",
    )
    fake_repo = _make_fake_repo(tmp_path / "repo", built=True, stale=False)

    rc = pf.main([
        "--now", "2026-12-16T14:08:00Z",
        "--singbox-config", str(sb_path),
        "--env-file", str(env_path),
        "--repo-root", str(fake_repo),
        "--json",
    ])
    captured = capsys.readouterr()
    assert rc == 0, captured.out
    for secret in ("aaaaaaa1", "bbbbbbb1", "ccccccc1", "supersecretpass"):
        assert secret not in captured.out
        assert secret not in captured.err

    data = json.loads(captured.out)
    assert data["overall_ok"] is True
    assert len(data["gates"]) == 5
    by_name = {g["name"]: g for g in data["gates"]}
    assert by_name["api_key_slots"]["details"]["providers"]["ASSEMBLYAI"]["present_count"] == 3
    assert by_name["keypool_render_and_proxy"]["details"]["proxy_mode"] == "enabled"


def test_bad_singbox_stale_build_and_invalid_proxy_fail(tmp_path):
    bad_sb = tmp_path / "bad-singbox.json"
    bad_sb.write_text('{"inbounds": []}', encoding="utf-8")
    env_path = _make_env_file(
        tmp_path / "bad.env",
        extra="HTTP_PROXY=ftp://user:secretpw@proxy.local:21\n",
    )
    fake_repo = _make_fake_repo(tmp_path / "repo", built=True, stale=True)

    report = pf.run_preflight(
        now=pf.parse_utc("2026-12-16T15:00:00Z"),
        singbox_config=bad_sb,
        env_file=env_path,
        repo_root=fake_repo,
        process_env={},
    )
    assert report["overall_ok"] is False
    by_name = {g["name"]: g for g in report["gates"]}
    assert by_name["singbox_config"]["status"] == "FAIL"
    assert by_name["voice_phone_agent_build"]["status"] == "FAIL"
    assert by_name["keypool_render_and_proxy"]["status"] == "FAIL"
    assert "secretpw" not in json.dumps(report)
