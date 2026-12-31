use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

const EXCLUDED_DIRS: &[&str] = &[
    ".git", ".codex", "node_modules", "vendor", "bin", "obj", "dist", "build", "release",
    "coverage", ".next", ".nuxt", ".cache", "target", ".vs", ".idea", ".turbo", ".ssh", ".aws",
    ".azure", ".gnupg",
];

const TEXT_EXTS: &[&str] = &[
    ".cs", ".csproj", ".fs", ".fsproj", ".vb", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".json", ".md", ".sql", ".xml", ".yaml", ".yml", ".vue", ".py", ".java", ".kt", ".go", ".rs",
    ".sln",
];

fn sensitive_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(^|[._-])(secret|secrets|credential|credentials|password|passwd|token|apikey|api-key|private-key)([._-]|$)").unwrap()
    })
}

fn sensitive_config_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|web\.config|appsettings(?:\..*)?\.json)$").unwrap()
    })
}

fn excluded_set() -> HashSet<&'static str> {
    EXCLUDED_DIRS.iter().copied().collect()
}

fn ext_set() -> HashSet<&'static str> {
    TEXT_EXTS.iter().copied().collect()
}

pub fn normalize_relative_path(value: &str) -> String {
    let s = value.replace('\\', "/");
    s.strip_prefix("./").unwrap_or(&s).to_string()
}

pub fn is_safe_index_path(relative_path: &str) -> bool {
    let normalized = normalize_relative_path(relative_path);
    if normalized.is_empty()
        || normalized.starts_with('/')
        || normalized.chars().any(|c| c == ':' || (c as u32) <= 0x1f)
    {
        return false;
    }
    let excluded = excluded_set();
    let parts: Vec<&str> = normalized.split('/').collect();
    if parts.iter().any(|p| p.is_empty() || *p == "." || *p == ".." || *p == ".git") {
        return false;
    }
    if parts.iter().any(|p| excluded.contains(p.to_lowercase().as_str())) {
        return false;
    }
    let name = parts.last().copied().unwrap_or("");
    if sensitive_name_re().is_match(name)
        || sensitive_config_re().is_match(name)
        || name.ends_with(".pem")
        || name.ends_with(".p12")
        || name.ends_with(".pfx")
    {
        return false;
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_lowercase()))
        .unwrap_or_default();
    ext_set().contains(ext.as_str())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanRequest {
    pub root_path: String,
    pub max_files: Option<usize>,
    pub max_file_bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedFileMeta {
    pub relative_path: String,
    pub absolute_path: String,
    pub size: u64,
    pub mtime_ms: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedFile {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResponse {
    pub root: String,
    pub files: Vec<ScannedFileMeta>,
    pub skipped: Vec<SkippedFile>,
}

fn checked_root(requested: &str) -> Result<PathBuf, String> {
    let absolute = fs::canonicalize(requested)
        .map_err(|_| "索引根目录不存在或无法访问".to_string())?;
    // Strip Windows verbatim prefix for clean JS path comparisons if possible.
    let raw = PathBuf::from(requested);
    let abs = if raw.is_absolute() {
        raw
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(raw)
    };
    let mut cursor = PathBuf::new();
    for comp in abs.components() {
        cursor.push(comp);
        if matches!(comp, Component::Prefix(_) | Component::RootDir) {
            continue;
        }
        let meta = fs::symlink_metadata(&cursor)
            .map_err(|_| "索引根目录及祖先不能包含符号链接".to_string())?;
        if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
            return Err("索引根目录及祖先不能包含符号链接".to_string());
        }
    }
    let clean = strip_windows_verbatim(absolute);
    Ok(clean)
}

fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

fn system_time_to_ms(time: SystemTime) -> f64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub fn scan_repository(req: ScanRequest) -> Result<ScanResponse, String> {
    let root = checked_root(&req.root_path)?;
    let max_files = req.max_files.unwrap_or(3000);
    let max_file_bytes = req.max_file_bytes.unwrap_or(512 * 1024);
    let excluded = excluded_set();

    let mut files = Vec::new();
    let mut skipped = Vec::new();

    let walker = ignore::WalkBuilder::new(&root)
        .standard_filters(true)
        .hidden(true)
        .follow_links(false)
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().map(|t| t.is_symlink()).unwrap_or(false) {
                return false;
            }
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if excluded.contains(name.as_str()) {
                    return false;
                }
            }
            true
        })
        .build();

    for entry in walker {
        if files.len() >= max_files {
            break;
        }
        let Ok(entry) = entry else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() || !ft.is_file() {
            continue;
        }
        let abs = entry.path();
        let Ok(rel) = abs.strip_prefix(&root) else {
            continue;
        };
        let relative_path = normalize_relative_path(&rel.to_string_lossy());
        if !is_safe_index_path(&relative_path) {
            skipped.push(SkippedFile {
                path: relative_path,
                reason: "文件类型、路径或文件名不在代码索引范围".to_string(),
            });
            continue;
        }
        let meta = match fs::symlink_metadata(abs) {
            Ok(m) => m,
            Err(_) => {
                skipped.push(SkippedFile {
                    path: relative_path,
                    reason: "无法读取文件状态".to_string(),
                });
                continue;
            }
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            skipped.push(SkippedFile {
                path: relative_path,
                reason: "符号链接或越界路径已跳过".to_string(),
            });
            continue;
        }
        let size = meta.len();
        if size > max_file_bytes {
            skipped.push(SkippedFile {
                path: relative_path,
                reason: "单文件超过 512 KiB".to_string(),
            });
            continue;
        }
        let mtime_ms = meta.modified().map(system_time_to_ms).unwrap_or(0.0);
        files.push(ScannedFileMeta {
            relative_path,
            absolute_path: abs.to_string_lossy().to_string(),
            size,
            mtime_ms,
        });
    }

    Ok(ScanResponse {
        root: root.to_string_lossy().to_string(),
        files,
        skipped,
    })
}

