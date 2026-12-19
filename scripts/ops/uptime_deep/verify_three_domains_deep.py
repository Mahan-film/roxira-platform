#!/usr/bin/env python3
"""Three-domain deep synthetic uptime and public contract verifier.

Verifies all three production hosts (ghazihoushmand.ir, roxira.ir, roxira.net)
across:
  - /robots.txt          (HTTP 200, /app & /admin disallows, host-matching Sitemap:)
  - /sitemap.xml         (HTTP 200, safe valid XML, zero cross-brand host/path leaks)
  - /manifest.webmanifest (HTTP 200, valid JSON, name/icons, host dir/lang contract)
  - /admin               (HTTP 404 without following redirects)
  - deep public page     (HTTP 200 HTML, verified against frontend/src/app/ routes:
                          ghazihoushmand.ir/laws, roxira.ir/contact, roxira.net/en)

Stdlib only. Defaults to offline fixture/contract validation (--dry-run).
Pass --live --timeout 15 to probe production hosts over HTTPS.
Emits secret-free JSON to stdout and exits 0 only when every check passes.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections.abc import Callable
from dataclasses import dataclass, field
from http.client import HTTPException

USER_AGENT = "RoxiraDeepUptime/1.0 (+https://roxira.ir)"
DEFAULT_TIMEOUT_S = 15.0
MAX_TIMEOUT_S = 60.0
MAX_BODY_BYTES = 2_000_000

_SECRET_PATTERN = re.compile(
    r"(?i)(?:bearer\s+[a-z0-9._\-]+|(?:api[_-]?key|token|secret|password|passwd|auth)\s*[:=]\s*['\"]?[a-z0-9._\-+/=]{6,})"
)
_IP_PATTERN = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
_NEXT_ERROR_MARKERS = ("__next_error__", "NEXT_HTTP_ERROR_FALLBACK")
_DOCTYPE_OR_ENTITY = re.compile(rb"<!(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)


@dataclass(frozen=True)
class DomainContract:
    host: str
    deep_path: str
    expected_lang: str
    expected_dir: str
    forbidden_sitemap_prefixes: tuple[str, ...]
    required_robots_disallows: tuple[str, ...] = ("/app", "/admin")


DOMAIN_CONTRACTS: tuple[DomainContract, ...] = (
    DomainContract(
        host="ghazihoushmand.ir",
        deep_path="/laws",
        expected_lang="fa",
        expected_dir="rtl",
        forbidden_sitemap_prefixes=(
            "/app",
            "/admin",
            "/en",
            "/accounting",
            "/invoicing",
            "/inventory",
            "/crm",
            "/hr",
            "/damages",
        ),
    ),
    DomainContract(
        host="roxira.ir",
        deep_path="/contact",
        expected_lang="fa",
        expected_dir="rtl",
        forbidden_sitemap_prefixes=(
            "/home-ghazi",
            "/laws",
            "/regulations",
            "/precedents",
            "/chat",
            "/judge",
            "/admin",
        ),
    ),
    DomainContract(
        host="roxira.net",
        deep_path="/en",
        expected_lang="en",
        expected_dir="ltr",
        forbidden_sitemap_prefixes=(
            "/home-ghazi",
            "/laws",
            "/regulations",
            "/precedents",
            "/chat",
            "/judge",
            "/admin",
        ),
    ),
)

CONTRACTS_BY_HOST: dict[str, DomainContract] = {c.host: c for c in DOMAIN_CONTRACTS}
ALL_KNOWN_HOSTS: frozenset[str] = frozenset(CONTRACTS_BY_HOST.keys())


@dataclass(frozen=True)
class HttpResponse:
    status: int
    headers: dict[str, str]
    body: bytes
    elapsed_ms: int
    error: str = ""


@dataclass(frozen=True)
class CheckResult:
    host: str
    check: str
    path: str
    ok: bool
    status: int
    elapsed_ms: int
    detail: str
    findings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, object]:
        return {
            "host": self.host,
            "check": self.check,
            "path": self.path,
            "ok": self.ok,
            "status": self.status,
            "elapsed_ms": self.elapsed_ms,
            "detail": scrub_text(self.detail),
            "findings": [scrub_text(item) for item in self.findings],
        }


def scrub_text(text: str, limit: int = 240) -> str:
    """Remove potential secrets, tokens, or raw IP addresses from diagnostic text."""
    cleaned = _SECRET_PATTERN.sub("[REDACTED]", text)
    cleaned = _IP_PATTERN.sub("[IP]", cleaned)
    cleaned = " ".join(cleaned.split())
    if len(cleaned) > limit:
        return cleaned[: limit - 3] + "..."
    return cleaned


def _normalize_host(raw: str) -> str:
    return raw.strip().lower().rstrip(".").split(":")[0]


def _host_matches_domain(url_host: str, expected_host: str) -> bool:
    normalized = _normalize_host(url_host)
    return normalized == expected_host or normalized == f"www.{expected_host}"


def _path_has_prefix(path: str, prefix: str) -> bool:
    clean_path = path if path.startswith("/") else f"/{path}"
    return clean_path == prefix or clean_path.startswith(f"{prefix}/")


def _local_name(tag: str) -> str:
    if "}" in tag:
        return tag.split("}", 1)[1]
    return tag


def _get_header(headers: dict[str, str], name: str) -> str:
    target = name.lower()
    for key, value in headers.items():
        if key.lower() == target:
            return value
    return ""


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Return 3xx responses directly so redirect leaks on /admin or deep pages fail loudly."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


def live_fetch(url: str, timeout_s: float) -> HttpResponse:
    """Perform a single HTTPS GET without following redirects."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or not parsed.netloc:
        return HttpResponse(
            status=0, headers={}, body=b"", elapsed_ms=0, error="non-https url rejected"
        )

    opener = urllib.request.build_opener(_NoRedirectHandler())
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT}, method="GET")
    started = time.monotonic()
    try:
        with opener.open(req, timeout=timeout_s) as resp:
            raw = resp.read(MAX_BODY_BYTES + 1)
            elapsed_ms = int((time.monotonic() - started) * 1000)
            if len(raw) > MAX_BODY_BYTES:
                return HttpResponse(
                    status=resp.status,
                    headers=dict(resp.headers.items()),
                    body=raw[:MAX_BODY_BYTES],
                    elapsed_ms=elapsed_ms,
                    error="response body truncated",
                )
            return HttpResponse(
                status=resp.status,
                headers=dict(resp.headers.items()),
                body=raw,
                elapsed_ms=elapsed_ms,
            )
    except urllib.error.HTTPError as exc:
        elapsed_ms = int((time.monotonic() - started) * 1000)
        try:
            body = exc.read(MAX_BODY_BYTES) if exc.fp is not None else b""
        except OSError:
            body = b""
        hdrs = dict(exc.headers.items()) if exc.headers is not None else {}
        return HttpResponse(status=exc.code, headers=hdrs, body=body, elapsed_ms=elapsed_ms)
    except (urllib.error.URLError, OSError, ValueError, HTTPException) as exc:
        elapsed_ms = int((time.monotonic() - started) * 1000)
        return HttpResponse(
            status=0,
            headers={},
            body=b"",
            elapsed_ms=elapsed_ms,
            error=scrub_text(f"transport error: {type(exc).__name__}"),
        )


