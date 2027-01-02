mod p1_scanner;
mod p2_tokenizer;
mod p3_docs;
mod v2_ops;
mod v3_ops;
mod v4_ops;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};

const VERSION: &str = "0.3.0";

#[derive(Debug, Deserialize)]
struct RpcRequest {
    id: Option<Value>,
    op: String,
    #[serde(default)]
    payload: Value,
}

#[derive(Debug, Serialize)]
struct RpcResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<Value>,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn dispatch(op: &str, payload: Value) -> Result<Value, String> {
    match op {
        "ping" => Ok(json!({ "version": VERSION })),
        "scan" => {
            let req: p1_scanner::ScanRequest =
                serde_json::from_value(payload).map_err(|e| format!("invalid scan payload: {}", e))?;
            let res = p1_scanner::scan_repository(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "parse-csharp" => {
            let req: p1_scanner::ParseCSharpRequest =
                serde_json::from_value(payload).map_err(|e| format!("invalid parse-csharp payload: {}", e))?;
            let res = p1_scanner::parse_csharp(req);
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "check-credentials" => {
            let req: p1_scanner::CredentialsCheckRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid check-credentials payload: {}", e))?;
            p1_scanner::check_no_plaintext_credentials(req)?;
            Ok(json!({ "safe": true }))
        }
        "tokenize-fts" => {
            let text = payload
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let max_tokens = payload
                .get("maxTokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(1200) as usize;
            Ok(json!({ "tokens": p2_tokenizer::tokenize_for_fts(text, max_tokens) }))
        }
        "extract-symbols" => {
            let text = payload
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let max_symbols = payload
                .get("maxSymbols")
                .and_then(|v| v.as_u64())
                .unwrap_or(128) as usize;
            Ok(json!({ "symbols": p2_tokenizer::extract_exact_symbols(text, max_symbols) }))
        }
        "context-terms" => {
            let text = payload
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            Ok(json!({ "terms": p2_tokenizer::context_terms(text) }))
        }
        "build-fts-query" => {
            let query = payload
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let max_terms = payload
                .get("maxTerms")
                .and_then(|v| v.as_u64())
                .unwrap_or(32) as usize;
            Ok(json!({ "query": p2_tokenizer::build_fts_query(query, max_terms) }))
        }
        "parse-manual" => {
            let req: p3_docs::ManualParseRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid parse-manual payload: {}", e))?;
            let res = p3_docs::parse_manual_blocks(req);
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "search-dictionary" => {
            let req: p3_docs::DictionarySearchRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid search-dictionary payload: {}", e))?;
            let res = p3_docs::search_dictionary(req);
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "search-text" => {
            let req: v2_ops::SearchTextRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid search-text payload: {}", e))?;
            let res = v2_ops::search_text(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "index-repo" => {
            let req: v2_ops::IndexRepoRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid index-repo payload: {}", e))?;
            let res = v2_ops::index_repository(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "parse-manual-file" => {
            let req: v2_ops::ParseManualFileRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid parse-manual-file payload: {}", e))?;
            let res = v2_ops::parse_manual_file(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "search-dict-file" => {
            let req: v2_ops::SearchDictFileRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid search-dict-file payload: {}", e))?;
            let res = v2_ops::search_dict_file(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "diff-manifest" => {
            let req: v2_ops::DiffManifestRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid diff-manifest payload: {}", e))?;
            let res = v2_ops::diff_manifest(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "search-log-mmap" => {
            let req: v3_ops::SearchLogMmapRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid search-log-mmap payload: {}", e))?;
            let res = v3_ops::search_log_mmap(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "parse-office-stream" => {
            let req: v3_ops::ParseOfficeRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid parse-office-stream payload: {}", e))?;
            let res = v3_ops::parse_office_stream(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "index-build" => {
            let req: v3_ops::IndexBuildRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid index-build payload: {}", e))?;
            let res = v3_ops::build_inverted_index(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "index-query" => {
            let req: v3_ops::IndexQueryRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid index-query payload: {}", e))?;
            let res = v3_ops::query_inverted_index(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "hash-files" => {
            let req: v4_ops::HashFilesRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid hash-files payload: {}", e))?;
            let res = v4_ops::hash_files(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "zip-create" => {
            let req: v4_ops::ZipCreateRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid zip-create payload: {}", e))?;
            let res = v4_ops::zip_create(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "zip-extract" => {
            let req: v4_ops::ZipExtractRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid zip-extract payload: {}", e))?;
            let res = v4_ops::zip_extract(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "clipboard-set-files" => {
            let req: v4_ops::ClipboardSetFilesRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid clipboard-set-files payload: {}", e))?;
            let res = v4_ops::clipboard_set_files(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "list-files" => {
            let req: v4_ops::ListFilesRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid list-files payload: {}", e))?;
            let res = v4_ops::list_files(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "workspace-index-files" => {
            let req: v4_ops::WorkspaceIndexFilesRequest = serde_json::from_value(payload)
                .map_err(|e| format!("invalid workspace-index-files payload: {}", e))?;
            let res = v4_ops::workspace_index_files(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "list-system-fonts" => {
            let res = v4_ops::list_system_fonts()?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        other => Err(format!("unknown operation: {}", other)),
    }
}

fn run_serve() -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut writer = io::BufWriter::new(stdout.lock());
    for line in stdin.lock().lines() {
        let line = line?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<RpcRequest>(trimmed) {
            Ok(req) => match dispatch(&req.op, req.payload) {
                Ok(result) => RpcResponse {
                    id: req.id,
                    ok: true,
                    result: Some(result),
                    error: None,
                },
                Err(error) => RpcResponse {
                    id: req.id,
                    ok: false,
                    result: None,
                    error: Some(error),
                },
            },
            Err(e) => RpcResponse {
                id: None,
                ok: false,
                result: None,
                error: Some(format!("invalid json request: {}", e)),
            },
        };
        let encoded = serde_json::to_string(&resp)
            .unwrap_or_else(|_| r#"{"ok":false,"error":"serialization failed"}"#.to_string());
        writer.write_all(encoded.as_bytes())?;
        writer.write_all(b"\n")?;
        writer.flush()?;
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("--help");

    if cmd == "--version" || cmd == "-v" {
        println!("jg-fast-tools {}", VERSION);
        return;
    }
    if cmd == "--help" || cmd == "-h" {
        println!("jg-fast-tools {} — 精工Agent Rust Sidecar (P1/P2/P3)", VERSION);
        println!("Commands: serve | ping | scan | parse-csharp | check-credentials | tokenize-fts | extract-symbols | context-terms | build-fts-query | parse-manual | search-dictionary | search-text | index-repo | parse-manual-file | search-dict-file | diff-manifest | search-log-mmap | parse-office-stream | index-build | index-query | hash-files | zip-create | zip-extract | clipboard-set-files | list-files");
        return;
    }
    if cmd == "serve" {
        if let Err(e) = run_serve() {
            eprintln!("serve error: {}", e);
            std::process::exit(1);
        }
        return;
    }

    let mut input = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut input) {
        eprintln!("stdin read error: {}", e);
        std::process::exit(1);
    }
    let payload: Value = if input.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str(&input) {
            Ok(v) => v,
            Err(e) => {
                let err = json!({ "ok": false, "error": format!("invalid json stdin: {}", e) });
                println!("{}", err);
                std::process::exit(1);
            }
        }
    };

    match dispatch(cmd, payload) {
        Ok(result) => {
            println!("{}", result);
        }
        Err(error) => {
            let err = json!({ "ok": false, "error": error });
            println!("{}", err);
            std::process::exit(1);
        }
    }
}
