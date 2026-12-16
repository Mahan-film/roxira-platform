#!/usr/bin/env python3
"""Render Bifrost (Apache-2.0, v2.9.1) gateway config from config/key_pool.yaml + .env.

Defaults strictly to --dry-run and NEVER prints API key values, virtual keys, proxy URLs,
or setup tokens in stdout, stderr, or JSON.
Note: In Bifrost v2.x, /app/data/config.json seeds /app/data/config.db on first boot; admin /api/*
routes remain protected until BIFROST_SETUP_TOKEN is supplied in the server .env.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
from typing import Any, Mapping
from urllib.parse import urlsplit

import yaml

ROOT = pathlib.Path(__file__).resolve().parents[3]
DEFAULT_POOL = ROOT / "config" / "key_pool.yaml"
DEFAULT_MODELS = ROOT / "config" / "models.yaml"
DEFAULT_OUT_DIR = pathlib.Path(__file__).resolve().parent / "generated"
OPTIONAL_PASSTHROUGH_ENVS = ("BIFROST_SETUP_TOKEN",)

_FORBIDDEN_ID_RE = re.compile(
    r"(gemini[-_ .]*[0-9.]*[-_ ]*pro|qwen[-_ .]*[0-9.]*[-_ ]*coder)",
    re.IGNORECASE,
)
ALLOWED_PROXY_SCHEMES: tuple[str, ...] = ("http://", "https://", "socks5://", "socks5h://")
MANDATORY_NO_PROXY_HOSTS: tuple[str, ...] = (
    "localhost",
    "127.0.0.1",
    "::1",
    "host.docker.internal",
    "roxira_qdrant_prod",
    "roxira_postgres_prod",
    "roxira_redis_prod",
    "roxira_valkey_prod",
    "roxira_app_prod",
    "roxira_embeddings",
)


def parse_env_file(env_path: pathlib.Path) -> dict[str, str]:
    if not env_path.is_file():
        return {}
    out: dict[str, str] = {}
    for raw in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.removeprefix("export ").strip()
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
            v = v[1:-1]
        if k and v:
            out[k] = v
    return out


def virtual_key_env_slot(alias: str, spec: Mapping[str, Any] | None = None) -> str:
    if spec and spec.get("env_var"):
        return str(spec["env_var"]).strip()
    return "LLM_GATEWAY_KEY_" + re.sub(r"[^A-Z0-9]+", "_", alias.upper()).strip("_")


def _load_model_roles(models_path: pathlib.Path | None = None) -> dict[str, Any]:
    target = models_path or DEFAULT_MODELS
    if not target.is_file():
        return {}
    data = yaml.safe_load(target.read_text(encoding="utf-8")) or {}
    roles = data.get("roles")
    return roles if isinstance(roles, dict) else {}


def _role_entries(roles: dict[str, Any], role: str) -> list[dict[str, Any]]:
    role_data = roles.get(role) or {}
    entries = [m for m in (role_data.get("models") or []) if isinstance(m, dict) and m.get("id")]
    return [m for m in entries if not _FORBIDDEN_ID_RE.search(str(m.get("id", "")))]


def _resolve_model_specs(
    specs: list[Any],
    roles: dict[str, Any],
    *,
    include_billing: bool = False,
) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for spec in specs or []:
        if not isinstance(spec, dict):
            continue
        if spec.get("needs_billing") and not include_billing:
            continue
        got: list[str] = []
        if "id" in spec:
            mid = str(spec["id"])
            if not _FORBIDDEN_ID_RE.search(mid):
                got = [mid]
        elif "role" in spec and "alias" in spec:
            entries = _role_entries(roles, str(spec["role"]))
            got = [str(e["id"]) for e in entries if e.get("alias") == spec["alias"]][:1]
        elif "role" in spec:
            entries = _role_entries(roles, str(spec["role"]))
            all_ids = [str(e["id"]) for e in entries]
            take = int(spec["take"]) if spec.get("take") is not None else len(all_ids)
            got = all_ids[:take]
        for mid in got:
            if mid and mid not in seen:
                seen.add(mid)
                out.append(mid)
    return out


def _provider_models(
    pool: dict[str, Any],
    pname: str,
    pcfg: dict[str, Any],
    roles: dict[str, Any],
) -> list[str]:
    include_billing = bool(pcfg.get("billing"))
    combined: list[str] = []
    seen: set[str] = set()

    def _extend(specs: list[Any]) -> None:
        for mid in _resolve_model_specs(specs, roles, include_billing=include_billing):
            if mid not in seen:
                seen.add(mid)
                combined.append(mid)

    _extend(pcfg.get("models") or [])
    for gcfg in (pool.get("groups") or {}).values():
        if not isinstance(gcfg, dict):
            continue
        g_models = gcfg.get("models") or {}
        if pname in g_models and isinstance(g_models[pname], list):
            _extend(g_models[pname])
    return combined


def _collect_key_slots(provider_cfg: dict[str, Any]) -> list[str]:
    slots: list[str] = []
    for k in provider_cfg.get("keys") or []:
        if isinstance(k, str):
            slots.append(k)
    for entry in provider_cfg.get("keys_any") or []:
        if isinstance(entry, str):
            slots.append(entry)
        elif isinstance(entry, list):
            slots.extend(str(x) for x in entry)
    return list(dict.fromkeys(slots))


def _fill_non_secret_url(
    url: str,
    env_values: Mapping[str, str] | None,
    allowed_vars: list[str] | tuple[str, ...],
) -> str:
    if not url or not env_values:
        return url
    for var_name in allowed_vars or ():
        val = env_values.get(var_name)
        if val:
            url = url.replace("{" + var_name + "}", val)
    return url


def _validate_proxy_url(url: str, *, var_name: str) -> str:
    if not isinstance(url, str) or not url:
        raise ValueError(f"invalid {var_name}: empty proxy URL")
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in url):
        raise ValueError(f"invalid {var_name}: whitespace or control characters are forbidden")
    if not url.lower().startswith(ALLOWED_PROXY_SCHEMES):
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


def _merge_no_proxy(*raw_lists: str) -> str:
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
            stripped = part.strip()
            if any(ch.isspace() for ch in stripped):
                raise ValueError("invalid NO_PROXY: whitespace inside host entry is forbidden")
            _add(stripped)
    return ",".join(out)


def resolve_bifrost_proxy_env(
    file_env: Mapping[str, str],
    process_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Resolve optional HTTP/HTTPS proxy + NO_PROXY without leaking proxy URLs in errors or stdout."""
    proc = process_env or {}

    def _pick(keys: tuple[str, ...]) -> tuple[str, str]:
        for k in keys:
            if k in proc and proc[k] != "":
                return k, proc[k]
            if k in file_env and file_env[k] != "":
                return k, file_env[k]
        return "", ""

    http_name, http_val = _pick(("BIFROST_HTTP_PROXY", "KEYPOOL_HTTP_PROXY", "HTTP_PROXY", "http_proxy"))
    https_name, https_val = _pick(("BIFROST_HTTPS_PROXY", "KEYPOOL_HTTPS_PROXY", "HTTPS_PROXY", "https_proxy"))
    if not http_val and not https_val:
        return {}

    out: dict[str, str] = {}
    if http_val:
        clean_http = _validate_proxy_url(http_val, var_name=http_name)
        out["HTTP_PROXY"] = clean_http
        out["http_proxy"] = clean_http
    if https_val:
        clean_https = _validate_proxy_url(https_val, var_name=https_name)
        out["HTTPS_PROXY"] = clean_https
        out["https_proxy"] = clean_https

    merged = _merge_no_proxy(
        proc.get("BIFROST_NO_PROXY", ""),
        file_env.get("BIFROST_NO_PROXY", ""),
        proc.get("KEYPOOL_NO_PROXY", ""),
        file_env.get("KEYPOOL_NO_PROXY", ""),
        proc.get("NO_PROXY", ""),
        proc.get("no_proxy", ""),
        file_env.get("NO_PROXY", ""),
        file_env.get("no_proxy", ""),
    )
    out["NO_PROXY"] = merged
    out["no_proxy"] = merged
    return out


