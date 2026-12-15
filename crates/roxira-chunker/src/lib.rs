#![forbid(unsafe_code)]

pub mod chunker;
pub mod hash;
pub mod normalize;

pub use chunker::{chunk_document, ChunkConfig, InputDocument, LegalChunk};
pub use hash::sha256_hex;
pub use normalize::{normalize_persian, DigitMode, ZWNJ};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_arabic_forms_digits_and_preserves_zwnj() {
        let raw = "\u{FEFF}قرارداد\u{200C}هاي مالي\u{200F} و كالاها در سال ۱۴۰۵ و ١٤٠٥   می\u{200C}\u{200C}باشد.";
        let norm_ascii = normalize_persian(raw, DigitMode::Ascii);
        assert_eq!(
            norm_ascii,
            "قرارداد\u{200C}های مالی و کالاها در سال 1405 و 1405 می\u{200C}باشد."
        );
        assert!(norm_ascii.contains(ZWNJ));

        let norm_fa = normalize_persian("ماده 10 و ١٢", DigitMode::Persian);
        assert_eq!(norm_fa, "ماده ۱۰ و ۱۲");
    }

    #[test]
    fn chunks_persian_statutes_preserving_article_boundaries_and_breadcrumbs() {
        let text = "\
کتاب اول - در عقود و تعهدات
فصل اول - کلیات
ماده ۱۰ - قراردادهای خصوصی نسبت به کسانی که آن را منعقد نموده\u{200C}اند در صورتی که مخالف صريح قانون نباشد نافذ است.
تبصره ۱ - احکام آمره با تراضی طرفین قابل اسقاط نیست.
ماده ۱۱ - اموال بر دو قسم است منقول و غیرمنقول.";

        let doc = InputDocument {
            id: "civil-code".to_string(),
            title: "قانون مدنی".to_string(),
            text: text.to_string(),
        };
        let cfg = ChunkConfig {
            max_chars: 500,
            overlap_chars: 75,
            prepend_breadcrumb: true,
            ..ChunkConfig::default()
        };
        let chunks = chunk_document(&doc, &cfg);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].article_ref.as_deref(), Some("ماده 10"));
        assert!(chunks[0].breadcrumb.contains("قانون مدنی"));
        assert!(chunks[0].breadcrumb.contains("فصل اول"));
        assert!(chunks[0].text.contains("تبصره 1"));
        assert_eq!(chunks[1].article_ref.as_deref(), Some("ماده 11"));
        assert_eq!(chunks[0].sha256.len(), 64);
        assert_ne!(chunks[0].sha256, chunks[1].sha256);
    }

    #[test]
    fn splits_oversized_article_on_sentence_boundary_with_overlap_utf8_safe() {
        let sentence = "در صورت تخلف متعهد، دادگاه مکلف است خسارت وارده را مطابق قانون تعیین و حکم صادر نماید. ";
        let long_article = format!("ماده ۵۰ - {}", sentence.repeat(20));
        let doc = InputDocument {
            id: "long-law".to_string(),
            title: "قانون آزمایشی".to_string(),
            text: long_article,
        };
        let cfg = ChunkConfig {
            max_chars: 300,
            overlap_chars: 60,
            atomicity_multiplier: 1.5,
            ..ChunkConfig::default()
        };
        let chunks = chunk_document(&doc, &cfg);
        assert!(chunks.len() >= 4);
        for ch in &chunks {
            assert_eq!(ch.article_ref.as_deref(), Some("ماده 50"));
            assert!(ch.char_count > 0);
            assert_eq!(ch.sha256.len(), 64);
        }
    }

    #[test]
    fn deterministic_hash_and_english_text_support() {
        let doc = InputDocument {
            id: "en-doc".to_string(),
            title: "Roxira Policy".to_string(),
            text: "# Governance\nArticle 1 - All production crates must use permissive licenses.\nArticle 2 - Secrets must never be logged.".to_string(),
        };
        let cfg = ChunkConfig::default();
        let c1 = chunk_document(&doc, &cfg);
        let c2 = chunk_document(&doc, &cfg);
        assert_eq!(c1.len(), 2);
        assert_eq!(c1[0].sha256, c2[0].sha256);
        assert_eq!(c1[1].sha256, c2[1].sha256);
    }
}
