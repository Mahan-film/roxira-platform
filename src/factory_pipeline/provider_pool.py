"""Multi-provider KeyPool + .env slot routing for Factory v2 (no hardcoded model IDs).

Reads every model id and price exclusively from `config/models.yaml` and
`config/key_pool.yaml`. Never logs or returns raw secret values in reports —
only env-var slot names (e.g. `GEMINI_API_KEY_2`).
"""

from __future__ import annotations

import json
import os
import re
import socket
import urllib.parse
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Mapping

try:
    import yaml
except Exception:  # pragma: no cover - optional fallback
    yaml = None  # type: ignore[assignment]

DEFAULT_KEYPOOL_URL = "[http://127.0.0.1:4000](http://127.0.0.1:4000)"
DEFAULT_KEYPOOL_PRIMARY_GROUP = "agent-strong-free"
DEFAULT_KEYPOOL_FALLBACK_GROUP = "agent-free-paid"
DEFAULT_PROBE_TIMEOUT_SECS = 1.5

PROVIDER_KEY_BASES: dict[str, tuple[str, ...]] = {
    "openrouter": ("OPENROUTER_API_KEY_AGENTS", "OPENROUTER_API_KEY"),
    "mistral": ("MISTRAL_API_KEY",),
    "gemini": ("GEMINI_API_KEY",),
    "groq": ("GROQ_API_KEY",),
    "sambanova": ("SAMBANOVA_API_KEY",),
}

PROVIDER_PRIMARY_ENV: dict[str, str] = {
    "pool": "KEYPOOL_MASTER_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "mistral": "MISTRAL_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "groq": "GROQ_API_KEY",
    "sambanova": "SAMBANOVA_API_KEY",
}

FAILOVER_ERROR_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\b429\b|rate[ _-]?limit|too many requests|quota", re.IGNORECASE),
    re.compile(r"\b50[0234]\b|internal server error|service unavailable|bad gateway|overloaded", re.IGNORECASE),
    re.compile(r"\b403\b|forbidden|location not supported|permission denied", re.IGNORECASE),
    re.compile(r"connection refused|timed out|timeout|econnrefused|unreachable", re.IGNORECASE),
)

_SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"sk-[A-Za-z0-9_-]{12,}"),
    re.compile(r"gh[pousr]_[A-Za-z0-9_]{12,}"),
    re.compile(r"AIza[0-9A-Za-z_-]{20,}"),
    re.compile(r"gsk_[A-Za-z0-9_]{16,}"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
)


@dataclass(frozen=True)
class ModelRoute:
    provider: str
    model: str
    key_slot: str
    base_url: str = ""
    group: str = ""
    is_free: bool = False
    price_in_per_1m: float = 0.0
    price_out_per_1m: float = 0.0

    def public_dict(self) -> dict[str, Any]:
        """Safe metadata view (never contains any secret value)."""
        return asdict(self)


def load_yaml_file(path: Path) -> dict[str, Any]:
    if not path.is_file() or yaml is None:
        return {}
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def load_env_file_values(env_path: Path) -> dict[str, str]:
    """Parse a dotenv file into a dict without mutating os.environ."""
    values: dict[str, str] = {}
    if not env_path.is_file():
        return values
    try:
        for raw in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            key = k.strip()
            val = v.strip().strip('"').strip("'")
            if key and val:
                values[key] = val
    except OSError:
        return {}
    return values


def merged_env_source(
    env: Mapping[str, str] | None = None,
    env_file: Path | None = None,
) -> dict[str, str]:
    """Combine optional `.env` file values with process env (process env wins)."""
    merged: dict[str, str] = {}
    if env_file is not None:
        merged.update(load_env_file_values(env_file))
    source = os.environ if env is None else env
    for k, v in source.items():
        if v:
            merged[str(k)] = str(v)
    return merged