def verify_robots_txt(contract: DomainContract, resp: HttpResponse) -> CheckResult:
    findings: list[str] = []
    if resp.status != 200:
        reason = resp.error or f"expected HTTP 200, got {resp.status}"
        return CheckResult(
            host=contract.host,
            check="robots.txt",
            path="/robots.txt",
            ok=False,
            status=resp.status,
            elapsed_ms=resp.elapsed_ms,
            detail=reason,
            findings=[reason],
        )

    text = resp.body.decode("utf-8", errors="replace")
    disallows: set[str] = set()
    sitemaps: list[str] = []
    host_directives: list[str] = []

    for raw_line in text.splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line or ":" not in line:
            continue
        directive, _, raw_val = line.partition(":")
        key = directive.strip().lower()
        val = raw_val.strip()
        if key == "disallow" and val:
            disallows.add(val)
        elif key == "sitemap" and val:
            sitemaps.append(val)
        elif key == "host" and val:
            host_directives.append(val)

    for required in contract.required_robots_disallows:
        if not any(d == required or d == f"{required}/" for d in disallows):
            findings.append(f"missing Disallow rule for {required}")

    if not sitemaps:
        findings.append("missing Sitemap directive")
    else:
        for sm_url in sitemaps:
            parsed = urllib.parse.urlparse(sm_url)
            if parsed.scheme != "https" or not parsed.netloc:
                findings.append(f"invalid Sitemap URL scheme or host: {sm_url}")
            elif not _host_matches_domain(parsed.netloc, contract.host):
                findings.append(
                    f"cross-host Sitemap URL leak: expected {contract.host}, got {parsed.netloc}"
                )

    for hval in host_directives:
        candidate = urllib.parse.urlparse(hval).netloc if "://" in hval else hval
        if not _host_matches_domain(candidate, contract.host):
            findings.append(
                f"cross-host Host directive leak: expected {contract.host}, got {candidate}"
            )

    ok = not findings
    detail = (
        f"ok ({len(sitemaps)} sitemap directive(s), {len(disallows)} disallow rule(s))"
        if ok
        else "; ".join(findings)
    )
    return CheckResult(
        host=contract.host,
        check="robots.txt",
        path="/robots.txt",
        ok=ok,
        status=resp.status,
        elapsed_ms=resp.elapsed_ms,
        detail=detail,
        findings=findings,
    )


