#![forbid(unsafe_code)]

use serde::Serialize;
use std::io::{self, BufRead, Write};
use std::time::Instant;

const REDACTED: &str = "[REDACTED]";
const ENV_KEYS: &[&str] = &[
    "OPENROUTER_API_KEY",
    "MISTRAL_API_KEY",
    "ZAI_API_KEY",
    "ASSEMBLYAI_API_KEY",
    "GEMINI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "LIVEKIT_API_SECRET",
    "CLOUDFLARE_API_TOKEN",
    "RESTIC_PASSWORD",
    "HMAC_SECRET",
    "JWT_SECRET",
    "TUNNEL_TOKEN",
    "RUNCRATE_API_KEY",
    "GROQ_API_KEY",
];

#[derive(Debug, Clone, Default)]
pub struct ScrubState {
    in_private_key: bool,
    pub redactions: usize,
}

#[derive(Debug, Serialize)]
pub struct ScrubBenchReport {
    pub lines: usize,
    pub input_bytes: usize,
    pub redactions: usize,
    pub elapsed_ms: f64,
    pub mb_per_sec: f64,
}

fn is_tok(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'+' | b'/' | b'=')
}
fn is_b64u(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn redact_named_keys(input: &str, count: &mut usize) -> String {
    let mut work = input.to_string();
    for &key in ENV_KEYS {
        let mut out = String::with_capacity(work.len());
        let mut rest = work.as_str();
        while let Some(pos) = rest.find(key) {
            let before_ok = pos == 0 || !rest.as_bytes()[pos - 1].is_ascii_alphanumeric();
            out.push_str(&rest[..pos + key.len()]);
            let mut after = &rest[pos + key.len()..];
            if !before_ok {
                rest = after;
                continue;
            }
            let mut sep = String::new();
            if let Some(a) = after.strip_prefix('"').or_else(|| after.strip_prefix('\'')) {
                sep.push(after.as_bytes()[0] as char);
                after = a;
            }
            let ws1 = after.bytes().take_while(u8::is_ascii_whitespace).count();
            sep.push_str(&after[..ws1]);
            after = &after[ws1..];
            if let Some(a) = after.strip_prefix('=').or_else(|| after.strip_prefix(':')) {
                sep.push(after.as_bytes()[0] as char);
                after = a;
                let ws2 = after.bytes().take_while(u8::is_ascii_whitespace).count();
                sep.push_str(&after[..ws2]);
                after = &after[ws2..];
                let quote = after
                    .as_bytes()
                    .first()
                    .copied()
                    .filter(|&b| b == b'"' || b == b'\'');
                if let Some(q) = quote {
                    sep.push(q as char);
                    after = &after[1..];
                }
                let vlen = if let Some(q) = quote {
                    after.bytes().take_while(|&b| b != q).count()
                } else {
                    after
                        .bytes()
                        .take_while(|b| {
                            !b.is_ascii_whitespace()
                                && !matches!(*b, b',' | b'}' | b';' | b'"' | b'\'')
                        })
                        .count()
                };
                out.push_str(&sep);
                if vlen > 0 && !after.starts_with(REDACTED) {
                    out.push_str(REDACTED);
                    *count += 1;
                    rest = &after[vlen..];
                } else {
                    rest = after;
                }
            } else {
                out.push_str(&sep);
                rest = after;
            }
        }
        out.push_str(rest);
        work = out;
    }
    work
}

fn redact_dsn_passwords(input: &str, count: &mut usize) -> String {
    let mut work = input.to_string();
    for scheme in [
        "postgres://",
        "postgresql://",
        "redis://",
        "rediss://",
        "valkey://",
        "amqp://",
    ] {
        let mut out = String::with_capacity(work.len());
        let mut rest = work.as_str();
        while let Some(pos) = rest.find(scheme) {
            out.push_str(&rest[..pos + scheme.len()]);
            let after = &rest[pos + scheme.len()..];
            let end = after
                .bytes()
                .take_while(|b| {
                    !b.is_ascii_whitespace() && !matches!(*b, b'"' | b'\'' | b')' | b'>')
                })
                .count();
            let seg = &after[..end];
            if let Some(at) = seg.find('@') {
                if let Some(col) = seg[..at].find(':') {
                    let pass = &seg[col + 1..at];
                    if !pass.is_empty() && pass != REDACTED {
                        out.push_str(&seg[..col + 1]);
                        out.push_str(REDACTED);
                        out.push_str(&seg[at..]);
                        *count += 1;
                        rest = &after[end..];
                        continue;
                    }
                }
            }
            out.push_str(seg);
            rest = &after[end..];
        }
        out.push_str(rest);
        work = out;
    }
    work
}

fn redact_headers_and_prefixes(input: &str, count: &mut usize) -> String {
    let mut work = input.to_string();
    for marker in [
        "Authorization: Bearer ",
        "authorization: bearer ",
        "Authorization: ",
        "authorization: ",
        "Bearer ",
        "bearer ",
    ] {
        let mut out = String::with_capacity(work.len());
        let mut rest = work.as_str();
        while let Some(pos) = rest.find(marker) {
            out.push_str(&rest[..pos + marker.len()]);
            let after = &rest[pos + marker.len()..];
            let tlen = after
                .bytes()
                .take_while(|b| {
                    !b.is_ascii_whitespace() && !matches!(*b, b'"' | b'\'' | b',' | b'}')
                })
                .count();
            if tlen >= 6 && !after.starts_with(REDACTED) {
                out.push_str(REDACTED);
                *count += 1;
                rest = &after[tlen..];
            } else {
                rest = after;
            }
        }
        out.push_str(rest);
        work = out;
    }
    for (prefix, min_tail) in [
        ("sk-or-v1-", 12usize),
        ("sk-ant-", 12),
        ("github_pat_", 16),
        ("eyJhIjoi", 24),
        ("sk-", 16),
        ("AIza", 16),
        ("ghp_", 16),
        ("gho_", 16),
        ("ghs_", 16),
        ("gsk_", 16),
        ("xoxb-", 12),
    ] {
        let mut out = String::with_capacity(work.len());
        let mut rest = work.as_str();
        while let Some(pos) = rest.find(prefix) {
            out.push_str(&rest[..pos]);
            let after = &rest[pos + prefix.len()..];
            let tlen = after.bytes().take_while(|&b| is_tok(b)).count();
            if tlen >= min_tail {
                out.push_str(REDACTED);
                *count += 1;
                rest = &after[tlen..];
            } else {
                out.push_str(prefix);
                rest = after;
            }
        }
        out.push_str(rest);
        work = out;
    }
    work
}

fn redact_jwts(input: &str, count: &mut usize) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find("eyJ") {
        out.push_str(&rest[..pos]);
        let cand = &rest[pos..];
        let b = cand.as_bytes();
        let p1 = b.iter().take_while(|&&c| is_b64u(c)).count();
        if p1 >= 13 && b.get(p1) == Some(&b'.') {
            let s2 = &b[p1 + 1..];
            let p2 = s2.iter().take_while(|&&c| is_b64u(c)).count();
            if p2 >= 10 && s2.get(p2) == Some(&b'.') {
                let s3 = &s2[p2 + 1..];
                let p3 = s3.iter().take_while(|&&c| is_b64u(c)).count();
                if p3 >= 10 {
                    out.push_str(REDACTED);
                    *count += 1;
                    rest = &cand[p1 + 1 + p2 + 1 + p3..];
                    continue;
                }
            }
        }
        out.push_str("eyJ");
        rest = &cand[3..];
    }
    out.push_str(rest);
    out
}

