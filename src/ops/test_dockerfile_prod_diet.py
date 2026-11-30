"""Unit tests verifying API image diet (#1560): Dockerfile.prod, pyproject [ingest], and lazy imports."""

from __future__ import annotations

import ast
import importlib
import sys
import tomllib
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_dockerfile_prod_uses_python_313_and_excludes_heavy_ml_packages():
    text = (ROOT / "Dockerfile.prod").read_text(encoding="utf-8")
    assert "FROM python:3.13-slim AS builder" in text
    assert "\nFROM python:3.13-slim\n" in text
    assert "3.11-slim" not in text

    pip_lines = [line.strip() for line in text.splitlines() if line.strip().startswith("RUN pip install")]
    joined_pip = "\n".join(pip_lines)
    for excluded in ("torch==", "torchvision==", "sentence-transformers==", "pip install docling"):
        assert excluded not in joined_pip, f"unexpected install in Dockerfile.prod: {excluded}"

    assert "lightrag-hku==1.5.7" in joined_pip
    assert "openai==3.22.1" in joined_pip


def test_pyproject_defines_ingest_optional_extra():
    data = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    groups = data["dependency-groups"]
    ingest = {req.split(">=")[0].split("==")[0].strip().lower() for req in groups["ingest"]}
    assert {"docling", "sentence-transformers", "torch", "torchvision"} <= ingest


def _stub_module(name: str, **attrs) -> types.ModuleType:
    mod = types.ModuleType(name)
    for key, val in attrs.items():
        setattr(mod, key, val)
    return mod


def test_offline_embedder_modules_import_without_sentence_transformers_and_fail_clearly(monkeypatch):
    monkeypatch.setenv("POSTGRES_PASSWORD", "test-only-placeholder")
    monkeypatch.setitem(sys.modules, "sentence_transformers", None)
    monkeypatch.setitem(sys.modules, "numpy", _stub_module("numpy", ndarray=object, array=lambda x: x))

    qdrant_models = _stub_module("qdrant_client.models", PointStruct=object)
    qdrant_pkg = _stub_module("qdrant_client", QdrantClient=object, models=qdrant_models)
    monkeypatch.setitem(sys.modules, "qdrant_client", qdrant_pkg)
    monkeypatch.setitem(sys.modules, "qdrant_client.models", qdrant_models)

    targets = [
        ("src/intelligence/memory_engine/embedder.py", "src.intelligence.memory_engine.embedder", "TextEmbedder"),
        (
            "output_apps/smart_judge/src/graphrag/retrievers/vector_retriever.py",
            "output_apps.smart_judge.src.graphrag.retrievers.vector_retriever",
            "VectorRetriever",
        ),
        (
            "output_apps/smart_judge/src/graphrag/legal_vector_indexer.py",
            "output_apps.smart_judge.src.graphrag.legal_vector_indexer",
            "LegalVectorIndexer",
        ),
    ]
    for rel_path, mod_name, cls_name in targets:
        tree = ast.parse((ROOT / rel_path).read_text(encoding="utf-8"))
        for node in tree.body:
            if isinstance(node, ast.ImportFrom) and node.module == "sentence_transformers":
                raise AssertionError(f"top-level sentence_transformers import in {rel_path}")

        sys.modules.pop(mod_name, None)
        mod = importlib.import_module(mod_name)
        cls = getattr(mod, cls_name)
        try:
            cls()
        except RuntimeError as exc:
            assert "ingest" in str(exc)
        else:
            raise AssertionError(f"{cls_name} did not raise RuntimeError when sentence_transformers is missing")
