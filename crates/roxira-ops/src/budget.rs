#![forbid(unsafe_code)]

use crate::host::{collect_host_health, MemorySummary};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct BudgetItem {
    pub name: String,
    pub lane: String,
    pub cap_mib: u64,
    pub category: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct HostBudgetReport {
    pub ram_total_mib: u64,
    pub ram_available_mib: u64,
    pub swap_free_mib: u64,
    pub baseline_active_containers_mib: u64,
    pub peak_cutover_delta_mib: u64,
    pub os_kernel_safety_floor_mib: u64,
    pub projected_free_after_cutover_mib: i64,
    pub risk_level: String,
    pub oom_risk_low: bool,
    pub items: Vec<BudgetItem>,
}

pub fn evaluate_budget_from_memory(
    mem: &MemorySummary,
    baseline_containers_mib: u64,
) -> HostBudgetReport {
    let items = vec![
        BudgetItem {
            name: "existing_active_containers_baseline".into(),
            lane: "shared_host".into(),
            cap_mib: baseline_containers_mib,
            category: "baseline".into(),
        },
        BudgetItem {
            name: "valkey_8_side_by_side".into(),
            lane: "lane1_ops".into(),
            cap_mib: 256,
            category: "cutover_delta".into(),
        },
        BudgetItem {
            name: "bifrost_v2_9_1_gateway".into(),
            lane: "lane2_infra".into(),
            cap_mib: 256,
            category: "cutover_delta".into(),
        },
        BudgetItem {
            name: "litellm_warm_rollback_slot".into(),
            lane: "lane2_infra".into(),
            cap_mib: 512,
            category: "cutover_delta".into(),
        },
        BudgetItem {
            name: "postgres17_and_qdrant_22_collections_buffer".into(),
            lane: "shared_host".into(),
            cap_mib: 1024,
            category: "cutover_delta".into(),
        },
        BudgetItem {
            name: "lane3_durable_workflows_and_factory_burst".into(),
            lane: "lane3_factory".into(),
            cap_mib: 1024,
            category: "cutover_delta".into(),
        },
        BudgetItem {
            name: "os_kernel_page_cache_safety_floor".into(),
            lane: "os".into(),
            cap_mib: 2048,
            category: "safety_floor".into(),
        },
    ];
    let peak_cutover_delta_mib: u64 = items
        .iter()
        .filter(|i| i.category == "cutover_delta")
        .map(|i| i.cap_mib)
        .sum();
    let safety_floor_mib: u64 = 2048;
    let avail_i64 = i64::try_from(mem.ram_available_mib).unwrap_or(i64::MAX);
    let delta_i64 = i64::try_from(peak_cutover_delta_mib).unwrap_or(0);
    let floor_i64 = i64::try_from(safety_floor_mib).unwrap_or(0);
    let projected_free = avail_i64
        .saturating_sub(delta_i64)
        .saturating_sub(floor_i64);

    let (risk_level, oom_risk_low) = if projected_free >= 4096 {
        ("low".to_string(), true)
    } else if projected_free >= 1024 {
        ("medium".to_string(), false)
    } else {
        ("high".to_string(), false)
    };

    HostBudgetReport {
        ram_total_mib: mem.ram_total_mib,
        ram_available_mib: mem.ram_available_mib,
        swap_free_mib: mem.swap_free_mib,
        baseline_active_containers_mib: baseline_containers_mib,
        peak_cutover_delta_mib,
        os_kernel_safety_floor_mib: safety_floor_mib,
        projected_free_after_cutover_mib: projected_free,
        risk_level,
        oom_risk_low,
        items,
    }
}

pub fn collect_host_budget(baseline_containers_mib: u64) -> HostBudgetReport {
    evaluate_budget_from_memory(&collect_host_health().memory, baseline_containers_mib)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn models_peak_dual_run_cutover_budget_and_risk_levels() {
        let mem_24g = MemorySummary {
            ram_total_mib: 23425,
            ram_available_mib: 18500,
            ram_used_mib: 4925,
            swap_total_mib: 8191,
            swap_free_mib: 8159,
            swap_used_mib: 32,
        };
        let rep = evaluate_budget_from_memory(&mem_24g, 3072);
        assert_eq!(rep.peak_cutover_delta_mib, 3072);
        assert_eq!(rep.projected_free_after_cutover_mib, 18500 - 3072 - 2048);
        assert_eq!(rep.risk_level, "low");
        assert!(rep.oom_risk_low);

        let tight_mem = MemorySummary {
            ram_available_mib: 4500,
            ..mem_24g
        };
        assert_eq!(
            evaluate_budget_from_memory(&tight_mem, 3072).risk_level,
            "high"
        );
    }
}
