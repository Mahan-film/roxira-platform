#!/usr/bin/env python3
"""R47 Pillar 3: Three-head BAAI/bge-m3 -> ONNX INT8 exporter & manifest generator.

Architectural and license compliance (R47 Stage-2 Verification, 2026-12-19):
- REJECTS ``yuniko-software/bge-m3-onnx`` (no verified LICENSE file).
- REJECTS ``optimum-cli export onnx`` (exports XLM-RoBERTa backbone only,
  dropping ``sparse_vecs`` and ``colbert_vecs`` heads).
- USES a custom ``ThreeHeadBGEM3`` ``torch.onnx.export`` wrapper over
  ``FlagEmbedding.BGEM3FlagModel`` (MIT) + ``BAAI/bge-m3`` (MIT), emitting
  ``("dense_vecs", "sparse_vecs", "colbert_vecs")`` with ``[CLS]`` dropped
  from ``colbert_vecs`` via ``out["colbert_vecs"][:, 1:, :]``.
- SAVES external tensor data to ``bge_m3.onnx_data`` and quantizes dynamically
  with ``op_types_to_quantize=["MatMul"]``, ``per_channel=True``,
  ``reduce_range=False``, ``weight_type=QuantType.QInt8``,
  ``use_external_data_format=True``.
- WRITES ``model_manifest.json`` compatible with
  ``crates/roxira-embed/src/supply_chain.rs`` (#1836): 40-char lowercase git
  ``revision``, ``trust_remote_code: false``, relative ``.onnx`` /
  ``.onnx_data`` / ``.safetensors`` / ``.json`` entries with SHA-256 digests
  (and ``size_bytes`` in ``file_details``), rejecting ``.bin``/``.pkl``/``.pt``
  and all other pickle/code-execution extensions.

Heavy ML libraries (``torch``, ``onnx``, ``FlagEmbedding``, ``onnxruntime``,
``huggingface_hub``) are lazy-imported strictly inside the ``--apply`` execution
functions so importing this module or running ``--dry-run`` has zero side
effects or ML dependencies.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import re
import sys
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# model-ok: BAAI/bge-m3 is the MIT-licensed open-source embedding model specified by R47 Pillar 3.
DEFAULT_MODEL_ID = "BAAI/bge-m3"
DEFAULT_REVISION = "5617a9f61b028005a4858fdac845db406aefb181"
DEFAULT_OUT_DIR = Path("artifacts/bge-m3-onnx-int8")
DEFAULT_OPSET = 17

INPUT_NAMES: tuple[str, ...] = ("input_ids", "attention_mask")
OUTPUT_NAMES: tuple[str, ...] = ("dense_vecs", "sparse_vecs", "colbert_vecs")

FP32_ONNX_NAME = "bge_m3.onnx"
FP32_DATA_NAME = "bge_m3.onnx_data"
INT8_ONNX_NAME = "bge_m3_int8.onnx"
INT8_DATA_NAME = "bge_m3_int8.onnx_data"
MANIFEST_FILENAME = "model_manifest.json"

QUANT_OP_TYPES: tuple[str, ...] = ("MatMul",)
QUANT_PER_CHANNEL = True
QUANT_REDUCE_RANGE = False
QUANT_WEIGHT_TYPE_NAME = "QInt8"
QUANT_USE_EXTERNAL_DATA_FORMAT = True

# Mirror crates/roxira-embed/src/supply_chain.rs (#1836) forbidden list.
FORBIDDEN_EXTENSIONS: frozenset[str] = frozenset(
    {
        "bin",
        "pt",
        "pth",
        "pkl",
        "pickle",
        "ckpt",
        "joblib",
        "py",
        "pyc",
        "pyo",
        "so",
        "dylib",
        "dll",
        "sh",
        "exe",
    }
)
ALLOWED_WEIGHT_EXTENSIONS: frozenset[str] = frozenset({"onnx", "onnx_data", "safetensors"})
ALLOWED_METADATA_EXTENSIONS: frozenset[str] = frozenset({"json"})
ALLOWED_EXTENSIONS: frozenset[str] = ALLOWED_WEIGHT_EXTENSIONS | ALLOWED_METADATA_EXTENSIONS

REJECTED_SOURCES: frozenset[str] = frozenset({"yuniko-software/bge-m3-onnx"})

MAX_MANIFEST_BYTES = 1024 * 1024
MAX_CONFIG_JSON_BYTES = 16 * 1024 * 1024
SHA256_CHUNK_BYTES = 64 * 1024

SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

SBOM_ATTRIBUTION: dict[str, Any] = {
    "model": "BAAI/bge-m3 (MIT)",
    "wrapper_source": "FlagOpen/FlagEmbedding (MIT)",
    "runtime": "onnxruntime (MIT)",
    "transitive_notices": [
        "Eigen (MPL-2.0 weak copyleft source-location notice)",
        "ONNX (Apache-2.0 NOTICE)",
    ],
    "rejected_sources": [
        "yuniko-software/bge-m3-onnx (no verified LICENSE file)",
        "optimum-cli export onnx (drops sparse_vecs and colbert_vecs heads)",
    ],
}


class ExportPolicyError(ValueError):
    """Raised when an export or manifest request violates R47 supply-chain policy."""


@dataclass(frozen=True)
class ExportConfig:
    model_id: str
    revision: str
    out_dir: Path
    opset: int = DEFAULT_OPSET
    apply: bool = False
    trust_remote_code: bool = False
    external_data_name: str = FP32_DATA_NAME
    fp32_onnx_name: str = FP32_ONNX_NAME
    int8_onnx_name: str = INT8_ONNX_NAME
    manifest_name: str = MANIFEST_FILENAME


def validate_model_id(model_id: str) -> str:
    """Validate model_id and fail closed on rejected/unlicensed sources."""
    if not isinstance(model_id, str) or not model_id.strip():
        raise ExportPolicyError("model_id must be a non-empty string")
    normalized = model_id.strip()
    if normalized.lower() in REJECTED_SOURCES:
        raise ExportPolicyError(
            f"rejected model source '{normalized}': R47 forbids unlicensed repositories"
        )
    return normalized


def validate_revision(revision: str) -> str:
    """Validate that revision is strictly a 40-char lowercase hex Git commit SHA."""
    if not isinstance(revision, str) or not SHA40_RE.fullmatch(revision):
        raise ExportPolicyError(
            f"invalid revision {revision!r}: must match ^[0-9a-f]{{40}}$"
        )
    return revision


def validate_trust_remote_code(value: Any) -> bool:
    """Fail closed if trust_remote_code is enabled in any truthy form."""
    if value is False or value is None:
        return False
    if isinstance(value, str) and value.strip().lower() in {"false", "0", ""}:
        return False
    if isinstance(value, int) and not isinstance(value, bool) and value == 0:
        return False
    raise ExportPolicyError("trust_remote_code=true is forbidden")


def _value_enables_trust_remote_code(value: Any) -> bool:
    """Recursively check JSON data for any trust_remote_code truthy flag."""
    if isinstance(value, Mapping):
        for k, v in value.items():
            if isinstance(k, str) and k.lower() == "trust_remote_code":
                if v is True:
                    return True
                if isinstance(v, str) and v.strip().lower() in {"true", "1"}:
                    return True
                if isinstance(v, int) and not isinstance(v, bool) and v == 1:
                    return True
            if _value_enables_trust_remote_code(v):
                return True
        return False
    if isinstance(value, (list, tuple)):
        return any(_value_enables_trust_remote_code(item) for item in value)
    return False


def _lowercase_extension(rel_path: str) -> str:
    ext = Path(rel_path).suffix.lstrip(".")
    return ext.lower()


def validate_relative_path(raw: str) -> Path:
    """Ensure a manifest entry path is strictly relative with no traversal."""
    if not isinstance(raw, str) or not raw:
        raise ExportPolicyError("manifest entry path must be a non-empty string")
    if "\\" in raw or "\0" in raw:
        raise ExportPolicyError(f"unsafe path {raw!r}: contains backslash or null byte")
    path = Path(raw)
    if path.is_absolute():
        raise ExportPolicyError(f"unsafe path {raw!r}: absolute paths are forbidden")
    parts = raw.split("/")
    for part in parts:
        if part in {"", ".", ".."}:
            raise ExportPolicyError(
                f"unsafe path {raw!r}: empty, '.', or '..' segment is forbidden"
            )
    return path


def validate_artifact_extension(rel_path: str) -> str:
    """Enforce allowed extensions and explicitly reject pickle/binary code artifacts."""
    ext = _lowercase_extension(rel_path)
    if ext in FORBIDDEN_EXTENSIONS:
        raise ExportPolicyError(
            f"forbidden file extension '.{ext}' at '{rel_path}'"
        )
    if ext not in ALLOWED_EXTENSIONS:
        raise ExportPolicyError(
            f"unsupported file extension '.{ext}' at '{rel_path}' "
            "(allowed: .onnx, .onnx_data, .safetensors, .json)"
        )
    return ext


def _inspect_json_trust_remote_code(path: Path, display: str) -> None:
    if path.is_symlink():
        raise ExportPolicyError(f"symlink traversal is forbidden at '{display}'")
    size = path.stat().st_size
    if size > MAX_CONFIG_JSON_BYTES:
        raise ExportPolicyError(
            f"config json '{display}' exceeds {MAX_CONFIG_JSON_BYTES} bytes limit"
        )
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ExportPolicyError(f"invalid config json at '{display}': {exc}") from exc
    if _value_enables_trust_remote_code(parsed):
        raise ExportPolicyError(f"trust_remote_code=true is forbidden (found in '{display}')")


def compute_sha256_and_size(path: Path) -> tuple[str, int]:
    """Stream a regular, non-symlink file and return ``(sha256_hex, size_bytes)``."""
    if path.is_symlink():
        raise ExportPolicyError(f"symlink traversal is forbidden at '{path}'")
    if not path.is_file():
        raise ExportPolicyError(f"expected regular file at '{path}'")
    digest = hashlib.sha256()
    total = 0
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(SHA256_CHUNK_BYTES)
            if not chunk:
                break
            digest.update(chunk)
            total += len(chunk)
    return digest.hexdigest(), total


def build_export_plan(config: ExportConfig) -> dict[str, Any]:
    """Return a validated, side-effect-free description of the export operation."""
    model_id = validate_model_id(config.model_id)
    revision = validate_revision(config.revision)
    validate_trust_remote_code(config.trust_remote_code)
    if config.opset < 14:
        raise ExportPolicyError(f"opset must be >= 14, got {config.opset}")
    validate_relative_path(config.fp32_onnx_name)
    validate_relative_path(config.external_data_name)
    validate_relative_path(config.int8_onnx_name)
    validate_relative_path(config.manifest_name)
    return {
        "mode": "apply" if config.apply else "dry-run",
        "model_id": model_id,
        "revision": revision,
        "trust_remote_code": False,
        "out_dir": str(config.out_dir),
        "opset_version": config.opset,
        "input_names": list(INPUT_NAMES),
        "output_names": list(OUTPUT_NAMES),
        "colbert_slice": "out['colbert_vecs'][:, 1:, :]",
        "colbert_cls_dropped": True,
        "artifacts": {
            "fp32_onnx": config.fp32_onnx_name,
            "fp32_external_data": config.external_data_name,
            "int8_onnx": config.int8_onnx_name,
            "manifest": config.manifest_name,
        },
        "external_data": {
            "save_as_external_data": True,
            "all_tensors_to_one_file": True,
            "location": config.external_data_name,
        },
        "quantization": {
            "op_types_to_quantize": list(QUANT_OP_TYPES),
            "per_channel": QUANT_PER_CHANNEL,
            "reduce_range": QUANT_REDUCE_RANGE,
            "weight_type": QUANT_WEIGHT_TYPE_NAME,
            "use_external_data_format": QUANT_USE_EXTERNAL_DATA_FORMAT,
        },
        "attribution": SBOM_ATTRIBUTION,
    }


def make_three_head_wrapper(torch_mod: Any, bgem3_model: Any) -> Any:
    """Create the R47 ``ThreeHeadBGEM3`` nn.Module wrapper over FlagEmbedding's model.

    Slices ``out["colbert_vecs"][:, 1:, :]`` to drop the leading ``[CLS]`` token
    at sequence index 0, returning ``(dense_vecs, sparse_vecs, colbert_vecs)``.
    """

    class ThreeHeadBGEM3(torch_mod.nn.Module):
        def __init__(self, inner_model: Any) -> None:
            super().__init__()
            self.inner_model = inner_model

        def forward(self, input_ids: Any, attention_mask: Any) -> tuple[Any, Any, Any]:
            text_input = {
                "input_ids": input_ids,
                "attention_mask": attention_mask,
            }
            out = self.inner_model(
                text_input,
                return_dense=True,
                return_sparse=True,
                return_colbert_vecs=True,
            )
            dense_vecs = out["dense_vecs"]
            sparse_vecs = out["sparse_vecs"]
            colbert_vecs = out["colbert_vecs"][:, 1:, :]
            return dense_vecs, sparse_vecs, colbert_vecs

    inner = getattr(bgem3_model, "model", bgem3_model)
    wrapper = ThreeHeadBGEM3(inner)
    if hasattr(wrapper, "eval"):
        wrapper.eval()
    return wrapper


def _resolve_model_source(model_id: str, revision: str) -> str:
    """Return local dir as-is, or download pinned revision via huggingface_hub."""
    local_path = Path(model_id)
    if local_path.exists():
        return str(local_path)
    from huggingface_hub import snapshot_download  # type: ignore

    return str(
        snapshot_download(
            repo_id=model_id,
            revision=revision,
            ignore_patterns=[f"*.{ext}" for ext in sorted(FORBIDDEN_EXTENSIONS)],
        )
    )


def export_three_head_fp32(
    *,
    model_id: str,
    revision: str,
    out_dir: Path,
    opset: int = DEFAULT_OPSET,
    fp32_onnx_name: str = FP32_ONNX_NAME,
    external_data_name: str = FP32_DATA_NAME,
    trust_remote_code: bool = False,
) -> Path:
    """Export ``BAAI/bge-m3`` 3-head graph to FP32 ONNX with external tensor data.

    All heavy ML dependencies are imported lazily inside this function.
    """
    model_id = validate_model_id(model_id)
    revision = validate_revision(revision)
    validate_trust_remote_code(trust_remote_code)
    validate_relative_path(fp32_onnx_name)
    validate_relative_path(external_data_name)

    import onnx  # type: ignore
    import torch  # type: ignore
    from FlagEmbedding import BGEM3FlagModel  # type: ignore

    out_dir.mkdir(parents=True, exist_ok=True)
    model_source = _resolve_model_source(model_id, revision)
    flag_model = BGEM3FlagModel(
        model_source,
        use_fp16=False,
        trust_remote_code=False,
    )
    wrapper = make_three_head_wrapper(torch, flag_model)

    dummy_input_ids = torch.ones((1, 8), dtype=torch.long)
    dummy_attention_mask = torch.ones((1, 8), dtype=torch.long)

    fp32_path = out_dir / fp32_onnx_name
    torch.onnx.export(
        wrapper,
        (dummy_input_ids, dummy_attention_mask),
        str(fp32_path),
        input_names=list(INPUT_NAMES),
        output_names=list(OUTPUT_NAMES),
        dynamic_axes={
            "input_ids": {0: "batch", 1: "seq"},
            "attention_mask": {0: "batch", 1: "seq"},
            "dense_vecs": {0: "batch"},
            "sparse_vecs": {0: "batch", 1: "seq"},
            "colbert_vecs": {0: "batch", 1: "seq_minus_cls"},
        },
        opset_version=opset,
        do_constant_folding=True,
    )

    proto = onnx.load(str(fp32_path), load_external_data=True)
    onnx.save_model(
        proto,
        str(fp32_path),
        save_as_external_data=True,
        all_tensors_to_one_file=True,
        location=external_data_name,
        size_threshold=1024,
        convert_attribute=False,
    )
    return fp32_path


def quantize_three_head_int8(
    fp32_path: Path,
    int8_path: Path,
) -> Path:
    """Dynamically quantize MatMul operators to per-channel INT8 with external data."""
    from onnxruntime.quantization import QuantType, quantize_dynamic  # type: ignore

    quantize_dynamic(
        model_input=str(fp32_path),
        model_output=str(int8_path),
        op_types_to_quantize=list(QUANT_OP_TYPES),
        per_channel=QUANT_PER_CHANNEL,
        reduce_range=QUANT_REDUCE_RANGE,
        weight_type=QuantType.QInt8,
        use_external_data_format=QUANT_USE_EXTERNAL_DATA_FORMAT,
    )
    return int8_path


def build_model_manifest(
    model_dir: Path,
    *,
    model_id: str,
    revision: str,
    trust_remote_code: bool = False,
    manifest_name: str = MANIFEST_FILENAME,
) -> dict[str, Any]:
    """Audit ``model_dir`` and construct a supply-chain-verified ``model_manifest.json``.

    Compatible with ``crates/roxira-embed/src/supply_chain.rs`` (#1836):
    - ``files`` maps relative path -> 64-char lowercase SHA-256 hex digest.
    - ``file_details`` additionally provides ``{"sha256", "size_bytes"}`` per entry.
    - Fails closed on forbidden extensions, symlinks, unsafe paths, or
      ``trust_remote_code: true``.
    """
    model_id = validate_model_id(model_id)
    revision = validate_revision(revision)
    validate_trust_remote_code(trust_remote_code)
    validate_relative_path(manifest_name)

    if model_dir.is_symlink():
        raise ExportPolicyError(f"symlink traversal is forbidden at '{model_dir}'")
    if not model_dir.is_dir():
        raise ExportPolicyError(f"model directory does not exist: '{model_dir}'")

    root = model_dir.resolve()
    files_map: dict[str, str] = {}
    file_details: dict[str, dict[str, Any]] = {}
    weight_files: list[str] = []

    stack: list[Path] = [root]
    while stack:
        current = stack.pop()
        for entry in sorted(current.iterdir(), key=lambda p: p.name):
            rel = entry.relative_to(root).as_posix()
            if entry.is_symlink():
                raise ExportPolicyError(f"symlink traversal is forbidden at '{rel}'")
            if entry.is_dir():
                stack.append(entry)
                continue
            if rel == manifest_name:
                continue
            validate_relative_path(rel)
            ext = validate_artifact_extension(rel)
            if ext == "json":
                _inspect_json_trust_remote_code(entry, rel)
            sha256_hex, size_bytes = compute_sha256_and_size(entry)
            files_map[rel] = sha256_hex
            file_details[rel] = {
                "sha256": sha256_hex,
                "size_bytes": size_bytes,
            }
            if ext in ALLOWED_WEIGHT_EXTENSIONS:
                weight_files.append(rel)

    if not weight_files:
        raise ExportPolicyError(
            "model directory must contain at least one .onnx, .onnx_data, or .safetensors file"
        )

    sorted_files = {k: files_map[k] for k in sorted(files_map)}
    sorted_details = {k: file_details[k] for k in sorted(file_details)}

    return {
        "schema_version": 1,
        "model_id": model_id,
        "revision": revision,
        "trust_remote_code": False,
        "license": "MIT",
        "exporter": "ThreeHeadBGEM3/torch.onnx.export+onnxruntime.quantize_dynamic",
        "outputs": list(OUTPUT_NAMES),
        "colbert_cls_dropped": True,
        "quantization": {
            "op_types_to_quantize": list(QUANT_OP_TYPES),
            "per_channel": QUANT_PER_CHANNEL,
            "reduce_range": QUANT_REDUCE_RANGE,
            "weight_type": QUANT_WEIGHT_TYPE_NAME,
            "use_external_data_format": QUANT_USE_EXTERNAL_DATA_FORMAT,
        },
        "attribution": SBOM_ATTRIBUTION,
        "files": sorted_files,
        "file_details": sorted_details,
    }


def write_model_manifest(
    model_dir: Path,
    *,
    model_id: str,
    revision: str,
    trust_remote_code: bool = False,
    manifest_name: str = MANIFEST_FILENAME,
) -> Path:
    """Build and write ``model_manifest.json`` inside ``model_dir``."""
    manifest = build_model_manifest(
        model_dir,
        model_id=model_id,
        revision=revision,
        trust_remote_code=trust_remote_code,
        manifest_name=manifest_name,
    )
    manifest_path = model_dir / manifest_name
    manifest_path.write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return manifest_path


def verify_model_manifest(
    model_dir: Path,
    manifest_path: Path | None = None,
) -> dict[str, Any]:
    """Verify ``model_dir`` contents against ``model_manifest.json`` (fail-closed)."""
    target_manifest = manifest_path or (model_dir / MANIFEST_FILENAME)
    if target_manifest.is_symlink():
        raise ExportPolicyError(f"symlink traversal is forbidden at '{target_manifest}'")
    if not target_manifest.is_file():
        raise ExportPolicyError(f"missing manifest file: '{target_manifest}'")
    if target_manifest.stat().st_size > MAX_MANIFEST_BYTES:
        raise ExportPolicyError(f"manifest exceeds {MAX_MANIFEST_BYTES} bytes limit")
    if model_dir.is_symlink() or not model_dir.is_dir():
        raise ExportPolicyError(f"invalid model directory: '{model_dir}'")

    try:
        manifest = json.loads(target_manifest.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ExportPolicyError(f"invalid manifest json: {exc}") from exc

    if _value_enables_trust_remote_code(manifest):
        raise ExportPolicyError("trust_remote_code=true is forbidden in manifest")

    model_id = validate_model_id(manifest.get("model_id", ""))
    revision = validate_revision(manifest.get("revision", ""))
    files = manifest.get("files")
    if not isinstance(files, Mapping) or not files:
        raise ExportPolicyError("manifest 'files' map must be a non-empty object")
    details = manifest.get("file_details")
    if details is not None and not isinstance(details, Mapping):
        raise ExportPolicyError("manifest 'file_details' must be an object when present")

    root = model_dir.resolve()
    manifest_resolved = target_manifest.resolve()

    # Audit directory tree for forbidden files, symlinks, or unsafe JSON configs.
    stack: list[Path] = [root]
    while stack:
        current = stack.pop()
        for entry in sorted(current.iterdir(), key=lambda p: p.name):
            rel = entry.relative_to(root).as_posix()
            if entry.is_symlink():
                raise ExportPolicyError(f"symlink traversal is forbidden at '{rel}'")
            if entry.is_dir():
                stack.append(entry)
                continue
            if entry.resolve() == manifest_resolved:
                continue
            ext = _lowercase_extension(rel)
            if ext in FORBIDDEN_EXTENSIONS:
                raise ExportPolicyError(f"forbidden file extension '.{ext}' at '{rel}'")
            if ext == "json":
                _inspect_json_trust_remote_code(entry, rel)

    weight_files: list[str] = []
    for rel, expected_sha in files.items():
        validate_relative_path(rel)
        ext = validate_artifact_extension(rel)
        if not isinstance(expected_sha, str) or not SHA256_RE.fullmatch(expected_sha):
            raise ExportPolicyError(f"invalid sha256 hex digest for '{rel}'")
        target = root / rel
        if not target.exists():
            raise ExportPolicyError(f"missing required file '{rel}'")
        actual_sha, actual_size = compute_sha256_and_size(target)
        if not hmac.compare_digest(actual_sha, expected_sha):
            raise ExportPolicyError(
                f"sha256 mismatch for '{rel}': expected {expected_sha}, got {actual_sha}"
            )
        if isinstance(details, Mapping) and rel in details:
            entry_detail = details[rel]
            if not isinstance(entry_detail, Mapping):
                raise ExportPolicyError(f"invalid file_details entry for '{rel}'")
            detail_sha = entry_detail.get("sha256")
            detail_size = entry_detail.get("size_bytes")
            if not isinstance(detail_sha, str) or not hmac.compare_digest(detail_sha, actual_sha):
                raise ExportPolicyError(f"file_details sha256 mismatch for '{rel}'")
            if (
                not isinstance(detail_size, int)
                or isinstance(detail_size, bool)
                or detail_size != actual_size
            ):
                raise ExportPolicyError(f"file_details size_bytes mismatch for '{rel}'")
        if ext in ALLOWED_WEIGHT_EXTENSIONS:
            weight_files.append(rel)

    if not weight_files:
        raise ExportPolicyError(
            "manifest must contain at least one .onnx, .onnx_data, or .safetensors weight file"
        )

    return {
        "model_id": model_id,
        "revision": revision,
        "verified_files": len(files),
        "weight_files": weight_files,
        "status": "verified",
    }


def run_export(config: ExportConfig) -> dict[str, Any]:
    """Execute dry-run planning or full FP32 export -> INT8 quantize -> manifest."""
    plan = build_export_plan(config)
    if not config.apply:
        return plan

    fp32_path = export_three_head_fp32(
        model_id=plan["model_id"],
        revision=plan["revision"],
        out_dir=config.out_dir,
        opset=config.opset,
        fp32_onnx_name=config.fp32_onnx_name,
        external_data_name=config.external_data_name,
        trust_remote_code=config.trust_remote_code,
    )
    int8_path = config.out_dir / config.int8_onnx_name
    quantize_three_head_int8(fp32_path, int8_path)
    manifest_path = write_model_manifest(
        config.out_dir,
        model_id=plan["model_id"],
        revision=plan["revision"],
        trust_remote_code=config.trust_remote_code,
        manifest_name=config.manifest_name,
    )
    return {
        **plan,
        "fp32_path": str(fp32_path),
        "int8_path": str(int8_path),
        "manifest_path": str(manifest_path),
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Export 3-head BAAI/bge-m3 to INT8 ONNX with external tensor data "
            "and write a supply-chain-verified model_manifest.json."
        )
    )
    parser.add_argument(
        "--model-id",
        default=DEFAULT_MODEL_ID,
        help=f"Source Hugging Face model id or local path (default: {DEFAULT_MODEL_ID}).",
    )
    parser.add_argument(
        "--revision",
        default=os.environ.get("EMBED_MODEL_REVISION", DEFAULT_REVISION),
        help="Pinned 40-char lowercase hexadecimal Git commit SHA.",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=DEFAULT_OUT_DIR,
        help=f"Output directory for ONNX artifacts and manifest (default: {DEFAULT_OUT_DIR}).",
    )
    parser.add_argument(
        "--opset",
        type=int,
        default=DEFAULT_OPSET,
        help=f"ONNX opset version (default: {DEFAULT_OPSET}).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        default=True,
        help="Validate inputs and print the export plan without running ML export (default).",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        default=False,
        help="Actually run FlagEmbedding -> torch.onnx.export -> quantize_dynamic -> manifest.",
    )
    parser.add_argument(
        "--manifest-only",
        action="store_true",
        default=False,
        help="Only generate model_manifest.json for an existing --out-dir.",
    )
    parser.add_argument(
        "--verify-manifest",
        action="store_true",
        default=False,
        help="Verify existing model_manifest.json inside --out-dir.",
    )
    parser.add_argument(
        "--trust-remote-code",
        action="store_true",
        default=False,
        help="Forbidden by policy; setting this flag always fails closed.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        validate_trust_remote_code(args.trust_remote_code)
        if args.verify_manifest:
            result = verify_model_manifest(args.out_dir)
        elif args.manifest_only:
            manifest_path = write_model_manifest(
                args.out_dir,
                model_id=args.model_id,
                revision=args.revision,
                trust_remote_code=args.trust_remote_code,
            )
            result = {"mode": "manifest-only", "manifest_path": str(manifest_path)}
        else:
            config = ExportConfig(
                model_id=args.model_id,
                revision=args.revision,
                out_dir=args.out_dir,
                opset=args.opset,
                apply=bool(args.apply),
                trust_remote_code=bool(args.trust_remote_code),
            )
            result = run_export(config)
    except ExportPolicyError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