def discover_provider_key_slots(
    env: Mapping[str, str],
    key_pool_cfg: Mapping[str, Any] | None = None,
) -> dict[str, list[str]]:
    """Return active env-var slot NAMES per provider (never values)."""
    providers_cfg = (key_pool_cfg or {}).get("providers") or {}
    discovered: dict[str, list[str]] = {}

    pool_master = str(((key_pool_cfg or {}).get("gateway") or {}).get("master_key_env") or "KEYPOOL_MASTER_KEY")
    if env.get(pool_master, "").strip():
        discovered["pool"] = [pool_master]
    else:
        discovered["pool"] = []

    for provider, bases in PROVIDER_KEY_BASES.items():
        ordered_candidates: list[str] = []
        p_cfg = providers_cfg.get(provider) if isinstance(providers_cfg, Mapping) else None
        if isinstance(p_cfg, Mapping):
            for k in p_cfg.get("keys") or []:
                if isinstance(k, str) and k not in ordered_candidates:
                    ordered_candidates.append(k)
            for item in p_cfg.get("keys_any") or []:
                if isinstance(item, str) and item not in ordered_candidates:
                    ordered_candidates.append(item)
                elif isinstance(item, list):
                    for sub in item:
                        if isinstance(sub, str) and sub not in ordered_candidates:
                            ordered_candidates.append(sub)
        for base in bases:
            if base not in ordered_candidates:
                ordered_candidates.append(base)
            for idx in range(2, 10):
                numbered = f"{base}_{idx}"
                if numbered not in ordered_candidates:
                    ordered_candidates.append(numbered)
        discovered[provider] = [slot for slot in ordered_candidates if env.get(slot, "").strip()]

    return discovered


def probe_keypool(
    base_url: str = DEFAULT_KEYPOOL_URL,
    timeout_secs: float = DEFAULT_PROBE_TIMEOUT_SECS,
) -> bool:
    """Fast TCP probe to verify whether the local KeyPool gateway is listening."""
    parsed = urllib.parse.urlparse(base_url if "://" in base_url else f"http://{base_url}")
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 4000)
    try:
        with socket.create_connection((host, port), timeout=max(0.1, float(timeout_secs))):
            return True
    except OSError:
        return False


def _role_entries(models_cfg: Mapping[str, Any], role_name: str) -> list[dict[str, Any]]:
    roles = models_cfg.get("roles") or {}
    role = roles.get(role_name) if isinstance(roles, Mapping) else None
    if not isinstance(role, Mapping):
        return []
    raw_models = role.get("models") or []
    return [m for m in raw_models if isinstance(m, dict) and m.get("id")]


def _entry_prices(entry: Mapping[str, Any]) -> tuple[float, float, bool]:
    price = entry.get("price_per_1m")
    if not isinstance(price, Mapping):
        return 0.0, 0.0, False
    p_in = float(price.get("in") or 0.0)
    p_out = float(price.get("out") or 0.0)
    return p_in, p_out, (p_in == 0.0 and p_out == 0.0)


def _resolve_provider_models(
    provider: str,
    models_cfg: Mapping[str, Any],
    key_pool_cfg: Mapping[str, Any],
) -> list[tuple[str, float, float, bool]]:
    """Resolve ordered (model_id, price_in, price_out, is_free) from YAML registries only."""
    results: list[tuple[str, float, float, bool]] = []
    seen: set[str] = set()

    def add(mid: str, p_in: float, p_out: float, is_free: bool) -> None:
        clean = mid.strip()
        if not clean or clean in seen:
            return
        seen.add(clean)
        results.append((clean, p_in, p_out, is_free))

    if provider == "openrouter":
        for role_name in ("executor", "cheap_agent", "agent_runner"):
            for entry in _role_entries(models_cfg, role_name):
                p_in, p_out, is_free = _entry_prices(entry)
                raw_id = str(entry["id"])
                prefixed = raw_id if raw_id.startswith("openrouter/") else f"openrouter/{raw_id}"
                add(prefixed, p_in, p_out, is_free)
        return results

    providers_cfg = key_pool_cfg.get("providers") or {}
    p_cfg = providers_cfg.get(provider) if isinstance(providers_cfg, Mapping) else None
    is_free_provider = isinstance(p_cfg, Mapping) and str(p_cfg.get("tier") or "").lower() == "free"
    if isinstance(p_cfg, Mapping):
        for spec in p_cfg.get("models") or []:
            if not isinstance(spec, Mapping):
                continue
            if "id" in spec and spec["id"]:
                add(f"{provider}/{spec['id']}", 0.0, 0.0, is_free_provider)
            elif "role" in spec:
                entries = _role_entries(models_cfg, str(spec["role"]))
                alias = spec.get("alias")
                take = spec.get("take")
                picked = (
                    [e for e in entries if e.get("alias") == alias]
                    if alias
                    else entries[: int(take)] if take else entries
                )
                for e in picked:
                    p_in, p_out, entry_free = _entry_prices(e)
                    add(f"{provider}/{e['id']}", p_in, p_out, is_free_provider or entry_free)

    if not results and provider == "mistral":
        for entry in _role_entries(models_cfg, "eu_tenant"):
            if str(entry.get("provider") or "").lower() == "mistral":
                add(f"mistral/{entry['id']}", 0.0, 0.0, False)

    return results


