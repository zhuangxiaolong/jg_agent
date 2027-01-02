//! 精工 Agent 的 Antigravity Rust Sidecar。
//! 完整替代 CPython 3.13 + google-antigravity SDK + sidecar.py + sse_proxy.py。
//! stdout 只输出单行 JSON 协议事件（与 AntigravityRuntimeAdapter 完全兼容）。

mod harness;
mod job;
mod proto;
mod sse_proxy;
mod ws;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use harness::{build_initialize_event, close_harness, spawn_harness_and_connect, HarnessBundle, SDK_VERSION};
use serde_json::{json, Map, Value};
use sse_proxy::SseProxy;
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

const MAX_LINE: usize = 1024 * 1024;
const THOUGHT_HEARTBEAT_SECS: f64 = 15.0;
const STEP_STATUS_MIN_INTERVAL_SECS: f64 = 5.0;
const HARNESS_METADATA_ARGS: &[&str] = &["toolaction", "toolsummary", "tool_action", "tool_summary"];

fn emit(event: &str, payload: Value) -> Result<(), String> {
    let mut obj = Map::new();
    obj.insert("event".into(), Value::String(event.into()));
    if let Value::Object(extra) = payload {
        for (k, v) in extra {
            obj.insert(k, v);
        }
    }
    let encoded = serde_json::to_string(&Value::Object(obj)).map_err(|e| e.to_string())?;
    if encoded.len() > MAX_LINE {
        return Err("SDK 事件超过协议大小限制".into());
    }
    let stdout = std::io::stdout();
    let mut handle = stdout.lock();
    handle
        .write_all(encoded.as_bytes())
        .and_then(|_| handle.write_all(b"\n"))
        .and_then(|_| handle.flush())
        .map_err(|e| format!("写入协议事件失败: {e}"))?;
    Ok(())
}

fn sanitize_status(text: &str, api_key: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let redacted = if !api_key.is_empty() {
        collapsed.replace(api_key, "[已脱敏]")
    } else {
        collapsed
    };
    redacted.chars().take(400).collect()
}

fn format_elapsed(seconds: f64) -> String {
    let total = (seconds.floor() as u64).max(1);
    if total < 60 {
        format!("{total} 秒")
    } else {
        let m = total / 60;
        let s = total % 60;
        if s > 0 {
            format!("{m} 分 {s} 秒")
        } else {
            format!("{m} 分")
        }
    }
}

fn session_signature(req: &Value) -> Value {
    let tool_names: Vec<String> = req
        .get("tools")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.get("name").and_then(Value::as_str).map(String::from))
                .collect()
        })
        .unwrap_or_default();
    json!({
        "home": req.get("home"),
        "cwd": req.get("cwd"),
        "projectName": req.get("projectName"),
        "model": req.get("model"),
        "baseUrl": req.get("baseUrl"),
        "apiKey": req.get("apiKey"),
        "reasoning": req.get("reasoning"),
        "enableSubagents": req.get("enableSubagents").and_then(Value::as_bool).unwrap_or(false),
        "instructions": req.get("instructions"),
        "tools": tool_names,
    })
}

fn unwrap_protobuf_value(val: &Value) -> Value {
    if let Some(obj) = val.as_object() {
        if obj.len() == 1 {
            if let Some(v) = obj.get("stringValue").and_then(Value::as_str) {
                return Value::String(v.to_string());
            }
            if let Some(v) = obj.get("numberValue").and_then(Value::as_f64) {
                if let Some(n) = serde_json::Number::from_f64(v) {
                    return Value::Number(n);
                }
            }
            if let Some(v) = obj.get("boolValue").and_then(Value::as_bool) {
                return Value::Bool(v);
            }
            if obj.contains_key("nullValue") {
                return Value::Null;
            }
            if let Some(values) = obj
                .get("listValue")
                .and_then(|l| l.get("values"))
                .and_then(Value::as_array)
            {
                return Value::Array(values.iter().map(unwrap_protobuf_value).collect());
            }
            if let Some(fields) = obj
                .get("structValue")
                .and_then(|s| s.get("fields"))
                .and_then(Value::as_object)
            {
                let mut out = Map::new();
                for (k, v) in fields {
                    out.insert(k.clone(), unwrap_protobuf_value(v));
                }
                return Value::Object(out);
            }
        }
    }
    val.clone()
}

