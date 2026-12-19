#![forbid(unsafe_code)]

use crate::audit::extract_article_number;
use crate::chunker::{chunk_document, ChunkConfig, InputDocument, LegalChunk, LegalMetadata};
use crate::hash::sha256_bytes;
use crate::normalize::normalize_persian;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QdrantPayload {
    pub law_id: String,
    pub title: String,
    pub breadcrumb: String,
    pub article_number: Option<u32>,
    pub article_label: Option<String>,
    pub clause_ref: Option<String>,
    pub chunk_index: usize,
    pub normalized_text: String,
    pub content_sha256: String,
    pub char_count: usize,
    pub approx_tokens: usize,
    #[serde(flatten, default)]
    pub metadata: LegalMetadata,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QdrantPoint {
    pub id: String,
    pub payload: QdrantPayload,
}

/// Generates a deterministic RFC 4122 UUIDv5 (version=5, variant=10xx) from SHA-256.
pub fn deterministic_point_uuid(
    law_id: &str,
    article_no: Option<u32>,
    chunk_idx: usize,
    text_sha256: &str,
) -> String {
    let art_str = article_no.map_or_else(|| "none".to_string(), |n| n.to_string());
    let key = format!("roxira-qdrant-v1\0{law_id}\0{art_str}\0{chunk_idx}\0{text_sha256}");
    let digest = sha256_bytes(key.as_bytes());
    let mut b = [0u8; 16];
    b.copy_from_slice(&digest[..16]);
    b[6] = (b[6] & 0x0f) | 0x50;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

pub fn chunk_to_qdrant_point(
    title: &str,
    chunk: LegalChunk,
    metadata: LegalMetadata,
) -> QdrantPoint {
    let article_number = chunk
        .article_ref
        .as_deref()
        .and_then(extract_article_number);
    let point_id = deterministic_point_uuid(
        &chunk.doc_id,
        article_number,
        chunk.chunk_index,
        &chunk.sha256,
    );
    QdrantPoint {
        id: point_id,
        payload: QdrantPayload {
            law_id: chunk.doc_id,
            title: title.to_string(),
            breadcrumb: chunk.breadcrumb,
            article_number,
            article_label: chunk.article_ref,
            clause_ref: chunk.clause_ref,
            chunk_index: chunk.chunk_index,
            normalized_text: chunk.text,
            content_sha256: chunk.sha256,
            char_count: chunk.char_count,
            approx_tokens: chunk.approx_tokens,
            metadata,
        },
    }
}

pub fn document_to_qdrant_points(doc: &InputDocument, cfg: &ChunkConfig) -> Vec<QdrantPoint> {
    let norm_title = normalize_persian(&doc.title, cfg.digit_mode);
    chunk_document(doc, cfg)
        .into_iter()
        .map(|chunk| chunk_to_qdrant_point(&norm_title, chunk, doc.metadata.clone()))
        .collect()
}
