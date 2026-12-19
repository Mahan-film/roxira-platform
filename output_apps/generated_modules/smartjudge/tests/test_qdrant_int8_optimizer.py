"""Offline unit tests for Qdrant v1.20.2 optimizer (zero import-time side effects)."""

from __future__ import annotations

import hashlib
import importlib.util
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[4]
MODULE_PATH = REPO_ROOT / "output_apps/generated_modules/smartjudge/ops/qdrant_v120_optimizer.py"


def _load_mod():
    spec = importlib.util.spec_from_file_location("qdrant_v120_optimizer_test", MODULE_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class FakeQdrantClient:
    def __init__(self, collections: list[str], snap_bytes: bytes = b"snapshot-archive-bytes", corrupt_sha: bool = False) -> None:
        self._collections = list(collections)
        self._snap_bytes = snap_bytes
        self._corrupt_sha = corrupt_sha
        self.deleted: list[str] = []
        self.indexes: list[tuple[str, str, str]] = []
        self.quantized: list[tuple[str, dict[str, Any]]] = []

    def list_collections(self) -> list[str]:
        return list(self._collections)

    def create_snapshot(self, collection: str) -> str:
        return f"{collection}-12345.snapshot"

    def download_snapshot(self, collection: str, snapshot_name: str) -> bytes:
        return self._snap_bytes

    def delete_collection(self, collection: str) -> None:
        self.deleted.append(collection)

    def create_payload_index(self, collection: str, field_name: str, field_schema: str) -> None:
        self.indexes.append((collection, field_name, field_schema))

    def update_collection_int8(
        self,
        collection: str,
        quantile: float = 0.99,
        always_ram: bool = True,
        vector_config: dict[str, Any] | None = None,
    ) -> None:
        self.quantized.append((collection, {"type": "int8", "quantile": quantile, "always_ram": always_ram, "on_disk": True}))


def test_dry_run_makes_no_mutations():
    mod = _load_mod()
    fake = FakeQdrantClient(["iran_laws_v8h", "iran_laws_v2", "iran_regulations_v1"])
    res = mod.optimize_qdrant(client=fake, apply=False)
    assert res["dry_run"] is True
    assert res["ok"] is True
    assert res["active_collections"] == ["iran_laws_v8h"]
    assert res["superseded_collections"] == ["iran_laws_v2", "iran_regulations_v1"]
    assert fake.deleted == []
    assert fake.indexes == []
    assert fake.quantized == []


def test_snapshot_before_prune_and_int8_indexing(tmp_path: Path, monkeypatch):
    mod = _load_mod()
    payload = b"valid-qdrant-snapshot-payload"
    real_digest = hashlib.sha256(payload).hexdigest()

    fake = FakeQdrantClient(["iran_laws_v8h", "iran_laws_v3"], snap_bytes=payload)
    res = mod.optimize_qdrant(
        client=fake,
        apply=True,
        snapshot_dir=tmp_path / "snaps",
        prune_superseded=True,
    )
    assert res["ok"] is True
    assert fake.deleted == ["iran_laws_v3"]
    assert len(res["archived"]) == 1
    assert res["archived"][0]["sha256"] == real_digest
    assert len(res["quantized"]) == 1
    assert any(field == "effective_from" and schema == "datetime" for _, field, schema in fake.indexes)

    # Simulate SHA-256 verification failure -> refuse drop (fail-closed)
    monkeypatch.setattr(mod, "verify_snapshot_file", lambda _p, _h: False)
    fake2 = FakeQdrantClient(["iran_laws_v8h", "iran_laws_v4"], snap_bytes=payload)
    res2 = mod.optimize_qdrant(
        client=fake2,
        apply=True,
        snapshot_dir=tmp_path / "snaps2",
        prune_superseded=True,
    )
    assert res2["ok"] is False
    assert "iran_laws_v4" in res2["refused_drops"]
    assert fake2.deleted == []


def test_build_on_disk_vectors_diff_unnamed_and_named():
    mod = _load_mod()

    # Unnamed single vector (Qdrant v1.20.2 requires {"": {"on_disk": True}})
    unnamed_info = {
        "result": {
            "config": {
                "params": {
                    "vectors": {"size": 1024, "distance": "Cosine"},
                }
            }
        }
    }
    assert mod.build_on_disk_vectors_diff(unnamed_info) == {"": {"on_disk": True}}

    # Unwrapped collection info shape
    unwrapped = {"config": {"params": {"vectors": {"size": 768, "distance": "Dot"}}}}
    assert mod.build_on_disk_vectors_diff(unwrapped) == {"": {"on_disk": True}}

    # Named multi-vector config
    named_info = {
        "result": {
            "config": {
                "params": {
                    "vectors": {
                        "dense": {"size": 1024, "distance": "Cosine"},
                        "late": {"size": 128, "distance": "Cosine"},
                    }
                }
            }
        }
    }
    assert mod.build_on_disk_vectors_diff(named_info) == {
        "dense": {"on_disk": True},
        "late": {"on_disk": True},
    }

    # Explicit empty-string named vector map
    explicit_empty = {
        "result": {
            "config": {
                "params": {
                    "vectors": {"": {"size": 1024, "distance": "Cosine"}},
                }
            }
        }
    }
    assert mod.build_on_disk_vectors_diff(explicit_empty) == {"": {"on_disk": True}}


def test_build_on_disk_vectors_diff_fails_closed_on_malformed_config():
    mod = _load_mod()
    import pytest

    for bad in (
        {},
        {"result": {}},
        {"result": {"config": {"params": {"vectors": {}}}}},
        {"result": {"config": {"params": {"vectors": "not-a-dict"}}}},
        {"result": {"config": {"params": {"vectors": {"size": 1024, "dense": {"size": 1024}}}}}},
        {"result": {"config": {"params": {"vectors": {"dense": "bad"}}}}},
    ):
        with pytest.raises(ValueError):
            mod.build_on_disk_vectors_diff(bad)


def test_qdrant_client_update_collection_int8_sends_v120_payload():
    mod = _load_mod()
    calls: list[tuple[str, str, dict[str, Any] | None]] = []

    def fake_req(method: str, path: str, payload: dict[str, Any] | None = None, raw_body: bool = False):
        calls.append((method, path, payload))
        if method == "GET" and path == "/collections/unnamed_col":
            return {"result": {"config": {"params": {"vectors": {"size": 1024, "distance": "Cosine"}}}}}
        if method == "GET" and path == "/collections/named_col":
            return {"result": {"config": {"params": {"vectors": {"dense": {"size": 1024, "distance": "Cosine"}}}}}}
        return {"result": True}

    client = mod.QdrantClient(base_url="http://127.0.0.1:6333")
    client._req = fake_req  # type: ignore[method-assign]

    client.update_collection_int8("unnamed_col", quantile=0.99, always_ram=True)
    assert calls[0] == ("GET", "/collections/unnamed_col", None)
    assert calls[1] == (
        "PATCH",
        "/collections/unnamed_col",
        {
            "quantization_config": {"scalar": {"type": "int8", "quantile": 0.99, "always_ram": True}},
            "vectors": {"": {"on_disk": True}},
        },
    )

    calls.clear()
    client.update_collection_int8("named_col", quantile=0.95, always_ram=False)
    assert calls[0] == ("GET", "/collections/named_col", None)
    assert calls[1] == (
        "PATCH",
        "/collections/named_col",
        {
            "quantization_config": {"scalar": {"type": "int8", "quantile": 0.95, "always_ram": False}},
            "vectors": {"dense": {"on_disk": True}},
        },
    )


def test_enable_int8_flag_and_parse_bool_flag(tmp_path: Path):
    import pytest

    mod = _load_mod()
    fake = FakeQdrantClient(["iran_laws_v8h"])
    res = mod.optimize_qdrant(client=fake, apply=True, snapshot_dir=tmp_path / "s", enable_int8=False)
    assert res["ok"] is True
    assert res["quantization_enabled"] is False
    assert res["quantized"] == []
    assert fake.quantized == []
    assert len(fake.indexes) == len(mod.DEFAULT_PAYLOAD_INDEXES)

    assert mod.parse_bool_flag(None, default=True) is True
    assert mod.parse_bool_flag("0", default=True) is False
    assert mod.parse_bool_flag("false", default=True) is False
    assert mod.parse_bool_flag("TRUE", default=False) is True
    with pytest.raises(ValueError):
        mod.parse_bool_flag("maybe", default=True)
