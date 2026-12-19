"""Offline unit tests for R47 Pillar 3 three-head BGE-M3 ONNX INT8 exporter.

All heavy ML libraries are replaced with lightweight in-memory stubs loaded
inside fixtures/tests (no module-level side effects or ML imports — Lesson 33).
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
import types
from pathlib import Path
from typing import Any

import pytest

VALID_REV = "5617a9f61b028005a4858fdac845db406aefb181"
SCRIPT_PATH = Path(__file__).resolve().with_name("export_three_head_bge_m3_int8.py")


def _load_exporter_module() -> Any:
    spec = importlib.util.spec_from_file_location("export_three_head_bge_m3_int8", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


class _FakeTensor:
    """Minimal 3D/2D sliceable tensor stub for offline ColBERT [CLS] slice assertions."""

    def __init__(self, data: list[Any]) -> None:
        self.data = data

    def __getitem__(self, key: Any) -> Any:
        if isinstance(key, tuple) and len(key) == 3:
            b_sel, s_sel, d_sel = key
            rows = self.data[b_sel] if isinstance(b_sel, slice) else [self.data[b_sel]]
            out = []
            for row in rows:
                seq_rows = row[s_sel] if isinstance(s_sel, slice) else [row[s_sel]]
                out.append([vec[d_sel] for vec in seq_rows])
            return _FakeTensor(out)
        return self.data[key]

    def __eq__(self, other: object) -> bool:
        if isinstance(other, _FakeTensor):
            return self.data == other.data
        return NotImplemented


def _make_fake_ml_modules(
    recorder: dict[str, Any],
) -> dict[str, types.ModuleType]:
    class _FakeModule:
        def __init__(self) -> None:
            self.is_eval = False

        def eval(self) -> Any:
            self.is_eval = True
            return self

        def __call__(self, *args: Any, **kwargs: Any) -> Any:
            return self.forward(*args, **kwargs)

    fake_torch = types.ModuleType("torch")
    fake_torch.nn = types.SimpleNamespace(Module=_FakeModule)
    fake_torch.long = "int64"
    fake_torch.ones = lambda shape, dtype=None: {"shape": shape, "dtype": dtype}

    def _fake_export(model: Any, args: Any, path: str, **kwargs: Any) -> None:
        recorder["export_model"] = model
        recorder["export_args"] = args
        recorder["export_path"] = path
        recorder["export_kwargs"] = kwargs
        # Execute forward pass once to verify 3-head output & [CLS] slicing.
        recorder["forward_out"] = model(*args)
        Path(path).write_bytes(b"fake-fp32-onnx-bytes")

    fake_torch.onnx = types.SimpleNamespace(export=_fake_export)

    fake_onnx = types.ModuleType("onnx")

    def _fake_load(path: str, load_external_data: bool = True) -> dict[str, Any]:
        recorder["onnx_load"] = {"path": path, "load_external_data": load_external_data}
        return {"model": Path(path).read_bytes()}

    def _fake_save_model(proto: Any, path: str, **kwargs: Any) -> None:
        recorder["onnx_save"] = {"path": path, **kwargs}
        out_path = Path(path)
        data_name = kwargs.get("location")
        if kwargs.get("save_as_external_data") and data_name:
            (out_path.parent / data_name).write_bytes(b"fake-external-tensor-data")

    fake_onnx.load = _fake_load
    fake_onnx.save_model = _fake_save_model

    class _FakeInnerBGEM3:
        def __call__(
            self,
            text_input: dict[str, Any],
            *,
            return_dense: bool = False,
            return_sparse: bool = False,
            return_colbert_vecs: bool = False,
        ) -> dict[str, Any]:
            recorder["inner_flags"] = {
                "return_dense": return_dense,
                "return_sparse": return_sparse,
                "return_colbert_vecs": return_colbert_vecs,
                "keys": sorted(text_input.keys()),
            }
            # Token 0 is [CLS] sentinel [999.0, 999.0]; tokens 1..2 are real token vectors.
            return {
                "dense_vecs": [[0.1, 0.2]],
                "sparse_vecs": [[[0.5], [0.6], [0.7]]],
                "colbert_vecs": _FakeTensor(
                    [[[999.0, 999.0], [1.0, 2.0], [3.0, 4.0]]]
                ),
            }

    class _FakeBGEM3FlagModel:
        def __init__(self, model_name_or_path: str, **kwargs: Any) -> None:
            recorder["flag_init"] = {
                "model_name_or_path": model_name_or_path,
                **kwargs,
            }
            self.model = _FakeInnerBGEM3()

    fake_flag = types.ModuleType("FlagEmbedding")
    fake_flag.BGEM3FlagModel = _FakeBGEM3FlagModel

    class _FakeQuantType:
        QInt8 = "QuantType.QInt8"
        QUInt8 = "QuantType.QUInt8"

    def _fake_quantize_dynamic(**kwargs: Any) -> None:
        recorder["quant_kwargs"] = kwargs
        Path(kwargs["model_output"]).write_bytes(b"fake-int8-onnx-bytes")

    fake_ort = types.ModuleType("onnxruntime")
    fake_ort_quant = types.ModuleType("onnxruntime.quantization")
    fake_ort_quant.QuantType = _FakeQuantType
    fake_ort_quant.quantize_dynamic = _fake_quantize_dynamic
    fake_ort.quantization = fake_ort_quant

    return {
        "torch": fake_torch,
        "onnx": fake_onnx,
        "FlagEmbedding": fake_flag,
        "onnxruntime": fake_ort,
        "onnxruntime.quantization": fake_ort_quant,
    }


def _sha256_bytes(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def test_import_has_no_heavy_ml_imports() -> None:
    heavy = ("torch", "onnx", "FlagEmbedding", "onnxruntime", "huggingface_hub")
    existed_before = {name for name in heavy if name in sys.modules}
    mod = _load_exporter_module()
    assert mod.DEFAULT_REVISION == VALID_REV
    imported_by_mod = {name for name in heavy if name in sys.modules} - existed_before
    assert imported_by_mod == set()


def test_dry_run_default_outputs_plan_without_creating_files(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    mod = _load_exporter_module()
    out_dir = tmp_path / "never-created"
    rc = mod.main(["--revision", VALID_REV, "--out-dir", str(out_dir)])
    assert rc == 0
    assert not out_dir.exists()
    plan = json.loads(capsys.readouterr().out)
    assert plan["mode"] == "dry-run"
    assert plan["model_id"] == "BAAI/bge-m3"
    assert plan["revision"] == VALID_REV
    assert plan["trust_remote_code"] is False
    assert plan["output_names"] == ["dense_vecs", "sparse_vecs", "colbert_vecs"]
    assert plan["colbert_cls_dropped"] is True
    assert plan["quantization"] == {
        "op_types_to_quantize": ["MatMul"],
        "per_channel": True,
        "reduce_range": False,
        "weight_type": "QInt8",
        "use_external_data_format": True,
    }


def test_three_head_export_slices_cls_and_uses_r47_quantization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mod = _load_exporter_module()
    local_model_dir = tmp_path / "local-model"
    local_model_dir.mkdir()
    out_dir = tmp_path / "exported"

    recorder: dict[str, Any] = {}
    for name, fake_mod in _make_fake_ml_modules(recorder).items():
        monkeypatch.setitem(sys.modules, name, fake_mod)

    config = mod.ExportConfig(
        model_id=str(local_model_dir),
        revision=VALID_REV,
        out_dir=out_dir,
        apply=True,
    )
    result = mod.run_export(config)

    # FlagEmbedding initialized fail-closed (no fp16, no trust_remote_code).
    assert recorder["flag_init"]["trust_remote_code"] is False
    assert recorder["flag_init"]["use_fp16"] is False

    # All three heads requested from BGEM3Model.
    assert recorder["inner_flags"] == {
        "return_dense": True,
        "return_sparse": True,
        "return_colbert_vecs": True,
        "keys": ["attention_mask", "input_ids"],
    }

    # [CLS] token at index 0 MUST be dropped from colbert_vecs ([:, 1:, :]).
    dense, sparse, colbert = recorder["forward_out"]
    assert dense == [[0.1, 0.2]]
    assert sparse == [[[0.5], [0.6], [0.7]]]
    assert colbert == _FakeTensor([[[1.0, 2.0], [3.0, 4.0]]])

    # ONNX export emits all 3 head names and saves single external data file.
    assert recorder["export_kwargs"]["output_names"] == [
        "dense_vecs",
        "sparse_vecs",
        "colbert_vecs",
    ]
    assert recorder["onnx_save"]["save_as_external_data"] is True
    assert recorder["onnx_save"]["all_tensors_to_one_file"] is True
    assert recorder["onnx_save"]["location"] == "bge_m3.onnx_data"

    # Dynamic INT8 quantization strictly follows R47 Stage-2 parameters.
    assert recorder["quant_kwargs"] == {
        "model_input": str(out_dir / "bge_m3.onnx"),
        "model_output": str(out_dir / "bge_m3_int8.onnx"),
        "op_types_to_quantize": ["MatMul"],
        "per_channel": True,
        "reduce_range": False,
        "weight_type": "QuantType.QInt8",
        "use_external_data_format": True,
    }

    # Manifest exists, verifies cleanly, and records exact SHA-256 + size_bytes.
    manifest_path = Path(result["manifest_path"])
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert manifest["revision"] == VALID_REV
    assert manifest["trust_remote_code"] is False
    assert manifest["colbert_cls_dropped"] is True
    assert set(manifest["files"].keys()) == {
        "bge_m3.onnx",
        "bge_m3.onnx_data",
        "bge_m3_int8.onnx",
    }
    for rel, sha in manifest["files"].items():
        raw = (out_dir / rel).read_bytes()
        assert sha == _sha256_bytes(raw)
        assert manifest["file_details"][rel] == {
            "sha256": _sha256_bytes(raw),
            "size_bytes": len(raw),
        }

    report = mod.verify_model_manifest(out_dir)
    assert report["status"] == "verified"
    assert report["verified_files"] == 3


@pytest.mark.parametrize(
    "bad_rev",
    [
        "",
        "main",
        "5617a9f61b028005a4858fdac845db406aefb18",  # 39 chars
        "5617a9f61b028005a4858fdac845db406aefb1811",  # 41 chars
        "5617A9F61B028005A4858FDAC845DB406AEFB181",  # uppercase hex
        "5617a9f61b028005a4858fdac845db406aefb18g",  # non-hex
    ],
)
def test_invalid_revision_rejected(bad_rev: str) -> None:
    mod = _load_exporter_module()
    with pytest.raises(mod.ExportPolicyError, match="invalid revision"):
        mod.validate_revision(bad_rev)


def test_rejected_unlicensed_model_source() -> None:
    mod = _load_exporter_module()
    with pytest.raises(mod.ExportPolicyError, match="rejected model source"):
        mod.validate_model_id("yuniko-software/bge-m3-onnx")


@pytest.mark.parametrize("ext", ["bin", "pkl", "pt", "pth", "py"])
def test_forbidden_extensions_rejected_in_manifest_build(
    tmp_path: Path, ext: str
) -> None:
    mod = _load_exporter_module()
    (tmp_path / "bge_m3.onnx").write_bytes(b"ok-onnx")
    (tmp_path / f"weights.{ext}").write_bytes(b"unsafe")
    with pytest.raises(mod.ExportPolicyError, match="forbidden file extension"):
        mod.build_model_manifest(
            tmp_path,
            model_id="BAAI/bge-m3",
            revision=VALID_REV,
        )


def test_trust_remote_code_rejected_everywhere(tmp_path: Path) -> None:
    mod = _load_exporter_module()
    assert mod.main(["--trust-remote-code", "--revision", VALID_REV]) == 2

    with pytest.raises(mod.ExportPolicyError, match="trust_remote_code"):
        mod.validate_trust_remote_code(True)

    (tmp_path / "bge_m3.onnx").write_bytes(b"ok-onnx")
    (tmp_path / "config.json").write_text(
        json.dumps({"auto_map": {"trust_remote_code": True}}),
        encoding="utf-8",
    )
    with pytest.raises(mod.ExportPolicyError, match="trust_remote_code"):
        mod.build_model_manifest(
            tmp_path,
            model_id="BAAI/bge-m3",
            revision=VALID_REV,
        )


def test_verify_model_manifest_detects_tampering(tmp_path: Path) -> None:
    mod = _load_exporter_module()
    onnx_path = tmp_path / "bge_m3.onnx"
    data_path = tmp_path / "bge_m3.onnx_data"
    onnx_path.write_bytes(b"original-onnx")
    data_path.write_bytes(b"original-data")

    mod.write_model_manifest(
        tmp_path,
        model_id="BAAI/bge-m3",
        revision=VALID_REV,
    )
    assert mod.verify_model_manifest(tmp_path)["status"] == "verified"

    data_path.write_bytes(b"tampered-data")
    with pytest.raises(mod.ExportPolicyError, match="sha256 mismatch"):
        mod.verify_model_manifest(tmp_path)


def test_build_manifest_accepts_safetensors_and_rejects_symlink(
    tmp_path: Path,
) -> None:
    mod = _load_exporter_module()
    model_dir = tmp_path / "model"
    model_dir.mkdir()
    (model_dir / "model.safetensors").write_bytes(b"safe-weights")
    manifest = mod.build_model_manifest(
        model_dir,
        model_id="BAAI/bge-m3",
        revision=VALID_REV,
    )
    assert "model.safetensors" in manifest["files"]

    outside = tmp_path / "outside.onnx"
    outside.write_bytes(b"outside")
    (model_dir / "link.onnx").symlink_to(outside)
    with pytest.raises(mod.ExportPolicyError, match="symlink"):
        mod.build_model_manifest(
            model_dir,
            model_id="BAAI/bge-m3",
            revision=VALID_REV,
        )
