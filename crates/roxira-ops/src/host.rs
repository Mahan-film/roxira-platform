#![forbid(unsafe_code)]

use serde::Serialize;
#[cfg(not(target_os = "macos"))]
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

#[cfg(any(not(target_os = "macos"), test))]
pub fn parse_proc_meminfo(raw: &str) -> MemorySummary {
    let (mut mem_total_kb, mut mem_avail_kb, mut swap_total_kb, mut swap_free_kb) =
        (0u64, 0u64, 0u64, 0u64);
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
    let (ram_total_mib, ram_available_mib) = (mem_total_kb / 1024, mem_avail_kb / 1024);
    let (swap_total_mib, swap_free_mib) = (swap_total_kb / 1024, swap_free_kb / 1024);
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
    let cleaned = raw.replace(['{', '}', ','], " ");
    let mut parts = cleaned.split_whitespace();
    let mut next_f = || {
        parts
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0)
    };
    LoadSummary {
        load_1m: next_f(),
        load_5m: next_f(),
        load_15m: next_f(),
    }
}

#[cfg(any(target_os = "macos", test))]
pub fn parse_macos_memory(memsize_bytes: u64, vm_stat_raw: &str, swap_raw: &str) -> MemorySummary {
    let (mut page_size, mut avail_pages) = (16384u64, 0u64);
    for line in vm_stat_raw.lines() {
        if let Some(pos) = line.find("page size of ") {
            if let Some(ps) = line[pos + 13..]
                .split_whitespace()
                .next()
                .and_then(|s| s.parse::<u64>().ok())
            {
                page_size = ps;
            }
            continue;
        }
        for key in [
            "Pages free:",
            "Pages inactive:",
            "Pages speculative:",
            "Pages purgeable:",
        ] {
            if let Some(v) = line
                .strip_prefix(key)
                .and_then(|r| r.trim().trim_end_matches('.').parse::<u64>().ok())
            {
                avail_pages = avail_pages.saturating_add(v);
            }
        }
    }
    let ram_total_mib = memsize_bytes / (1024 * 1024);
    let ram_available_mib =
        (avail_pages.saturating_mul(page_size) / (1024 * 1024)).min(ram_total_mib);
    let parse_swap = |k: &str| -> u64 {
        let Some(pos) = swap_raw.find(k) else {
            return 0;
        };
        let tok = swap_raw[pos + k.len()..]
            .split_whitespace()
            .next()
            .unwrap_or("0");
        let (n, m) = if let Some(s) = tok.strip_suffix('G') {
            (s, 1024.0)
        } else if let Some(s) = tok.strip_suffix('M') {
            (s, 1.0)
        } else if let Some(s) = tok.strip_suffix('K') {
            (s, 1.0 / 1024.0)
        } else {
            (tok, 1.0)
        };
        let v = n.parse::<f64>().unwrap_or(0.0) * m;
        if v.is_finite() && v >= 0.0 {
            v.round() as u64
        } else {
            0
        }
    };
    MemorySummary {
        ram_total_mib,
        ram_available_mib,
        ram_used_mib: ram_total_mib.saturating_sub(ram_available_mib),
        swap_total_mib: parse_swap("total ="),
        swap_free_mib: parse_swap("free ="),
        swap_used_mib: parse_swap("used ="),
    }
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn build_disk(mount: &str, total_bytes: u128, avail_bytes: u128) -> DiskSummary {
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

#[cfg(any(target_os = "macos", test))]
pub fn parse_df_k_stdout(mount: &str, text: &str) -> DiskSummary {
    let cols: Vec<&str> = text
        .lines()
        .nth(1)
        .map(|l| l.split_whitespace().collect())
        .unwrap_or_default();
    if cols.len() < 4 {
        return build_disk(mount, 0, 0);
    }
    let tot = cols[1].parse::<u128>().unwrap_or(0).saturating_mul(1024);
    let avl = cols[3].parse::<u128>().unwrap_or(0).saturating_mul(1024);
    build_disk(mount, tot, avl)
}

fn cmd_stdout(prog: &str, args: &[&str]) -> String {
    Command::new(prog)
        .args(args)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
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
    #[cfg(target_os = "macos")]
    {
        parse_df_k_stdout(mount, &cmd_stdout("df", &["-k", mount]))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let stat_out = cmd_stdout("stat", &["-f", "-c", "%S %b %a", mount]);
        let mut parts = stat_out.split_whitespace();
        let (bs, tb, ab) = (
            parts
                .next()
                .and_then(|s| s.parse::<u128>().ok())
                .unwrap_or(0),
            parts
                .next()
                .and_then(|s| s.parse::<u128>().ok())
                .unwrap_or(0),
            parts
                .next()
                .and_then(|s| s.parse::<u128>().ok())
                .unwrap_or(0),
        );
        build_disk(mount, bs.saturating_mul(tb), bs.saturating_mul(ab))
    }
}

#[cfg(target_os = "macos")]
fn collect_memory_and_load() -> (MemorySummary, LoadSummary) {
    let memsize = cmd_stdout("sysctl", &["-n", "hw.memsize"])
        .trim()
        .parse::<u64>()
        .unwrap_or(0);
    let mem = parse_macos_memory(
        memsize,
        &cmd_stdout("vm_stat", &[]),
        &cmd_stdout("sysctl", &["-n", "vm.swapusage"]),
    );
    let load = parse_proc_loadavg(&cmd_stdout("sysctl", &["-n", "vm.loadavg"]));
    (mem, load)
}

#[cfg(not(target_os = "macos"))]
fn collect_memory_and_load() -> (MemorySummary, LoadSummary) {
    let mem = parse_proc_meminfo(&fs::read_to_string("/proc/meminfo").unwrap_or_default());
    let load = parse_proc_loadavg(&fs::read_to_string("/proc/loadavg").unwrap_or_default());
    (mem, load)
}

pub fn collect_host_health() -> HostHealthReport {
    let (memory, load) = collect_memory_and_load();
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_macos_memory_and_df_k_output() {
        let vm = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100000.\nPages inactive: 200000.\nPages speculative: 10000.\nPages purgeable: 10000.\n";
        let mem = parse_macos_memory(
            16 * 1024 * 1024 * 1024,
            vm,
            "total = 2048.00M used = 512.00M free = 1536.00M",
        );
        assert_eq!(
            (mem.ram_total_mib, mem.ram_available_mib, mem.swap_free_mib),
            (16384, 5000, 1536)
        );
        let disk = parse_df_k_stdout("/", "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1 251658240 125829120 125829120 50% /\n");
        assert!((disk.total_gib - 240.0).abs() < 0.05 && (disk.used_pct - 50.0).abs() < 0.05);
    }
}
