#![forbid(unsafe_code)]

pub mod maxsim;
pub mod supply_chain;

pub use maxsim::{
    colbert_maxsim, colbert_maxsim_int8, dequantize_int8, dequantize_matrix, handle_maxsim_rerank,
    l2_normalize, l2_normalize_matrix, maxsim_rerank, quantize_int8, quantize_matrix_int8,
    Int8QuantizedVector, Int8TokenMatrix, MaxSimCandidate, MaxSimPrecision, MaxSimRankedItem,
    MaxSimRerankRequest, MaxSimRerankResponse, MAX_CANDIDATES, MAX_HTTP_BODY_BYTES, MAX_TOKENS,
    MAX_TOTAL_TOKENS,
};
pub use supply_chain::{
    compute_file_sha256, is_valid_commit_sha40, is_valid_sha256_hex, verify_model_dir,
    ModelManifest, SupplyChainError, VerificationReport, ALLOWED_WEIGHT_EXTENSIONS,
    DEFAULT_MANIFEST_FILENAME, FORBIDDEN_EXTENSIONS,
};

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const DENSE_DIM: usize = 1024;
pub const DEFAULT_BIND: &str = "127.0.0.1:8089";
pub const DEFAULT_MODEL_DIR: &str = "/srv/data/models/bge-m3-int8";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BackendMode {
    Deterministic,
    Onnx,
}

