#!/usr/bin/env python3
"""End-to-end Persian normalisation parity audit & gate for index and query paths (#1393).

Pure stdlib, read-only, fail-closed, zero import-time side effects.

Verifies symmetric normalisation invariants across:
- Shared ``persian_norm.normalize_persian_search`` (single source of truth)
- Tokenisation/retrieval path (``legal_tokenize.normalize`` and sparse vectors)
- Ingestion pipeline search helper (``legal_graph.law_ingester_pipeline.normalize_text``)
- Shared golden JSON contract vectors (``tests/fixtures/persian_norm_golden_v1.json``)
- Read-only staged JSONL corpus chunks (detects unnormalised indexed text/article keys)
- Static AST/import scan identifying scripts that bypass shared ``persian_norm``
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import sys
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from output_apps.generated_modules.smartjudge.persian_norm import (
    build_chunk_text_fields,
    normalize_persian_search,
)

GOLDEN_VECTORS_PATH = (
    Path(__file__).resolve().parent.parent
    / "tests"
    / "fixtures"
    / "persian_norm_golden_v1.json"
)

INVISIBLE_SPOOF_RE = re.compile(
    r"[\u200b\u200d\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c\u00ad\ufeff]"
)
UNNORMALIZED_ARABIC_CHAR_RE = re.compile(
    r"[\u064a\u0649\u0626\u0643\u0629\u06c0\u06c1\u06be\u0623\u0625\u0622\u0671\u0624]"
)
NON_ASCII_DIGIT_RE = re.compile(r"[\u06f0-\u06f9\u0660-\u0669\u0966-\u096f]")
HARAKAT_TATWEEL_RE = re.compile(r"[\u064b-\u065f\u0670\u0640]")
MULTI_ZWNJ_RE = re.compile(r"\u200c{2,}")
EDGE_ZWNJ_RE = re.compile(
    r"(?:^\u200c|\u200c$|\s\u200c|\u200c\s"
    r"|\u200c[.,;:!?؟،؛()\[\]{}«»\-/\\]"
    r"|[.,;:!?؟،؛()\[\]{}«»\-/\\]\u200c)"
)
NON_CANONICAL_WS_RE = re.compile(r"[\t\r\n\u00a0]| {2,}")

RAW_SOURCE_FIELDS: tuple[str, ...] = ("text_display", "text", "summary", "content")
NORM_KEY_FIELDS: tuple[str, ...] = (
    "text_search_norm",
    "law_name_norm",
    "title_norm",
    "article_label_norm",
)
ARTICLE_NUMBER_FIELDS: tuple[str, ...] = ("article_no", "article_number")
ARTICLE_KEY_PAIRS: tuple[tuple[str, str], ...] = (
    ("law_name", "law_name_norm"),
    ("title", "title_norm"),
    ("article_label", "article_label_norm"),
)

DEFAULT_AUDIT_SCAN_PATHS: tuple[str, ...] = (
    "output_apps/generated_modules/smartjudge/persian_norm.py",
    "output_apps/generated_modules/smartjudge/legal_tokenize.py",
    "output_apps/generated_modules/smartjudge/legal_graph/law_ingester_pipeline.py",
    "output_apps/generated_modules/smartjudge/legal_graph/lightrag_engine.py",
    "output_apps/generated_modules/smartjudge/legal_graph/retrieval_boost.py",
    "output_apps/generated_modules/smartjudge/agents/supervisor.py",
    "output_apps/generated_modules/smartjudge/case_files.py",
    "output_apps/generated_modules/smartjudge/documents/document_processor.py",
    "output_apps/generated_modules/smartjudge/drafting_core_articles.py",
    "scripts/smartjudge/backfill_text_norm.py",
    "scripts/legal/ingest_pipeline.py",
    "scripts/legal/ingest_regulations.py",
    "scripts/legal/ingest_rulings.py",
    "scripts/legal/reindex_hakim.py",
    "scripts/legal/act_ingest.py",
    "scripts/w6_ingest_dotic.py",
    "scripts/w6_cheque_law_v2.py",
    "scripts/legal_data_ingestor.py",
)

_LOCAL_NORMALIZER_FUNC_NAMES = frozenset(
    {
        "normalize",
        "normalize_text",
        "normalize_query",
        "normalize_digits",
        "normalize_persian_text",
        "norm_name",
    }
)
_LOCAL_NORMALIZER_TABLE_NAMES = frozenset(
    {
        "_ARABIC_TO_PERSIAN",
        "_CHAR_MAP",
        "_DIGIT_MAP",
        "_PERSIAN_DIGITS",
        "_TRANS",
        "PERSIAN_DIGITS",
    }
)


@dataclass(frozen=True)
class ParityViolation:
    record_index: int
    record_id: str
    field_name: str
    code: str
    message: str


@dataclass(frozen=True)
class ParityAuditReport:
    total_records: int
    checked_records: int
    invalid_json_lines: int
    violations: tuple[ParityViolation, ...]
    passed: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "total_records": self.total_records,
            "checked_records": self.checked_records,
            "invalid_json_lines": self.invalid_json_lines,
            "violation_count": len(self.violations),
            "passed": self.passed,
            "violations": [asdict(v) for v in self.violations],
        }


@dataclass(frozen=True)
class NormalizerPathFinding:
    path: str
    exists: bool
    uses_shared_persian_norm: bool
    uses_shared_legal_tokenize: bool
    has_local_normalizer: bool
    matched_symbols: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def load_golden_vectors(path: Path | None = None) -> list[dict[str, Any]]:
    """Load and validate the shared golden JSON vectors (#1758). Fails closed."""
    target = GOLDEN_VECTORS_PATH if path is None else Path(path)
    if not target.is_file():
        raise FileNotFoundError(f"Golden vector fixture not found: {target}")
    raw = json.loads(target.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("Golden vector fixture root must be a JSON object")
    if raw.get("schema_version") != 1:
        raise ValueError(f"Unsupported golden vector schema_version: {raw.get('schema_version')!r}")
    if raw.get("contract") != "persian_norm.normalize_persian_search":
        raise ValueError(f"Unexpected golden vector contract: {raw.get('contract')!r}")
    vectors = raw.get("vectors")
    if not isinstance(vectors, list) or not vectors:
        raise ValueError("Golden vector fixture must contain a non-empty 'vectors' list")
    for idx, vec in enumerate(vectors):
        if not isinstance(vec, dict):
            raise ValueError(f"Golden vector at index {idx} must be an object")
        if "id" not in vec or "input" not in vec or "expected_norm" not in vec:
            raise ValueError(f"Golden vector at index {idx} missing required keys")
    return vectors


def detect_unnormalized_issues(
    value: str,
    *,
    allow_internal_zwnj: bool = True,
) -> list[str]:
    """Return machine-readable issue codes for unnormalised characters in ``value``."""
    issues: list[str] = []
    if INVISIBLE_SPOOF_RE.search(value):
        issues.append("INVISIBLE_SPOOF_CHAR")
    if UNNORMALIZED_ARABIC_CHAR_RE.search(value):
        issues.append("ARABIC_VARIANT_CHAR")
    if NON_ASCII_DIGIT_RE.search(value):
        issues.append("NON_ASCII_DIGIT")
    if HARAKAT_TATWEEL_RE.search(value):
        issues.append("HARAKAT_OR_TATWEEL")
    if allow_internal_zwnj:
        if MULTI_ZWNJ_RE.search(value) or EDGE_ZWNJ_RE.search(value):
            issues.append("EDGE_OR_MULTI_ZWNJ")
    elif "\u200c" in value:
        issues.append("DISALLOWED_ZWNJ")
    if value != value.strip() or NON_CANONICAL_WS_RE.search(value):
        issues.append("NON_CANONICAL_WHITESPACE")
    return issues


def _load_tokenize_and_ingester() -> tuple[Any, Any]:
    from output_apps.generated_modules.smartjudge import legal_tokenize
    from output_apps.generated_modules.smartjudge.legal_graph import (
        law_ingester_pipeline,
    )

    return legal_tokenize, law_ingester_pipeline


def verify_golden_vector_parity(path: Path | None = None) -> list[ParityViolation]:
    """Verify byte-identical parity across golden vectors and canonical code paths."""
    vectors = load_golden_vectors(path)
    legal_tokenize, law_ingester_pipeline = _load_tokenize_and_ingester()
    violations: list[ParityViolation] = []

    for idx, vec in enumerate(vectors):
        vec_id = str(vec["id"])
        raw_input = vec["input"]
        expected = str(vec["expected_norm"])
        actual = normalize_persian_search(raw_input)

        if actual.encode("utf-8") != expected.encode("utf-8"):
            violations.append(
                ParityViolation(
                    idx,
                    vec_id,
                    "normalize_persian_search",
                    "GOLDEN_BYTE_MISMATCH",
                    f"expected {expected!r}, got {actual!r}",
                )
            )
        if "expected_utf8_hex" in vec:
            actual_hex = actual.encode("utf-8").hex()
            if actual_hex != str(vec["expected_utf8_hex"]):
                violations.append(
                    ParityViolation(
                        idx,
                        vec_id,
                        "normalize_persian_search",
                        "GOLDEN_HEX_MISMATCH",
                        f"expected hex {vec['expected_utf8_hex']!r}, got {actual_hex!r}",
                    )
                )
        if normalize_persian_search(actual).encode("utf-8") != expected.encode("utf-8"):
            violations.append(
                ParityViolation(
                    idx,
                    vec_id,
                    "normalize_persian_search",
                    "NOT_IDEMPOTENT",
                    "second normalisation pass changed output",
                )
            )

        fields = build_chunk_text_fields(raw_input)
        expected_display = "" if raw_input is None else str(raw_input)
        if fields["text_display"] != expected_display:
            violations.append(
                ParityViolation(
                    idx,
                    vec_id,
                    "text_display",
                    "DISPLAY_NOT_VERBATIM",
                    "build_chunk_text_fields mutated verbatim text_display",
                )
            )
        if fields["text_search_norm"].encode("utf-8") != expected.encode("utf-8"):
            violations.append(
                ParityViolation(
                    idx,
                    vec_id,
                    "text_search_norm",
                    "CHUNK_FIELD_MISMATCH",
                    f"expected {expected!r}, got {fields['text_search_norm']!r}",
                )
            )

        issues = detect_unnormalized_issues(actual, allow_internal_zwnj=True)
        for code in issues:
            violations.append(
                ParityViolation(
                    idx,
                    vec_id,
                    "normalize_persian_search",
                    code,
                    f"canonical output still triggered {code}",
                )
            )

        expected_tok = expected.replace("\u200c", " ").lower()
        actual_tok = legal_tokenize.normalize(raw_input)
        actual_ing = law_ingester_pipeline.normalize_text(raw_input)
        if actual_tok != expected_tok:
            violations.append(
                ParityViolation(
                    idx,
                    vec_id,
                    "legal_tokenize.normalize",
                    "TOKENIZE_PATH_MISMATCH",
                    f"expected {expected_tok!r}, got {actual_tok!r}",
                )
            )
        if actual_ing != expected_tok:
            violations.append(
                ParityViolation(
                    idx,
                    vec_id,
                    "law_ingester_pipeline.normalize_text",
                    "INGESTER_PATH_MISMATCH",
                    f"expected {expected_tok!r}, got {actual_ing!r}",
                )
            )

    return violations


def check_index_query_symmetry(
    indexed_text: object,
    query_text: object,
    *,
    pair_id: str = "pair",
    record_index: int = 0,
    include_tokenize_paths: bool = True,
    allow_zwnj_space_fold_only: bool = False,
) -> list[ParityViolation]:
    """Assert that indexed and query variants map to identical canonical forms.

    When ``allow_zwnj_space_fold_only=True``, ``persian_norm`` is allowed to preserve
    intra-word ZWNJ while ``legal_tokenize`` / ``law_ingester_pipeline`` and sparse
    token indices MUST match identically (models OCR-split compounds like ``می شود``
    vs ``می‌شود``).
    """
    violations: list[ParityViolation] = []
    idx_norm = normalize_persian_search(indexed_text)
    qry_norm = normalize_persian_search(query_text)

    if allow_zwnj_space_fold_only:
        idx_folded = re.sub(r"\s+", " ", idx_norm.replace("\u200c", " ")).strip()
        qry_folded = re.sub(r"\s+", " ", qry_norm.replace("\u200c", " ")).strip()
        if idx_folded != qry_folded:
            violations.append(
                ParityViolation(
                    record_index,
                    pair_id,
                    "persian_norm.normalize_persian_search",
                    "INDEX_QUERY_ASYMMETRY",
                    f"folded indexed {idx_folded!r} != query {qry_folded!r}",
                )
            )
    elif idx_norm.encode("utf-8") != qry_norm.encode("utf-8"):
        violations.append(
            ParityViolation(
                record_index,
                pair_id,
                "persian_norm.normalize_persian_search",
                "INDEX_QUERY_ASYMMETRY",
                f"indexed {idx_norm!r} != query {qry_norm!r}",
            )
        )

    for label, val in (("indexed", idx_norm), ("query", qry_norm)):
        for code in detect_unnormalized_issues(val, allow_internal_zwnj=True):
            violations.append(
                ParityViolation(
                    record_index,
                    pair_id,
                    f"persian_norm.{label}",
                    code,
                    f"{label} normalised output still triggered {code}",
                )
            )

    if include_tokenize_paths:
        legal_tokenize, law_ingester_pipeline = _load_tokenize_and_ingester()
        tok_idx = legal_tokenize.normalize(indexed_text)
        tok_qry = legal_tokenize.normalize(query_text)
        ing_idx = law_ingester_pipeline.normalize_text(indexed_text)
        if tok_idx != tok_qry:
            violations.append(
                ParityViolation(
                    record_index,
                    pair_id,
                    "legal_tokenize.normalize",
                    "TOKENIZE_INDEX_QUERY_ASYMMETRY",
                    f"indexed {tok_idx!r} != query {tok_qry!r}",
                )
            )
        if ing_idx != tok_qry:
            violations.append(
                ParityViolation(
                    record_index,
                    pair_id,
                    "law_ingester_pipeline.normalize_text",
                    "INGESTER_QUERY_ASYMMETRY",
                    f"ingester {ing_idx!r} != query {tok_qry!r}",
                )
            )
        doc_ids, _doc_vals = legal_tokenize.sparse_vector(indexed_text)
        qry_ids, _qry_vals = legal_tokenize.query_sparse_vector(query_text)
        if doc_ids != qry_ids:
            violations.append(
                ParityViolation(
                    record_index,
                    pair_id,
                    "legal_tokenize.sparse_vector",
                    "SPARSE_INDEX_ASYMMETRY",
                    f"doc sparse indices {doc_ids!r} != query indices {qry_ids!r}",
                )
            )

    return violations


def _record_identifier(record: Mapping[str, Any], index: int) -> str:
    for key in ("id", "point_id", "unit_urn", "chunk_id", "node_id"):
        val = record.get(key)
        if val is not None and str(val).strip():
            return str(val)
    return f"row-{index}"


def _extract_source_text(record: Mapping[str, Any]) -> str | None:
    for key in RAW_SOURCE_FIELDS:
        val = record.get(key)
        if isinstance(val, str):
            return val
    return None


def audit_corpus_record(
    record: object,
    *,
    record_index: int = 0,
    require_text_search_norm: bool = True,
) -> list[ParityViolation]:
    """Audit a single staged corpus chunk dict (or Qdrant payload dict) for norm parity."""
    if not isinstance(record, Mapping):
        return [
            ParityViolation(
                record_index,
                f"row-{record_index}",
                "<record>",
                "NON_OBJECT_RECORD",
                f"expected JSON object, got {type(record).__name__}",
            )
        ]

    # Support Qdrant-style wrapper records with nested "payload" dict.
    payload = record.get("payload")
    effective: Mapping[str, Any] = payload if isinstance(payload, Mapping) else record
    rec_id = _record_identifier(record, record_index)
    if rec_id == f"row-{record_index}" and effective is not record:
        rec_id = _record_identifier(effective, record_index)

    violations: list[ParityViolation] = []
    source_text = _extract_source_text(effective)

    norm_val = effective.get("text_search_norm")
    if norm_val is None:
        if require_text_search_norm and source_text is not None:
            violations.append(
                ParityViolation(
                    record_index,
                    rec_id,
                    "text_search_norm",
                    "MISSING_TEXT_SEARCH_NORM",
                    "record has source text without pre-normalised text_search_norm",
                )
            )
    elif not isinstance(norm_val, str):
        violations.append(
            ParityViolation(
                record_index,
                rec_id,
                "text_search_norm",
                "INVALID_FIELD_TYPE",
                f"expected str, got {type(norm_val).__name__}",
            )
        )
    else:
        for code in detect_unnormalized_issues(norm_val, allow_internal_zwnj=True):
            violations.append(
                ParityViolation(
                    record_index,
                    rec_id,
                    "text_search_norm",
                    code,
                    f"indexed text_search_norm contains {code}",
                )
            )
        expected_norm = normalize_persian_search(norm_val)
        if norm_val != expected_norm:
            violations.append(
                ParityViolation(
                    record_index,
                    rec_id,
                    "text_search_norm",
                    "NOT_IDEMPOTENT",
                    "text_search_norm is not in canonical fixed-point form",
                )
            )
        if source_text is not None:
            source_norm = normalize_persian_search(source_text)
            if norm_val != source_norm:
                violations.append(
                    ParityViolation(
                        record_index,
                        rec_id,
                        "text_search_norm",
                        "SOURCE_NORM_DRIFT",
                        "text_search_norm diverges from normalize_persian_search(source_text)",
                    )
                )

    for num_field in ARTICLE_NUMBER_FIELDS:
        if num_field not in effective or effective[num_field] is None:
            continue
        raw_num = effective[num_field]
        if isinstance(raw_num, str):
            issues = detect_unnormalized_issues(raw_num, allow_internal_zwnj=False)
            for code in issues:
                violations.append(
                    ParityViolation(
                        record_index,
                        rec_id,
                        num_field,
                        code,
                        f"indexed article number {raw_num!r} contains {code}",
                    )
                )
            if raw_num != normalize_persian_search(raw_num):
                violations.append(
                    ParityViolation(
                        record_index,
                        rec_id,
                        num_field,
                        "ARTICLE_NUMBER_NOT_NORMALIZED",
                        f"article number {raw_num!r} differs from canonical form",
                    )
                )

    for raw_key, norm_key in ARTICLE_KEY_PAIRS:
        if norm_key not in effective or effective[norm_key] is None:
            continue
        norm_key_val = effective[norm_key]
        if not isinstance(norm_key_val, str):
            violations.append(
                ParityViolation(
                    record_index,
                    rec_id,
                    norm_key,
                    "INVALID_FIELD_TYPE",
                    f"expected str, got {type(norm_key_val).__name__}",
                )
            )
            continue
        for code in detect_unnormalized_issues(norm_key_val, allow_internal_zwnj=True):
            violations.append(
                ParityViolation(
                    record_index,
                    rec_id,
                    norm_key,
                    code,
                    f"indexed key {norm_key} contains {code}",
                )
            )
        if raw_key in effective and isinstance(effective[raw_key], str):
            expected_key = normalize_persian_search(effective[raw_key])
            if norm_key_val != expected_key:
                violations.append(
                    ParityViolation(
                        record_index,
                        rec_id,
                        norm_key,
                        "KEY_NORM_DRIFT",
                        f"{norm_key} diverges from normalize_persian_search({raw_key})",
                    )
                )

    return violations


def audit_jsonl_corpus(
    jsonl_path: Path,
    *,
    max_records: int | None = None,
    require_text_search_norm: bool = True,
) -> ParityAuditReport:
    """Stream-audit a JSONL corpus file strictly read-only. Fails closed on missing file."""
    target = Path(jsonl_path)
    if not target.is_file():
        raise FileNotFoundError(f"JSONL corpus file not found: {target}")
    if max_records is not None and max_records <= 0:
        raise ValueError("max_records must be a positive integer")

    total = 0
    checked = 0
    invalid_json = 0
    violations: list[ParityViolation] = []

    with target.open("r", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            total += 1
            if max_records is not None and total > max_records:
                total -= 1
                break
            try:
                record = json.loads(stripped)
            except json.JSONDecodeError as exc:
                invalid_json += 1
                violations.append(
                    ParityViolation(
                        line_no,
                        f"line-{line_no}",
                        "<line>",
                        "INVALID_JSON",
                        f"malformed JSONL line: {exc.msg}",
                    )
                )
                continue
            checked += 1
            violations.extend(
                audit_corpus_record(
                    record,
                    record_index=line_no,
                    require_text_search_norm=require_text_search_norm,
                )
            )

    return ParityAuditReport(
        total_records=total,
        checked_records=checked,
        invalid_json_lines=invalid_json,
        violations=tuple(violations),
        passed=(invalid_json == 0 and len(violations) == 0),
    )


def scan_normalizer_bypass_sites(
    root: Path,
    rel_paths: Sequence[str] | None = None,
) -> list[NormalizerPathFinding]:
    """Read-only AST scan reporting which modules import shared ``persian_norm`` vs local helpers."""
    base = Path(root)
    paths = DEFAULT_AUDIT_SCAN_PATHS if rel_paths is None else rel_paths
    findings: list[NormalizerPathFinding] = []

    for rel in paths:
        full = base / rel
        if not full.is_file():
            findings.append(
                NormalizerPathFinding(
                    path=rel,
                    exists=False,
                    uses_shared_persian_norm=False,
                    uses_shared_legal_tokenize=False,
                    has_local_normalizer=False,
                    matched_symbols=(),
                )
            )
            continue

        source = full.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=rel)
        uses_persian_norm = False
        uses_legal_tokenize = False
        symbols: list[str] = []

        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                if "persian_norm" in mod:
                    uses_persian_norm = True
                if "legal_tokenize" in mod or any(a.name == "legal_tokenize" for a in node.names):
                    uses_legal_tokenize = True
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    if "persian_norm" in alias.name:
                        uses_persian_norm = True
                    if "legal_tokenize" in alias.name:
                        uses_legal_tokenize = True
            elif isinstance(node, ast.FunctionDef) and node.name in _LOCAL_NORMALIZER_FUNC_NAMES:
                symbols.append(f"def {node.name}")
            elif isinstance(node, ast.Assign):
                for tgt in node.targets:
                    if isinstance(tgt, ast.Name) and tgt.id in _LOCAL_NORMALIZER_TABLE_NAMES:
                        symbols.append(tgt.id)

        is_canonical = rel.endswith("persian_norm.py")
        unique_symbols = tuple(sorted(set(symbols)))
        has_local = bool(unique_symbols) and not is_canonical
        findings.append(
            NormalizerPathFinding(
                path=rel,
                exists=True,
                uses_shared_persian_norm=uses_persian_norm or is_canonical,
                uses_shared_legal_tokenize=uses_legal_tokenize,
                has_local_normalizer=has_local,
                matched_symbols=unique_symbols,
            )
        )

    return findings


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Persian normalisation index/query parity audit and gate (#1393)."
    )
    parser.add_argument(
        "--check-golden",
        action="store_true",
        help="Verify parity against the shared #1758 golden JSON vectors.",
    )
    parser.add_argument(
        "--golden-path",
        type=Path,
        default=None,
        help="Optional override path for golden JSON vectors fixture.",
    )
    parser.add_argument(
        "--jsonl",
        type=Path,
        default=None,
        help="Read-only JSONL corpus file to audit for unnormalised indexed keys.",
    )
    parser.add_argument(
        "--max-records",
        type=int,
        default=None,
        help="Optional maximum number of JSONL records to inspect.",
    )
    parser.add_argument(
        "--allow-missing-norm",
        action="store_true",
        help="Do not fail when legacy records omit text_search_norm (still validates present fields).",
    )
    parser.add_argument(
        "--scan-root",
        type=Path,
        default=None,
        help="Repository root to AST-scan for scripts bypassing shared persian_norm.",
    )
    parser.add_argument(
        "--report-json",
        type=Path,
        default=None,
        help="Optional output path for structured JSON audit report (outside ./data/).",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    if not args.check_golden and args.jsonl is None and args.scan_root is None:
        parser.error("specify at least one of --check-golden, --jsonl, or --scan-root")

    output: dict[str, Any] = {}
    failed = False

    try:
        if args.check_golden:
            golden_violations = verify_golden_vector_parity(args.golden_path)
            output["golden"] = {
                "passed": len(golden_violations) == 0,
                "violation_count": len(golden_violations),
                "violations": [asdict(v) for v in golden_violations],
            }
            if golden_violations:
                failed = True

        if args.jsonl is not None:
            report = audit_jsonl_corpus(
                args.jsonl,
                max_records=args.max_records,
                require_text_search_norm=not args.allow_missing_norm,
            )
            output["jsonl"] = report.to_dict()
            if not report.passed:
                failed = True

        if args.scan_root is not None:
            findings = scan_normalizer_bypass_sites(args.scan_root)
            bypasses = [
                f.path
                for f in findings
                if f.exists
                and f.has_local_normalizer
                and not f.uses_shared_persian_norm
                and not f.uses_shared_legal_tokenize
            ]
            output["normalizer_scan"] = {
                "total_scanned": len(findings),
                "bypass_count": len(bypasses),
                "bypasses": bypasses,
                "findings": [f.to_dict() for f in findings],
            }
    except (FileNotFoundError, ValueError, json.JSONDecodeError, SyntaxError) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

    payload = json.dumps(output, ensure_ascii=False, indent=2)
    if args.report_json is not None:
        args.report_json.write_text(payload + "\n", encoding="utf-8")
    print(payload)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
