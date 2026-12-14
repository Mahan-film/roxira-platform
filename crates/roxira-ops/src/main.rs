use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::{Duration, Instant};

use chrono::{DateTime, TimeZone, Utc};
use clap::{Parser, Subcommand};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Hard burn-in lock deadline (2026-12-16 14:07:26 UTC). No bypass flag exists.
pub const BURNIN_END_EPOCH: i64 = 1797430046; // 2026-12-16T14:07:26Z

const KEY_PREFIXES: &[(&str, &[&str])] = &[
    (
        "GEMINI",
        &[
            "GEMINI_API_KEY",
            "GEMINI_API_KEY_2",
            "GEMINI_API_KEY_3",
            "GEMINI_API_KEY_4",
        ],
    ),
    (
        "MISTRAL",
        &[
            "MISTRAL_API_KEY",
            "MISTRAL_API_KEY_2",
            "MISTRAL_API_KEY_3",
            "MISTRAL_API_KEY_4",
        ],
    ),
    (
        "GROQ",
        &[
            "GROQ_API_KEY",
            "GROQ_API_KEY_2",
            "GROQ_API_KEY_3",
            "GROQ_API_KEY_4",
            "GROQ_API_KEY_5",
            "GROQ_API_KEY_6",
            "GROQ_API_KEY_7",
            "GROQ_API_KEY_8",
        ],
    ),
    (
        "OPENROUTER",
        &[
            "OPENROUTER_API_KEY",
            "OPENROUTER_API_KEY_2",
            "OPENROUTER_API_KEY_3",
            "OPENROUTER_API_KEY_4",
        ],
    ),
    (
        "ZAI",
        &[
            "ZAI_API_KEY",
            "ZAI_API_KEY_2",
            "ZAI_API_KEY_3",
            "ZAI_API_KEY_4",
        ],
    ),
    (
        "RUNCRATE",
        &[
            "RUNCRATE_API_KEY",
            "RUNCRATE_API_KEY_2",
            "RUNCRATE_API_KEY_3",
            "RUNCRATE_API_KEY_4",
        ],
    ),
    (
        "ASSEMBLYAI",
        &[
            "ASSEMBLYAI_API_KEYS",
            "ASSEMBLYAI_API_KEY",
            "ASSEMBLYAI_API_KEY_2",
            "ASSEMBLYAI_API_KEY_3",
            "ASSEMBLYAI_API_KEY_4",
            "ASSEMBLYAI_API_KEY_5",
        ],
    ),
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
    "Unlicense",
    "Unicode-3.0",
    "Unicode-DFS-2016",
    "BSL-1.0",
    "CDLA-Permissive-2.0",
];

const FORBIDDEN_SUBSTRINGS: &[&str] = &["GPL", "AGPL", "LGPL", "MPL", "SSPL", "BUSL", "EUPL"];

#[derive(Debug, Error)]
pub enum OpsError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON parse error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("command failed: {0}")]
    Command(String),
}

#[derive(Parser, Debug)]
#[command(name = "roxira-ops", version, about = "Roxira Rust ops CLI")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Check burn-in lock, key slot counts (zero secret values), and infra config presence
    Preflight {
        #[arg(long, default_value = "/opt/roxira_platform/.env")]
        env_file: PathBuf,
        #[arg(long, default_value = ".")]
        repo_root: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Run parallel non-blocking 2s-timeout probes against local KeyPool, Qdrant, and Voice Agent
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
    /// Scan cargo metadata to guarantee 100% permissive licenses across the workspace
    LicenseCheck {
        #[arg(long, default_value = "Cargo.toml")]
        manifest_path: PathBuf,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Serialize)]
