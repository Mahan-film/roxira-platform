"""Pre-push / pre-PR static auditor for Factory v3 Self-Heal loops.

Catches recurring review-desk defects locally BEFORE commit/push:
  1. Broken Markdown links/URLs (nested `[https://...](https://...)`, empty href `[]()`,
     unescaped spaces inside `(...url...)`).
  2. Unsafe subprocess output concatenation (`stdout + stderr` without `or ""` null guard).
  3. Unregistered new NestJS `*.module.ts` under `output_apps/enterprise_hub/modules/`
     missing both `app.module.ts` registration and a `Coordinator must add` note in PR body.
  4. Path-lock violations (outside `allowed_prefixes` or matching `denied_prefixes`).
  5. Hardcoded secrets (provider API key shapes / PEM private keys) and hardcoded provider
     model IDs outside `config/`, `docs/`, and tests.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Iterable

_NESTED_MD_URL_RE = re.compile(r"\[https?://[^\]]+\]\(https?://[^)]+\)")
_EMPTY_MD_LINK_RE = re.compile(r"\[[^\]]+\]\(\s*\)")
_SPACED_MD_URL_RE = re.compile(r"\[[^\]]+\]\(https?://[^)\s]+\s+[^)]+\)")

_UNSAFE_STDOUT_STDERR_RE = re.compile(
    r"\b([A-Za-z_]\w*)\.stdout\s*\+\s*(?:['\"][^'\"]*['\"]\s*\+\s*)?\1\.stderr\b"
)

# model-ok: static auditor regex matching provider model literals
_MODEL_LITERAL_RE = re.compile(
    r"""["'`]((?:gpt-|chatgpt-|claude-|gemini-|whisper-|llama[-\d]|deepseek[-/]|qwen\d*[-/]|o[134]-(?:mini|preview))[a-z0-9][A-Za-z0-9._:/-]*)["'`]"""
)

_SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("provider_sk_key", re.compile(r"sk-(?:or-v1-|ant-|proj-)?[A-Za-z0-9_-]{20,}")),
    ("github_token", re.compile(r"gh[pousr]_[A-Za-z0-9_]{20,}")),
    ("google_api_key", re.compile(r"AIza[0-9A-Za-z_-]{30,}")),
    ("groq_api_key", re.compile(r"gsk_[A-Za-z0-9_]{20,}")),
    ("aws_access_key", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("private_key_pem", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
)

_TEST_FILE_RE = re.compile(
    r"(^|/)(test_[^/]*\.py|[^/]*_test\.py|conftest\.py|[^/]*\.(spec|test|pg\.spec|e2e-spec)\.[jt]sx?)$"
)
_MODEL_SKIP_PREFIXES = ("config/", "docs/", "archive/", "e2e/", "backups/", "data/", "projects/", "templates/", "scripts/ci/")
_NEST_MODULE_RE = re.compile(r"export\s+class\s+(\w+Module)\b")


@dataclass(frozen=True)
class AuditFinding:
    rule: str
    severity: str  # "error" | "warning"
    path: str
    line: int
    message: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class AuditReport:
    ok: bool
    files_scanned: int
    errors: int
    warnings: int
    findings: tuple[AuditFinding, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "files_scanned": self.files_scanned,
            "errors": self.errors,
            "warnings": self.warnings,
            "findings": [f.to_dict() for f in self.findings],
        }


def is_test_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    return bool(_TEST_FILE_RE.search(norm)) or any(
        part in norm for part in ("/tests/", "/__tests__/", "/fixtures/", "/__fixtures__/")
    )


def _suppressed(lines: list[str], idx: int, tag: str) -> bool:
    marker = f"{tag}:"
    here = lines[idx]
    prev = lines[idx - 1] if idx > 0 else ""
    return marker in here or (marker in prev and prev.strip().startswith(("//", "#", "*", "/*")))


def check_path_lock(
    rel_paths: Iterable[str],
    *,
    allowed_prefixes: tuple[str, ...] = (),
    allowed_exact: frozenset[str] = frozenset(),
    denied_prefixes: tuple[str, ...] = (),
) -> list[AuditFinding]:
    findings: list[AuditFinding] = []
    for raw in rel_paths:
        path = raw.replace("\\", "/").lstrip("/")
        if not path:
            continue
        if any(path == d or path.startswith(d) for d in denied_prefixes):
            findings.append(
                AuditFinding(
                    rule="path-lock",
                    severity="error",
                    path=path,
                    line=1,
                    message=f"path '{path}' matches forbidden prefix",
                )
            )
            continue
        if (allowed_prefixes or allowed_exact) and not (
            path in allowed_exact or any(path.startswith(p) for p in allowed_prefixes)
        ):
            findings.append(
                AuditFinding(
                    rule="path-lock",
                    severity="error",
                    path=path,
                    line=1,
                    message=f"path '{path}' is outside allowed lane lock paths",
                )
            )
    return findings


def audit_file_content(rel_path: str, text: str) -> list[AuditFinding]:
    """Run deterministic line-level checks on one file."""
    path = rel_path.replace("\\", "/").lstrip("/")
    findings: list[AuditFinding] = []
    lines = text.splitlines()
    test_file = is_test_path(path)

    # 1. Broken Markdown URLs
    if path.endswith(".md"):
        in_fence = False
        for i, line in enumerate(lines, 1):
            stripped = line.strip()
            if stripped.startswith("```") or stripped.startswith("~~~~"):
                in_fence = not in_fence
                continue
            if in_fence:
                continue
            if _NESTED_MD_URL_RE.search(line):
                findings.append(
                    AuditFinding(
                        rule="broken-markdown-url",
                        severity="error",
                        path=path,
                        line=i,
                        message="nested/duplicated markdown URL `[https://...](https://...)`; use plain URL or descriptive label",
                    )
                )
            if _EMPTY_MD_LINK_RE.search(line):
                findings.append(
                    AuditFinding(
                        rule="broken-markdown-url",
                        severity="error",
                        path=path,
                        line=i,
                        message="empty markdown link target `[]()`",
                    )
                )
            if _SPACED_MD_URL_RE.search(line):
                findings.append(
                    AuditFinding(
                        rule="broken-markdown-url",
                        severity="error",
                        path=path,
                        line=i,
                        message="unescaped whitespace inside markdown URL",
                    )
                )

    # 2. Unsafe Python `res.stdout + res.stderr` without `or ""`
    if path.endswith(".py") and not test_file:
        for i, line in enumerate(lines, 1):
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            if _UNSAFE_STDOUT_STDERR_RE.search(line) and 'or ""' not in line and "or ''" not in line:
                findings.append(
                    AuditFinding(
                        rule="unsafe-stdout-stderr-concat",
                        severity="error",
                        path=path,
                        line=i,
                        message='use `(res.stdout or "") + (res.stderr or "")` so None streams never raise TypeError',
                    )
                )

    # 3. Hardcoded secrets (skipped on synthetic unit tests)
    if not test_file:
        for i, line in enumerate(lines, 1):
            for name, pat in _SECRET_PATTERNS:
                if pat.search(line):
                    findings.append(
                        AuditFinding(
                            rule="hardcoded-secret",
                            severity="error",
                            path=path,
                            line=i,
                            message=f"possible hardcoded secret matching `{name}`",
                        )
                    )

    # 4. Hardcoded provider model IDs outside config/docs/tests
    if (
        path.endswith((".py", ".ts", ".tsx", ".js", ".mjs"))
        and not path.startswith(_MODEL_SKIP_PREFIXES)
        and not test_file
        and "/migrations/" not in path
    ):
        for i, line in enumerate(lines):
            if _MODEL_LITERAL_RE.search(line) and not _suppressed(lines, i, "model-ok"):
                findings.append(
                    AuditFinding(
                        rule="hardcoded-model-id",
                        severity="error",
                        path=path,
                        line=i + 1,
                        message="hardcoded model id; read from config/models.yaml or add `model-ok: <reason>`",
                    )
                )

    return findings


def check_nestjs_module_wiring(
    repo_root: Path,
    changed_paths: Iterable[str],
    *,
    pr_body: str = "",
) -> list[AuditFinding]:
    """Ensure every changed NestJS `*.module.ts` is imported in app.module.ts OR documented in `Coordinator must add`."""
    app_module = repo_root / "output_apps" / "enterprise_hub" / "app.module.ts"
    app_text = app_module.read_text(encoding="utf-8", errors="ignore") if app_module.is_file() else ""
    has_coordinator_section = "coordinator must add" in (pr_body or "").lower()

    findings: list[AuditFinding] = []
    for raw in changed_paths:
        path = raw.replace("\\", "/").lstrip("/")
        if not (
            path.startswith("output_apps/enterprise_hub/modules/")
            and path.endswith(".module.ts")
            and not is_test_path(path)
        ):
            continue
        mod_file = repo_root / path
        if not mod_file.is_file():
            continue
        m = _NEST_MODULE_RE.search(mod_file.read_text(encoding="utf-8", errors="ignore"))
        if not m:
            continue
        cls_name = m.group(1)
        if cls_name not in app_text and not has_coordinator_section:
            findings.append(
                AuditFinding(
                    rule="unregistered-nestjs-module",
                    severity="error",
                    path=path,
                    line=1,
                    message=(
                        f"NestJS module `{cls_name}` is not registered in app.module.ts; "
                        "register it or add a `Coordinator must add` section to the PR description"
                    ),
                )
            )
    return findings


def audit_files(
    repo_root: Path,
    changed_paths: list[str],
    *,
    allowed_prefixes: tuple[str, ...] = (),
    allowed_exact: frozenset[str] = frozenset(),
    denied_prefixes: tuple[str, ...] = (),
    pr_body: str = "",
) -> AuditReport:
    """Audit a set of repo-relative files and return a structured AuditReport."""
    findings: list[AuditFinding] = []
    findings.extend(
        check_path_lock(
            changed_paths,
            allowed_prefixes=allowed_prefixes,
            allowed_exact=allowed_exact,
            denied_prefixes=denied_prefixes,
        )
    )
    scanned = 0
    for rel in sorted(set(changed_paths)):
        fpath = repo_root / rel
        if not fpath.is_file():
            continue
        scanned += 1
        text = fpath.read_text(encoding="utf-8", errors="ignore")
        findings.extend(audit_file_content(rel, text))

    findings.extend(check_nestjs_module_wiring(repo_root, changed_paths, pr_body=pr_body))
    errors = sum(1 for f in findings if f.severity == "error")
    warnings = sum(1 for f in findings if f.severity == "warning")
    return AuditReport(
        ok=(errors == 0),
        files_scanned=scanned,
        errors=errors,
        warnings=warnings,
        findings=tuple(findings),
    )


def git_changed_files(repo_root: Path, base_ref: str = "origin/main") -> list[str]:
    """Return committed + staged + untracked files changed relative to merge-base(base_ref, HEAD)."""
    mb = subprocess.check_output(
        ["git", "-C", str(repo_root), "merge-base", base_ref, "HEAD"],
        text=True,
    ).strip()
    diff_out = subprocess.check_output(
        ["git", "-C", str(repo_root), "diff", "--name-only", "--diff-filter=AMR", mb],
        text=True,
    )
    untracked_out = subprocess.check_output(
        ["git", "-C", str(repo_root), "ls-files", "--others", "--exclude-standard"],
        text=True,
    )
    paths = [p.strip() for p in (diff_out + "\n" + untracked_out).splitlines() if p.strip()]
    return sorted(set(paths))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Factory v3 pre-push/pre-PR static auditor")
    ap.add_argument("--repo-root", type=Path, default=Path.cwd())
    ap.add_argument("--base", default="origin/main")
    ap.add_argument("--pr-body-file", type=Path, default=None)
    ap.add_argument("--allow-prefix", action="append", default=[])
    ap.add_argument("--deny-prefix", action="append", default=[])
    ap.add_argument("--json", action="store_true", dest="as_json")
    ap.add_argument("files", nargs="*")
    args = ap.parse_args(argv)

    repo_root = args.repo_root.resolve()
    files = list(args.files) if args.files else git_changed_files(repo_root, args.base)
    pr_body = (
        args.pr_body_file.read_text(encoding="utf-8", errors="ignore")
        if args.pr_body_file and args.pr_body_file.exists()
        else ""
    )
    report = audit_files(
        repo_root,
        files,
        allowed_prefixes=tuple(args.allow_prefix),
        denied_prefixes=tuple(args.deny_prefix),
        pr_body=pr_body,
    )
    if args.as_json:
        print(json.dumps(report.to_dict(), indent=2, ensure_ascii=False))
    else:
        for f in report.findings:
            print(f"{f.path}:{f.line}: [{f.severity}:{f.rule}] {f.message}")
        print(
            f"pre-pr-auditor: {'PASS' if report.ok else 'FAIL'} "
            f"({report.files_scanned} file(s), {report.errors} error(s), {report.warnings} warning(s))"
        )
    return 0 if report.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
