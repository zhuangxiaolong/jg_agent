use rayon::prelude::*;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::OnceLock;

const MAX_BLOCK_CHARACTERS: usize = 3_600;
const MAX_DICT_RESULT_CHARS: usize = 24_000;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ManualLocator {
    Text {
        #[serde(rename = "lineStart", skip_serializing_if = "Option::is_none")]
        line_start: Option<usize>,
        #[serde(rename = "lineEnd", skip_serializing_if = "Option::is_none")]
        line_end: Option<usize>,
    },
    Docx {
        #[serde(rename = "lineStart", skip_serializing_if = "Option::is_none")]
        line_start: Option<usize>,
        #[serde(rename = "lineEnd", skip_serializing_if = "Option::is_none")]
        line_end: Option<usize>,
    },
    Html {
        #[serde(rename = "lineStart", skip_serializing_if = "Option::is_none")]
        line_start: Option<usize>,
        #[serde(rename = "lineEnd", skip_serializing_if = "Option::is_none")]
        line_end: Option<usize>,
    },
    Pdf {
        page: usize,
    },
    Xlsx {
        sheet: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        range: Option<String>,
    },
    Pptx {
        slide: usize,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedManualBlock {
    #[serde(rename = "type")]
    pub block_type: String,
    pub text: String,
    pub section_path: Vec<String>,
    pub locator: ManualLocator,
    pub order: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualParseRequest {
    pub content: String,
    pub extension: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualParseResponse {
    pub blocks: Vec<ParsedManualBlock>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheet_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slide_count: Option<usize>,
}

struct LineItem {
    text: String,
    line: usize,
}

struct SourceSection {
    locator: ManualLocator,
    lines: Vec<LineItem>,
}

fn heading_level(line: &str) -> Option<(usize, String)> {
    static MD_RE: OnceLock<Regex> = OnceLock::new();
    static CN_RE: OnceLock<Regex> = OnceLock::new();
    let trimmed = line.trim();
    let md_re = MD_RE.get_or_init(|| Regex::new(r"^(#{1,6})\s+(.+?)\s*#*\s*$").unwrap());
    if let Some(cap) = md_re.captures(trimmed) {
        return Some((cap[1].len(), cap[2].trim().to_string()));
    }
    let cn_re = CN_RE.get_or_init(|| {
        Regex::new(r"^(?:第[一二三四五六七八九十百\d]+[章节部分]|\d+(?:\.\d+){0,4}[.、\s]|[一二三四五六七八九十]+[、.])").unwrap()
    });
    if cn_re.is_match(trimmed) && trimmed.chars().count() <= 100 {
        return Some((1, trimmed.to_string()));
    }
    None
}

fn cell_range(lines: &[String]) -> Option<String> {
    static CELL_RE: OnceLock<Regex> = OnceLock::new();
    let re = CELL_RE.get_or_init(|| Regex::new(r"\b([A-Z]{1,3}[1-9]\d{0,6})\b").unwrap());
    let mut first: Option<String> = None;
    let mut last: Option<String> = None;
    for line in lines {
        for cap in re.captures_iter(line) {
            let v = cap[1].to_string();
            if first.is_none() {
                first = Some(v.clone());
            }
            last = Some(v);
        }
    }
    match (first, last) {
        (Some(f), Some(l)) if f == l => Some(f),
        (Some(f), Some(l)) => Some(format!("{}:{}", f, l)),
        _ => None,
    }
}

pub fn parse_manual_blocks(req: ManualParseRequest) -> ManualParseResponse {
    static MARKER_RE: OnceLock<Regex> = OnceLock::new();
    static SLIDE_NUM_RE: OnceLock<Regex> = OnceLock::new();
    static LIST_RE: OnceLock<Regex> = OnceLock::new();
    let marker_re = MARKER_RE.get_or_init(|| {
        Regex::new(r"^\[(?:第 (\d+) 页|工作表：([^\]]+)|幻灯片：([^\]]+)|演讲者备注：([^\]]+))\]$").unwrap()
    });
    let slide_num_re = SLIDE_NUM_RE.get_or_init(|| Regex::new(r"(?i)slide(\d+)").unwrap());
    let list_re = LIST_RE.get_or_init(|| {
        Regex::new(r"^(?:[-*+]\s+|\d+[.)、]\s*|[一二三四五六七八九十]+[、.])").unwrap()
    });

    let ext = req.extension.to_lowercase();
    let mut locator = if ext == ".html" || ext == ".htm" {
        ManualLocator::Html {
            line_start: None,
            line_end: None,
        }
    } else if ext == ".docx" {
        ManualLocator::Docx {
            line_start: None,
            line_end: None,
        }
    } else {
        ManualLocator::Text {
            line_start: None,
            line_end: None,
        }
    };

    let mut sections: Vec<SourceSection> = Vec::new();
    let mut current = SourceSection {
        locator: locator.clone(),
        lines: Vec::new(),
    };
    let mut last_slide: usize = 0;

    let flush_section = |curr: &mut SourceSection, secs: &mut Vec<SourceSection>, loc: &ManualLocator| {
        if curr.lines.iter().any(|l| !l.text.trim().is_empty()) {
            let old = std::mem::replace(
                curr,
                SourceSection {
                    locator: loc.clone(),
                    lines: Vec::new(),
                },
            );
            secs.push(old);
        } else {
            curr.locator = loc.clone();
            curr.lines.clear();
        }
    };

    for (idx, raw_line) in req.content.split('\n').enumerate() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let line_num = idx + 1;
        let trimmed = line.trim();
        if let Some(cap) = marker_re.captures(trimmed) {
            flush_section(&mut current, &mut sections, &locator);
            if let Some(p) = cap.get(1) {
                locator = ManualLocator::Pdf {
                    page: p.as_str().parse().unwrap_or(1),
                };
            } else if let Some(s) = cap.get(2) {
                locator = ManualLocator::Xlsx {
                    sheet: s.as_str().trim().to_string(),
                    range: None,
                };
            } else if let Some(sl) = cap.get(3) {
                let s = sl.as_str();
                last_slide = s
                    .parse::<usize>()
                    .ok()
                    .or_else(|| {
                        slide_num_re
                            .captures(s)
                            .and_then(|c| c[1].parse::<usize>().ok())
                    })
                    .unwrap_or_else(|| {
                        sections
                            .iter()
                            .filter(|sec| matches!(sec.locator, ManualLocator::Pptx { .. }))
                            .count()
                            + 1
                    });
                locator = ManualLocator::Pptx { slide: last_slide };
            } else if let Some(ns) = cap.get(4) {
                let s = ns.as_str();
                let notes_slide = s
                    .parse::<usize>()
                    .ok()
                    .or_else(|| {
                        slide_num_re
                            .captures(s)
                            .and_then(|c| c[1].parse::<usize>().ok())
                    })
                    .unwrap_or_else(|| {
                        if last_slide > 0 {
                            last_slide
                        } else {
                            sections
                                .iter()
                                .filter(|sec| matches!(sec.locator, ManualLocator::Pptx { .. }))
                                .count()
                                + 1
                        }
                    });
                locator = ManualLocator::Pptx { slide: notes_slide };
            }
            current = SourceSection {
                locator: locator.clone(),
                lines: Vec::new(),
            };
            continue;
        }
        current.lines.push(LineItem {
            text: line.to_string(),
            line: line_num,
        });
    }
    flush_section(&mut current, &mut sections, &locator);

    let mut blocks: Vec<ParsedManualBlock> = Vec::new();
    let mut heading_stack: Vec<String> = Vec::new();

    let push_block = |blocks: &mut Vec<ParsedManualBlock>,
                      btype: &str,
                      lines: &[LineItem],
                      loc: &ManualLocator,
                      section_path: &[String]| {
        let joined = lines
            .iter()
            .map(|l| l.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let text = joined.trim().to_string();
        if text.is_empty() {
            return;
        }
        let line_start = lines.first().map(|l| l.line);
        let line_end = lines.last().map(|l| l.line);
        let actual_locator = match loc {
            ManualLocator::Xlsx { sheet, .. } => {
                let texts: Vec<String> = lines.iter().map(|l| l.text.clone()).collect();
                ManualLocator::Xlsx {
                    sheet: sheet.clone(),
                    range: cell_range(&texts),
                }
            }
            ManualLocator::Text { .. } => ManualLocator::Text {
                line_start,
                line_end,
            },
            ManualLocator::Docx { .. } => ManualLocator::Docx {
                line_start,
                line_end,
            },
            ManualLocator::Html { .. } => ManualLocator::Html {
                line_start,
                line_end,
            },
            other => other.clone(),
        };
        blocks.push(ParsedManualBlock {
            block_type: btype.to_string(),
            text,
            section_path: section_path.to_vec(),
            locator: actual_locator,
            order: blocks.len(),
        });
    };

    for section in sections {
        let is_xlsx = matches!(section.locator, ManualLocator::Xlsx { .. });
        let is_pptx = matches!(section.locator, ManualLocator::Pptx { .. });
        if is_xlsx || is_pptx {
            heading_stack.clear();
        }
        let mut pending: Vec<LineItem> = Vec::new();
        let mut pending_len: usize = 0;
        let mut pending_type = if is_xlsx { "table" } else { "paragraph" };

        for line in section.lines {
            let trimmed = line.text.trim();
            if trimmed.is_empty() {
                if !pending.is_empty() {
                    pending.push(line);
                    pending_len += 1;
                }
                continue;
            }
            if let Some((level, title)) = heading_level(trimmed) {
                if !pending.is_empty() {
                    push_block(&mut blocks, pending_type, &pending, &section.locator, &heading_stack);
                    pending.clear();
                    pending_len = 0;
                }
                let keep = heading_stack.len().min(level.saturating_sub(1));
                heading_stack.truncate(keep);
                while heading_stack.len() < level.saturating_sub(1) {
                    heading_stack.push(String::new());
                }
                heading_stack.push(title.clone());
                let h_slice = &heading_stack[..heading_stack.len().min(level)];
                push_block(
                    &mut blocks,
                    "heading",
                    &[LineItem {
                        text: title,
                        line: line.line,
                    }],
                    &section.locator,
                    h_slice,
                );
                continue;
            }
            let tlen = trimmed.chars().count();
            if is_xlsx {
                if pending_len + tlen > MAX_BLOCK_CHARACTERS && !pending.is_empty() {
                    push_block(&mut blocks, pending_type, &pending, &section.locator, &heading_stack);
                    pending.clear();
                    pending_len = 0;
                }
                pending_type = "table";
                pending.push(LineItem {
                    text: trimmed.to_string(),
                    line: line.line,
                });
                pending_len += tlen + 1;
                continue;
            }
            let btype = if list_re.is_match(trimmed) {
                "list"
            } else {
                "paragraph"
            };
            if (pending_len + tlen > MAX_BLOCK_CHARACTERS || (!pending.is_empty() && btype != pending_type))
                && !pending.is_empty()
            {
                push_block(&mut blocks, pending_type, &pending, &section.locator, &heading_stack);
                pending.clear();
                pending_len = 0;
            }
            pending_type = btype;
            pending.push(LineItem {
                text: trimmed.to_string(),
                line: line.line,
            });
            pending_len += tlen + 1;
        }
        if !pending.is_empty() {
            push_block(&mut blocks, pending_type, &pending, &section.locator, &heading_stack);
        }
    }

    let mut page_count: Option<usize> = None;
    let mut slide_count: Option<usize> = None;
    let mut sheets: HashSet<String> = HashSet::new();
    for b in &blocks {
        match &b.locator {
            ManualLocator::Pdf { page } => {
                page_count = Some(page_count.map_or(*page, |m| m.max(*page)));
            }
            ManualLocator::Pptx { slide } => {
                slide_count = Some(slide_count.map_or(*slide, |m| m.max(*slide)));
            }
            ManualLocator::Xlsx { sheet, .. } => {
                sheets.insert(sheet.clone());
            }
            _ => {}
        }
    }

    ManualParseResponse {
        blocks,
        page_count,
        sheet_count: if sheets.is_empty() {
            None
        } else {
            Some(sheets.len())
        },
        slide_count,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryDocInput {
    pub id: String,
    pub name: String,
    pub system: String,
    pub digest: String,
    pub content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionarySearchRequest {
    pub query: String,
    pub offset: usize,
    pub limit: usize,
    pub documents: Vec<DictionaryDocInput>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryMatch {
    pub document_id: String,
    pub name: String,
    pub system: String,
    pub digest: String,
    pub line: usize,
    pub offset: usize,
    pub excerpt: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionarySearchResponse {
    pub query: String,
    pub total_matches: usize,
    pub matches: Vec<DictionaryMatch>,
    pub next_offset: Option<usize>,
}

struct ScoredMatch {
    score: usize,
    item: DictionaryMatch,
}

pub fn search_dictionary(req: DictionarySearchRequest) -> DictionarySearchResponse {
    let query_trimmed = req.query.trim();
    let query_lower = query_trimmed.to_lowercase();
    let mut seen_terms = HashSet::new();
    let mut terms = Vec::new();
    for t in query_lower.split_whitespace() {
        if seen_terms.insert(t.to_string()) {
            terms.push(t.to_string());
        }
    }

    let mut all_matches: Vec<ScoredMatch> = req
        .documents
        .par_iter()
        .flat_map(|doc| {
            let mut doc_matches = Vec::new();
            let mut char_offset: usize = 0;
            for (idx, text) in doc.content.split('\n').enumerate() {
                let line_len_chars = text.chars().count();
                let lower = text.to_lowercase();
                let mut matched_count = 0usize;
                let mut first_char_idx = usize::MAX;
                for term in &terms {
                    if let Some(byte_pos) = lower.find(term.as_str()) {
                        matched_count += 1;
                        let char_pos = lower[..byte_pos].chars().count();
                        if char_pos < first_char_idx {
                            first_char_idx = char_pos;
                        }
                    }
                }
                if matched_count > 0 {
                    let start_char = first_char_idx.saturating_sub(120);
                    let chars: Vec<char> = text.chars().collect();
                    let end_char = (start_char + 700).min(chars.len());
                    let mut excerpt = String::new();
                    if start_char > 0 {
                        excerpt.push('…');
                    }
                    excerpt.extend(chars[start_char..end_char].iter());
                    if chars.len() > start_char + 700 {
                        excerpt.push('…');
                    }
                    let exact_bonus = if lower.contains(&query_lower) { 100 } else { 0 };
                    doc_matches.push(ScoredMatch {
                        score: exact_bonus + matched_count,
                        item: DictionaryMatch {
                            document_id: doc.id.clone(),
                            name: doc.name.clone(),
                            system: doc.system.clone(),
                            digest: doc.digest.clone(),
                            line: idx + 1,
                            offset: char_offset + start_char,
                            excerpt,
                        },
                    });
                }
                char_offset += line_len_chars + 1;
            }
            doc_matches
        })
        .collect();

    all_matches.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.item.document_id.cmp(&b.item.document_id))
            .then_with(|| a.item.line.cmp(&b.item.line))
    });

    let total_matches = all_matches.len();
    let offset = req.offset;
    let limit = req.limit;
    let mut selected: Vec<DictionaryMatch> = all_matches
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|s| s.item)
        .collect();

    let mut next_offset = if offset + selected.len() < total_matches {
        Some(offset + selected.len())
    } else {
        None
    };

    while !selected.is_empty() {
        let candidate = DictionarySearchResponse {
            query: req.query.clone(),
            total_matches,
            matches: Vec::new(),
            next_offset,
        };
        let approx = serde_json::to_string(&selected).map(|s| s.len()).unwrap_or(0)
            + serde_json::to_string(&candidate).map(|s| s.len()).unwrap_or(0);
        if approx <= MAX_DICT_RESULT_CHARS {
            break;
        }
        selected.pop();
        next_offset = Some(offset + selected.len());
    }

    DictionarySearchResponse {
        query: req.query,
        total_matches,
        matches: selected,
        next_offset,
    }
}