pub struct ProviderSlotSummary {
    pub present_count: usize,
    pub present_slots: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct PreflightReport {
    pub checked_at_utc: String,
    pub burnin_end_utc: String,
    pub burnin_locked: bool,
    pub burnin_remaining_secs: i64,
    pub env_file_exists: bool,
    pub providers: BTreeMap<String, ProviderSlotSummary>,
    pub infra_configs: BTreeMap<String, bool>,
    pub overall_ok: bool,
}

#[derive(Debug, Serialize)]
pub struct EndpointProbe {
    pub name: String,
    pub url: String,
    pub ok: bool,
    pub status_code: Option<u16>,
    pub latency_ms: u128,
    pub detail: String,
}

#[derive(Debug, Serialize)]
pub struct ProbeReport {
    pub checked_at_utc: String,
    pub timeout_ms: u64,
    pub endpoints: Vec<EndpointProbe>,
    pub overall_ok: bool,
}

#[derive(Debug, Serialize)]
pub struct LicenseViolation {
    pub package: String,
    pub version: String,
    pub license: String,
}

#[derive(Debug, Serialize)]
pub struct LicenseReport {
    pub total_packages: usize,
    pub violations: Vec<LicenseViolation>,
    pub overall_ok: bool,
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

pub fn burnin_deadline() -> DateTime<Utc> {
    Utc.timestamp_opt(BURNIN_END_EPOCH, 0)
        .single()
        .expect("valid burn-in timestamp")
}

/// Extract ONLY non-empty env variable NAMES from an env file. Never stores or returns values.
pub fn parse_env_key_names(path: &Path) -> BTreeSet<String> {
    let mut keys = BTreeSet::new();
    let Ok(content) = fs::read_to_string(path) else {
        return keys;
    };
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            let key = k.trim();
            let val = v.trim().trim_matches('"').trim_matches('\'');
            if !key.is_empty() && !val.is_empty() {
                keys.insert(key.to_string());
            }
        }
    }
    keys
}

pub fn run_preflight(env_file: &Path, repo_root: &Path, now: DateTime<Utc>) -> PreflightReport {
    let deadline = burnin_deadline();
    let remaining = (deadline - now).num_seconds().max(0);
    let burnin_locked = now < deadline;
    let env_file_exists = env_file.is_file();
    let present_keys = parse_env_key_names(env_file);

    let mut providers = BTreeMap::new();
    for (provider, slots) in KEY_PREFIXES {
        let present_slots: Vec<String> = slots
            .iter()
            .filter(|slot| present_keys.contains(**slot))
            .map(|s| (*s).to_string())
            .collect();
        providers.insert(
            (*provider).to_string(),
            ProviderSlotSummary {
                present_count: present_slots.len(),
                present_slots,
            },
        );
    }

    let mut infra_configs = BTreeMap::new();
    for rel in [
        "config/key_pool.yaml",
        "scripts/infra/gateway_next/docker-compose.bifrost.yml",
        "scripts/ops/ci_box/dec16_cutover_preflight.py",
    ] {
        infra_configs.insert(rel.to_string(), repo_root.join(rel).is_file());
    }

    let overall_ok = !burnin_locked && env_file_exists && infra_configs.values().all(|v| *v);
    PreflightReport {
        checked_at_utc: now.to_rfc3339(),
        burnin_end_utc: deadline.to_rfc3339(),
        burnin_locked,
        burnin_remaining_secs: remaining,
        env_file_exists,
        providers,
        infra_configs,
        overall_ok,
    }
}

async fn probe_one(client: &reqwest::Client, name: &str, url: &str) -> EndpointProbe {
    let start = Instant::now();
    match client.get(url).send().await {
        Ok(resp) => {
            let code = resp.status().as_u16();
            let ok = (200..400).contains(&code);
            EndpointProbe {
                name: name.to_string(),
                url: url.to_string(),
                ok,
                status_code: Some(code),
                latency_ms: start.elapsed().as_millis(),
                detail: format!("HTTP {code}"),
            }
        }
        Err(err) => {
            let detail = if err.is_timeout() {
                "timeout".to_string()
            } else if err.is_connect() {
                "connection_refused".to_string()
            } else {
                "request_error".to_string()
            };
            EndpointProbe {
                name: name.to_string(),
                url: url.to_string(),
                ok: false,
                status_code: None,
                latency_ms: start.elapsed().as_millis(),
                detail,
            }
        }
    }
}