pub fn scrub_line(line: &str, state: &mut ScrubState) -> String {
    let has_begin = line.contains("-----BEGIN ") && line.contains("PRIVATE KEY-----");
    let has_end = line.contains("-----END ") && line.contains("PRIVATE KEY-----");
    if has_begin {
        state.in_private_key = !has_end;
        state.redactions += 1;
        return format!("{REDACTED}_PRIVATE_KEY_BLOCK");
    }
    if state.in_private_key {
        if has_end {
            state.in_private_key = false;
        }
        return String::new();
    }
    let mut s = redact_named_keys(line, &mut state.redactions);
    s = redact_dsn_passwords(&s, &mut state.redactions);
    s = redact_headers_and_prefixes(&s, &mut state.redactions);
    redact_jwts(&s, &mut state.redactions)
}

pub fn scrub_stream<R: BufRead, W: Write>(mut reader: R, mut writer: W) -> io::Result<usize> {
    let mut state = ScrubState::default();
    let mut buf = String::new();
    loop {
        buf.clear();
        if reader.read_line(&mut buf)? == 0 {
            break;
        }
        let had_nl = buf.ends_with('\n');
        let cleaned = scrub_line(buf.trim_end_matches(['\r', '\n']), &mut state);
        if !(state.in_private_key && cleaned.is_empty()) {
            writer.write_all(cleaned.as_bytes())?;
            if had_nl {
                writer.write_all(b"\n")?;
            }
        }
    }
    writer.flush()?;
    Ok(state.redactions)
}

