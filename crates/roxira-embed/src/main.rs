#![forbid(unsafe_code)]

use clap::{Parser, Subcommand};
use roxira_embed::{
    build_backend, handle_embed_hybrid, handle_openai_embeddings, handle_tei_embed, health_payload,
    run_bench, serve_loopback, verify_model_dir, BackendMode, EmbedRequest, DEFAULT_BIND,
    DEFAULT_MANIFEST_FILENAME, DEFAULT_MODEL_DIR,
};
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(Parser)]
#[command(
    name = "roxira-embed",
    version,
    about = "Multi-arch 3-head embeddings sidecar contract CLI & loopback HTTP server"
)]
struct Cli {
    /// Backend mode: deterministic or onnx (with safe offline fallback)
    #[arg(long, env = "ROXIRA_EMBED_BACKEND", default_value = "deterministic")]
    backend: String,
    /// Model directory path for ONNX INT8 artifacts
    #[arg(long, env = "ROXIRA_EMBED_MODEL_DIR", default_value = DEFAULT_MODEL_DIR)]
    model_dir: PathBuf,
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Emit sidecar health contract JSON
    Health,
    /// Run loopback HTTP sidecar serving /health, /embed, /v1/embeddings, /v1/embed-hybrid, /v1/rerank/maxsim
    Serve {
        #[arg(long, env = "ROXIRA_EMBED_BIND", default_value = DEFAULT_BIND)]
        bind: String,
        #[arg(long)]
        max_requests: Option<usize>,
    },
    /// Verify a model directory against a pinned SHA-256 manifest JSON (fail-closed)
    VerifyModel {
        #[arg(long)]
        manifest: Option<PathBuf>,
    },
    /// Evaluate TEI / OpenAI / 3-head hybrid contract on input texts
    Embed {
        #[arg(long, required = true)]
        text: Vec<String>,
        #[arg(long, default_value = "hybrid")]
        endpoint: String,
        #[arg(long, default_value = "bge-m3-int8-contract")]
        model: String,
    },
    /// Benchmark hybrid embedding + INT8 quantization + ColBERT MaxSim
    Bench {
        #[arg(long, default_value_t = 50)]
        iterations: usize,
        #[arg(long, default_value_t = 8)]
        batch_size: usize,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let mode = match BackendMode::parse(&cli.backend) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };
    let backend = build_backend(mode, &cli.model_dir);
    match cli.command {
        Commands::Health => {
            let h = health_payload(backend.as_ref());
            println!(
                "{}",
                serde_json::to_string_pretty(&h).unwrap_or_else(|_| "{}".to_string())
            );
            ExitCode::SUCCESS
        }
        Commands::Serve { bind, max_requests } => {
            match serve_loopback(&bind, backend, max_requests) {
                Ok(_) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("serve error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        Commands::VerifyModel { manifest } => {
            let manifest_path =
                manifest.unwrap_or_else(|| cli.model_dir.join(DEFAULT_MANIFEST_FILENAME));
            match verify_model_dir(&cli.model_dir, &manifest_path) {
                Ok(report) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string())
                    );
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("verify-model error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        Commands::Embed {
            text,
            endpoint,
            model,
        } => {
            let req = EmbedRequest {
                inputs: text,
                model,
                normalize: true,
            };
            let out_json = match endpoint.as_str() {
                "tei" | "/embed" => match handle_tei_embed(backend.as_ref(), &req) {
                    Ok(res) => serde_json::to_string(&res),
                    Err(e) => {
                        eprintln!("embed error: {e}");
                        return ExitCode::FAILURE;
                    }
                },
                "openai" | "/v1/embeddings" => {
                    match handle_openai_embeddings(backend.as_ref(), &req) {
                        Ok(res) => serde_json::to_string(&res),
                        Err(e) => {
                            eprintln!("embed error: {e}");
                            return ExitCode::FAILURE;
                        }
                    }
                }
                _ => match handle_embed_hybrid(backend.as_ref(), &req) {
                    Ok(res) => serde_json::to_string(&res),
                    Err(e) => {
                        eprintln!("embed error: {e}");
                        return ExitCode::FAILURE;
                    }
                },
            };
            println!("{}", out_json.unwrap_or_else(|_| "{}".to_string()));
            ExitCode::SUCCESS
        }
        Commands::Bench {
            iterations,
            batch_size,
        } => match run_bench(backend.as_ref(), iterations, batch_size) {
            Ok(summary) => {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&summary).unwrap_or_else(|_| "{}".to_string())
                );
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("bench error: {e}");
                ExitCode::FAILURE
            }
        },
    }
}
