use ignore::WalkBuilder;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

// ---------------------------------------------------------------------------
// 1. 并行 SHA-256 文件哈希（用于 Runtime 完整性校验等重 I/O 场景）
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct HashFilesRequest {
    #[serde(default)]
    pub root: Option<String>,
    pub files: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct HashedFileEntry {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct HashFilesResponse {
    pub results: Vec<HashedFileEntry>,
}

fn sha256_file(path: &Path) -> io::Result<(u64, String)> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((total, hex::encode(hasher.finalize())))
}

pub fn hash_files(req: HashFilesRequest) -> Result<HashFilesResponse, String> {
    let root = req.root.as_deref().map(PathBuf::from);
    let results: Vec<HashedFileEntry> = req
        .files
        .par_iter()
        .map(|entry| {
            let target = match &root {
                Some(r) => {
                    let p = Path::new(entry);
                    if p.is_absolute() {
                        p.to_path_buf()
                    } else {
                        r.join(entry.replace('/', std::path::MAIN_SEPARATOR_STR))
                    }
                }
                None => PathBuf::from(entry),
            };
            match sha256_file(&target) {
                Ok((size, digest)) => HashedFileEntry {
                    path: entry.clone(),
                    size: Some(size),
                    sha256: Some(digest),
                    error: None,
                },
                Err(e) => HashedFileEntry {
                    path: entry.clone(),
                    size: None,
                    sha256: None,
                    error: Some(e.to_string()),
                },
            }
        })
        .collect();
    Ok(HashFilesResponse { results })
}

// ---------------------------------------------------------------------------
// 2. 流式 ZIP 打包 / 安全解压（避免大包 zipSync/unzipSync 全量吃内存）
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ZipCreateEntry {
    pub path: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ZipCreateRequest {
    #[serde(rename = "outputPath")]
    pub output_path: String,
    pub entries: Vec<ZipCreateEntry>,
}

#[derive(Debug, Serialize)]
pub struct ZipCreateResponse {
    #[serde(rename = "outputPath")]
    pub output_path: String,
    pub files: usize,
    pub bytes: u64,
}

fn safe_zip_name(raw: &str) -> Result<String, String> {
    let normalized = raw.replace('\\', "/");
    if normalized.is_empty() || normalized.starts_with('/') {
        return Err(format!("非法 ZIP 条目路径: {}", raw));
    }
    let path = Path::new(&normalized);
    for comp in path.components() {
        match comp {
            Component::Normal(_) => {}
            _ => return Err(format!("非法 ZIP 条目路径: {}", raw)),
        }
    }
    Ok(normalized)
}

pub fn zip_create(req: ZipCreateRequest) -> Result<ZipCreateResponse, String> {
    let out_path = Path::new(&req.output_path);
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("创建输出目录失败: {}", e))?;
        }
    }
    let file = File::create(out_path).map_err(|e| format!("创建 ZIP 文件失败: {}", e))?;
    let mut writer = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut count = 0usize;
    let mut total_bytes = 0u64;
    let mut buf = vec![0u8; 256 * 1024];

    for entry in &req.entries {
        let src = Path::new(&entry.path);
        let meta = fs::metadata(src).map_err(|e| format!("读取源文件失败 {}: {}", entry.path, e))?;
        if !meta.is_file() {
            return Err(format!("只允许打包普通文件: {}", entry.path));
        }
        let default_name = src
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| format!("无法确定文件名: {}", entry.path))?;
        let zip_name = safe_zip_name(entry.name.as_deref().unwrap_or(default_name))?;
        writer
            .start_file(&zip_name, options)
            .map_err(|e| format!("写入 ZIP 条目失败 {}: {}", zip_name, e))?;
        let mut reader = File::open(src).map_err(|e| format!("打开源文件失败 {}: {}", entry.path, e))?;
        loop {
            let n = reader
                .read(&mut buf)
                .map_err(|e| format!("读取源文件失败 {}: {}", entry.path, e))?;
            if n == 0 {
                break;
            }
            writer
                .write_all(&buf[..n])
                .map_err(|e| format!("写入 ZIP 数据失败 {}: {}", zip_name, e))?;
            total_bytes += n as u64;
        }
        count += 1;
    }

    writer.finish().map_err(|e| format!("完成 ZIP 归档失败: {}", e))?;
    Ok(ZipCreateResponse {
        output_path: req.output_path,
        files: count,
        bytes: total_bytes,
    })
}