fn stable_id(prefix: &str, parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(parts.join("|").as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("{}:{}", prefix, &digest[..24])
}

fn line_number(content: &str, byte_offset: usize) -> usize {
    let slice = content.get(..byte_offset).unwrap_or(content);
    slice.bytes().filter(|b| *b == b'\n').count() + 1
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseCSharpRequest {
    pub relative_path: String,
    pub content: String,
    pub content_hash: String,
    pub project_id: String,
    pub source_id: String,
    pub commit_hash: Option<String>,
    pub now: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeIndexSymbol {
    pub id: String,
    pub source_id: String,
    pub project_id: String,
    pub file_path: String,
    pub language: String,
    pub kind: String,
    pub name: String,
    pub line: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    pub content_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_hash: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeRelation {
    pub id: String,
    pub from_id: String,
    pub to_id: String,
    pub relation: String,
    pub trust: String,
    pub evidence: String,
    pub created_at: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseCSharpResponse {
    pub symbols: Vec<CodeIndexSymbol>,
    pub relations: Vec<KnowledgeRelation>,
}

fn is_control_keyword(name: &str) -> bool {
    matches!(
        name,
        "if" | "for" | "foreach" | "while" | "switch" | "catch" | "using" | "lock"
    )
}

pub fn parse_csharp(req: ParseCSharpRequest) -> ParseCSharpResponse {
    static CLASS_RE: OnceLock<Regex> = OnceLock::new();
    static IFACE_RE: OnceLock<Regex> = OnceLock::new();
    static STRUCT_RE: OnceLock<Regex> = OnceLock::new();
    static ENUM_RE: OnceLock<Regex> = OnceLock::new();
    static METHOD_RE: OnceLock<Regex> = OnceLock::new();
    static TABLE_RE: OnceLock<Regex> = OnceLock::new();
    static CAT_RE: OnceLock<Regex> = OnceLock::new();
    static MOD_RE: OnceLock<Regex> = OnceLock::new();
    static CODE_RE: OnceLock<Regex> = OnceLock::new();
    static MAP_RE: OnceLock<Regex> = OnceLock::new();
    static MAP_FILE_RE: OnceLock<Regex> = OnceLock::new();

    let class_re = CLASS_RE.get_or_init(|| {
        Regex::new(r"\b(?:public\s+|internal\s+|abstract\s+|sealed\s+|static\s+|partial\s+)*class\s+([A-Za-z_]\w*)").unwrap()
    });
    let iface_re = IFACE_RE.get_or_init(|| {
        Regex::new(r"\b(?:public\s+|internal\s+|partial\s+)*interface\s+([A-Za-z_]\w*)").unwrap()
    });
    let struct_re = STRUCT_RE.get_or_init(|| {
        Regex::new(r"\b(?:public\s+|internal\s+)*struct\s+([A-Za-z_]\w*)").unwrap()
    });
    let enum_re = ENUM_RE.get_or_init(|| {
        Regex::new(r"\b(?:public\s+|internal\s+)*enum\s+([A-Za-z_]\w*)").unwrap()
    });
    let method_re = METHOD_RE.get_or_init(|| {
        Regex::new(r"\b(?:public|private|protected|internal|static|async|override|virtual|partial|\s)+\s+([A-Za-z_]\w*)\s*\([^\n;]{0,240}\)\s*(?:=>|\{)").unwrap()
    });
    let table_re = TABLE_RE.get_or_init(|| {
        Regex::new(r#"\[(?:SugarTable|Table)\s*\(\s*"([^"]+)""#).unwrap()
    });
    let cat_re = CAT_RE.get_or_init(|| {
        Regex::new(r"\[ClassCategory\s*\(([^\]]+)\]").unwrap()
    });
    let mod_re = MOD_RE.get_or_init(|| Regex::new(r#"Module\s*=\s*"([^"]+)""#).unwrap());
    let code_re = CODE_RE.get_or_init(|| Regex::new(r#"Code\s*=\s*"([^"]+)""#).unwrap());
    let map_re = MAP_RE.get_or_init(|| {
        Regex::new(r#"(?:\[\s*"([^"]+)"\s*\]\s*=|\{\s*"([^"]+)"\s*,)\s*typeof\s*\(\s*([A-Za-z_][\w.]*)\s*\)"#).unwrap()
    });
    let map_file_re = MAP_FILE_RE.get_or_init(|| Regex::new(r"(?i)ServiceTypeMap\.cs$").unwrap());

    let mut symbols: Vec<CodeIndexSymbol> = Vec::new();
    let mut symbol_ids: HashSet<String> = HashSet::new();
    let mut relations: Vec<KnowledgeRelation> = Vec::new();
    let mut relation_ids: HashSet<String> = HashSet::new();

    let mut add_symbol = |kind: &str, name: &str, line: usize, sig: Option<&str>| -> String {
        let line_str = line.to_string();
        let id = stable_id(
            "sym",
            &[&req.source_id, &req.relative_path, kind, name, &line_str],
        );
        if !symbol_ids.contains(&id) && symbols.len() < 1000 {
            symbol_ids.insert(id.clone());
            let signature = sig.map(|s| {
                let t = s.trim();
                t.chars().take(500).collect::<String>()
            });
            symbols.push(CodeIndexSymbol {
                id: id.clone(),
                source_id: req.source_id.clone(),
                project_id: req.project_id.clone(),
                file_path: req.relative_path.clone(),
                language: "csharp".to_string(),
                kind: kind.to_string(),
                name: name.to_string(),
                line,
                signature,
                content_hash: req.content_hash.clone(),
                commit_hash: req.commit_hash.clone(),
            });
        }
        id
    };

    let mut add_relation = |from_id: &str, to_id: &str, relation: &str, evidence: String| {
        let id = stable_id("rel", &[from_id, relation, to_id]);
        if !relation_ids.contains(&id) {
            relation_ids.insert(id.clone());
            relations.push(KnowledgeRelation {
                id,
                from_id: from_id.to_string(),
                to_id: to_id.to_string(),
                relation: relation.to_string(),
                trust: "untrusted_project_data".to_string(),
                evidence,
                created_at: req.now.clone(),
            });
        }
    };

    struct ClassEntry {
        id: String,
        name: String,
        offset: usize,
    }
    let mut class_entries: Vec<ClassEntry> = Vec::new();
    for cap in class_re.captures_iter(&req.content) {
        let full = cap.get(0).unwrap();
        let name = cap.get(1).unwrap().as_str();
        let offset = full.start();
        let line = line_number(&req.content, offset);
        let id = add_symbol("class", name, line, Some(full.as_str()));
        class_entries.push(ClassEntry {
            id,
            name: name.to_string(),
            offset,
        });
    }

    for (kind, re) in [
        ("interface", iface_re),
        ("struct", struct_re),
        ("enum", enum_re),
        ("method", method_re),
    ] {
        for cap in re.captures_iter(&req.content) {
            let full = cap.get(0).unwrap();
            let name = cap.get(1).unwrap().as_str();
            if name.is_empty() || is_control_keyword(name) {
                continue;
            }
            let line = line_number(&req.content, full.start());
            add_symbol(kind, name, line, Some(full.as_str()));
        }
    }

    let find_following_class = |offset: usize| -> Option<&ClassEntry> {
        class_entries
            .iter()
            .find(|e| e.offset > offset && e.offset - offset <= 600)
    };

    for cap in table_re.captures_iter(&req.content) {
        let full = cap.get(0).unwrap();
        let table_name = cap.get(1).unwrap().as_str().trim();
        if table_name.is_empty() {
            continue;
        }
        let offset = full.start();
        let line = line_number(&req.content, offset);
        let table_id = add_symbol("sql-table", table_name, line, Some(full.as_str()));
        if let Some(owner) = find_following_class(offset) {
            add_relation(
                &owner.id,
                &table_id,
                "maps-to",
                format!("{} -> {}", owner.name, table_name),
            );
        }
    }

    for cap in cat_re.captures_iter(&req.content) {
        let full = cap.get(0).unwrap();
        let args = cap.get(1).unwrap().as_str();
        let Some(mc) = mod_re.captures(args) else {
            continue;
        };
        let Some(cc) = code_re.captures(args) else {
            continue;
        };
        let route_key = format!("{}:{}", mc[1].trim(), cc[1].trim());
        let offset = full.start();
        let line = line_number(&req.content, offset);
        let route_id = add_symbol("unknown", &route_key, line, Some(full.as_str()));
        if let Some(owner) = find_following_class(offset) {
            add_relation(
                &route_id,
                &owner.id,
                "belongs-to",
                format!("{} -> {}", route_key, owner.name),
            );
        }
    }

    if map_file_re.is_match(&req.relative_path) {
        for cap in map_re.captures_iter(&req.content) {
            let full = cap.get(0).unwrap();
            let route_code = cap
                .get(1)
                .or_else(|| cap.get(2))
                .map(|m| m.as_str().trim())
                .unwrap_or("");
            let service_class = cap
                .get(3)
                .and_then(|m| m.as_str().split('.').last())
                .map(|s| s.trim())
                .unwrap_or("");
            if route_code.is_empty() || service_class.is_empty() {
                continue;
            }
            let line = line_number(&req.content, full.start());
            let route_key = format!("route:{}", route_code);
            let route_id = add_symbol("unknown", &route_key, line, Some(full.as_str()));
            let typeof_sig = format!("typeof({})", service_class);
            let target_id = add_symbol("class", service_class, line, Some(&typeof_sig));
            add_relation(
                &route_id,
                &target_id,
                "maps-to",
                format!("ServiceTypeMap {} -> {}", route_code, service_class),
            );
        }
    }

    ParseCSharpResponse { symbols, relations }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialsCheckRequest {
    pub content: String,
    #[serde(default)]
    pub allow_schema_metadata: bool,
}

pub fn check_no_plaintext_credentials(req: CredentialsCheckRequest) -> Result<(), String> {
    static MARKER: OnceLock<Regex> = OnceLock::new();
    static PRIV_KEY: OnceLock<Regex> = OnceLock::new();
    static AUTH: OnceLock<Regex> = OnceLock::new();
    static CRED_URL: OnceLock<Regex> = OnceLock::new();
    static ASSIGN: OnceLock<Regex> = OnceLock::new();
    static XML_SEC: OnceLock<Regex> = OnceLock::new();
    static JWT: OnceLock<Regex> = OnceLock::new();
    static FIELD_NAME: OnceLock<Regex> = OnceLock::new();
    static CELL_REF: OnceLock<Regex> = OnceLock::new();
    static TYPED_SCHEMA: OnceLock<Regex> = OnceLock::new();

    let marker = MARKER.get_or_init(|| {
        Regex::new(r"\b(?:sk-[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{20,})\b").unwrap()
    });
    let priv_key = PRIV_KEY.get_or_init(|| {
        Regex::new(r"-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----").unwrap()
    });
    let auth = AUTH.get_or_init(|| {
        Regex::new(r"(?i)\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}").unwrap()
    });
    let cred_url = CRED_URL.get_or_init(|| {
        Regex::new(r"(?i)https?://[^\s/@:]+:[^\s/@]+@").unwrap()
    });
    let assign = ASSIGN.get_or_init(|| {
        Regex::new(r#"(?i)["']?(?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|password|pwd|connectionstring|密码|口令|密钥|令牌)["']?\s*[:：=]\s*(?:["'][^"'\r\n]+["']|[^\s,;}]+)"#).unwrap()
    });
    let xml_sec = XML_SEC.get_or_init(|| {
        Regex::new(r"(?i)<(?:Password|ApiKey|AccessToken|ClientSecret|ConnectionString)\b[^>]*>\s*[^<\s][^<]*</").unwrap()
    });
    let jwt = JWT.get_or_init(|| {
        Regex::new(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b").unwrap()
    });
    let field_name = FIELD_NAME.get_or_init(|| {
        Regex::new(r"(?i)^(?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|password|pwd|connectionstring)$").unwrap()
    });
    let cell_ref = CELL_REF.get_or_init(|| Regex::new(r"^[A-Z]{1,3}[1-9]\d{0,6}$").unwrap());
    let typed_schema = TYPED_SCHEMA.get_or_init(|| {
        Regex::new(r"(?i)^(?:n?varchar2?|n?char|text|clob|number|decimal|numeric|integer|bigint|smallint|int|boolean|bit|date|datetime|timestamp|raw|blob|string|guid|int16|int32|int64|double|single|datetimeoffset|byte\[\])(?:\s*\([\d\s,]+\))?(?:\s+(?:null|not null))?$").unwrap()
    });

    let content = &req.content;
    let has_cred_col = content.lines().any(|line| {
        let vals: Vec<String> = line
            .split(|c| matches!(c, '\t' | ',' | ';' | '|'))
            .map(|v| {
                v.trim()
                    .trim_matches(|c| c == '"' || c == '\'')
                    .to_string()
            })
            .filter(|v| !cell_ref.is_match(v))
            .collect();
        if let Some(_idx) = vals.iter().position(|v| field_name.is_match(v)) {
            if !req.allow_schema_metadata {
                return true;
            }
            if vals.len() == 1 {
                return false;
            }
            return !vals.iter().any(|v| typed_schema.is_match(v));
        }
        false
    });

    if marker.is_match(content)
        || priv_key.is_match(content)
        || auth.is_match(content)
        || cred_url.is_match(content)
        || assign.is_match(content)
        || xml_sec.is_match(content)
        || jwt.is_match(content)
        || has_cred_col
    {
        return Err("资料疑似包含明文密码、Token、API Key 或连接凭据，不能导入或保存；请先移除凭据字段和值。".to_string());
    }
    Ok(())
}
