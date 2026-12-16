"""Read-only telemetry aggregator for Roxira's 3-lane Factory and Strategy Ledgers.

Reads:
  - Batch JSON reports produced by `scripts/dev/run_factory_batch.py`
  - Single-run JSON reports or JSONL ledger entries (`agent_ledger.jsonl`)
  - Lane ledger documents matching `docs/ops/LEDGER_LANE*.md`

Computes:
  - Per-lane PR/wave status across Lanes 1, 2, and 3
  - First-pass success rate (succeeded runs with `self_heal_rounds == 0`)
  - Average Self-Heal rounds across runs
  - Total spend and average estimated USD cost per PR
  - Provider breakdown (runs & spend)
"""

from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Iterable

from src.factory_pipeline import provider_pool

_LANE_FILE_RE = re.compile(r"LEDGER_LANE(\d+)[^/]*\.md$", re.IGNORECASE)
_PR_NUM_RE = re.compile(r"#(\d+)")
_SUCCESS_STATUSES = frozenset({"pr-opened", "ok", "merged", "completed"})


@dataclass(frozen=True)
class LedgerPrEntry:
    lane: int
    source_file: str
    wave: str
    pr_ref: str
    branch: str
    status: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class RunTelemetryEntry:
    issue: int
    status: str
    provider: str
    model: str
    self_heal_rounds: int
    cost_usd: float
    pr_url: str
    source: str


def parse_ledger_markdown(path: Path) -> tuple[int, list[LedgerPrEntry]]:
    """Parse PR table rows from a `docs/ops/LEDGER_LANE<N>*.md` file."""
    m = _LANE_FILE_RE.search(path.name)
    lane = int(m.group(1)) if m else 0
    entries: list[LedgerPrEntry] = []
    text = path.read_text(encoding="utf-8", errors="ignore")

    for line in text.splitlines():
        s = line.strip()
        if not s.startswith("|") or not s.endswith("|"):
            continue
        cols = [c.strip() for c in s.strip("|").split("|")]
        if len(cols) < 4:
            continue
        # Skip header & separator rows
        if all(set(c) <= {"-", ":", " "} for c in cols):
            continue
        first_lower = cols[0].lower()
        if first_lower in ("wave", "موج / بسته", "موج", "pr"):
            continue
        # Detect rows referencing a PR (#NNNN) or stacked wave PR
        joined = " ".join(cols)
        if not (_PR_NUM_RE.search(joined) or "stacked" in joined.lower() or "agent/" in joined):
            continue
        wave = cols[0].replace("**", "").strip()
        pr_ref = cols[1].replace("`", "").strip()
        branch = cols[2].replace("`", "").strip() if len(cols) > 2 else ""
        status = cols[-1].replace("`", "").strip()
        entries.append(
            LedgerPrEntry(
                lane=lane,
                source_file=path.name,
                wave=wave,
                pr_ref=pr_ref,
                branch=branch,
                status=status,
            )
        )
    return lane, entries


def load_run_entries_from_file(path: Path) -> list[RunTelemetryEntry]:
    """Load run records from a batch JSON report, single-issue JSON report, or JSONL ledger."""
    if not path.is_file():
        return []
    raw = path.read_text(encoding="utf-8", errors="ignore").strip()
    if not raw:
        return []

    records: list[dict[str, Any]] = []
    if path.suffix.lower() == ".jsonl":
        for ln in raw.splitlines():
            ln = ln.strip()
            if not ln:
                continue
            try:
                obj = json.loads(ln)
                if isinstance(obj, dict):
                    records.append(obj)
            except ValueError:
                continue
    else:
        try:
            obj = json.loads(raw)
        except ValueError:
            return []
        if isinstance(obj, dict) and isinstance(obj.get("results"), list):
            records.extend(r for r in obj["results"] if isinstance(r, dict))
        elif isinstance(obj, dict):
            records.append(obj)
        elif isinstance(obj, list):
            records.extend(r for r in obj if isinstance(r, dict))

    out: list[RunTelemetryEntry] = []
    for r in records:
        status = str(r.get("status") or "unknown")
        if status == "dry-run":
            continue
        issue = int(r.get("issue") or r.get("issue_number") or 0)
        heal_rounds = int(r.get("self_heal_rounds") or 0)
        cost_usd = float(r.get("cost_usd") or r.get("usd") or 0.0)
        out.append(
            RunTelemetryEntry(
                issue=issue,
                status=status,
                provider=str(r.get("provider") or "unknown"),
                model=str(r.get("model") or ""),
                self_heal_rounds=max(0, heal_rounds),
                cost_usd=max(0.0, cost_usd),
                pr_url=str(r.get("pr_url") or ""),
                source=path.name,
            )
        )
    return out