#[derive(Debug, Deserialize)]
pub struct ZipExtractRequest {
    #[serde(rename = "zipPath")]
    pub zip_path: String,
    #[serde(rename = "outputDir")]
    pub output_dir: String,
    #[serde(rename = "maxFiles", default = "default_max_extract_files")]
    pub max_files: usize,
    #[serde(rename = "maxBytes", default = "default_max_extract_bytes")]
    pub max_bytes: u64,
}

fn default_max_extract_files() -> usize {
    5000
}

fn default_max_extract_bytes() -> u64 {
    512 * 1024 * 1024
}

#[derive(Debug, Serialize)]
pub struct ZipExtractResponse {
    #[serde(rename = "outputDir")]
    pub output_dir: String,
    pub files: usize,
    pub bytes: u64,
}

pub fn zip_extract(req: ZipExtractRequest) -> Result<ZipExtractResponse, String> {
    let out_dir = Path::new(&req.output_dir);
    fs::create_dir_all(out_dir).map_err(|e| format!("创建解压目录失败: {}", e))?;
    let canon_out = fs::canonicalize(out_dir).map_err(|e| format!("解析解压目录失败: {}", e))?;
    let zip_file = File::open(&req.zip_path).map_err(|e| format!("打开 ZIP 失败: {}", e))?;
    let mut archive = ZipArchive::new(zip_file).map_err(|e| format!("解析 ZIP 失败: {}", e))?;
    if archive.len() > req.max_files {
        return Err(format!("ZIP 条目数超过上限 {}", req.max_files));
    }

    let mut extracted_files = 0usize;
    let mut extracted_bytes = 0u64;
    let mut buf = vec![0u8; 256 * 1024];

    for i in 0..archive.len() {
        let mut item = archive.by_index(i).map_err(|e| format!("读取 ZIP 条目失败: {}", e))?;
        let raw_name = item.name().to_string();
        if item.is_dir() {
            let safe = safe_zip_name(raw_name.trim_end_matches('/'))?;
            fs::create_dir_all(canon_out.join(safe))
                .map_err(|e| format!("创建子目录失败: {}", e))?;
            continue;
        }
        let safe = safe_zip_name(&raw_name)?;
        let target = canon_out.join(safe.replace('/', std::path::MAIN_SEPARATOR_STR));
        if !target.starts_with(&canon_out) {
            return Err(format!("ZIP 存在路径穿越风险: {}", raw_name));
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败: {}", e))?;
        }
        let mut out = File::create(&target).map_err(|e| format!("写入解压文件失败: {}", e))?;
        loop {
            let n = item.read(&mut buf).map_err(|e| format!("解压读取失败: {}", e))?;
            if n == 0 {
                break;
            }
            extracted_bytes += n as u64;
            if extracted_bytes > req.max_bytes {
                return Err(format!("ZIP 解压总大小超过上限 {} 字节", req.max_bytes));
            }
            out.write_all(&buf[..n]).map_err(|e| format!("解压写入失败: {}", e))?;
        }
        extracted_files += 1;
    }

    Ok(ZipExtractResponse {
        output_dir: req.output_dir,
        files: extracted_files,
        bytes: extracted_bytes,
    })
}

