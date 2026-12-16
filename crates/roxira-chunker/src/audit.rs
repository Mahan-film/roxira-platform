#![forbid(unsafe_code)]

use crate::chunker::InputDocument;
use crate::hash::sha256_hex;
use crate::normalize::{normalize_persian, DigitMode, ZWNJ};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};

#[derive(Debug, Clone)]
pub struct AuditConfig {
    pub expected_max: Option<u32>,
    pub min_chars: usize,
}

impl Default for AuditConfig {
    fn default() -> Self {
        Self {
            expected_max: None,
            min_chars: 20,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedArticleHeader {
    pub base_number: Option<u32>,
    pub qualifier: Option<String>,
    pub label: String,
    pub body_remainder: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DuplicateArticle {
    pub doc_id: String,
    pub label: String,
    pub reason: String,
    pub first_seen_label: String,
    pub content_sha256: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TruncatedArticle {
    pub doc_id: String,
    pub label: String,
    pub body_chars: usize,
    pub min_chars: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct CorpusAuditReport {
    pub total_docs: usize,
    pub total_articles_found: usize,
    pub unique_base_articles: usize,
    pub expected_min: u32,
    pub expected_max: u32,
    pub coverage_pct: f64,
    pub missing_articles: Vec<u32>,
    pub duplicate_articles: Vec<DuplicateArticle>,
    pub truncated_articles: Vec<TruncatedArticle>,
    pub qualified_articles: Vec<String>,
    pub repealed_articles: Vec<String>,
    pub overall_ok: bool,
}

fn strip_leading_separators(s: &str) -> &str {
    s.trim_start_matches(|c: char| {
        c.is_whitespace() || matches!(c, '-' | '–' | '—' | ':' | '.' | ')' | '(' | ZWNJ)
    })
}

pub fn parse_article_header(norm_line: &str) -> Option<ParsedArticleHeader> {
    let trimmed = norm_line.trim();
    let rest = if let Some(r) = trimmed.strip_prefix("ماده") {
        let first = r.chars().next()?;
        if !first.is_whitespace() && first != ZWNJ && first != ':' && first != '-' {
            return None;
        }
        r
    } else {
        let r = trimmed.strip_prefix("Article")?;
        let first = r.chars().next()?;
        if !first.is_whitespace() && first != ':' && first != '-' {
            return None;
        }
        r
    };

    let after_kw = rest.trim_start_matches(|c: char| c.is_whitespace() || c == ZWNJ);
    if let Some(after_single) = after_kw.strip_prefix("واحده") {
        return Some(ParsedArticleHeader {
            base_number: None,
            qualifier: Some("واحده".to_string()),
            label: "ماده واحده".to_string(),
            body_remainder: strip_leading_separators(after_single).to_string(),
        });
    }

    let num_end = after_kw.bytes().take_while(u8::is_ascii_digit).count();
    if num_end == 0 {
        return None;
    }
    let base_number: u32 = after_kw[..num_end].parse().ok()?;
    let mut tail = after_kw[num_end..].trim_start();
    let mut qualifier_parts: Vec<String> = Vec::new();

    for kw in ["مکرر", "الحاقی", "اصلاحی"] {
        if let Some(after_q) = tail.strip_prefix(kw) {
            let boundary_ok = after_q.chars().next().is_none_or(|c| {
                c.is_whitespace() || matches!(c, '-' | '–' | ':' | '.' | '(' | ')')
            });
            if boundary_ok {
                qualifier_parts.push(kw.to_string());
                tail = after_q.trim_start();
                let sub_num_end = tail.bytes().take_while(u8::is_ascii_digit).count();
                if sub_num_end > 0 {
                    let after_sub = &tail[sub_num_end..];
                    let sub_ok = after_sub.chars().next().is_none_or(|c| {
                        c.is_whitespace() || matches!(c, '-' | '–' | ':' | '.' | ')')
                    });
                    if sub_ok {
                        qualifier_parts.push(tail[..sub_num_end].to_string());
                        tail = after_sub.trim_start();
                    }
                }
                break;
            }
        }
    }

    let qualifier = if qualifier_parts.is_empty() {
        None
    } else {
        Some(qualifier_parts.join(" "))
    };
    let label = match &qualifier {
        Some(q) => format!("ماده {base_number} {q}"),
        None => format!("ماده {base_number}"),
    };

    Some(ParsedArticleHeader {
        base_number: Some(base_number),
        qualifier,
        label,
        body_remainder: strip_leading_separators(tail).to_string(),
    })
}

pub fn extract_article_number(label: &str) -> Option<u32> {
    let norm = normalize_persian(label, DigitMode::Ascii);
    parse_article_header(&norm).and_then(|h| h.base_number)
}

struct ExtractedArticle {
    doc_id: String,
    header: ParsedArticleHeader,
    body_lines: Vec<String>,
}

fn is_repealed_body(body: &str) -> bool {
    let compact = body.replace(ZWNJ, " ");
    let trimmed = compact.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 160 {
        return false;
    }
    if ["منسوخ نیست", "نسخ نشده", "لغو نشده", "حذف نشده"]
        .iter()
        .any(|n| trimmed.contains(n))
    {
        return false;
    }
    [
        "حذف شده",
        "حذف شد",
        "حذف گردید",
        "حذف گردیده",
        "منسوخ",
        "ملغی",
        "نسخ شده",
        "نسخ گردید",
        "لغو شده",
        "لغو گردید",
        "ماده حذفی",
    ]
    .iter()
    .any(|kw| trimmed.contains(kw))
}

fn is_hierarchy_break(line: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "کتاب ",
        "باب ",
        "فصل ",
        "بخش ",
        "مبحث ",
        "# ",
        "## ",
        "### ",
    ];
    PREFIXES.iter().any(|p| line.starts_with(p))
}

pub fn audit_corpus(docs: &[InputDocument], cfg: &AuditConfig) -> CorpusAuditReport {
    let mut extracted: Vec<ExtractedArticle> = Vec::new();

    for doc in docs {
        let norm_text = normalize_persian(&doc.text, DigitMode::Ascii);
        let mut current: Option<ExtractedArticle> = None;

        for line in norm_text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if is_hierarchy_break(trimmed) {
                if let Some(art) = current.take() {
                    extracted.push(art);
                }
                continue;
            }
            if let Some(hdr) = parse_article_header(trimmed) {
                if let Some(art) = current.take() {
                    extracted.push(art);
                }
                let mut body_lines = Vec::new();
                if !hdr.body_remainder.is_empty() {
                    body_lines.push(hdr.body_remainder.clone());
                }
                current = Some(ExtractedArticle {
                    doc_id: doc.effective_id().to_string(),
                    header: hdr,
                    body_lines,
                });
            } else if let Some(ref mut art) = current {
                art.body_lines.push(trimmed.to_string());
            }
        }
        if let Some(art) = current.take() {
            extracted.push(art);
        }
    }

    let mut base_numbers: BTreeSet<u32> = BTreeSet::new();
    let mut seen_labels: BTreeMap<String, String> = BTreeMap::new();
    let mut seen_hashes: HashMap<String, String> = HashMap::new();
    let mut duplicate_articles: Vec<DuplicateArticle> = Vec::new();
    let mut truncated_articles: Vec<TruncatedArticle> = Vec::new();
    let mut qualified_articles: Vec<String> = Vec::new();
    let mut repealed_articles: Vec<String> = Vec::new();

    for art in &extracted {
        if art.header.qualifier.is_some() {
            qualified_articles.push(art.header.label.clone());
        } else if let Some(n) = art.header.base_number {
            base_numbers.insert(n);
        }

        let body_text = art.body_lines.join("\n").trim().to_string();
        let body_chars = body_text.chars().count();
        let content_sha256 = sha256_hex(body_text.as_bytes());
        let repealed = is_repealed_body(&body_text);
        if repealed {
            repealed_articles.push(art.header.label.clone());
        }

        if !repealed && body_chars < cfg.min_chars {
            truncated_articles.push(TruncatedArticle {
                doc_id: art.doc_id.clone(),
                label: art.header.label.clone(),
                body_chars,
                min_chars: cfg.min_chars,
            });
        }

        if let Some(first_label) = seen_labels.get(&art.header.label) {
            duplicate_articles.push(DuplicateArticle {
                doc_id: art.doc_id.clone(),
                label: art.header.label.clone(),
                reason: "duplicate_article_label".to_string(),
                first_seen_label: first_label.clone(),
                content_sha256: content_sha256.clone(),
            });
        } else {
            seen_labels.insert(art.header.label.clone(), art.header.label.clone());
            if !repealed && body_chars >= cfg.min_chars {
                if let Some(first_label) = seen_hashes.get(&content_sha256) {
                    duplicate_articles.push(DuplicateArticle {
                        doc_id: art.doc_id.clone(),
                        label: art.header.label.clone(),
                        reason: "duplicate_content_hash".to_string(),
                        first_seen_label: first_label.clone(),
                        content_sha256,
                    });
                } else {
                    seen_hashes.insert(content_sha256, art.header.label.clone());
                }
            }
        }
    }

    let expected_max = cfg
        .expected_max
        .unwrap_or_else(|| base_numbers.iter().next_back().copied().unwrap_or(0));
    let expected_min = if expected_max > 0 { 1 } else { 0 };
    let mut missing_articles = Vec::new();
    let mut covered = 0u32;
    if expected_max > 0 {
        for n in 1..=expected_max {
            if base_numbers.contains(&n) {
                covered += 1;
            } else {
                missing_articles.push(n);
            }
        }
    }
    let coverage_pct = if expected_max > 0 {
        ((f64::from(covered) / f64::from(expected_max)) * 100.0 * 100.0).round() / 100.0
    } else {
        0.0
    };

    let overall_ok = !extracted.is_empty()
        && missing_articles.is_empty()
        && duplicate_articles.is_empty()
        && truncated_articles.is_empty();

    CorpusAuditReport {
        total_docs: docs.len(),
        total_articles_found: extracted.len(),
        unique_base_articles: base_numbers.len(),
        expected_min,
        expected_max,
        coverage_pct,
        missing_articles,
        duplicate_articles,
        truncated_articles,
        qualified_articles,
        repealed_articles,
        overall_ok,
    }
}