pub async fn run_probe(
    keypool_url: &str,
    qdrant_url: &str,
    voice_url: &str,
    timeout_ms: u64,
) -> ProbeReport {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .expect("reqwest client");

    let (kp, qd, vc) = tokio::join!(
        probe_one(&client, "keypool", keypool_url),
        probe_one(&client, "qdrant", qdrant_url),
        probe_one(&client, "voice_phone_agent", voice_url),
    );
    let endpoints = vec![kp, qd, vc];
    let overall_ok = endpoints.iter().all(|e| e.ok);
    ProbeReport {
        checked_at_utc: Utc::now().to_rfc3339(),
        timeout_ms,
        endpoints,
        overall_ok,
    }
}

/// Returns true iff an SPDX license expression permits a purely permissive choice (no copyleft).
pub fn is_permissive_license(expr: &str) -> bool {
    let cleaned = expr.trim();
    if cleaned.is_empty() {
        return false;
    }
    // Split OR-branches: if ANY OR-branch is completely permissive, the crate is compliant.
    let or_branches: Vec<&str> = cleaned.split(" OR ").collect();
    if or_branches.len() > 1 {
        return or_branches.into_iter().any(is_permissive_license);
    }
    // Handle "/" shorthand used by older crates (e.g. "MIT/Apache-2.0")
    if !cleaned.contains(" AND ") && cleaned.contains('/') {
        return cleaned.split('/').any(is_permissive_license);
    }
    // AND-branches: ALL parts must be permissive and none may contain copyleft substrings.
    for part in cleaned.split(" AND ") {
        let token = part.trim().trim_matches(|c| c == '(' || c == ')').trim();
        let upper = token.to_ascii_uppercase();
        if FORBIDDEN_SUBSTRINGS.iter().any(|bad| upper.contains(bad)) {
            return false;
        }
        if !PERMISSIVE_TOKENS
            .iter()
            .any(|ok| ok.eq_ignore_ascii_case(token))
        {
            return false;
        }
    }
    true
}

