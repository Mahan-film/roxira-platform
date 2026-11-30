"""Per-model HuggingFace revision pins for embedding models (#1392).

Each model repository has its own git commit history, so a pinned commit hash
for one model (e.g. ``BAAI/bge-m3``) must never be applied to a different model
(e.g. ``MCINext/Hakim``).
"""
from __future__ import annotations

import os
from typing import Mapping

BGE_M3_REVISION = "5617a9f61b028005a4858fdac845db406aefb181"

#: Pinned HuggingFace commit hashes keyed by model id.
MODEL_REVISIONS: dict[str, str] = {
    "BAAI/bge-m3": BGE_M3_REVISION,
}


def resolve_embed_revision(
    model_name: str,
    env: Mapping[str, str] | None = None,
) -> str | None:
    """Return the pinned HuggingFace revision for ``model_name``, or ``None``.

    An explicit non-empty ``EMBED_MODEL_REVISION`` env var overrides the map;
    otherwise only models present in ``MODEL_REVISIONS`` receive a commit pin.
    """
    source = os.environ if env is None else env
    explicit = source.get("EMBED_MODEL_REVISION", "").strip()
    if explicit:
        return explicit
    return MODEL_REVISIONS.get(model_name)
