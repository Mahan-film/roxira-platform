"""Validate .github/workflows/build-images.yml multi-arch (arm64 + amd64) matrix."""

from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]


def test_build_images_supports_arm64_and_amd64() -> None:
    doc = yaml.safe_load((ROOT / ".github/workflows/build-images.yml").read_text(encoding="utf-8"))
    build = doc["jobs"]["build"]
    matrix = build["strategy"]["matrix"]
    assert set(matrix["arch"]) == {"arm64", "amd64"}
    runners = {item["arch"]: item["runner"] for item in matrix["include"] if "arch" in item}
    assert runners == {"arm64": "ubuntu-24.04-arm", "amd64": "ubuntu-24.04"}
    assert "merge-manifests" in doc["jobs"]