def collect_factory_telemetry(
    *,
    docs_ops_dir: Path,
    report_paths: Iterable[Path] = (),
    reports_dir: Path | None = None,
    ledger_jsonl: Path | None = None,
) -> dict[str, Any]:
    """Aggregate read-only telemetry across Lane 1/2/3 ledgers and Factory batch/run reports."""
    lanes: dict[str, dict[str, Any]] = {
        "lane1": {"ledger_files": [], "pr_count": 0, "open_prs": 0, "entries": []},
        "lane2": {"ledger_files": [], "pr_count": 0, "open_prs": 0, "entries": []},
        "lane3": {"ledger_files": [], "pr_count": 0, "open_prs": 0, "entries": []},
    }

    if docs_ops_dir.is_dir():
        for md in sorted(docs_ops_dir.glob("LEDGER_LANE*.md")):
            lane_num, rows = parse_ledger_markdown(md)
            key = f"lane{lane_num}"
            if key not in lanes:
                lanes[key] = {"ledger_files": [], "pr_count": 0, "open_prs": 0, "entries": []}
            lanes[key]["ledger_files"].append(md.name)
            lanes[key]["pr_count"] += len(rows)
            lanes[key]["open_prs"] += sum(1 for r in rows if "OPEN" in r.status.upper())
            lanes[key]["entries"].extend(r.to_dict() for r in rows)

    files_to_read: list[Path] = [Path(p) for p in report_paths]
    if reports_dir and reports_dir.is_dir():
        files_to_read.extend(sorted(reports_dir.glob("*.json")))
        files_to_read.extend(sorted(reports_dir.glob("*.jsonl")))
    if ledger_jsonl and ledger_jsonl.is_file():
        files_to_read.append(ledger_jsonl)

    seen_files: set[Path] = set()
    runs: list[RunTelemetryEntry] = []
    for f in files_to_read:
        rf = f.resolve()
        if rf in seen_files:
            continue
        seen_files.add(rf)
        runs.extend(load_run_entries_from_file(rf))

    runs_total = len(runs)
    succeeded = [r for r in runs if r.status in _SUCCESS_STATUSES]
    first_pass = [r for r in succeeded if r.self_heal_rounds == 0]
    prs_opened = [r for r in runs if r.pr_url or r.status == "pr-opened"]

    total_cost_usd = round(sum(r.cost_usd for r in runs), 6)
    avg_self_heal_rounds = round(
        (sum(r.self_heal_rounds for r in runs) / runs_total) if runs_total else 0.0,
        3,
    )
    first_pass_rate = round((len(first_pass) / runs_total) if runs_total else 0.0, 4)
    success_rate = round((len(succeeded) / runs_total) if runs_total else 0.0, 4)
    avg_cost_per_pr_usd = round(
        (total_cost_usd / len(prs_opened)) if prs_opened else 0.0,
        6,
    )

    provider_breakdown: dict[str, dict[str, Any]] = {}
    for r in runs:
        slot = provider_breakdown.setdefault(r.provider, {"runs": 0, "succeeded": 0, "cost_usd": 0.0})
        slot["runs"] += 1
        if r.status in _SUCCESS_STATUSES:
            slot["succeeded"] += 1
        slot["cost_usd"] = round(slot["cost_usd"] + r.cost_usd, 6)

    return {
        "lanes": lanes,
        "summary": {
            "runs_total": runs_total,
            "succeeded_total": len(succeeded),
            "prs_opened": len(prs_opened),
            "success_rate": success_rate,
            "first_pass_success_count": len(first_pass),
            "first_pass_success_rate": first_pass_rate,
            "avg_self_heal_rounds": avg_self_heal_rounds,
            "total_cost_usd": total_cost_usd,
            "avg_cost_per_pr_usd": avg_cost_per_pr_usd,
        },
        "providers": provider_breakdown,
    }


def render_dashboard_markdown(telemetry: dict[str, Any]) -> str:
    """Render a concise, secret-redacted Markdown dashboard across all 3 lanes."""
    s = telemetry["summary"]
    lines = [
        "# Roxira Factory Telemetry Dashboard (3-Lane View)",
        "",
        "## Execution Metrics",
        "",
        "| Metric | Value |",
        "| --- | --- |",
        f"| Total Runs (non-dry-run) | {s['runs_total']} |",
        f"| Succeeded / PRs Opened | {s['succeeded_total']} / {s['prs_opened']} ({s['success_rate'] * 100:.1f}%) |",
        f"| First-Pass Success Rate | {s['first_pass_success_count']}/{s['runs_total']} ({s['first_pass_success_rate'] * 100:.1f}%) |",
        f"| Avg Self-Heal Rounds | {s['avg_self_heal_rounds']:.2f} |",
        f"| Total Spend (USD) | ${s['total_cost_usd']:.4f} |",
        f"| Avg Estimated Cost / PR | ${s['avg_cost_per_pr_usd']:.4f} |",
        "",
        "## 3-Lane Ledger Overview",
        "",
        "| Lane | Ledger File(s) | Tracked PRs / Waves | Open |",
        "| --- | --- | --- | --- |",
    ]
    for lane_key in ("lane1", "lane2", "lane3"):
        info = telemetry["lanes"].get(lane_key, {})
        files = ", ".join(info.get("ledger_files") or []) or "(no ledger file yet)"
        lines.append(
            f"| {lane_key.upper()} | `{files}` | {info.get('pr_count', 0)} | {info.get('open_prs', 0)} |"
        )

    if telemetry.get("providers"):
        lines.extend(
            [
                "",
                "## Provider Breakdown",
                "",
                "| Provider | Runs | Succeeded | Cost (USD) |",
                "| --- | --- | --- | --- |",
            ]
        )
        for prov, stats in sorted(telemetry["providers"].items()):
            lines.append(
                f"| `{prov}` | {stats['runs']} | {stats['succeeded']} | ${stats['cost_usd']:.4f} |"
            )

    return provider_pool.redact_secrets("\n".join(lines) + "\n")
