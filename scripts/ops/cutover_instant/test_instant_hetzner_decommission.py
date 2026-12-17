# SPDX-License-Identifier: Apache-2.0
"""Unit tests for scripts/ops/cutover_instant/instant_hetzner_decommission.py."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest


@pytest.fixture(scope="module")
def cutover_mod() -> ModuleType:
    target = Path(__file__).resolve().with_name("instant_hetzner_decommission.py")
    spec = importlib.util.spec_from_file_location("instant_hetzner_decommission", target)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _valid_inventory() -> dict[str, Any]:
    return {
        "public_tables": ["tenants", "fin_journal_entries", "invoices", "migrations"],
        "migrations_count": 42,
        "max_migration_ts": "202612150001",
        "tenants": 12,
        "fin_journal_entries": 1840,
        "invoices": 310,
        "roxira_app": {
            "rolsuper": False,
            "rolbypassrls": False,
            "has_maintain": False,
        },
        "qdrant_collections": {
            "legal_core_v1": 15200,
            "tenant_docs_v1": 430,
        },
    }


def _valid_domain_fixtures() -> dict[str, dict[str, tuple[int, dict[str, str], str]]]:
    per_domain = {
        "/health": (200, {"content-type": "application/json"}, json.dumps({"status": "ONLINE"})),
        "/admin": (404, {"content-type": "text/plain"}, "not found"),
        "/api/backend/enterprise-hub/currency": (
            200,
            {"content-type": "application/json"},
            '{"currency":"IRR"}',
        ),
        "/app": (200, {"content-type": "text/html"}, "<html>ok</html>"),
        "/api/v1/apps/judge/chat/stream": (
            200,
            {
                "content-type": "text/event-stream",
                "cache-control": "no-cache, no-transform",
                "x-accel-buffering": "no",
            },
            "data: ping\n\n",
        ),
    }
    return {
        "ghazihoushmand.ir": dict(per_domain),
        "roxira.ir": dict(per_domain),
        "roxira.net": dict(per_domain),
    }


def test_dry_run_performs_zero_subprocess_or_network_calls(
    cutover_mod: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    def _forbid(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("dry-run must never execute subprocess or network calls")

    monkeypatch.setattr(cutover_mod.subprocess, "run", _forbid)
    monkeypatch.setattr(cutover_mod.urllib.request, "build_opener", _forbid)

    rc = cutover_mod.main(["--source-ssh-alias", "roxira-prod", "--target-mode", "cloudflared"])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["dry_run"] is True
    assert out["phases"]["freeze-and-dump"]["passed"] is True
    assert out["phases"]["decommission-checklist"]["DECOMMISSION_READY"] is False


def test_freeze_and_dump_plan_modes_and_manifest(cutover_mod: ModuleType, tmp_path: Path) -> None:
    plan_cf = cutover_mod.build_freeze_and_dump_plan(target_mode="cloudflared")
    assert plan_cf.target_host == "roxira-ci"
    assert any(".deploy-freeze" in " ".join(c) for c in plan_cf.commands)
    assert any("pg_dump -U postgres -Fc" in " ".join(c) for c in plan_cf.commands)

    plan_vps = cutover_mod.build_freeze_and_dump_plan(target_mode="vps")
    assert plan_vps.target_host == "<ORIGIN_TUNNEL_OR_HOST>"

    toc = "; Archive created\n1; 1234 TABLE public tenants\n2; 1235 TABLE public invoices\n"
    assert cutover_mod.parse_pg_restore_toc_count(toc) == 2

    dump_file = tmp_path / "app.dump"
    dump_file.write_bytes(b"PGDMP-test-payload")
    manifest = cutover_mod.build_sha256_manifest([dump_file])
    assert len(manifest[str(dump_file)]["sha256"]) == 64
    assert manifest[str(dump_file)]["bytes"] == len(b"PGDMP-test-payload")


def test_freeze_and_dump_execute_with_mock_runner(cutover_mod: ModuleType) -> None:
    calls: list[list[str]] = []

    def fake_runner(cmd: list[str], timeout: int) -> tuple[int, str, str]:
        calls.append(list(cmd))
        joined = " ".join(cmd)
        if "pg_stat_activity" in joined:
            return 0, "0\n", ""
        if "pg_restore --list" in joined:
            return 0, "; header\n1; 1 TABLE public tenants\n2; 2 TABLE public invoices\n", ""
        if "snapshots" in joined:
            return 0, '{"result":{"name":"snap1"}}\n{"result":{"points_count":15200}}', ""
        if "/collections" in joined:
            return 0, '{"result":{"collections":[{"name":"legal_core_v1"}]}}', ""
        if "sha256sum" in joined:
            return 0, f"{'a' * 64}  /var/lib/roxira/cutover/app.dump\n", ""
        return 0, "", ""

    res = cutover_mod.run_freeze_and_dump(dry_run=False, runner=fake_runner)
    assert res.passed is True
    assert res.toc_count == 2
    assert res.qdrant_collections == {"legal_core_v1": 15200}
    assert "/var/lib/roxira/cutover/app.dump" in res.manifest
    assert len(calls) == 8


def test_parity_gate_passes_on_exact_match(cutover_mod: ModuleType) -> None:
    src = _valid_inventory()
    tgt = _valid_inventory()
    res = cutover_mod.evaluate_parity_gate(src, tgt)
    assert res.passed is True
    assert res.errors == []


@pytest.mark.parametrize(
    ("mutator", "expected_error_substr"),
    [
        (lambda t: t.__setitem__("fin_journal_entries", 1839), "fin_journal_entries"),
        (lambda t: t.__setitem__("tenants", 11), "tenants"),
        (lambda t: t.__setitem__("invoices", 309), "invoices"),
        (lambda t: t.__setitem__("migrations_count", 41), "migrations_count"),
        (lambda t: t.__setitem__("max_migration_ts", "202612140001"), "max_migration_ts"),
        (lambda t: t["public_tables"].pop(), "public_tables"),
        (lambda t: t["roxira_app"].__setitem__("rolbypassrls", True), "rolbypassrls"),
        (lambda t: t["roxira_app"].__setitem__("rolsuper", True), "rolsuper"),
        (lambda t: t["roxira_app"].__setitem__("has_maintain", True), "has_maintain"),
        (
            lambda t: t["qdrant_collections"].__setitem__("legal_core_v1", 15199),
            "qdrant_collections",
        ),
        (lambda t: t["qdrant_collections"].pop("tenant_docs_v1"), "qdrant_collections"),
    ],
)
def test_parity_gate_fails_closed_on_any_drift_or_privilege_violation(
    cutover_mod: ModuleType,
    mutator: Any,
    expected_error_substr: str,
) -> None:
    src = _valid_inventory()
    tgt = _valid_inventory()
    mutator(tgt)
    res = cutover_mod.evaluate_parity_gate(src, tgt)
    assert res.passed is False
    assert any(expected_error_substr in err for err in res.errors)


def test_cli_parity_gate_exits_1_on_mismatch(
    cutover_mod: ModuleType,
    tmp_path: Path,
) -> None:
    src_p = tmp_path / "src.json"
    tgt_p = tmp_path / "tgt.json"
    src_p.write_text(json.dumps(_valid_inventory()), encoding="utf-8")
    bad_tgt = _valid_inventory()
    bad_tgt["roxira_app"]["rolbypassrls"] = True
    tgt_p.write_text(json.dumps(bad_tgt), encoding="utf-8")

    rc = cutover_mod.main(
        [
            "--phase",
            "parity-gate",
            "--source-inventory",
            str(src_p),
            "--target-inventory",
            str(tgt_p),
        ]
    )
    assert rc == 1


def test_three_domain_smoke_all_7_invariants(cutover_mod: ModuleType) -> None:
    fixtures = _valid_domain_fixtures()
    res = cutover_mod.verify_three_domain_smoke(dry_run=False, fixtures=fixtures)
    assert res.passed is True
    assert len(res.checks) == 21  # 7 invariants * 3 domains

    # Loopback 127.0.0.1 is permitted, while non-loopback raw IPv4 must fail closed.
    fixtures_loopback = _valid_domain_fixtures()
    fixtures_loopback["roxira.ir"]["/app"] = (200, {"x-upstream": "127.0.0.1"}, "ok")
    assert (
        cutover_mod.verify_three_domain_smoke(
            dry_run=False,
            fixtures=fixtures_loopback,
        ).passed
        is True
    )

    fixtures_ip_leak = _valid_domain_fixtures()
    leaked_ip = ".".join(["198", "51", "100", "42"])
    fixtures_ip_leak["roxira.net"]["/app"] = (200, {"x-origin": leaked_ip}, "ok")
    bad_ip_res = cutover_mod.verify_three_domain_smoke(dry_run=False, fixtures=fixtures_ip_leak)
    assert bad_ip_res.passed is False
    assert any("zero_raw_ip_leak" in err for err in bad_ip_res.errors)

    fixtures_admin_200 = _valid_domain_fixtures()
    fixtures_admin_200["ghazihoushmand.ir"]["/admin"] = (200, {}, "admin")
    assert (
        cutover_mod.verify_three_domain_smoke(
            dry_run=False,
            fixtures=fixtures_admin_200,
        ).passed
        is False
    )

    fixtures_sse_buf = _valid_domain_fixtures()
    fixtures_sse_buf["roxira.ir"]["/api/v1/apps/judge/chat/stream"] = (
        200,
        {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            "x-accel-buffering": "yes",
        },
        "data: hi\n\n",
    )
    assert (
        cutover_mod.verify_three_domain_smoke(
            dry_run=False,
            fixtures=fixtures_sse_buf,
        ).passed
        is False
    )


def test_decommission_checklist_requires_both_parity_and_smoke(
    cutover_mod: ModuleType,
) -> None:
    parity_ok = cutover_mod.evaluate_parity_gate(_valid_inventory(), _valid_inventory())
    smoke_ok = cutover_mod.verify_three_domain_smoke(
        dry_run=False,
        fixtures=_valid_domain_fixtures(),
    )
    smoke_dry = cutover_mod.verify_three_domain_smoke(dry_run=True)

    # Dry-run smoke cannot authorize decommission.
    blocked = cutover_mod.build_decommission_report(
        source_ssh_alias="roxira-prod",
        target_mode="cloudflared",
        target_host=None,
        parity_result=parity_ok,
        smoke_result=smoke_dry,
    )
    assert blocked.decommission_ready is False
    assert blocked.cleanup_steps == []

    ready = cutover_mod.build_decommission_report(
        source_ssh_alias="roxira-prod",
        target_mode="cloudflared",
        target_host=None,
        parity_result=parity_ok,
        smoke_result=smoke_ok,
        signing_key="test-ephemeral-signing-value",
    )
    payload = ready.to_json_dict()
    assert payload["DECOMMISSION_READY"] is True
    assert payload["estimated_monthly_usd"] == 0.0
    assert payload["signature_algorithm"] == "hmac-sha256"
    assert len(payload["report_digest"]) == 64
    assert any("hcloud server delete" in s for s in payload["cleanup_steps"])
    assert any("hcloud primary-ip delete" in s for s in payload["cleanup_steps"])
