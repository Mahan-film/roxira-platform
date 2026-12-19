#![forbid(unsafe_code)]

mod backup;
mod budget;
mod burnin;
mod guard;
mod host;
mod rls;
mod scrub;
mod timeutil;
use clap::{Parser, Subcommand};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::{Duration, Instant};
use thiserror::Error;

const BURNIN_UNLOCK_RFC3339: &str = "2026-12-16T14:07:26Z";

const KEY_PREFIXES: &[(&str, &[&str])] = &[
    ("GEMINI", &["GEMINI_API_KEY", "GOOGLE_API_KEY"]),
    ("MISTRAL", &["MISTRAL_API_KEY"]),
    ("GROQ", &["GROQ_API_KEY"]),
    ("OPENROUTER", &["OPENROUTER_API_KEY"]),
    ("ZAI", &["ZAI_API_KEY", "ZHIPU_API_KEY"]),
    ("RUNCRATE", &["RUNCRATE_API_KEY"]),
    ("ASSEMBLYAI", &["ASSEMBLYAI_API_KEY"]),
];

const PERMISSIVE_TOKENS: &[&str] = &[
    "MIT",
    "Apache-2.0",
    "Apache-2.0 WITH LLVM-exception",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "ISC",
    "Zlib",
    "CC0-1.0",
    "Unicode-3.0",
    "BSL-1.0",
    "Unlicense",
    "CDLA-Permissive-2.0",
    "0BSD",
];

const FORBIDDEN_SUBSTRINGS: &[&str] = &["GPL", "AGPL", "LGPL", "MPL", "SSPL", "BUSL", "EUPL"];

#[derive(Debug, Error)]
enum OpsError {
    #[error("failed to parse RFC3339 timestamp: {0}")]
    TimeParse(String),
    #[error("cargo metadata execution failed: {0}")]
    CargoMetadata(String),
    #[error("guard scan failed: {0}")]
    GuardScan(String),
}