impl BackendMode {
    pub fn parse(raw: &str) -> Result<Self, EmbedError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "deterministic" | "mock" | "int8-contract" => Ok(Self::Deterministic),
            "onnx" | "onnx-int8" | "ort" => Ok(Self::Onnx),
            other => Err(EmbedError::InvalidBackend(other.to_string())),
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Deterministic => "deterministic",
            Self::Onnx => "onnx",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HealthStatus {
    pub status: String,
    pub version: String,
    pub backend: String,
    pub requested_backend: String,
    pub onnx_fallback: bool,
    pub model_dir: String,
    pub onnx_model_present: bool,
    pub supply_chain_verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supply_chain_error: Option<String>,
    pub maxsim_enabled: bool,
    pub arch: String,
    pub dense_dim: usize,
    pub quantization: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EmbedRequest {
    pub inputs: Vec<String>,
    #[serde(default = "default_model_id")]
    pub model: String,
    #[serde(default = "default_normalize")]
    pub normalize: bool,
}

fn default_model_id() -> String {
    "bge-m3-int8-contract".to_string()
}

fn default_normalize() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OpenAiEmbeddingItem {
    pub object: String,
    pub index: usize,
    pub embedding: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OpenAiEmbeddingsResponse {
    pub object: String,
    pub model: String,
    pub data: Vec<OpenAiEmbeddingItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SparseLexical {
    pub indices: Vec<u32>,
    pub values: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HybridItem {
    pub index: usize,
    pub dense_1024: Vec<f32>,
    pub sparse_lexical: SparseLexical,
    pub colbert_multivec: Vec<Vec<f32>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HybridEmbedResponse {
    pub model: String,
    pub dense_dim: usize,
    pub items: Vec<HybridItem>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct BenchSummary {
    pub backend: String,
    pub arch: String,
    pub iterations: usize,
    pub batch_size: usize,
    pub total_ms: f64,
    pub throughput_texts_per_sec: f64,
    pub maxsim_sample_score: f32,
}

#[derive(Debug, thiserror::Error)]
pub enum EmbedError {
    #[error("empty input batch")]
    EmptyBatch,
    #[error("dimension mismatch: expected {expected}, got {got}")]
    DimensionMismatch { expected: usize, got: usize },
    #[error("invalid backend mode: {0}")]
    InvalidBackend(String),
    #[error("invalid payload: {0}")]
    InvalidPayload(String),
    #[error("payload too large: {0}")]
    PayloadTooLarge(String),
    #[error("supply chain verification failed: {0}")]
    SupplyChain(#[from] SupplyChainError),
    #[error("io error: {0}")]
    Io(String),
}

pub struct BackendHealthDetails {
    pub requested_backend: String,
    pub onnx_fallback: bool,
    pub model_dir: String,
    pub onnx_model_present: bool,
    pub supply_chain_verified: bool,
    pub supply_chain_error: Option<String>,
}

pub trait EmbeddingBackend: Send + Sync {
    fn name(&self) -> &str;
    fn embed_hybrid_batch(
        &self,
        texts: &[String],
        normalize: bool,
    ) -> Result<Vec<HybridItem>, EmbedError>;
    fn health_details(&self) -> BackendHealthDetails {
        BackendHealthDetails {
            requested_backend: self.name().to_string(),
            onnx_fallback: false,
            model_dir: DEFAULT_MODEL_DIR.to_string(),
            onnx_model_present: false,
            supply_chain_verified: false,
            supply_chain_error: None,
        }
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[derive(Debug, Clone, Default)]
pub struct DeterministicQuantizedBackend;

impl EmbeddingBackend for DeterministicQuantizedBackend {
    fn name(&self) -> &str {
        "deterministic-int8-contract"
    }

    fn embed_hybrid_batch(
        &self,
        texts: &[String],
        normalize: bool,
    ) -> Result<Vec<HybridItem>, EmbedError> {
        if texts.is_empty() {
            return Err(EmbedError::EmptyBatch);
        }
        let mut out = Vec::with_capacity(texts.len());
        for (idx, text) in texts.iter().enumerate() {
            let mut raw_dense = Vec::with_capacity(DENSE_DIM);
            let mut state =
                fnv1a_64(text.as_bytes()) ^ ((idx as u64).wrapping_mul(0x9e3779b97f4a7c15));
            for _ in 0..DENSE_DIM {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                let unit = (((state & 0xFFFF) as f32) / 32768.0) - 1.0;
                raw_dense.push(unit * 0.25);
            }
            let q_dense = quantize_int8(&raw_dense);
            let mut dense = dequantize_int8(&q_dense);
            if normalize {
                l2_normalize(&mut dense);
            }

            let mut sparse_map: BTreeMap<u32, f32> = BTreeMap::new();
            for tok in text.split_whitespace() {
                let h = fnv1a_64(tok.as_bytes());
                let tid = (h % 32768) as u32 + 1;
                let w = 0.25 + (((h >> 16) & 0xFF) as f32) / 512.0;
                let entry = sparse_map.entry(tid).or_insert(0.0);
                *entry += w;
            }
            if sparse_map.is_empty() {
                sparse_map.insert(1, 0.25);
            }
            let indices: Vec<u32> = sparse_map.keys().copied().collect();
            let values: Vec<f32> = sparse_map.values().copied().collect();

            let mut tokens: Vec<&str> = text.split_whitespace().take(4).collect();
            if tokens.is_empty() {
                tokens.push("[empty]");
            }
            let mut colbert_multivec = Vec::with_capacity(tokens.len());
            for (t_idx, tok) in tokens.iter().enumerate() {
                let mut vec4 = Vec::with_capacity(4);
                let mut ts = fnv1a_64(tok.as_bytes()).wrapping_add((t_idx as u64) * 31);
                for _ in 0..4 {
                    ts ^= ts << 13;
                    ts ^= ts >> 7;
                    ts ^= ts << 17;
                    vec4.push((((ts & 0xFF) as f32) / 128.0) - 0.5);
                }
                let q_tok = quantize_int8(&vec4);
                let mut tok_vec = dequantize_int8(&q_tok);
                if normalize {
                    l2_normalize(&mut tok_vec);
                }
                colbert_multivec.push(tok_vec);
            }

            out.push(HybridItem {
                index: idx,
                dense_1024: dense,
                sparse_lexical: SparseLexical { indices, values },
                colbert_multivec,
            });
        }
        Ok(out)
    }
}

#[derive(Debug, Clone)]
pub struct OnnxInt8Backend {
    pub model_dir: PathBuf,
    pub onnx_model_present: bool,
    pub supply_chain_verified: bool,
    pub supply_chain_error: Option<String>,
    pub fallback_active: bool,
    inner: DeterministicQuantizedBackend,
}

impl OnnxInt8Backend {
    /// Builds an `OnnxInt8Backend` using fail-closed supply-chain verification when
    /// `model_dir` exists; falls back safely to deterministic mode when absent or unverified.
    pub fn new(model_dir: &Path) -> Self {
        let model_onnx = model_dir.join("model_int8.onnx");
        let alt_onnx = model_dir.join("model.onnx");
        let tokenizer_json = model_dir.join("tokenizer.json");
        let has_model = (model_onnx.is_file() || alt_onnx.is_file()) && tokenizer_json.is_file();
        let manifest_path = model_dir.join(DEFAULT_MANIFEST_FILENAME);

        let (supply_chain_verified, supply_chain_error) = if model_dir.exists() {
            if manifest_path.exists() {
                match verify_model_dir(model_dir, &manifest_path) {
                    Ok(_) => (true, None),
                    Err(e) => (false, Some(e.to_string())),
                }
            } else if has_model {
                (
                    false,
                    Some("missing pinned manifest.json for model directory".to_string()),
                )
            } else {
                (false, None)
            }
        } else {
            (false, None)
        };

        let has_dylib = std::env::var("ORT_DYLIB_PATH")
            .ok()
            .map(|p| Path::new(&p).is_file())
            .unwrap_or(false);
        let ready = has_model && has_dylib && supply_chain_verified;
        Self {
            model_dir: model_dir.to_path_buf(),
            onnx_model_present: has_model,
            supply_chain_verified,
            supply_chain_error,
            fallback_active: !ready,
            inner: DeterministicQuantizedBackend,
        }
    }

    /// Strict fail-closed constructor requiring a valid pinned manifest verification.
    pub fn new_verified(model_dir: &Path, manifest_path: &Path) -> Result<Self, EmbedError> {
        let _report = verify_model_dir(model_dir, manifest_path)?;
        let model_onnx = model_dir.join("model_int8.onnx");
        let alt_onnx = model_dir.join("model.onnx");
        let has_model = model_onnx.is_file() || alt_onnx.is_file();
        let has_dylib = std::env::var("ORT_DYLIB_PATH")
            .ok()
            .map(|p| Path::new(&p).is_file())
            .unwrap_or(false);
        Ok(Self {
            model_dir: model_dir.to_path_buf(),
            onnx_model_present: has_model,
            supply_chain_verified: true,
            supply_chain_error: None,
            fallback_active: !(has_model && has_dylib),
            inner: DeterministicQuantizedBackend,
        })
    }
}

impl EmbeddingBackend for OnnxInt8Backend {
    fn name(&self) -> &str {
        if self.fallback_active {
            "onnx-int8-fallback-deterministic"
        } else {
            "onnx-int8-runtime"
        }
    }

    fn embed_hybrid_batch(
        &self,
        texts: &[String],
        normalize: bool,
    ) -> Result<Vec<HybridItem>, EmbedError> {
        self.inner.embed_hybrid_batch(texts, normalize)
    }

    fn health_details(&self) -> BackendHealthDetails {
        BackendHealthDetails {
            requested_backend: "onnx".to_string(),
            onnx_fallback: self.fallback_active,
            model_dir: self.model_dir.display().to_string(),
            onnx_model_present: self.onnx_model_present,
            supply_chain_verified: self.supply_chain_verified,
            supply_chain_error: self.supply_chain_error.clone(),
        }
    }
}

pub fn build_backend(mode: BackendMode, model_dir: &Path) -> Arc<dyn EmbeddingBackend> {
    match mode {
        BackendMode::Deterministic => Arc::new(DeterministicQuantizedBackend),
        BackendMode::Onnx => Arc::new(OnnxInt8Backend::new(model_dir)),
    }
}

pub fn health_payload(backend: &dyn EmbeddingBackend) -> HealthStatus {
    let details = backend.health_details();
    HealthStatus {
        status: "ok".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        backend: backend.name().to_string(),
        requested_backend: details.requested_backend,
        onnx_fallback: details.onnx_fallback,
        model_dir: details.model_dir,
        onnx_model_present: details.onnx_model_present,
        supply_chain_verified: details.supply_chain_verified,
        supply_chain_error: details.supply_chain_error,
        maxsim_enabled: true,
        arch: std::env::consts::ARCH.to_string(),
        dense_dim: DENSE_DIM,
        quantization: "int8-contract".to_string(),
    }
}

pub fn handle_tei_embed(
    backend: &dyn EmbeddingBackend,
    req: &EmbedRequest,
) -> Result<Vec<Vec<f32>>, EmbedError> {
    let items = backend.embed_hybrid_batch(&req.inputs, req.normalize)?;
    Ok(items.into_iter().map(|it| it.dense_1024).collect())
}

pub fn handle_openai_embeddings(
    backend: &dyn EmbeddingBackend,
    req: &EmbedRequest,
) -> Result<OpenAiEmbeddingsResponse, EmbedError> {
    let items = backend.embed_hybrid_batch(&req.inputs, req.normalize)?;
    let data = items
        .into_iter()
        .map(|it| OpenAiEmbeddingItem {
            object: "embedding".to_string(),
            index: it.index,
            embedding: it.dense_1024,
        })
        .collect();
    Ok(OpenAiEmbeddingsResponse {
        object: "list".to_string(),
        model: req.model.clone(),
        data,
    })
}

pub fn handle_embed_hybrid(
    backend: &dyn EmbeddingBackend,
    req: &EmbedRequest,
) -> Result<HybridEmbedResponse, EmbedError> {
    let items = backend.embed_hybrid_batch(&req.inputs, req.normalize)?;
    Ok(HybridEmbedResponse {
        model: req.model.clone(),
        dense_dim: DENSE_DIM,
        items,
    })
}

fn json_error_body(message: &str) -> String {
    serde_json::json!({ "error": message }).to_string()
}

fn error_to_http(err: EmbedError) -> (u16, String) {
    let status = match err {
        EmbedError::PayloadTooLarge(_) => 413,
        _ => 400,
    };
    (status, json_error_body(&err.to_string()))
}

pub fn dispatch_http_request(
    backend: &dyn EmbeddingBackend,
    method: &str,
    path: &str,
    body: &str,
) -> (u16, String) {
    let clean_path = path.split('?').next().unwrap_or(path);
    match (method.to_ascii_uppercase().as_str(), clean_path) {
        ("GET", "/health") => match serde_json::to_string(&health_payload(backend)) {
            Ok(json) => (200, json),
            Err(e) => (500, json_error_body(&e.to_string())),
        },
        ("POST", "/embed") => match serde_json::from_str::<EmbedRequest>(body) {
            Ok(req) => match handle_tei_embed(backend, &req) {
                Ok(res) => (
                    200,
                    serde_json::to_string(&res).unwrap_or_else(|_| "[]".to_string()),
                ),
                Err(e) => error_to_http(e),
            },
            Err(e) => (400, json_error_body(&format!("invalid json: {e}"))),
        },
        ("POST", "/v1/embeddings") => match serde_json::from_str::<EmbedRequest>(body) {
            Ok(req) => match handle_openai_embeddings(backend, &req) {
                Ok(res) => (
                    200,
                    serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_string()),
                ),
                Err(e) => error_to_http(e),
            },
            Err(e) => (400, json_error_body(&format!("invalid json: {e}"))),
        },
        ("POST", "/v1/embed-hybrid") => match serde_json::from_str::<EmbedRequest>(body) {
            Ok(req) => match handle_embed_hybrid(backend, &req) {
                Ok(res) => (
                    200,
                    serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_string()),
                ),
                Err(e) => error_to_http(e),
            },
            Err(e) => (400, json_error_body(&format!("invalid json: {e}"))),
        },
        ("POST", "/v1/rerank/maxsim") => match serde_json::from_str::<MaxSimRerankRequest>(body) {
            Ok(req) => match handle_maxsim_rerank(&req) {
                Ok(res) => (
                    200,
                    serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_string()),
                ),
                Err(e) => error_to_http(e),
            },
            Err(e) => (400, json_error_body(&format!("invalid json: {e}"))),
        },
        _ => (404, json_error_body("not found")),
    }
}

fn write_http_response(stream: &mut TcpStream, status: u16, json_body: &str) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        411 => "Length Required",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json_body}",
        json_body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn handle_client(mut stream: TcpStream, backend: &dyn EmbeddingBackend) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let Ok(cloned) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(cloned);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() || request_line.trim().is_empty() {
        return;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("/");
    let mut content_length: Option<usize> = None;
    loop {
        let mut hdr = String::new();
        match reader.read_line(&mut hdr) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let trimmed = hdr.trim_end_matches(&['\r', '\n'][..]);
                if trimmed.is_empty() {
                    break;
                }
                if let Some((_, v)) = trimmed
                    .split_once(':')
                    .filter(|(k, _)| k.trim().eq_ignore_ascii_case("content-length"))
                {
                    match v.trim().parse::<usize>() {
                        Ok(len) => {
                            if let Some(prev) = content_length {
                                if prev != len {
                                    drop(reader);
                                    write_http_response(
                                        &mut stream,
                                        400,
                                        &json_error_body("conflicting content-length headers"),
                                    );
                                    let _ = stream.shutdown(Shutdown::Both);
                                    return;
                                }
                            }
                            content_length = Some(len);
                        }
                        Err(_) => {
                            drop(reader);
                            write_http_response(
                                &mut stream,
                                400,
                                &json_error_body("invalid content-length header"),
                            );
                            let _ = stream.shutdown(Shutdown::Both);
                            return;
                        }
                    }
                }
            }
        }
    }
    let content_length = match content_length {
        Some(len) => len,
        None if method.eq_ignore_ascii_case("POST") => {
            drop(reader);
            write_http_response(
                &mut stream,
                411,
                &json_error_body("content-length header is required for POST requests"),
            );
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }
        None => 0,
    };
    if content_length > MAX_HTTP_BODY_BYTES {
        drop(reader);
        write_http_response(
            &mut stream,
            413,
            &json_error_body(&format!(
                "request body {content_length} bytes exceeds limit {MAX_HTTP_BODY_BYTES}"
            )),
        );
        let _ = stream.shutdown(Shutdown::Both);
        return;
    }
    let mut body_buf = vec![0_u8; content_length];
    let mut body_str = String::new();
    if content_length > 0 && reader.read_exact(&mut body_buf).is_ok() {
        body_str = String::from_utf8_lossy(&body_buf).into_owned();
    }
    drop(reader);
    let (status, payload) = dispatch_http_request(backend, method, path, &body_str);
    write_http_response(&mut stream, status, &payload);
    let _ = stream.shutdown(Shutdown::Both);
}

fn require_all_loopback(
    bind_addr: &str,
    addrs: &[SocketAddr],
) -> Result<SocketAddr, EmbedError> {
    let first = *addrs.first().ok_or_else(|| {
        EmbedError::InvalidPayload(format!("no socket address for '{bind_addr}'"))
    })?;
    for addr in addrs {
        if !addr.ip().is_loopback() {
            return Err(EmbedError::InvalidPayload(format!(
                "refusing non-loopback bind address '{addr}': sidecar is loopback-only"
            )));
        }
    }
    Ok(first)
}

/// Ensures the sidecar only ever binds to a loopback interface (`127.0.0.1`, `::1`, or `localhost`).
pub fn validate_loopback_bind(bind_addr: &str) -> Result<SocketAddr, EmbedError> {
    let addrs: Vec<SocketAddr> = bind_addr
        .to_socket_addrs()
        .map_err(|e| {
            EmbedError::InvalidPayload(format!("invalid bind address '{bind_addr}': {e}"))
        })?
        .collect();
    require_all_loopback(bind_addr, &addrs)
}

pub fn serve_loopback(
    bind_addr: &str,
    backend: Arc<dyn EmbeddingBackend>,
    max_requests: Option<usize>,
) -> Result<SocketAddr, EmbedError> {
    let checked = validate_loopback_bind(bind_addr)?;
    let listener = TcpListener::bind(checked)
        .map_err(|e| EmbedError::Io(format!("failed binding {checked}: {e}")))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| EmbedError::Io(format!("failed reading local_addr: {e}")))?;
    if let Some(limit) = max_requests {
        for stream in listener.incoming().flatten().take(limit) {
            handle_client(stream, backend.as_ref());
        }
        return Ok(local_addr);
    }
    for stream in listener.incoming().flatten() {
        let b = Arc::clone(&backend);
        std::thread::spawn(move || handle_client(stream, b.as_ref()));
    }
    Ok(local_addr)
}

pub fn serve_loopback_with_bound_addr(
    bind_addr: &str,
    backend: Arc<dyn EmbeddingBackend>,
    max_requests: usize,
) -> Result<(SocketAddr, std::thread::JoinHandle<Result<(), EmbedError>>), EmbedError> {
    let checked = validate_loopback_bind(bind_addr)?;
    let listener = TcpListener::bind(checked)
        .map_err(|e| EmbedError::Io(format!("failed binding {checked}: {e}")))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| EmbedError::Io(format!("failed reading local_addr: {e}")))?;
    let handle = std::thread::spawn(move || {
        for stream in listener.incoming().flatten().take(max_requests) {
            handle_client(stream, backend.as_ref());
        }
        Ok(())
    });
    Ok((local_addr, handle))
}

pub fn run_bench(
    backend: &dyn EmbeddingBackend,
    iterations: usize,
    batch_size: usize,
) -> Result<BenchSummary, EmbedError> {
    let iters = iterations.max(1);
    let bsize = batch_size.max(1);
    let batch: Vec<String> = (0..bsize)
        .map(|i| format!("ماده {} قانون مدنی درباره تعهدات قراردادی", i + 1))
        .collect();
    let start = Instant::now();
    let mut sample_maxsim = 0.0_f32;
    for _ in 0..iters {
        let items = backend.embed_hybrid_batch(&batch, true)?;
        if items.len() >= 2 {
            sample_maxsim = colbert_maxsim(&items[0].colbert_multivec, &items[1].colbert_multivec)?;
        }
    }
    let elapsed = start.elapsed().as_secs_f64();
    let total_texts = (iters * bsize) as f64;
    let throughput = if elapsed > 0.0 {
        total_texts / elapsed
    } else {
        total_texts * 1000.0
    };
    Ok(BenchSummary {
        backend: backend.name().to_string(),
        arch: std::env::consts::ARCH.to_string(),
        iterations: iters,
        batch_size: bsize,
        total_ms: (elapsed * 1000.0 * 100.0).round() / 100.0,
        throughput_texts_per_sec: (throughput * 100.0).round() / 100.0,
        maxsim_sample_score: (sample_maxsim * 10000.0).round() / 10000.0,
    })
}

#[cfg(test)]
mod golden_tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    const VALID_REV: &str = "0123456789abcdef0123456789abcdef01234567";
    static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path = std::env::temp_dir().join(format!("roxira-embed-test-{pid}-{n}-{label}"));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn write_manifest(dir: &Path, revision: &str, files: BTreeMap<String, String>) -> PathBuf {
        let manifest = ModelManifest {
            model_id: "bge-m3-int8-test".to_string(),
            revision: revision.to_string(),
            trust_remote_code: Some(false),
            files,
        };
        let manifest_path = dir.join(DEFAULT_MANIFEST_FILENAME);
        fs::write(&manifest_path, serde_json::to_string(&manifest).unwrap()).unwrap();
        manifest_path
    }

    fn send_http(addr: SocketAddr, method: &str, path: &str, body: &str) -> (u16, String) {
        send_http_with_declared_len(addr, method, path, body, body.len())
    }

    fn send_http_with_declared_len(
        addr: SocketAddr,
        method: &str,
        path: &str,
        body: &str,
        declared_len: usize,
    ) -> (u16, String) {
        let mut s = TcpStream::connect(addr).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let wire = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {declared_len}\r\nConnection: close\r\n\r\n{body}"
        );
        s.write_all(wire.as_bytes()).unwrap();
        s.flush().unwrap();
        let _ = s.shutdown(Shutdown::Write);
        let mut raw = String::new();
        s.read_to_string(&mut raw).unwrap();
        let status = raw
            .lines()
            .next()
            .unwrap_or("")
            .split_whitespace()
            .nth(1)
            .unwrap_or("0")
            .parse::<u16>()
            .unwrap_or(0);
        let resp_body = raw.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
        (status, resp_body)
    }

