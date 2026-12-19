#![forbid(unsafe_code)]

use crate::EmbedError;
use serde::{Deserialize, Serialize};

/// Strict maximum number of candidate documents accepted by `POST /v1/rerank/maxsim`.
pub const MAX_CANDIDATES: usize = 128;

/// Strict maximum number of token vectors per query or candidate document.
pub const MAX_TOKENS: usize = 512;

/// Strict maximum total token vectors across `query_tokens` and all `candidates`.
pub const MAX_TOTAL_TOKENS: usize = 16_384;

/// Strict maximum HTTP request body size (4 MiB) for loopback sidecar endpoints.
pub const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Int8QuantizedVector {
    pub scale: f32,
    pub q: Vec<i8>,
}

/// Contiguous per-token symmetric INT8 quantized matrix (`4x` payload RAM savings vs `f32`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Int8TokenMatrix {
    pub num_tokens: usize,
    pub dim: usize,
    pub scales: Vec<f32>,
    pub q: Vec<i8>,
}

impl Int8TokenMatrix {
    /// Raw element storage size of the equivalent `f32` token matrix in bytes.
    pub fn f32_bytes(&self) -> usize {
        self.num_tokens * self.dim * std::mem::size_of::<f32>()
    }

    /// Raw element storage size of the quantized `i8` payload (excluding per-token `f32` scales).
    pub fn i8_bytes(&self) -> usize {
        self.q.len() * std::mem::size_of::<i8>()
    }

    /// Total storage size including per-token `f32` scale factors.
    pub fn total_bytes(&self) -> usize {
        self.i8_bytes() + self.scales.len() * std::mem::size_of::<f32>()
    }

