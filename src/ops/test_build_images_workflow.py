"""Offline checks for .github/workflows/build-images.yml (#1559 phase 1 / #1735 multi-arch)."""

from __future__ import annotations

from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOW_PATH = REPO_ROOT / ".github/workflows/build-images.yml"


def _load_workflow() -> dict:
    return yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))


def test_build_images_workflow_uses_multiarch_and_pushes_all_three_services() -> None:
    wf = _load_workflow()
    triggers = wf.get("on", wf.get(True))
    assert "push" in triggers
    assert triggers["push"]["branches"] == ["main"]
    assert wf["permissions"] == {"contents": "read"}

    job = wf["jobs"]["build"]
    assert job["runs-on"] == "${{ matrix.runner }}"
    assert job["permissions"] == {"contents": "read", "packages": "write"}

    matrix = job["strategy"]["matrix"]
    assert set(matrix["arch"]) == {"arm64", "amd64"}
    entries = matrix["include"]

    runners = {item["arch"]: item["runner"] for item in entries if "arch" in item}
    assert runners == {"arm64": "ubuntu-24.04-arm", "amd64": "ubuntu-24.04"}

    by_service = {item["service"]: item for item in entries if "service" in item}
    assert set(by_service) == {
        "enterprise_app",
        "roxira_enterprise_backend",
        "roxira_enterprise_frontend",
    }
    assert by_service["enterprise_app"]["image"] == "ghcr.io/mahan-film/roxira-app"
    assert by_service["enterprise_app"]["dockerfile"] == "Dockerfile.prod"
    assert by_service["roxira_enterprise_backend"]["image"] == "ghcr.io/mahan-film/roxira-backend"
    assert by_service["roxira_enterprise_frontend"]["image"] == "ghcr.io/mahan-film/roxira-frontend"
    assert "merge-manifests" in wf["jobs"]


def test_build_images_workflow_has_no_secret_build_args() -> None:
    wf = _load_workflow()
    steps = wf["jobs"]["build"]["steps"]
    login_step = next(s for s in steps if str(s.get("uses", "")).startswith("docker/login-action@"))
    assert login_step["with"]["password"] == "${{ secrets.GITHUB_TOKEN }}"

    build_step = next(
        s for s in steps
        if str(s.get("uses", "")).startswith("docker/build-push-action@")
    )
    build_args = build_step["with"]["build-args"]
    labels = build_step["with"]["labels"]
    assert "secrets." not in build_args
    assert "secrets." not in labels
    assert "NEXT_PUBLIC_UMAMI_WEBSITE_ID" in build_args
    assert "GIT_SHA=" in build_args
    assert build_step["with"]["platforms"] == "linux/${{ matrix.arch }}"
