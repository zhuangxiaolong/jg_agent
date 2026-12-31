use crate::p1_scanner::{
    parse_csharp, scan_repository, CodeIndexSymbol, KnowledgeRelation, ParseCSharpRequest,
    ScanRequest,
};
use crate::p3_docs::{parse_manual_blocks, ManualParseRequest, ManualParseResponse};
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

// ============================================================
// 1. 多线程全文代码与大日志检索 (search-text)
// ============================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchTextRequest {
    pub root_path: String,
    pub pattern: String,
    #[serde(default)]
    pub is_regex: bool,
    #[serde(default = "default_true")]
    pub case_sensitive: bool,
    #[serde(default)]
    pub extensions: Vec<String>,
    pub max_results: Option<usize>,
    pub max_files: Option<usize>,
    pub max_file_bytes: Option<u64>,
    pub max_snippet_chars: Option<usize>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextMatchHit {
    pub file: String,
    pub line: usize,
    pub column: usize,
    pub snippet: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchTextResponse {
    pub root: String,
    pub scanned_files: usize,
    pub total_hits: usize,
    pub truncated: bool,
    pub hits: Vec<TextMatchHit>,
}

fn build_search_regex(pattern: &str, is_regex: bool, case_sensitive: bool) -> Result<Regex, String> {
    if pattern.is_empty() {
        return Err("检索关键词不能为空".to_string());
    }
    let expr = if is_regex {
        pattern.to_string()
    } else {
        regex::escape(pattern)
    };
    RegexBuilder::new(&expr)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|e| format!("无效正则: {}", e))
}

pub fn search_text(req: SearchTextRequest) -> Result<SearchTextResponse, String> {
    let re = build_search_regex(&req.pattern, req.is_regex, req.case_sensitive)?;
    let max_results = req.max_results.unwrap_or(200).clamp(1, 5000);
    let max_snippet = req.max_snippet_chars.unwrap_or(240).clamp(40, 1000);
    let max_file_bytes = req.max_file_bytes.unwrap_or(4 * 1024 * 1024);

    let ext_filter: HashSet<String> = req
        .extensions
        .iter()
        .map(|e| {
            let trimmed = e.trim().to_lowercase();
            if trimmed.starts_with('.') {
                trimmed
            } else {
                format!(".{}", trimmed)
            }
        })
        .collect();

    let scan = scan_repository(ScanRequest {
        root_path: req.root_path,
        max_files: req.max_files.or(Some(10_000)),
        max_file_bytes: Some(max_file_bytes),
    })?;

    let target_files: Vec<_> = if ext_filter.is_empty() {
        scan.files
    } else {
        scan.files
            .into_iter()
            .filter(|f| {
                Path::new(&f.relative_path)
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| ext_filter.contains(&format!(".{}", e.to_lowercase())))
                    .unwrap_or(false)
            })
            .collect()
    };

    let scanned_files = target_files.len();
    let per_file_hits: Vec<Vec<TextMatchHit>> = target_files
        .par_iter()
        .map(|file| {
            let Ok(bytes) = fs::read(&file.absolute_path) else {
                return Vec::new();
            };
            if bytes.iter().take(1024).any(|b| *b == 0) {
                return Vec::new();
            }
            let content = String::from_utf8_lossy(&bytes);
            let mut hits = Vec::new();
            for (idx, raw_line) in content.lines().enumerate() {
                if let Some(m) = re.find(raw_line) {
                    let col = raw_line[..m.start()].chars().count() + 1;
                    let trimmed = raw_line.trim();
                    let snippet = if trimmed.chars().count() > max_snippet {
                        let s: String = trimmed.chars().take(max_snippet).collect();
                        format!("{}…", s)
                    } else {
                        trimmed.to_string()
                    };
                    hits.push(TextMatchHit {
                        file: file.relative_path.clone(),
                        line: idx + 1,
                        column: col,
                        snippet,
                    });
                    if hits.len() >= 50 {
                        break;
                    }
                }
            }
            hits
        })
        .collect();

    let mut all_hits: Vec<TextMatchHit> = per_file_hits.into_iter().flatten().collect();
    let total_hits = all_hits.len();
    let truncated = total_hits > max_results;
    if truncated {
        all_hits.truncate(max_results);
    }

    Ok(SearchTextResponse {
        root: scan.root,
        scanned_files,
        total_hits,
        truncated,
        hits: all_hits,
    })
}