fn unwrap_protobuf_struct(val: Value) -> Value {
    if let Some(obj) = val.as_object() {
        if obj.len() == 1 {
            if let Some(fields) = obj.get("fields").and_then(Value::as_object) {
                let mut out = Map::new();
                for (k, v) in fields {
                    out.insert(k.clone(), unwrap_protobuf_value(v));
                }
                return Value::Object(out);
            }
        }
    }
    val
}

fn extract_tool_args(tc: &Value) -> Value {
    if let Some(args) = tc.get("arguments").and_then(Value::as_object) {
        return unwrap_protobuf_struct(Value::Object(args.clone()));
    }
    if let Some(raw_json) = tc.get("argumentsJson").and_then(Value::as_str) {
        if let Ok(parsed) = serde_json::from_str::<Value>(raw_json) {
            if parsed.is_object() {
                return unwrap_protobuf_struct(parsed);
            }
        }
    }
    json!({})
}

fn declared_tool_args(request: &Value) -> HashMap<String, HashSet<String>> {
    let mut map = HashMap::new();
    if let Some(tools) = request.get("tools").and_then(Value::as_array) {
        for def in tools {
            let Some(name) = def.get("name").and_then(Value::as_str) else { continue; };
            let mut declared = HashSet::new();
            if let Some(props) = def
                .get("inputSchema")
                .and_then(|s| s.get("properties"))
                .and_then(Value::as_object)
            {
                for k in props.keys() {
                    declared.insert(k.clone());
                }
            }
            map.insert(name.to_string(), declared);
        }
    }
    map
}

fn parse_u64_field(obj: &Value, key: &str) -> u64 {
    match obj.get(key) {
        Some(Value::Number(n)) => n.as_u64().unwrap_or(0),
        Some(Value::String(s)) => s.parse::<u64>().unwrap_or(0),
        _ => 0,
    }
}

struct Session {
    proxy: Option<SseProxy>,
    bundle: Option<HarnessBundle>,
    initialized: bool,
    signature: Option<Value>,
    conversation_id: Option<String>,
    pending_tools: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    cumulative_usage: Option<Value>,
    timings: Map<String, Value>,
}

impl Session {
    fn new(pending_tools: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>) -> Self {
        Self {
            proxy: None,
            bundle: None,
            initialized: false,
            signature: None,
            conversation_id: None,
            pending_tools,
            cumulative_usage: None,
            timings: Map::new(),
        }
    }

    async fn ensure_proxy(&mut self, base_url: Option<&str>) -> Result<f64, String> {
        let started = Instant::now();
        if let Some(proxy) = &self.proxy {
            if let Some(url) = base_url {
                proxy.set_base_url(url);
            }
            return Ok(0.0);
        }
        let proxy = SseProxy::start(base_url.map(String::from)).await?;
        self.proxy = Some(proxy);
        Ok(started.elapsed().as_secs_f64() * 1000.0)
    }

    async fn close_harness_bundle(&mut self) {
        self.initialized = false;
        self.signature = None;
        if let Some(mut b) = self.bundle.take() {
            close_harness(&mut b).await;
        }
    }

    async fn close_all(&mut self) {
        self.close_harness_bundle().await;
        if let Some(proxy) = self.proxy.take() {
            proxy.close();
        }
    }

