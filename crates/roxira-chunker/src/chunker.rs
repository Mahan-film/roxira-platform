#![forbid(unsafe_code)]

use crate::hash::sha256_hex;
use crate::normalize::{normalize_persian, DigitMode};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct LegalMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issuer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amendment_status: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct InputDocument {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    pub text: String,
    #[serde(flatten, default)]
    pub metadata: LegalMetadata,
}

impl InputDocument {
    pub fn effective_id(&self) -> &str {
        if !self.id.trim().is_empty() {
            self.id.as_str()
        } else if let Some(ref did) = self.metadata.doc_id {
            if !did.trim().is_empty() {
                return did.as_str();
            }
            "unknown"
        } else {
            "unknown"
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LegalChunk {
    pub doc_id: String,
    pub chunk_index: usize,
    pub text: String,
    pub sha256: String,
    pub char_count: usize,
    pub approx_tokens: usize,
    pub breadcrumb: String,
    pub article_ref: Option<String>,
    pub clause_ref: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ChunkConfig {
    pub max_chars: usize,
    pub overlap_chars: usize,
    pub atomicity_multiplier: f64,
    pub digit_mode: DigitMode,
    pub prepend_breadcrumb: bool,
}

impl Default for ChunkConfig {
    fn default() -> Self {
        Self {
            max_chars: 900,
            overlap_chars: 135,
            atomicity_multiplier: 1.5,
            digit_mode: DigitMode::Ascii,
            prepend_breadcrumb: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LineRole {
    Hierarchy(usize),
    Article,
    Clause,
    Body,
}

fn classify_line(line: &str) -> LineRole {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return LineRole::Body;
    }
    const HIERARCHY: &[(&str, usize)] = &[
        ("کتاب ", 0),
        ("باب ", 1),
        ("فصل ", 2),
        ("بخش ", 3),
        ("مبحث ", 3),
        ("# ", 0),
        ("## ", 1),
        ("### ", 2),
    ];
    for (prefix, level) in HIERARCHY {
        if trimmed.starts_with(prefix) {
            return LineRole::Hierarchy(*level);
        }
    }
    if trimmed.starts_with("ماده ")
        || trimmed.starts_with("ماده:")
        || trimmed.starts_with("ماده\u{200C}")
        || trimmed.starts_with("Article ")
    {
        return LineRole::Article;
    }
    if trimmed.starts_with("تبصره ")
        || trimmed.starts_with("تبصره:")
        || trimmed == "تبصره"
        || trimmed.starts_with("بند ")
    {
        return LineRole::Clause;
    }
    LineRole::Body
}

fn extract_ref_label(line: &str) -> String {
    let trimmed = line.trim();
    for sep in [" - ", ":", "-"] {
        if let Some((head, _)) = trimmed.split_once(sep) {
            if head.chars().count() <= 40 {
                return head.trim().to_string();
            }
        }
    }
    trimmed
        .split_whitespace()
        .take(3)
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_sentence_boundary(ch: char) -> bool {
    matches!(ch, '.' | '؟' | '?' | '!' | '؛' | ';' | '\n')
}

fn split_with_overlap(text: &str, max_chars: usize, overlap_chars: usize) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars || max_chars == 0 {
        return vec![text.trim().to_string()];
    }
    let safe_overlap = overlap_chars.min(max_chars / 2);
    let mut parts = Vec::new();
    let mut start = 0usize;

    while start < chars.len() {
        let mut end = (start + max_chars).min(chars.len());
        if end < chars.len() {
            let min_cut = start + (max_chars * 65) / 100;
            let chosen = (min_cut..end)
                .rev()
                .find(|&i| is_sentence_boundary(chars[i]))
                .map(|i| i + 1)
                .or_else(|| (min_cut..end).rev().find(|&i| chars[i].is_whitespace()));
            if let Some(c) = chosen.filter(|&c| c > start) {
                end = c;
            }
        }
        let trimmed: String = chars[start..end]
            .iter()
            .collect::<String>()
            .trim()
            .to_string();
        if !trimmed.is_empty() {
            parts.push(trimmed);
        }
        if end >= chars.len() {
            break;
        }
        let next_start = end.saturating_sub(safe_overlap);
        start = if next_start <= start { end } else { next_start };
    }
    parts
}

struct RawUnit {
    breadcrumb: String,
    article_ref: Option<String>,
    clause_ref: Option<String>,
    text: String,
}

fn build_breadcrumb(
    title: &str,
    levels: &[Option<String>; 4],
    article: &Option<String>,
    clause: &Option<String>,
) -> String {
    let mut parts = Vec::new();
    if !title.is_empty() {
        parts.push(title.to_string());
    }
    parts.extend(levels.iter().flatten().cloned());
    if let Some(a) = article {
        parts.push(a.clone());
    }
    if let Some(c) = clause {
        parts.push(c.clone());
    }
    parts.join(" > ")
}

pub fn chunk_document(doc: &InputDocument, cfg: &ChunkConfig) -> Vec<LegalChunk> {
    let norm_title = normalize_persian(&doc.title, cfg.digit_mode);
    let norm_text = normalize_persian(&doc.text, cfg.digit_mode);
    if norm_text.is_empty() {
        return Vec::new();
    }

    let mut levels: [Option<String>; 4] = [None, None, None, None];
    let mut current_article: Option<String> = None;
    let mut current_clause: Option<String> = None;
    let mut current_lines: Vec<String> = Vec::new();
    let mut units: Vec<RawUnit> = Vec::new();

    let flush = |lines: &mut Vec<String>,
                 units: &mut Vec<RawUnit>,
                 levels: &[Option<String>; 4],
                 art: &Option<String>,
                 cls: &Option<String>| {
        let joined = lines.join("\n").trim().to_string();
        lines.clear();
        if !joined.is_empty() {
            units.push(RawUnit {
                breadcrumb: build_breadcrumb(&norm_title, levels, art, cls),
                article_ref: art.clone(),
                clause_ref: cls.clone(),
                text: joined,
            });
        }
    };

    let atomic_limit =
        ((cfg.max_chars as f64) * cfg.atomicity_multiplier).max(cfg.max_chars as f64) as usize;

    for line in norm_text.lines() {
        match classify_line(line) {
            LineRole::Hierarchy(lvl) => {
                flush(
                    &mut current_lines,
                    &mut units,
                    &levels,
                    &current_article,
                    &current_clause,
                );
                levels[lvl] = Some(line.trim().trim_start_matches('#').trim().to_string());
                for slot in levels.iter_mut().skip(lvl + 1) {
                    *slot = None;
                }
                current_article = None;
                current_clause = None;
            }
            LineRole::Article => {
                flush(
                    &mut current_lines,
                    &mut units,
                    &levels,
                    &current_article,
                    &current_clause,
                );
                current_article = Some(extract_ref_label(line));
                current_clause = None;
                current_lines.push(line.to_string());
            }
            LineRole::Clause => {
                let projected: usize = current_lines
                    .iter()
                    .map(|l| l.chars().count() + 1)
                    .sum::<usize>()
                    + line.chars().count();
                if !current_lines.is_empty() && projected > atomic_limit {
                    flush(
                        &mut current_lines,
                        &mut units,
                        &levels,
                        &current_article,
                        &current_clause,
                    );
                    current_clause = Some(extract_ref_label(line));
                } else if current_clause.is_none() && current_lines.is_empty() {
                    current_clause = Some(extract_ref_label(line));
                }
                current_lines.push(line.to_string());
            }
            LineRole::Body => current_lines.push(line.to_string()),
        }
    }
    flush(
        &mut current_lines,
        &mut units,
        &levels,
        &current_article,
        &current_clause,
    );

    let mut chunks = Vec::new();
    let mut idx = 0usize;
    for unit in units {
        let pieces = if unit.text.chars().count() <= atomic_limit {
            vec![unit.text]
        } else {
            split_with_overlap(&unit.text, cfg.max_chars, cfg.overlap_chars)
        };
        for piece in pieces {
            let final_text = if cfg.prepend_breadcrumb && !unit.breadcrumb.is_empty() {
                format!("[{}]\n{}", unit.breadcrumb, piece)
            } else {
                piece
            };
            let char_count = final_text.chars().count();
            chunks.push(LegalChunk {
                doc_id: doc.effective_id().to_string(),
                chunk_index: idx,
                sha256: sha256_hex(final_text.as_bytes()),
                text: final_text,
                char_count,
                approx_tokens: char_count.div_ceil(4),
                breadcrumb: unit.breadcrumb.clone(),
                article_ref: unit.article_ref.clone(),
                clause_ref: unit.clause_ref.clone(),
            });
            idx += 1;
        }
    }
    chunks
}