// ============================================================
// 2. P1 一体化流水线：扫描 + 并行读盘 + SHA-256 + 增量 C# 解析 (index-repo)
// ============================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexRepoRequest {
    pub root_path: String,
    pub project_id: String,
    pub source_id: String,
    pub commit_hash: Option<String>,
    pub max_files: Option<usize>,
    pub max_file_bytes: Option<u64>,
    #[serde(default)]
    pub known_hashes: HashMap<String, String>,
    pub now: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedFileResult {
    pub relative_path: String,
    pub size: u64,
    pub mtime_ms: f64,
    pub content_hash: String,
    pub symbols: Vec<CodeIndexSymbol>,
    pub relations: Vec<KnowledgeRelation>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexRepoResponse {
    pub root: String,
    pub total_files: usize,
    pub changed_files: usize,
    pub unchanged_files: usize,
    pub deleted_paths: Vec<String>,
    pub files: Vec<IndexedFileResult>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn iso_now_approx() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("epoch:{}", secs)
}

pub fn index_repository(req: IndexRepoRequest) -> Result<IndexRepoResponse, String> {
    let scan = scan_repository(ScanRequest {
        root_path: req.root_path,
        max_files: req.max_files.or(Some(3000)),
        max_file_bytes: req.max_file_bytes.or(Some(512 * 1024)),
    })?;
    let total_files = scan.files.len();
    let seen_paths: HashSet<String> = scan.files.iter().map(|f| f.relative_path.clone()).collect();
    let deleted_paths: Vec<String> = req
        .known_hashes
        .keys()
        .filter(|p| !seen_paths.contains(*p))
        .cloned()
        .collect();

    let now = req.now.unwrap_or_else(iso_now_approx);
    let known = &req.known_hashes;
    let project_id = &req.project_id;
    let source_id = &req.source_id;
    let commit_hash = req.commit_hash.as_deref();

    enum FileOutcome {
        Unchanged,
        Changed(IndexedFileResult),
        Skipped,
    }

    let outcomes: Vec<FileOutcome> = scan
        .files
        .par_iter()
        .map(|file| {
            let Ok(bytes) = fs::read(&file.absolute_path) else {
                return FileOutcome::Skipped;
            };
            let content_hash = sha256_hex(&bytes);
            if known
                .get(&file.relative_path)
                .map(|h| h == &content_hash)
                .unwrap_or(false)
            {
                return FileOutcome::Unchanged;
            }
            let is_csharp = file.relative_path.to_lowercase().ends_with(".cs");
            let (symbols, relations) = if is_csharp {
                let content = String::from_utf8_lossy(&bytes).into_owned();
                let parsed = parse_csharp(ParseCSharpRequest {
                    relative_path: file.relative_path.clone(),
                    content,
                    content_hash: content_hash.clone(),
                    project_id: project_id.clone(),
                    source_id: source_id.clone(),
                    commit_hash: commit_hash.map(|s| s.to_string()),
                    now: now.clone(),
                });
                (parsed.symbols, parsed.relations)
            } else {
                (Vec::new(), Vec::new())
            };
            FileOutcome::Changed(IndexedFileResult {
                relative_path: file.relative_path.clone(),
                size: file.size,
                mtime_ms: file.mtime_ms,
                content_hash,
                symbols,
                relations,
            })
        })
        .collect();

    let mut unchanged_files = 0usize;
    let mut files = Vec::new();
    for outcome in outcomes {
        match outcome {
            FileOutcome::Unchanged => unchanged_files += 1,
            FileOutcome::Changed(res) => files.push(res),
            FileOutcome::Skipped => {}
        }
    }
    let changed_files = files.len();

    Ok(IndexRepoResponse {
        root: scan.root,
        total_files,
        changed_files,
        unchanged_files,
        deleted_paths,
        files,
    })
}

// ============================================================
// 3. 大文件直读预处理：操作手册直读 & 数据字典缓存索引检索
// ============================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseManualFileRequest {
    pub file_path: String,
    pub extension: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseManualFileResponse {
    pub extracted_chars: usize,
    #[serde(flatten)]
    pub parsed: ManualParseResponse,
}

pub fn parse_manual_file(req: ParseManualFileRequest) -> Result<ParseManualFileResponse, String> {
    let bytes = fs::read(&req.file_path).map_err(|e| format!("无法读取手册文件: {}", e))?;
    let content = String::from_utf8_lossy(&bytes).into_owned();
    let extracted_chars = content.chars().count();
    let extension = req.extension.unwrap_or_else(|| {
        Path::new(&req.file_path)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{}", e.to_lowercase()))
            .unwrap_or_else(|| ".txt".to_string())
    });
    let parsed = parse_manual_blocks(ManualParseRequest { content, extension });
    Ok(ParseManualFileResponse {
        extracted_chars,
        parsed,
    })
}

struct CachedDictLine {
    text: String,
    lower: String,
    char_offset: usize,
    line: usize,
}

struct CachedDictFile {
    mtime_ns: u128,
    size: u64,
    digest: String,
    lines: Vec<CachedDictLine>,
}

fn dict_cache() -> &'static Mutex<HashMap<String, CachedDictFile>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedDictFile>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchDictFileRequest {
    pub file_path: String,
    pub query: String,
    #[serde(default)]
    pub offset: usize,
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictFileHit {
    pub line: usize,
    pub offset: usize,
    pub excerpt: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchDictFileResponse {
    pub file_path: String,
    pub digest: String,
    pub cache_hit: bool,
    pub total_matches: usize,
    pub matches: Vec<DictFileHit>,
    pub next_offset: Option<usize>,
}

fn file_mtime_ns(path: &Path) -> Result<(u128, u64), String> {
    let meta = fs::metadata(path).map_err(|e| format!("无法读取字典文件元信息: {}", e))?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok((mtime_ns, meta.len()))
}

pub fn search_dict_file(req: SearchDictFileRequest) -> Result<SearchDictFileResponse, String> {
    let path = Path::new(&req.file_path);
    let (mtime_ns, size) = file_mtime_ns(path)?;
    let query_trimmed = req.query.trim();
    if query_trimmed.is_empty() {
        return Err("字典检索关键词不能为空".to_string());
    }
    let query_lower = query_trimmed.to_lowercase();
    let terms: Vec<String> = query_lower
        .split_whitespace()
        .map(|s| s.to_string())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let limit = req.limit.unwrap_or(10).clamp(1, 50);

    let mut cache = dict_cache().lock().map_err(|_| "dict cache lock poisoned".to_string())?;
    let mut cache_hit = false;
    if let Some(existing) = cache.get(&req.file_path) {
        if existing.mtime_ns == mtime_ns && existing.size == size {
            cache_hit = true;
        }
    }
    if !cache_hit {
        let bytes = fs::read(path).map_err(|e| format!("无法读取字典文件: {}", e))?;
        let digest = sha256_hex(&bytes);
        let content = String::from_utf8_lossy(&bytes);
        let mut char_offset = 0usize;
        let mut lines = Vec::new();
        for (idx, raw) in content.split('\n').enumerate() {
            let line_chars = raw.chars().count();
            lines.push(CachedDictLine {
                text: raw.to_string(),
                lower: raw.to_lowercase(),
                char_offset,
                line: idx + 1,
            });
            char_offset += line_chars + 1;
        }
        cache.insert(
            req.file_path.clone(),
            CachedDictFile {
                mtime_ns,
                size,
                digest,
                lines,
            },
        );
    }

    let entry = cache.get(&req.file_path).unwrap();
    let digest = entry.digest.clone();
    let mut scored: Vec<(usize, DictFileHit)> = entry
        .lines
        .par_iter()
        .filter_map(|row| {
            let mut matched = 0usize;
            let mut first_char = usize::MAX;
            for term in &terms {
                if let Some(pos) = row.lower.find(term.as_str()) {
                    matched += 1;
                    let cpos = row.lower[..pos].chars().count();
                    if cpos < first_char {
                        first_char = cpos;
                    }
                }
            }
            if matched == 0 {
                return None;
            }
            let start = first_char.saturating_sub(120);
            let chars: Vec<char> = row.text.chars().collect();
            let end = (start + 700).min(chars.len());
            let mut excerpt = String::new();
            if start > 0 {
                excerpt.push('…');
            }
            excerpt.extend(chars[start..end].iter());
            if chars.len() > start + 700 {
                excerpt.push('…');
            }
            let exact_bonus = if row.lower.contains(&query_lower) { 100 } else { 0 };
            Some((
                exact_bonus + matched,
                DictFileHit {
                    line: row.line,
                    offset: row.char_offset + start,
                    excerpt,
                },
            ))
        })
        .collect();

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.line.cmp(&b.1.line)));
    let total_matches = scored.len();
    let matches: Vec<DictFileHit> = scored
        .into_iter()
        .skip(req.offset)
        .take(limit)
        .map(|(_, h)| h)
        .collect();
    let next_offset = if req.offset + matches.len() < total_matches {
        Some(req.offset + matches.len())
    } else {
        None
    };

    Ok(SearchDictFileResponse {
        file_path: req.file_path,
        digest,
        cache_hit,
        total_matches,
        matches,
        next_offset,
    })
}

