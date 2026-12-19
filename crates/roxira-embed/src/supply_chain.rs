#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};

/// File extensions explicitly hard-rejected due to pickle/arbitrary-code execution risk.
pub const FORBIDDEN_EXTENSIONS: &[&str] = &[
    "bin", "pt", "pth", "pkl", "pickle", "ckpt", "joblib", "py", "pyc", "pyo", "so", "dylib",
    "dll", "sh", "exe",
];

/// Allowed model weight extensions.
pub const ALLOWED_WEIGHT_EXTENSIONS: &[&str] = &["onnx", "safetensors"];

/// Allowed non-weight metadata/config extensions alongside verified weights.
pub const ALLOWED_METADATA_EXTENSIONS: &[&str] = &["json"];

/// Default manifest filename inside a pinned model directory.
pub const DEFAULT_MANIFEST_FILENAME: &str = "manifest.json";

/// Maximum manifest size accepted (1 MiB) to prevent memory exhaustion.
pub const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;

/// Maximum JSON config size inspected for `trust_remote_code` (16 MiB).
pub const MAX_CONFIG_JSON_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelManifest {
    pub model_id: String,
    pub revision: String,
    #[serde(default)]
    pub trust_remote_code: Option<bool>,
    pub files: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VerificationReport {
    pub model_id: String,
    pub revision: String,
    pub model_dir: String,
    pub verified_files: usize,
    pub weight_files: Vec<String>,
    pub status: String,
}

#[derive(Debug, thiserror::Error)]
pub enum SupplyChainError {
    #[error("invalid manifest revision '{0}': must match ^[0-9a-f]{{40}}$")]
    InvalidRevision(String),
    #[error("invalid manifest: {0}")]
    InvalidManifest(String),
    #[error("forbidden file extension '{ext}' at '{path}'")]
    ForbiddenExtension { path: String, ext: String },
    #[error("unsupported file extension '{ext}' at '{path}' (allowed weights: .onnx, .safetensors; metadata: .json)")]
    UnsupportedExtension { path: String, ext: String },
    #[error("trust_remote_code=true is forbidden (found in '{0}')")]
    TrustRemoteCodeForbidden(String),
    #[error("invalid or unsafe path '{0}': {1}")]
    UnsafePath(String, String),
    #[error("symlink traversal is forbidden at '{0}'")]
    SymlinkForbidden(String),
    #[error("missing required file '{0}'")]
    MissingFile(String),
    #[error("sha256 mismatch for '{path}': expected {expected}, got {actual}")]
    DigestMismatch {
        path: String,
        expected: String,
        actual: String,
    },
    #[error("invalid config json at '{path}': {reason}")]
    InvalidConfigJson { path: String, reason: String },
    #[error("io error at '{path}': {reason}")]
    Io { path: String, reason: String },
}

/// Validates that `rev` is strictly a 40-character lowercase hexadecimal Git commit SHA.
pub fn is_valid_commit_sha40(rev: &str) -> bool {
    rev.len() == 40
        && rev
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates that `digest` is strictly a 64-character lowercase hexadecimal SHA-256 string.
pub fn is_valid_sha256_hex(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Constant-time comparison for equal-length ASCII hex digests.
fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Extracts lowercase ASCII extension without leading dot, if any.
fn lowercase_extension(path: &str) -> Option<String> {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
}

fn validate_relative_manifest_path(raw: &str) -> Result<PathBuf, SupplyChainError> {
    if raw.is_empty() {
        return Err(SupplyChainError::UnsafePath(
            raw.to_string(),
            "empty path".to_string(),
        ));
    }
    if raw.contains('\\') || raw.contains('\0') {
        return Err(SupplyChainError::UnsafePath(
            raw.to_string(),
            "contains backslash or null byte".to_string(),
        ));
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        return Err(SupplyChainError::UnsafePath(
            raw.to_string(),
            "absolute path not allowed".to_string(),
        ));
    }
    let mut clean = PathBuf::new();
    let mut component_count = 0usize;
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => {
                clean.push(seg);
                component_count += 1;
            }
            Component::CurDir => {
                return Err(SupplyChainError::UnsafePath(
                    raw.to_string(),
                    "non-canonical '.' component not allowed".to_string(),
                ));
            }
            Component::ParentDir => {
                return Err(SupplyChainError::UnsafePath(
                    raw.to_string(),
                    "parent directory '..' traversal not allowed".to_string(),
                ));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(SupplyChainError::UnsafePath(
                    raw.to_string(),
                    "root or prefix component not allowed".to_string(),
                ));
            }
        }
    }
    if component_count == 0 {
        return Err(SupplyChainError::UnsafePath(
            raw.to_string(),
            "no path components".to_string(),
        ));
    }
    Ok(clean)
}

fn check_extension_policy(rel_path: &str) -> Result<bool, SupplyChainError> {
    let ext = lowercase_extension(rel_path).unwrap_or_default();
    if FORBIDDEN_EXTENSIONS.contains(&ext.as_str()) {
        return Err(SupplyChainError::ForbiddenExtension {
            path: rel_path.to_string(),
            ext,
        });
    }
    if ALLOWED_WEIGHT_EXTENSIONS.contains(&ext.as_str()) {
        return Ok(true);
    }
    if ALLOWED_METADATA_EXTENSIONS.contains(&ext.as_str()) {
        return Ok(false);
    }
    Err(SupplyChainError::UnsupportedExtension {
        path: rel_path.to_string(),
        ext,
    })
}

fn value_enables_trust_remote_code(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if k.eq_ignore_ascii_case("trust_remote_code") {
                    match v {
                        serde_json::Value::Bool(true) => return true,
                        serde_json::Value::String(s)
                            if s.trim().eq_ignore_ascii_case("true") || s.trim() == "1" =>
                        {
                            return true;
                        }
                        serde_json::Value::Number(n) if n.as_u64() == Some(1) => return true,
                        _ => {}
                    }
                }
                if value_enables_trust_remote_code(v) {
                    return true;
                }
            }
            false
        }
        serde_json::Value::Array(items) => items.iter().any(value_enables_trust_remote_code),
        _ => false,
    }
}