def _build_virtual_keys(
    pool: dict[str, Any],
    providers_out: dict[str, Any],
    roles: dict[str, Any],
) -> tuple[list[dict[str, Any]], list[str]]:
    raw_vks = (pool.get("gateway") or {}).get("virtual_keys") or {}
    groups = pool.get("groups") or {}
    providers_cfg = pool.get("providers") or {}
    entries: list[dict[str, Any]] = []
    slots: list[str] = []

    for alias, spec in raw_vks.items():
        if not isinstance(spec, dict):
            continue
        slot = virtual_key_env_slot(str(alias), spec)
        slots.append(slot)

        per_provider_allowed: dict[str, list[str]] = {}
        for gname in spec.get("models") or []:
            gcfg = groups.get(gname)
            if not isinstance(gcfg, dict):
                continue
            g_models = gcfg.get("models") or {}
            for pname in gcfg.get("providers") or []:
                if pname not in providers_out:
                    continue
                pcfg = providers_cfg.get(pname) or {}
                include_billing = bool(pcfg.get("billing"))
                raw_specs = g_models.get(pname) if pname in g_models else pcfg.get("models")
                resolved = _resolve_model_specs(raw_specs or [], roles, include_billing=include_billing)
                if not resolved:
                    continue
                bucket = per_provider_allowed.setdefault(pname, [])
                for mid in resolved:
                    if mid not in bucket:
                        bucket.append(mid)

        provider_configs = [
            {
                "provider": pname,
                "weight": 1.0,
                "allowed_models": allowed_models,
                "allow_all_keys": True,
            }
            for pname, allowed_models in per_provider_allowed.items()
        ]

        vk_obj: dict[str, Any] = {
            "id": f"vk-{alias}",
            "name": str(alias),
            "value": f"env.{slot}",
            "is_active": True,
            "provider_configs": provider_configs,
        }
        if spec.get("max_budget_usd") is not None:
            vk_obj["budgets"] = [
                {
                    "max_limit": float(spec["max_budget_usd"]),
                    "reset_duration": str(spec.get("budget_duration") or "1d"),
                }
            ]
        entries.append(vk_obj)
    return entries, slots


