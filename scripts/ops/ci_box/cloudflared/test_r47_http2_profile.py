from __future__ import annotations

import copy
import importlib.util
from pathlib import Path

import pytest
import yaml

PROFILE_SCRIPT = Path(__file__).resolve().parent / "r47_http2_profile.py"
SAMPLE_TUNNEL_ID = "11111111-2222-4333-8444-555555555555"
SAMPLE_CREDS_FILE = "/etc/cloudflared/tunnel-creds.json"


def _load_module():
    spec = importlib.util.spec_from_file_location("r47_http2_profile", PROFILE_SCRIPT)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_render_r47_profile_enforces_http2_timeouts_domains_and_loopback():
    mod = _load_module()
    rendered = mod.render_r47_profile_yaml(
        tunnel_id=SAMPLE_TUNNEL_ID,
        credentials_file=SAMPLE_CREDS_FILE,
    )
    assert mod.find_secrets_or_non_loopback_ips(rendered) == []
    assert mod.validate_r47_config_yaml(rendered) == []

    cfg = yaml.safe_load(rendered)
    assert cfg["tunnel"] == SAMPLE_TUNNEL_ID
    assert cfg["credentials-file"] == SAMPLE_CREDS_FILE
    assert cfg["protocol"] == "http2"
    assert cfg["originRequest"] == {
        "connectTimeout": "10s",
        "keepAliveTimeout": "1m30s",
    }
    assert cfg["ingress"][-1] == {"service": "http_status:404"}

    ports_used = set()
    for rule in cfg["ingress"][:-1]:
        assert rule["service"].startswith("http://127.0.0.1:")
        ports_used.add(int(rule["service"].rsplit(":", 1)[1]))
    assert ports_used == {3000, 3001, 8000, 7880}

    for domain in ("ghazihoushmand.ir", "roxira.ir", "roxira.net"):
        domain_rules = [r for r in cfg["ingress"][:-1] if r.get("hostname") == domain]
        assert domain_rules[0]["service"] == "http://127.0.0.1:3000"
        assert "path" in domain_rules[0]
        assert any(
            r.get("hostname") == f"www.{domain}" and r["service"] == "http://127.0.0.1:3001"
            for r in cfg["ingress"][:-1]
        )


def test_r47_discovery_regex_matches_required_paths_and_avoids_prefix_bleed():
    import re

    mod = _load_module()
    pattern = re.compile(mod.R47_DISCOVERY_PATH_REGEX)

    for valid_path in (
        "/mcp",
        "/mcp/",
        "/mcp/tools",
        "/a2a",
        "/a2a/tasks",
        "/v1/events",
        "/v1/events/stream",
        "/.well-known/oauth-protected-resource",
        "/.well-known/agent-card.json",
    ):
        assert pattern.search(valid_path), f"Expected match for {valid_path}"

    for invalid_path in (
        "/mcp-other",
        "/a2a2",
        "/v1/events-old",
        "/Xwell-known/oauth-protected-resource",
        "/.well-known/agent-cardXjson",
        "/api/v1/health",
    ):
        assert not pattern.search(invalid_path), f"Unexpected match for {invalid_path}"


def test_rejects_quic_protocol_and_bad_timeouts():
    mod = _load_module()
    base = mod.build_r47_profile_dict(
        tunnel_id=SAMPLE_TUNNEL_ID,
        credentials_file=SAMPLE_CREDS_FILE,
    )

    bad_proto = copy.deepcopy(base)
    bad_proto["protocol"] = "quic"
    assert any("protocol" in err for err in mod.validate_r47_config_dict(bad_proto))

    bad_connect = copy.deepcopy(base)
    bad_connect["originRequest"]["connectTimeout"] = "30s"
    assert any("connectTimeout" in err for err in mod.validate_r47_config_dict(bad_connect))

    bad_keepalive = copy.deepcopy(base)
    bad_keepalive["originRequest"]["keepAliveTimeout"] = "30s"
    assert any("keepAliveTimeout" in err for err in mod.validate_r47_config_dict(bad_keepalive))

    bad_override = copy.deepcopy(base)
    bad_override["ingress"][0]["originRequest"] = {"connectTimeout": "5s"}
    assert any(
        "overrides originRequest.connectTimeout" in err
        for err in mod.validate_r47_config_dict(bad_override)
    )


