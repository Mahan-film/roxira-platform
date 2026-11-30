"""Offline static scan and unit tests for #1392: embedding weights supply chain."""

import ast
import sys
import types
from pathlib import Path

from output_apps.generated_modules.smartjudge.legal_graph.embed_revisions import SAFETENSORS_MODELS

REPO_ROOT = Path(__file__).resolve().parents[4]
SCAN_ROOTS = (REPO_ROOT / "output_apps", REPO_ROOT / "scripts")


def _is_test_file(path: Path) -> bool:
    name = path.name
    return name.startswith("test_") or name.endswith("_test.py") or "tests" in path.parts


def _iter_python_files():
    for root in SCAN_ROOTS:
        if not root.exists():
            continue
        for p in sorted(root.rglob("*.py")):
            if _is_test_file(p) or "__pycache__" in p.parts or "node_modules" in p.parts:
                continue
            yield p


def _kwarg_map(call: ast.Call) -> dict[str, ast.expr]:
    return {kw.arg: kw.value for kw in call.keywords if kw.arg is not None}


def _is_const_bool(node: ast.expr | None, expected: bool) -> bool:
    return isinstance(node, ast.Constant) and node.value is expected


def _dict_has_true(node: ast.expr | None, key: str) -> bool:
    if not isinstance(node, ast.Dict):
        return False
    for k, v in zip(node.keys, node.values):
        if isinstance(k, ast.Constant) and k.value == key and _is_const_bool(v, True):
            return True
    return False


def _is_safetensors_helper_call(node: ast.expr | None) -> bool:
    return (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "safetensors_kwargs"
    )


def test_all_embedding_model_loads_are_pinned_and_safe():
    """Static AST scan: every SentenceTransformer / from_pretrained must pin revision, disable trust_remote_code, and force safetensors/local."""
    violations: list[str] = []
    seen_calls = 0

    for path in _iter_python_files():
        src = path.read_text(encoding="utf-8")
        try:
            tree = ast.parse(src, filename=str(path))
        except SyntaxError:
            if "SentenceTransformer" in src or "from_pretrained" in src:
                violations.append(f"{path.relative_to(REPO_ROOT)}: SyntaxError in file with model load")
            continue
        rel = path.relative_to(REPO_ROOT)

        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            name = (
                func.id
                if isinstance(func, ast.Name)
                else func.attr
                if isinstance(func, ast.Attribute)
                else ""
            )
            if name not in ("SentenceTransformer", "from_pretrained"):
                continue

            seen_calls += 1
            kw = _kwarg_map(node)

            if not _is_const_bool(kw.get("trust_remote_code"), False):
                violations.append(f"{rel}:{node.lineno} {name} missing trust_remote_code=False")

            if name == "SentenceTransformer":
                if "revision" not in kw:
                    violations.append(f"{rel}:{node.lineno} SentenceTransformer missing revision=")
                mk = kw.get("model_kwargs")
                # bge-m3 / Hakim ship no safetensors: forcing it raises OSError at load.
                # Sites must use the per-model helper or a literal for a verified model.
                if _dict_has_true(mk, "use_safetensors"):
                    if not any(
                        isinstance(n, ast.Constant) and n.value in SAFETENSORS_MODELS
                        for n in ast.walk(node)
                    ):
                        violations.append(
                            f"{rel}:{node.lineno} SentenceTransformer hardcodes use_safetensors=True for a model not in SAFETENSORS_MODELS"
                        )
                elif not _is_safetensors_helper_call(mk) and mk is not None:
                    violations.append(f"{rel}:{node.lineno} SentenceTransformer model_kwargs must use safetensors_kwargs()")
            else:  # from_pretrained
                target = func.value.id if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) else ""
                is_local = _is_const_bool(kw.get("local_files_only"), True)
                if "revision" not in kw and not is_local:
                    violations.append(f"{rel}:{node.lineno} {target}.from_pretrained missing revision= or local_files_only=True")
                if "Tokenizer" not in target and not is_local:
                    if _is_const_bool(kw.get("use_safetensors"), True):
                        violations.append(f"{rel}:{node.lineno} {target}.from_pretrained hardcodes use_safetensors=True (use **safetensors_kwargs())")

    assert seen_calls >= 10, f"expected >=10 model load calls, found {seen_calls}"
    assert not violations, "Unpinned/unsafe model load(s):\n" + "\n".join(violations)