pub fn bench_scrub(lines: usize) -> ScrubBenchReport {
    let fake_sk = format!("{}0123456789abcdef0123456789", "sk-or-v1-");
    let sample = format!(
        "2026-12-15T07:30:00Z INFO runner OPENROUTER_API_KEY={fake_sk} db=postgres://roxira:SuperSecretPass123@127.0.0.1:5432/app Authorization: Bearer tok1234567890\n"
    );
    let input_bytes = sample.len() * lines;
    let mut state = ScrubState::default();
    let t0 = Instant::now();
    for _ in 0..lines {
        let _ = scrub_line(sample.trim_end(), &mut state);
    }
    let elapsed_s = t0.elapsed().as_secs_f64().max(1e-9);
    ScrubBenchReport {
        lines,
        input_bytes,
        redactions: state.redactions,
        elapsed_ms: ((elapsed_s * 1000.0) * 100.0).round() / 100.0,
        mb_per_sec: (((input_bytes as f64 / (1024.0 * 1024.0)) / elapsed_s) * 100.0).round()
            / 100.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrubs_roxira_keys_jwts_cf_tunnel_dsns_and_pem() {
        let sk_or = format!("{}AbCdEfGhIjKlMnOpQr", "sk-or-v1-");
        let jwt = format!(
            "{}.{}.{}",
            "eyJhbGciOiJIUzI1NiJ9",
            "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
            "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV"
        );
        let cf = format!("{}MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY=", "eyJhIjoi");
        let pem_s = format!("{}RSA {}", "-----BEGIN ", "PRIVATE KEY-----");
        let pem_e = format!("{}RSA {}", "-----END ", "PRIVATE KEY-----");
        let input = format!(
            "OPENROUTER_API_KEY={sk_or}\n{{\"MISTRAL_API_KEY\": \"m_secret_value_99\"}}\njwt={jwt} cf={cf}\ndsn=amqp://u:AmqpPass9@127.0.0.1:5672/\n{pem_s}\nMIIEvQIBADAN\n{pem_e}\nok_tail\n"
        );
        let mut out = Vec::new();
        let n = scrub_stream(input.as_bytes(), &mut out).unwrap();
        let s = String::from_utf8(out).unwrap();
        assert!(n >= 6);
        for leaked in [
            &sk_or,
            "m_secret_value_99",
            &jwt,
            &cf,
            "AmqpPass9",
            "MIIEvQIBADAN",
        ] {
            assert!(!s.contains(leaked), "leaked: {leaked}");
        }
        assert!(s.contains("OPENROUTER_API_KEY=[REDACTED]"));
        assert!(s.contains("\"MISTRAL_API_KEY\": \"[REDACTED]\""));
        assert!(s.contains("amqp://u:[REDACTED]@127.0.0.1:5672/"));
        assert!(s.contains("ok_tail"));
    }
}
