#![forbid(unsafe_code)]

use clap::{Parser, Subcommand};
use roxira_embed::{
    handle_embed_hybrid, handle_openai_embeddings, handle_tei_embed, health_payload, run_bench,
    DeterministicQuantizedBackend, EmbedRequest,
};
use std::process::ExitCode;

#[derive(Parser)]
#[command(
    name = "roxira-embed",
    version,
    about = "Multi-arch 3-head embeddings sidecar contract CLI"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Emit sidecar health contract JSON
    Health,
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
    let backend = DeterministicQuantizedBackend;
    match cli.command {
        Commands::Health => {
            let h = health_payload(&backend);
            println!(
                "{}",
                serde_json::to_string_pretty(&h).unwrap_or_else(|_| "{}".to_string())
            );
            ExitCode::SUCCESS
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
                "tei" | "/embed" => {
                    serde_json::to_string(&handle_tei_embed(&backend, &req).unwrap())
                }
                "openai" | "/v1/embeddings" => {
                    serde_json::to_string(&handle_openai_embeddings(&backend, &req).unwrap())
                }
                _ => serde_json::to_string(&handle_embed_hybrid(&backend, &req).unwrap()),
            };
            println!("{}", out_json.unwrap_or_else(|_| "{}".to_string()));
            ExitCode::SUCCESS
        }
        Commands::Bench {
            iterations,
            batch_size,
        } => match run_bench(&backend, iterations, batch_size) {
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
