"""Optional outbound proxy env validation and NO_PROXY enforcement for LiteLLM KeyPool.

Backward-compatible: when no proxy URL is configured, resolves to an empty dict so
direct-egress hosts (e.g. Hetzner) receive zero extra lines in generated/keypool.env.
Security: proxy URLs may embed credentials (user:pass@host) and are NEVER echoed in
errors, logs, or return summaries.
"""
from __future__ import annotations

import os
import pathlib
from typing import Mapping
from urllib.parse import urlsplit

ALLOWED_PROXY_SCHEMES: tuple[str, ...] = ("http://", "https://", "socks5://", "socks5h://")

MANDATORY_NO_PROXY_HOSTS: tuple[str, ...] = (
    "127.0.0.1",
    "localhost",
    "::1",
    "keypool_db",
    "roxira_embeddings",
    "roxira_postgres_prod",
    "roxira_qdrant_prod",
)

PROXY_ENV_KEYS: tuple[str, ...] = (
    "KEYPOOL_HTTP_PROXY",
    "KEYPOOL_HTTPS_PROXY",
    "KEYPOOL_NO_PROXY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
)


def validate_proxy_url(url: str, *, var_name: str = "HTTP_PROXY") -> str:
    """Validate a proxy URL strictly without ever leaking its value in error messages."""
    if not isinstance(url, str) or not url:
        raise ValueError(f"invalid {var_name}: empty proxy URL")
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in url):
        raise ValueError(f"invalid {var_name}: whitespace or control characters are forbidden")
    lower = url.lower()
    if not lower.startswith(ALLOWED_PROXY_SCHEMES):
        raise ValueError(
            f"invalid {var_name}: scheme must be one of http://, https://, socks5://, socks5h://"
        )
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError:
        raise ValueError(f"invalid {var_name}: malformed URL or port") from None
    if not parsed.hostname:
        raise ValueError(f"invalid {var_name}: missing hostname")
    if port is not None and not (1 <= port <= 65535):
        raise ValueError(f"invalid {var_name}: port out of range")
    return url


def merge_no_proxy(*raw_lists: str) -> str:
    """Merge mandatory internal service hosts with optional user NO_PROXY comma lists."""
    seen: set[str] = set()
    out: list[str] = []

    def _add(entry: str) -> None:
        item = entry.strip()
        if not item:
            return
        key = item.lower()
        if key not in seen:
            seen.add(key)
            out.append(item)

    for host in MANDATORY_NO_PROXY_HOSTS:
        _add(host)

    for raw in raw_lists:
        if not raw:
            continue
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
            raise ValueError("invalid NO_PROXY: control characters or newlines are forbidden")
        for part in raw.split(","):
            if any(ch.isspace() for ch in part.strip()):
                raise ValueError("invalid NO_PROXY: whitespace inside host entry is forbidden")
            _add(part)

    return ",".join(out)


def parse_proxy_vars_from_env_file(path: str | os.PathLike[str]) -> dict[str, str]:
    """Read only PROXY_ENV_KEYS from a KEY=VALUE file without sourcing or logging values."""
    out: dict[str, str] = {}
    p = pathlib.Path(path).expanduser()
    if not p.is_file():
        return out
    wanted = set(PROXY_ENV_KEYS)
    for raw_line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, _, val = line.partition("=")
        name = name.removeprefix("export ").strip()
        if name not in wanted or name in out:
            continue
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if val:
            out[name] = val
    return out


def _pick_first(
    keys: tuple[str, ...],
    process_env: Mapping[str, str],
    file_env: Mapping[str, str],
) -> tuple[str, str]:
    """Return (var_name, value) for the highest-priority non-empty key, or ('', '')."""
    for k in keys:
        if k in process_env and process_env[k] != "":
            return k, process_env[k]
        if k in file_env and file_env[k] != "":
            return k, file_env[k]
    return "", ""


def resolve_proxy_env(
    file_env: Mapping[str, str],
    process_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Resolve validated proxy variables for generated/keypool.env.

    Returns {} when neither HTTP nor HTTPS proxy is set (zero lines written).
    """
    proc = process_env or {}
    http_name, http_val = _pick_first(("KEYPOOL_HTTP_PROXY", "HTTP_PROXY", "http_proxy"), proc, file_env)
    https_name, https_val = _pick_first(("KEYPOOL_HTTPS_PROXY", "HTTPS_PROXY", "https_proxy"), proc, file_env)

    if not http_val and not https_val:
        return {}

    out: dict[str, str] = {}
    if http_val:
        clean_http = validate_proxy_url(http_val, var_name=http_name)
        out["HTTP_PROXY"] = clean_http
        out["http_proxy"] = clean_http
    if https_val:
        clean_https = validate_proxy_url(https_val, var_name=https_name)
        out["HTTPS_PROXY"] = clean_https
        out["https_proxy"] = clean_https

    no_proxy_sources = [
        proc.get("KEYPOOL_NO_PROXY", ""),
        file_env.get("KEYPOOL_NO_PROXY", ""),
        proc.get("NO_PROXY", ""),
        proc.get("no_proxy", ""),
        file_env.get("NO_PROXY", ""),
        file_env.get("no_proxy", ""),
    ]
    merged = merge_no_proxy(*no_proxy_sources)
    out["NO_PROXY"] = merged
    out["no_proxy"] = merged
    return out


def load_proxy_env_from_file(
    env_path: str | os.PathLike[str],
    process_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Load proxy settings from env_path + process_env, validating syntax and merging NO_PROXY."""
    file_env = parse_proxy_vars_from_env_file(env_path)
    return resolve_proxy_env(file_env, process_env)
