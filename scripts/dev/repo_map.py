#!/usr/bin/env python3
"""Generate a compact symbol and DB-entity map for agents before opening files.

Stdlib only. Maps top-level modules to files, exported Python/TypeScript symbols,
and DB entity/table names while keeping output under the token budget (default 8k).

Usage:
  python3 scripts/dev/repo_map.py --module output_apps/enterprise_hub/modules/accounting
  python3 scripts/dev/repo_map.py --module output_apps/generated_modules/smartjudge
  python3 scripts/dev/repo_map.py --max-tokens 8000
"""

from __future__ import annotations

import argparse
import ast
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

DEFAULT_MAX_TOKENS = 8000
# Conservative 3 chars/token keeps output below 8k tokens across code/path tokenizers.
CHARS_PER_TOKEN = 3

SKIP_DIRS = frozenset(
    {
        ".git",
        ".mypy_cache",
        ".next",
        ".pytest_cache",
        ".ruff_cache",
        ".turbo",
        ".venv",
        "__pycache__",
        "archive",
        "build",
        "coverage",
        "data",
        "database_snapshots",
        "dist",
        "node_modules",
        "venv",
    }
)

TEST_DIR_PARTS = frozenset({"tests", "__tests__", "fixtures", "__fixtures__", "acceptance"})
TEST_FILE_RE = re.compile(
    r"^(?:test_.*\.py|.*_test\.py|conftest\.py|.*\.(?:spec|test|e2e-spec)\.[cm]?[jt]sx?)$"
)

PY_EXTS = frozenset({".py"})
TS_EXTS = frozenset({".ts", ".tsx", ".mts", ".cts"})

TS_DECL_RE = re.compile(
    r"^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?"
    r"(?:async\s+)?(?:class|function\*?|interface|type|enum|const|let|var)\s+"
    r"([A-Za-z_$][\w$]*)",
    re.MULTILINE,
)
TS_BRACE_EXPORT_RE = re.compile(
    r"^\s*export\s+(?:type\s+)?\{([^}]+)\}",
    re.MULTILINE,
)
TS_ENTITY_NAME_RE = re.compile(
    r"@Entity\s*\(\s*(?:\{\s*[^}]*?\bname\s*:\s*)?['\"]([A-Za-z0-9_]+)['\"]",
    re.DOTALL,
)
TS_EMPTY_ENTITY_RE = re.compile(
    r"@Entity\s*\(\s*\)\s*(?:@[\w$.]+\([^)]*\)\s*)*export\s+(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)",
    re.DOTALL,
)


@dataclass(frozen=True)
class FileSymbols:
    rel_path: str
    exports: tuple[str, ...]
    tables: tuple[str, ...]


def _dedupe(items: list[str]) -> tuple[str, ...]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return tuple(out)


def _strip_ts_comments(source: str) -> str:
    """Mask // and /* */ comments while preserving quotes and line breaks."""
    out = list(source)
    i, n = 0, len(source)
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            j = source.find("\n", i)
            end = n if j < 0 else j
            for k in range(i, end):
                out[k] = " "
            i = end
        elif ch == "/" and nxt == "*":
            j = source.find("*/", i + 2)
            end = n if j < 0 else j + 2
            for k in range(i, end):
                if out[k] != "\n":
                    out[k] = " "
            i = end
        elif ch in ("'", '"', "`"):
            quote = ch
            i += 1
            while i < n:
                if source[i] == "\\":
                    i += 2
                    continue
                if source[i] == quote:
                    i += 1
                    break
                i += 1
        else:
            i += 1
    return "".join(out)


def _extract_str_seq(node: ast.AST) -> list[str] | None:
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        vals: list[str] = []
        for elt in node.elts:
            if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                vals.append(elt.value)
        return vals
    return None


def parse_python(source: str) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Return (exported_symbols, db_table_names) from Python source using ast."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return (), ()

    all_exports: list[str] | None = None
    top_defs: list[str] = []
    tables: list[str] = []

    for node in tree.body:
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            if not node.name.startswith("_"):
                top_defs.append(node.name)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "__all__":
                    seq = _extract_str_seq(node.value)
                    if seq is not None:
                        all_exports = seq
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            if node.target.id == "__all__" and node.value is not None:
                seq = _extract_str_seq(node.value)
                if seq is not None:
                    all_exports = seq

    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            val = node.value
            if isinstance(val, ast.Constant) and isinstance(val.value, str):
                for target in node.targets:
                    if isinstance(target, ast.Name) and target.id in ("__tablename__", "db_table"):
                        tables.append(val.value)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            if (
                node.target.id in ("__tablename__", "db_table")
                and isinstance(node.value, ast.Constant)
                and isinstance(node.value.value, str)
            ):
                tables.append(node.value.value)

    exports = all_exports if all_exports is not None else top_defs
    return _dedupe(exports), _dedupe(tables)