// ---------------------------------------------------------------------------
// 3. 原生 Win32 剪贴板文件列表（CF_HDROP，替代 powershell.exe STA 冷启动）
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ClipboardSetFilesRequest {
    pub files: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct ClipboardSetFilesResponse {
    pub ok: bool,
    pub count: usize,
}

#[cfg(windows)]
pub fn clipboard_set_files(req: ClipboardSetFilesRequest) -> Result<ClipboardSetFilesResponse, String> {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::ptr;

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct DropFiles {
        p_files: u32,
        pt: Point,
        f_nc: i32,
        f_wide: i32,
    }

    const CF_HDROP: u32 = 15;
    const GMEM_MOVEABLE: u32 = 0x0002;
    const GMEM_ZEROINIT: u32 = 0x0040;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(h_wnd_new_owner: *mut c_void) -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(u_format: u32, h_mem: *mut c_void) -> *mut c_void;
        fn CloseClipboard() -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(u_flags: u32, dw_bytes: usize) -> *mut c_void;
        fn GlobalLock(h_mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(h_mem: *mut c_void) -> i32;
        fn GlobalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    if req.files.is_empty() {
        return Err("文件列表不能为空".into());
    }

    let mut wide_chars: Vec<u16> = Vec::new();
    for f in &req.files {
        let p = Path::new(f);
        if !p.exists() {
            return Err(format!("文件不存在: {}", f));
        }
        wide_chars.extend(f.encode_utf16());
        wide_chars.push(0);
    }
    wide_chars.push(0); // double null terminator

    let header_size = size_of::<DropFiles>();
    let payload_bytes = wide_chars.len() * size_of::<u16>();
    let total_bytes = header_size + payload_bytes;

    unsafe {
        let h_mem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, total_bytes);
        if h_mem.is_null() {
            return Err("GlobalAlloc 分配剪贴板内存失败".into());
        }
        let ptr_mem = GlobalLock(h_mem);
        if ptr_mem.is_null() {
            GlobalFree(h_mem);
            return Err("GlobalLock 锁定剪贴板内存失败".into());
        }
        let drop = DropFiles {
            p_files: header_size as u32,
            pt: Point { x: 0, y: 0 },
            f_nc: 0,
            f_wide: 1,
        };
        ptr::write(ptr_mem as *mut DropFiles, drop);
        let dst = (ptr_mem as *mut u8).add(header_size) as *mut u16;
        ptr::copy_nonoverlapping(wide_chars.as_ptr(), dst, wide_chars.len());
        GlobalUnlock(h_mem);

        if OpenClipboard(ptr::null_mut()) == 0 {
            GlobalFree(h_mem);
            return Err("OpenClipboard 失败".into());
        }
        EmptyClipboard();
        let res = SetClipboardData(CF_HDROP, h_mem);
        CloseClipboard();
        if res.is_null() {
            GlobalFree(h_mem);
            return Err("SetClipboardData(CF_HDROP) 失败".into());
        }
    }

    Ok(ClipboardSetFilesResponse {
        ok: true,
        count: req.files.len(),
    })
}

#[cfg(not(windows))]
pub fn clipboard_set_files(_req: ClipboardSetFilesRequest) -> Result<ClipboardSetFilesResponse, String> {
    Err("CF_HDROP 剪贴板写入仅支持 Windows".into())
}

// ---------------------------------------------------------------------------
// 4. 工作区文件高速枚举（遵守 .gitignore / .git/info/exclude，免 spawn git.exe）
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ListFilesRequest {
    pub root: String,
    #[serde(rename = "maxFiles", default = "default_list_max_files")]
    pub max_files: usize,
}

fn default_list_max_files() -> usize {
    50_000
}

#[derive(Debug, Serialize)]
pub struct ListFilesResponse {
    pub files: Vec<String>,
    pub truncated: bool,
}

pub fn list_files(req: ListFilesRequest) -> Result<ListFilesResponse, String> {
    let root = Path::new(&req.root);
    if !root.is_dir() {
        return Err(format!("目录不存在: {}", req.root));
    }
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            let name = entry.file_name().to_str().unwrap_or("");
            name != ".git"
        });

    let mut files = Vec::new();
    let mut truncated = false;
    for result in builder.build() {
        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(root) {
            let norm = rel.to_string_lossy().replace('\\', "/");
            if !norm.is_empty() {
                if files.len() >= req.max_files {
                    truncated = true;
                    break;
                }
                files.push(norm);
            }
        }
    }
    files.sort();
    Ok(ListFilesResponse { files, truncated })
}

// ---------------------------------------------------------------------------
// 5. WorkspaceIndexService 并行索引管线（读盘/哈希/符号/512B FNV-1a Bloom Filter）
// ---------------------------------------------------------------------------

const WS_BLOOM_BYTES: usize = 512;

