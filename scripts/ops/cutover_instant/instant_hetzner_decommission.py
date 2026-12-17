#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Zero-Wait Atomic Migration & Decommission Gate (--dry-run default).

Automates and verifies an immediate (no 48-hour wait) zero-data-loss production
cutover from a legacy host (--source-ssh-alias, default ``roxira-prod``) to
either the ``roxira-ci`` ``cloudflared`` tunnel or a non-Hetzner VPS
(--target-mode {cloudflared,vps}).

Phases:
  1. freeze-and-dump: .deploy-freeze, brief write-drain check, pg_dump -Fc +
     pg_restore --list TOC count, Qdrant snapshot inventory, SHA-256 manifest.
  2. parity-gate (fail-closed): compares source vs target JSON inventories
     (public_tables, migrations_count, max_migration_ts, tenants,
     fin_journal_entries, invoices, roxira_app least-privilege flags, and
     Qdrant active collection point counts). Exits 1 on any mismatch.
  3. three-domain-smoke: verifies all 7 domain invariants across
     ghazihoushmand.ir, roxira.ir, and roxira.net.
  4. decommission-checklist: only when Phases 2 and 3 pass 100%, emits a
     signed DECOMMISSION_READY: true JSON report listing exact final cleanup
     steps to reduce legacy cloud billing to $0.00.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import ipaddress
import json
import os
import re
import shlex
import subprocess
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

DEFAULT_SOURCE_SSH_ALIAS = "roxira-prod"
DEFAULT_TARGET_MODES = ("cloudflared", "vps")
DEFAULT_DOMAINS = ("ghazihoushmand.ir", "roxira.ir", "roxira.net")
DEFAULT_FREEZE_PATH = "/opt/roxira_platform/.deploy-freeze"
DEFAULT_DUMP_PATH = "/var/lib/roxira/cutover/app.dump"
DEFAULT_QDRANT_URL = "http://127.0.0.1:6333"
DEFAULT_APP_ROLE = "roxira_app"

TARGET_ORIGIN_PLACEHOLDER = "<ORIGIN_TUNNEL_OR_HOST>"
LEGACY_SERVER_PLACEHOLDER = "<LEGACY_SERVER_NAME>"
LEGACY_VOLUME_PLACEHOLDER = "<LEGACY_VOLUME_NAME>"
LEGACY_SNAPSHOT_PLACEHOLDER = "<LEGACY_SNAPSHOT_ID>"
LEGACY_IPV4_PLACEHOLDER = "<LEGACY_PRIMARY_IPV4_NAME>"

IPV4_CANDIDATE_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")

CommandRunner = Callable[[Sequence[str], int], tuple[int, str, str]]
HttpGet = Callable[[str, int], tuple[int, dict[str, str], str]]


class CutoverError(RuntimeError):
    """Raised when a cutover verification gate fails closed."""


@dataclass(frozen=True)
class FreezeAndDumpPlan:
    source_ssh_alias: str
    target_mode: str
    target_host: str
    freeze_file: str
    dump_path: str
    qdrant_url: str
    drain_seconds: int
    commands: list[list[str]]


@dataclass(frozen=True)
class FreezeAndDumpResult:
    phase: str
    dry_run: bool
    passed: bool
    toc_count: int | None
    qdrant_collections: dict[str, int]
    manifest: dict[str, dict[str, Any]]
    plan: FreezeAndDumpPlan
    errors: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class ParityCheck:
    name: str
    passed: bool
    source_value: Any
    target_value: Any
    detail: str


@dataclass(frozen=True)
class ParityGateResult:
    phase: str
    passed: bool
    checks: list[ParityCheck]
    errors: list[str]


@dataclass(frozen=True)
class DomainSmokeCheck:
    domain: str
    invariant: str
    passed: bool
    detail: str


@dataclass(frozen=True)
class ThreeDomainSmokeResult:
    phase: str
    dry_run: bool
    passed: bool
    domains: list[str]
    checks: list[DomainSmokeCheck]
    errors: list[str]


