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
