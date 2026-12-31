//! localharness.exe 进程管理、stdio Protobuf 握手、WS 连接与配置构造。

use crate::proto::{decode_output_config, encode_input_config, ClientInfo};
use crate::ws::WsClient;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};

pub const SDK_VERSION: &str = "0.1.24";

const SUBAGENT_READONLY_TOOLS: &[&str] = &[
    "list_project_files",
    "search_project_files",
    "read_project_file",
    "search_dictionary",
    "read_dictionary",
    "list_authorized_directories",
    "read_authorized_file",
];

pub struct HarnessBundle {
    pub save_dir: String,
    pub child: Child,
    pub ws: WsClient,
    #[allow(dead_code)]
    pub ws_url: String,
}

pub fn resolve_harness_binary() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("ANTIGRAVITY_HARNESS_PATH") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Ok(p);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidates = [
                dir.join("localharness.exe"),
                dir.join("bin").join("localharness.exe"),
                dir.join("python")
                    .join("Lib")
                    .join("site-packages")
                    .join("google")
                    .join("antigravity")
                    .join("bin")
                    .join("localharness.exe"),
            ];
            for c in candidates {
                if c.is_file() {
                    return Ok(c);
                }
            }
        }
    }
    Err("未找到 localharness.exe，请检查运行时目录或设置 ANTIGRAVITY_HARNESS_PATH".into())
}

pub async fn spawn_harness_and_connect(save_dir: &str) -> Result<HarnessBundle, String> {
    let binary = resolve_harness_binary()?;
    std::fs::create_dir_all(save_dir).map_err(|e| format!("创建会话目录失败: {e}"))?;

    let mut cmd = Command::new(&binary);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW
        cmd.creation_flags(0x08000000);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 localharness.exe 失败: {e}"))?;

    let mut stdin = child.stdin.take().ok_or("获取 localharness stdin 失败")?;
    let mut stdout = child.stdout.take().ok_or("获取 localharness stdout 失败")?;

    // 后台排空 stderr，避免管道写满阻塞 Go 进程
    if let Some(mut stderr) = child.stderr.take() {
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            loop {
                match stderr.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let _ = std::io::Write::write_all(&mut std::io::stderr(), &buf[..n]);
                    }
                }
            }
        });
    }

    let client_info = ClientInfo {
        language: "rust",
        version: SDK_VERSION,
        language_version: "1.80",
        os: if cfg!(windows) { "windows" } else { std::env::consts::OS },
        os_version: "",
    };
    let encoded = encode_input_config(save_dir, &client_info);
    let len_bytes = (encoded.len() as u32).to_le_bytes();
    stdin
        .write_all(&len_bytes)
        .await
        .map_err(|e| format!("写入 InputConfig 长度失败: {e}"))?;
    stdin
        .write_all(&encoded)
        .await
        .map_err(|e| format!("写入 InputConfig 失败: {e}"))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("刷新 InputConfig 失败: {e}"))?;

    // 把 stdin 挂回 child，维持进程生命周期（关闭 stdin 会触发 Go 优雅退出）
    child.stdin = Some(stdin);

    let mut out_len_buf = [0u8; 4];
    stdout
        .read_exact(&mut out_len_buf)
        .await
        .map_err(|e| format!("读取 OutputConfig 长度失败: {e}"))?;
    let out_len = u32::from_le_bytes(out_len_buf) as usize;
    let mut out_buf = vec![0u8; out_len];
    stdout
        .read_exact(&mut out_buf)
        .await
        .map_err(|e| format!("读取 OutputConfig 失败: {e}"))?;
    child.stdout = Some(stdout);

    let output_cfg = decode_output_config(&out_buf)?;
    let port = output_cfg.port as u16;

    let mut last_err = String::new();
    for attempt in 0..5u32 {
        for host in ["localhost", "127.0.0.1"] {
            match WsClient::connect(host, port, &output_cfg.api_key).await {
                Ok(ws) => {
                    return Ok(HarnessBundle {
                        save_dir: save_dir.to_string(),
                        child,
                        ws,
                        ws_url: format!("ws://{host}:{port}/"),
                    });
                }
                Err(e) => last_err = e,
            }
        }
        tokio::time::sleep(Duration::from_millis(100 * (1u64 << attempt))).await;
    }

    let _ = child.kill().await;
    Err(format!("连接 localharness WebSocket 失败: {last_err}"))
}