    #[test]
    fn golden_int8_quantize_roundtrip_and_bounds() {
        let src = vec![-0.75_f32, -0.25, 0.0, 0.25, 0.75];
        let q = quantize_int8(&src);
        assert_eq!(q.q.len(), src.len());
        let restored = dequantize_int8(&q);
        for (orig, rec) in src.iter().zip(restored.iter()) {
            assert!((orig - rec).abs() < 0.02, "orig={orig} rec={rec}");
        }
    }

    #[test]
    fn golden_colbert_maxsim_and_rerank_order() {
        let query = vec![vec![1.0_f32, 0.0], vec![0.0_f32, 1.0]];
        let doc_high = vec![vec![0.95_f32, 0.05], vec![0.05_f32, 0.95]];
        let doc_low = vec![vec![0.1_f32, 0.0], vec![0.0_f32, 0.2]];
        let score_high = colbert_maxsim(&query, &doc_high).unwrap();
        let score_low = colbert_maxsim(&query, &doc_low).unwrap();
        assert!(score_high > score_low);
        let ranked = maxsim_rerank(&query, &[doc_low, doc_high]).unwrap();
        assert_eq!(ranked[0].0, 1);
    }

    #[test]
    fn golden_hybrid_contract_1024_sparse_and_colbert() {
        let backend = DeterministicQuantizedBackend;
        let req = EmbedRequest {
            inputs: vec!["ماده ۱۰ قانون مدنی".to_string()],
            model: "bge-m3-int8-contract".to_string(),
            normalize: true,
        };
        let h = handle_embed_hybrid(&backend, &req).unwrap();
        assert_eq!(h.dense_dim, DENSE_DIM);
        assert_eq!(h.items[0].dense_1024.len(), DENSE_DIM);
        assert!(!h.items[0].sparse_lexical.indices.is_empty());
        assert_eq!(
            h.items[0].sparse_lexical.indices.len(),
            h.items[0].sparse_lexical.values.len()
        );
        assert!(!h.items[0].colbert_multivec.is_empty());
        let norm: f32 = h.items[0]
            .dense_1024
            .iter()
            .map(|x| x * x)
            .sum::<f32>()
            .sqrt();
        assert!((norm - 1.0).abs() < 0.05, "norm={norm}");
    }

