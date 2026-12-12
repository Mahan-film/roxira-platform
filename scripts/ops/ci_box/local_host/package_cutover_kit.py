"""Package scripts/ops/ci_box/local_host/ into a secret-free cutover bundle."""

from __future__ import annotations

import hashlib
import json
import pathlib
import tarfile
from typing import Iterable

FORBIDDEN_NAMES = (".env", "id_rsa", "id_ed25519")
FORBIDDEN_SUFFIXES = (".key", ".pem", ".p12", ".secret")


def is_safe_kit_path(rel_path: str) -> bool:
    name = pathlib.Path(rel_path).name.lower()
    if any(tok in name for tok in FORBIDDEN_NAMES):
        return False
    if name.endswith(FORBIDDEN_SUFFIXES):
        return False
    if "__pycache__" in pathlib.Path(rel_path).parts or name.endswith(".pyc"):
        return False
    return True


def package_kit(
    source_dir: pathlib.Path,
    output_tar_gz: pathlib.Path,
    extra_files: Iterable[pathlib.Path] = (),
) -> dict[str, str]:
    """Create a deterministic tar.gz of local_host/ + SHA-256 manifest, excluding secrets."""
    source_dir = source_dir.resolve()
    output_tar_gz = output_tar_gz.resolve()
    output_tar_gz.parent.mkdir(parents=True, exist_ok=True)

    candidates: list[tuple[pathlib.Path, str]] = []
    for p in sorted(source_dir.rglob("*")):
        if not p.is_file():
            continue
        rel = p.relative_to(source_dir).as_posix()
        if is_safe_kit_path(rel):
            candidates.append((p, f"local_host/{rel}"))
    for extra in extra_files:
        ep = extra.resolve()
        if ep.is_file() and is_safe_kit_path(ep.name):
            candidates.append((ep, ep.name))

    manifest: dict[str, str] = {}
    for p, arcname in candidates:
        manifest[arcname] = hashlib.sha256(p.read_bytes()).hexdigest()

    manifest_bytes = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8")
    manifest_tmp = output_tar_gz.parent / "MANIFEST.sha256.json"
    manifest_tmp.write_bytes(manifest_bytes)

    with tarfile.open(output_tar_gz, "w:gz") as tf:
        for p, arcname in candidates:
            tf.add(p, arcname=arcname)
        tf.add(manifest_tmp, arcname="MANIFEST.sha256.json")
    manifest_tmp.unlink(missing_ok=True)
    return manifest


if __name__ == "__main__":
    import sys

    src = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parent
    out = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else pathlib.Path("/tmp/roxira-local-host-kit.tar.gz")
    m = package_kit(src, out)
    print(f"PACKAGED {len(m)} files -> {out}")
