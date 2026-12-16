#!/usr/bin/env python3
"""Read-only CLI dashboard for Roxira Factory telemetry & 3-lane ledger status.

Reads `docs/ops/LEDGER_LANE*.md`, optional batch/single-run JSON reports, and
optional `agent_ledger.jsonl` without modifying any file or live service.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from src.factory_pipeline.factory_telemetry import (  # noqa: E402
    collect_factory_telemetry,
    render_dashboard_markdown,
)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Read-only Roxira 3-lane Factory telemetry dashboard")
    ap.add_argument("--docs-ops-dir", type=Path, default=REPO_ROOT / "docs" / "ops")
    ap.add_argument("--reports-dir", type=Path, default=None, help="Directory of batch/run JSON reports")
    ap.add_argument("--report", action="append", type=Path, default=[], help="Specific JSON/JSONL report file")
    ap.add_argument("--ledger-jsonl", type=Path, default=None, help="Optional agent_ledger.jsonl path")
    ap.add_argument("--format", choices=("markdown", "json", "both"), default="markdown")
    ap.add_argument("--output-json", type=Path, default=None)
    ap.add_argument("--output-md", type=Path, default=None)
    args = ap.parse_args(argv)

    telemetry = collect_factory_telemetry(
        docs_ops_dir=args.docs_ops_dir,
        report_paths=args.report,
        reports_dir=args.reports_dir,
        ledger_jsonl=args.ledger_jsonl,
    )
    json_out = json.dumps(telemetry, indent=2, ensure_ascii=False)
    md_out = render_dashboard_markdown(telemetry)

    if args.output_json:
        args.output_json.write_text(json_out + "\n", encoding="utf-8")
    if args.output_md:
        args.output_md.write_text(md_out, encoding="utf-8")

    if args.format == "json":
        print(json_out)
    elif args.format == "markdown":
        print(md_out, end="")
    else:
        print(md_out)
        print(json_out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