def verify_sitemap_xml(contract: DomainContract, resp: HttpResponse) -> CheckResult:
    findings: list[str] = []
    if resp.status != 200:
        reason = resp.error or f"expected HTTP 200, got {resp.status}"
        return CheckResult(
            host=contract.host,
            check="sitemap.xml",
            path="/sitemap.xml",
            ok=False,
            status=resp.status,
            elapsed_ms=resp.elapsed_ms,
            detail=reason,
            findings=[reason],
        )

    if _DOCTYPE_OR_ENTITY.search(resp.body):
        msg = "XML DOCTYPE/ENTITY declarations are forbidden"
        return CheckResult(
            host=contract.host,
            check="sitemap.xml",
            path="/sitemap.xml",
            ok=False,
            status=resp.status,
            elapsed_ms=resp.elapsed_ms,
            detail=msg,
            findings=[msg],
        )

    try:
        root = ET.fromstring(resp.body)
    except ET.ParseError as exc:
        msg = f"invalid sitemap XML: {exc}"
        return CheckResult(
            host=contract.host,
            check="sitemap.xml",
            path="/sitemap.xml",
            ok=False,
            status=resp.status,
            elapsed_ms=resp.elapsed_ms,
            detail=msg,
            findings=[msg],
        )

    root_name = _local_name(root.tag)
    if root_name not in {"urlset", "sitemapindex"}:
        findings.append(f"unexpected sitemap root element: {root_name}")

    locs = [
        (elem.text or "").strip()
        for elem in root.iter()
        if _local_name(elem.tag) == "loc" and (elem.text or "").strip()
    ]
    if not locs:
        findings.append("sitemap contains zero <loc> entries")

    for loc in locs:
        parsed = urllib.parse.urlparse(loc)
        if parsed.scheme != "https" or not parsed.netloc:
            findings.append(f"invalid <loc> URL: {loc}")
            continue
        if not _host_matches_domain(parsed.netloc, contract.host):
            findings.append(
                f"cross-brand host leak in sitemap: expected {contract.host}, got {parsed.netloc}"
            )
            continue
        for forbidden_prefix in contract.forbidden_sitemap_prefixes:
            if _path_has_prefix(parsed.path or "/", forbidden_prefix):
                findings.append(
                    f"forbidden route leak in {contract.host} sitemap: "
                    f"{parsed.path} matches {forbidden_prefix}"
                )

    ok = not findings
    detail = f"ok ({root_name}, {len(locs)} loc(s))" if ok else "; ".join(findings[:5])
    return CheckResult(
        host=contract.host,
        check="sitemap.xml",
        path="/sitemap.xml",
        ok=ok,
        status=resp.status,
        elapsed_ms=resp.elapsed_ms,
        detail=detail,
        findings=findings,
    )