def build_route_plan(
    repo_root: Path,
    env: Mapping[str, str],
    *,
    preferred_model: str = "",
    keypool_url: str = DEFAULT_KEYPOOL_URL,
    primary_group: str = DEFAULT_KEYPOOL_PRIMARY_GROUP,
    fallback_group: str = DEFAULT_KEYPOOL_FALLBACK_GROUP,
    probe_timeout_secs: float = DEFAULT_PROBE_TIMEOUT_SECS,
    probe_fn=None,
) -> tuple[list[ModelRoute], dict[str, Any]]:
    """Build an ordered failover route plan from KeyPool + `.env` slots + YAML registries.

    Returns `(routes, diagnostics)` where `diagnostics` never contains any secret value.
    """
    models_cfg = load_yaml_file(repo_root / "config" / "models.yaml")
    key_pool_cfg = load_yaml_file(repo_root / "config" / "key_pool.yaml")
    slots = discover_provider_key_slots(env, key_pool_cfg)
    providers_cfg = key_pool_cfg.get("providers") or {}

    routes: list[ModelRoute] = []
    keypool_reachable = False
    if slots.get("pool"):
        probe = probe_fn if probe_fn is not None else probe_keypool
        keypool_reachable = bool(probe(keypool_url, probe_timeout_secs))
        if keypool_reachable:
            master_slot = slots["pool"][0]
            routes.append(
                ModelRoute(
                    provider="pool",
                    model=f"pool/{primary_group}",
                    key_slot=master_slot,
                    base_url=keypool_url.rstrip("/") + "/v1",
                    group=primary_group,
                    is_free="free" in primary_group and "paid" not in primary_group,
                )
            )
            if fallback_group and fallback_group != primary_group:
                routes.append(
                    ModelRoute(
                        provider="pool",
                        model=f"pool/{fallback_group}",
                        key_slot=master_slot,
                        base_url=keypool_url.rstrip("/") + "/v1",
                        group=fallback_group,
                        is_free=False,
                    )
                )

    for provider in ("openrouter", "mistral", "gemini", "groq", "sambanova"):
        active_slots = slots.get(provider) or []
        if not active_slots:
            continue
        p_cfg = providers_cfg.get(provider) if isinstance(providers_cfg, Mapping) else {}
        base_url = str(p_cfg.get("base_url") or "") if isinstance(p_cfg, Mapping) else ""
        provider_models = _resolve_provider_models(provider, models_cfg, key_pool_cfg)

        if provider == "openrouter" and preferred_model:
            pref = (
                preferred_model
                if preferred_model.startswith("openrouter/")
                else f"openrouter/{preferred_model}"
            )
            existing = [m for m in provider_models if m[0] == pref]
            if existing:
                provider_models = existing + [m for m in provider_models if m[0] != pref]
            else:
                provider_models = [(pref, 0.0, 0.0, ":free" in pref)] + provider_models

        if not provider_models:
            continue

        primary_m = provider_models[0]
        for slot in active_slots:
            routes.append(
                ModelRoute(
                    provider=provider,
                    model=primary_m[0],
                    key_slot=slot,
                    base_url=base_url,
                    is_free=primary_m[3],
                    price_in_per_1m=primary_m[1],
                    price_out_per_1m=primary_m[2],
                )
            )
        for sec_m in provider_models[1:3]:
            routes.append(
                ModelRoute(
                    provider=provider,
                    model=sec_m[0],
                    key_slot=active_slots[0],
                    base_url=base_url,
                    is_free=sec_m[3],
                    price_in_per_1m=sec_m[1],
                    price_out_per_1m=sec_m[2],
                )
            )

    diagnostics = {
        "keypool_url": keypool_url,
        "keypool_reachable": keypool_reachable,
        "active_slots": {k: v for k, v in slots.items() if v},
        "total_active_keys": sum(len(v) for v in slots.values()),
        "route_count": len(routes),
    }
    return routes, diagnostics