fn inspect_json_for_trust_remote_code(path: &Path, display: &str) -> Result<(), SupplyChainError> {
    let meta = fs::symlink_metadata(path).map_err(|e| SupplyChainError::Io {
        path: display.to_string(),
        reason: e.to_string(),
    })?;
    if meta.file_type().is_symlink() {
        return Err(SupplyChainError::SymlinkForbidden(display.to_string()));
    }
    if meta.len() > MAX_CONFIG_JSON_BYTES {
        return Err(SupplyChainError::InvalidConfigJson {
            path: display.to_string(),
            reason: format!("exceeds {MAX_CONFIG_JSON_BYTES} bytes limit"),
        });
    }
    let content = fs::read_to_string(path).map_err(|e| SupplyChainError::Io {
        path: display.to_string(),
        reason: e.to_string(),
    })?;
    let parsed: serde_json::Value =
        serde_json::from_str(&content).map_err(|e| SupplyChainError::InvalidConfigJson {
            path: display.to_string(),
            reason: e.to_string(),
        })?;
    if value_enables_trust_remote_code(&parsed) {
        return Err(SupplyChainError::TrustRemoteCodeForbidden(
            display.to_string(),
        ));
    }
    Ok(())
}

/// Computes the lowercase hex SHA-256 digest of a regular file without buffering it whole in RAM.
pub fn compute_file_sha256(path: &Path) -> Result<String, SupplyChainError> {
    let display = path.display().to_string();
    let mut file = File::open(path).map_err(|e| SupplyChainError::Io {
        path: display.clone(),
        reason: e.to_string(),
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0_u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| SupplyChainError::Io {
            path: display.clone(),
            reason: e.to_string(),
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(bytes_to_lower_hex(&digest))
}

fn bytes_to_lower_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Verifies that no path segment inside `model_dir` leading to `rel` is a symlink,
/// and that the canonicalized target remains strictly inside `canonical_root`.
fn resolve_no_symlink_child(
    canonical_root: &Path,
    rel: &Path,
    display: &str,
) -> Result<PathBuf, SupplyChainError> {
    let mut current = canonical_root.to_path_buf();
    for comp in rel.components() {
        current.push(comp);
        let meta = match fs::symlink_metadata(&current) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(SupplyChainError::MissingFile(display.to_string()));
            }
            Err(e) => {
                return Err(SupplyChainError::Io {
                    path: display.to_string(),
                    reason: e.to_string(),
                });
            }
        };
        if meta.file_type().is_symlink() {
            return Err(SupplyChainError::SymlinkForbidden(display.to_string()));
        }
    }
    let meta = fs::symlink_metadata(&current).map_err(|e| SupplyChainError::Io {
        path: display.to_string(),
        reason: e.to_string(),
    })?;
    if !meta.file_type().is_file() {
        return Err(SupplyChainError::UnsafePath(
            display.to_string(),
            "target is not a regular file".to_string(),
        ));
    }
    let canonical_target = fs::canonicalize(&current).map_err(|e| SupplyChainError::Io {
        path: display.to_string(),
        reason: e.to_string(),
    })?;
    if !canonical_target.starts_with(canonical_root) {
        return Err(SupplyChainError::SymlinkForbidden(display.to_string()));
    }
    Ok(canonical_target)
}

/// Iteratively walks `root_dir` using an explicit stack and `symlink_metadata` (never following
/// symlinks) to reject unlisted symlinks, forbidden extensions (`.bin`, `.pt`, `.pth`, `.pkl`,
/// `.pickle`, `.py`, ...), and any JSON config enabling `trust_remote_code: true`.
/// Skips re-inspecting `canonical_manifest_path`, which `load_manifest` has already validated.
fn audit_model_dir_tree(
    canonical_root: &Path,
    canonical_manifest_path: &Path,
) -> Result<(), SupplyChainError> {
    let mut stack: Vec<PathBuf> = vec![canonical_root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir).map_err(|e| SupplyChainError::Io {
            path: dir.display().to_string(),
            reason: e.to_string(),
        })?;
        for entry in entries {
            let entry = entry.map_err(|e| SupplyChainError::Io {
                path: dir.display().to_string(),
                reason: e.to_string(),
            })?;
            let path = entry.path();
            let rel_display = path
                .strip_prefix(canonical_root)
                .unwrap_or(&path)
                .display()
                .to_string();
            let meta = fs::symlink_metadata(&path).map_err(|e| SupplyChainError::Io {
                path: rel_display.clone(),
                reason: e.to_string(),
            })?;
            if meta.file_type().is_symlink() {
                return Err(SupplyChainError::SymlinkForbidden(rel_display));
            }
            if meta.file_type().is_dir() {
                stack.push(path);
                continue;
            }
            let ext = lowercase_extension(&rel_display).unwrap_or_default();
            if FORBIDDEN_EXTENSIONS.contains(&ext.as_str()) {
                return Err(SupplyChainError::ForbiddenExtension {
                    path: rel_display,
                    ext,
                });
            }
            if ext == "json" {
                let canonical_file = fs::canonicalize(&path).map_err(|e| SupplyChainError::Io {
                    path: rel_display.clone(),
                    reason: e.to_string(),
                })?;
                if canonical_file == canonical_manifest_path {
                    continue;
                }
                inspect_json_for_trust_remote_code(&path, &rel_display)?;
            }
        }
    }
    Ok(())
}

