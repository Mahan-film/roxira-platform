#![forbid(unsafe_code)]

use serde::Serialize;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
pub struct ArtifactPresence {
    pub id: String,
    pub path: String,
    pub present: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LaneLedgerSummary {
    pub lane: String,
    pub path: String,
    pub present: bool,
    pub status_counts: BTreeMap<String, usize>,
    pub total_tracked_rows: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct CutoverStage {
    pub order: u8,
    pub name: String,
    pub owner_lane: String,
    pub depends_on: Option<String>,
    pub apply_command: String,
    pub rollback_command: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct BurnInPlanReport {
    pub unlock_utc: String,
    pub now_utc: String,
    pub burnin_locked: bool,
    pub seconds_until_unlock: i64,
    pub required_artifacts_checked: usize,
    pub required_artifacts_present: usize,
    pub missing_artifacts: Vec<String>,
    pub artifacts: Vec<ArtifactPresence>,
    pub lanes: Vec<LaneLedgerSummary>,
    pub aggregate_status_counts: BTreeMap<String, usize>,
    pub cutover_sequence: Vec<CutoverStage>,
    pub rollback_commands: Vec<String>,
    pub overall_ready: bool,
}

fn parse_ledger_statuses(raw: &str) -> (BTreeMap<String, usize>, usize) {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut total = 0usize;
    const KNOWN: &[&str] = &[
        "DONE",
        "READY_POST_BURNIN",
        "READY_WAVE_3B",
        "IN_PR",
        "IN_PROGRESS",
        "DIAGNOSED",
        "ACTIVE",
        "NEXT_WAVE",
    ];
    for line in raw.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('|') || trimmed.contains("---") {
            continue;
        }
        for cell in trimmed.split('|').map(str::trim) {
            let clean = cell.trim_matches('`').trim_matches('*').trim();
            let token = clean
                .split_whitespace()
                .next()
                .unwrap_or("")
                .trim_matches('`');
            if KNOWN.contains(&token) {
                *counts.entry(token.to_string()).or_insert(0) += 1;
                total += 1;
                break;
            }
        }
    }
    (counts, total)
}

pub fn build_burnin_plan(
    repo: &Path,
    unlock_utc: &str,
    now_utc: &str,
    burnin_locked: bool,
    seconds_until_unlock: i64,
) -> BurnInPlanReport {
    let artifact_specs = [
        (
            "lane1_valkey_cutover",
            "scripts/infra/valkey_next/cutover_valkey.py",
        ),
        (
            "lane1_valkey_compose",
            "scripts/infra/valkey_next/docker-compose.valkey.yml",
        ),
        ("lane1_ledger", "docs/ops/LEDGER_LANE1_OPS.md"),
        (
            "lane2_bifrost_cutover",
            "scripts/infra/gateway_next/cutover_bifrost.py",
        ),
        (
            "lane2_bifrost_compose",
            "scripts/infra/gateway_next/docker-compose.bifrost.yml",
        ),
        ("lane2_rust_ops_manifest", "crates/roxira-ops/Cargo.toml"),
        (
            "lane2_rust_chunker_manifest",
            "crates/roxira-chunker/Cargo.toml",
        ),
        ("lane2_ledger", "docs/ops/LEDGER_LANE2_INFRA.md"),
        (
            "lane3_durable_module",
            "output_apps/enterprise_hub/modules/durable_workflows",
        ),
        ("central_state", "docs/STATE.md"),
    ];
    let mut artifacts = Vec::with_capacity(artifact_specs.len());
    let mut missing_artifacts = Vec::new();
    for (id, rel) in artifact_specs {
        let present = repo.join(rel).exists();
        if !present {
            missing_artifacts.push(rel.to_string());
        }
        artifacts.push(ArtifactPresence {
            id: id.to_string(),
            path: rel.to_string(),
            present,
        });
    }

    let ledger_specs = [
        ("lane1_ops", "docs/ops/LEDGER_LANE1_OPS.md"),
        ("lane2_infra", "docs/ops/LEDGER_LANE2_INFRA.md"),
        ("lane3_factory", "docs/ops/LEDGER_LANE3_FACTORY.md"),
    ];
    let mut lanes = Vec::new();
    let mut aggregate: BTreeMap<String, usize> = BTreeMap::new();
    for (lane, rel) in ledger_specs {
        if let Ok(raw) = fs::read_to_string(repo.join(rel)) {
            let (counts, total) = parse_ledger_statuses(&raw);
            for (k, v) in &counts {
                *aggregate.entry(k.clone()).or_insert(0) += v;
            }
            lanes.push(LaneLedgerSummary {
                lane: lane.to_string(),
                path: rel.to_string(),
                present: true,
                status_counts: counts,
                total_tracked_rows: total,
            });
        } else {
            lanes.push(LaneLedgerSummary {
                lane: lane.to_string(),
                path: rel.to_string(),
                present: false,
                status_counts: BTreeMap::new(),
                total_tracked_rows: 0,
            });
        }
    }

    let cutover_sequence = vec![
        CutoverStage {
            order: 1,
            name: "Data Layer: Redis Restic Snapshot -> Valkey 8 (:6389) & Swap".to_string(),
            owner_lane: "lane1_ops".to_string(),
            depends_on: None,
            apply_command: "restic backup /srv/data && python3 scripts/infra/valkey_next/cutover_valkey.py --json && docker compose -f scripts/infra/valkey_next/docker-compose.valkey.yml up -d".to_string(),
            rollback_command: "docker compose -f scripts/infra/valkey_next/docker-compose.valkey.yml stop && docker start roxira_redis_prod".to_string(),
        },
        CutoverStage {
            order: 2,
            name: "AI Gateway: Bifrost v2.9.1 (:4010) Canary with Warm LiteLLM (:4000)".to_string(),
            owner_lane: "lane2_infra".to_string(),
            depends_on: Some("Data Layer: Redis Restic Snapshot -> Valkey 8 (:6389) & Swap".to_string()),
            apply_command: "crates/target/release/roxira-ops cutover-check --json && python3 scripts/infra/gateway_next/render_bifrost.py --env-file /opt/roxira_platform/.env --apply --json && docker compose -f scripts/infra/gateway_next/docker-compose.bifrost.yml up -d".to_string(),
            rollback_command: "docker compose -f scripts/infra/gateway_next/docker-compose.bifrost.yml stop bifrost && curl -fsS http://127.0.0.1:4000/health/liveliness".to_string(),
        },
        CutoverStage {
            order: 3,
            name: "Durable Workflows Migrations (1789900111000..1789900113000) & Factory Batch".to_string(),
            owner_lane: "lane3_factory".to_string(),
            depends_on: Some("AI Gateway: Bifrost v2.9.1 (:4010) Canary with Warm LiteLLM (:4000)".to_string()),
            apply_command: "Apply migrations 1789900111000..1789900113000, set DURABLE_WORKFLOW_SCHEDULER_ENABLED=1 (keep DURABLE_WORKFLOWS_BRIDGE_ENABLED=0 during canary), and run roxira-chunker audit-corpus + export-qdrant-jsonl".to_string(),
            rollback_command: "Set DURABLE_WORKFLOW_SCHEDULER_ENABLED=0 and FACTORY_ENABLED=false; retain prior Qdrant snapshot".to_string(),
        },
    ];
    let rollback_commands = cutover_sequence
        .iter()
        .rev()
        .map(|s| {
            format!(
                "[Rollback Step {} - {}] {}",
                s.order, s.name, s.rollback_command
            )
        })
        .collect();
    let present_count = artifacts.iter().filter(|a| a.present).count();
    let all_ledgers_present = lanes.iter().all(|l| l.present);
    BurnInPlanReport {
        unlock_utc: unlock_utc.to_string(),
        now_utc: now_utc.to_string(),
        burnin_locked,
        seconds_until_unlock,
        required_artifacts_checked: artifacts.len(),
        required_artifacts_present: present_count,
        overall_ready: !burnin_locked && missing_artifacts.is_empty() && all_ledgers_present,
        missing_artifacts,
        artifacts,
        lanes,
        aggregate_status_counts: aggregate,
        cutover_sequence,
        rollback_commands,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_statuses_and_tracks_10_pr1803_artifacts() {
        let (counts, total) = parse_ledger_statuses(
            "| A | X | `DONE` | #1 |\n| B | Y | `READY_POST_BURNIN` | #2 |\n",
        );
        assert_eq!(
            (total, counts.get("DONE"), counts.get("READY_POST_BURNIN")),
            (2, Some(&1), Some(&1))
        );
        let rep = build_burnin_plan(
            Path::new("/nonexistent_repo_check"),
            "2026-12-16T14:07:26Z",
            "2026-12-15T09:00:00Z",
            true,
            104846,
        );
        assert_eq!(rep.required_artifacts_checked, 10);
        assert_eq!(rep.missing_artifacts.len(), 10);
        assert_eq!(rep.cutover_sequence.len(), 3);
        assert!(rep.rollback_commands[0].starts_with("[Rollback Step 3"));
    }
}
