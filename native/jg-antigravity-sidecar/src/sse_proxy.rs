//! 本地 Gemini SSE 反向代理（完整替代 sse_proxy.py）。
//! 负责：过滤 SSE 心跳注释行、明文 thoughtSignature 哨兵值 Base64 转换/还原、
//! keep-alive 连接复用、瞬时故障重试与分段耗时统计。

use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE as B64_URL};
use base64::Engine;
use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::{combinators::BoxBody, BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

const STATS_LIMIT: usize = 200;
const RETRYABLE_STATUSES: &[u16] = &[408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524];
const PLAINTEXT_SENTINELS: &[&str] = &[
    "skip_thought_signature_validator",
    "context_engineering_is_the_way_to_go",
];
const SIG_KEYS: &[&str] = &["thoughtSignature", "thought_signature"];

#[derive(Debug, Clone)]
pub struct CallStat {
    pub ttfb_ms: f64,
    pub first_data_ms: f64,
    pub total_ms: f64,
    pub reused: bool,
}

type StatusCb = Arc<dyn Fn(String) + Send + Sync>;

struct Inner {
    base_url: String,
    stats: Vec<CallStat>,
    retry_count: usize,
    seen_sentinels: HashSet<String>,
    on_status: Option<StatusCb>,
    ever_connected: bool,
}

#[derive(Clone)]
pub struct SseProxy {
    url: String,
    client: reqwest::Client,
    inner: Arc<Mutex<Inner>>,
    shutdown: Arc<Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
}

impl SseProxy {
    pub async fn start(base_url: Option<String>) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("SSE 代理绑定端口失败: {e}"))?;
        let addr: SocketAddr = listener
            .local_addr()
            .map_err(|e| format!("获取 SSE 代理端口失败: {e}"))?;
        let url = format!("http://127.0.0.1:{}", addr.port());

        let client = reqwest::Client::builder()
            .pool_max_idle_per_host(8)
            .pool_idle_timeout(Duration::from_secs(55))
            .connect_timeout(Duration::from_secs(15))
            .tcp_nodelay(true)
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

        let inner = Arc::new(Mutex::new(Inner {
            base_url: base_url.unwrap_or_default().trim_end_matches('/').to_string(),
            stats: Vec::new(),
            retry_count: 0,
            seen_sentinels: HashSet::new(),
            on_status: None,
            ever_connected: false,
        }));

        let (tx, mut rx) = tokio::sync::oneshot::channel::<()>();
        let inner_srv = inner.clone();
        let client_srv = client.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut rx => break,
                    accept_res = listener.accept() => {
                        let Ok((stream, _)) = accept_res else { continue; };
                        let _ = stream.set_nodelay(true);
                        let io = TokioIo::new(stream);
                        let inner_conn = inner_srv.clone();
                        let client_conn = client_srv.clone();
                        tokio::spawn(async move {
                            let svc = service_fn(move |req| {
                                handle_request(req, inner_conn.clone(), client_conn.clone())
                            });
                            let _ = http1::Builder::new().serve_connection(io, svc).await;
                        });
                    }
                }
            }
        });

        Ok(Self {
            url,
            client,
            inner,
            shutdown: Arc::new(Mutex::new(Some(tx))),
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn set_base_url(&self, base_url: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.base_url = base_url.trim_end_matches('/').to_string();
        }
    }

    pub fn set_status_callback(&self, cb: Option<StatusCb>) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.on_status = cb;
        }
    }

    pub fn reset_turn_state(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.stats.clear();
            guard.retry_count = 0;
        }
    }

    pub fn take_stats(&self) -> Vec<CallStat> {
        if let Ok(mut guard) = self.inner.lock() {
            std::mem::take(&mut guard.stats)
        } else {
            Vec::new()
        }
    }

    pub async fn prewarm_connection(&self) {
        let base_url = self.inner.lock().map(|g| g.base_url.clone()).unwrap_or_default();
        if base_url.is_empty() {
            return;
        }
        let _ = self
            .client
            .head(base_url)
            .timeout(Duration::from_secs(5))
            .send()
            .await;
        if let Ok(mut guard) = self.inner.lock() {
            guard.ever_connected = true;
        }
    }

    pub fn close(&self) {
        if let Ok(mut guard) = self.shutdown.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(());
            }
        }
    }
}

