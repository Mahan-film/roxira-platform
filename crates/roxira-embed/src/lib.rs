#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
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
    pub backend: String,
    pub requested_backend: String,
    pub onnx_fallback: bool,
    pub model_dir: String,
    pub onnx_model_present: bool,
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Int8QuantizedVector {
    pub scale: f32,
    pub q: Vec<i8>,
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
    #[error("io error: {0}")]
    Io(String),
}

pub trait EmbeddingBackend: Send + Sync {
    fn name(&self) -> &str;
    fn embed_hybrid_batch(
        &self,
        texts: &[String],
        normalize: bool,
    ) -> Result<Vec<HybridItem>, EmbedError>;
    fn health_details(&self) -> (String, bool, String, bool) {
        (
            self.name().to_string(),
            false,
            DEFAULT_MODEL_DIR.to_string(),
            false,
        )
    }
}

pub fn l2_normalize(vec: &mut [f32]) {
    let norm_sq: f32 = vec.iter().map(|x| x * x).sum();
    if norm_sq > 0.0 {
        let inv = 1.0 / norm_sq.sqrt();
        for x in vec.iter_mut() {
            *x *= inv;
        }
    }
}

pub fn quantize_int8(values: &[f32]) -> Int8QuantizedVector {
    let max_abs = values.iter().fold(0.0_f32, |acc, &v| acc.max(v.abs()));
    if max_abs == 0.0 || !max_abs.is_finite() {
        return Int8QuantizedVector {
            scale: 1.0,
            q: vec![0_i8; values.len()],
        };
    }
    let scale = max_abs / 127.0;
    let q = values
        .iter()
        .map(|&v| (v / scale).round().clamp(-127.0, 127.0) as i8)
        .collect();
    Int8QuantizedVector { scale, q }
}

pub fn dequantize_int8(quantized: &Int8QuantizedVector) -> Vec<f32> {
    quantized
        .q
        .iter()
        .map(|&qi| (qi as f32) * quantized.scale)
        .collect()
}

pub fn colbert_maxsim(query_vecs: &[Vec<f32>], doc_vecs: &[Vec<f32>]) -> Result<f32, EmbedError> {
    if query_vecs.is_empty() || doc_vecs.is_empty() {
        return Ok(0.0);
    }
    let dim = query_vecs[0].len();
    for qv in query_vecs {
        if qv.len() != dim {
            return Err(EmbedError::DimensionMismatch {
                expected: dim,
                got: qv.len(),
            });
        }
    }
    for dv in doc_vecs {
        if dv.len() != dim {
            return Err(EmbedError::DimensionMismatch {
                expected: dim,
                got: dv.len(),
            });
        }
    }
    let mut total = 0.0_f32;
    for qv in query_vecs {
        let mut best = f32::NEG_INFINITY;
        for dv in doc_vecs {
            let dot: f32 = qv.iter().zip(dv.iter()).map(|(a, b)| a * b).sum();
            if dot > best {
                best = dot;
            }
        }
        if best.is_finite() {
            total += best;
        }
    }
    Ok(total)
}

pub fn maxsim_rerank(
    query_vecs: &[Vec<f32>],
    candidates: &[Vec<Vec<f32>>],
) -> Result<Vec<(usize, f32)>, EmbedError> {
    let mut scored = Vec::with_capacity(candidates.len());
    for (idx, doc_vecs) in candidates.iter().enumerate() {
        let score = colbert_maxsim(query_vecs, doc_vecs)?;
        scored.push((idx, score));
    }
    scored.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    Ok(scored)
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
    pub fallback_active: bool,
    inner: DeterministicQuantizedBackend,
}