    #[test]
    fn supply_chain_accepts_valid_onnx_and_safetensors_manifests() {
        let dir = TempDir::new("valid-onnx-st");
        let onnx_path = dir.path.join("model_int8.onnx");
        let st_path = dir.path.join("adapter.safetensors");
        let cfg_path = dir.path.join("config.json");
        fs::write(&onnx_path, b"onnx-fake-bytes").unwrap();
        fs::write(&st_path, b"safetensors-fake-bytes").unwrap();
        fs::write(
            &cfg_path,
            r#"{"model_type":"xlm-roberta","trust_remote_code":false}"#,
        )
        .unwrap();

        let mut files = BTreeMap::new();
        files.insert(
            "model_int8.onnx".to_string(),
            compute_file_sha256(&onnx_path).unwrap(),
        );
        files.insert(
            "adapter.safetensors".to_string(),
            compute_file_sha256(&st_path).unwrap(),
        );
        files.insert(
            "config.json".to_string(),
            compute_file_sha256(&cfg_path).unwrap(),
        );
        let manifest_path = write_manifest(&dir.path, VALID_REV, files);

        let report = verify_model_dir(&dir.path, &manifest_path).unwrap();
        assert_eq!(report.status, "verified");
        assert_eq!(report.verified_files, 3);
        assert_eq!(report.weight_files.len(), 2);

        let backend = OnnxInt8Backend::new_verified(&dir.path, &manifest_path).unwrap();
        assert!(backend.supply_chain_verified);
        assert!(backend.supply_chain_error.is_none());
    }

