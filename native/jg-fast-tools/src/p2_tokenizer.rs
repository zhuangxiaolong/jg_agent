use regex::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;

fn is_stop_word(word: &str) -> bool {
    matches!(
        word,
        "请问"
            | "怎么"
            | "如何"
            | "一下"
            | "我们"
            | "这个"
            | "需要"
            | "问题"
            | "的"
            | "工具"
            | "功能"
            | "继续"
            | "工作"
            | "搜索"
            | "有没有"
            | "没有"
            | "类似"
            | "市场"
            | "竞品"
            | "优化"
            | "优化点"
            | "建议"
            | "方案"
            | "看看"
            | "帮我"
            | "帮忙"
            | "可以"
            | "什么"
            | "哪些"
            | "哪里"
            | "支持"
            | "实现"
            | "进行"
            | "使用"
            | "查看"
            | "显示"
            | "处理"
            | "相关"
            | "对应"
            | "目前"
            | "现在"
            | "输出"
            | "生成"
            | "文档"
            | "总结"
            | "整理"
            | "分析"
            | "对比"
            | "调研"
            | "报告"
            | "内容"
            | "信息"
            | "the"
            | "and"
            | "how"
            | "what"
            | "for"
            | "with"
            | "from"
            | "that"
            | "this"
    )
}

fn is_weak_bigram_edge(c: char) -> bool {
    matches!(
        c,
        '的' | '了' | '吗' | '呢' | '吧' | '啊' | '呀' | '哦' | '着' | '得' | '地' | '之' | '其' | '该' | '某'
    )
}

fn chinese_stop_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        let words = [
            "优化点", "有没有", "请问", "怎么", "如何", "一下", "我们", "这个", "需要", "问题",
            "工具", "功能", "继续", "工作", "搜索", "没有", "类似", "市场", "竞品", "优化",
            "建议", "方案", "看看", "帮我", "帮忙", "可以", "什么", "哪些", "哪里", "支持",
            "实现", "进行", "使用", "查看", "显示", "处理", "相关", "对应", "目前", "现在",
            "输出", "生成", "文档", "总结", "整理", "分析", "对比", "调研", "报告", "内容",
            "信息",
        ];
        Regex::new(&words.join("|")).unwrap()
    })
}

fn strip_chinese_stop_words(chunk: &str) -> Vec<String> {
    chinese_stop_re()
        .replace_all(chunk, " ")
        .split_whitespace()
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

fn is_noise_term(term: &str) -> bool {
    let normalized = normalize_text(term);
    let trimmed = normalized.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() < 2 {
        return true;
    }
    if is_stop_word(trimmed) {
        return true;
    }
    if chars.len() == 2 && is_all_han(trimmed) && (is_weak_bigram_edge(chars[0]) || is_weak_bigram_edge(chars[1])) {
        return true;
    }
    false
}

pub fn normalize_text(value: &str) -> String {
    value.nfkc().collect::<String>().to_lowercase()
}

fn chunk_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[A-Za-z0-9_$][A-Za-z0-9_.$:-]*|\p{Han}+").unwrap())
}

fn is_all_han(s: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\p{Han}+$").unwrap())
        .is_match(s)
}

fn camel_1_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"([a-z0-9])([A-Z])").unwrap())
}

fn camel_2_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"([A-Z]+)([A-Z][a-z])").unwrap())
}

fn non_id_part_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[^a-z0-9$]+").unwrap())
}

fn delim_part_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[.:_-]+").unwrap())
}

fn fts_special_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"["*+\-():^~{}\[\]\\/]"#).unwrap())
}

pub fn split_identifier_tokens(raw: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut push = |tok: &str| {
        if !tok.is_empty() && seen.insert(tok.to_string()) {
            out.push(tok.to_string());
        }
    };

    let lower = normalize_text(raw);
    let lower_len = lower.chars().count();
    if (2..=80).contains(&lower_len) && !is_stop_word(&lower) {
        push(&lower);
    }

    let c1 = camel_1_re().replace_all(raw, "$1 $2");
    let c2 = camel_2_re().replace_all(&c1, "$1 $2");
    let c_norm = normalize_text(&c2);
    for part in non_id_part_re().split(&c_norm) {
        let len = part.chars().count();
        if (2..=64).contains(&len) && !is_stop_word(part) {
            push(part);
        }
    }
    for part in delim_part_re().split(&lower) {
        let len = part.chars().count();
        if (2..=64).contains(&len) && !is_stop_word(part) {
            push(part);
        }
    }
    out
}

fn is_weak_han_bigram(c0: char, c1: char) -> bool {
    is_weak_bigram_edge(c0) || is_weak_bigram_edge(c1)
}

fn is_han_noise_slice(chars: &[char]) -> bool {
    if chars.len() < 2 {
        return true;
    }
    if chars.len() == 2 && is_weak_han_bigram(chars[0], chars[1]) {
        return true;
    }
    false
}

