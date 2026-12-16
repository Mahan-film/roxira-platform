#![forbid(unsafe_code)]

use serde::Serialize;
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

pub fn scrub_sensitive_text(input: &str) -> String {
    let mut out = input.to_string();
    for secret_prefix in ["postgres://", "postgresql://", "sk-", "Bearer "] {
        while let Some(idx) = out.find(secret_prefix) {
            let end = out[idx..]
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
                .map(|d| idx + d)
                .unwrap_or(out.len());
            out.replace_range(idx..end, "[REDACTED]");
        }
    }
    out
}

fn sha256_hex_bytes(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, word_bytes) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes([word_bytes[0], word_bytes[1], word_bytes[2], word_bytes[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h_val] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h_val
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            h_val = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(h_val);
    }
    let mut hex = String::with_capacity(64);
    for word in h {
        for byte in word.to_be_bytes() {
            hex.push_str(&format!("{byte:02x}"));
        }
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
        backup_dir: scrub_sensitive_text(&backup_dir.display().to_string()),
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
        if name.ends_with(".dump") || name.ends_with(".pgdump") || name.contains("pg_dump") {
            let ts = mtime_sec.unwrap_or(0.0);
            if newest_pg_dump
                .as_ref()
                .is_none_or(|(_, prev_ts, _)| ts >= *prev_ts)
            {
                newest_pg_dump = Some((path.clone(), ts, meta.len()));
            }
        }
        if name.contains("sha256") || name.ends_with(".sha256") {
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
            .push("no sha256 manifest found in backup directory".to_string());
    }
    report.ok = report.errors.is_empty();
    report
}