/// Parses and validates a `ModelManifest` from disk without mutating anything.
pub fn load_manifest(manifest_path: &Path) -> Result<(ModelManifest, PathBuf), SupplyChainError> {
    let display = manifest_path.display().to_string();
    let meta = match fs::symlink_metadata(manifest_path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Err(SupplyChainError::MissingFile(display));
        }
        Err(e) => {
            return Err(SupplyChainError::Io {
                path: display,
                reason: e.to_string(),
            });
        }
    };
    if meta.file_type().is_symlink() {
        return Err(SupplyChainError::SymlinkForbidden(display));
    }
    if !meta.file_type().is_file() {
        return Err(SupplyChainError::InvalidManifest(
            "manifest path is not a regular file".to_string(),
        ));
    }
    if meta.len() > MAX_MANIFEST_BYTES {
        return Err(SupplyChainError::InvalidManifest(format!(
            "manifest exceeds {MAX_MANIFEST_BYTES} bytes"
        )));
    }
    let raw = fs::read_to_string(manifest_path).map_err(|e| SupplyChainError::Io {
        path: display.clone(),
        reason: e.to_string(),
    })?;
    let value: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| SupplyChainError::InvalidManifest(e.to_string()))?;
    if value_enables_trust_remote_code(&value) {
        return Err(SupplyChainError::TrustRemoteCodeForbidden(display));
    }
    let manifest: ModelManifest = serde_json::from_value(value)
        .map_err(|e| SupplyChainError::InvalidManifest(e.to_string()))?;
    let canonical = fs::canonicalize(manifest_path).map_err(|e| SupplyChainError::Io {
        path: display,
        reason: e.to_string(),
    })?;
    Ok((manifest, canonical))
}