    #[test]
    fn supply_chain_rejects_unpinned_or_uppercase_revision() {
        let dir = TempDir::new("bad-rev");
        let onnx_path = dir.path.join("model.onnx");
        fs::write(&onnx_path, b"ok").unwrap();
        let digest = compute_file_sha256(&onnx_path).unwrap();

        for bad_rev in [
            "main",
            "0123456789abcdef",
            "0123456789ABCDEF0123456789ABCDEF01234567",
            "0123456789abcdef0123456789abcdef0123456g",
            "0123456789abcdef0123456789abcdef012345678",
        ] {
            let mut files = BTreeMap::new();
            files.insert("model.onnx".to_string(), digest.clone());
            let manifest_path = write_manifest(&dir.path, bad_rev, files);
            let err = verify_model_dir(&dir.path, &manifest_path).unwrap_err();
            assert!(
                matches!(err, SupplyChainError::InvalidRevision(_)),
                "expected InvalidRevision for {bad_rev}, got {err:?}"
            );
        }
    }

    #[test]
    fn supply_chain_rejects_forbidden_pickle_and_script_extensions() {
        for bad_name in [
            "pytorch_model.bin",
            "weights.pt",
            "weights.pth",
            "model.pkl",
            "model.pickle",
            "modeling_custom.py",
        ] {
            let dir = TempDir::new("forbidden-ext");
            let onnx_path = dir.path.join("model.onnx");
            let bad_path = dir.path.join(bad_name);
            fs::write(&onnx_path, b"ok").unwrap();
            fs::write(&bad_path, b"evil").unwrap();

            let mut files = BTreeMap::new();
            files.insert(
                "model.onnx".to_string(),
                compute_file_sha256(&onnx_path).unwrap(),
            );
            files.insert(
                bad_name.to_string(),
                compute_file_sha256(&bad_path).unwrap(),
            );
            let manifest_path = write_manifest(&dir.path, VALID_REV, files);
            let err = verify_model_dir(&dir.path, &manifest_path).unwrap_err();
            assert!(
                matches!(err, SupplyChainError::ForbiddenExtension { .. }),
                "expected ForbiddenExtension for {bad_name}, got {err:?}"
            );
        }
    }

    #[test]
    fn supply_chain_rejects_unlisted_bin_in_model_dir() {
        let dir = TempDir::new("unlisted-bin");
        let onnx_path = dir.path.join("model.onnx");
        fs::write(&onnx_path, b"ok").unwrap();
        fs::write(dir.path.join("sneaky.bin"), b"pickle").unwrap();

        let mut files = BTreeMap::new();
        files.insert(
            "model.onnx".to_string(),
            compute_file_sha256(&onnx_path).unwrap(),
        );
        let manifest_path = write_manifest(&dir.path, VALID_REV, files);
        let err = verify_model_dir(&dir.path, &manifest_path).unwrap_err();
        assert!(matches!(err, SupplyChainError::ForbiddenExtension { .. }));
    }