fn bloom_positions_utf16(slice: &[u16]) -> [usize; 2] {
    let mut value: i32 = 2166136261u32 as i32;
    for &ch in slice {
        value = (value ^ (ch as i32)).wrapping_mul(16777619i32);
    }
    let u = value as u32;
    let mask = (WS_BLOOM_BYTES * 8 - 1) as u32;
    let pos0 = (u & mask) as usize;
    let mixed = (u ^ (u >> 16)).wrapping_mul(2246822519u32);
    let pos1 = (mixed & mask) as usize;
    [pos0, pos1]
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i] as u32;
        let b1 = if i + 1 < bytes.len() { bytes[i + 1] as u32 } else { 0 };
        let b2 = if i + 2 < bytes.len() { bytes[i + 2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if i + 1 < bytes.len() { TABLE[((triple >> 6) & 0x3f) as usize] as char } else { '=' });
        out.push(if i + 2 < bytes.len() { TABLE[(triple & 0x3f) as usize] as char } else { '=' });
        i += 3;
    }
    out
}

fn compute_search_bloom(text: &str) -> String {
    let mut bits = [0u8; WS_BLOOM_BYTES];
    let lower = text.to_lowercase();
    let units: Vec<u16> = lower.encode_utf16().collect();
    let len = units.len();
    let mut add = |gram: &[u16]| {
        for pos in bloom_positions_utf16(gram) {
            bits[pos >> 3] |= 1u8 << (pos & 7);
        }
    };
    for i in 0..len {
        if i + 2 < len {
            add(&units[i..i + 3]);
        }
        if i + 1 < len
            && (0x4e00..=0x9fff).contains(&units[i])
            && (0x4e00..=0x9fff).contains(&units[i + 1])
        {
            add(&units[i..i + 2]);
        }
    }
    base64_encode(&bits)
}

fn workspace_symbol_re() -> &'static regex::Regex {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(
            r"\b(?:class|interface|function|enum|type|def|struct|namespace|const|let|var|public|private|protected)\s+([A-Za-z_$][\w$]{1,100})",
        )
        .unwrap()
    })
}

fn extract_workspace_symbols(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for cap in workspace_symbol_re().captures_iter(text) {
        if let Some(m) = cap.get(1) {
            out.push(m.as_str().to_string());
            if out.len() >= 200 {
                break;
            }
        }
    }
    out
}

fn system_time_ms(t: std::time::SystemTime) -> f64 {
    match t.duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => (d.as_secs() as f64) * 1000.0 + (d.subsec_nanos() as f64) / 1_000_000.0,
        Err(_) => 0.0,
    }
}

#[cfg(windows)]
fn file_ctime_ms(meta: &fs::Metadata) -> f64 {
    use std::os::windows::fs::MetadataExt;
    let ft = meta.creation_time();
    // FILETIME is 100ns intervals since 1601-01-01
    const EPOCH_DIFF_100NS: u64 = 116444736000000000;
    if ft >= EPOCH_DIFF_100NS {
        ((ft - EPOCH_DIFF_100NS) as f64) / 10_000.0
    } else {
        0.0
    }
}

#[cfg(not(windows))]
fn file_ctime_ms(meta: &fs::Metadata) -> f64 {
    meta.created().map(system_time_ms).unwrap_or(0.0)
}

#[derive(Debug, Deserialize)]
pub struct WorkspaceIndexFilesRequest {
    pub root: String,
    pub files: Vec<String>,
    #[serde(rename = "maxFileBytes", default = "default_ws_max_file_bytes")]
    pub max_file_bytes: usize,
    #[serde(rename = "maxTotalBytes", default = "default_ws_max_total_bytes")]
    pub max_total_bytes: u64,
    #[serde(rename = "maxFiles", default = "default_ws_max_files")]
    pub max_files: usize,
    #[serde(rename = "knownHashes", default)]
    pub known_hashes: Vec<String>,
}

fn default_ws_max_file_bytes() -> usize {
    512 * 1024
}

fn default_ws_max_total_bytes() -> u64 {
    32 * 1024 * 1024
}

fn default_ws_max_files() -> usize {
    20_000
}