def parse_typescript(source: str) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Return (exported_symbols, db_table_names) from TypeScript via regex."""
    cleaned = _strip_ts_comments(source)
    exports: list[str] = []

    for m in TS_DECL_RE.finditer(cleaned):
        exports.append(m.group(1))

    for m in TS_BRACE_EXPORT_RE.finditer(cleaned):
        for part in m.group(1).split(","):
            item = part.strip()
            if not item:
                continue
            item = re.sub(r"^type\s+", "", item)
            if " as " in item:
                _, alias = item.split(" as ", 1)
                name = alias.strip()
            else:
                name = item
            if re.fullmatch(r"[A-Za-z_$][\w$]*", name) and name != "default":
                exports.append(name)

    tables: list[str] = [m.group(1) for m in TS_ENTITY_NAME_RE.finditer(cleaned)]
    for m in TS_EMPTY_ENTITY_RE.finditer(cleaned):
        tables.append(m.group(1))

    return _dedupe(exports), _dedupe(tables)


def is_test_path(rel_parts: tuple[str, ...]) -> bool:
    if any(part in TEST_DIR_PARTS for part in rel_parts[:-1]):
        return True
    return bool(rel_parts and TEST_FILE_RE.match(rel_parts[-1]))


def module_key(rel_path: str) -> str:
    """Map a repository-relative POSIX path to its top-level logical module."""
    parts = Path(rel_path).parts
    if not parts:
        return "(root)"
    if len(parts) >= 4 and parts[:3] == ("output_apps", "enterprise_hub", "modules"):
        return "/".join(parts[:4])
    if len(parts) >= 5 and parts[:4] == ("output_apps", "enterprise_hub", "frontend", "src"):
        if parts[4] in ("app", "components", "lib") and len(parts) >= 6:
            return "/".join(parts[:6])
        return "/".join(parts[:5])
    if len(parts) >= 3 and parts[:2] == ("output_apps", "generated_modules"):
        return "/".join(parts[:3])
    if len(parts) >= 2 and parts[0] == "output_apps":
        return "/".join(parts[:2])
    if len(parts) >= 2 and parts[0] in ("src", "scripts"):
        return "/".join(parts[:2])
    if len(parts) >= 2:
        return parts[0]
    return "(root)"


def scan_repo(
    root: Path,
    module_paths: list[str] | None = None,
    include_tests: bool = False,
) -> dict[str, list[FileSymbols]]:
    """Walk *root* (or scoped *module_paths*) and return {module: [FileSymbols...]}."""
    root_resolved = root.resolve()
    targets: list[Path] = []
    if module_paths:
        for raw in module_paths:
            candidate = Path(raw)
            target_path = candidate if candidate.is_absolute() else root_resolved / candidate
            resolved = target_path.resolve()
            try:
                resolved.relative_to(root_resolved)
            except ValueError as exc:
                raise ValueError(f"--module path escapes root: {raw}") from exc
            if not resolved.exists():
                raise FileNotFoundError(f"--module path does not exist: {raw}")
            targets.append(resolved)
    else:
        targets = [root_resolved]

    seen_files: set[Path] = set()
    grouped: dict[str, list[FileSymbols]] = {}

    for target in targets:
        if target.is_file():
            files_iter = [target]
        else:
            files_iter = _walk_source_files(target)

        for fpath in files_iter:
            if fpath in seen_files:
                continue
            seen_files.add(fpath)
            rel = fpath.relative_to(root_resolved).as_posix()
            rel_parts = Path(rel).parts
            if not include_tests and is_test_path(rel_parts):
                continue
            if fpath.name.endswith(".d.ts"):
                continue

            ext = fpath.suffix.lower()
            try:
                text = fpath.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue

            if ext in PY_EXTS:
                exports, tables = parse_python(text)
            elif ext in TS_EXTS:
                exports, tables = parse_typescript(text)
            else:
                continue

            if not exports and not tables:
                continue
            mod = module_key(rel)
            grouped.setdefault(mod, []).append(
                FileSymbols(rel_path=rel, exports=exports, tables=tables)
            )

    for mod in grouped:
        grouped[mod].sort(key=lambda item: item.rel_path)
    return dict(sorted(grouped.items()))


def _walk_source_files(base: Path) -> list[Path]:
    found: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        for fname in sorted(filenames):
            p = Path(dirpath) / fname
            if p.suffix.lower() in PY_EXTS | TS_EXTS:
                found.append(p)
    return found


def estimate_tokens(text: str) -> int:
    return (len(text) + CHARS_PER_TOKEN - 1) // CHARS_PER_TOKEN


def format_map(
    grouped: dict[str, list[FileSymbols]],
    max_tokens: int = DEFAULT_MAX_TOKENS,
    scope_label: str = "all",
) -> str:
    """Format the repo map cleanly within the token budget."""
    max_chars = max(256, max_tokens * CHARS_PER_TOKEN)
    total_files = sum(len(v) for v in grouped.values())
    all_tables = sorted({t for items in grouped.values() for item in items for t in item.tables})

    header_lines = [
        f"# Repo map ({scope_label}: {len(grouped)} module(s), "
        f"{total_files} file(s), {len(all_tables)} DB table(s))",
    ]
    if all_tables and len(grouped) <= 10:
        header_lines.append(f"DB tables: {', '.join(all_tables)}")
    header_lines.append("")

    reserve = 160
    budget = max_chars - reserve
    lines: list[str] = list(header_lines)
    char_count = sum(len(line) + 1 for line in lines)
    shown_files = 0
    truncated = False

    for mod, items in grouped.items():
        mod_tables = sorted({t for item in items for t in item.tables})
        mod_header = f"## {mod}"
        if mod_tables:
            mod_header += f" [tables: {', '.join(mod_tables)}]"
        if char_count + len(mod_header) + 2 > budget:
            truncated = True
            break
        lines.append(mod_header)
        char_count += len(mod_header) + 1

        for item in items:
            disp_path = item.rel_path
            prefix = f"{mod}/"
            if disp_path.startswith(prefix):
                disp_path = disp_path[len(prefix) :]
            parts: list[str] = []
            if item.exports:
                parts.append(", ".join(item.exports))
            if item.tables:
                parts.append(f"[tables: {', '.join(item.tables)}]")
            line = f"- {disp_path}: {' '.join(parts)}"
            if char_count + len(line) + 1 > budget:
                truncated = True
                break
            lines.append(line)
            char_count += len(line) + 1
            shown_files += 1

        if truncated:
            break
        lines.append("")
        char_count += 1

    if truncated:
        lines.append(
            f"... (truncated at ~{max_tokens} tokens: showed {shown_files}/{total_files} files; "
            "pass --module <path> to scope)"
        )
    elif not grouped:
        lines.append("(no exported symbols or DB entities matched)")

    return "\n".join(lines).rstrip() + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "--root",
        default=str(Path(__file__).resolve().parents[2]),
        help="Repository root path (default: auto-detected repo root)",
    )
    ap.add_argument(
        "--module",
        action="append",
        dest="modules",
        default=None,
        help="Relative module/directory/file path to scope output (repeatable)",
    )
    ap.add_argument(
        "--max-tokens",
        type=int,
        default=DEFAULT_MAX_TOKENS,
        help=f"Maximum output token budget (default: {DEFAULT_MAX_TOKENS})",
    )
    ap.add_argument(
        "--include-tests",
        action="store_true",
        help="Include test/spec files in the map",
    )
    args = ap.parse_args(argv)

    if args.max_tokens <= 0:
        print("--max-tokens must be positive", file=sys.stderr)
        return 2

    root = Path(args.root)
    if not root.is_dir():
        print(f"root does not exist: {root}", file=sys.stderr)
        return 2

    try:
        grouped = scan_repo(root, module_paths=args.modules, include_tests=args.include_tests)
    except (FileNotFoundError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 2

    scope_label = ", ".join(args.modules) if args.modules else "repo"
    sys.stdout.write(format_map(grouped, max_tokens=args.max_tokens, scope_label=scope_label))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