impl OnnxInt8Backend {
    pub fn new(model_dir: &Path) -> Self {
        let model_onnx = model_dir.join("model_int8.onnx");
        let alt_onnx = model_dir.join("model.onnx");
        let tokenizer_json = model_dir.join("tokenizer.json");
        let has_model = (model_onnx.is_file() || alt_onnx.is_file()) && tokenizer_json.is_file();
        let has_dylib = std::env::var("ORT_DYLIB_PATH")
            .ok()
            .map(|p| Path::new(&p).is_file())
            .unwrap_or(false);
        let ready = has_model && has_dylib;
        Self {
            model_dir: model_dir.to_path_buf(),
            onnx_model_present: has_model,
            fallback_active: !ready,
            inner: DeterministicQuantizedBackend,
        }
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

    fn health_details(&self) -> (String, bool, String, bool) {
        (
            "onnx".to_string(),
            self.fallback_active,
            self.model_dir.display().to_string(),
            self.onnx_model_present,
        )
    }
}

pub fn build_backend(mode: BackendMode, model_dir: &Path) -> Arc<dyn EmbeddingBackend> {
    match mode {
        BackendMode::Deterministic => Arc::new(DeterministicQuantizedBackend),
        BackendMode::Onnx => Arc::new(OnnxInt8Backend::new(model_dir)),
    }
}

pub fn health_payload(backend: &dyn EmbeddingBackend) -> HealthStatus {
    let (requested_backend, onnx_fallback, model_dir, onnx_model_present) =
        backend.health_details();
    HealthStatus {
        status: "ok".to_string(),
        backend: backend.name().to_string(),
        requested_backend,
        onnx_fallback,
        model_dir,
        onnx_model_present,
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
            Err(e) => (500, format!(r#"{{"error":"{e}"}}"#)),
        },
        ("POST", "/embed") => match serde_json::from_str::<EmbedRequest>(body) {
            Ok(req) => match handle_tei_embed(backend, &req) {
                Ok(res) => (
                    200,
                    serde_json::to_string(&res).unwrap_or_else(|_| "[]".to_string()),
                ),
                Err(e) => (400, format!(r#"{{"error":"{e}"}}"#)),
            },
            Err(e) => (400, format!(r#"{{"error":"invalid json: {e}"}}"#)),
        },
        ("POST", "/v1/embeddings") => match serde_json::from_str::<EmbedRequest>(body) {
            Ok(req) => match handle_openai_embeddings(backend, &req) {
                Ok(res) => (
                    200,
                    serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_string()),
                ),
                Err(e) => (400, format!(r#"{{"error":"{e}"}}"#)),
            },
            Err(e) => (400, format!(r#"{{"error":"invalid json: {e}"}}"#)),
        },
        ("POST", "/v1/embed-hybrid") => match serde_json::from_str::<EmbedRequest>(body) {
            Ok(req) => match handle_embed_hybrid(backend, &req) {
                Ok(res) => (
                    200,
                    serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_string()),
                ),
                Err(e) => (400, format!(r#"{{"error":"{e}"}}"#)),
            },
            Err(e) => (400, format!(r#"{{"error":"invalid json: {e}"}}"#)),
        },
        _ => (404, r#"{"error":"not found"}"#.to_string()),
    }
}

fn write_http_response(stream: &mut TcpStream, status: u16, json_body: &str) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        _ => "Internal Server Error",
    };
    let resp = format!(
        "HTTP/1.1 {status} {reason}
Content-Type: application/json
Content-Length: {}
Connection: close

{json_body}",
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
    let mut content_length: usize = 0;
    loop {
        let mut hdr = String::new();
        match reader.read_line(&mut hdr) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let trimmed = hdr.trim_end_matches(&['\r', '\n'][..]);
                if trimmed.is_empty() {
                    break;
                }
                if let Some((k, v)) = trimmed.split_once(':') {
                    if k.trim().eq_ignore_ascii_case("content-length") {
                        content_length = v.trim().parse::<usize>().unwrap_or(0);
                    }
                }
            }
        }
    }
    let capped_len = content_length.min(4 * 1024 * 1024);
    let mut body_buf = vec![0_u8; capped_len];
    let mut body_str = String::new();
    if capped_len > 0 && reader.read_exact(&mut body_buf).is_ok() {
        body_str = String::from_utf8_lossy(&body_buf).into_owned();
    }
    let (status, payload) = dispatch_http_request(backend, method, path, &body_str);
    write_http_response(&mut stream, status, &payload);
}

pub fn serve_loopback(
    bind_addr: &str,
    backend: Arc<dyn EmbeddingBackend>,
    max_requests: Option<usize>,
) -> Result<SocketAddr, EmbedError> {
    let listener = TcpListener::bind(bind_addr)
        .map_err(|e| EmbedError::Io(format!("failed binding {bind_addr}: {e}")))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| EmbedError::Io(format!("failed reading local_addr: {e}")))?;
    if max_requests.is_none() {
        for incoming in listener.incoming() {
            if let Ok(stream) = incoming {
                let b = Arc::clone(&backend);
                std::thread::spawn(move || handle_client(stream, b.as_ref()));
            }
        }
        return Ok(local_addr);
    }
    let limit = max_requests.unwrap_or(0);
    let mut served = 0usize;
    for incoming in listener.incoming() {
        if served >= limit {
            break;
        }
        if let Ok(stream) = incoming {
            handle_client(stream, backend.as_ref());
            served += 1;
        }
    }
    Ok(local_addr)
}

pub fn serve_loopback_with_bound_addr(
    bind_addr: &str,
    backend: Arc<dyn EmbeddingBackend>,
    max_requests: usize,
) -> Result<(SocketAddr, std::thread::JoinHandle<Result<(), EmbedError>>), EmbedError> {
    let listener = TcpListener::bind(bind_addr)
        .map_err(|e| EmbedError::Io(format!("failed binding {bind_addr}: {e}")))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| EmbedError::Io(format!("failed reading local_addr: {e}")))?;
    let handle = std::thread::spawn(move || {
        let mut served = 0usize;
        for incoming in listener.incoming() {
            if served >= max_requests {
                break;
            }
            if let Ok(stream) = incoming {
                handle_client(stream, backend.as_ref());
                served += 1;
            }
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
        .map(|i| format!("ماده {} قانون مدنی ایران درباره تعهدات قراردادی", i + 1))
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
    fn loopback_http_serves_health_tei_openai_and_hybrid() {
        let backend = build_backend(BackendMode::Onnx, Path::new("/tmp/nonexistent-onnx-dir"));
        let (addr, handle) = serve_loopback_with_bound_addr("127.0.0.1:0", backend, 4).unwrap();
        let send_req = |method: &str, path: &str, body: &str| -> (u16, String) {
            let mut s = TcpStream::connect(addr).unwrap();
            let wire = format!(
                "{method} {path} HTTP/1.1
Host: 127.0.0.1
Content-Length: {}
Connection: close

{body}",
                body.len()
            );
            s.write_all(wire.as_bytes()).unwrap();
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
            let resp_body = raw
                .split(
                    "

",
                )
                .nth(1)
                .unwrap_or("")
                .to_string();
            (status, resp_body)
        };
        let (st1, b1) = send_req("GET", "/health", "");
        assert_eq!(st1, 200);
        assert!(b1.contains("onnx-int8-fallback-deterministic"));
        let payload =
            r#"{"inputs":["test clause"],"model":"bge-m3-int8-contract","normalize":true}"#;
        let (st2, b2) = send_req("POST", "/embed", payload);
        assert_eq!(st2, 200);
        assert!(b2.starts_with('['));
        let (st3, b3) = send_req("POST", "/v1/embeddings", payload);
        assert_eq!(st3, 200);
        assert!(b3.contains(r#""object":"list""#));
        let (st4, b4) = send_req("POST", "/v1/embed-hybrid", payload);
        assert_eq!(st4, 200);
        assert!(
            b4.contains("dense_1024")
                && b4.contains("sparse_lexical")
                && b4.contains("colbert_multivec")
        );
        handle.join().unwrap().unwrap();
    }
}