#[derive(Parser, Debug)]
#[command(
    name = "roxira-ops",
    version,
    about = "Roxira zero-secret Rust ops CLI"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Enforce burn-in lock, count active .env key slots (zero secret leak), and check infra config
    Preflight {
        #[arg(long, default_value = "/opt/roxira_platform/.env")]
        env_file: PathBuf,
        #[arg(long, default_value = "config/key_pool.yaml")]
        keypool_config: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Non-blocking parallel probes against local KeyPool, Qdrant, and Voice Agent
    Probe {
        #[arg(long, default_value = "http://127.0.0.1:4000/health/liveliness")]
        keypool_url: String,
        #[arg(long, default_value = "http://127.0.0.1:6333/readyz")]
        qdrant_url: String,
        #[arg(long, default_value = "http://127.0.0.1:7880")]
        voice_url: String,
        #[arg(long, default_value_t = 2000)]
        timeout_ms: u64,
        #[arg(long)]
        json: bool,
    },
    /// Scan cargo metadata to enforce 100% permissive licenses across all crates
    LicenseCheck {
        #[arg(long, default_value = "Cargo.toml")]
        manifest_path: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Unified post-burn-in readiness scorecard (countdown, probes, key slots, host health, licenses)
    CutoverCheck {
        #[arg(long, default_value = "/opt/roxira_platform/.env")]
        env_file: PathBuf,
        #[arg(long, default_value = "config/key_pool.yaml")]
        keypool_config: PathBuf,
        #[arg(long, default_value = "crates/Cargo.toml")]
        manifest_path: PathBuf,
        #[arg(long, default_value = "http://127.0.0.1:4000/health/liveliness")]
        keypool_url: String,
        #[arg(long, default_value = "http://127.0.0.1:4010/health")]
        bifrost_url: String,
        #[arg(long, default_value = "http://127.0.0.1:6333/readyz")]
        qdrant_url: String,
        #[arg(long, default_value = "http://127.0.0.1:7880")]
        voice_url: String,
        #[arg(long, default_value_t = 2000)]
        timeout_ms: u64,
        #[arg(long)]
        skip_license_check: bool,
        #[arg(long)]
        json: bool,
    },
    /// Fast native git diff guard scanner for secrets, broken Markdown URLs, and lane path locks
    GuardScan {
        #[arg(long, default_value = ".")]
        repo: PathBuf,
        #[arg(long, default_value = "origin/main")]
        base: String,
        #[arg(long = "allowed-prefix")]
        allowed_prefixes: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Lightweight read-only host RAM, swap, load average, and disk (/ and /srv) telemetry
    HostHealth {
        #[arg(long)]
        json: bool,
    },
    /// Aggregate 3-lane ledgers, PR #1803 required artifacts, and Hour-Zero cutover/rollback sequence
    BackupVerify {
        #[arg(long, default_value = "/srv/data/backups")]
        backup_dir: PathBuf,
        #[arg(long, default_value_t = 26)]
        max_age_hours: u64,
        #[arg(long, default_value_t = false)]
        pg_restore: bool,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    RlsAudit {
        #[arg(long)]
        input: Option<PathBuf>,
        #[arg(long, default_value_t = false)]
        live_psql: bool,
        #[arg(long, default_value_t = false)]
        allow_missing_indexes: bool,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    BurninPlan {
        #[arg(long, default_value = ".")]
        repo: PathBuf,
        #[arg(long)]
        strict: bool,
        #[arg(long)]
        json: bool,
    },
    /// Stream-scrub secrets, JWTs, Cloudflare tokens, DSN passwords, and PEM keys from logs
    ScrubLog {
        #[arg(long, default_value = "-")]
        input: String,
        #[arg(long, default_value = "-")]
        output: String,
        #[arg(long)]
        bench_lines: Option<usize>,
        #[arg(long)]
        json: bool,
    },
    /// Model dual-run Hour-Zero RAM budget, peak cutover delta, and OOM risk level
    HostBudget {
        #[arg(long, default_value_t = 3072)]
        baseline_mib: u64,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Clone, Serialize)]
struct BurnInStatus {
    unlock_utc: String,
    now_utc: String,
    burnin_locked: bool,
    seconds_until_unlock: i64,
}

#[derive(Debug, Clone, Serialize)]
struct PreflightReport {
    burnin: BurnInStatus,
    env_file_present: bool,
    keypool_config_present: bool,
    total_active_key_slots: usize,
    active_slots_by_provider: BTreeMap<String, Vec<String>>,
    overall_ok: bool,
}

#[derive(Debug, Clone, Serialize)]
struct EndpointProbe {
    name: String,
    url: String,
    reachable: bool,
    status_code: Option<u16>,
    latency_ms: u64,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct ProbeReport {
    probes: Vec<EndpointProbe>,
    all_reachable: bool,
}

#[derive(Debug, Clone, Serialize)]
struct LicenseViolation {
    package: String,
    version: String,
    license: String,
}

#[derive(Debug, Clone, Serialize)]
struct LicenseReport {
    total_packages: usize,
    violations: Vec<LicenseViolation>,
    overall_ok: bool,
}

#[derive(Debug, Clone, Serialize)]
struct CutoverScorecard {
    burnin: BurnInStatus,
    env_file_present: bool,
    keypool_config_present: bool,
    total_active_key_slots: usize,
    active_slots_by_provider: BTreeMap<String, Vec<String>>,
    probes: Vec<EndpointProbe>,
    host: host::HostHealthReport,
    licenses: Option<LicenseReport>,
    cutover_ready: bool,
}

#[derive(Debug, Deserialize)]
struct CargoMetadata {
    packages: Vec<CargoPackage>,
}

#[derive(Debug, Deserialize)]
struct CargoPackage {
    name: String,
    version: String,
    license: Option<String>,
}

fn evaluate_burnin(now_unix: i64) -> Result<BurnInStatus, OpsError> {
    let unlock = timeutil::parse_rfc3339_utc(BURNIN_UNLOCK_RFC3339).map_err(OpsError::TimeParse)?;
    let diff = unlock - now_unix;
    Ok(BurnInStatus {
        unlock_utc: BURNIN_UNLOCK_RFC3339.to_string(),
        now_utc: timeutil::format_rfc3339_utc(now_unix),
        burnin_locked: diff > 0,
        seconds_until_unlock: diff.max(0),
    })
}

fn extract_present_env_names(env_path: &Path) -> (bool, BTreeSet<String>) {
    let Ok(raw) = fs::read_to_string(env_path) else {
        return (false, BTreeSet::new());
    };
    let mut names = BTreeSet::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim();
            let val = v.trim().trim_matches('"').trim_matches('\'');
            if !key.is_empty() && !val.is_empty() {
                names.insert(key.to_string());
            }
        }
    }
    (true, names)
}

fn classify_key_slots(present_names: &BTreeSet<String>) -> (usize, BTreeMap<String, Vec<String>>) {
    let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut total = 0usize;
    for (provider, prefixes) in KEY_PREFIXES {
        let mut matched: Vec<String> = present_names
            .iter()
            .filter(|name| prefixes.iter().any(|p| name.starts_with(p)))
            .cloned()
            .collect();
        matched.sort();
        total += matched.len();
        grouped.insert((*provider).to_string(), matched);
    }
    (total, grouped)
}

fn build_preflight(
    env_path: &Path,
    keypool_cfg: &Path,
    now_unix: i64,
) -> Result<PreflightReport, OpsError> {
    let burnin = evaluate_burnin(now_unix)?;
    let (env_file_present, present_names) = extract_present_env_names(env_path);
    let (total_active_key_slots, active_slots_by_provider) = classify_key_slots(&present_names);
    let keypool_config_present = keypool_cfg.is_file();
    let overall_ok = !burnin.burnin_locked
        && env_file_present
        && keypool_config_present
        && total_active_key_slots > 0;
    Ok(PreflightReport {
        burnin,
        env_file_present,
        keypool_config_present,
        total_active_key_slots,
        active_slots_by_provider,
        overall_ok,
    })
}

fn is_license_permissive(expr: &str) -> bool {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Legacy Cargo `/` syntax is equivalent to SPDX `OR` (e.g. `MIT/Apache-2.0`).
    let normalized = trimmed.replace('/', " OR ");
    for or_branch in normalized.split(" OR ") {
        let branch_upper = or_branch.to_ascii_uppercase();
        if FORBIDDEN_SUBSTRINGS
            .iter()
            .any(|bad| branch_upper.contains(bad))
        {
            continue;
        }
        let branch_ok = or_branch.split(" AND ").all(|atom| {
            let clean = atom.trim().trim_matches(|c| c == '(' || c == ')').trim();
            PERMISSIVE_TOKENS
                .iter()
                .any(|tok| tok.eq_ignore_ascii_case(clean))
        });
        if branch_ok {
            return true;
        }
    }
    false
}

fn run_license_check(manifest_path: &Path) -> Result<LicenseReport, OpsError> {
    let out = Command::new("cargo")
        .args(["metadata", "--format-version", "1", "--manifest-path"])
        .arg(manifest_path)
        .output()
        .map_err(|e| OpsError::CargoMetadata(e.to_string()))?;
    if !out.status.success() {
        return Err(OpsError::CargoMetadata(
            String::from_utf8_lossy(&out.stderr).trim().to_string(),
        ));
    }
    let meta: CargoMetadata =
        serde_json::from_slice(&out.stdout).map_err(|e| OpsError::CargoMetadata(e.to_string()))?;

    let mut violations = Vec::new();
    for pkg in &meta.packages {
        let lic = pkg.license.as_deref().unwrap_or("");
        if !is_license_permissive(lic) {
            violations.push(LicenseViolation {
                package: pkg.name.clone(),
                version: pkg.version.clone(),
                license: if lic.is_empty() {
                    "MISSING".to_string()
                } else {
                    lic.to_string()
                },
            });
        }
    }
    Ok(LicenseReport {
        total_packages: meta.packages.len(),
        overall_ok: violations.is_empty(),
        violations,
    })
}

async fn probe_one(client: &reqwest::Client, name: &str, url: &str) -> EndpointProbe {
    let t0 = Instant::now();
    match client.get(url).send().await {
        Ok(resp) => EndpointProbe {
            name: name.to_string(),
            url: url.to_string(),
            reachable: resp.status().is_success() || resp.status().as_u16() < 500,
            status_code: Some(resp.status().as_u16()),
            latency_ms: t0.elapsed().as_millis() as u64,
            error: None,
        },
        Err(err) => EndpointProbe {
            name: name.to_string(),
            url: url.to_string(),
            reachable: false,
            status_code: None,
            latency_ms: t0.elapsed().as_millis() as u64,
            error: Some(err.to_string()),
        },
    }
}

fn build_local_client(timeout_ms: u64) -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .expect("failed to build reqwest client")
}

async fn run_probes(
    keypool_url: &str,
    qdrant_url: &str,
    voice_url: &str,
    timeout_ms: u64,
) -> ProbeReport {
    let client = build_local_client(timeout_ms);
    let (p1, p2, p3) = tokio::join!(
        probe_one(&client, "keypool", keypool_url),
        probe_one(&client, "qdrant", qdrant_url),
        probe_one(&client, "voice_agent", voice_url),
    );
    let probes = vec![p1, p2, p3];
    let all_reachable = probes.iter().all(|p| p.reachable);
    ProbeReport {
        probes,
        all_reachable,
    }
}

fn print_output<T: Serialize>(value: &T, as_json: bool, summary: &str) {
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        println!("{summary}");
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Commands::Preflight {
            env_file,
            keypool_config,
            json,
        } => match build_preflight(&env_file, &keypool_config, timeutil::now_unix_secs()) {
            Ok(rep) => {
                let s = format!(
                        "preflight: burnin_locked={} seconds_until_unlock={} active_slots={} overall_ok={}",
                        rep.burnin.burnin_locked, rep.burnin.seconds_until_unlock, rep.total_active_key_slots, rep.overall_ok
                    );
                print_output(&rep, json, &s);
                if rep.overall_ok {
                    ExitCode::SUCCESS
                } else {
                    ExitCode::from(2)
                }
            }
            Err(e) => {
                eprintln!("preflight error: {e}");
                ExitCode::FAILURE
            }
        },
        Commands::Probe {
            keypool_url,
            qdrant_url,
            voice_url,
            timeout_ms,
            json,
        } => {
            let rep = run_probes(&keypool_url, &qdrant_url, &voice_url, timeout_ms).await;
            let s = format!(
                "probe: all_reachable={} endpoints={}",
                rep.all_reachable,
                rep.probes.len()
            );
            print_output(&rep, json, &s);
            if rep.all_reachable {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        Commands::LicenseCheck {
            manifest_path,
            json,
        } => match run_license_check(&manifest_path) {
            Ok(rep) => {
                let s = format!(
                    "license-check: packages={} violations={} overall_ok={}",
                    rep.total_packages,
                    rep.violations.len(),
                    rep.overall_ok
                );
                print_output(&rep, json, &s);
                if rep.overall_ok {
                    ExitCode::SUCCESS
                } else {
                    ExitCode::FAILURE
                }
            }
            Err(e) => {
                eprintln!("license-check error: {e}");
                ExitCode::FAILURE
            }
        },
        Commands::CutoverCheck {
            env_file,
            keypool_config,
            manifest_path,
            keypool_url,
            bifrost_url,
            qdrant_url,
            voice_url,
            timeout_ms,
            skip_license_check,
            json,
        } => {
            let preflight =
                match build_preflight(&env_file, &keypool_config, timeutil::now_unix_secs()) {
                    Ok(p) => p,
                    Err(e) => {
                        eprintln!("cutover-check error: {e}");
                        return ExitCode::FAILURE;
                    }
                };
            let client = build_local_client(timeout_ms);
            let (p_kp, p_bf, p_qd, p_va) = tokio::join!(
                probe_one(&client, "keypool", &keypool_url),
                probe_one(&client, "bifrost_next", &bifrost_url),
                probe_one(&client, "qdrant", &qdrant_url),
                probe_one(&client, "voice_agent", &voice_url),
            );
            let host_rep = host::collect_host_health();
            let licenses = if skip_license_check || !manifest_path.is_file() {
                None
            } else {
                run_license_check(&manifest_path).ok()
            };
            let licenses_ok = licenses.as_ref().is_none_or(|l| l.overall_ok);
            let cutover_ready = !preflight.burnin.burnin_locked
                && preflight.env_file_present
                && preflight.keypool_config_present
                && preflight.total_active_key_slots > 0
                && host_rep.overall_ok
                && licenses_ok;
            let card = CutoverScorecard {
                burnin: preflight.burnin,
                env_file_present: preflight.env_file_present,
                keypool_config_present: preflight.keypool_config_present,
                total_active_key_slots: preflight.total_active_key_slots,
                active_slots_by_provider: preflight.active_slots_by_provider,
                probes: vec![p_kp, p_bf, p_qd, p_va],
                host: host_rep,
                licenses,
                cutover_ready,
            };
            let s = format!(
                "cutover-check: burnin_locked={} seconds_until_unlock={} cutover_ready={}",
                card.burnin.burnin_locked, card.burnin.seconds_until_unlock, card.cutover_ready
            );
            print_output(&card, json, &s);
            if card.cutover_ready {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(2)
            }
        }
        Commands::GuardScan {
            repo,
            base,
            allowed_prefixes,
            json,
        } => {
            match guard::run_git_guard_scan(&repo, &base, &allowed_prefixes)
                .map_err(OpsError::GuardScan)
            {
                Ok(rep) => {
                    let s = format!(
                        "guard-scan: changed_files={} findings={} overall_ok={}",
                        rep.changed_files,
                        rep.findings.len(),
                        rep.overall_ok
                    );
                    print_output(&rep, json, &s);
                    if rep.overall_ok {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::FAILURE
                    }
                }
                Err(e) => {
                    eprintln!("guard-scan error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        Commands::BackupVerify {
            backup_dir,
            max_age_hours,
            pg_restore,
            json,
        } => {
            let report = match tokio::task::spawn_blocking(move || {
                backup::verify_backup_dir(&backup_dir, max_age_hours, pg_restore)
            })
            .await
            {
                Ok(r) => r,
                Err(err) => {
                    eprintln!(
                        "backup-verify task error: {}",
                        scrub::scrub_line(&err.to_string(), &mut scrub::ScrubState::default())
                    );
                    return ExitCode::FAILURE;
                }
            };
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string())
                );
            } else {
                println!(
                    "backup-verify ok={} pg_dump={} qdrant_snapshots={} newest_age_h={:?}",
                    report.ok,
                    report.pg_dump_found,
                    report.qdrant_snapshots,
                    report.newest_age_hours
                );
            }
            return if report.ok {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            };
        }
        Commands::RlsAudit {
            input,
            live_psql,
            allow_missing_indexes,
            json,
        } => {
            let loaded = match tokio::task::spawn_blocking(move || {
                rls::load_rls_snapshot(input.as_deref(), live_psql)
            })
            .await
            {
                Ok(res) => res,
                Err(err) => Err(format!("rls-audit task error: {err}")),
            };
            match loaded {
                Ok(snap) => {
                    let report = rls::audit_rls_snapshot(&snap, !allow_missing_indexes);
                    if json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&report)
                                .unwrap_or_else(|_| "{}".to_string())
                        );
                    } else {
                        println!(
                            "rls-audit ok={} rls_ok={} indexes_ok={} tables={}/{} missing_idx={}",
                            report.ok,
                            report.rls_ok,
                            report.indexes_ok,
                            report.rls_and_force_rls_compliant,
                            report.total_tenant_tables,
                            report.missing_leading_tenant_id_index_tables.len()
                        );
                    }
                    return if report.ok {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::FAILURE
                    };
                }
                Err(err) => {
                    eprintln!(
                        "rls-audit error: {}",
                        scrub::scrub_line(&err, &mut scrub::ScrubState::default())
                    );
                    return ExitCode::FAILURE;
                }
            }
        }
        Commands::BurninPlan { repo, strict, json } => {
            let now_secs = timeutil::now_unix_secs();
            let unlock_secs = timeutil::parse_rfc3339_utc(BURNIN_UNLOCK_RFC3339).unwrap_or(0);
            let rep = burnin::build_burnin_plan(
                &repo,
                BURNIN_UNLOCK_RFC3339,
                &timeutil::format_rfc3339_utc(now_secs),
                now_secs < unlock_secs,
                (unlock_secs - now_secs).max(0),
            );
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&rep).unwrap_or_else(|_| "{}".into())
                );
            } else {
                println!(
                    "burnin-plan: locked={} artifacts={}/{} ready={}",
                    rep.burnin_locked,
                    rep.required_artifacts_present,
                    rep.required_artifacts_checked,
                    rep.overall_ready
                );
            }
            if strict && (!rep.missing_artifacts.is_empty() || rep.lanes.iter().any(|l| !l.present))
            {
                ExitCode::from(2)
            } else {
                ExitCode::SUCCESS
            }
        }
        Commands::ScrubLog {
            input,
            output,
            bench_lines,
            json,
        } => {
            if let Some(lines) = bench_lines {
                let rep = scrub::bench_scrub(lines);
                if json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&rep).unwrap_or_else(|_| "{}".into())
                    );
                } else {
                    println!(
                        "scrub-log bench: lines={} redactions={} elapsed_ms={:.2} MB/s={:.2}",
                        rep.lines, rep.redactions, rep.elapsed_ms, rep.mb_per_sec
                    );
                }
                ExitCode::SUCCESS
            } else {
                let res: std::io::Result<usize> = (|| {
                    let reader: Box<dyn std::io::BufRead> = if input == "-" {
                        Box::new(std::io::BufReader::new(std::io::stdin()))
                    } else {
                        Box::new(std::io::BufReader::new(fs::File::open(&input)?))
                    };
                    let writer: Box<dyn std::io::Write> = if output == "-" {
                        Box::new(std::io::BufWriter::new(std::io::stdout()))
                    } else {
                        Box::new(std::io::BufWriter::new(fs::File::create(&output)?))
                    };
                    scrub::scrub_stream(reader, writer)
                })();
                match res {
                    Ok(_) => ExitCode::SUCCESS,
                    Err(e) => {
                        eprintln!("scrub-log error: {e}");
                        ExitCode::FAILURE
                    }
                }
            }
        }
        Commands::HostBudget { baseline_mib, json } => {
            let rep = budget::collect_host_budget(baseline_mib);
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&rep).unwrap_or_else(|_| "{}".into())
                );
            } else {
                println!("host-budget: ram_avail_mib={} peak_delta_mib={} projected_free_mib={} risk={} oom_risk_low={}", rep.ram_available_mib, rep.peak_cutover_delta_mib, rep.projected_free_after_cutover_mib, rep.risk_level, rep.oom_risk_low);
            }
            if rep.risk_level == "high" {
                ExitCode::from(2)
            } else {
                ExitCode::SUCCESS
            }
        }
        Commands::HostHealth { json } => {
            let rep = host::collect_host_health();
            let s = format!(
                "host-health: ram_avail_mib={}/{} load_1m={:.2} overall_ok={}",
                rep.memory.ram_available_mib,
                rep.memory.ram_total_mib,
                rep.load.load_1m,
                rep.overall_ok
            );
            print_output(&rep, json, &s);
            if rep.overall_ok {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn preflight_enforces_burnin_lock_and_leaks_zero_secrets() {
        let tmp =
            std::env::temp_dir().join(format!("roxira_ops_preflight_{}.env", std::process::id()));
        let secret = ["sk", "never", "leak", "999999999999999999"].join("-");
        fs::write(
            &tmp,
            format!("GROQ_API_KEY={secret}\nGEMINI_API_KEY=gem-test-val\n"),
        )
        .unwrap();
        let cfg = std::env::temp_dir().join(format!("roxira_ops_cfg_{}.yaml", std::process::id()));
        fs::write(&cfg, "providers: {}\n").unwrap();

        let before = timeutil::parse_rfc3339_utc("2026-12-15T10:00:00Z").unwrap();
        let rep = build_preflight(&tmp, &cfg, before).unwrap();
        assert!(rep.burnin.burnin_locked && rep.burnin.seconds_until_unlock > 0 && !rep.overall_ok);
        assert_eq!(rep.total_active_key_slots, 2);
        let serialized = serde_json::to_string(&rep).unwrap();
        assert!(!serialized.contains(&secret) && !serialized.contains("gem-test-val"));

        let after = timeutil::parse_rfc3339_utc("2026-12-16T15:00:00Z").unwrap();
        let rep_after = build_preflight(&tmp, &cfg, after).unwrap();
        assert!(!rep_after.burnin.burnin_locked && rep_after.overall_ok);

        let _ = fs::remove_file(&tmp);
        let _ = fs::remove_file(&cfg);
    }

    #[test]
    fn permissive_license_checker_accepts_mit_apache_and_rejects_copyleft() {
        assert!(is_license_permissive("MIT OR Apache-2.0"));
        assert!(is_license_permissive("Apache-2.0 AND ISC"));
        assert!(is_license_permissive("Unicode-3.0"));
        assert!(is_license_permissive("MIT/Apache-2.0"));
        assert!(is_license_permissive(
            "MIT OR Apache-2.0 OR LGPL-2.1-or-later"
        ));
        assert!(!is_license_permissive("MIT AND LGPL-2.1-or-later"));
        assert!(!is_license_permissive("GPL-3.0-only"));
        assert!(!is_license_permissive("AGPL-3.0-or-later"));
        assert!(!is_license_permissive("MPL-2.0"));
        assert!(!is_license_permissive("SSPL-1.0"));
        assert!(!is_license_permissive(""));
    }

    #[tokio::test]
    async fn parallel_probe_succeeds_against_local_tcp_listeners() {
        async fn spawn_ok_server() -> String {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let mut buf = [0u8; 512];
                    let _ = stream.read(&mut buf).await;
                    let _ = stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        )
                        .await;
                }
            });
            format!("http://{addr}/health")
        }

        let (u1, u2, u3) = (
            spawn_ok_server().await,
            spawn_ok_server().await,
            spawn_ok_server().await,
        );
        let rep = run_probes(&u1, &u2, &u3, 2000).await;
        assert!(rep.all_reachable && rep.probes.len() == 3);
    }

    #[test]
    fn guard_scan_detects_secrets_markdown_urls_and_path_lock_without_leaking() {
        let fake_tok = format!("{}AbCdEfGhIjKlMnOpQrStUvWxYz", "sk-");
        let fake_md = format!("[{u}]({u})", u = "http://127.0.0.1:4000");
        let diff = format!(
            "+++ b/src/demo.py\n@@ -1,0 +1,2 @@\n+URL = \"{fake_md}\"\n+TOKEN = \"{fake_tok}\"\n"
        );
        let rep = guard::scan_unified_diff(
            &diff,
            &["src/demo.py".to_string()],
            &["crates/".to_string()],
            "origin/main",
        );
        assert!(!rep.overall_ok);
        assert!(rep.findings.iter().any(|f| f.rule == "path_lock_violation"));
        assert!(rep.findings.iter().any(|f| f.rule == "broken_markdown_url"));
        assert!(rep
            .findings
            .iter()
            .any(|f| f.rule.starts_with("secret_pattern:")));
        assert!(!serde_json::to_string(&rep).unwrap().contains(&fake_tok));
    }

    #[test]
    fn host_health_parsers_handle_proc_formats() {
        let mem = host::parse_proc_meminfo(
            "MemTotal:       24576000 kB\nMemAvailable:   16384000 kB\nSwapTotal:       4194304 kB\nSwapFree:        4194304 kB\n",
        );
        assert_eq!(
            (
                mem.ram_total_mib,
                mem.ram_available_mib,
                mem.ram_used_mib,
                mem.swap_used_mib
            ),
            (24000, 16000, 8000, 0)
        );
        let load = host::parse_proc_loadavg("0.42 0.31 0.25 1/412 9981");
        assert!((load.load_1m - 0.42).abs() < 1e-6 && (load.load_15m - 0.25).abs() < 1e-6);
    }

    #[test]
    fn rls_audit_detects_missing_tenant_index_fixture() {
        let snap = rls::RlsCatalogSnapshot {
            role: rls::RoleAuditInfo {
                role_name: "roxira_app".to_string(),
                rolsuper: false,
                rolbypassrls: false,
            },
            tables: vec![
                rls::RlsTableEntry {
                    schema: "public".into(),
                    table: "journal_entries".into(),
                    rls_enabled: true,
                    force_rls: true,
                    has_leading_tenant_id_btree_index: false,
                    roxira_app_has_maintain: false,
                },
                rls::RlsTableEntry {
                    schema: "public".into(),
                    table: "ledger_lines".into(),
                    rls_enabled: true,
                    force_rls: true,
                    has_leading_tenant_id_btree_index: false,
                    roxira_app_has_maintain: false,
                },
                rls::RlsTableEntry {
                    schema: "billing".into(),
                    table: "invoices".into(),
                    rls_enabled: true,
                    force_rls: true,
                    has_leading_tenant_id_btree_index: false,
                    roxira_app_has_maintain: false,
                },
                rls::RlsTableEntry {
                    schema: "billing".into(),
                    table: "payments".into(),
                    rls_enabled: true,
                    force_rls: true,
                    has_leading_tenant_id_btree_index: false,
                    roxira_app_has_maintain: false,
                },
                rls::RlsTableEntry {
                    schema: "audit".into(),
                    table: "audit_logs".into(),
                    rls_enabled: true,
                    force_rls: true,
                    has_leading_tenant_id_btree_index: false,
                    roxira_app_has_maintain: false,
                },
                rls::RlsTableEntry {
                    schema: "public".into(),
                    table: "tenants".into(),
                    rls_enabled: true,
                    force_rls: true,
                    has_leading_tenant_id_btree_index: true,
                    roxira_app_has_maintain: false,
                },
            ],
        };
        let strict_rep = rls::audit_rls_snapshot(&snap, true);
        assert!(strict_rep.rls_ok);
        assert!(!strict_rep.indexes_ok);
        assert!(!strict_rep.ok);
        assert_eq!(strict_rep.total_tenant_tables, 6);
        assert_eq!(strict_rep.rls_and_force_rls_compliant, 6);
        assert_eq!(strict_rep.missing_leading_tenant_id_index_tables.len(), 5);

        let relaxed_rep = rls::audit_rls_snapshot(&snap, false);
        assert!(relaxed_rep.ok);
    }

    #[test]
    fn rls_parse_tsv_fails_closed_when_role_missing() {
        let tsv = "TABLE\tpublic\torders\ttrue\ttrue\ttrue\tfalse\n";
        assert!(rls::parse_tsv_snapshot(tsv).is_err());
    }

    #[test]
    fn backup_verify_validates_pgdmp_and_rejects_path_traversal() {
        let base = std::env::temp_dir().join(format!("roxira_bkp_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(
            base.join("pg_dump_latest.pgdump"),
            b"PGDMP\x01\x0e\x00dummy-archive-payload",
        )
        .unwrap();
        std::fs::write(
            base.join("legal_corpus.snapshot"),
            b"qdrant-snapshot-payload",
        )
        .unwrap();

        let rep = backup::verify_backup_dir(&base, 26, false);
        assert!(rep.pg_dump_found);
        assert!(rep.pg_dump_pgdmp_magic);
        assert_eq!(rep.qdrant_snapshots, 1);
        assert!(rep.ok);

        std::fs::write(
            base.join("manifest.sha256"),
            "0000000000000000000000000000000000000000000000000000000000000000  ../../etc/passwd\n",
        )
        .unwrap();
        let bad_rep = backup::verify_backup_dir(&base, 26, false);
        assert!(!bad_rep.sha256_manifest_ok);
        assert!(!bad_rep.ok);
        assert!(bad_rep.errors.iter().any(|e| e.contains("path traversal")));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn rls_audit_reports_maintain_informational_without_failing_rls_ok() {
        let snap = rls::RlsCatalogSnapshot {
            role: rls::RoleAuditInfo {
                role_name: "roxira_app".to_string(),
                rolsuper: false,
                rolbypassrls: false,
            },
            tables: vec![rls::RlsTableEntry {
                schema: "public".into(),
                table: "tenants".into(),
                rls_enabled: true,
                force_rls: true,
                has_leading_tenant_id_btree_index: true,
                roxira_app_has_maintain: true,
            }],
        };
        let rep = rls::audit_rls_snapshot(&snap, true);
        assert!(rep.rls_ok);
        assert!(rep.indexes_ok);
        assert!(rep.ok);
        assert_eq!(rep.maintain_privileged_tables, vec!["public.tenants"]);
    }

    #[test]
    fn rls_live_sql_uses_ordinality_for_int2vector_and_valid_indexes() {
        assert!(rls::LIVE_RLS_AUDIT_SQL.contains("unnest(i.indkey) WITH ORDINALITY"));
        assert!(rls::LIVE_RLS_AUDIT_SQL.contains("u.ord = 1"));
        assert!(!rls::LIVE_RLS_AUDIT_SQL.contains("i.indkey[0]"));
        assert!(rls::LIVE_RLS_AUDIT_SQL.contains("i.indisvalid"));
        assert!(rls::LIVE_RLS_AUDIT_SQL.contains("i.indisready"));
    }

    #[test]
    fn backup_verify_rejects_duplicate_and_conflicting_sha256_entries() {
        let base = std::env::temp_dir().join(format!("roxira_bkp_dup_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let dump_bytes = b"PGDMP\x01\x0e\x00dummy-archive-payload";
        std::fs::write(base.join("pg_dump_latest.dump"), dump_bytes).unwrap();
        std::fs::write(
            base.join("01.sha256"),
            "1111111111111111111111111111111111111111111111111111111111111111  pg_dump_latest.dump\n",
        )
        .unwrap();
        std::fs::write(
            base.join("02.sha256"),
            "2222222222222222222222222222222222222222222222222222222222222222  ./pg_dump_latest.dump\n",
        )
        .unwrap();
        let rep = backup::verify_backup_dir(&base, 26, false);
        assert!(!rep.sha256_manifest_ok);
        assert!(!rep.ok);
        assert!(rep
            .errors
            .iter()
            .any(|e| e.contains("conflicting duplicate sha256 manifest entry")));
        let _ = std::fs::remove_dir_all(&base);
    }
}
