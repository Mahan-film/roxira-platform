#!/usr/bin/env python3
"""Render the declarative Apache-2.0 cloudflared tunnel configuration."""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

TEMPLATE_PATH = Path(__file__).resolve().parent / "cloudflared-config.yml.tmpl"
TUNNEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$")


def render_cloudflared_config(
    *,
    tunnel_id: str,
    credentials_file: str,
    local_port: int = 8080,
    template_path: Path = TEMPLATE_PATH,
) -> str:
    tid = tunnel_id.strip()
    if not TUNNEL_ID_RE.match(tid) or "REPLACE" in tid.upper() or "CHANGEME" in tid.upper():
        raise ValueError(f"Invalid tunnel_id: {tunnel_id!r}")

    creds = credentials_file.strip()
    if not creds or any(ch in creds for ch in ("\n", "\r")):
        raise ValueError("Invalid credentials_file path")

    if not (1024 <= int(local_port) <= 65535):
        raise ValueError(f"local_port out of range: {local_port}")

    raw = template_path.read_text(encoding="utf-8")
    return (
        raw.replace("__TUNNEL_ID__", tid)
        .replace("__CREDENTIALS_FILE__", creds)
        .replace("__LOCAL_PORT__", str(int(local_port)))
    )


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Render cloudflared tunnel config from template")
    parser.add_argument("--tunnel-id", required=True)
    parser.add_argument("--credentials-file", required=True)
    parser.add_argument("--local-port", type=int, default=8080)
    parser.add_argument("--output", type=Path, default=None)
    parser.add_argument("--dry-run", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    rendered = render_cloudflared_config(
        tunnel_id=args.tunnel_id,
        credentials_file=args.credentials_file,
        local_port=args.local_port,
    )
    if args.dry_run or args.output is None:
        sys.stdout.write(rendered)
        return 0
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(rendered, encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
