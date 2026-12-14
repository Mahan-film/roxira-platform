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

#: Models verified (HF API, 2026-11-30) to ship ``model.safetensors`` at the pinned
#: revision. ``use_safetensors=True`` makes transformers raise OSError when the repo
#: has no safetensors file, so it must only be requested for models listed here.
#: BAAI/bge-m3@5617a9f6 ships only ``pytorch_model.bin``; MCINext/Hakim has none.
SAFETENSORS_MODELS: frozenset[str] = frozenset(
    {
        "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
    }
)


def safetensors_kwargs(model_name: str) -> dict[str, bool]:
    """Return ``{"use_safetensors": True}`` only for models known to ship safetensors.

    Use as ``model_kwargs=safetensors_kwargs(name)`` for SentenceTransformer or
    ``**safetensors_kwargs(name)`` for ``from_pretrained``.
    """
    return {"use_safetensors": True} if model_name in SAFETENSORS_MODELS else {}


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