    pub fn token_slice(&self, idx: usize) -> &[i8] {
        let start = idx * self.dim;
        &self.q[start..start + self.dim]
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MaxSimPrecision {
    #[default]
    F32,
    I8,
}

impl MaxSimPrecision {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::F32 => "f32",
            Self::I8 => "i8",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MaxSimCandidate {
    #[serde(default)]
    pub id: String,
    pub tokens: Vec<Vec<f32>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MaxSimRerankRequest {
    pub query_tokens: Vec<Vec<f32>>,
    pub candidates: Vec<MaxSimCandidate>,
    #[serde(default)]
    pub top_k: Option<usize>,
    #[serde(default)]
    pub precision: MaxSimPrecision,
    #[serde(default = "default_normalize")]
    pub normalize: bool,
}

fn default_normalize() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MaxSimRankedItem {
    pub index: usize,
    pub id: String,
    pub score: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MaxSimRerankResponse {
    pub precision: String,
    pub query_token_count: usize,
    pub candidate_count: usize,
    pub ram_bytes_f32: usize,
    pub ram_bytes_active: usize,
    pub results: Vec<MaxSimRankedItem>,
}

pub fn l2_normalize(vec: &mut [f32]) {
    let norm_sq: f32 = vec.iter().map(|x| x * x).sum();
    if norm_sq > 0.0 && norm_sq.is_finite() {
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

fn validate_token_matrix(
    tokens: &[Vec<f32>],
    expected_dim: Option<usize>,
    label: &str,
) -> Result<usize, EmbedError> {
    if tokens.is_empty() {
        return Ok(expected_dim.unwrap_or(0));
    }
    let dim = expected_dim.unwrap_or_else(|| tokens[0].len());
    if dim == 0 {
        return Err(EmbedError::InvalidPayload(format!(
            "{label} token dimension must be > 0"
        )));
    }
    for (i, tok) in tokens.iter().enumerate() {
        if tok.len() != dim {
            return Err(EmbedError::DimensionMismatch {
                expected: dim,
                got: tok.len(),
            });
        }
        if !tok.iter().all(|v| v.is_finite()) {
            return Err(EmbedError::InvalidPayload(format!(
                "{label} token {i} contains non-finite float value"
            )));
        }
    }
    Ok(dim)
}

pub fn l2_normalize_matrix(tokens: &[Vec<f32>]) -> Result<Vec<Vec<f32>>, EmbedError> {
    let _ = validate_token_matrix(tokens, None, "matrix")?;
    let mut out = Vec::with_capacity(tokens.len());
    for tok in tokens {
        let mut copy = tok.clone();
        l2_normalize(&mut copy);
        out.push(copy);
    }
    Ok(out)
}

/// Quantizes a validated `f32` token matrix into contiguous per-token symmetric `i8` storage.
pub fn quantize_matrix_int8(tokens: &[Vec<f32>]) -> Result<Int8TokenMatrix, EmbedError> {
    let dim = validate_token_matrix(tokens, None, "matrix")?;
    if tokens.is_empty() {
        return Ok(Int8TokenMatrix {
            num_tokens: 0,
            dim: 0,
            scales: Vec::new(),
            q: Vec::new(),
        });
    }
    let mut scales = Vec::with_capacity(tokens.len());
    let mut q = Vec::with_capacity(tokens.len() * dim);
    for tok in tokens {
        let qv = quantize_int8(tok);
        scales.push(qv.scale);
        q.extend_from_slice(&qv.q);
    }
    Ok(Int8TokenMatrix {
        num_tokens: tokens.len(),
        dim,
        scales,
        q,
    })
}

pub fn dequantize_matrix(matrix: &Int8TokenMatrix) -> Vec<Vec<f32>> {
    let mut out = Vec::with_capacity(matrix.num_tokens);
    for i in 0..matrix.num_tokens {
        let scale = matrix.scales[i];
        let row = matrix
            .token_slice(i)
            .iter()
            .map(|&qi| (qi as f32) * scale)
            .collect();
        out.push(row);
    }
    out
}

/// Deterministic ColBERT late-interaction score over `f32` token matrices:
/// `MaxSim(Q, D) = sum_{i in Q} max_{j in D} dot(q_i, d_j)`.
pub fn colbert_maxsim(query_vecs: &[Vec<f32>], doc_vecs: &[Vec<f32>]) -> Result<f32, EmbedError> {
    if query_vecs.is_empty() || doc_vecs.is_empty() {
        return Ok(0.0);
    }
    let dim = validate_token_matrix(query_vecs, None, "query")?;
    let _ = validate_token_matrix(doc_vecs, Some(dim), "document")?;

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

/// Deterministic ColBERT late-interaction score over per-token symmetric `i8` matrices.
/// Uses exact `i32` inner-product accumulation scaled by `q_scale * d_scale`.
pub fn colbert_maxsim_int8(
    query: &Int8TokenMatrix,
    doc: &Int8TokenMatrix,
) -> Result<f32, EmbedError> {
    if query.num_tokens == 0 || doc.num_tokens == 0 {
        return Ok(0.0);
    }
    if query.dim != doc.dim {
        return Err(EmbedError::DimensionMismatch {
            expected: query.dim,
            got: doc.dim,
        });
    }
    let mut total = 0.0_f32;
    for i in 0..query.num_tokens {
        let q_row = query.token_slice(i);
        let q_scale = query.scales[i];
        let mut best = f32::NEG_INFINITY;
        for j in 0..doc.num_tokens {
            let d_row = doc.token_slice(j);
            let mut acc: i32 = 0;
            for (&a, &b) in q_row.iter().zip(d_row.iter()) {
                acc += i32::from(a) * i32::from(b);
            }
            let dot = (acc as f32) * (q_scale * doc.scales[j]);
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

/// Validates and executes `POST /v1/rerank/maxsim` with strict payload bounds and `f32`/`i8` support.
pub fn handle_maxsim_rerank(req: &MaxSimRerankRequest) -> Result<MaxSimRerankResponse, EmbedError> {
    if req.query_tokens.is_empty() || req.candidates.is_empty() {
        return Err(EmbedError::EmptyBatch);
    }
    if req.top_k == Some(0) {
        return Err(EmbedError::InvalidPayload(
            "top_k must be >= 1 when provided".to_string(),
        ));
    }
    if req.query_tokens.len() > MAX_TOKENS {
        return Err(EmbedError::PayloadTooLarge(format!(
            "query_tokens length {} exceeds max_tokens {MAX_TOKENS}",
            req.query_tokens.len()
        )));
    }
    if req.candidates.len() > MAX_CANDIDATES {
        return Err(EmbedError::PayloadTooLarge(format!(
            "candidates length {} exceeds max_candidates {MAX_CANDIDATES}",
            req.candidates.len()
        )));
    }

    let dim = validate_token_matrix(&req.query_tokens, None, "query")?;
    let mut total_tokens = req.query_tokens.len();
    for (idx, cand) in req.candidates.iter().enumerate() {
        if cand.tokens.len() > MAX_TOKENS {
            return Err(EmbedError::PayloadTooLarge(format!(
                "candidate {idx} tokens length {} exceeds max_tokens {MAX_TOKENS}",
                cand.tokens.len()
            )));
        }
        total_tokens = total_tokens.checked_add(cand.tokens.len()).ok_or_else(|| {
            EmbedError::PayloadTooLarge(format!(
                "total tokens overflow exceeds max_total_tokens {MAX_TOTAL_TOKENS}"
            ))
        })?;
        if total_tokens > MAX_TOTAL_TOKENS {
            return Err(EmbedError::PayloadTooLarge(format!(
                "total tokens {total_tokens} exceeds max_total_tokens {MAX_TOTAL_TOKENS}"
            )));
        }
        let _ = validate_token_matrix(&cand.tokens, Some(dim), &format!("candidate[{idx}]"))?;
    }

    let norm_query = if req.normalize {
        l2_normalize_matrix(&req.query_tokens)?
    } else {
        req.query_tokens.clone()
    };

    let mut ram_bytes_f32 = norm_query.len() * dim * std::mem::size_of::<f32>();
    let mut ram_bytes_active = 0_usize;
    let mut scored = Vec::with_capacity(req.candidates.len());

    match req.precision {
        MaxSimPrecision::F32 => {
            ram_bytes_active = ram_bytes_f32;
            for (idx, cand) in req.candidates.iter().enumerate() {
                let doc_tokens = if req.normalize {
                    l2_normalize_matrix(&cand.tokens)?
                } else {
                    cand.tokens.clone()
                };
                let doc_bytes = doc_tokens.len() * dim * std::mem::size_of::<f32>();
                ram_bytes_f32 += doc_bytes;
                ram_bytes_active += doc_bytes;
                let score = colbert_maxsim(&norm_query, &doc_tokens)?;
                let id = if cand.id.is_empty() {
                    idx.to_string()
                } else {
                    cand.id.clone()
                };
                scored.push(MaxSimRankedItem {
                    index: idx,
                    id,
                    score,
                });
            }
        }
        MaxSimPrecision::I8 => {
            let q_i8 = quantize_matrix_int8(&norm_query)?;
            ram_bytes_active += q_i8.total_bytes();
            for (idx, cand) in req.candidates.iter().enumerate() {
                let doc_tokens = if req.normalize {
                    l2_normalize_matrix(&cand.tokens)?
                } else {
                    cand.tokens.clone()
                };
                let d_i8 = quantize_matrix_int8(&doc_tokens)?;
                ram_bytes_f32 += d_i8.f32_bytes();
                ram_bytes_active += d_i8.total_bytes();
                let score = colbert_maxsim_int8(&q_i8, &d_i8)?;
                let id = if cand.id.is_empty() {
                    idx.to_string()
                } else {
                    cand.id.clone()
                };
                scored.push(MaxSimRankedItem {
                    index: idx,
                    id,
                    score,
                });
            }
        }
    }

    scored.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.index.cmp(&b.index))
    });
    if let Some(k) = req.top_k {
        scored.truncate(k);
    }

    Ok(MaxSimRerankResponse {
        precision: req.precision.as_str().to_string(),
        query_token_count: req.query_tokens.len(),
        candidate_count: req.candidates.len(),
        ram_bytes_f32,
        ram_bytes_active,
        results: scored,
    })
}