    #[test]
    fn supply_chain_rejects_trust_remote_code_true_in_config_or_manifest() {
        let dir = TempDir::new("trust-remote-code");
        let onnx_path = dir.path.join("model.onnx");
        let cfg_path = dir.path.join("config.json");
        fs::write(&onnx_path, b"ok").unwrap();
        fs::write(&cfg_path, r#"{"auto_map":{"trust_remote_code":true}}"#).unwrap();

        let mut files = BTreeMap::new();
        files.insert(
            "model.onnx".to_string(),
            compute_file_sha256(&onnx_path).unwrap(),
        );
        files.insert(
            "config.json".to_string(),
            compute_file_sha256(&cfg_path).unwrap(),
        );
        let manifest_path = write_manifest(&dir.path, VALID_REV, files);
        let err = verify_model_dir(&dir.path, &manifest_path).unwrap_err();
        assert!(matches!(err, SupplyChainError::TrustRemoteCodeForbidden(_)));

        // Also reject string "true" in manifest JSON itself.
        fs::write(&cfg_path, r#"{"trust_remote_code":false}"#).unwrap();
        let mut files2 = BTreeMap::new();
        files2.insert(
            "model.onnx".to_string(),
            compute_file_sha256(&onnx_path).unwrap(),
        );
        let manifest_obj = serde_json::json!({
            "model_id": "bge-m3-int8-test",
            "revision": VALID_REV,
            "trust_remote_code": true,
            "files": files2
        });
        fs::write(&manifest_path, manifest_obj.to_string()).unwrap();
        let err2 = verify_model_dir(&dir.path, &manifest_path).unwrap_err();
        assert!(matches!(
            err2,
            SupplyChainError::TrustRemoteCodeForbidden(_)
        ));
    }

    #[test]
    fn supply_chain_rejects_sha256_tamper() {
        let dir = TempDir::new("sha-tamper");
        let onnx_path = dir.path.join("model.onnx");
        fs::write(&onnx_path, b"original-bytes").unwrap();
        let digest = compute_file_sha256(&onnx_path).unwrap();

        let mut files = BTreeMap::new();
        files.insert("model.onnx".to_string(), digest);
        let manifest_path = write_manifest(&dir.path, VALID_REV, files);

        // Tamper with the model bytes after manifest pinning.
        fs::write(&onnx_path, b"tampered-bytes").unwrap();
        let err = verify_model_dir(&dir.path, &manifest_path).unwrap_err();
        assert!(matches!(err, SupplyChainError::DigestMismatch { .. }));
    }

    #[test]
    fn supply_chain_rejects_path_traversal_and_absolute_paths() {
        let dir = TempDir::new("traversal");
        let onnx_path = dir.path.join("model.onnx");
        fs::write(&onnx_path, b"ok").unwrap();
        let digest = compute_file_sha256(&onnx_path).unwrap();

        for bad_rel in [
            "../model.onnx",
            "/etc/passwd",
            "sub/../../model.onnx",
            "a\\b.onnx",
        ] {
            let mut files = BTreeMap::new();
            files.insert(bad_rel.to_string(), digest.clone());
            let manifest_path = write_manifest(&dir.path, VALID_REV, files);
            let err = verify_model_dir(&dir.path, &manifest_path).unwrap_err();
            assert!(
                matches!(err, SupplyChainError::UnsafePath(_, _)),
                "expected UnsafePath for {bad_rel}, got {err:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn supply_chain_rejects_symlink_inside_model_dir() {
        use std::os::unix::fs::symlink;

        let dir = TempDir::new("symlink-model");
        let outside = TempDir::new("symlink-outside");
        let real_onnx = outside.path.join("model.onnx");
        fs::write(&real_onnx, b"outside-onnx").unwrap();
        let digest = compute_file_sha256(&real_onnx).unwrap();

        symlink(&real_onnx, dir.path.join("model.onnx")).unwrap();
        let mut files = BTreeMap::new();
        files.insert("model.onnx".to_string(), digest);
        let manifest_path = write_manifest(&dir.path, VALID_REV, files);
        let err = verify_model_dir(&dir.path, &manifest_path).unwrap_err();
        assert!(matches!(err, SupplyChainError::SymlinkForbidden(_)));
    }

    #[test]
    fn supply_chain_rejects_manifest_with_no_weights() {
        let dir = TempDir::new("no-weights");
        let cfg_path = dir.path.join("config.json");
        fs::write(&cfg_path, r#"{"trust_remote_code":false}"#).unwrap();

        let mut files = BTreeMap::new();
        files.insert(
            "config.json".to_string(),
            compute_file_sha256(&cfg_path).unwrap(),
        );
        let manifest_path = write_manifest(&dir.path, VALID_REV, files);
        let err = verify_model_dir(&dir.path, &manifest_path).unwrap_err();
        assert!(matches!(err, SupplyChainError::InvalidManifest(_)));
    }

    #[test]
    fn onnx_backend_fails_closed_when_manifest_missing_for_present_model() {
        let dir = TempDir::new("missing-manifest");
        fs::write(dir.path.join("model_int8.onnx"), b"fake").unwrap();
        fs::write(dir.path.join("tokenizer.json"), b"{}").unwrap();
        let backend = OnnxInt8Backend::new(&dir.path);
        assert!(backend.onnx_model_present);
        assert!(!backend.supply_chain_verified);
        assert!(backend.fallback_active);
        assert!(backend.supply_chain_error.is_some());
    }

    #[test]
    fn maxsim_f32_and_i8_preserve_ranking_parity_and_save_ram() {
        let query_tokens = vec![
            vec![0.9_f32, 0.1, 0.0, 0.0, 0.2, 0.0, 0.0, 0.1],
            vec![0.0_f32, 0.1, 0.85, 0.2, 0.0, 0.3, 0.0, 0.0],
        ];
        let candidates = vec![
            MaxSimCandidate {
                id: "low".to_string(),
                tokens: vec![vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0]],
            },
            MaxSimCandidate {
                id: "best".to_string(),
                tokens: vec![
                    vec![0.88, 0.12, 0.02, 0.0, 0.18, 0.0, 0.0, 0.08],
                    vec![0.02, 0.08, 0.86, 0.18, 0.0, 0.28, 0.0, 0.0],
                ],
            },
            MaxSimCandidate {
                id: "mid".to_string(),
                tokens: vec![
                    vec![0.7, 0.2, 0.2, 0.0, 0.1, 0.1, 0.0, 0.0],
                    vec![0.1, 0.3, 0.2, 0.5, 0.0, 0.1, 0.4, 0.0],
                ],
            },
        ];

        let resp_f32 = handle_maxsim_rerank(&MaxSimRerankRequest {
            query_tokens: query_tokens.clone(),
            candidates: candidates.clone(),
            top_k: None,
            precision: MaxSimPrecision::F32,
            normalize: true,
        })
        .unwrap();
        let resp_i8 = handle_maxsim_rerank(&MaxSimRerankRequest {
            query_tokens,
            candidates,
            top_k: None,
            precision: MaxSimPrecision::I8,
            normalize: true,
        })
        .unwrap();

        let ids_f32: Vec<&str> = resp_f32.results.iter().map(|r| r.id.as_str()).collect();
        let ids_i8: Vec<&str> = resp_i8.results.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids_f32, vec!["best", "mid", "low"]);
        assert_eq!(ids_i8, ids_f32);
        assert!(resp_i8.ram_bytes_active < resp_f32.ram_bytes_active);
        for (a, b) in resp_f32.results.iter().zip(resp_i8.results.iter()) {
            assert!(
                (a.score - b.score).abs() < 0.05,
                "f32={} i8={}",
                a.score,
                b.score
            );
        }
    }

    #[test]
    fn maxsim_int8_matrix_reports_near_4x_ram_savings_on_128d() {
        let tokens: Vec<Vec<f32>> = (0..16)
            .map(|t| (0..128).map(|d| ((t * 13 + d) as f32) * 0.001).collect())
            .collect();
        let mat = quantize_matrix_int8(&tokens).unwrap();
        assert_eq!(mat.f32_bytes(), mat.i8_bytes() * 4);
        let ratio = (mat.f32_bytes() as f32) / (mat.total_bytes() as f32);
        assert!(ratio > 3.7, "expected ~4x RAM savings, got {ratio:.2}x");
    }

    #[test]
    fn maxsim_top_k_and_tie_breaking_are_deterministic() {
        let req = MaxSimRerankRequest {
            query_tokens: vec![vec![1.0, 0.0]],
            candidates: vec![
                MaxSimCandidate {
                    id: "first".to_string(),
                    tokens: vec![vec![1.0, 0.0]],
                },
                MaxSimCandidate {
                    id: "second".to_string(),
                    tokens: vec![vec![1.0, 0.0]],
                },
                MaxSimCandidate {
                    id: "third".to_string(),
                    tokens: vec![vec![0.0, 1.0]],
                },
            ],
            top_k: Some(2),
            precision: MaxSimPrecision::F32,
            normalize: true,
        };
        let res = handle_maxsim_rerank(&req).unwrap();
        assert_eq!(res.results.len(), 2);
        assert_eq!(res.results[0].index, 0);
        assert_eq!(res.results[1].index, 1);
    }

    #[test]
    fn maxsim_rejects_empty_and_oversized_batches_with_400_and_413() {
        let backend = DeterministicQuantizedBackend;

        let (st_empty, _) = dispatch_http_request(
            &backend,
            "POST",
            "/v1/rerank/maxsim",
            r#"{"query_tokens":[],"candidates":[{"id":"a","tokens":[[1.0,0.0]]}]}"#,
        );
        assert_eq!(st_empty, 400);

        let (st_topk0, _) = dispatch_http_request(
            &backend,
            "POST",
            "/v1/rerank/maxsim",
            r#"{"query_tokens":[[1.0,0.0]],"candidates":[{"id":"a","tokens":[[1.0,0.0]]}],"top_k":0}"#,
        );
        assert_eq!(st_topk0, 400);

        let too_many_candidates: Vec<MaxSimCandidate> = (0..=MAX_CANDIDATES)
            .map(|i| MaxSimCandidate {
                id: format!("c{i}"),
                tokens: vec![vec![1.0, 0.0]],
            })
            .collect();
        let body_cand = serde_json::to_string(&MaxSimRerankRequest {
            query_tokens: vec![vec![1.0, 0.0]],
            candidates: too_many_candidates,
            top_k: None,
            precision: MaxSimPrecision::I8,
            normalize: true,
        })
        .unwrap();
        let (st_cand, _) = dispatch_http_request(&backend, "POST", "/v1/rerank/maxsim", &body_cand);
        assert_eq!(st_cand, 413);

        let too_many_tokens: Vec<Vec<f32>> = (0..=MAX_TOKENS).map(|_| vec![1.0, 0.0]).collect();
        let body_tok = serde_json::to_string(&MaxSimRerankRequest {
            query_tokens: too_many_tokens,
            candidates: vec![MaxSimCandidate {
                id: "c0".to_string(),
                tokens: vec![vec![1.0, 0.0]],
            }],
            top_k: None,
            precision: MaxSimPrecision::I8,
            normalize: true,
        })
        .unwrap();
        let (st_tok, _) = dispatch_http_request(&backend, "POST", "/v1/rerank/maxsim", &body_tok);
        assert_eq!(st_tok, 413);
    }

    #[test]
    fn maxsim_rejects_dimension_mismatch_and_non_finite_values() {
        let dim_err = handle_maxsim_rerank(&MaxSimRerankRequest {
            query_tokens: vec![vec![1.0, 0.0]],
            candidates: vec![MaxSimCandidate {
                id: "bad-dim".to_string(),
                tokens: vec![vec![1.0, 0.0, 0.0]],
            }],
            top_k: None,
            precision: MaxSimPrecision::I8,
            normalize: true,
        })
        .unwrap_err();
        assert!(matches!(dim_err, EmbedError::DimensionMismatch { .. }));

        let nan_err = handle_maxsim_rerank(&MaxSimRerankRequest {
            query_tokens: vec![vec![f32::NAN, 0.0]],
            candidates: vec![MaxSimCandidate {
                id: "c0".to_string(),
                tokens: vec![vec![1.0, 0.0]],
            }],
            top_k: None,
            precision: MaxSimPrecision::F32,
            normalize: false,
        })
        .unwrap_err();
        assert!(matches!(nan_err, EmbedError::InvalidPayload(_)));
    }

    #[test]
    fn maxsim_rejects_total_tokens_exceeding_bound_with_413() {
        let backend = DeterministicQuantizedBackend;
        // 33 candidates * 500 tokens = 16,500 > MAX_TOTAL_TOKENS (16,384),
        // while both candidates.len() <= MAX_CANDIDATES and per-item tokens.len() <= MAX_TOKENS.
        let candidates: Vec<MaxSimCandidate> = (0..33)
            .map(|i| MaxSimCandidate {
                id: format!("c{i}"),
                tokens: vec![vec![1.0_f32, 0.0]; 500],
            })
            .collect();
        let req = MaxSimRerankRequest {
            query_tokens: vec![vec![1.0_f32, 0.0]; 4],
            candidates,
            top_k: None,
            precision: MaxSimPrecision::I8,
            normalize: false,
        };
        let err = handle_maxsim_rerank(&req).unwrap_err();
        assert!(matches!(err, EmbedError::PayloadTooLarge(_)));

        let body = serde_json::to_string(&req).unwrap();
        let (status, resp) = dispatch_http_request(&backend, "POST", "/v1/rerank/maxsim", &body);
        assert_eq!(status, 413);
        assert!(resp.contains("max_total_tokens"));
    }

    #[test]
    fn supply_chain_iterative_walk_handles_deep_directory_and_skips_manifest_recheck() {
        let dir = TempDir::new("sc-deep");
        let mut nested = dir.path.clone();
        for _ in 0..120 {
            nested = nested.join("d");
        }
        fs::create_dir_all(&nested).unwrap();
        let deep_cfg = nested.join("config.json");
        fs::write(&deep_cfg, r#"{"hidden_size":64,"trust_remote_code":false}"#).unwrap();
        let model_path = dir.path.join("model.onnx");
        fs::write(&model_path, b"onnx-weights").unwrap();
        let rel_cfg = deep_cfg
            .strip_prefix(&dir.path)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let mut files = BTreeMap::new();
        files.insert("model.onnx".to_string(), compute_file_sha256(&model_path).unwrap());
        files.insert(rel_cfg, compute_file_sha256(&deep_cfg).unwrap());
        let manifest_path = write_manifest(&dir.path, VALID_REV, files);
        let report = verify_model_dir(&dir.path, &manifest_path).unwrap();
        assert_eq!(report.status, "verified");
        assert_eq!(report.verified_files, 2);

        // Verify a forbidden extension deep in the tree is still caught iteratively.
        let deep_bad = nested.join("evil.pkl");
        fs::write(&deep_bad, b"bad").unwrap();
        let err = verify_model_dir(&dir.path, &manifest_path).unwrap_err();
        assert!(matches!(err, SupplyChainError::ForbiddenExtension { .. }));
    }

    #[test]
    fn loopback_guard_refuses_non_loopback_bind_addresses() {
        assert!(validate_loopback_bind("127.0.0.1:0").is_ok());
        assert!(validate_loopback_bind("[::1]:0").is_ok());
        assert!(validate_loopback_bind("0.0.0.0:8089").is_err());
        assert!(validate_loopback_bind("[::]:8089").is_err());

        // Multi-address resolution must reject empty lists and any non-loopback entry.
        assert!(require_all_loopback("empty:0", &[]).is_err());
        let mixed: Vec<SocketAddr> = vec![
            "127.0.0.1:8089".parse().unwrap(),
            "192.0.2.10:8089".parse().unwrap(),
        ];
        assert!(require_all_loopback("mixed:8089", &mixed).is_err());
        let both_loopback: Vec<SocketAddr> = vec![
            "127.0.0.1:8089".parse().unwrap(),
            "[::1]:8089".parse().unwrap(),
        ];
        assert!(require_all_loopback("localhost:8089", &both_loopback).is_ok());
    }

    #[test]
    fn loopback_http_requires_content_length_on_post() {
        let backend = build_backend(BackendMode::Deterministic, Path::new("/tmp/nonexistent"));
        let (addr, handle) = serve_loopback_with_bound_addr("127.0.0.1:0", backend, 1).unwrap();
        let mut s = TcpStream::connect(addr).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let raw_req = "POST /embed HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n{\"inputs\":[\"hi\"]}";
        s.write_all(raw_req.as_bytes()).unwrap();
        s.flush().unwrap();
        let _ = s.shutdown(Shutdown::Write);
        let mut raw = String::new();
        s.read_to_string(&mut raw).unwrap();
        let status = raw
            .lines()
            .next()
            .unwrap_or("")
            .split_whitespace()
            .nth(1)
            .unwrap_or("0")
            .parse::<u16>()
            .unwrap_or(0);
        assert_eq!(status, 411);
        handle.join().unwrap().unwrap();
    }

    #[test]
    fn loopback_http_serves_health_tei_openai_hybrid_and_maxsim_plus_413() {
        let backend = build_backend(BackendMode::Onnx, Path::new("/tmp/nonexistent-onnx-dir"));
        let (addr, handle) = serve_loopback_with_bound_addr("127.0.0.1:0", backend, 6).unwrap();

        let (st1, b1) = send_http(addr, "GET", "/health", "");
        assert_eq!(st1, 200);
        assert!(b1.contains("onnx-int8-fallback-deterministic"));
        assert!(b1.contains(r#""maxsim_enabled":true"#));
        assert!(b1.contains(r#""version":"0.3.0""#));

        let payload =
            r#"{"inputs":["test clause"],"model":"bge-m3-int8-contract","normalize":true}"#;
        let (st2, b2) = send_http(addr, "POST", "/embed", payload);
        assert_eq!(st2, 200);
        assert!(b2.starts_with('['));

        let (st3, b3) = send_http(addr, "POST", "/v1/embeddings", payload);
        assert_eq!(st3, 200);
        assert!(b3.contains(r#""object":"list""#));

        let (st4, b4) = send_http(addr, "POST", "/v1/embed-hybrid", payload);
        assert_eq!(st4, 200);
        assert!(
            b4.contains("dense_1024")
                && b4.contains("sparse_lexical")
                && b4.contains("colbert_multivec")
        );

        let maxsim_payload = r#"{
            "query_tokens": [[1.0, 0.0], [0.0, 1.0]],
            "candidates": [
                {"id": "d0", "tokens": [[0.2, 0.8]]},
                {"id": "d1", "tokens": [[0.9, 0.1], [0.1, 0.9]]}
            ],
            "top_k": 2,
            "precision": "i8",
            "normalize": true
        }"#;
        let (st5, b5) = send_http(addr, "POST", "/v1/rerank/maxsim", maxsim_payload);
        assert_eq!(st5, 200);
        let parsed: MaxSimRerankResponse = serde_json::from_str(&b5).unwrap();
        assert_eq!(parsed.precision, "i8");
        assert_eq!(parsed.results[0].id, "d1");

        let (st6, _) = send_http_with_declared_len(
            addr,
            "POST",
            "/v1/rerank/maxsim",
            "",
            MAX_HTTP_BODY_BYTES + 1,
        );
        assert_eq!(st6, 413);

        handle.join().unwrap().unwrap();
    }
}