@dataclass(frozen=True)
class DecommissionReport:
    phase: str
    decommission_ready: bool
    source_ssh_alias: str
    target_mode: str
    target_host: str
    generated_at: str
    estimated_monthly_usd: float
    cleanup_steps: list[str]
    parity_passed: bool
    smoke_passed: bool
    signature_algorithm: str
    report_digest: str
    errors: list[str] = field(default_factory=list)

    def to_json_dict(self) -> dict[str, Any]:
        return {
            "phase": self.phase,
            "DECOMMISSION_READY": self.decommission_ready,
            "source_ssh_alias": self.source_ssh_alias,
            "target_mode": self.target_mode,
            "target_host": self.target_host,
            "generated_at": self.generated_at,
            "estimated_monthly_usd": self.estimated_monthly_usd,
            "cleanup_steps": self.cleanup_steps,
            "parity_passed": self.parity_passed,
            "smoke_passed": self.smoke_passed,
            "signature_algorithm": self.signature_algorithm,
            "report_digest": self.report_digest,
            "errors": self.errors,
        }


def default_command_runner(cmd: Sequence[str], timeout: int = 60) -> tuple[int, str, str]:
    proc = subprocess.run(
        list(cmd),
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    return proc.returncode, proc.stdout, proc.stderr


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: Any,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        return None


def default_http_get(url: str, timeout: int = 15) -> tuple[int, dict[str, str], str]:
    opener = urllib.request.build_opener(_NoRedirectHandler())
    req = urllib.request.Request(url, method="GET", headers={"Accept": "*/*"})
    try:
        with opener.open(req, timeout=timeout) as resp:
            headers = {k.lower(): v for k, v in resp.headers.items()}
            ctype = headers.get("content-type", "")
            # Read bounded body (or first chunk for SSE streams) without buffering infinitely.
            raw = resp.read(65536) if "text/event-stream" not in ctype else resp.read(1024)
            return resp.status, headers, raw.decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        headers = {k.lower(): v for k, v in exc.headers.items()} if exc.headers else {}
        body = exc.read(16384).decode("utf-8", errors="replace") if exc.fp else ""
        return exc.code, headers, body


def _validate_target_mode(target_mode: str) -> str:
    if target_mode not in DEFAULT_TARGET_MODES:
        raise CutoverError(
            f"unsupported target_mode={target_mode!r}; expected one of {DEFAULT_TARGET_MODES}"
        )
    return target_mode


def _resolve_target_host(target_mode: str, target_host: str | None) -> str:
    _validate_target_mode(target_mode)
    if target_host:
        return target_host
    return "roxira-ci" if target_mode == "cloudflared" else TARGET_ORIGIN_PLACEHOLDER


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def build_sha256_manifest(files: Sequence[Path]) -> dict[str, dict[str, Any]]:
    """Compute a deterministic SHA-256 manifest for local dump/snapshot artifacts."""
    manifest: dict[str, dict[str, Any]] = {}
    for path in sorted(files, key=lambda p: str(p)):
        resolved = Path(path)
        if not resolved.is_file():
            raise CutoverError(f"manifest artifact missing: {resolved}")
        digest = hashlib.sha256()
        total = 0
        with resolved.open("rb") as fh:
            for chunk in iter(lambda: fh.read(65536), b""):
                digest.update(chunk)
                total += len(chunk)
        manifest[str(resolved)] = {"sha256": digest.hexdigest(), "bytes": total}
    return manifest


def parse_pg_restore_toc_count(toc_output: str) -> int:
    """Count non-empty, non-comment TOC entries from `pg_restore --list` output."""
    count = 0
    for line in toc_output.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith(";"):
            continue
        count += 1
    return count


def build_freeze_and_dump_plan(
    *,
    source_ssh_alias: str = DEFAULT_SOURCE_SSH_ALIAS,
    target_mode: str = "cloudflared",
    target_host: str | None = None,
    freeze_file: str = DEFAULT_FREEZE_PATH,
    dump_path: str = DEFAULT_DUMP_PATH,
    qdrant_url: str = DEFAULT_QDRANT_URL,
    drain_seconds: int = 5,
) -> FreezeAndDumpPlan:
    if drain_seconds < 0:
        raise CutoverError("drain_seconds must be >= 0")
    resolved_target = _resolve_target_host(target_mode, target_host)
    q_freeze = shlex.quote(freeze_file)
    q_dump = shlex.quote(dump_path)
    q_dump_dir = shlex.quote(str(Path(dump_path).parent))
    q_qdrant = shlex.quote(qdrant_url.rstrip("/"))
    drain_sql = (
        "SELECT count(*) FROM pg_stat_activity "
        "WHERE state = 'active' AND query !~* '^(SELECT|SHOW)' AND pid <> pg_backend_pid();"
    )
    commands: list[list[str]] = [
        ["ssh", source_ssh_alias, f"touch {q_freeze} && test -f {q_freeze}"],
        [
            "ssh",
            source_ssh_alias,
            "systemctl stop cron || true; systemctl stop 'roxira-*.timer' || true",
        ],
        [
            "ssh",
            source_ssh_alias,
            "cd /opt/roxira_platform && docker compose -f docker-compose.prod.yml stop "
            "roxira_enterprise_frontend roxira_enterprise_backend enterprise_app && "
            "(docker stop roxira_twenty_crm >/dev/null 2>&1 || true)",
        ],
        [
            "ssh",
            source_ssh_alias,
            f"sleep {int(drain_seconds)} && docker exec roxira_postgres_prod "
            f"psql -U postgres -d roxira_db -tAc {shlex.quote(drain_sql)}",
        ],
        [
            "ssh",
            source_ssh_alias,
            f"install -d -m 700 {q_dump_dir} && "
            f"docker exec roxira_postgres_prod pg_dump -U postgres -Fc roxira_db > {q_dump} && "
            f"pg_restore --list {q_dump}",
        ],
        [
            "ssh",
            source_ssh_alias,
            f"curl -fsS {q_qdrant}/collections",
        ],
        [
            "ssh",
            source_ssh_alias,
            f"sha256sum {q_dump}",
        ],
    ]
    return FreezeAndDumpPlan(
        source_ssh_alias=source_ssh_alias,
        target_mode=target_mode,
        target_host=resolved_target,
        freeze_file=freeze_file,
        dump_path=dump_path,
        qdrant_url=qdrant_url.rstrip("/"),
        drain_seconds=drain_seconds,
        commands=commands,
    )


def run_freeze_and_dump(
    *,
    source_ssh_alias: str = DEFAULT_SOURCE_SSH_ALIAS,
    target_mode: str = "cloudflared",
    target_host: str | None = None,
    freeze_file: str = DEFAULT_FREEZE_PATH,
    dump_path: str = DEFAULT_DUMP_PATH,
    qdrant_url: str = DEFAULT_QDRANT_URL,
    drain_seconds: int = 5,
    dry_run: bool = True,
    runner: CommandRunner | None = None,
) -> FreezeAndDumpResult:
    plan = build_freeze_and_dump_plan(
        source_ssh_alias=source_ssh_alias,
        target_mode=target_mode,
        target_host=target_host,
        freeze_file=freeze_file,
        dump_path=dump_path,
        qdrant_url=qdrant_url,
        drain_seconds=drain_seconds,
    )
    if dry_run:
        return FreezeAndDumpResult(
            phase="freeze-and-dump",
            dry_run=True,
            passed=True,
            toc_count=None,
            qdrant_collections={},
            manifest={},
            plan=plan,
            errors=[],
        )

    exec_cmd = runner or default_command_runner
    errors: list[str] = []
    toc_count: int | None = None
    qdrant_collections: dict[str, int] = {}
    manifest: dict[str, dict[str, Any]] = {}

    for idx, cmd in enumerate(plan.commands):
        rc, out, err = exec_cmd(cmd, 120)
        if rc != 0:
            errors.append(f"step {idx + 1} failed (rc={rc}): {err.strip() or out.strip()}")
            return FreezeAndDumpResult(
                phase="freeze-and-dump",
                dry_run=False,
                passed=False,
                toc_count=toc_count,
                qdrant_collections=qdrant_collections,
                manifest=manifest,
                plan=plan,
                errors=errors,
            )
        if idx == 3:
            active_writes = out.strip()
            if active_writes not in ("0", ""):
                try:
                    if int(active_writes) > 0:
                        errors.append(
                            f"write drain incomplete: {active_writes} active write queries"
                        )
                except ValueError:
                    errors.append(f"unexpected write-drain count output: {active_writes!r}")
        elif idx == 4:
            toc_count = parse_pg_restore_toc_count(out)
            if toc_count <= 0:
                errors.append("pg_restore --list returned 0 TOC entries")
        elif idx == 5:
            try:
                payload = json.loads(out)
                cols = payload.get("result", {}).get("collections", [])
                for entry in cols:
                    name = entry.get("name")
                    if not isinstance(name, str) or not name:
                        continue
                    q_name = shlex.quote(name)
                    q_base = shlex.quote(plan.qdrant_url)
                    snap_rc, snap_out, snap_err = exec_cmd(
                        [
                            "ssh",
                            source_ssh_alias,
                            f"curl -fsS -X POST {q_base}/collections/{q_name}/snapshots && "
                            f"curl -fsS {q_base}/collections/{q_name}",
                        ],
                        120,
                    )
                    if snap_rc != 0:
                        errors.append(f"qdrant snapshot failed for {name}: {snap_err.strip()}")
                        continue
                    # Second JSON object in stdout is collection info; fall back safely if combined.
                    lines = [ln for ln in snap_out.strip().splitlines() if ln.strip()]
                    info_raw = lines[-1] if lines else snap_out
                    info = json.loads(info_raw)
                    points = info.get("result", {}).get("points_count")
                    if not isinstance(points, int):
                        errors.append(f"qdrant points_count missing for {name}")
                    else:
                        qdrant_collections[name] = points
            except (json.JSONDecodeError, TypeError, ValueError) as exc:
                errors.append(f"failed to parse qdrant inventory: {exc}")
        elif idx == 6:
            for line in out.splitlines():
                parts = line.strip().split(None, 1)
                if len(parts) == 2 and len(parts[0]) == 64:
                    manifest[parts[1].strip()] = {"sha256": parts[0], "bytes": None}
            if not manifest:
                errors.append("sha256sum returned empty manifest")

    return FreezeAndDumpResult(
        phase="freeze-and-dump",
        dry_run=False,
        passed=not errors,
        toc_count=toc_count,
        qdrant_collections=qdrant_collections,
        manifest=manifest,
        plan=plan,
        errors=errors,
    )


def _require_non_negative_int(inv: Mapping[str, Any], key: str, label: str) -> int:
    if key not in inv:
        raise CutoverError(f"{label} missing required key {key!r}")
    val = inv[key]
    if isinstance(val, bool) or not isinstance(val, int) or val < 0:
        raise CutoverError(f"{label} key {key!r} must be a non-negative int, got {val!r}")
    return val


def _require_table_set(inv: Mapping[str, Any], label: str) -> list[str]:
    if "public_tables" not in inv:
        raise CutoverError(f"{label} missing required key 'public_tables'")
    raw = inv["public_tables"]
    if not isinstance(raw, list) or not raw or not all(isinstance(t, str) and t for t in raw):
        raise CutoverError(f"{label} 'public_tables' must be a non-empty list of table names")
    return sorted(set(raw))


def _require_role_flags(inv: Mapping[str, Any], label: str) -> dict[str, bool]:
    if DEFAULT_APP_ROLE not in inv or not isinstance(inv[DEFAULT_APP_ROLE], Mapping):
        raise CutoverError(f"{label} missing required mapping {DEFAULT_APP_ROLE!r}")
    role = inv[DEFAULT_APP_ROLE]
    out: dict[str, bool] = {}
    for flag in ("rolsuper", "rolbypassrls", "has_maintain"):
        if flag not in role:
            raise CutoverError(f"{label} {DEFAULT_APP_ROLE}.{flag} missing")
        val = role[flag]
        if not isinstance(val, bool):
            raise CutoverError(f"{label} {DEFAULT_APP_ROLE}.{flag} must be bool, got {val!r}")
        out[flag] = val
    return out


def _require_qdrant_counts(inv: Mapping[str, Any], label: str) -> dict[str, int]:
    key = "qdrant_collections"
    if key not in inv or not isinstance(inv[key], Mapping):
        raise CutoverError(f"{label} missing required mapping {key!r}")
    out: dict[str, int] = {}
    for col, cnt in inv[key].items():
        if not isinstance(col, str) or not col:
            raise CutoverError(f"{label} {key} contains invalid collection name {col!r}")
        if isinstance(cnt, bool) or not isinstance(cnt, int) or cnt < 0:
            raise CutoverError(f"{label} {key}[{col!r}] must be non-negative int, got {cnt!r}")
        out[col] = cnt
    return dict(sorted(out.items()))


def evaluate_parity_gate(
    source: Mapping[str, Any],
    target: Mapping[str, Any],
) -> ParityGateResult:
    """Fail-closed parity verification between source and target inventories."""
    checks: list[ParityCheck] = []
    errors: list[str] = []

    try:
        src_tables = _require_table_set(source, "source")
        tgt_tables = _require_table_set(target, "target")
        tables_ok = src_tables == tgt_tables
        detail = (
            f"matched {len(src_tables)} public tables"
            if tables_ok
            else (
                f"missing={sorted(set(src_tables) - set(tgt_tables))}, "
                f"extra={sorted(set(tgt_tables) - set(src_tables))}"
            )
        )
        checks.append(ParityCheck("public_tables", tables_ok, src_tables, tgt_tables, detail))
        if not tables_ok:
            errors.append(f"public_tables mismatch: {detail}")
    except CutoverError as exc:
        errors.append(str(exc))
        checks.append(ParityCheck("public_tables", False, None, None, str(exc)))

    for int_key, min_val in (
        ("migrations_count", 1),
        ("tenants", 0),
        ("fin_journal_entries", 0),
        ("invoices", 0),
    ):
        try:
            s_val = _require_non_negative_int(source, int_key, "source")
            t_val = _require_non_negative_int(target, int_key, "target")
            ok = s_val == t_val and s_val >= min_val
            detail = f"source={s_val}, target={t_val}"
            if s_val < min_val:
                detail += f" (< min {min_val})"
            checks.append(ParityCheck(int_key, ok, s_val, t_val, detail))
            if not ok:
                errors.append(f"{int_key} parity failed: {detail}")
        except CutoverError as exc:
            errors.append(str(exc))
            checks.append(ParityCheck(int_key, False, None, None, str(exc)))

    try:
        s_ts = source.get("max_migration_ts")
        t_ts = target.get("max_migration_ts")
        ok = bool(s_ts) and bool(t_ts) and str(s_ts) == str(t_ts)
        detail = f"source={s_ts!r}, target={t_ts!r}"
        checks.append(ParityCheck("max_migration_ts", ok, s_ts, t_ts, detail))
        if not ok:
            errors.append(f"max_migration_ts mismatch: {detail}")
    except Exception as exc:  # pragma: no cover - defensive
        errors.append(str(exc))
        checks.append(ParityCheck("max_migration_ts", False, None, None, str(exc)))

    try:
        s_role = _require_role_flags(source, "source")
        t_role = _require_role_flags(target, "target")
        for flag in ("rolsuper", "rolbypassrls", "has_maintain"):
            ok = s_role[flag] is False and t_role[flag] is False
            detail = f"source={s_role[flag]}, target={t_role[flag]} (must both be False)"
            checks.append(
                ParityCheck(
                    f"{DEFAULT_APP_ROLE}.{flag}",
                    ok,
                    s_role[flag],
                    t_role[flag],
                    detail,
                )
            )
            if not ok:
                errors.append(f"{DEFAULT_APP_ROLE}.{flag} security check failed: {detail}")
    except CutoverError as exc:
        errors.append(str(exc))
        checks.append(ParityCheck(DEFAULT_APP_ROLE, False, None, None, str(exc)))

    try:
        s_qdrant = _require_qdrant_counts(source, "source")
        t_qdrant = _require_qdrant_counts(target, "target")
        ok = bool(s_qdrant) and s_qdrant == t_qdrant
        drifted = {
            k: (s_qdrant[k], t_qdrant[k])
            for k in sorted(set(s_qdrant) & set(t_qdrant))
            if s_qdrant[k] != t_qdrant[k]
        }
        if not s_qdrant:
            detail = "source qdrant_collections is empty"
        elif ok:
            detail = f"matched {len(s_qdrant)} active Qdrant collections"
        else:
            missing_q = sorted(set(s_qdrant) - set(t_qdrant))
            extra_q = sorted(set(t_qdrant) - set(s_qdrant))
            detail = f"missing={missing_q}, drifted={drifted}, extra={extra_q}"
        checks.append(ParityCheck("qdrant_collections", ok, s_qdrant, t_qdrant, detail))
        if not ok:
            errors.append(f"qdrant_collections parity failed: {detail}")
    except CutoverError as exc:
        errors.append(str(exc))
        checks.append(ParityCheck("qdrant_collections", False, None, None, str(exc)))

    return ParityGateResult(
        phase="parity-gate",
        passed=not errors and all(c.passed for c in checks),
        checks=checks,
        errors=errors,
    )


def find_public_ipv4_leaks(text: str) -> list[str]:
    """Return any non-loopback public/private IPv4 literals found in response text/headers."""
    leaks: list[str] = []
    for match in IPV4_CANDIDATE_RE.findall(text):
        try:
            addr = ipaddress.IPv4Address(match)
        except ipaddress.AddressValueError:
            continue
        if addr.is_loopback:
            continue
        leaks.append(match)
    return sorted(set(leaks))


def _check_no_ip_leak(
    domain: str,
    responses: Sequence[tuple[int, dict[str, str], str]],
) -> DomainSmokeCheck:
    leaks: list[str] = []
    for _status, headers, body in responses:
        header_blob = "\n".join(f"{k}: {v}" for k, v in headers.items())
        leaks.extend(find_public_ipv4_leaks(header_blob))
        leaks.extend(find_public_ipv4_leaks(body))
    unique = sorted(set(leaks))
    if unique:
        return DomainSmokeCheck(domain, "zero_raw_ip_leak", False, f"leaked IPv4(s): {unique}")
    return DomainSmokeCheck(domain, "zero_raw_ip_leak", True, "no raw IPv4 leak detected")


def verify_three_domain_smoke(
    *,
    domains: Sequence[str] = DEFAULT_DOMAINS,
    dry_run: bool = True,
    http_get: HttpGet | None = None,
    fixtures: Mapping[str, Mapping[str, tuple[int, Mapping[str, str], str]]] | None = None,
) -> ThreeDomainSmokeResult:
    """Verify all 7 domain invariants across ghazihoushmand.ir, roxira.ir, and roxira.net."""
    domain_list = list(domains)
    if dry_run and fixtures is None and http_get is None:
        return ThreeDomainSmokeResult(
            phase="three-domain-smoke",
            dry_run=True,
            passed=True,
            domains=domain_list,
            checks=[],
            errors=[],
        )

    def _fetch(domain: str, path: str) -> tuple[int, dict[str, str], str]:
        if fixtures is not None:
            dom_map = fixtures.get(domain, {})
            if path not in dom_map:
                raise CutoverError(f"missing smoke fixture for {domain}{path}")
            st, hdrs, body = dom_map[path]
            return st, {k.lower(): v for k, v in hdrs.items()}, body
        getter = http_get or default_http_get
        st, hdrs, body = getter(f"https://{domain}{path}", 15)
        return st, {k.lower(): v for k, v in hdrs.items()}, body

    checks: list[DomainSmokeCheck] = []
    errors: list[str] = []

    for domain in domain_list:
        collected_responses: list[tuple[int, dict[str, str], str]] = []
        try:
            # 1. /health -> 200 & status == "ONLINE"
            st, hdrs, body = _fetch(domain, "/health")
            collected_responses.append((st, hdrs, body))
            try:
                h_json = json.loads(body)
                h_ok = st == 200 and isinstance(h_json, dict) and h_json.get("status") == "ONLINE"
            except json.JSONDecodeError:
                h_ok = False
            checks.append(DomainSmokeCheck(domain, "health_online", h_ok, f"status={st}"))

            # 2. /admin -> 404
            st, hdrs, body = _fetch(domain, "/admin")
            collected_responses.append((st, hdrs, body))
            adm_ok = st == 404
            checks.append(DomainSmokeCheck(domain, "admin_blocked_404", adm_ok, f"status={st}"))

            # 3. /api/backend/enterprise-hub/currency -> 200
            st, hdrs, body = _fetch(domain, "/api/backend/enterprise-hub/currency")
            collected_responses.append((st, hdrs, body))
            cur_ok = st == 200
            checks.append(DomainSmokeCheck(domain, "currency_api_200", cur_ok, f"status={st}"))

            # 4. /app routing -> 200 or safe same-origin 307/308 redirect (no 404/5xx)
            st, hdrs, body = _fetch(domain, "/app")
            collected_responses.append((st, hdrs, body))
            loc = hdrs.get("location", "")
            app_ok = st == 200 or (
                st in (302, 307, 308) and (loc.startswith("/") or loc.startswith(f"https://{domain}/"))
            )
            checks.append(DomainSmokeCheck(domain, "app_routing", app_ok, f"status={st}"))

            # 5 & 6. SSE Cache-Control and X-Accel-Buffering headers
            st, hdrs, body = _fetch(domain, "/api/v1/apps/judge/chat/stream")
            collected_responses.append((st, hdrs, body))
            cc = hdrs.get("cache-control", "").lower()
            cc_ok = st < 500 and ("no-cache" in cc or "no-store" in cc)
            checks.append(
                DomainSmokeCheck(
                    domain,
                    "sse_cache_control",
                    cc_ok,
                    f"status={st}, cache-control={cc!r}",
                )
            )
            xab = hdrs.get("x-accel-buffering", "").lower().strip()
            xab_ok = st < 500 and xab == "no"
            checks.append(
                DomainSmokeCheck(
                    domain,
                    "sse_x_accel_buffering",
                    xab_ok,
                    f"status={st}, x-accel-buffering={xab!r}",
                )
            )

            # 7. Zero raw-IP leak across all responses
            ip_chk = _check_no_ip_leak(domain, collected_responses)
            checks.append(ip_chk)
        except Exception as exc:
            msg = f"{domain} smoke probe error: {exc}"
            errors.append(msg)
            checks.append(DomainSmokeCheck(domain, "probe_execution", False, msg))

    for chk in checks:
        if not chk.passed:
            errors.append(f"{chk.domain}:{chk.invariant} failed ({chk.detail})")

    return ThreeDomainSmokeResult(
        phase="three-domain-smoke",
        dry_run=False if (fixtures is not None or http_get is not None or not dry_run) else True,
        passed=not errors and all(c.passed for c in checks),
        domains=domain_list,
        checks=checks,
        errors=errors,
    )


def build_decommission_report(
    *,
    source_ssh_alias: str,
    target_mode: str,
    target_host: str | None,
    parity_result: ParityGateResult | None,
    smoke_result: ThreeDomainSmokeResult | None,
    signing_key: str | None = None,
) -> DecommissionReport:
    """Emit DECOMMISSION_READY: true JSON report ONLY if Phases 2 & 3 passed 100%."""
    resolved_target = _resolve_target_host(target_mode, target_host)
    errors: list[str] = []

    parity_ok = bool(
        parity_result is not None and parity_result.passed and not parity_result.errors
    )
    if parity_result is None:
        errors.append("Phase 2 (parity-gate) did not run")
    elif not parity_ok:
        errors.append("Phase 2 (parity-gate) did not pass 100%")

    smoke_ok = bool(
        smoke_result is not None
        and not smoke_result.dry_run
        and smoke_result.passed
        and len(smoke_result.checks) >= len(smoke_result.domains) * 7
        and not smoke_result.errors
    )
    if smoke_result is None:
        errors.append("Phase 3 (three-domain-smoke) did not run")
    elif smoke_result.dry_run:
        errors.append(
            "Phase 3 (three-domain-smoke) was dry-run only; "
            "live/fixture smoke verification required"
        )
    elif not smoke_ok:
        errors.append("Phase 3 (three-domain-smoke) did not pass 100%")

    ready = parity_ok and smoke_ok and not errors
    cleanup_steps = (
        [
            (
                f"1. Confirm Cloudflare DNS / {resolved_target} ({target_mode}) serves 100% "
                f"of traffic and zero connections remain on {source_ssh_alias}."
            ),
            f"2. Delete legacy VM: hcloud server delete {LEGACY_SERVER_PLACEHOLDER}",
            f"3. Delete attached block volumes: hcloud volume delete {LEGACY_VOLUME_PLACEHOLDER}",
            (
                "4. Delete legacy provider snapshots: "
                f"hcloud image delete {LEGACY_SNAPSHOT_PLACEHOLDER}"
            ),
            f"5. Release primary IPv4 address: hcloud primary-ip delete {LEGACY_IPV4_PLACEHOLDER}",
            "6. Verify cloud billing projection equals $0.00/mo.",
        ]
        if ready
        else []
    )
    generated_at = datetime.now(UTC).isoformat()
    canonical_payload = json.dumps(
        {
            "DECOMMISSION_READY": ready,
            "source_ssh_alias": source_ssh_alias,
            "target_mode": target_mode,
            "target_host": resolved_target,
            "parity_passed": parity_ok,
            "smoke_passed": smoke_ok,
            "cleanup_steps": cleanup_steps,
            "generated_at": generated_at,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")

    if signing_key:
        sig_alg = "hmac-sha256"
        digest = hmac.new(
            signing_key.encode("utf-8"),
            canonical_payload,
            hashlib.sha256,
        ).hexdigest()
    else:
        sig_alg = "sha256-canonical"
        digest = hashlib.sha256(canonical_payload).hexdigest()

    return DecommissionReport(
        phase="decommission-checklist",
        decommission_ready=ready,
        source_ssh_alias=source_ssh_alias,
        target_mode=target_mode,
        target_host=resolved_target,
        generated_at=generated_at,
        estimated_monthly_usd=0.0 if ready else -1.0,
        cleanup_steps=cleanup_steps,
        parity_passed=parity_ok,
        smoke_passed=smoke_ok,
        signature_algorithm=sig_alg,
        report_digest=digest,
        errors=errors,
    )


def _load_json_file(path: str) -> dict[str, Any]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise CutoverError(f"JSON file {path} must contain an object")
    return data


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("--source-ssh-alias", default=DEFAULT_SOURCE_SSH_ALIAS)
    ap.add_argument("--target-mode", choices=DEFAULT_TARGET_MODES, default="cloudflared")
    ap.add_argument("--target-host", default=None)
    ap.add_argument(
        "--phase",
        choices=(
            "all",
            "freeze-and-dump",
            "parity-gate",
            "three-domain-smoke",
            "decommission-checklist",
        ),
        default="all",
    )
    ap.add_argument(
        "--source-inventory",
        default=None,
        help="Path to source inventory JSON for parity-gate",
    )
    ap.add_argument(
        "--target-inventory",
        default=None,
        help="Path to target inventory JSON for parity-gate",
    )
    ap.add_argument(
        "--smoke-fixtures",
        default=None,
        help="Path to JSON fixtures for three-domain-smoke",
    )
    ap.add_argument("--domains", default=",".join(DEFAULT_DOMAINS))
    ap.add_argument("--freeze-file", default=DEFAULT_FREEZE_PATH)
    ap.add_argument("--dump-path", default=DEFAULT_DUMP_PATH)
    ap.add_argument("--qdrant-url", default=DEFAULT_QDRANT_URL)
    ap.add_argument("--drain-seconds", type=int, default=5)
    ap.add_argument(
        "--execute",
        action="store_true",
        help="Execute live SSH/HTTP probes (default is --dry-run)",
    )
    ap.add_argument(
        "--dry-run",
        action="store_true",
        default=True,
        help="Plan only, zero SSH/network calls (default)",
    )
    ap.add_argument("--out", default=None, help="Optional file path to write JSON summary")
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    dry_run = not args.execute
    domains = [d.strip() for d in args.domains.split(",") if d.strip()]

    summary: dict[str, Any] = {
        "dry_run": dry_run,
        "source_ssh_alias": args.source_ssh_alias,
        "target_mode": args.target_mode,
        "phases": {},
    }
    exit_code = 0
    parity_res: ParityGateResult | None = None
    smoke_res: ThreeDomainSmokeResult | None = None

    if args.phase in ("all", "freeze-and-dump"):
        f_res = run_freeze_and_dump(
            source_ssh_alias=args.source_ssh_alias,
            target_mode=args.target_mode,
            target_host=args.target_host,
            freeze_file=args.freeze_file,
            dump_path=args.dump_path,
            qdrant_url=args.qdrant_url,
            drain_seconds=args.drain_seconds,
            dry_run=dry_run,
        )
        summary["phases"]["freeze-and-dump"] = asdict(f_res)
        if not f_res.passed:
            exit_code = 1

    if args.phase in ("all", "parity-gate", "decommission-checklist"):
        if args.source_inventory and args.target_inventory:
            src_inv = _load_json_file(args.source_inventory)
            tgt_inv = _load_json_file(args.target_inventory)
            parity_res = evaluate_parity_gate(src_inv, tgt_inv)
            summary["phases"]["parity-gate"] = asdict(parity_res)
            if not parity_res.passed:
                exit_code = 1
        elif not dry_run or args.phase == "parity-gate":
            parity_res = ParityGateResult(
                phase="parity-gate",
                passed=False,
                checks=[],
                errors=["--source-inventory and --target-inventory are required for parity-gate"],
            )
            summary["phases"]["parity-gate"] = asdict(parity_res)
            exit_code = 1
        else:
            summary["phases"]["parity-gate"] = {
                "phase": "parity-gate",
                "dry_run": True,
                "passed": None,
            }

    if args.phase in ("all", "three-domain-smoke", "decommission-checklist"):
        fixtures_data = _load_json_file(args.smoke_fixtures) if args.smoke_fixtures else None
        smoke_res = verify_three_domain_smoke(
            domains=domains,
            dry_run=dry_run,
            fixtures=fixtures_data,
        )
        summary["phases"]["three-domain-smoke"] = asdict(smoke_res)
        if not smoke_res.passed:
            exit_code = 1

    if args.phase in ("all", "decommission-checklist"):
        signing_key = os.environ.get("ROXIRA_DECOMMISSION_HMAC_KEY")
        decomm = build_decommission_report(
            source_ssh_alias=args.source_ssh_alias,
            target_mode=args.target_mode,
            target_host=args.target_host,
            parity_result=parity_res,
            smoke_result=smoke_res,
            signing_key=signing_key,
        )
        summary["phases"]["decommission-checklist"] = decomm.to_json_dict()
        if args.phase == "decommission-checklist" and not decomm.decommission_ready:
            exit_code = 1
        elif not dry_run and not decomm.decommission_ready:
            exit_code = 1

    rendered = json.dumps(summary, indent=2, sort_keys=True)
    if args.out:
        Path(args.out).write_text(rendered + "\n", encoding="utf-8")
    print(rendered)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
