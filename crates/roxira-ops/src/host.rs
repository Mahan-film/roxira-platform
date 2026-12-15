#![forbid(unsafe_code)]

use serde::Serialize;
use std::fs;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Serialize)]
pub struct MemorySummary {
    pub ram_total_mib: u64,
    pub ram_available_mib: u64,
    pub ram_used_mib: u64,
    pub swap_total_mib: u64,
    pub swap_free_mib: u64,
    pub swap_used_mib: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct LoadSummary {
    pub load_1m: f64,
    pub load_5m: f64,
    pub load_15m: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiskSummary {
    pub mount: String,
    pub exists: bool,
    pub total_gib: f64,
    pub available_gib: f64,
    pub used_pct: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct HostHealthReport {
    pub memory: MemorySummary,
    pub load: LoadSummary,
    pub disks: Vec<DiskSummary>,
    pub overall_ok: bool,
}

pub fn parse_proc_meminfo(raw: &str) -> MemorySummary {
    let mut mem_total_kb = 0u64;
    let mut mem_avail_kb = 0u64;
    let mut swap_total_kb = 0u64;
    let mut swap_free_kb = 0u64;

    for line in raw.lines() {
        let mut parts = line.split_whitespace();
        let (Some(key), Some(val_str)) = (parts.next(), parts.next()) else {
            continue;
        };
        let val = val_str.parse::<u64>().unwrap_or(0);
        match key {
            "MemTotal:" => mem_total_kb = val,
            "MemAvailable:" => mem_avail_kb = val,
            "SwapTotal:" => swap_total_kb = val,
            "SwapFree:" => swap_free_kb = val,
            _ => {}
        }
    }

    let ram_total_mib = mem_total_kb / 1024;
    let ram_available_mib = mem_avail_kb / 1024;
    let swap_total_mib = swap_total_kb / 1024;
    let swap_free_mib = swap_free_kb / 1024;

    MemorySummary {
        ram_total_mib,
        ram_available_mib,
        ram_used_mib: ram_total_mib.saturating_sub(ram_available_mib),
        swap_total_mib,
        swap_free_mib,
        swap_used_mib: swap_total_mib.saturating_sub(swap_free_mib),
    }
}

pub fn parse_proc_loadavg(raw: &str) -> LoadSummary {
    let mut parts = raw.split_whitespace();
    LoadSummary {
        load_1m: parts
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0),
        load_5m: parts
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0),
        load_15m: parts
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0),
    }
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn parse_statfs_stdout(mount: &str, text: &str) -> DiskSummary {
    let mut parts = text.split_whitespace();
    let block_size = parts
        .next()
        .and_then(|s| s.parse::<u128>().ok())
        .unwrap_or(0);
    let total_blocks = parts
        .next()
        .and_then(|s| s.parse::<u128>().ok())
        .unwrap_or(0);
    let avail_blocks = parts
        .next()
        .and_then(|s| s.parse::<u128>().ok())
        .unwrap_or(0);
    let total_bytes = block_size.saturating_mul(total_blocks);
    let avail_bytes = block_size.saturating_mul(avail_blocks);
    let gib = 1024.0 * 1024.0 * 1024.0;
    let used_pct = if total_bytes > 0 {
        round2(((total_bytes.saturating_sub(avail_bytes)) as f64 / total_bytes as f64) * 100.0)
    } else {
        0.0
    };
    DiskSummary {
        mount: mount.to_string(),
        exists: true,
        total_gib: round2(total_bytes as f64 / gib),
        available_gib: round2(avail_bytes as f64 / gib),
        used_pct,
    }
}

pub fn read_disk_usage(mount: &str) -> DiskSummary {
    if !Path::new(mount).exists() {
        return DiskSummary {
            mount: mount.to_string(),
            exists: false,
            total_gib: 0.0,
            available_gib: 0.0,
            used_pct: 0.0,
        };
    }

    match Command::new("stat")
        .args(["-f", "-c", "%S %b %a", mount])
        .output()
    {
        Ok(out) if out.status.success() => {
            parse_statfs_stdout(mount, &String::from_utf8_lossy(&out.stdout))
        }
        _ => DiskSummary {
            mount: mount.to_string(),
            exists: true,
            total_gib: 0.0,
            available_gib: 0.0,
            used_pct: 0.0,
        },
    }
}

pub fn collect_host_health() -> HostHealthReport {
    let memory = parse_proc_meminfo(&fs::read_to_string("/proc/meminfo").unwrap_or_default());
    let load = parse_proc_loadavg(&fs::read_to_string("/proc/loadavg").unwrap_or_default());
    let mut disks = vec![read_disk_usage("/"), read_disk_usage("/srv")];
    if Path::new("/srv/data").exists() {
        disks.push(read_disk_usage("/srv/data"));
    }

    let root_ok = disks
        .iter()
        .find(|d| d.mount == "/")
        .is_some_and(|d| d.exists && d.used_pct < 95.0);
    let mem_ok = memory.ram_total_mib > 0 && memory.ram_available_mib >= 256;

    HostHealthReport {
        memory,
        load,
        disks,
        overall_ok: root_ok && mem_ok,
    }
}