#[derive(Debug, Serialize)]
pub struct WorkspaceIndexedFileEntry {
    pub path: String,
    pub size: u64,
    #[serde(rename = "mtimeMs")]
    pub mtime_ms: f64,
    #[serde(rename = "ctimeMs")]
    pub ctime_ms: f64,
    pub hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbols: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "searchBloom")]
    pub search_bloom: Option<String>,
    #[serde(rename = "reusedByHash")]
    pub reused_by_hash: bool,
}

#[derive(Debug, Serialize)]
pub struct WorkspaceIndexFilesResponse {
    pub entries: Vec<WorkspaceIndexedFileEntry>,
    pub skipped: usize,
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        return meta.file_type().is_symlink() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn is_safe_relative_workspace_path(root: &Path, canon_root: &Path, rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.contains(':') {
        return false;
    }
    let mut cursor = root.to_path_buf();
    let parts: Vec<&str> = rel.split('/').collect();
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() || *part == "." || *part == ".." {
            return false;
        }
        cursor.push(part);
        let meta = match fs::symlink_metadata(&cursor) {
            Ok(m) => m,
            Err(_) => return false,
        };
        if is_symlink_or_reparse(&meta) {
            return false;
        }
        if idx + 1 < parts.len() && !meta.is_dir() {
            return false;
        }
    }
    match fs::canonicalize(&cursor) {
        Ok(canon) => canon.starts_with(canon_root),
        Err(_) => false,
    }
}

pub fn workspace_index_files(req: WorkspaceIndexFilesRequest) -> Result<WorkspaceIndexFilesResponse, String> {
    let root = Path::new(&req.root);
    if !root.is_dir() {
        return Err(format!("目录不存在: {}", req.root));
    }
    let canon_root = fs::canonicalize(root).map_err(|e| format!("解析根目录失败: {}", e))?;
    let known: std::collections::HashSet<&str> = req.known_hashes.iter().map(|s| s.as_str()).collect();

    let indexed: Vec<Option<WorkspaceIndexedFileEntry>> = req
        .files
        .par_iter()
        .map(|raw_rel| {
            let rel = raw_rel.replace('\\', "/");
            if !is_safe_relative_workspace_path(root, &canon_root, &rel) {
                return None;
            }
            let target = root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
            let meta = fs::symlink_metadata(&target).ok()?;
            if !meta.is_file() || is_symlink_or_reparse(&meta) {
                return None;
            }
            let size = meta.len();
            if size > req.max_file_bytes as u64 {
                return None;
            }
            let mut file = File::open(&target).ok()?;
            let mut buf = Vec::with_capacity(size as usize + 1);
            file.read_to_end(&mut buf).ok()?;
            if buf.len() > req.max_file_bytes || buf.len() as u64 != size {
                return None;
            }
            if buf.contains(&0) {
                return None;
            }
            let text = std::str::from_utf8(&buf).ok()?;
            let mut hasher = Sha256::new();
            hasher.update(&buf);
            let hash = hex::encode(hasher.finalize());
            let mtime_ms = meta.modified().map(system_time_ms).unwrap_or(0.0);
            let ctime_ms = file_ctime_ms(&meta);
            if known.contains(hash.as_str()) {
                return Some(WorkspaceIndexedFileEntry {
                    path: rel,
                    size,
                    mtime_ms,
                    ctime_ms,
                    hash,
                    symbols: None,
                    search_bloom: None,
                    reused_by_hash: true,
                });
            }
            let symbols = extract_workspace_symbols(text);
            let search_bloom = compute_search_bloom(text);
            Some(WorkspaceIndexedFileEntry {
                path: rel,
                size,
                mtime_ms,
                ctime_ms,
                hash,
                symbols: Some(symbols),
                search_bloom: Some(search_bloom),
                reused_by_hash: false,
            })
        })
        .collect();

    let mut entries = Vec::with_capacity(indexed.len());
    let mut skipped = 0usize;
    let mut total_bytes = 0u64;
    for item in indexed {
        match item {
            Some(entry) => {
                if entries.len() >= req.max_files || total_bytes + entry.size > req.max_total_bytes {
                    skipped += 1;
                    continue;
                }
                total_bytes += entry.size;
                entries.push(entry);
            }
            None => skipped += 1,
        }
    }
    Ok(WorkspaceIndexFilesResponse { entries, skipped })
}