/// Validates a model directory against a pinned manifest JSON (fail-closed).
pub fn verify_model_dir(
    model_dir: &Path,
    manifest_path: &Path,
) -> Result<VerificationReport, SupplyChainError> {
    let dir_display = model_dir.display().to_string();
    let dir_meta = match fs::symlink_metadata(model_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Err(SupplyChainError::MissingFile(dir_display));
        }
        Err(e) => {
            return Err(SupplyChainError::Io {
                path: dir_display,
                reason: e.to_string(),
            });
        }
    };
    if !dir_meta.file_type().is_dir() && dir_meta.file_type().is_symlink() {
        return Err(SupplyChainError::SymlinkForbidden(dir_display));
    }
    if !dir_meta.is_dir() {
        return Err(SupplyChainError::UnsafePath(
            dir_display,
            "model_dir is not a directory".to_string(),
        ));
    }
    let canonical_root = fs::canonicalize(model_dir).map_err(|e| SupplyChainError::Io {
        path: dir_display.clone(),
        reason: e.to_string(),
    })?;

    let (manifest, canonical_manifest) = load_manifest(manifest_path)?;

    if manifest.model_id.trim().is_empty() {
        return Err(SupplyChainError::InvalidManifest(
            "model_id must be non-empty".to_string(),
        ));
    }
    if !is_valid_commit_sha40(&manifest.revision) {
        return Err(SupplyChainError::InvalidRevision(manifest.revision));
    }
    if manifest.trust_remote_code == Some(true) {
        return Err(SupplyChainError::TrustRemoteCodeForbidden(
            manifest_path.display().to_string(),
        ));
    }
    if manifest.files.is_empty() {
        return Err(SupplyChainError::InvalidManifest(
            "manifest 'files' map must not be empty".to_string(),
        ));
    }

    // Step 1: Audit entire model directory tree for unlisted symlinks, forbidden extensions,
    // and any JSON config containing `trust_remote_code: true`.
    audit_model_dir_tree(&canonical_root, &canonical_manifest)?;

    // Step 2: Verify every manifest entry strictly (extension allowlist, no traversal/symlink,
    // SHA-256 match).
    let mut weight_files = Vec::new();
    for (rel_str, expected_digest) in &manifest.files {
        let rel_path = validate_relative_manifest_path(rel_str)?;
        let is_weight = check_extension_policy(rel_str)?;
        if !is_valid_sha256_hex(expected_digest) {
            return Err(SupplyChainError::InvalidManifest(format!(
                "invalid sha256 hex digest for '{rel_str}'"
            )));
        }
        let target = resolve_no_symlink_child(&canonical_root, &rel_path, rel_str)?;
        let ext = lowercase_extension(rel_str).unwrap_or_default();
        if ext == "json" && target != canonical_manifest {
            inspect_json_for_trust_remote_code(&target, rel_str)?;
        }
        let actual_digest = compute_file_sha256(&target)?;
        if !constant_time_eq(&actual_digest, expected_digest) {
            return Err(SupplyChainError::DigestMismatch {
                path: rel_str.clone(),
                expected: expected_digest.clone(),
                actual: actual_digest,
            });
        }
        if is_weight {
            weight_files.push(rel_str.clone());
        }
    }

    if weight_files.is_empty() {
        return Err(SupplyChainError::InvalidManifest(
            "manifest must contain at least one .onnx or .safetensors weight file".to_string(),
        ));
    }

    Ok(VerificationReport {
        model_id: manifest.model_id,
        revision: manifest.revision,
        model_dir: dir_display,
        verified_files: manifest.files.len(),
        weight_files,
        status: "verified".to_string(),
    })
}