// ============================================================
// 4. 多线程目录快照指纹与差异对比 (diff-manifest)
// ============================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffManifestRequest {
    pub root_path: String,
    #[serde(default)]
    pub baseline: HashMap<String, String>,
    pub max_files: Option<usize>,
    pub max_file_bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestDiffEntry {
    pub path: String,
    pub hash: String,
    pub size: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffManifestResponse {
    pub root: String,
    pub total_files: usize,
    pub unchanged_count: usize,
    pub added: Vec<ManifestDiffEntry>,
    pub modified: Vec<ManifestDiffEntry>,
    pub deleted: Vec<String>,
}

pub fn diff_manifest(req: DiffManifestRequest) -> Result<DiffManifestResponse, String> {
    let scan = scan_repository(ScanRequest {
        root_path: req.root_path,
        max_files: req.max_files.or(Some(10_000)),
        max_file_bytes: req.max_file_bytes.or(Some(4 * 1024 * 1024)),
    })?;

    let computed: Vec<Option<(String, String, u64)>> = scan
        .files
        .par_iter()
        .map(|file| {
            let bytes = fs::read(&file.absolute_path).ok()?;
            Some((file.relative_path.clone(), sha256_hex(&bytes), file.size))
        })
        .collect();

    let mut seen = HashSet::new();
    let mut added = Vec::new();
    let mut modified = Vec::new();
    let mut unchanged_count = 0usize;

    for item in computed.into_iter().flatten() {
        let (path, hash, size) = item;
        seen.insert(path.clone());
        match req.baseline.get(&path) {
            None => added.push(ManifestDiffEntry { path, hash, size }),
            Some(old_hash) if old_hash == &hash => unchanged_count += 1,
            Some(_) => modified.push(ManifestDiffEntry { path, hash, size }),
        }
    }

    let mut deleted: Vec<String> = req
        .baseline
        .keys()
        .filter(|p| !seen.contains(*p))
        .cloned()
        .collect();
    added.sort_by(|a, b| a.path.cmp(&b.path));
    modified.sort_by(|a, b| a.path.cmp(&b.path));
    deleted.sort();

    Ok(DiffManifestResponse {
        root: scan.root,
        total_files: scan.files.len(),
        unchanged_count,
        added,
        modified,
        deleted,
    })
}