def verify_manifest(contract: DomainContract, resp: HttpResponse) -> CheckResult:
    findings: list[str] = []
    if resp.status != 200:
        reason = resp.error or f"expected HTTP 200, got {resp.status}"
        return CheckResult(
            host=contract.host,
            check="manifest.webmanifest",
            path="/manifest.webmanifest",
            ok=False,
            status=resp.status,
            elapsed_ms=resp.elapsed_ms,
            detail=reason,
            findings=[reason],
        )

    try:
        data = json.loads(resp.body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        msg = f"invalid manifest JSON: {exc}"
        return CheckResult(
            host=contract.host,
            check="manifest.webmanifest",
            path="/manifest.webmanifest",
            ok=False,
            status=resp.status,
            elapsed_ms=resp.elapsed_ms,
            detail=msg,
            findings=[msg],
        )

    if not isinstance(data, dict):
        msg = "manifest JSON must be an object"
        return CheckResult(
            host=contract.host,
            check="manifest.webmanifest",
            path="/manifest.webmanifest",
            ok=False,
            status=resp.status,
            elapsed_ms=resp.elapsed_ms,
            detail=msg,
            findings=[msg],
        )

    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        findings.append("manifest missing non-empty name")

    icons = data.get("icons")
    if not isinstance(icons, list) or not icons:
        findings.append("manifest missing non-empty icons array")
    else:
        for idx, icon in enumerate(icons):
            if (
                not isinstance(icon, dict)
                or not isinstance(icon.get("src"), str)
                or not icon["src"].strip()
            ):
                findings.append(f"manifest icon[{idx}] missing valid src")

    lang = data.get("lang")
    if (
        isinstance(lang, str)
        and lang.strip()
        and lang.strip().lower().split("-")[0] != contract.expected_lang
    ):
        findings.append(f"manifest lang mismatch: expected {contract.expected_lang}, got {lang}")

    direction = data.get("dir")
    if (
        isinstance(direction, str)
        and direction.strip()
        and direction.strip().lower() != contract.expected_dir
    ):
        findings.append(f"manifest dir mismatch: expected {contract.expected_dir}, got {direction}")

    start_url = data.get("start_url")
    if isinstance(start_url, str) and start_url.startswith(("http://", "https://")):
        parsed_start = urllib.parse.urlparse(start_url)
        if not _host_matches_domain(parsed_start.netloc, contract.host):
            findings.append(
                f"cross-host manifest start_url leak: expected {contract.host}, "
                f"got {parsed_start.netloc}"
            )

    ok = not findings
    detail = (
        f"ok (name={name.strip()!r}, icons={len(icons)})"
        if ok and isinstance(name, str) and isinstance(icons, list)
        else "; ".join(findings)
    )
    return CheckResult(
        host=contract.host,
        check="manifest.webmanifest",
        path="/manifest.webmanifest",
        ok=ok,
        status=resp.status,
        elapsed_ms=resp.elapsed_ms,
        detail=detail,
        findings=findings,
    )


def verify_admin_404(contract: DomainContract, resp: HttpResponse) -> CheckResult:
    findings: list[str] = []
    if resp.status != 404:
        if 300 <= resp.status < 400:
            location = _get_header(resp.headers, "location")
            findings.append(
                f"/admin redirected with HTTP {resp.status} "
                f"(location={location or 'none'}) instead of 404"
            )
        elif resp.error:
            findings.append(resp.error)
        else:
            findings.append(f"/admin returned HTTP {resp.status} instead of 404")
    ok = not findings
    detail = "ok (404 enforced)" if ok else "; ".join(findings)
    return CheckResult(
        host=contract.host,
        check="admin-404",
        path="/admin",
        ok=ok,
        status=resp.status,
        elapsed_ms=resp.elapsed_ms,
        detail=detail,
        findings=findings,
    )


def verify_deep_page(contract: DomainContract, resp: HttpResponse) -> CheckResult:
    findings: list[str] = []
    if resp.status != 200:
        reason = resp.error or f"expected HTTP 200, got {resp.status}"
        return CheckResult(
            host=contract.host,
            check="deep-page",
            path=contract.deep_path,
            ok=False,
            status=resp.status,
            elapsed_ms=resp.elapsed_ms,
            detail=reason,
            findings=[reason],
        )

    content_type = _get_header(resp.headers, "content-type").lower()
    if content_type and "text/html" not in content_type:
        findings.append(f"unexpected content-type: {content_type}")

    body_text = resp.body.decode("utf-8", errors="replace")
    if len(body_text.strip()) < 64:
        findings.append("deep page HTML body is unexpectedly short")
    for marker in _NEXT_ERROR_MARKERS:
        if marker in body_text:
            findings.append(f"deep page rendered Next.js error marker: {marker}")

    ok = not findings
    detail = f"ok (200 HTML, {len(resp.body)} bytes)" if ok else "; ".join(findings)
    return CheckResult(
        host=contract.host,
        check="deep-page",
        path=contract.deep_path,
        ok=ok,
        status=resp.status,
        elapsed_ms=resp.elapsed_ms,
        detail=detail,
        findings=findings,
    )


def build_offline_fixtures() -> dict[tuple[str, str], HttpResponse]:
    """Deterministic offline contract fixtures mirroring the real Next.js routes."""
    html_headers = {"Content-Type": "text/html; charset=utf-8"}
    xml_headers = {"Content-Type": "application/xml; charset=utf-8"}
    json_headers = {"Content-Type": "application/manifest+json; charset=utf-8"}
    text_headers = {"Content-Type": "text/plain; charset=utf-8"}

    return {
        ("ghazihoushmand.ir", "/robots.txt"): HttpResponse(
            status=200,
            headers=text_headers,
            body=(
                b"User-Agent: *\n"
                b"Allow: /\n"
                b"Disallow: /api/\n"
                b"Disallow: /app/\n"
                b"Disallow: /app\n"
                b"Disallow: /admin/\n"
                b"Disallow: /admin\n"
                b"Disallow: /en\n"
                b"Host: https://ghazihoushmand.ir\n"
                b"Sitemap: https://ghazihoushmand.ir/sitemap_index.xml\n"
                b"Sitemap: https://ghazihoushmand.ir/sitemap/0.xml\n"
            ),
            elapsed_ms=0,
        ),
        ("ghazihoushmand.ir", "/sitemap.xml"): HttpResponse(
            status=200,
            headers=xml_headers,
            body=(
                b'<?xml version="1.0" encoding="UTF-8"?>\n'
                b'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
                b"  <url><loc>https://ghazihoushmand.ir/</loc></url>\n"
                b"  <url><loc>https://ghazihoushmand.ir/chat</loc></url>\n"
                b"  <url><loc>https://ghazihoushmand.ir/laws</loc></url>\n"
                b"  <url><loc>https://ghazihoushmand.ir/regulations</loc></url>\n"
                b"</urlset>\n"
            ),
            elapsed_ms=0,
        ),
        ("ghazihoushmand.ir", "/manifest.webmanifest"): HttpResponse(
            status=200,
            headers=json_headers,
            body=json.dumps(
                {
                    "name": "قاضی هوشمند",
                    "short_name": "قاضی هوشمند",
                    "dir": "rtl",
                    "lang": "fa",
                    "start_url": "/chat?source=pwa",
                    "icons": [
                        {"src": "/icons/ghazi-192.png", "sizes": "192x192", "type": "image/png"},
                        {"src": "/icons/ghazi-512.png", "sizes": "512x512", "type": "image/png"},
                    ],
                },
                ensure_ascii=False,
            ).encode("utf-8"),
            elapsed_ms=0,
        ),
        ("ghazihoushmand.ir", "/admin"): HttpResponse(
            status=404, headers=html_headers, body=b"Not Found", elapsed_ms=0
        ),
        ("ghazihoushmand.ir", "/laws"): HttpResponse(
            status=200,
            headers=html_headers,
            body=(
                '<!doctype html><html lang="fa" dir="rtl">'
                "<head><title>قاضی هوشمند | قوانین</title></head>"
                "<body><main><h1>فهرست قوانین</h1></main></body></html>"
            ).encode(),
            elapsed_ms=0,
        ),
        ("roxira.ir", "/robots.txt"): HttpResponse(
            status=200,
            headers=text_headers,
            body=(
                b"User-Agent: *\n"
                b"Allow: /\n"
                b"Disallow: /api/\n"
                b"Disallow: /app/\n"
                b"Disallow: /app\n"
                b"Disallow: /admin/\n"
                b"Disallow: /admin\n"
                b"Disallow: /chat\n"
                b"Disallow: /judge\n"
                b"Host: https://roxira.ir\n"
                b"Sitemap: https://roxira.ir/sitemap_index.xml\n"
            ),
            elapsed_ms=0,
        ),
        ("roxira.ir", "/sitemap.xml"): HttpResponse(
            status=200,
            headers=xml_headers,
            body=(
                b'<?xml version="1.0" encoding="UTF-8"?>\n'
                b'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
                b"  <url><loc>https://roxira.ir/</loc></url>\n"
                b"  <url><loc>https://roxira.ir/contact</loc></url>\n"
                b"</urlset>\n"
            ),
            elapsed_ms=0,
        ),
        ("roxira.ir", "/manifest.webmanifest"): HttpResponse(
            status=200,
            headers=json_headers,
            body=json.dumps(
                {
                    "name": "روکسیرا",
                    "short_name": "روکسیرا",
                    "dir": "rtl",
                    "lang": "fa",
                    "start_url": "/app?source=pwa",
                    "icons": [
                        {"src": "/icons/roxira-192.png", "sizes": "192x192", "type": "image/png"},
                        {"src": "/icons/roxira-512.png", "sizes": "512x512", "type": "image/png"},
                    ],
                },
                ensure_ascii=False,
            ).encode("utf-8"),
            elapsed_ms=0,
        ),
        ("roxira.ir", "/admin"): HttpResponse(
            status=404, headers=html_headers, body=b"Not Found", elapsed_ms=0
        ),
        ("roxira.ir", "/contact"): HttpResponse(
            status=200,
            headers=html_headers,
            body=(
                '<!doctype html><html lang="fa" dir="rtl">'
                "<head><title>تماس با روکسیرا</title></head>"
                "<body><main><h1>تماس با روکسیرا</h1></main></body></html>"
            ).encode(),
            elapsed_ms=0,
        ),
        ("roxira.net", "/robots.txt"): HttpResponse(
            status=200,
            headers=text_headers,
            body=(
                b"User-Agent: *\n"
                b"Allow: /\n"
                b"Disallow: /api/\n"
                b"Disallow: /app/\n"
                b"Disallow: /app\n"
                b"Disallow: /admin/\n"
                b"Disallow: /admin\n"
                b"Disallow: /chat\n"
                b"Disallow: /judge\n"
                b"Host: https://roxira.net\n"
                b"Sitemap: https://roxira.net/sitemap_index.xml\n"
            ),
            elapsed_ms=0,
        ),
        ("roxira.net", "/sitemap.xml"): HttpResponse(
            status=200,
            headers=xml_headers,
            body=(
                b'<?xml version="1.0" encoding="UTF-8"?>\n'
                b'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
                b"  <url><loc>https://roxira.net/</loc></url>\n"
                b"  <url><loc>https://roxira.net/en</loc></url>\n"
                b"</urlset>\n"
            ),
            elapsed_ms=0,
        ),
        ("roxira.net", "/manifest.webmanifest"): HttpResponse(
            status=200,
            headers=json_headers,
            body=json.dumps(
                {
                    "name": "Roxira",
                    "short_name": "Roxira",
                    "dir": "ltr",
                    "lang": "en",
                    "start_url": "/en/app?source=pwa",
                    "icons": [
                        {"src": "/icons/roxira-192.png", "sizes": "192x192", "type": "image/png"},
                        {"src": "/icons/roxira-512.png", "sizes": "512x512", "type": "image/png"},
                    ],
                },
                ensure_ascii=False,
            ).encode("utf-8"),
            elapsed_ms=0,
        ),
        ("roxira.net", "/admin"): HttpResponse(
            status=404, headers=html_headers, body=b"Not Found", elapsed_ms=0
        ),
        ("roxira.net", "/en"): HttpResponse(
            status=200,
            headers=html_headers,
            body=(
                b'<!doctype html><html lang="en" dir="ltr">'
                b"<head><title>Roxira International B2B Hub</title></head>"
                b"<body><main><h1>Roxira</h1></main></body></html>"
            ),
            elapsed_ms=0,
        ),
    }


def make_fixture_fetcher(
    fixtures: dict[tuple[str, str], HttpResponse],
) -> Callable[[str, float], HttpResponse]:
    def _fetch(url: str, timeout_s: float) -> HttpResponse:
        parsed = urllib.parse.urlparse(url)
        key = (_normalize_host(parsed.netloc), parsed.path or "/")
        resp = fixtures.get(key)
        if resp is None:
            return HttpResponse(
                status=404,
                headers={},
                body=b"",
                elapsed_ms=0,
                error=f"no fixture for {key[0]}{key[1]}",
            )
        return resp

    return _fetch


def verify_domain(
    contract: DomainContract,
    fetcher: Callable[[str, float], HttpResponse],
    timeout_s: float,
) -> list[CheckResult]:
    base = f"https://{contract.host}"
    checks: list[tuple[str, Callable[[DomainContract, HttpResponse], CheckResult]]] = [
        ("/robots.txt", verify_robots_txt),
        ("/sitemap.xml", verify_sitemap_xml),
        ("/manifest.webmanifest", verify_manifest),
        ("/admin", verify_admin_404),
        (contract.deep_path, verify_deep_page),
    ]
    results: list[CheckResult] = []
    for path, verifier in checks:
        resp = fetcher(f"{base}{path}", timeout_s)
        results.append(verifier(contract, resp))
    return results


def run_verification(
    *,
    live: bool,
    timeout_s: float,
    domains: list[str] | None = None,
    fetcher: Callable[[str, float], HttpResponse] | None = None,
) -> dict[str, object]:
    if domains:
        selected: list[DomainContract] = []
        for raw in domains:
            normalized = _normalize_host(raw)
            if normalized not in CONTRACTS_BY_HOST:
                raise ValueError(f"unknown domain: {raw}")
            selected.append(CONTRACTS_BY_HOST[normalized])
    else:
        selected = list(DOMAIN_CONTRACTS)

    active_fetcher = fetcher
    if active_fetcher is None:
        active_fetcher = live_fetch if live else make_fixture_fetcher(build_offline_fixtures())

    all_results: list[CheckResult] = []
    for contract in selected:
        all_results.extend(verify_domain(contract, active_fetcher, timeout_s))

    passed = sum(1 for item in all_results if item.ok)
    failed = len(all_results) - passed
    return {
        "mode": "live" if live else "dry-run",
        "ok": failed == 0,
        "summary": {
            "domains": len(selected),
            "checks": len(all_results),
            "passed": passed,
            "failed": failed,
        },
        "results": [item.to_dict() for item in all_results],
    }


def _parse_timeout(raw: str) -> float:
    try:
        value = float(raw)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("timeout must be a positive number") from exc
    if value <= 0 or value > MAX_TIMEOUT_S:
        raise argparse.ArgumentTypeError(f"timeout must be in (0, {MAX_TIMEOUT_S}]")
    return value


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--dry-run",
        action="store_true",
        help="validate contracts against offline fixtures (default)",
    )
    mode_group.add_argument(
        "--live",
        action="store_true",
        help="probe live production domains over HTTPS without following redirects",
    )
    parser.add_argument(
        "--timeout",
        type=_parse_timeout,
        default=DEFAULT_TIMEOUT_S,
        help=f"per-request timeout in seconds for --live mode (default: {DEFAULT_TIMEOUT_S:g})",
    )
    parser.add_argument(
        "--domain",
        action="append",
        dest="domains",
        help="limit verification to specific domain(s); may be repeated",
    )
    parser.add_argument(
        "--pretty",
        action="store_true",
        help="pretty-print JSON output",
    )
    args = parser.parse_args(argv)

    try:
        report = run_verification(
            live=bool(args.live), timeout_s=args.timeout, domains=args.domains
        )
    except ValueError as exc:
        err_report = {
            "mode": "live" if args.live else "dry-run",
            "ok": False,
            "error": scrub_text(str(exc)),
            "summary": {"domains": 0, "checks": 0, "passed": 0, "failed": 1},
            "results": [],
        }
        print(json.dumps(err_report, ensure_ascii=False, indent=2 if args.pretty else None))
        return 1

    print(json.dumps(report, ensure_ascii=False, indent=2 if args.pretty else None))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
