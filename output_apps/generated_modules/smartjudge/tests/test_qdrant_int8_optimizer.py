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

    def update_collection_int8(self, collection: str, quantile: float = 0.99, always_ram: bool = True) -> None:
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