def is_failover_error(returncode: int, stdout: str = "", stderr: str = "") -> bool:
    """True when an executor failure looks like a transient provider/key error (429/5xx/403/network)."""
    combined = f"{stdout}\n{stderr}"
    if any(pat.search(combined) for pat in FAILOVER_ERROR_PATTERNS):
        return True
    return returncode != 0 and ("rate limit" in combined.lower() or "api error" in combined.lower())


def parse_executor_usage(raw_stdout: str) -> dict[str, Any]:
    """Extract token counts and provider-reported cost from OpenCode/Claude JSON output."""
    tokens_in = 0
    tokens_out = 0
    reported_cost: float | None = None

    def _accumulate(obj: Any) -> None:
        nonlocal tokens_in, tokens_out, reported_cost
        if not isinstance(obj, dict):
            return
        usage = obj.get("usage")
        if isinstance(usage, dict):
            tokens_in += int(usage.get("input_tokens") or usage.get("prompt_tokens") or 0)
            tokens_out += int(usage.get("output_tokens") or usage.get("completion_tokens") or 0)
            if usage.get("cost") is not None:
                reported_cost = (reported_cost or 0.0) + float(usage["cost"])
        tokens = obj.get("tokens")
        if isinstance(tokens, dict):
            tokens_in += int(tokens.get("input") or tokens.get("input_tokens") or 0)
            tokens_out += int(tokens.get("output") or tokens.get("output_tokens") or 0)
        for cost_key in ("total_cost_usd", "cost_usd", "cost"):
            val = obj.get(cost_key)
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                reported_cost = (reported_cost or 0.0) + float(val)
                break
        part = obj.get("part")
        if isinstance(part, dict):
            _accumulate(part)

    text = (raw_stdout or "").strip()
    if not text:
        return {"tokens_in": 0, "tokens_out": 0, "cost_usd": None}

    try:
        parsed = json.loads(text)
        _accumulate(parsed)
    except ValueError:
        for line in text.splitlines():
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                _accumulate(json.loads(line))
            except ValueError:
                continue

    return {
        "tokens_in": tokens_in,
        "tokens_out": tokens_out,
        "cost_usd": round(reported_cost, 6) if reported_cost is not None else None,
    }


def estimate_cost_usd(
    route: ModelRoute,
    tokens_in: int,
    tokens_out: int,
    reported_cost_usd: float | None = None,
) -> float:
    """Compute cost in USD from reported cost, else YAML per-1M pricing."""
    if reported_cost_usd is not None and reported_cost_usd >= 0.0:
        return round(float(reported_cost_usd), 6)
    if route.is_free:
        return 0.0
    cost = (max(0, tokens_in) * route.price_in_per_1m + max(0, tokens_out) * route.price_out_per_1m) / 1_000_000.0
    return round(cost, 6)


_SECRET_KEY_MARKERS = ("KEY", "SECRET", "TOKEN", "PASS", "AUTH", "CREDENTIAL")


def redact_secrets(text: str, secret_values: Mapping[str, str] | list[str] | None = None) -> str:
    """Scrub known secret values and common token shapes before logging or commenting."""
    out = text or ""
    if isinstance(secret_values, Mapping):
        raw_values = [
            v
            for k, v in secret_values.items()
            if any(m in str(k).upper() for m in _SECRET_KEY_MARKERS)
        ]
    else:
        raw_values = list(secret_values or [])
    for val in raw_values:
        if isinstance(val, str) and len(val) >= 8:
            out = out.replace(val, "[REDACTED]")
    for pat in _SECRET_PATTERNS:
        out = pat.sub("[REDACTED]", out)
    return out