pub fn run_license_check(manifest_path: &Path) -> Result<LicenseReport, OpsError> {
    let output = Command::new("cargo")
        .args(["metadata", "--format-version", "1", "--manifest-path"])
        .arg(manifest_path)
        .output()?;
    if !output.status.success() {
        return Err(OpsError::Command(
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }
    let meta: CargoMetadata = serde_json::from_slice(&output.stdout)?;
    let mut violations = Vec::new();
    for pkg in &meta.packages {
        let lic = pkg.license.as_deref().unwrap_or("UNSPECIFIED");
        if !is_permissive_license(lic) {
            violations.push(LicenseViolation {
                package: pkg.name.clone(),
                version: pkg.version.clone(),
                license: lic.to_string(),
            });
        }
    }
    Ok(LicenseReport {
        total_packages: meta.packages.len(),
        overall_ok: violations.is_empty(),
        violations,
    })
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Commands::Preflight {
            env_file,
            repo_root,
            json,
        } => {
            let rep = run_preflight(&env_file, &repo_root, Utc::now());
            if json {
                println!("{}", serde_json::to_string_pretty(&rep).unwrap());
            } else {
                println!(
                    "preflight: overall_ok={} burnin_locked={} remaining_s={}",
                    rep.overall_ok, rep.burnin_locked, rep.burnin_remaining_secs
                );
            }
            if rep.overall_ok {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            }
        }
        Commands::Probe {
            keypool_url,
            qdrant_url,
            voice_url,
            timeout_ms,
            json,
        } => {
            let rep = run_probe(&keypool_url, &qdrant_url, &voice_url, timeout_ms).await;
            if json {
                println!("{}", serde_json::to_string_pretty(&rep).unwrap());
            } else {
                for ep in &rep.endpoints {
                    println!(
                        "[{}] {} ({}ms) - {}",
                        if ep.ok { "OK" } else { "FAIL" },
                        ep.name,
                        ep.latency_ms,
                        ep.detail
                    );
                }
            }
            if rep.overall_ok {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            }
        }
        Commands::LicenseCheck {
            manifest_path,
            json,
        } => match run_license_check(&manifest_path) {
            Ok(rep) => {
                if json {
                    println!("{}", serde_json::to_string_pretty(&rep).unwrap());
                } else {
                    println!(
                        "license-check: scanned={} violations={} overall_ok={}",
                        rep.total_packages,
                        rep.violations.len(),
                        rep.overall_ok
                    );
                }
                if rep.overall_ok {
                    ExitCode::SUCCESS
                } else {
                    ExitCode::from(1)
                }
            }
            Err(err) => {
                eprintln!("license-check error: {err}");
                ExitCode::from(2)
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn preflight_enforces_burnin_lock_and_leaks_zero_secrets() {
        let tmp = std::env::temp_dir().join(format!("roxira-ops-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("config")).unwrap();
        fs::create_dir_all(tmp.join("scripts/infra/gateway_next")).unwrap();
        fs::create_dir_all(tmp.join("scripts/ops/ci_box")).unwrap();
        fs::write(tmp.join("config/key_pool.yaml"), "schema_version: 1\n").unwrap();
        fs::write(
            tmp.join("scripts/infra/gateway_next/docker-compose.bifrost.yml"),
            "services: {}\n",
        )
        .unwrap();
        fs::write(
            tmp.join("scripts/ops/ci_box/dec16_cutover_preflight.py"),
            "# ok\n",
        )
        .unwrap();

        let env_path = tmp.join("test.env");
        let secret_val = "sk-super-secret-value-99999";
        fs::write(
            &env_path,
            format!("GROQ_API_KEY={secret_val}\nZAI_API_KEY=zai-secret-88888\n"),
        )
        .unwrap();

        // Before burn-in deadline -> MUST fail
        let before = Utc.with_ymd_and_hms(2026, 12, 16, 14, 7, 25).unwrap();
        let rep_before = run_preflight(&env_path, &tmp, before);
        assert!(rep_before.burnin_locked);
        assert!(!rep_before.overall_ok);

        // After burn-in deadline -> MUST pass and never contain secret values
        let after = Utc.with_ymd_and_hms(2026, 12, 16, 14, 7, 27).unwrap();
        let rep_after = run_preflight(&env_path, &tmp, after);
        assert!(!rep_after.burnin_locked);
        assert!(rep_after.overall_ok);
        assert_eq!(rep_after.providers["GROQ"].present_count, 1);
        assert_eq!(rep_after.providers["ZAI"].present_count, 1);

        let serialized = serde_json::to_string(&rep_after).unwrap();
        assert!(!serialized.contains(secret_val));
        assert!(!serialized.contains("zai-secret-88888"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn permissive_license_checker_accepts_mit_apache_and_rejects_copyleft() {
        assert!(is_permissive_license("MIT"));
        assert!(is_permissive_license("MIT OR Apache-2.0"));
        assert!(is_permissive_license(
            "Apache-2.0 WITH LLVM-exception OR MIT"
        ));
        assert!(is_permissive_license("BSD-3-Clause AND MIT"));
        assert!(!is_permissive_license("GPL-3.0-only"));
        assert!(!is_permissive_license("AGPL-3.0-or-later"));
        assert!(!is_permissive_license("MPL-2.0"));
        assert!(!is_permissive_license("SSPL-1.0"));
        assert!(!is_permissive_license("BUSL-1.1"));
    }

    #[tokio::test]
    async fn parallel_probe_succeeds_against_local_tcp_listeners() {
        async fn spawn_ok_server() -> String {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move {
                if let Ok((mut sock, _)) = listener.accept().await {
                    let mut buf = [0u8; 512];
                    let _ = sock.read(&mut buf).await;
                    let _ = sock
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK")
                        .await;
                }
            });
            format!("http://{addr}/health")
        }

        let u1 = spawn_ok_server().await;
        let u2 = spawn_ok_server().await;
        let u3 = spawn_ok_server().await;

        let rep = run_probe(&u1, &u2, &u3, 2000).await;
        assert!(rep.overall_ok, "{rep:?}");
        assert_eq!(rep.endpoints.len(), 3);
        assert!(rep.endpoints.iter().all(|e| e.status_code == Some(200)));
    }
}
