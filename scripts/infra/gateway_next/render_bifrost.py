#!/usr/bin/env python3
"""Render Bifrost (Apache-2.0, v2.9.1) gateway config from config/key_pool.yaml + .env.

Defaults strictly to --dry-run and NEVER prints API key values or setup tokens in stdout, stderr, or JSON.
Note: In Bifrost v2.x, /app/data/config.json seeds /app/data/config.db on first boot; admin /api/*
routes remain protected until BIFROST_SETUP_TOKEN is supplied in the server .env.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
from typing import Any

import yaml

ROOT = pathlib.Path(__file__).resolve().parents[3]
DEFAULT_POOL = ROOT / "config" / "key_pool.yaml"
DEFAULT_OUT_DIR = pathlib.Path(__file__).resolve().parent / "generated"
OPTIONAL_PASSTHROUGH_ENVS = ("BIFROST_SETUP_TOKEN",)


def parse_env_file(env_path: pathlib.Path) -> dict[str, str]:
    if not env_path.is_file():
        return {}
    out: dict[str, str] = {}
    for raw in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and v:
            out[k] = v
    return out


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


def build_bifrost_config(pool: dict[str, Any], present_env_names: set[str]) -> tuple[dict[str, Any], dict[str, Any]]:
    providers_out: dict[str, Any] = {}
    summary: dict[str, int] = {}

    for pname, pcfg in (pool.get("providers") or {}).items():
        if not isinstance(pcfg, dict):
            continue
        slots = _collect_key_slots(pcfg)
        active_slots = [s for s in slots if s in present_env_names]
        if not active_slots:
            continue
        providers_out[pname] = {
            "keys": [{"name": s, "value": f"env.{s}", "weight": 1.0} for s in active_slots],
            "network_config": {
                "base_url": pcfg.get("api_base") or "",
                "default_request_timeout_in_seconds": 30,
                "max_retries": 1,
            },
        }
        summary[pname] = len(active_slots)

    cfg = {
        "client": {
            "drop_excess_requests": False,
            "initial_pool_size": 300,
            "prometheus_labels": ["roxira-gateway-next"],
        },
        "providers": providers_out,
    }
    meta = {
        "active_providers": len(providers_out),
        "total_active_keys": sum(summary.values()),
        "keys_per_provider": summary,
        "setup_token_present": "BIFROST_SETUP_TOKEN" in present_env_names,
    }
    return cfg, meta


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Render Bifrost config from config/key_pool.yaml (zero secret output).")
    ap.add_argument("--pool", default=str(DEFAULT_POOL), help="Path to config/key_pool.yaml")
    ap.add_argument("--env-file", default="/opt/roxira_platform/.env", help="Path to .env file")
    ap.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR), help="Output directory for generated files")
    ap.add_argument("--apply", action="store_true", help="Write generated/bifrost-config.json and mode-600 bifrost.env")
    ap.add_argument("--json", action="store_true", help="Emit JSON summary")
    args = ap.parse_args(argv)

    pool = yaml.safe_load(pathlib.Path(args.pool).read_text(encoding="utf-8")) or {}
    env_map = parse_env_file(pathlib.Path(args.env_file))
    cfg, meta = build_bifrost_config(pool, set(env_map.keys()))

    mode = "apply" if args.apply else "dry-run"
    if args.apply:
        out_dir = pathlib.Path(args.out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "data").mkdir(parents=True, exist_ok=True)
        cfg_path = out_dir / "bifrost-config.json"
        cfg_path.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
        os.chmod(cfg_path, 0o640)

        used_slots = {k["name"] for p in cfg["providers"].values() for k in p.get("keys", [])}
        for extra in OPTIONAL_PASSTHROUGH_ENVS:
            if extra in env_map:
                used_slots.add(extra)
        env_path = out_dir / "bifrost.env"
        lines = [f"{k}={env_map[k]}\n" for k in sorted(used_slots) if k in env_map]
        env_path.write_text("".join(lines), encoding="utf-8")
        os.chmod(env_path, 0o600)

    report = {"mode": mode, **meta}
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"bifrost-render ({mode}): providers={meta['active_providers']} keys={meta['total_active_keys']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
