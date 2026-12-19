"""Offline unit tests for verify_three_domains_deep.py."""

from __future__ import annotations

import importlib.util
import json
import pathlib
import sys
from typing import Any

import pytest

_DIR = pathlib.Path(__file__).resolve().parent


@pytest.fixture(scope="module")
def verifier() -> Any:
    spec = importlib.util.spec_from_file_location(
        "_uptime_deep_verifier", _DIR / "verify_three_domains_deep.py"
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_default_dry_run_passes_all_three_domains(
    verifier: Any, capsys: pytest.CaptureFixture[str]
) -> None:
    rc = verifier.main([])
    out = capsys.readouterr().out
    payload = json.loads(out)

    assert rc == 0
    assert payload["mode"] == "dry-run"
    assert payload["ok"] is True
    assert payload["summary"] == {"domains": 3, "checks": 15, "passed": 15, "failed": 0}
    hosts = {item["host"] for item in payload["results"]}
    assert hosts == {"ghazihoushmand.ir", "roxira.ir", "roxira.net"}


def test_explicit_dry_run_flag_and_deep_routes_match_real_app(
    verifier: Any, capsys: pytest.CaptureFixture[str]
) -> None:
    rc = verifier.main(["--dry-run"])
    payload = json.loads(capsys.readouterr().out)
    assert rc == 0
    deep_paths = {
        item["host"]: item["path"] for item in payload["results"] if item["check"] == "deep-page"
    }
    assert deep_paths == {
        "ghazihoushmand.ir": "/laws",
        "roxira.ir": "/contact",
        "roxira.net": "/en",
    }


def test_robots_missing_admin_or_app_disallow_fails(verifier: Any) -> None:
    contract = verifier.CONTRACTS_BY_HOST["roxira.ir"]
    resp = verifier.HttpResponse(
        status=200,
        headers={"Content-Type": "text/plain"},
        body=b"User-Agent: *\nAllow: /\nSitemap: https://roxira.ir/sitemap_index.xml\n",
        elapsed_ms=5,
    )
    result = verifier.verify_robots_txt(contract, resp)
    assert result.ok is False
    assert any("/app" in f for f in result.findings)
    assert any("/admin" in f for f in result.findings)


def test_robots_cross_host_sitemap_leak_fails(verifier: Any) -> None:
    contract = verifier.CONTRACTS_BY_HOST["ghazihoushmand.ir"]
    resp = verifier.HttpResponse(
        status=200,
        headers={"Content-Type": "text/plain"},
        body=(
            b"User-Agent: *\n"
            b"Disallow: /app\n"
            b"Disallow: /admin\n"
            b"Sitemap: https://roxira.ir/sitemap_index.xml\n"
        ),
        elapsed_ms=5,
    )
    result = verifier.verify_robots_txt(contract, resp)
    assert result.ok is False
    assert any("cross-host Sitemap" in f for f in result.findings)


def test_robots_missing_sitemap_directive_fails(verifier: Any) -> None:
    contract = verifier.CONTRACTS_BY_HOST["roxira.net"]
    resp = verifier.HttpResponse(
        status=200,
        headers={"Content-Type": "text/plain"},
        body=b"User-Agent: *\nDisallow: /app/\nDisallow: /admin/\n",
        elapsed_ms=5,
    )
    result = verifier.verify_robots_txt(contract, resp)
    assert result.ok is False
    assert any("missing Sitemap" in f for f in result.findings)


def test_sitemap_rejects_cross_brand_host_leak(verifier: Any) -> None:
    contract = verifier.CONTRACTS_BY_HOST["roxira.ir"]
    xml = (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
        b"<url><loc>https://roxira.ir/</loc></url>"
        b"<url><loc>https://ghazihoushmand.ir/laws</loc></url>"
        b"</urlset>"
    )
    resp = verifier.HttpResponse(
        status=200, headers={"Content-Type": "application/xml"}, body=xml, elapsed_ms=10
    )
    result = verifier.verify_sitemap_xml(contract, resp)
    assert result.ok is False
    assert any("cross-brand host leak" in f for f in result.findings)


def test_sitemap_ghazi_rejects_app_erp_path_leak(verifier: Any) -> None:
    contract = verifier.CONTRACTS_BY_HOST["ghazihoushmand.ir"]
    xml = (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
        b"<url><loc>https://ghazihoushmand.ir/</loc></url>"
        b"<url><loc>https://ghazihoushmand.ir/app/accounting</loc></url>"
        b"</urlset>"
    )
    resp = verifier.HttpResponse(
        status=200, headers={"Content-Type": "application/xml"}, body=xml, elapsed_ms=10
    )
    result = verifier.verify_sitemap_xml(contract, resp)
    assert result.ok is False
    assert any("/app" in f for f in result.findings)


def test_sitemap_roxira_rejects_home_ghazi_path_leak(verifier: Any) -> None:
    for host in ("roxira.ir", "roxira.net"):
        contract = verifier.CONTRACTS_BY_HOST[host]
        xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
            f"<url><loc>https://{host}/</loc></url>"
            f"<url><loc>https://{host}/home-ghazi</loc></url>"
            "</urlset>"
        ).encode()
        resp = verifier.HttpResponse(
            status=200, headers={"Content-Type": "application/xml"}, body=xml, elapsed_ms=10
        )
        result = verifier.verify_sitemap_xml(contract, resp)
        assert result.ok is False
        assert any("/home-ghazi" in f for f in result.findings)


