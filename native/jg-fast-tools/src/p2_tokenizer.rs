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

pub fn tokenize_for_fts(text: &str, max_tokens: usize) -> String {
    if text.is_empty() {
        return String::new();
    }
    let normalized: String = text.nfkc().collect();
    let mut seen = HashSet::new();
    let mut tokens = Vec::new();

    for m in chunk_re().find_iter(&normalized) {
        if tokens.len() >= max_tokens {
            break;
        }
        let chunk = m.as_str();
        if is_all_han(chunk) {
            let chars: Vec<char> = chunk.chars().collect();
            if chars.len() == 1 {
                if seen.insert(chunk.to_string()) {
                    tokens.push(chunk.to_string());
                }
                continue;
            }
            let limit = chars.len().min(240);
            for i in 0..limit {
                if tokens.len() >= max_tokens {
                    break;
                }
                if i + 2 <= limit {
                    let bi: String = chars[i..i + 2].iter().collect();
                    if !is_stop_word(&bi) && seen.insert(bi.clone()) {
                        tokens.push(bi);
                    }
                }
                if tokens.len() >= max_tokens {
                    break;
                }
                if i + 3 <= limit {
                    let tri: String = chars[i..i + 3].iter().collect();
                    if !is_stop_word(&tri) && seen.insert(tri.clone()) {
                        tokens.push(tri);
                    }
                }
            }
            if chars.len() <= 12 && !is_stop_word(chunk) && seen.insert(chunk.to_string()) {
                tokens.push(chunk.to_string());
            }
        } else {
            for tok in split_identifier_tokens(chunk) {
                if tokens.len() >= max_tokens {
                    break;
                }
                if seen.insert(tok.clone()) {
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
        let vlen = value.chars().count();
        if vlen < 2 || is_stop_word(&value) {
            continue;
        }
        if vlen <= 64 {
            push(value.clone());
        }
        if is_all_han(&value) {
            let chars: Vec<char> = value.chars().collect();
            let limit = chars.len().min(160);
            for idx in 0..limit {
                for width in [2usize, 3, 4] {
                    if idx + width <= chars.len() {
                        let term: String = chars[idx..idx + width].iter().collect();
                        if !is_stop_word(&term) {
                            push(term);
                        }
                    }
                }
            }
        } else {
            for part in split_identifier_tokens(raw) {
                if part.chars().count() >= 2 && !is_stop_word(&part) {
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
        if token.chars().count() < 2 || is_stop_word(token) {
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
