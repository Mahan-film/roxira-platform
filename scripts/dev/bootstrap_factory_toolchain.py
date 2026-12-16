#!/usr/bin/env python3
"""User-space bootstrapper for Permissive-licensed next-gen factory tools (`uv`, `ty`, `oxfmt`).

Strict `--dry-run` default: reports current installation status, versions, licenses,
and user-space install commands (zero `sudo`, zero root system mutation).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
from pathlib import Path
import sys
from dataclasses import asdict, dataclass
from typing import Any, Callable, Mapping

PERMISSIVE_TOOLS: tuple[dict[str, Any], ...] = (
    {
        "tool": "uv",
        "license": "MIT / Apache-2.0",
        "kind": "python-package-manager",
        "install_cmd": ["python3", "-m", "pip", "install", "--user", "--upgrade", "uv"],
    },
    {
        "tool": "ty",
        "license": "MIT",
        "kind": "python-type-checker",
        "install_cmd": ["python3", "-m", "pip", "install", "--user", "--upgrade", "ty"],
    },
    {
        "tool": "oxfmt",
        "license": "MIT",
        "kind": "ts-formatter",
        "install_cmd": ["npm", "install", "--prefix", str(Path.home() / ".local"), "--no-fund", "--no-audit", "oxfmt"],
    },
)


@dataclass(frozen=True)
class ToolStatus:
    tool: str
    license: str
    kind: str
    installed: bool
    path: str
    version: str
    install_cmd: list[str]
    action: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def default_run(args: list[str], timeout: int = 300) -> tuple[int, str]:
    proc = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    out = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
    return proc.returncode, out


def inspect_tools(
    *,
    env: Mapping[str, str] | None = None,
    runner: Callable[[list[str], int], tuple[int, str]] = default_run,
) -> list[ToolStatus]:
    env_map = os.environ if env is None else env
    statuses: list[ToolStatus] = []
    for spec in PERMISSIVE_TOOLS:
        name = str(spec["tool"])
        hit = shutil.which(name, path=env_map.get("PATH"))
        ver = ""
        if hit:
            rc, out = runner([hit, "--version"], 15)
            if rc == 0 and out:
                ver = out.splitlines()[0].strip()
        statuses.append(
            ToolStatus(
                tool=name,
                license=str(spec["license"]),
                kind=str(spec["kind"]),
                installed=bool(hit),
                path=hit or "",
                version=ver,
                install_cmd=list(spec["install_cmd"]),
                action="already-installed" if hit else "install-user-space",
            )
        )
    return statuses


def run_bootstrap(
    *,
    apply_mode: bool = False,
    env: Mapping[str, str] | None = None,
    runner: Callable[[list[str], int], tuple[int, str]] = default_run,
) -> dict[str, Any]:
    tools = inspect_tools(env=env, runner=runner)
    applied_steps: list[dict[str, Any]] = []

    if apply_mode:
        for t in tools:
            if t.installed:
                applied_steps.append({"tool": t.tool, "status": "skipped-installed", "path": t.path})
                continue
            rc, out = runner(t.install_cmd, 300)
            applied_steps.append(
                {
                    "tool": t.tool,
                    "status": "installed" if rc == 0 else "failed",
                    "returncode": rc,
                    "output_tail": out[-400:],
                }
            )
        tools = inspect_tools(env=env, runner=runner)

    return {
        "mode": "apply" if apply_mode else "dry-run",
        "license_policy": "permissive-only (MIT / Apache-2.0)",
        "sudo_used": False,
        "tools": [t.to_dict() for t in tools],
        "applied_steps": applied_steps,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Permissive-only user-space factory toolchain bootstrapper")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", default=True, help="Inspect & report plan only (default)")
    mode.add_argument("--apply", action="store_true", help="Install missing Permissive tools in user space (no sudo)")
    args = ap.parse_args(argv)

    rep = run_bootstrap(apply_mode=bool(args.apply))
    print(json.dumps(rep, indent=2, ensure_ascii=False))
    failed = [s for s in rep.get("applied_steps") or [] if s.get("status") == "failed"]
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