def test_sitemap_accepts_valid_sitemapindex(verifier: Any) -> None:
    contract = verifier.CONTRACTS_BY_HOST["ghazihoushmand.ir"]
    xml = (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
        b"<sitemap><loc>https://ghazihoushmand.ir/sitemap/0.xml</loc></sitemap>"
        b"</sitemapindex>"
    )
    resp = verifier.HttpResponse(
        status=200, headers={"Content-Type": "application/xml"}, body=xml, elapsed_ms=8
    )
    result = verifier.verify_sitemap_xml(contract, resp)
    assert result.ok is True


def test_sitemap_rejects_invalid_xml_and_doctype(verifier: Any) -> None:
    contract = verifier.CONTRACTS_BY_HOST["roxira.ir"]
    bad_xml = verifier.HttpResponse(status=200, headers={}, body=b"<urlset><broken>", elapsed_ms=1)
    assert verifier.verify_sitemap_xml(contract, bad_xml).ok is False

    xxe_xml = verifier.HttpResponse(
        status=200,
        headers={},
        body=b'<!DOCTYPE foo [<!ENTITY x "y">]><urlset><url><loc>https://roxira.ir/</loc></url></urlset>',
        elapsed_ms=1,
    )
    xxe_result = verifier.verify_sitemap_xml(contract, xxe_xml)
    assert xxe_result.ok is False
    assert any("DOCTYPE/ENTITY" in f for f in xxe_result.findings)


def test_manifest_validates_name_icons_dir_and_lang(verifier: Any) -> None:
    contract = verifier.CONTRACTS_BY_HOST["roxira.net"]
    bad_manifest = verifier.HttpResponse(
        status=200,
        headers={"Content-Type": "application/manifest+json"},
        body=json.dumps({"name": "", "dir": "rtl", "lang": "fa", "icons": []}).encode("utf-8"),
        elapsed_ms=2,
    )
    result = verifier.verify_manifest(contract, bad_manifest)
    assert result.ok is False
    assert any("name" in f for f in result.findings)
    assert any("icons" in f for f in result.findings)
    assert any("lang mismatch" in f for f in result.findings)
    assert any("dir mismatch" in f for f in result.findings)


def test_admin_404_rejects_redirect_and_200(verifier: Any) -> None:
    contract = verifier.CONTRACTS_BY_HOST["ghazihoushmand.ir"]
    redirect_resp = verifier.HttpResponse(
        status=307,
        headers={"Location": "https://roxira.ir/admin"},
        body=b"",
        elapsed_ms=4,
    )
    redirect_result = verifier.verify_admin_404(contract, redirect_resp)
    assert redirect_result.ok is False
    assert any("redirected" in f for f in redirect_result.findings)

    ok_resp = verifier.HttpResponse(
        status=200, headers={"Content-Type": "text/html"}, body=b"admin", elapsed_ms=4
    )
    assert verifier.verify_admin_404(contract, ok_resp).ok is False


def test_deep_page_rejects_non_200_and_next_error_marker(verifier: Any) -> None:
    contract = verifier.CONTRACTS_BY_HOST["roxira.ir"]
    err_body = (
        b"<!doctype html><html><body>"
        + (b"padding " * 12)
        + b'<meta name="robots" content="noindex" />__next_error__</body></html>'
    )
    err_resp = verifier.HttpResponse(
        status=200, headers={"Content-Type": "text/html"}, body=err_body, elapsed_ms=10
    )
    result = verifier.verify_deep_page(contract, err_resp)
    assert result.ok is False
    assert any("__next_error__" in f for f in result.findings)

    not_found_resp = verifier.HttpResponse(
        status=404, headers={"Content-Type": "text/html"}, body=b"404", elapsed_ms=5
    )
    assert verifier.verify_deep_page(contract, not_found_resp).ok is False


def test_secret_and_ip_scrubbing(verifier: Any) -> None:
    raw = "Authorization: Bearer abcDEF123456 token=supersecret999 host 203.0.113.42"
    scrubbed = verifier.scrub_text(raw)
    assert "abcDEF123456" not in scrubbed
    assert "supersecret999" not in scrubbed
    assert "203.0.113.42" not in scrubbed
    assert "[REDACTED]" in scrubbed
    assert "[IP]" in scrubbed


def test_unknown_domain_fails_closed_with_exit_1(
    verifier: Any, capsys: pytest.CaptureFixture[str]
) -> None:
    rc = verifier.main(["--domain", "evil.example.com"])
    payload = json.loads(capsys.readouterr().out)
    assert rc == 1
    assert payload["ok"] is False
    assert "unknown domain" in payload["error"]