def test_lightrag_engine_passes_pinned_revision_without_safetensors_for_bge_m3(monkeypatch):
    from output_apps.generated_modules.smartjudge.legal_graph import lightrag_engine as eng

    captured: dict = {}

    class _FakeST:
        def __init__(self, model_name, **kwargs):
            captured["model_name"] = model_name
            captured["kwargs"] = kwargs

    fake_mod = types.ModuleType("sentence_transformers")
    fake_mod.SentenceTransformer = _FakeST
    monkeypatch.setitem(sys.modules, "sentence_transformers", fake_mod)
    monkeypatch.setattr(eng, "_embedder_instance", None)
    monkeypatch.setattr(eng, "_embedder_load_failed", False)
    monkeypatch.delenv("EMBED_MODEL_REVISION", raising=False)

    inst = eng._get_query_embedder()
    assert inst is not None
    assert captured["model_name"] == "BAAI/bge-m3"
    assert captured["kwargs"]["revision"] == "5617a9f61b028005a4858fdac845db406aefb181"
    assert captured["kwargs"]["trust_remote_code"] is False
    assert "use_safetensors" not in (captured["kwargs"].get("model_kwargs") or {})


def test_resolve_embed_revision_is_per_model():
    from output_apps.generated_modules.smartjudge.legal_graph.embed_revisions import (
        BGE_M3_REVISION,
        resolve_embed_revision,
    )

    assert resolve_embed_revision("BAAI/bge-m3", env={}) == BGE_M3_REVISION
    assert resolve_embed_revision("MCINext/Hakim", env={}) is None
    assert resolve_embed_revision("MCINext/Hakim", env={"EMBED_MODEL_REVISION": "abc123"}) == "abc123"


def test_lightrag_engine_hakim_path_does_not_apply_bge_m3_revision(monkeypatch):
    from output_apps.generated_modules.smartjudge.legal_graph import lightrag_engine as eng

    captured: dict = {}

    class _FakeST:
        def __init__(self, model_name, **kwargs):
            captured["model_name"] = model_name
            captured["kwargs"] = kwargs

    fake_mod = types.ModuleType("sentence_transformers")
    fake_mod.SentenceTransformer = _FakeST
    monkeypatch.setitem(sys.modules, "sentence_transformers", fake_mod)
    monkeypatch.setattr(eng, "_embedder_instance", None)
    monkeypatch.setattr(eng, "_embedder_load_failed", False)
    monkeypatch.setenv("LIGHTRAG_QDRANT_EMBED_MODEL", "MCINext/Hakim")
    monkeypatch.delenv("EMBED_MODEL_REVISION", raising=False)

    inst = eng._get_query_embedder()
    assert inst is not None
    assert captured["model_name"] == "MCINext/Hakim"
    assert captured["kwargs"]["revision"] is None
    assert captured["kwargs"]["trust_remote_code"] is False
    assert "use_safetensors" not in (captured["kwargs"].get("model_kwargs") or {})


def test_reindex_hakim_does_not_apply_bge_m3_revision(monkeypatch):
    from scripts.legal import reindex_hakim

    captured: dict = {}

    class _FakeST:
        def __init__(self, model_name, **kwargs):
            captured["model_name"] = model_name
            captured["kwargs"] = kwargs

        def encode(self, texts, normalize_embeddings=True):
            return [[0.1, 0.2] for _ in texts]

    fake_mod = types.ModuleType("sentence_transformers")
    fake_mod.SentenceTransformer = _FakeST
    monkeypatch.setitem(sys.modules, "sentence_transformers", fake_mod)
    monkeypatch.delenv("EMBED_MODEL_REVISION", raising=False)

    vectors = reindex_hakim.default_embed_hakim(["ماده ۱۰ قانون مدنی"])
    assert len(vectors) == 1
    assert captured["model_name"] == reindex_hakim.DEFAULT_HAKIM_MODEL
    assert captured["kwargs"]["revision"] is None
    assert captured["kwargs"]["trust_remote_code"] is False
    assert "use_safetensors" not in (captured["kwargs"].get("model_kwargs") or {})


def test_safetensors_kwargs_is_per_model():
    from output_apps.generated_modules.smartjudge.legal_graph.embed_revisions import safetensors_kwargs

    assert safetensors_kwargs("BAAI/bge-m3") == {}
    assert safetensors_kwargs("MCINext/Hakim") == {}
    assert safetensors_kwargs("sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2") == {
        "use_safetensors": True
    }
    assert "BAAI/bge-m3" not in SAFETENSORS_MODELS
    assert "MCINext/Hakim" not in SAFETENSORS_MODELS