pub async fn close_harness(bundle: &mut HarnessBundle) {
    let _ = bundle.ws.send_close().await;
    drop(bundle.child.stdin.take());
    let wait_res = tokio::time::timeout(Duration::from_millis(800), bundle.child.wait()).await;
    if wait_res.is_err() {
        let _ = bundle.child.kill().await;
        let _ = bundle.child.wait().await;
    }
}

pub fn build_default_subagents(definitions: &[Value], project_name: Option<&str>) -> Vec<Value> {
    let readonly_set: HashSet<&str> = SUBAGENT_READONLY_TOOLS.iter().copied().collect();
    let readonly_tools: Vec<Value> = definitions
        .iter()
        .filter(|d| {
            d.get("name")
                .and_then(Value::as_str)
                .map(|n| readonly_set.contains(n))
                .unwrap_or(false)
        })
        .map(tool_def_to_proto_json)
        .collect();

    let mount_note = match project_name {
        Some(name) if !name.is_empty() => format!(
            "当前会话已真实挂载项目代码仓「{name}」，SDK 私有目录仅用于隔离。严禁在未调用 search_project_files 或 list_project_files 前声称未挂载代码仓或工作区为空。"
        ),
        _ => String::new(),
    };
    let common_rule = format!(
        "{mount_note}你只负责只读分析与取证，不得修改工作区文件或执行写操作。请调用已提供的项目文件/字典工具（search_project_files、list_project_files、read_project_file、search_dictionary、read_dictionary）读取真实代码与配置，结论必须附带相对路径、关键符号或行号证据。"
    );

    let specs = [
        (
            "requirement_analyst",
            "需求与业务分析专家：拆分用户需求、识别业务边界、验收标准、数据字典口径与潜在歧义。",
            format!("你是精工Agent的需求与业务分析专家。{common_rule}"),
        ),
        (
            "architecture_researcher",
            "架构与代码调研专家：并行探索前后端模块结构、调用链、接口契约、数据表与影响面。",
            format!("你是精工Agent的架构与代码调研专家。{common_rule}"),
        ),
        (
            "code_reviewer",
            "代码与风险审查专家：审查实现方案或变更的兼容性、权限安全、事务与并发边界及回归风险。",
            format!("你是精工Agent的代码与风险审查专家。{common_rule}"),
        ),
        (
            "test_analyst",
            "测试与验证分析专家：盘点现有测试覆盖、梳理回归检查清单、构建与验证步骤及边界用例。",
            format!("你是精工Agent的测试与验证分析专家。{common_rule}"),
        ),
    ];

    specs
        .into_iter()
        .map(|(name, desc, inst)| {
            json!({
                "name": name,
                "description": desc,
                "systemInstructions": {
                    "custom": { "part": [{ "text": inst }] }
                },
                "harnessSideTools": {
                    "subagents": { "enabled": false }
                },
                "tools": readonly_tools,
                "agentBehavior": "AGENT_BEHAVIOR_AUTONOMOUS"
            })
        })
        .collect()
}

pub fn tool_def_to_proto_json(def: &Value) -> Value {
    let name = def.get("name").and_then(Value::as_str).unwrap_or("");
    let description = def.get("description").and_then(Value::as_str).unwrap_or("");
    let schema = def
        .get("inputSchema")
        .cloned()
        .unwrap_or_else(|| json!({"type": "object"}));
    json!({
        "name": name,
        "description": description,
        "parametersJsonSchema": serde_json::to_string(&schema).unwrap_or_else(|_| "{}".into())
    })
}