pub fn tokenize_for_fts(text: &str, max_tokens: usize) -> String {
    if text.is_empty() {
        return String::new();
    }
    let normalized: String = text.nfkc().collect();
    let mut seen: HashSet<String> = HashSet::with_capacity(max_tokens.min(1024));
    let mut tokens: Vec<String> = Vec::with_capacity(max_tokens.min(1024));
    let mut tmp = String::with_capacity(32);

    for m in chunk_re().find_iter(&normalized) {
        if tokens.len() >= max_tokens {
            break;
        }
        let chunk = m.as_str();
        if chunk.bytes().next().map(|b| b >= 0x80).unwrap_or(false) && is_all_han(chunk) {
            for segment in chinese_stop_re().replace_all(chunk, " ").split_whitespace() {
                if tokens.len() >= max_tokens {
                    break;
                }
                let chars: Vec<char> = segment.chars().collect();
                if chars.len() < 2 {
                    continue;
                }
                let limit = chars.len().min(240);
                for i in 0..limit {
                    if tokens.len() >= max_tokens {
                        break;
                    }
                    if i + 2 <= limit && !is_han_noise_slice(&chars[i..i + 2]) {
                        tmp.clear();
                        tmp.push(chars[i]);
                        tmp.push(chars[i + 1]);
                        if !is_stop_word(&tmp) && !seen.contains(&tmp) {
                            let s = tmp.clone();
                            seen.insert(s.clone());
                            tokens.push(s);
                        }
                    }
                    if tokens.len() >= max_tokens {
                        break;
                    }
                    if i + 3 <= limit {
                        tmp.clear();
                        tmp.push(chars[i]);
                        tmp.push(chars[i + 1]);
                        tmp.push(chars[i + 2]);
                        if !is_stop_word(&tmp) && !seen.contains(&tmp) {
                            let s = tmp.clone();
                            seen.insert(s.clone());
                            tokens.push(s);
                        }
                    }
                }
                if tokens.len() < max_tokens && chars.len() <= 12 && !is_han_noise_slice(&chars) && !is_stop_word(segment) && !seen.contains(segment) {
                    let s = segment.to_string();
                    seen.insert(s.clone());
                    tokens.push(s);
                }
            }
        } else {
            for tok in split_identifier_tokens(chunk) {
                if tokens.len() >= max_tokens {
                    break;
                }
                if !seen.contains(&tok) {
                    seen.insert(tok.clone());
                    tokens.push(tok);
                }
            }
        }
    }
    tokens.join(" ")
}

pub fn extract_exact_symbols(text: &str, max_symbols: usize) -> String {
    if text.is_empty() {
        return String::new();
    }
    static SYM_RE: OnceLock<Regex> = OnceLock::new();
    static TWO_UPPER_RE: OnceLock<Regex> = OnceLock::new();
    let sym_re = SYM_RE.get_or_init(|| Regex::new(r"[A-Za-z_][A-Za-z0-9_.-]{1,80}").unwrap());
    let two_upper = TWO_UPPER_RE.get_or_init(|| Regex::new(r"[A-Z]{2,}").unwrap());

    let normalized: String = text.nfkc().collect();
    let mut seen = HashSet::new();
    let mut symbols = Vec::new();
    for m in sym_re.find_iter(&normalized) {
        if symbols.len() >= max_symbols {
            break;
        }
        let s = m.as_str();
        let has_punct = s.contains('_') || s.contains('.') || s.contains('-');
        let has_lower = s.bytes().any(|b| b.is_ascii_lowercase());
        let has_upper = s.bytes().any(|b| b.is_ascii_uppercase());
        let has_digit = s.bytes().any(|b| b.is_ascii_digit());
        if !(has_punct || (has_lower && has_upper) || two_upper.is_match(s) || has_digit) {
            continue;
        }
        let lower = s.to_lowercase();
        if !is_stop_word(&lower) && seen.insert(lower.clone()) {
            symbols.push(lower);
        }
    }
    symbols.join(" ")
}

pub fn context_terms(text: &str) -> Vec<String> {
    let normalized: String = text.nfkc().collect();
    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    let mut push = |t: String| {
        if seen.insert(t.clone()) {
            terms.push(t);
        }
    };

    for m in chunk_re().find_iter(&normalized) {
        let raw = m.as_str();
        let value = raw.to_lowercase();
        if is_all_han(&value) {
            for segment in strip_chinese_stop_words(&value) {
                if is_noise_term(&segment) {
                    continue;
                }
                let chars: Vec<char> = segment.chars().collect();
                if chars.len() <= 64 {
                    push(segment.clone());
                }
                let limit = chars.len().min(160);
                for idx in 0..limit {
                    for width in [2usize, 3, 4] {
                        if idx + width <= chars.len() {
                            let term: String = chars[idx..idx + width].iter().collect();
                            if !is_noise_term(&term) {
                                push(term);
                            }
                        }
                    }
                }
            }
        } else {
            if is_noise_term(&value) {
                continue;
            }
            if value.chars().count() <= 64 {
                push(value.clone());
            }
            for part in split_identifier_tokens(raw) {
                if !is_noise_term(&part) {
                    push(part);
                }
            }
        }
    }
    terms.truncate(120);
    terms
}

pub fn build_fts_query(query: &str, max_terms: usize) -> String {
    let tokenized = tokenize_for_fts(query, 120);
    let mut seen = HashSet::new();
    let mut unique = Vec::new();
    for raw in tokenized.split_whitespace() {
        let cleaned = fts_special_re().replace_all(raw, "");
        let token = cleaned.trim();
        if is_noise_term(token) {
            continue;
        }
        if seen.insert(token.to_string()) {
            unique.push(format!("\"{}\"", token.replace('"', "")));
            if unique.len() >= max_terms {
                break;
            }
        }
    }
    unique.join(" OR ")
}
