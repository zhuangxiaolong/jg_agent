use crate::p1_scanner::{scan_repository, ScanRequest};
use crate::p2_tokenizer::tokenize_for_fts;
use memmap2::Mmap;
use quick_xml::events::Event;
use quick_xml::Reader;
use rayon::prelude::*;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::Path;
use zip::ZipArchive;

// ============================================================
// v3-2a: 基于 memmap2 的超大日志文件零拷贝检索 (search-log-mmap)
// ============================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchLogMmapRequest {
    pub file_path: String,
    pub pattern: String,
    #[serde(default)]
    pub is_regex: bool,
    #[serde(default = "default_true")]
    pub case_sensitive: bool,
    pub max_results: Option<usize>,
    pub max_snippet_chars: Option<usize>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogHit {
    pub line: usize,
    pub byte_offset: u64,
    pub snippet: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchLogMmapResponse {
    pub file_path: String,
    pub file_size: u64,
    pub total_lines: usize,
    pub total_hits: usize,
    pub truncated: bool,
    pub hits: Vec<LogHit>,
}

pub fn search_log_mmap(req: SearchLogMmapRequest) -> Result<SearchLogMmapResponse, String> {
    if req.pattern.is_empty() {
        return Err("日志检索关键词不能为空".to_string());
    }
    let expr = if req.is_regex {
        req.pattern.clone()
    } else {
        regex::escape(&req.pattern)
    };
    let re = RegexBuilder::new(&expr)
        .case_insensitive(!req.case_sensitive)
        .build()
        .map_err(|e| format!("无效正则: {}", e))?;

    let max_results = req.max_results.unwrap_or(200).clamp(1, 5000);
    let max_snippet = req.max_snippet_chars.unwrap_or(300).clamp(40, 2000);

    let file = File::open(&req.file_path).map_err(|e| format!("无法打开日志文件: {}", e))?;
    let file_size = file
        .metadata()
        .map_err(|e| format!("无法读取日志文件信息: {}", e))?
        .len();
    if file_size == 0 {
        return Ok(SearchLogMmapResponse {
            file_path: req.file_path,
            file_size: 0,
            total_lines: 0,
            total_hits: 0,
            truncated: false,
            hits: Vec::new(),
        });
    }

    // SAFETY: 只读映射，用于只读日志检索。
    let mmap = unsafe { Mmap::map(&file) }.map_err(|e| format!("mmap 映射失败: {}", e))?;
    let data = &mmap[..];

    let mut hits = Vec::new();
    let mut total_hits = 0usize;
    let mut total_lines = 0usize;
    let mut pos = 0usize;

    while pos < data.len() {
        let rest = &data[pos..];
        let end = rest
            .iter()
            .position(|&b| b == b'\n')
            .map(|i| pos + i)
            .unwrap_or(data.len());
        let line_bytes = if end > pos && data[end - 1] == b'\r' {
            &data[pos..end - 1]
        } else {
            &data[pos..end]
        };
        total_lines += 1;
        let line_str = String::from_utf8_lossy(line_bytes);
        if re.is_match(&line_str) {
            total_hits += 1;
            if hits.len() < max_results {
                let trimmed = line_str.trim();
                let snippet = if trimmed.chars().count() > max_snippet {
                    let s: String = trimmed.chars().take(max_snippet).collect();
                    format!("{}…", s)
                } else {
                    trimmed.to_string()
                };
                hits.push(LogHit {
                    line: total_lines,
                    byte_offset: pos as u64,
                    snippet,
                });
            }
        }
        pos = if end < data.len() { end + 1 } else { data.len() };
    }

    let truncated = total_hits > max_results;
    Ok(SearchLogMmapResponse {
        file_path: req.file_path,
        file_size,
        total_lines,
        total_hits,
        truncated,
        hits,
    })
}

// ============================================================
// v3-2b: 流式 Office (.xlsx / .docx / .pptx) 文本提取 (parse-office-stream)
// ============================================================

const MAX_XML_ENTRY_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseOfficeRequest {
    pub file_path: String,
    pub max_chars: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseOfficeResponse {
    pub file_path: String,
    pub kind: String,
    pub sections: usize,
    pub extracted_chars: usize,
    pub truncated: bool,
    pub text: String,
}

fn read_zip_xml_safe(archive: &mut ZipArchive<BufReader<File>>, name: &str) -> Result<String, String> {
    let entry = archive
        .by_name(name)
        .map_err(|_| format!("缺失 ZIP 条目: {}", name))?;
    if entry.size() > MAX_XML_ENTRY_BYTES {
        return Err(format!("XML 条目超过安全上限: {}", name));
    }
    let mut buf = Vec::with_capacity(entry.size().min(1024 * 1024) as usize);
    entry
        .take(MAX_XML_ENTRY_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取 {} 失败: {}", name, e))?;
    if buf.len() as u64 > MAX_XML_ENTRY_BYTES {
        return Err(format!("XML 解压后超过安全上限: {}", name));
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn extract_xml_text_stream(xml: &str, text_tags: &[&[u8]], break_tags: &[&[u8]], out: &mut String, max_chars: usize) -> bool {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    let mut buf = Vec::new();
    let mut in_text = false;
    let mut truncated = false;
    let mut current_len = out.chars().count();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = e.local_name();
                if text_tags.iter().any(|t| *t == name.as_ref()) {
                    in_text = true;
                }
            }
            Ok(Event::End(e)) => {
                let name = e.local_name();
                if text_tags.iter().any(|t| *t == name.as_ref()) {
                    in_text = false;
                } else if break_tags.iter().any(|t| *t == name.as_ref()) && !out.ends_with('\n') {
                    out.push('\n');
                    current_len += 1;
                }
            }
            Ok(Event::Text(e)) if in_text => {
                if let Ok(t) = e.decode() {
                    let t_len = t.chars().count();
                    if current_len + t_len > max_chars {
                        let remain = max_chars.saturating_sub(current_len);
                        out.extend(t.chars().take(remain));
                        truncated = true;
                        break;
                    }
                    out.push_str(&t);
                    current_len += t_len;
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    truncated
}

fn parse_xlsx_stream(archive: &mut ZipArchive<BufReader<File>>, max_chars: usize) -> Result<(usize, String, bool), String> {
    // 1. 解析 sharedStrings.xml（若存在）
    let mut shared_strings: Vec<String> = Vec::new();
    if let Ok(ss_xml) = read_zip_xml_safe(archive, "xl/sharedStrings.xml") {
        let mut reader = Reader::from_str(&ss_xml);
        let mut buf = Vec::new();
        let mut in_si = false;
        let mut in_t = false;
        let mut current = String::new();
        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(e)) => match e.local_name().as_ref() {
                    b"si" => {
                        in_si = true;
                        current.clear();
                    }
                    b"t" if in_si => in_t = true,
                    _ => {}
                },
                Ok(Event::End(e)) => match e.local_name().as_ref() {
                    b"t" => in_t = false,
                    b"si" => {
                        in_si = false;
                        shared_strings.push(std::mem::take(&mut current));
                    }
                    _ => {}
                },
                Ok(Event::Text(e)) if in_t => {
                    if let Ok(t) = e.decode() {
                        current.push_str(&t);
                    }
                }
                Ok(Event::Eof) => break,
                Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
    }

    // 2. 枚举工作表 XML
    let mut sheets: Vec<String> = (0..archive.len())
        .filter_map(|i| {
            archive
                .by_index(i)
                .ok()
                .map(|f| f.name().to_string())
                .filter(|n| n.starts_with("xl/worksheets/sheet") && n.ends_with(".xml"))
        })
        .collect();
    sheets.sort();

    let mut out = String::new();
    let mut total_chars = 0usize;
    let mut truncated = false;

    for sheet_name in &sheets {
        if truncated {
            break;
        }
        let header = format!("[工作表：{}]\n", sheet_name.replace("xl/worksheets/", ""));
        out.push_str(&header);
        total_chars += header.chars().count();

        let xml = read_zip_xml_safe(archive, sheet_name)?;
        let mut reader = Reader::from_str(&xml);
        let mut buf = Vec::new();
        let mut in_v = false;
        let mut in_is_t = false;
        let mut is_shared = false;
        let mut cell_ref = String::new();
        let mut cell_val = String::new();
        let mut row_cells: Vec<String> = Vec::new();

        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(e)) => match e.local_name().as_ref() {
                    b"row" => row_cells.clear(),
                    b"c" => {
                        is_shared = false;
                        cell_ref.clear();
                        cell_val.clear();
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == b"t" && attr.value.as_ref() == b"s" {
                                is_shared = true;
                            } else if attr.key.as_ref() == b"r" {
                                cell_ref = String::from_utf8_lossy(&attr.value).into_owned();
                            }
                        }
                    }
                    b"v" => in_v = true,
                    b"t" => in_is_t = true,
                    _ => {}
                },
                Ok(Event::Text(e)) if in_v || in_is_t => {
                    if let Ok(t) = e.decode() {
                        cell_val.push_str(&t);
                    }
                }
                Ok(Event::End(e)) => match e.local_name().as_ref() {
                    b"v" => in_v = false,
                    b"t" => in_is_t = false,
                    b"c" => {
                        let resolved = if is_shared {
                            cell_val
                                .trim()
                                .parse::<usize>()
                                .ok()
                                .and_then(|i| shared_strings.get(i))
                                .cloned()
                                .unwrap_or_else(|| cell_val.clone())
                        } else {
                            cell_val.clone()
                        };
                        let trimmed = resolved.trim();
                        if !trimmed.is_empty() {
                            if cell_ref.is_empty() {
                                row_cells.push(trimmed.to_string());
                            } else {
                                row_cells.push(format!("{}: {}", cell_ref, trimmed));
                            }
                        }
                    }
                    b"row" => {
                        if !row_cells.is_empty() {
                            let line = format!("{}\n", row_cells.join(" | "));
                            let line_len = line.chars().count();
                            if total_chars + line_len > max_chars {
                                let remain = max_chars.saturating_sub(total_chars);
                                out.extend(line.chars().take(remain));
                                truncated = true;
                                break;
                            }
                            out.push_str(&line);
                            total_chars += line_len;
                        }
                    }
                    _ => {}
                },
                Ok(Event::Eof) => break,
                Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
    }

    Ok((sheets.len(), out, truncated))
}

pub fn parse_office_stream(req: ParseOfficeRequest) -> Result<ParseOfficeResponse, String> {
    let ext = Path::new(&req.file_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .unwrap_or_default();
    let max_chars = req.max_chars.unwrap_or(2_000_000).clamp(1000, 10_000_000);

    let file = File::open(&req.file_path).map_err(|e| format!("无法打开 Office 文件: {}", e))?;
    let mut archive = ZipArchive::new(BufReader::new(file))
        .map_err(|e| format!("无法解析 ZIP 容器: {}", e))?;

    match ext.as_str() {
        "xlsx" => {
            let (sections, text, truncated) = parse_xlsx_stream(&mut archive, max_chars)?;
            let extracted_chars = text.chars().count();
            Ok(ParseOfficeResponse {
                file_path: req.file_path,
                kind: "xlsx".to_string(),
                sections,
                extracted_chars,
                truncated,
                text,
            })
        }
        "docx" => {
            let xml = read_zip_xml_safe(&mut archive, "word/document.xml")?;
            let mut text = String::new();
            let truncated = extract_xml_text_stream(&xml, &[b"t"], &[b"p", b"tr"], &mut text, max_chars);
            let extracted_chars = text.chars().count();
            Ok(ParseOfficeResponse {
                file_path: req.file_path,
                kind: "docx".to_string(),
                sections: 1,
                extracted_chars,
                truncated,
                text,
            })
        }
        "pptx" => {
            let mut slides: Vec<String> = (0..archive.len())
                .filter_map(|i| {
                    archive
                        .by_index(i)
                        .ok()
                        .map(|f| f.name().to_string())
                        .filter(|n| n.starts_with("ppt/slides/slide") && n.ends_with(".xml"))
                })
                .collect();
            slides.sort();
            let mut text = String::new();
            let mut truncated = false;
            for slide in &slides {
                if truncated {
                    break;
                }
                let marker = format!("[幻灯片：{}]\n", slide.replace("ppt/slides/", ""));
                text.push_str(&marker);
                let xml = read_zip_xml_safe(&mut archive, slide)?;
                truncated = extract_xml_text_stream(&xml, &[b"t"], &[b"p"], &mut text, max_chars);
            }
            let extracted_chars = text.chars().count();
            Ok(ParseOfficeResponse {
                file_path: req.file_path,
                kind: "pptx".to_string(),
                sections: slides.len(),
                extracted_chars,
                truncated,
                text,
            })
        }
        _ => Err(format!("不支持的 Office 流式格式: .{}", ext)),
    }
}

// ============================================================
// v3-3: 持久化倒排索引引擎 (index-build / index-query)
// ============================================================

#[derive(Debug, Serialize, Deserialize)]
struct PersistedInvertedIndex {
    version: u32,
    root: String,
    docs: Vec<String>,
    postings: HashMap<String, Vec<u32>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexBuildRequest {
    pub root_path: String,
    pub index_path: String,
    pub max_files: Option<usize>,
    pub max_file_bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexBuildResponse {
    pub index_path: String,
    pub doc_count: usize,
    pub term_count: usize,
    pub index_bytes: u64,
}

pub fn build_inverted_index(req: IndexBuildRequest) -> Result<IndexBuildResponse, String> {
    let scan = scan_repository(ScanRequest {
        root_path: req.root_path,
        max_files: req.max_files.or(Some(10_000)),
        max_file_bytes: req.max_file_bytes.or(Some(512 * 1024)),
    })?;

    let per_doc_tokens: Vec<(String, Vec<String>)> = scan
        .files
        .par_iter()
        .filter_map(|file| {
            let bytes = fs::read(&file.absolute_path).ok()?;
            if bytes.iter().take(1024).any(|b| *b == 0) {
                return None;
            }
            let content = String::from_utf8_lossy(&bytes);
            let combined = format!("{} {}", file.relative_path, content);
            let toks: Vec<String> = tokenize_for_fts(&combined, 1200)
                .split_whitespace()
                .map(|s| s.to_string())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            Some((file.relative_path.clone(), toks))
        })
        .collect();

    let mut docs = Vec::with_capacity(per_doc_tokens.len());
    let mut postings: HashMap<String, Vec<u32>> = HashMap::new();
    for (doc_path, tokens) in per_doc_tokens {
        let doc_id = docs.len() as u32;
        docs.push(doc_path);
        for tok in tokens {
            postings.entry(tok).or_default().push(doc_id);
        }
    }

    let doc_count = docs.len();
    let term_count = postings.len();
    let index = PersistedInvertedIndex {
        version: 1,
        root: scan.root,
        docs,
        postings,
    };
    let encoded = bincode::serialize(&index).map_err(|e| format!("索引序列化失败: {}", e))?;
    if let Some(parent) = Path::new(&req.index_path).parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::write(&req.index_path, &encoded).map_err(|e| format!("写入索引失败: {}", e))?;

    Ok(IndexBuildResponse {
        index_path: req.index_path,
        doc_count,
        term_count,
        index_bytes: encoded.len() as u64,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexQueryRequest {
    pub index_path: String,
    pub query: String,
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexQueryHit {
    pub path: String,
    pub score: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexQueryResponse {
    pub query: String,
    pub total_hits: usize,
    pub hits: Vec<IndexQueryHit>,
}

pub fn query_inverted_index(req: IndexQueryRequest) -> Result<IndexQueryResponse, String> {
    let bytes = fs::read(&req.index_path).map_err(|e| format!("无法读取索引文件: {}", e))?;
    let index: PersistedInvertedIndex =
        bincode::deserialize(&bytes).map_err(|e| format!("索引损坏: {}", e))?;
    let terms: Vec<String> = tokenize_for_fts(&req.query, 32)
        .split_whitespace()
        .map(|s| s.to_string())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let limit = req.limit.unwrap_or(20).clamp(1, 200);

    let mut scores: HashMap<u32, usize> = HashMap::new();
    for term in &terms {
        if let Some(doc_ids) = index.postings.get(term) {
            for &id in doc_ids {
                *scores.entry(id).or_insert(0) += 1;
            }
        }
    }

    let mut ranked: Vec<(u32, usize)> = scores.into_iter().collect();
    ranked.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| index.docs[a.0 as usize].cmp(&index.docs[b.0 as usize]))
    });
    let total_hits = ranked.len();
    let hits = ranked
        .into_iter()
        .take(limit)
        .map(|(doc_id, score)| IndexQueryHit {
            path: index.docs[doc_id as usize].clone(),
            score,
        })
        .collect();

    Ok(IndexQueryResponse {
        query: req.query,
        total_hits,
        hits,
    })
}