def test_rejects_non_loopback_origin_ipv6_and_missing_trailing_404():
    mod = _load_module()
    base = mod.build_r47_profile_dict(
        tunnel_id=SAMPLE_TUNNEL_ID,
        credentials_file=SAMPLE_CREDS_FILE,
    )

    # RFC 5737 documentation IPv4 address (never a real WAN IP).
    bad_wan = copy.deepcopy(base)
    bad_wan["ingress"][0]["service"] = "http://203.0.113.10:3000"
    raw_wan = yaml.safe_dump(bad_wan, sort_keys=False)
    errors_wan = mod.validate_r47_config_yaml(raw_wan)
    assert any("non-loopback IPv4" in err for err in errors_wan)
    assert any("127.0.0.1" in err for err in errors_wan)
    assert "203.0.113.10" not in " ".join(errors_wan)

    bad_lan = copy.deepcopy(base)
    bad_lan["ingress"][0]["service"] = "http://192.0.2.5:3000"
    raw_lan = yaml.safe_dump(bad_lan, sort_keys=False)
    errors_lan = mod.validate_r47_config_yaml(raw_lan)
    assert any("non-loopback IPv4" in err for err in errors_lan)
    assert "192.0.2.5" not in " ".join(errors_lan)

    bad_ipv6 = copy.deepcopy(base)
    bad_ipv6["ingress"][0]["service"] = "http://[::1]:3000"
    raw_ipv6 = yaml.safe_dump(bad_ipv6, sort_keys=False)
    errors_ipv6 = mod.validate_r47_config_yaml(raw_ipv6)
    assert any("IPv6" in err for err in errors_ipv6)

    missing_404 = copy.deepcopy(base)
    missing_404["ingress"] = missing_404["ingress"][:-1]
    assert any("http_status:404" in err for err in mod.validate_r47_config_dict(missing_404))


def test_rejects_secret_patterns_and_invalid_render_inputs():
    mod = _load_module()
    base_yaml = mod.render_r47_profile_yaml(
        tunnel_id=SAMPLE_TUNNEL_ID,
        credentials_file=SAMPLE_CREDS_FILE,
    )
    fake_token = "ghp_" + ("A" * 24)
    dirty_yaml = base_yaml + f"# leak {fake_token}\n"
    errors = mod.validate_r47_config_yaml(dirty_yaml)
    assert any("secret pattern" in err for err in errors)
    assert fake_token not in " ".join(errors)

    with pytest.raises(ValueError, match="Invalid tunnel_id"):
        mod.render_r47_profile_yaml(
            tunnel_id="REPLACE_ME",
            credentials_file=SAMPLE_CREDS_FILE,
        )

    with pytest.raises(ValueError, match="credentials_file"):
        mod.render_r47_profile_yaml(
            tunnel_id=SAMPLE_TUNNEL_ID,
            credentials_file="/etc/cloudflared/bad\ncreds.json",
        )


def test_rejects_misordered_or_missing_r47_route():
    mod = _load_module()
    base = mod.build_r47_profile_dict(
        tunnel_id=SAMPLE_TUNNEL_ID,
        credentials_file=SAMPLE_CREDS_FILE,
    )

    # Put catch-all frontend rule before R47 discovery rule for ghazihoushmand.ir.
    misordered = copy.deepcopy(base)
    first_rule = misordered["ingress"].pop(0)
    misordered["ingress"].insert(4, first_rule)
    errors = mod.validate_r47_config_dict(misordered)
    assert any("ghazihoushmand.ir" in err and "/mcp" in err for err in errors)

    # Drop LiveKit route so port 7880 is missing.
    no_livekit = copy.deepcopy(base)
    no_livekit["ingress"] = [
        r for r in no_livekit["ingress"] if r.get("service") != "http://127.0.0.1:7880"
    ]
    errors_lk = mod.validate_r47_config_dict(no_livekit)
    assert any("7880" in err for err in errors_lk)


def test_cli_validate_and_dry_run(tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    mod = _load_module()
    rc = mod.main(
        [
            "--tunnel-id",
            SAMPLE_TUNNEL_ID,
            "--credentials-file",
            SAMPLE_CREDS_FILE,
            "--dry-run",
        ]
    )
    assert rc == 0
    stdout = capsys.readouterr().out
    assert "protocol: http2" in stdout
    assert mod.find_secrets_or_non_loopback_ips(stdout) == []

    good_file = tmp_path / "good.yml"
    good_file.write_text(stdout, encoding="utf-8")
    assert mod.main(["--validate", str(good_file)]) == 0
    assert "OK:" in capsys.readouterr().out

    bad_file = tmp_path / "bad.yml"
    bad_file.write_text(stdout.replace("http2", "quic"), encoding="utf-8")
    assert mod.main(["--validate", str(bad_file)]) == 1
    assert "ERROR:" in capsys.readouterr().err
