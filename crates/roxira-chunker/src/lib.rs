#![forbid(unsafe_code)]

pub mod audit;
pub mod chunker;
pub mod hash;
pub mod normalize;
pub mod qdrant;

pub use audit::{
    audit_corpus, extract_article_number, parse_article_header, AuditConfig, CorpusAuditReport,
    DuplicateArticle, ParsedArticleHeader, TruncatedArticle,
};
pub use chunker::{chunk_document, ChunkConfig, InputDocument, LegalChunk, LegalMetadata};
pub use hash::{sha256_bytes, sha256_hex};
pub use normalize::{normalize_persian, DigitMode, ZWNJ};
pub use qdrant::{
    chunk_to_qdrant_point, deterministic_point_uuid, document_to_qdrant_points, QdrantPayload,
    QdrantPoint,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_arabic_forms_bidi_controls_digits_and_preserves_zwnj() {
        let raw = "\u{FEFF}\u{202B}قرارداد\u{200C}هاي\u{200E} مالي\u{200F}\u{202C} و كالاها در سال ۱۴۰۵ و ١٤٠٥   می\u{200C}\u{200C}باشد.";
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
    fn parses_persian_qualified_and_single_article_headers() {
        let h1 = parse_article_header("ماده 123 مکرر - حکم خاص معاملات تجاری").unwrap();
        assert_eq!(h1.base_number, Some(123));
        assert_eq!(h1.qualifier.as_deref(), Some("مکرر"));
        assert_eq!(h1.label, "ماده 123 مکرر");

        let h2 = parse_article_header("ماده 123 مکرر 2: ادامه مقررات").unwrap();
        assert_eq!(h2.base_number, Some(123));
        assert_eq!(h2.qualifier.as_deref(), Some("مکرر 2"));

        let h3 = parse_article_header("ماده 55 الحاقی - افزوده شده به قانون").unwrap();
        assert_eq!(h3.base_number, Some(55));
        assert_eq!(h3.qualifier.as_deref(), Some("الحاقی"));

        let h4 = parse_article_header(
            "ماده\u{200C}واحده - این قانون از تاریخ تصویب لازم\u{200C}الاجرا است.",
        )
        .unwrap();
        assert_eq!(h4.base_number, None);
        assert_eq!(h4.label, "ماده واحده");
    }

    #[test]
    fn audits_1335_article_civil_code_detecting_gaps_duplicates_and_truncations() {
        let mut lines = Vec::with_capacity(1400);
        lines.push("کتاب اول - در کلیات قانون مدنی".to_string());
        for n in 1..=1335u32 {
            if matches!(n, 105 | 712 | 1330) {
                continue;
            }
            if n == 400 {
                lines.push("ماده ۴۰۰ - حذف\u{200C}شده است.".to_string());
                continue;
            }
            if n == 401 {
                lines.push("ماده ۴۰۱ - حذف\u{200C}شده است.".to_string());
                continue;
            }
            if n == 500 {
                lines.push("ماده ۵۰۰ - متن کوتاه".to_string());
                continue;
            }
            if n == 900 {
                lines.push(
                    "ماده ۹۰۰ - هر معامله\u{200C}ای که مطابق مقررات قانونی منعقد گردد برای طرفین الزام\u{200C}آور است شماره 899."
                        .to_string(),
                );
                continue;
            }
            lines.push(format!(
                "ماده {n} - هر معامله\u{200C}ای که مطابق مقررات قانونی منعقد گردد برای طرفین الزام\u{200C}آور است شماره {n}."
            ));
        }
        lines.push("ماده ۱۰ - متن تکراری برای آزمون کشف برچسب تکراری در قانون مدنی.".to_string());
        lines
            .push("ماده ۱۲۰ مکرر - مقررات تکمیلی مربوط به اموال غیرمنقول و ثبت اسناد.".to_string());

        let doc = InputDocument {
            id: "civil-code-1335".to_string(),
            title: "قانون مدنی".to_string(),
            text: lines.join("\n"),
            metadata: LegalMetadata::default(),
        };
        let report = audit_corpus(
            &[doc],
            &AuditConfig {
                expected_max: Some(1335),
                min_chars: 25,
            },
        );

        assert!(!report.overall_ok);
        assert_eq!(report.expected_max, 1335);
        assert_eq!(report.unique_base_articles, 1332);
        assert_eq!(report.missing_articles, vec![105, 712, 1330]);
        assert_eq!(report.duplicate_articles.len(), 2);
        assert_eq!(report.truncated_articles.len(), 1);
        assert_eq!(report.truncated_articles[0].label, "ماده 500");
        assert_eq!(report.qualified_articles, vec!["ماده 120 مکرر".to_string()]);
        assert_eq!(
            report.repealed_articles,
            vec!["ماده 400".to_string(), "ماده 401".to_string()]
        );
    }

    #[test]
    fn chunks_persian_statutes_with_long_tables_and_exports_qdrant_points() {
        let text = "\
کتاب اول - در عقود و تعهدات
فصل اول - کلیات
ماده ۱۰ - قراردادهای خصوصی نسبت به کسانی که آن را منعقد نموده\u{200C}اند در صورتی که مخالف صريح قانون نباشد نافذ است.
تبصره ۱ - احکام آمره با تراضی طرفین قابل اسقاط نیست.
جدول تعرفه: ردیف ۱ | حق\u{200C}الثبت | ۱۰ درصد | ردیف ۲ | هزینه دادرسی | ۳.۵ درصد
ماده ۱۱ - اموال بر دو قسم است منقول و غیرمنقول.";

        let doc = InputDocument {
            id: "civil-code".to_string(),
            title: "قانون مدنی".to_string(),
            text: text.to_string(),
            metadata: LegalMetadata::default(),
        };
        let cfg = ChunkConfig {
            max_chars: 500,
            overlap_chars: 75,
            prepend_breadcrumb: true,
            ..ChunkConfig::default()
        };
        let pts1 = document_to_qdrant_points(&doc, &cfg);
        let pts2 = document_to_qdrant_points(&doc, &cfg);
        assert_eq!(pts1.len(), 2);
        assert_eq!(pts1[0].id, pts2[0].id);
        assert_eq!(pts1[0].id.len(), 36);
        assert_eq!(pts1[0].payload.article_number, Some(10));
        assert!(pts1[0].payload.breadcrumb.contains("قانون مدنی"));
        assert!(pts1[0].payload.normalized_text.contains("جدول تعرفه"));
        assert_eq!(pts1[1].payload.article_number, Some(11));
    }

    #[test]
    fn splits_oversized_article_on_sentence_boundary_with_overlap_utf8_safe() {
        let sentence = "در صورت تخلف متعهد، دادگاه مکلف است خسارت وارده را مطابق قانون تعیین و حکم صادر نماید. ";
        let long_article = format!("ماده ۵۰ - {}", sentence.repeat(20));
        let doc = InputDocument {
            id: "long-law".to_string(),
            title: "قانون آزمایشی".to_string(),
            text: long_article,
            metadata: LegalMetadata::default(),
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
            assert_eq!(ch.sha256.len(), 64);
        }
    }

    #[test]
    fn preserves_staged_legal_metadata_and_rfc4122_uuidv5_bits() {
        let raw = r#"{"source":"dotic","source_tier":"official","doc_id":"dotic:22330","title":"قانون آزمایشی","doc_type":"ruling","issuer":"سازمان تامین اجتماعی","date":"1397/02/05","effective_from":"1397/02/05","amendment_status":"active","text":"ماده ۱ - متن کامل ماده اول جهت بررسی متادیتا و شناسه قطعی."}"#;
        let doc: InputDocument = serde_json::from_str(raw).unwrap();
        assert_eq!(doc.effective_id(), "dotic:22330");
        let pts = document_to_qdrant_points(&doc, &ChunkConfig::default());
        assert_eq!(pts.len(), 1);
        let id_bytes = pts[0].id.as_bytes();
        assert_eq!(id_bytes[14], b'5');
        assert!(matches!(id_bytes[19], b'8' | b'9' | b'a' | b'b'));
        let json = serde_json::to_value(&pts[0]).unwrap();
        assert_eq!(json["payload"]["source"], "dotic");
        assert_eq!(json["payload"]["effective_from"], "1397/02/05");
        assert!(json["payload"].get("effective_to").is_none());
    }
}