// ---------------------------------------------------------------------------
// 6. 原生 Win32 系统字体枚举（EnumFontFamiliesExW，替代 powershell.exe 冷启动）
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct SystemFontEntry {
    pub family: String,
    pub label: String,
}

#[derive(Debug, Serialize)]
pub struct ListSystemFontsResponse {
    pub fonts: Vec<SystemFontEntry>,
}

#[cfg(windows)]
pub fn list_system_fonts() -> Result<ListSystemFontsResponse, String> {
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::ptr;

    const DEFAULT_CHARSET: u8 = 1;
    const LF_FACESIZE: usize = 32;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct LogFontW {
        lf_height: i32,
        lf_width: i32,
        lf_escapement: i32,
        lf_orientation: i32,
        lf_weight: i32,
        lf_italic: u8,
        lf_underline: u8,
        lf_strike_out: u8,
        lf_charset: u8,
        lf_out_precision: u8,
        lf_clip_precision: u8,
        lf_quality: u8,
        lf_pitch_and_family: u8,
        lf_face_name: [u16; LF_FACESIZE],
    }

    #[repr(C)]
    struct EnumLogFontExW {
        elf_log_font: LogFontW,
        elf_full_name: [u16; 64],
        elf_style: [u16; 32],
        elf_script: [u16; 32],
    }

    type FontEnumProcW = extern "system" fn(
        *const EnumLogFontExW,
        *const c_void,
        u32,
        isize,
    ) -> i32;

    #[link(name = "user32")]
    extern "system" {
        fn GetDC(h_wnd: *mut c_void) -> *mut c_void;
        fn ReleaseDC(h_wnd: *mut c_void, h_dc: *mut c_void) -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn EnumFontFamiliesExW(
            hdc: *mut c_void,
            lp_logfont: *const LogFontW,
            lp_proc: FontEnumProcW,
            l_param: isize,
            dw_flags: u32,
        ) -> i32;
    }

    extern "system" fn enum_proc(
        lp_elf: *const EnumLogFontExW,
        _lp_ntm: *const c_void,
        _font_type: u32,
        l_param: isize,
    ) -> i32 {
        unsafe {
            if lp_elf.is_null() || l_param == 0 {
                return 1;
            }
            let name_buf = &(*lp_elf).elf_log_font.lf_face_name;
            let end = name_buf.iter().position(|&c| c == 0).unwrap_or(name_buf.len());
            if end == 0 {
                return 1;
            }
            let name = String::from_utf16_lossy(&name_buf[..end]).trim().to_string();
            if name.is_empty() || name.starts_with('@') {
                return 1;
            }
            let map = &mut *(l_param as *mut HashMap<String, String>);
            let key = name.to_lowercase();
            map.entry(key).or_insert(name);
        }
        1
    }

    unsafe {
        let hdc = GetDC(ptr::null_mut());
        if hdc.is_null() {
            return Err("GetDC 失败".into());
        }
        let logfont = LogFontW {
            lf_height: 0,
            lf_width: 0,
            lf_escapement: 0,
            lf_orientation: 0,
            lf_weight: 0,
            lf_italic: 0,
            lf_underline: 0,
            lf_strike_out: 0,
            lf_charset: DEFAULT_CHARSET,
            lf_out_precision: 0,
            lf_clip_precision: 0,
            lf_quality: 0,
            lf_pitch_and_family: 0,
            lf_face_name: [0; LF_FACESIZE],
        };
        let mut fonts_map: HashMap<String, String> = HashMap::new();
        EnumFontFamiliesExW(
            hdc,
            &logfont,
            enum_proc,
            &mut fonts_map as *mut _ as isize,
            0,
        );
        ReleaseDC(ptr::null_mut(), hdc);
        let mut fonts: Vec<SystemFontEntry> = fonts_map
            .into_values()
            .map(|family| SystemFontEntry { label: family.clone(), family })
            .collect();
        fonts.sort_by(|a, b| a.family.to_lowercase().cmp(&b.family.to_lowercase()));
        Ok(ListSystemFontsResponse { fonts })
    }
}

#[cfg(not(windows))]
pub fn list_system_fonts() -> Result<ListSystemFontsResponse, String> {
    Err("原生字体枚举仅支持 Windows".into())
}
