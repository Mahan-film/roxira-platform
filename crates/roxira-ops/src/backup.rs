#![forbid(unsafe_code)]

use crate::scrub;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
pub struct BackupCheckReport {
    pub backup_dir: String,
    pub max_age_hours: u64,
    pub newest_age_hours: Option<f64>,
    pub pg_dump_found: bool,
    pub pg_dump_pgdmp_magic: bool,
    pub pg_dump_bytes: u64,
    pub pg_restore_toc_entries: Option<usize>,
    pub qdrant_snapshots: usize,
    pub sha256_manifest_checked: bool,
    pub sha256_manifest_ok: bool,
    pub warnings: Vec<String>,
    pub errors: Vec<String>,
    pub ok: bool,
}

fn sha256_hex_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

fn collect_files_recursive(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_files_recursive(&p, out);
        } else if p.is_file() {
            out.push(p);
        }
    }
}

fn has_exact_extension(name: &str, exts: &[&str]) -> bool {
    exts.iter().any(|ext| name.ends_with(ext))
}

pub fn verify_backup_dir(
    backup_dir: &Path,
    max_age_hours: u64,
    run_pg_restore: bool,
) -> BackupCheckReport {
    let now_epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);

    let mut report = BackupCheckReport {
        backup_dir: scrub::scrub_line(
            &backup_dir.display().to_string(),
            &mut scrub::ScrubState::default(),
        ),
        max_age_hours,
        newest_age_hours: None,
        pg_dump_found: false,
        pg_dump_pgdmp_magic: false,
        pg_dump_bytes: 0,
        pg_restore_toc_entries: None,
        qdrant_snapshots: 0,
        sha256_manifest_checked: false,
        sha256_manifest_ok: true,
        warnings: Vec::new(),
        errors: Vec::new(),
        ok: false,
    };

    if !backup_dir.exists() || !backup_dir.is_dir() {
        report
            .errors
            .push("backup directory does not exist".to_string());
        return report;
    }

    let mut all_files: Vec<PathBuf> = Vec::new();
    collect_files_recursive(backup_dir, &mut all_files);

    let mut newest_ts: Option<f64> = None;
    let mut newest_pg_dump: Option<(PathBuf, f64, u64)> = None;
    let mut sha_manifests: Vec<PathBuf> = Vec::new();
    let mut expected_hashes: BTreeMap<String, String> = BTreeMap::new();

    for path in &all_files {
        let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let Ok(meta) = fs::metadata(path) else {
            continue;
        };
        let mtime_sec = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs_f64());
        if let Some(ts) = mtime_sec {
            newest_ts = Some(newest_ts.map_or(ts, |cur| cur.max(ts)));
        }
        if name.ends_with(".snapshot") {
            report.qdrant_snapshots += 1;
            if meta.len() == 0 {
                report
                    .errors
                    .push("qdrant snapshot file is empty".to_string());
            }
        }
        if has_exact_extension(name, &[".dump", ".sql"]) {
            let ts = mtime_sec.unwrap_or(0.0);
            if newest_pg_dump
                .as_ref()
                .is_none_or(|(_, prev_ts, _)| ts >= *prev_ts)
            {
                newest_pg_dump = Some((path.clone(), ts, meta.len()));
            }
        }
        if name.ends_with(".sha256") {
            sha_manifests.push(path.clone());
        }
    }

    if let Some(ts) = newest_ts {
        let age_h = ((now_epoch - ts).max(0.0)) / 3600.0;
        report.newest_age_hours = Some((age_h * 100.0).round() / 100.0);
        if age_h > max_age_hours as f64 {
            report.errors.push(format!(
                "newest backup artifact exceeds max age ({max_age_hours}h)"
            ));
        }
    } else {
        report
            .warnings
            .push("no artifact timestamps found in backup directory".to_string());
    }

    if let Some((dump_path, _, size)) = newest_pg_dump {
        report.pg_dump_found = true;
        report.pg_dump_bytes = size;
        if size == 0 {
            report
                .errors
                .push("newest postgresql dump file is empty".to_string());
        } else if let Ok(bytes) = fs::read(&dump_path) {
            let has_magic = bytes.starts_with(b"PGDMP");
            report.pg_dump_pgdmp_magic = has_magic;
            if !has_magic {
                report
                    .warnings
                    .push("newest dump file lacks PGDMP custom-format magic header".to_string());
            }
            if run_pg_restore && has_magic {
                if let Ok(out) = Command::new("pg_restore")
                    .arg("--list")
                    .arg(&dump_path)
                    .output()
                {
                    if out.status.success() {
                        let count = String::from_utf8_lossy(&out.stdout)
                            .lines()
                            .filter(|l| {
                                let t = l.trim();
                                !t.is_empty() && !t.starts_with(';')
                            })
                            .count();
                        report.pg_restore_toc_entries = Some(count);
                    } else {
                        report
                            .errors
                            .push("pg_restore --list dry-run failed".to_string());
                    }
                } else {
                    report
                        .warnings
                        .push("pg_restore binary unavailable; skipped TOC dry-run".to_string());
                }
            }
        }
    } else {
        report
            .errors
            .push("no postgresql dump artifact found".to_string());
    }

    if !sha_manifests.is_empty() {
        report.sha256_manifest_checked = true;
        for manifest in &sha_manifests {
            if let Ok(content) = fs::read_to_string(manifest) {
                for line in content.lines() {
                    let trimmed = line.trim();
                    if trimmed.is_empty() || trimmed.starts_with('#') {
                        continue;
                    }
                    let mut parts = trimmed.splitn(2, |c: char| c.is_whitespace());
                    let digest = parts.next().unwrap_or("").trim().to_lowercase();
                    let rel = parts.next().unwrap_or("").trim().trim_start_matches('*');
                    if digest.len() == 64 && !rel.is_empty() {
                        expected_hashes.insert(rel.to_string(), digest);
                    }
                }
            }
        }
        for (rel_name, want_digest) in &expected_hashes {
            let candidate = backup_dir.join(rel_name);
            let resolved = if candidate.is_file() {
                candidate
            } else if let Some(fname) = Path::new(rel_name).file_name() {
                backup_dir.join(fname)
            } else {
                candidate
            };
            if !resolved.is_file() {
                report.sha256_manifest_ok = false;
                report
                    .errors
                    .push("sha256 manifest references missing file".to_string());
                continue;
            }
            match fs::read(&resolved) {
                Ok(raw) => {
                    if &sha256_hex_bytes(&raw) != want_digest {
                        report.sha256_manifest_ok = false;
                        report
                            .errors
                            .push("sha256 checksum mismatch detected".to_string());
                    }
                }
                Err(_) => {
                    report.sha256_manifest_ok = false;
                    report
                        .errors
                        .push("failed reading file referenced in sha256 manifest".to_string());
                }
            }
        }
    } else {
        report
            .warnings
            .push("no .sha256 manifest found in backup directory".to_string());
    }

    report.ok = report.errors.is_empty();
    report
}
