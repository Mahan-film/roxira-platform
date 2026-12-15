#![forbid(unsafe_code)]

use serde::Serialize;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Serialize)]
pub struct GuardFinding {
    pub rule: String,
    pub severity: String,
    pub file: String,
    pub line: usize,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GuardScanReport {
    pub base: String,
    pub changed_files: usize,
    pub findings: Vec<GuardFinding>,
    pub overall_ok: bool,
}

fn is_code_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [
        ".py", ".rs", ".ts", ".tsx", ".js", ".jsx", ".yml", ".yaml", ".toml", ".json", ".sh",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

fn has_long_token_after(line: &str, prefix: &str, min_len: usize) -> bool {
    let mut rest = line;
    while let Some(pos) = rest.find(prefix) {
        let after = &rest[pos + prefix.len()..];
        let tok_len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
            .count();
        if tok_len >= min_len {
            return true;
        }
        rest = after;
    }
    false
}

fn has_private_key_header(line: &str) -> bool {
    let begin = "-----BEGIN ";
    let end = "PRIVATE KEY-----";
    let mut rest = line;
    while let Some(pos) = rest.find(begin) {
        let after = &rest[pos + begin.len()..];
        if let Some(end_pos) = after.find(end) {
            let middle = &after[..end_pos];
            if middle.len() <= 32
                && middle
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ')
            {
                return true;
            }
        }
        rest = after;
    }
    false
}

fn detect_secret_rule(line: &str) -> Option<&'static str> {
    if has_private_key_header(line) {
        return Some("private_key_block");
    }
    const CHECKS: &[(&str, &str, usize)] = &[
        ("openai_or_provider_sk", "sk-", 24),
        ("google_api_key", "AIza", 24),
        ("groq_api_key", "gsk_", 20),
        ("github_pat_classic", "ghp_", 20),
        ("github_pat_fine", "github_pat_", 24),
        ("aws_access_key", "AKIA", 16),
    ];
    for (rule, prefix, min_len) in CHECKS {
        if has_long_token_after(line, prefix, *min_len) {
            return Some(rule);
        }
    }
    None
}

fn has_markdown_url_link(line: &str) -> bool {
    line.find("[http").is_some_and(|open| {
        let tail = &line[open..];
        tail.contains("](http://") || tail.contains("](https://")
    })
}

pub fn scan_unified_diff(
    diff_text: &str,
    changed_files: &[String],
    allowed_prefixes: &[String],
    base: &str,
) -> GuardScanReport {
    let mut findings = Vec::new();

    if !allowed_prefixes.is_empty() {
        for f in changed_files {
            if !allowed_prefixes.iter().any(|p| f.starts_with(p.as_str())) {
                findings.push(GuardFinding {
                    rule: "path_lock_violation".to_string(),
                    severity: "blocker".to_string(),
                    file: f.clone(),
                    line: 0,
                    message: "File modified outside allowed lane prefixes".to_string(),
                });
            }
        }
    }

    let mut current_file = String::new();
    let mut current_line: usize = 0;

    for raw in diff_text.lines() {
        if let Some(rest) = raw.strip_prefix("+++ b/") {
            current_file = rest.to_string();
            continue;
        }
        if raw.starts_with("@@ ") {
            if let Some(plus_part) = raw.split('+').nth(1) {
                let num_str: String = plus_part
                    .chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect();
                current_line = num_str.parse::<usize>().unwrap_or(1).saturating_sub(1);
            }
            continue;
        }
        if raw.starts_with("+++") || raw.starts_with("---") {
            continue;
        }
        if let Some(added) = raw.strip_prefix('+') {
            current_line = current_line.saturating_add(1);
            if let Some(rule) = detect_secret_rule(added) {
                findings.push(GuardFinding {
                    rule: format!("secret_pattern:{rule}"),
                    severity: "blocker".to_string(),
                    file: current_file.clone(),
                    line: current_line,
                    message: "Potential hardcoded secret detected on added line (value redacted)"
                        .to_string(),
                });
            }
            if is_code_file(&current_file) && has_markdown_url_link(added) {
                findings.push(GuardFinding {
                    rule: "broken_markdown_url".to_string(),
                    severity: "blocker".to_string(),
                    file: current_file.clone(),
                    line: current_line,
                    message: "Markdown link syntax detected inside code URL literal".to_string(),
                });
            }
        }
    }

    GuardScanReport {
        base: base.to_string(),
        changed_files: changed_files.len(),
        overall_ok: findings.is_empty(),
        findings,
    }
}

fn resolve_diff_base(repo: &Path, base: &str) -> String {
    if let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["merge-base", base, "HEAD"])
        .output()
    {
        if out.status.success() {
            let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !sha.is_empty() {
                return sha;
            }
        }
    }
    base.to_string()
}

pub fn run_git_guard_scan(
    repo: &Path,
    base: &str,
    allowed_prefixes: &[String],
) -> Result<GuardScanReport, String> {
    let diff_base = resolve_diff_base(repo, base);
    let names_out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["diff", "--name-only", &diff_base])
        .output()
        .map_err(|e| format!("failed to run git diff --name-only: {e}"))?;
    if !names_out.status.success() {
        return Err(String::from_utf8_lossy(&names_out.stderr)
            .trim()
            .to_string());
    }
    let changed_files: Vec<String> = String::from_utf8_lossy(&names_out.stdout)
        .lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let diff_out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["diff", "--unified=0", &diff_base])
        .output()
        .map_err(|e| format!("failed to run git diff: {e}"))?;
    if !diff_out.status.success() {
        return Err(String::from_utf8_lossy(&diff_out.stderr).trim().to_string());
    }
    Ok(scan_unified_diff(
        &String::from_utf8_lossy(&diff_out.stdout),
        &changed_files,
        allowed_prefixes,
        &diff_base,
    ))
}

#[cfg(test)]
mod tests {
    use super::has_private_key_header;

    #[test]
    fn pem_detector_matches_real_headers_without_false_positive_on_code() {
        let rsa_hdr = format!("{}RSA {}", "-----BEGIN ", "PRIVATE KEY-----");
        let generic_hdr = format!("{}{}", "-----BEGIN ", "PRIVATE KEY-----");
        let code_line = format!(
            "if s.contains(\"{}\") && s.contains(\"{}\")",
            "-----BEGIN ", "PRIVATE KEY-----"
        );
        assert!(has_private_key_header(&rsa_hdr));
        assert!(has_private_key_header(&generic_hdr));
        assert!(!has_private_key_header(&code_line));
    }
}