def build_bifrost_config(
    pool: dict[str, Any],
    present_env_names: set[str],
    *,
    models_path: pathlib.Path | None = None,
    env_values: Mapping[str, str] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    roles = _load_model_roles(models_path)
    providers_out: dict[str, Any] = {}
    summary: dict[str, int] = {}

    for pname, pcfg in (pool.get("providers") or {}).items():
        if not isinstance(pcfg, dict):
            continue
        slots = _collect_key_slots(pcfg)
        active_slots = [s for s in slots if s in present_env_names]
        if not active_slots:
            continue
        req_url_vars = pcfg.get("env_vars") or []
        if any(v not in present_env_names for v in req_url_vars):
            continue
        prov_models = _provider_models(pool, pname, pcfg, roles)
        raw_base = str(pcfg.get("api_base") or pcfg.get("base_url") or "")
        resolved_base = _fill_non_secret_url(raw_base, env_values, req_url_vars)
        native_providers = {"groq", "mistral", "gemini", "openai", "anthropic"}
        network_cfg: dict[str, Any] = {
            "default_request_timeout_in_seconds": 30,
            "max_retries": 1,
        }
        provider_entry: dict[str, Any] = {
            "keys": [
                {
                    "name": s,
                    "value": f"env.{s}",
                    "models": list(prov_models),
                    "weight": 1.0,
                }
                for s in active_slots
            ],
            "network_config": network_cfg,
        }
        if pname not in native_providers:
            # Bifrost appends /v1/chat/completions for custom OpenAI-compatible providers.
            clean_base = resolved_base[:-3] if resolved_base.endswith("/v1") else resolved_base
            if clean_base:
                network_cfg["base_url"] = clean_base
            provider_entry["custom_provider_config"] = {
                "base_provider_type": "openai",
                "allowed_requests": {
                    "chat_completion": True,
                    "chat_completion_stream": True,
                    "list_models": True,
                    "embedding": False,
                },
            }
        providers_out[pname] = provider_entry
        summary[pname] = len(active_slots)

    virtual_keys, vk_slots = _build_virtual_keys(pool, providers_out, roles)

    cfg = {
        "framework": {
            "pricing": {
                "pricing_url": "file:///app/data/pricing.json",
                "model_parameters_url": "file:///app/data/model_parameters.json",
                "pricing_sync_interval": 86400,
                "mcp_library_url": "file:///app/data/mcp_library.json",
                "mcp_library_sync_interval": 0,
            }
        },
        "governance": {
            "virtual_keys": virtual_keys,
        },
        "client": {
            "drop_excess_requests": False,
            "initial_pool_size": 300,
            "prometheus_labels": ["roxira-gateway-next"],
            "mcp_library_sync_interval": 0,
            "live_models_sync_interval": 0,
        },
        "providers": providers_out,
    }
    meta = {
        "active_providers": len(providers_out),
        "total_active_keys": sum(summary.values()),
        "keys_per_provider": summary,
        "virtual_keys": len(virtual_keys),
        "active_virtual_keys": sum(1 for s in vk_slots if s in present_env_names),
        "setup_token_present": "BIFROST_SETUP_TOKEN" in present_env_names,
    }
    return cfg, meta


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Render Bifrost config from config/key_pool.yaml (zero secret output).")
    ap.add_argument("--pool", default=str(DEFAULT_POOL), help="Path to config/key_pool.yaml")
    ap.add_argument("--models", default=str(DEFAULT_MODELS), help="Path to config/models.yaml")
    ap.add_argument("--env-file", default="/opt/roxira_platform/.env", help="Path to .env file")
    ap.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR), help="Output directory for generated files")
    ap.add_argument("--apply", action="store_true", help="Write generated/bifrost-config.json and mode-600 bifrost.env")
    ap.add_argument("--json", action="store_true", help="Emit JSON summary")
    args = ap.parse_args(argv)

    pool = yaml.safe_load(pathlib.Path(args.pool).read_text(encoding="utf-8")) or {}
    env_map = parse_env_file(pathlib.Path(args.env_file))
    proxy_env_vars = resolve_bifrost_proxy_env(env_map, os.environ)
    cfg, meta = build_bifrost_config(
        pool,
        set(env_map.keys()),
        models_path=pathlib.Path(args.models),
        env_values=env_map,
    )
    meta["proxy_configured"] = bool(proxy_env_vars)

    mode = "apply" if args.apply else "dry-run"
    if args.apply:
        out_dir = pathlib.Path(args.out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "data").mkdir(parents=True, exist_ok=True)
        cfg_path = out_dir / "bifrost-config.json"
        cfg_path.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
        os.chmod(cfg_path, 0o644)
        for fname, seed in (
            ("pricing.json", {}),
            ("model_parameters.json", {}),
            ("mcp_library.json", {"servers": []}),
        ):
            sp = out_dir / fname
            if not sp.exists():
                sp.write_text(json.dumps(seed, indent=2) + "\n", encoding="utf-8")
            os.chmod(sp, 0o644)

        used_slots = {k["name"] for p in cfg["providers"].values() for k in p.get("keys", [])}
        for alias, spec in ((pool.get("gateway") or {}).get("virtual_keys") or {}).items():
            if isinstance(spec, dict):
                used_slots.add(virtual_key_env_slot(str(alias), spec))
        for extra in OPTIONAL_PASSTHROUGH_ENVS:
            if extra in env_map:
                used_slots.add(extra)
        rendered_env: dict[str, str] = {k: env_map[k] for k in sorted(used_slots) if k in env_map}
        rendered_env.update(proxy_env_vars)

        env_path = out_dir / "bifrost.env"
        lines = [f"{k}={rendered_env[k]}\n" for k in sorted(rendered_env)]
        env_path.write_text("".join(lines), encoding="utf-8")
        os.chmod(env_path, 0o600)

    report = {"mode": mode, **meta}
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(
            f"bifrost-render ({mode}): providers={meta['active_providers']} "
            f"keys={meta['total_active_keys']} virtual_keys={meta['virtual_keys']}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