fn normalize_sse_data_line(line: &[u8], inner: &Arc<Mutex<Inner>>) -> Vec<u8> {
    if !contains_subslice(line, b"thoughtSignature")
        && !contains_subslice(line, b"thought_signature")
    {
        return line.to_vec();
    }
    let (content, ending) = if line.ends_with(b"\r\n") {
        (&line[..line.len() - 2], &b"\r\n"[..])
    } else if line.ends_with(b"\n") {
        (&line[..line.len() - 1], &b"\n"[..])
    } else if line.ends_with(b"\r") {
        (&line[..line.len() - 1], &b"\r"[..])
    } else {
        (line, &b""[..])
    };
    if !content.starts_with(b"data:") {
        return line.to_vec();
    }
    let rest = &content[5..];
    let (prefix, payload) = if let Some(stripped) = rest.strip_prefix(b" ") {
        (&b"data: "[..], stripped)
    } else {
        (&b"data:"[..], rest)
    };
    let Ok(mut data) = serde_json::from_slice::<Value>(payload) else {
        return line.to_vec();
    };
    let mut changed = false;
    let mut found_sentinels = Vec::new();
    if let Some(candidates) = data.get_mut("candidates").and_then(Value::as_array_mut) {
        for candidate in candidates {
            if let Some(parts) = candidate
                .get_mut("content")
                .and_then(|c| c.get_mut("parts"))
                .and_then(Value::as_array_mut)
            {
                for part in parts {
                    if let Some(obj) = part.as_object_mut() {
                        for key in SIG_KEYS {
                            if let Some(val) = obj.get(*key).and_then(Value::as_str) {
                                if PLAINTEXT_SENTINELS.contains(&val) {
                                    found_sentinels.push(val.to_string());
                                    let b64 = B64.encode(val.as_bytes());
                                    obj.insert((*key).to_string(), Value::String(b64));
                                    changed = true;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if !found_sentinels.is_empty() {
        if let Ok(mut guard) = inner.lock() {
            for s in found_sentinels {
                guard.seen_sentinels.insert(s);
            }
        }
    }
    if !changed {
        return line.to_vec();
    }
    let Ok(serialized) = serde_json::to_vec(&data) else {
        return line.to_vec();
    };
    let mut out = Vec::with_capacity(prefix.len() + serialized.len() + ending.len());
    out.extend_from_slice(prefix);
    out.extend_from_slice(&serialized);
    out.extend_from_slice(ending);
    out
}

fn restore_upstream_sentinels(body: &[u8], seen: &HashSet<String>) -> Vec<u8> {
    if seen.is_empty()
        || body.is_empty()
        || (!contains_subslice(body, b"thoughtSignature")
            && !contains_subslice(body, b"thought_signature"))
    {
        return body.to_vec();
    }
    let mut lookup: HashMap<String, String> = HashMap::new();
    for sentinel in seen {
        let std_b64 = B64.encode(sentinel.as_bytes()).trim_end_matches('=').to_string();
        let url_b64 = B64_URL.encode(sentinel.as_bytes()).trim_end_matches('=').to_string();
        lookup.insert(std_b64, sentinel.clone());
        lookup.insert(url_b64, sentinel.clone());
    }
    let Ok(mut data) = serde_json::from_slice::<Value>(body) else {
        return body.to_vec();
    };
    let mut changed = false;
    if let Some(contents) = data.get_mut("contents").and_then(Value::as_array_mut) {
        for entry in contents {
            if let Some(parts) = entry.get_mut("parts").and_then(Value::as_array_mut) {
                for part in parts {
                    if let Some(obj) = part.as_object_mut() {
                        for key in SIG_KEYS {
                            if let Some(val) = obj.get(*key).and_then(Value::as_str) {
                                let trimmed = val.trim_end_matches('=');
                                if let Some(orig) = lookup.get(trimmed) {
                                    obj.insert((*key).to_string(), Value::String(orig.clone()));
                                    changed = true;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if !changed {
        return body.to_vec();
    }
    serde_json::to_vec(&data).unwrap_or_else(|_| body.to_vec())
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn notify_status(inner: &Arc<Mutex<Inner>>, text: String) {
    let cb = inner.lock().ok().and_then(|g| g.on_status.clone());
    if let Some(callback) = cb {
        callback(text);
    }
}

fn record_stat(inner: &Arc<Mutex<Inner>>, stat: CallStat) {
    if let Ok(mut guard) = inner.lock() {
        if guard.stats.len() >= STATS_LIMIT {
            guard.stats.remove(0);
        }
        guard.stats.push(stat);
    }
}

fn error_response(status: StatusCode, msg: String) -> Response<BoxBody<Bytes, Infallible>> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .body(Full::new(Bytes::from(msg)).boxed())
        .unwrap()
}

async fn handle_request(
    req: Request<Incoming>,
    inner: Arc<Mutex<Inner>>,
    client: reqwest::Client,
) -> Result<Response<BoxBody<Bytes, Infallible>>, Infallible> {
    let method = req.method().clone();
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());

    let (base_url, seen_sentinels, reused) = match inner.lock() {
        Ok(g) => (g.base_url.clone(), g.seen_sentinels.clone(), g.ever_connected),
        Err(_) => {
            return Ok(error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                r#"{"error":"proxy lock poisoned"}"#.into(),
            ));
        }
    };
    if base_url.is_empty() {
        return Ok(error_response(
            StatusCode::BAD_GATEWAY,
            r#"{"error":"未配置上游中转站地址"}"#.into(),
        ));
    }

    let req_headers = req.headers().clone();
    let raw_body = match req.into_body().collect().await {
        Ok(collected) => collected.to_bytes().to_vec(),
        Err(e) => {
            return Ok(error_response(
                StatusCode::BAD_REQUEST,
                format!(r#"{{"error":"读取请求体失败: {e}"}}"#),
            ));
        }
    };
    let forward_body = restore_upstream_sentinels(&raw_body, &seen_sentinels);
    let target_url = format!("{base_url}{path_and_query}");

    let started = Instant::now();
    let max_attempts = 10usize;
    let mut last_status = StatusCode::BAD_GATEWAY;
    let mut last_err = String::new();

    for attempt in 0..max_attempts {
        let mut builder = client.request(
            reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::POST),
            &target_url,
        );
        for (name, value) in &req_headers {
            let lower = name.as_str().to_ascii_lowercase();
            if matches!(lower.as_str(), "host" | "content-length" | "connection" | "accept-encoding") {
                continue;
            }
            if let (Ok(rn), Ok(rv)) = (
                reqwest::header::HeaderName::from_bytes(name.as_str().as_bytes()),
                reqwest::header::HeaderValue::from_bytes(value.as_bytes()),
            ) {
                builder = builder.header(rn, rv);
            }
        }
        builder = builder.header("accept-encoding", "identity");
        if !forward_body.is_empty() {
            builder = builder.body(forward_body.clone());
        }

        let resp = match builder.send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = e.to_string();
                let retry_no = inner
                    .lock()
                    .map(|mut g| {
                        g.retry_count += 1;
                        g.retry_count
                    })
                    .unwrap_or(attempt + 1);
                if attempt + 1 < max_attempts {
                    notify_status(
                        &inner,
                        format!("中转站连接波动，正在第 {retry_no} 次重试…"),
                    );
                    tokio::time::sleep(Duration::from_millis(400 * (attempt as u64 + 1).min(5))).await;
                    continue;
                }
                return Ok(error_response(
                    StatusCode::BAD_GATEWAY,
                    format!(r#"{{"error":"上游请求失败: {last_err}"}}"#),
                ));
            }
        };

        if let Ok(mut g) = inner.lock() {
            g.ever_connected = true;
        }
        let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if RETRYABLE_STATUSES.contains(&status.as_u16()) && attempt + 1 < max_attempts {
            last_status = status;
            let retry_no = inner
                .lock()
                .map(|mut g| {
                    g.retry_count += 1;
                    g.retry_count
                })
                .unwrap_or(attempt + 1);
            notify_status(
                &inner,
                format!("中转站返回 HTTP {}，正在第 {retry_no} 次重试…", status.as_u16()),
            );
            tokio::time::sleep(Duration::from_millis(500 * (attempt as u64 + 1).min(5))).await;
            continue;
        }

        let ttfb_ms = started.elapsed().as_secs_f64() * 1000.0;
        let is_sse = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(|ct| ct.to_ascii_lowercase().contains("text/event-stream"))
            .unwrap_or(false);

        let mut resp_builder = Response::builder().status(status);
        for (name, value) in resp.headers() {
            let lower = name.as_str().to_ascii_lowercase();
            if matches!(lower.as_str(), "content-length" | "transfer-encoding" | "connection") {
                continue;
            }
            resp_builder = resp_builder.header(name.as_str(), value.as_bytes());
        }

        if !is_sse {
            let body_bytes = resp.bytes().await.unwrap_or_default();
            let total_ms = started.elapsed().as_secs_f64() * 1000.0;
            record_stat(
                &inner,
                CallStat {
                    ttfb_ms,
                    first_data_ms: total_ms,
                    total_ms,
                    reused,
                },
            );
            return Ok(resp_builder.body(Full::new(body_bytes).boxed()).unwrap());
        }

        // 流式 SSE：过滤 ':' 注释心跳行，归一化明文 thoughtSignature 哨兵值。
        let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, Infallible>>(64);
        let inner_stream = inner.clone();
        tokio::spawn(async move {
            let mut stream = resp.bytes_stream();
            let mut line_buf: Vec<u8> = Vec::new();
            let mut first_data_ms: Option<f64> = None;

            while let Some(chunk_res) = stream.next().await {
                let Ok(chunk) = chunk_res else { break; };
                for &byte in chunk.iter() {
                    line_buf.push(byte);
                    if byte == b'\n' {
                        let trimmed = line_buf
                            .iter()
                            .copied()
                            .find(|b| *b != b' ' && *b != b'\t');
                        if trimmed == Some(b':') {
                            line_buf.clear();
                            continue;
                        }
                        if first_data_ms.is_none()
                            && line_buf.starts_with(b"data:")
                        {
                            first_data_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
                        }
                        let normalized = normalize_sse_data_line(&line_buf, &inner_stream);
                        line_buf.clear();
                        if tx.send(Ok(Frame::data(Bytes::from(normalized)))).await.is_err() {
                            break;
                        }
                    }
                }
            }
            if !line_buf.is_empty() {
                let normalized = normalize_sse_data_line(&line_buf, &inner_stream);
                let _ = tx.send(Ok(Frame::data(Bytes::from(normalized)))).await;
            }
            let total_ms = started.elapsed().as_secs_f64() * 1000.0;
            record_stat(
                &inner_stream,
                CallStat {
                    ttfb_ms,
                    first_data_ms: first_data_ms.unwrap_or(total_ms),
                    total_ms,
                    reused,
                },
            );
        });

        let body = BodyExt::boxed(StreamBody::new(futures_util::stream::unfold(rx, |mut r| async move {
            r.recv().await.map(|item| (item, r))
        })));
        return Ok(resp_builder.body(body).unwrap());
    }

    Ok(error_response(
        last_status,
        format!(r#"{{"error":"上游重试耗尽: {last_err}"}}"#),
    ))
}