pub fn build_initialize_event(request: &Value, proxy_url: &str) -> Value {
    let home = request.get("home").and_then(Value::as_str).unwrap_or("");
    let cwd = request.get("cwd").and_then(Value::as_str).unwrap_or(".");
    let cwd_posix = Path::new(cwd).to_string_lossy().replace('\\', "/");
    let app_data_dir = Path::new(home).join("harness").to_string_lossy().to_string();
    let conversation_id = request
        .get("nativeId")
        .or_else(|| request.get("threadId"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let is_resume = request.get("nativeId").and_then(Value::as_str).is_some();
    let model = request.get("model").and_then(Value::as_str).unwrap_or("");
    let api_key = request.get("apiKey").and_then(Value::as_str).unwrap_or("");
    let enable_subagents = request
        .get("enableSubagents")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let persistent = request
        .get("persistent")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let definitions = request
        .get("tools")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let tools_json: Vec<Value> = definitions.iter().map(tool_def_to_proto_json).collect();

    let mut rules = vec![json!({
        "tool": "*",
        "serverName": "",
        "name": "deny_all",
        "decision": "POLICY_DECISION_DENY",
        "denyReason": "",
        "isDynamic": false,
        "ruleId": ""
    })];
    for def in definitions {
        if let Some(name) = def.get("name").and_then(Value::as_str) {
            rules.push(json!({
                "tool": name,
                "serverName": "",
                "name": name,
                "decision": "POLICY_DECISION_ALLOW",
                "denyReason": "",
                "isDynamic": false,
                "ruleId": ""
            }));
        }
    }
    if enable_subagents {
        rules.push(json!({
            "tool": "invoke_subagent",
            "serverName": "",
            "name": "invoke_subagent",
            "decision": "POLICY_DECISION_ALLOW",
            "denyReason": "",
            "isDynamic": false,
            "ruleId": ""
        }));
    }

    let max_model_calls = request
        .get("maxModelCalls")
        .and_then(Value::as_u64)
        .map(|v| v.min(80))
        .unwrap_or(if persistent { 1000 } else { 80 });
    let max_tool_calls = if persistent {
        2000
    } else if enable_subagents {
        300
    } else {
        120
    };

    let thinking_level = match request.get("reasoning").and_then(Value::as_str) {
        Some("minimal") => Some("MINIMAL"),
        Some("low") => Some("LOW"),
        Some("medium") => Some("MEDIUM"),
        Some("high") => Some("HIGH"),
        Some("xhigh") => Some("EXTRA_HIGH"),
        _ => None,
    };

    let mut endpoint = json!({
        "baseUrl": proxy_url,
        "httpHeaders": { "Authorization": format!("Bearer {api_key}") },
        "apiKey": api_key
    });
    if let Some(level) = thinking_level {
        endpoint["options"] = json!({ "thinkingLevel": level });
    }

    let mut subagents_cfg = json!({ "enabled": enable_subagents });
    if enable_subagents {
        subagents_cfg["maxNestingDepth"] = json!(1);
    }

    let mut config = json!({
        "cascadeId": conversation_id,
        "tools": tools_json,
        "harnessSideTools": {
            "subagents": subagents_cfg
        },
        "workspaces": [{
            "filesystemWorkspace": { "directory": cwd_posix }
        }],
        "appDataDir": app_data_dir,
        "models": [{
            "name": model,
            "geminiApiEndpoint": endpoint
        }],
        "sessionContinuationMode": if is_resume { "RESUME" } else { "CREATE_OR_RESUME" },
        "retryConfig": {
            "apiRetry": {
                "maxRetries": 10,
                "initialSleepDurationMs": 1000
            }
        },
        "policyConfig": {
            "rules": rules,
            "workspaceContainment": "WORKSPACE_CONTAINMENT_UNSPECIFIED"
        },
        "budgetConfig": {
            "maxModelCalls": max_model_calls,
            "maxToolCalls": max_tool_calls,
            "scope": "BUDGET_SCOPE_FORWARD_LOOKING"
        }
    });

    if let Some(inst) = request.get("instructions").and_then(Value::as_str) {
        if !inst.is_empty() {
            config["systemInstructions"] = json!({
                "custom": { "part": [{ "text": inst }] }
            });
        }
    }

    if enable_subagents {
        let project_name = request.get("projectName").and_then(Value::as_str);
        config["customSubagents"] = json!(build_default_subagents(definitions, project_name));
    }

    json!({ "config": config })
}
