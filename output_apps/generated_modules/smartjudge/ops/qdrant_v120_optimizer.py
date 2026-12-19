#!/usr/bin/env python3
"""Qdrant v1.20.2 snapshot-before-prune, bi-temporal payload indexer, and Scalar INT8 quantizer."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

DEFAULT_QDRANT_URL = "http://127.0.0.1:6333"
DEFAULT_SNAPSHOT_DIR = Path("/srv/data/qdrant-snapshots")

DEFAULT_SUPERSEDED_PATTERNS = (
    "_laws_v2",
    "_laws_v3",
    "_laws_v4",
    "_laws_v5",
    "_phase1_test",
    "_mistral_v1",
    "_regulations_v1",
    "_regulations_v2",
    "_regulations_v3",
)

DEFAULT_ACTIVE_COLLECTIONS = [
    "iran_laws_v8h",
    "iran_laws_v7b",
    "iran_laws_v6",
    "iran_regulations_v3b",
    "iran_rulings_v1",
    "judiciary_circulars",
    "judicial_precedents",
]

DEFAULT_PAYLOAD_INDEXES: list[tuple[str, str]] = [
    ("law_code", "keyword"),
    ("unit_urn", "keyword"),
    ("article_number", "integer"),
    ("effective_from", "datetime"),
    ("effective_to", "datetime"),
    ("is_repealed", "bool"),
    ("source_type", "keyword"),
]


class QdrantClient:
    def __init__(self, base_url: str = DEFAULT_QDRANT_URL, timeout: float = 30.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def _req(self, method: str, path: str, payload: dict[str, Any] | None = None, raw_body: bool = False) -> Any:
        url = f"{self.base_url}{path}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"Content-Type": "application/json"} if payload is not None else {}
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                body = resp.read()
                if raw_body:
                    return body
                return json.loads(body.decode("utf-8")) if body else {}
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:200]
            raise RuntimeError(f"Qdrant HTTP {exc.code} on {method} {path}: {detail}") from exc
        except urllib.error.URLError as exc:
            raise RuntimeError(f"Qdrant unreachable on {method} {path}: {exc.reason}") from exc

    def list_collections(self) -> list[str]:
        res = self._req("GET", "/collections")
        items = (res.get("result") or {}).get("collections") or []
        return [str(item["name"]) for item in items if "name" in item]

    def create_snapshot(self, collection: str) -> str:
        res = self._req("POST", f"/collections/{collection}/snapshots")
        snap_name = ((res.get("result") or {}).get("name")) or ""
        if not snap_name:
            raise RuntimeError(f"Missing snapshot name for collection '{collection}'")
        return str(snap_name)

    def download_snapshot(self, collection: str, snapshot_name: str) -> bytes:
        body = self._req("GET", f"/collections/{collection}/snapshots/{snapshot_name}", raw_body=True)
        if not isinstance(body, (bytes, bytearray)) or len(body) == 0:
            raise RuntimeError(f"Empty snapshot payload for '{collection}/{snapshot_name}'")
        return bytes(body)

    def delete_collection(self, collection: str) -> None:
        self._req("DELETE", f"/collections/{collection}")

    def create_payload_index(self, collection: str, field_name: str, field_schema: str) -> None:
        self._req(
            "PUT",
            f"/collections/{collection}/index",
            {"field_name": field_name, "field_schema": field_schema},
        )

    def update_collection_int8(self, collection: str, quantile: float = 0.99, always_ram: bool = True) -> None:
        body = {
            "quantization_config": {
                "scalar": {
                    "type": "int8",
                    "quantile": quantile,
                    "always_ram": always_ram,
                }
            },
            "vectors": {
                "on_disk": True,
            },
        }
        self._req("PATCH", f"/collections/{collection}", body)


def classify_collections(
    all_collections: list[str],
    active_collections: list[str],
    superseded_patterns: tuple[str, ...] = DEFAULT_SUPERSEDED_PATTERNS,
) -> tuple[list[str], list[str]]:
    active_set = set(active_collections)
    matched_active = [c for c in all_collections if c in active_set]
    superseded = [
        c for c in all_collections
        if c not in active_set and any(pat in c for pat in superseded_patterns)
    ]
    return matched_active, superseded


def verify_snapshot_file(snap_path: Path, expected_sha256: str) -> bool:
    if not snap_path.is_file() or snap_path.stat().st_size == 0:
        return False
    actual = hashlib.sha256(snap_path.read_bytes()).hexdigest()
    return actual == expected_sha256


def optimize_qdrant(
    client: QdrantClient,
    apply: bool = False,
    snapshot_dir: Path = DEFAULT_SNAPSHOT_DIR,
    active_collections: list[str] | None = None,
    prune_superseded: bool = False,
    quantile: float = 0.99,
) -> dict[str, Any]:
    active_list = active_collections if active_collections is not None else list(DEFAULT_ACTIVE_COLLECTIONS)
    discovered = client.list_collections()
    matched_active, superseded = classify_collections(discovered, active_list)

    report: dict[str, Any] = {
        "dry_run": not apply,
        "ok": True,
        "discovered_count": len(discovered),
        "active_collections": matched_active,
        "superseded_collections": superseded,
        "payload_index_fields": [f for f, _ in DEFAULT_PAYLOAD_INDEXES],
        "quantization": {"type": "int8", "quantile": quantile, "always_ram": True, "on_disk": True},
        "archived": [],
        "indexed": [],
        "quantized": [],
        "refused_drops": [],
    }

    if not apply:
        return report

    snapshot_dir.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, dict[str, Any]] = {}
    manifest_path = snapshot_dir / "manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    # Phase 1: Snapshot & SHA-256 verification before optional prune (fail-closed)
    for col in superseded:
        snap_name = client.create_snapshot(col)
        raw = client.download_snapshot(col, snap_name)
        digest = hashlib.sha256(raw).hexdigest()
        out_file = snapshot_dir / f"{col}_{snap_name}.snapshot"
        out_file.write_bytes(raw)
        verified = verify_snapshot_file(out_file, digest)
        manifest[col] = {
            "snapshot": snap_name,
            "file": str(out_file),
            "bytes": len(raw),
            "sha256": digest,
            "verified": verified,
        }
        report["archived"].append({"collection": col, "file": str(out_file), "sha256": digest, "verified": verified})

        if prune_superseded:
            if verified:
                client.delete_collection(col)
            else:
                report["ok"] = False
                report["refused_drops"].append(col)

    manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    # Phase 2 & 3: Payload indexes + Scalar INT8 on active collections
    for col in matched_active:
        for field_name, field_schema in DEFAULT_PAYLOAD_INDEXES:
            client.create_payload_index(col, field_name, field_schema)
            report["indexed"].append({"collection": col, "field": field_name, "schema": field_schema})
        client.update_collection_int8(col, quantile=quantile, always_ram=True)
        report["quantized"].append(col)

    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Qdrant v1.20.2 optimizer (strict --dry-run default)")
    parser.add_argument("--apply", action="store_true", help="Apply changes (default is dry-run)")
    parser.add_argument("--dry-run", action="store_true", help="Dry-run plan only")
    parser.add_argument("--prune-superseded", action="store_true", help="Drop superseded collections only after verified snapshot")
    parser.add_argument("--qdrant-url", default=os.environ.get("QDRANT_URL", DEFAULT_QDRANT_URL))
    parser.add_argument("--snapshot-dir", type=Path, default=DEFAULT_SNAPSHOT_DIR)
    parser.add_argument("--active-collections", nargs="*", default=None)
    parser.add_argument("--quantile", type=float, default=0.99)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    apply_flag = bool(args.apply and not args.dry_run)
    client = QdrantClient(base_url=args.qdrant_url)
    res = optimize_qdrant(
        client=client,
        apply=apply_flag,
        snapshot_dir=args.snapshot_dir,
        active_collections=args.active_collections,
        prune_superseded=args.prune_superseded,
        quantile=args.quantile,
    )
    if args.json:
        print(json.dumps(res, indent=2))
    else:
        print(f"qdrant_v120_optimizer ok={res['ok']} dry_run={res['dry_run']} active={len(res['active_collections'])} superseded={len(res['superseded_collections'])}")
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