    async fn prewarm(&mut self, home: &str, base_url: Option<&str>) -> Result<(), String> {
        let started = Instant::now();
        let proxy_ms = self.ensure_proxy(base_url).await?;
        let save_dir = Path::new(home).join("sessions").to_string_lossy().to_string();
        if self.bundle.is_none() {
            let bundle = spawn_harness_and_connect(&save_dir).await?;
            self.bundle = Some(bundle);
        }
        if let Some(proxy) = &self.proxy {
            if base_url.map(|u| !u.is_empty()).unwrap_or(false) {
                let p = proxy.clone();
                tokio::spawn(async move {
                    p.prewarm_connection().await;
                });
            }
        }
        self.timings.clear();
        self.timings
            .insert("prewarm_proxy_init_ms".into(), json!((proxy_ms * 10.0).round() / 10.0));
        self.timings.insert(
            "prewarm_total_ms".into(),
            json!((started.elapsed().as_secs_f64() * 10000.0).round() / 10.0),
        );
        emit("ready", json!({}))?;
        Ok(())
    }

    async fn ensure_initialized(&mut self, request: &Value) -> Result<String, String> {
        let home = request.get("home").and_then(Value::as_str).unwrap_or("");
        let save_dir = Path::new(home).join("sessions").to_string_lossy().to_string();
        let conv_id = request
            .get("nativeId")
            .or_else(|| request.get("threadId"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let sig = session_signature(request);
        let base_url = request.get("baseUrl").and_then(Value::as_str);
        let proxy_ms = self.ensure_proxy(base_url).await?;
        self.timings
            .insert("proxy_init_ms".into(), json!((proxy_ms * 10.0).round() / 10.0));

        if self.initialized
            && self.bundle.is_some()
            && self.signature.as_ref() == Some(&sig)
            && self.conversation_id.as_deref() == Some(conv_id.as_str())
        {
            self.timings.insert("agent_reused".into(), json!(1.0));
            self.timings.insert("agent_enter_ms".into(), json!(0.0));
            return Ok(self.conversation_id.clone().unwrap_or(conv_id));
        }

        self.timings.insert("agent_reused".into(), json!(0.0));
        let harness_reused = if self.bundle.is_some()
            && self.bundle.as_ref().map(|b| b.save_dir.as_str()) == Some(save_dir.as_str())
            && !self.initialized
        {
            1.0
        } else {
            self.close_harness_bundle().await;
            0.0
        };

        if self.bundle.is_none() {
            let bundle = spawn_harness_and_connect(&save_dir).await?;
            self.bundle = Some(bundle);
        }

        let proxy_url = self.proxy.as_ref().unwrap().url().to_string();
        let init_event = build_initialize_event(request, &proxy_url);
        let init_str = serde_json::to_string(&init_event).map_err(|e| e.to_string())?;

        let enter_started = Instant::now();
        let bundle = self.bundle.as_mut().unwrap();
        bundle.ws.send_text(&init_str).await?;

        let mut resolved_conv_id = conv_id.clone();
        loop {
            let raw = bundle
                .ws
                .recv_text()
                .await?
                .ok_or("localharness 在初始化握手阶段关闭连接")?;
            let msg: Value = serde_json::from_str(&raw).map_err(|e| format!("解析初始化响应失败: {e}"))?;
            if let Some(resp) = msg.get("initializeConversationResponse") {
                if let Some(cid) = resp.get("cascadeId").and_then(Value::as_str) {
                    if !cid.is_empty() {
                        resolved_conv_id = cid.to_string();
                    }
                }
                if let Some(usage) = resp.get("cumulativeUsage") {
                    self.cumulative_usage = Some(usage.clone());
                }
                break;
            }
        }

        self.timings.insert(
            "agent_enter_ms".into(),
            json!((enter_started.elapsed().as_secs_f64() * 10000.0).round() / 10.0),
        );
        self.timings.insert("harness_reused".into(), json!(harness_reused));
        self.initialized = true;
        self.signature = Some(sig);
        self.conversation_id = Some(resolved_conv_id.clone());
        Ok(resolved_conv_id)
    }

    async fn run_turn(&mut self, request: &Value) -> Result<Value, String> {
        let turn_started = Instant::now();
        let prewarm_timings: Map<String, Value> = self
            .timings
            .iter()
            .filter(|(k, _)| k.starts_with("prewarm_"))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        self.timings.clear();

        if let Some(proxy) = &self.proxy {
            proxy.reset_turn_state();
        }
        let conv_id = self.ensure_initialized(request).await?;
        if let Some(proxy) = &self.proxy {
            proxy.reset_turn_state();
        }
        self.timings.insert(
            "local_setup_ms".into(),
            json!((turn_started.elapsed().as_secs_f64() * 10000.0).round() / 10.0),
        );

        let api_key = request.get("apiKey").and_then(Value::as_str).unwrap_or("").to_string();
        let last_status = Arc::new(Mutex::new((String::new(), Instant::now())));
        let api_key_cb = api_key.clone();
        let last_status_cb = last_status.clone();
        if let Some(proxy) = &self.proxy {
            proxy.set_status_callback(Some(Arc::new(move |text: String| {
                let cleaned = sanitize_status(&text, &api_key_cb);
                if cleaned.is_empty() {
                    return;
                }
                let mut guard = match last_status_cb.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if guard.0 == cleaned && guard.1.elapsed().as_secs_f64() < 1.0 {
                    return;
                }
                guard.0 = cleaned.clone();
                guard.1 = Instant::now();
                let _ = emit("status", json!({ "text": cleaned }));
            })));
        }

        // 构造 userInput.parts
        let mut parts = Vec::new();
        let prompt_text = request.get("prompt").and_then(Value::as_str).unwrap_or("");
        parts.push(json!({ "text": prompt_text }));
        if let Some(images) = request.get("images").and_then(Value::as_array) {
            for img in images {
                let img_path = img.get("path").and_then(Value::as_str).unwrap_or("");
                let mime = img.get("mimeType").and_then(Value::as_str).unwrap_or("");
                let p = Path::new(img_path);
                if !p.is_absolute()
                    || !matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp")
                {
                    return Err("图片输入路径或类型无效".into());
                }
                let bytes = std::fs::read(p).map_err(|e| format!("读取图片失败: {e}"))?;
                if bytes.is_empty() || bytes.len() > 20 * 1024 * 1024 {
                    return Err("图片为空或超过 20 MiB".into());
                }
                parts.push(json!({
                    "media": {
                        "mimeType": mime,
                        "data": B64.encode(&bytes)
                    }
                }));
            }
        }

        let declared_map = declared_tool_args(request);
        let turn_event = json!({ "userInput": { "parts": parts } });
        let turn_str = serde_json::to_string(&turn_event).map_err(|e| e.to_string())?;

        let chat_started = Instant::now();
        let bundle = self.bundle.as_mut().unwrap();
        bundle.ws.send_text(&turn_str).await?;
        self.timings.insert(
            "chat_dispatch_ms".into(),
            json!((chat_started.elapsed().as_secs_f64() * 10000.0).round() / 10.0),
        );

        let mut thinking_started: Option<Instant> = None;
        let mut last_thought_emit: Option<Instant> = None;
        let mut thinking_step: u64 = 0;
        let mut tool_call_count: u64 = 0;
        let mut awaiting_next_step = true;
        let mut subagent_calls: HashMap<String, String> = HashMap::new();
        let mut step_text_len: HashMap<String, usize> = HashMap::new();
        let mut stop_reason = String::new();
        let mut turn_usage: Option<Value> = None;
        let mut first_chunk_recorded = false;
        let mut first_token_recorded = false;
        let mut last_error: Option<String> = None;

        // 用于后台并发 tool_result 回传
        let (ws_out_tx, mut ws_out_rx) = mpsc::channel::<String>(64);

        loop {
            while let Ok(reply_json) = ws_out_rx.try_recv() {
                bundle.ws.send_text(&reply_json).await?;
            }

            let raw_opt = tokio::select! {
                reply = ws_out_rx.recv() => {
                    if let Some(reply_json) = reply {
                        bundle.ws.send_text(&reply_json).await?;
                    }
                    continue;
                }
                msg = bundle.ws.recv_text() => msg?
            };

            let Some(raw) = raw_opt else {
                break;
            };
            if !first_chunk_recorded {
                first_chunk_recorded = true;
                self.timings.insert(
                    "first_chunk_ms".into(),
                    json!((turn_started.elapsed().as_secs_f64() * 10000.0).round() / 10.0),
                );
            }

            let Ok(event) = serde_json::from_str::<Value>(&raw) else { continue; };

            if let Some(hook_req) = event.get("callHookRequest") {
                let req_id = hook_req.get("requestId").and_then(Value::as_str).unwrap_or("");
                let resp = json!({
                    "callHookResponse": {
                        "requestId": req_id,
                        "emptyResult": {}
                    }
                });
                let _ = bundle.ws.send_text(&resp.to_string()).await;
                continue;
            }

            if let Some(usage_update) = event.get("usageUpdate") {
                if let Some(total) = usage_update.get("total") {
                    turn_usage = Some(total.clone());
                    self.cumulative_usage = Some(total.clone());
                }
                continue;
            }

            if let Some(tc) = event.get("toolCall") {
                thinking_started = None;
                awaiting_next_step = true;
                tool_call_count += 1;

                let call_id = tc.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let tool_name = tc.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                let declared = declared_map.get(&tool_name);
                let strip_meta = |val: Value| -> Value {
                    if let Value::Object(map) = val {
                        let mut out = Map::new();
                        for (k, v) in map {
                            let is_declared = declared.map(|d| d.contains(&k)).unwrap_or(false);
                            let lower = k.to_ascii_lowercase();
                            if is_declared || !HARNESS_METADATA_ARGS.contains(&lower.as_str()) {
                                out.insert(k, v);
                            }
                        }
                        Value::Object(out)
                    } else {
                        val
                    }
                };
                let raw_args = strip_meta(extract_tool_args(tc));
                let cleaned_args = if declared.map(|d| d.contains("fields")).unwrap_or(false) {
                    raw_args
                } else {
                    strip_meta(unwrap_protobuf_struct(raw_args))
                };

                let bridge_id = Uuid::new_v4().to_string();
                let (tx, rx) = oneshot::channel::<Value>();
                if let Ok(mut pending) = self.pending_tools.lock() {
                    pending.insert(bridge_id.clone(), tx);
                }
                emit(
                    "tool",
                    json!({
                        "call": {
                            "id": bridge_id,
                            "name": tool_name,
                            "args": cleaned_args
                        }
                    }),
                )?;

                let ws_tx = ws_out_tx.clone();
                let pending_ref = self.pending_tools.clone();
                let bid = bridge_id.clone();
                tokio::spawn(async move {
                    let res = rx.await;
                    if let Ok(mut pending) = pending_ref.lock() {
                        pending.remove(&bid);
                    }
                    let reply = match res {
                        Ok(data) => {
                            let resp_json = serde_json::to_string(&json!({ "result": data }))
                                .unwrap_or_else(|_| "{}".into());
                            json!({
                                "toolResponse": {
                                    "id": call_id,
                                    "responseJson": resp_json
                                }
                            })
                        }
                        Err(_) => json!({
                            "toolResponse": {
                                "id": call_id,
                                "errorMessage": "工具执行通道已关闭"
                            }
                        }),
                    };
                    let _ = ws_tx.send(reply.to_string()).await;
                });
                continue;
            }

            if let Some(su) = event.get("stepUpdate") {
                let source = su.get("source").and_then(Value::as_str).unwrap_or("");
                if source == "SOURCE_USER" || source == "SOURCE_SYSTEM" {
                    continue;
                }
                let traj_id = su.get("trajectoryId").and_then(Value::as_str).unwrap_or("");
                let step_idx = su.get("stepIndex").and_then(Value::as_u64).unwrap_or(0);
                let step_key = format!("{traj_id}:{step_idx}");

                if let Some(delta) = su.get("textDelta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        thinking_started = None;
                        if !first_token_recorded {
                            first_token_recorded = true;
                            self.timings.insert(
                                "first_token_ms".into(),
                                json!((turn_started.elapsed().as_secs_f64() * 10000.0).round() / 10.0),
                            );
                        }
                        *step_text_len.entry(step_key.clone()).or_insert(0) += delta.len();
                        emit_text_chunks(delta)?;
                    }
                } else if let Some(full_text) = su.get("text").and_then(Value::as_str) {
                    let prev_len = *step_text_len.get(&step_key).unwrap_or(&0);
                    if full_text.len() > prev_len {
                        let tail = &full_text[prev_len..];
                        thinking_started = None;
                        if !first_token_recorded {
                            first_token_recorded = true;
                            self.timings.insert(
                                "first_token_ms".into(),
                                json!((turn_started.elapsed().as_secs_f64() * 10000.0).round() / 10.0),
                            );
                        }
                        step_text_len.insert(step_key.clone(), full_text.len());
                        emit_text_chunks(tail)?;
                    }
                }

                if su.get("thinkingDelta").is_some() || su.get("thinking").is_some() {
                    let now = Instant::now();
                    if thinking_started.is_none() {
                        thinking_started = Some(now);
                        if awaiting_next_step {
                            thinking_step += 1;
                            awaiting_next_step = false;
                        }
                        let min_gap = if tool_call_count > 0 {
                            STEP_STATUS_MIN_INTERVAL_SECS
                        } else {
                            THOUGHT_HEARTBEAT_SECS
                        };
                        let should_emit = last_thought_emit
                            .map(|prev| now.duration_since(prev).as_secs_f64() >= min_gap)
                            .unwrap_or(true);
                        if should_emit {
                            last_thought_emit = Some(now);
                            let msg = if thinking_step <= 1 && tool_call_count == 0 {
                                "Antigravity 正在思考…".to_string()
                            } else {
                                let mut segs = vec![format!("第 {} 步", thinking_step.max(1))];
                                if tool_call_count > 0 {
                                    segs.push(format!("已调用 {tool_call_count} 次工具"));
                                }
                                segs.push(format!("已用时 {}", format_elapsed(turn_started.elapsed().as_secs_f64())));
                                format!("Antigravity 正在思考（{}）…", segs.join(" · "))
                            };
                            let _ = emit("status", json!({ "text": sanitize_status(&msg, &api_key) }));
                        }
                    } else if last_thought_emit
                        .map(|prev| now.duration_since(prev).as_secs_f64() >= THOUGHT_HEARTBEAT_SECS)
                        .unwrap_or(false)
                    {
                        last_thought_emit = Some(now);
                        let mut segs = vec![format!("第 {} 步", thinking_step.max(1))];
                        if tool_call_count > 0 {
                            segs.push(format!("已调用 {tool_call_count} 次工具"));
                        }
                        segs.push(format!("已用时 {}", format_elapsed(turn_started.elapsed().as_secs_f64())));
                        let msg = format!("Antigravity 正在持续思考（{}）…", segs.join(" · "));
                        let _ = emit("status", json!({ "text": sanitize_status(&msg, &api_key) }));
                    }
                }

                if let Some(sub) = su.get("invokeSubagent") {
                    let state = su.get("state").and_then(Value::as_str).unwrap_or("");
                    if state == "STATE_ACTIVE" {
                        let sub_name = sub
                            .get("subagentType")
                            .or_else(|| sub.get("typeName"))
                            .or_else(|| sub.get("name"))
                            .or_else(|| sub.get("role"))
                            .and_then(Value::as_str)
                            .unwrap_or("subagent")
                            .chars()
                            .take(120)
                            .collect::<String>();
                        let detail = sub
                            .get("role")
                            .or_else(|| sub.get("description"))
                            .or_else(|| sub.get("prompt"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .chars()
                            .take(300)
                            .collect::<String>();
                        subagent_calls.insert(step_key.clone(), sub_name.clone());
                        let _ = emit("subagent", json!({ "action": "start", "name": sub_name, "detail": detail }));
                    } else if matches!(state, "STATE_DONE" | "STATE_ERROR") {
                        let sub_name = subagent_calls
                            .remove(&step_key)
                            .unwrap_or_else(|| "subagent".into());
                        let detail = su
                            .get("errorMessage")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .chars()
                            .take(300)
                            .collect::<String>();
                        let _ = emit("subagent", json!({ "action": "done", "name": sub_name, "detail": detail }));
                    }
                }
                continue;
            }

            if let Some(tsu) = event.get("trajectoryStateUpdate") {
                let traj_id = tsu.get("trajectoryId").and_then(Value::as_str).unwrap_or("");
                let is_subagent = !conv_id.is_empty() && !traj_id.is_empty() && traj_id != conv_id;
                if is_subagent {
                    continue;
                }
                if let Some(sr) = tsu.get("stopReason").and_then(Value::as_str) {
                    stop_reason = sr.to_string();
                }
                let state = tsu.get("state").and_then(Value::as_str).unwrap_or("");
                if state == "STATE_FULLY_IDLE" {
                    if let Some(err) = tsu.get("error").and_then(Value::as_str) {
                        if !err.is_empty() {
                            last_error = Some(err.to_string());
                        }
                    }
                    break;
                } else if state == "STATE_CANCELLED" {
                    let msg = tsu
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("Turn cancelled");
                    last_error = Some(msg.to_string());
                    break;
                }
            }
        }

        if let Some(proxy) = &self.proxy {
            proxy.set_status_callback(None);
        }

        if let Some(err) = last_error {
            return Err(err);
        }
        if !stop_reason.is_empty() && stop_reason != "STOP_REASON_UNSPECIFIED" {
            return Err(format!("SDK 未正常完成：{stop_reason}"));
        }

        let mut timings = Map::new();
        for (k, v) in prewarm_timings {
            timings.insert(k, v);
        }
        for (k, v) in &self.timings {
            timings.insert(k.clone(), v.clone());
        }
        timings.insert(
            "turn_total_ms".into(),
            json!((turn_started.elapsed().as_secs_f64() * 10000.0).round() / 10.0),
        );
        if let Some(proxy) = &self.proxy {
            let calls = proxy.take_stats();
            timings.insert("model_calls".into(), json!(calls.len() as f64));
            if let Some(first) = calls.first() {
                timings.insert("model_first_ttfb_ms".into(), json!((first.ttfb_ms * 10.0).round() / 10.0));
                timings.insert("model_first_data_ms".into(), json!((first.first_data_ms * 10.0).round() / 10.0));
                let sum_total: f64 = calls.iter().map(|c| c.total_ms).sum();
                timings.insert("model_total_ms".into(), json!((sum_total * 10.0).round() / 10.0));
                let reused_count = calls.iter().filter(|c| c.reused).count() as f64;
                timings.insert("model_reused_connections".into(), json!(reused_count));
            }
        }

        let mut result = json!({
            "conversation_id": conv_id,
            "timings": Value::Object(timings),
        });
        if let Some(u) = turn_usage.as_ref().or(self.cumulative_usage.as_ref()) {
            let input_tokens = parse_u64_field(u, "promptTokenCount");
            let candidates = parse_u64_field(u, "candidatesTokenCount");
            let thoughts = parse_u64_field(u, "thoughtsTokenCount");
            let cached = parse_u64_field(u, "cachedContentTokenCount");
            result["usage"] = json!({
                "input_tokens": input_tokens,
                "output_tokens": candidates + thoughts,
                "cache_read_tokens": cached
            });
            if thoughts > 0 {
                result["timings"]["thoughts_tokens"] = json!(thoughts as f64);
            }
        }
        Ok(result)
    }
}

fn emit_text_chunks(text: &str) -> Result<(), String> {
    let mut start = 0;
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    while start < chars.len() {
        let end = (start + 4096).min(chars.len());
        let byte_start = chars[start].0;
        let byte_end = if end < chars.len() {
            chars[end].0
        } else {
            text.len()
        };
        emit("delta", json!({ "text": &text[byte_start..byte_end] }))?;
        start = end;
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() == 2 && args[1] == "--probe" {
        println!("{SDK_VERSION}");
        return;
    }

    if let Err(e) = job::bind_windows_job() {
        let _ = emit("error", json!({ "text": format!("Job Object 绑定失败: {e}") }));
        std::process::exit(1);
    }

    let pending_tools: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let (ctrl_tx, mut ctrl_rx) = mpsc::channel::<Option<Value>>(32);

    // 独立 stdin 读取任务：即时分发 tool_result，控制事件送入 ctrl_rx
    let pending_listener = pending_tools.clone();
    tokio::spawn(async move {
        let stdin = tokio::io::stdin();
        let mut reader = BufReader::with_capacity(64 * 1024, stdin);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => {
                    let _ = ctrl_tx.send(None).await;
                    break;
                }
                Ok(_) => {
                    if line.len() > MAX_LINE {
                        let _ = emit("error", json!({ "text": "精工协议输入超过大小限制" }));
                        let _ = ctrl_tx.send(None).await;
                        break;
                    }
                    let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                        let _ = emit("error", json!({ "text": "无法解析 Sidecar 输入 JSON" }));
                        let _ = ctrl_tx.send(None).await;
                        break;
                    };
                    let event = msg.get("event").and_then(Value::as_str).unwrap_or("");
                    if event == "tool_result" {
                        let id = msg.get("id").and_then(Value::as_str).unwrap_or("");
                        let tx_opt = pending_listener
                            .lock()
                            .ok()
                            .and_then(|mut map| map.remove(id));
                        if let Some(tx) = tx_opt {
                            let data = msg.get("data").cloned().unwrap_or(Value::Null);
                            let _ = tx.send(data);
                        }
                    } else if matches!(event, "prewarm" | "turn" | "shutdown") {
                        if ctrl_tx.send(Some(msg)).await.is_err() {
                            break;
                        }
                    } else {
                        let _ = emit("error", json!({ "text": "收到未知的 Sidecar 协议事件" }));
                        let _ = ctrl_tx.send(None).await;
                        break;
                    }
                }
            }
        }
    });

    let mut session = Session::new(pending_tools);
    let mut last_api_key = String::new();
    let mut exit_code = 0;

    while let Some(Some(request)) = ctrl_rx.recv().await {
        let event = request.get("event").and_then(Value::as_str).unwrap_or("");
        match event {
            "shutdown" => break,
            "prewarm" => {
                let home = request.get("home").and_then(Value::as_str).unwrap_or("");
                let base_url = request.get("baseUrl").and_then(Value::as_str);
                if let Err(e) = session.prewarm(home, base_url).await {
                    let msg = if !last_api_key.is_empty() {
                        e.replace(&last_api_key, "[已脱敏]")
                    } else {
                        e
                    };
                    let _ = emit("error", json!({ "text": msg }));
                    exit_code = 1;
                    break;
                }
            }
            "turn" => {
                if let Some(k) = request.get("apiKey").and_then(Value::as_str) {
                    if !k.is_empty() {
                        last_api_key = k.to_string();
                    }
                }
                match session.run_turn(&request).await {
                    Ok(result) => {
                        if emit("result", result).is_err() {
                            exit_code = 1;
                            break;
                        }
                        if !request.get("persistent").and_then(Value::as_bool).unwrap_or(false) {
                            break;
                        }
                    }
                    Err(e) => {
                        let msg = if !last_api_key.is_empty() {
                            e.replace(&last_api_key, "[已脱敏]")
                        } else {
                            e
                        };
                        let _ = emit("error", json!({ "text": msg.chars().take(3000).collect::<String>() }));
                        exit_code = 1;
                        break;
                    }
                }
            }
            _ => break,
        }
    }

    session.close_all().await;
    if exit_code != 0 {
        std::process::exit(exit_code);
    }
}
