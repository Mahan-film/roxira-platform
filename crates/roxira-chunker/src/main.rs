#![forbid(unsafe_code)]

use clap::{Parser, Subcommand};
use roxira_chunker::{chunk_document, ChunkConfig, DigitMode, InputDocument};
use serde::Serialize;
use std::collections::HashSet;
use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Instant;

#[derive(Parser, Debug)]
#[command(
    name = "roxira-chunker",
    version,
    about = "Fast Persian legal normalizer & structure-aware chunker (JSONL)"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Normalize and chunk a JSONL stream of documents ({id, title, text})
    Chunk {
        #[arg(long, default_value = "-")]
        input: String,
        #[arg(long, default_value = "-")]
        output: String,
        #[arg(long, default_value_t = 900)]
        max_chars: usize,
        #[arg(long, default_value_t = 135)]
        overlap_chars: usize,
        #[arg(long, value_enum, default_value_t = DigitMode::Ascii)]
        digits: DigitMode,
        #[arg(long)]
        prepend_breadcrumb: bool,
        #[arg(long)]
        dedup: bool,
    },
    /// Run built-in synthetic Persian legal corpus throughput benchmark
    Bench {
        #[arg(long, default_value_t = 5000)]
        docs: usize,
        #[arg(long, default_value_t = 900)]
        max_chars: usize,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Serialize)]
struct BenchReport {
    docs: usize,
    total_chunks: usize,
    input_bytes: usize,
    elapsed_ms: f64,
    docs_per_sec: f64,
    chunks_per_sec: f64,
    mb_per_sec: f64,
}

fn run_chunk(input: &str, output: &str, cfg: &ChunkConfig, dedup: bool) -> io::Result<()> {
    let reader: Box<dyn BufRead> = if input == "-" {
        Box::new(BufReader::new(io::stdin()))
    } else {
        Box::new(BufReader::new(File::open(PathBuf::from(input))?))
    };
    let mut writer: Box<dyn Write> = if output == "-" {
        Box::new(BufWriter::new(io::stdout()))
    } else {
        Box::new(BufWriter::new(File::create(PathBuf::from(output))?))
    };

    let mut seen_hashes: HashSet<String> = HashSet::new();
    for line in reader.lines() {
        let raw = line?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let doc: InputDocument = serde_json::from_str(trimmed)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        for chunk in chunk_document(&doc, cfg) {
            if dedup && !seen_hashes.insert(chunk.sha256.clone()) {
                continue;
            }
            serde_json::to_writer(&mut writer, &chunk).map_err(io::Error::other)?;
            writer.write_all(b"\n")?;
        }
    }
    writer.flush()
}

fn run_bench(docs: usize, max_chars: usize, as_json: bool) {
    let sample_text = "\
کتاب اول - در کلیات و قراردادها
فصل اول - احکام عمومی معاملات
ماده ۱۰ - قرارداد\u{200C}هاي خصوصي نسبت به كساني كه آن را منعقد نموده\u{200C}اند در صورتي كه مخالف صريح قانون نباشد نافذ است.
تبصره ۱ - شروط خلاف نظم عمومی و اخلاق حسنه باطل و بلااثر می\u{200C}باشد.
ماده ۲۱۹ - عقودی که بر طبق قانون واقع شده باشد بین متعاملین و قائم\u{200C}مقام آن\u{200C}ها لازم\u{200C}الاتباع است مگر اینکه به رضای طرفین اقاله یا به علت قانونی فسخ شود.
ماده ۲۲۰ - عقود نه فقط متعاملین را به اجرای چیزی که در آن تصریح شده است ملزم می\u{200C}نماید بلکه متعاملین به کلیه نتایجی هم که به موجب عرف و عادت یا به موجب قانون از عقد حاصل می\u{200C}شود ملزم می\u{200C}باشند.";

    let cfg = ChunkConfig {
        max_chars,
        overlap_chars: (max_chars * 15) / 100,
        prepend_breadcrumb: true,
        ..ChunkConfig::default()
    };

    let corpus: Vec<InputDocument> = (0..docs)
        .map(|i| InputDocument {
            id: format!("statute-{i}"),
            title: format!("قانون مدنی نسخه {i}"),
            text: sample_text.to_string(),
        })
        .collect();

    let input_bytes: usize = corpus.iter().map(|d| d.text.len() + d.title.len()).sum();
    let t0 = Instant::now();
    let mut total_chunks = 0usize;
    for doc in &corpus {
        total_chunks += chunk_document(doc, &cfg).len();
    }
    let elapsed_s = t0.elapsed().as_secs_f64().max(1e-9);
    let rep = BenchReport {
        docs,
        total_chunks,
        input_bytes,
        elapsed_ms: (elapsed_s * 1000.0 * 100.0).round() / 100.0,
        docs_per_sec: ((docs as f64 / elapsed_s) * 100.0).round() / 100.0,
        chunks_per_sec: ((total_chunks as f64 / elapsed_s) * 100.0).round() / 100.0,
        mb_per_sec: (((input_bytes as f64 / (1024.0 * 1024.0)) / elapsed_s) * 100.0).round()
            / 100.0,
    };

    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&rep).unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        println!(
            "roxira-chunker bench: docs={} chunks={} elapsed_ms={:.2} docs/s={:.1} MB/s={:.2}",
            rep.docs, rep.total_chunks, rep.elapsed_ms, rep.docs_per_sec, rep.mb_per_sec
        );
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Commands::Chunk {
            input,
            output,
            max_chars,
            overlap_chars,
            digits,
            prepend_breadcrumb,
            dedup,
        } => {
            let cfg = ChunkConfig {
                max_chars,
                overlap_chars,
                digit_mode: digits,
                prepend_breadcrumb,
                ..ChunkConfig::default()
            };
            if let Err(e) = run_chunk(&input, &output, &cfg, dedup) {
                eprintln!("chunk error: {e}");
                return ExitCode::FAILURE;
            }
            ExitCode::SUCCESS
        }
        Commands::Bench {
            docs,
            max_chars,
            json,
        } => {
            run_bench(docs, max_chars, json);
            ExitCode::SUCCESS
        }
    }
}
