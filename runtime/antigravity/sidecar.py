"""精工 Agent 的 Antigravity SDK 子进程。stdout 只发送协议事件。"""

import asyncio
import ctypes
from ctypes import wintypes
import importlib.metadata
import json
from pathlib import Path
import sys
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))

from google.antigravity import (
    Agent,
    CapabilitiesConfig,
    GeminiAPIEndpoint,
    GeminiModelOptions,
    LocalAgentConfig,
    ModelAPIRetryConfig,
    ModelOutputRetryConfig,
    ModelTarget,
    RetryConfig,
    ThinkingLevel,
    policy,
    types,
)
from google.antigravity.connections.local import local_connection as local_conn
from google.antigravity.tools.tool_runner import ToolWithSchema
from sse_proxy import GeminiSseProxy

MAX_LINE = 1024 * 1024
PROTOCOL = sys.stdout
SUBAGENT_READONLY_TOOLS = {
    "list_project_files",
    "read_project_file",
    "search_dictionary",
    "read_dictionary",
    "list_authorized_directories",
    "read_authorized_file",
}


def build_default_subagents(definitions):
    """构造精工专业只读子 Agent，复用主会话已注册的只读项目/字典/文档工具。"""
    readonly_tools = [d["name"] for d in definitions if d.get("name") in SUBAGENT_READONLY_TOOLS]
    common_rule = (
        "你只负责只读分析与取证，不得修改工作区文件或执行写操作。"
        "请调用已提供的项目文件/字典工具读取真实代码与配置，结论必须附带相对路径、关键符号或行号证据。"
    )
    specs = [
        (
            "requirement_analyst",
            "需求与业务分析专家：拆分用户需求、识别业务边界、验收标准、数据字典口径与潜在歧义。",
            f"你是精工Agent的需求与业务分析专家。{common_rule}",
        ),
        (
            "architecture_researcher",
            "架构与代码调研专家：并行探索前后端模块结构、调用链、接口契约、数据表与影响面。",
            f"你是精工Agent的架构与代码调研专家。{common_rule}",
        ),
        (
            "code_reviewer",
            "代码与风险审查专家：审查实现方案或变更的兼容性、权限安全、事务与并发边界及回归风险。",
            f"你是精工Agent的代码与风险审查专家。{common_rule}",
        ),
        (
            "test_analyst",
            "测试与验证分析专家：盘点现有测试覆盖、梳理回归检查清单、构建与验证步骤及边界用例。",
            f"你是精工Agent的测试与验证分析专家。{common_rule}",
        ),
    ]
    return [
        types.SubagentConfig(
            name=name,
            description=description,
            system_instructions=instructions,
            capabilities=types.SubagentCapabilities(enabled_tools=[]),
            tools=readonly_tools,
        )
        for name, description, instructions in specs
    ]


def bind_windows_job():
    """让 Windows 在 Sidecar 异常退出时回收其整个进程树。"""
    if sys.platform != "win32":
        return

    class BasicLimits(ctypes.Structure):
        _fields_ = [
            ("per_process_time", ctypes.c_longlong), ("per_job_time", ctypes.c_longlong),
            ("flags", wintypes.DWORD), ("min_working_set", ctypes.c_size_t),
            ("max_working_set", ctypes.c_size_t), ("active_process_limit", wintypes.DWORD),
            ("affinity", ctypes.c_size_t), ("priority_class", wintypes.DWORD),
            ("scheduling_class", wintypes.DWORD),
        ]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [
            ("basic", BasicLimits), ("io_counters", ctypes.c_ulonglong * 6),
            ("process_memory", ctypes.c_size_t), ("job_memory", ctypes.c_size_t),
            ("peak_process", ctypes.c_size_t), ("peak_job", ctypes.c_size_t),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
    kernel.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel.CreateJobObjectW(None, None)
    limits = ExtendedLimits()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not handle or not kernel.SetInformationJobObject(handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)) or not kernel.AssignProcessToJobObject(handle, kernel.GetCurrentProcess()):
        error = ctypes.WinError(ctypes.get_last_error())
        if handle:
            kernel.CloseHandle(handle)
        raise error
    # 句柄由系统在 Sidecar 退出时关闭。


def emit(event, **payload):
    encoded = json.dumps({"event": event, **payload}, ensure_ascii=True)
    if len(encoded) > MAX_LINE:
        raise ValueError("SDK 事件超过协议大小限制")
    PROTOCOL.write(encoded + "\n")
    PROTOCOL.flush()


async def receive(reader):
    line = await asyncio.to_thread(reader.readline, MAX_LINE + 1)
    if not line:
        return None
    if len(line) > MAX_LINE or not line.endswith(b"\n"):
        raise ValueError("精工协议输入超过大小限制")
    return json.loads(line)


class ToolBridge:
    def __init__(self):
        self.pending = {}
        self.control_queue = asyncio.Queue()

    def tool(self, definition):
        async def invoke(**args):
            identifier = str(uuid.uuid4())
            future = asyncio.get_running_loop().create_future()
            self.pending[identifier] = future
            try:
                emit("tool", call={"id": identifier, "name": definition["name"], "args": args})
                return await future
            finally:
                self.pending.pop(identifier, None)

        invoke.__name__ = definition["name"]
        invoke.__doc__ = definition["description"]
        return ToolWithSchema(invoke, input_schema=definition["inputSchema"])

    def fail_pending(self, exc):
        for future in list(self.pending.values()):
            if not future.done():
                future.set_exception(exc)
        self.pending.clear()

    async def listen(self):
        try:
            while True:
                message = await receive(sys.stdin.buffer)
                if message is None:
                    self.fail_pending(ValueError("精工协议输入结束"))
                    await self.control_queue.put(None)
                    return
                event = message.get("event")
                if event == "tool_result":
                    future = self.pending.get(message.get("id"))
                    if future is None or future.done():
                        raise ValueError("收到无效或重复的工具结果")
                    future.set_result(message["data"])
                elif event in ("prewarm", "turn", "shutdown"):
                    await self.control_queue.put(message)
                else:
                    raise ValueError("收到未知的 Sidecar 协议事件")
        except Exception as exc:
            self.fail_pending(exc)
            await self.control_queue.put({"event": "_protocol_error", "error": exc})
            raise


def _session_signature(request):
    return (
        request.get("home"),
        request.get("cwd"),
        request.get("model"),
        request.get("baseUrl"),
        request.get("apiKey"),
        request.get("reasoning"),
        bool(request.get("enableSubagents")),
        request.get("instructions"),
        tuple(d.get("name") for d in request.get("tools", [])),
    )


class PersistentSession:
    """管理预热的 localharness 与可跨多轮复用的 Agent / GeminiSseProxy 实例。"""

    def __init__(self, bridge):
        self.bridge = bridge
        self.prewarmed = None  # (save_dir, proc, ws, ws_url)
        self.proxy = None
        self.agent = None
        self.signature = None
        self.conversation_id = None

    async def prewarm(self, home):
        if self.prewarmed is not None or self.agent is not None:
            emit("ready")
            return
        save_dir = str(Path(home) / "sessions")
        Path(save_dir).mkdir(parents=True, exist_ok=True)
        strategy = local_conn.LocalConnectionStrategy(save_dir=save_dir)
        proc, ws, ws_url = await strategy._spawn_harness_and_connect_ws()
        self.prewarmed = (save_dir, proc, ws, ws_url)
        emit("ready")

    async def _discard_prewarmed(self):
        if self.prewarmed is None:
            return
        _, proc, ws, _ = self.prewarmed
        self.prewarmed = None
        try:
            await ws.close()
        except Exception:
            pass
        try:
            local_conn._kill_and_reap_process(proc)
        except Exception:
            pass

    async def close_agent(self):
        agent, self.agent = self.agent, None
        proxy, self.proxy = self.proxy, None
        self.signature = None
        self.conversation_id = None
        if agent is not None:
            try:
                await agent.__aexit__(None, None, None)
            except Exception:
                pass
        if proxy is not None:
            try:
                proxy.__exit__(None, None, None)
            except Exception:
                pass

    async def close_all(self):
        await self.close_agent()
        await self._discard_prewarmed()

    async def _ensure_agent(self, request):
        conversation_id = request.get("nativeId") or request["threadId"]
        signature = _session_signature(request)
        if self.agent is not None and self.signature == signature and self.conversation_id == conversation_id:
            return self.agent, self.conversation_id

        await self.close_agent()
        home = Path(request["home"])
        save_dir = str(home / "sessions")
        reasoning = {"minimal": "MINIMAL", "low": "LOW", "medium": "MEDIUM", "high": "HIGH", "xhigh": "EXTRA_HIGH"}
        level = reasoning.get(request.get("reasoning"))
        proxy = GeminiSseProxy(request["baseUrl"])
        proxy_url = proxy.__enter__()
        try:
            endpoint = GeminiAPIEndpoint(
                api_key=request["apiKey"],
                base_url=proxy_url,
                http_headers={"Authorization": f"Bearer {request['apiKey']}"},
                options=GeminiModelOptions(thinking_level=getattr(ThinkingLevel, level)) if level else None,
            )
            definitions = request["tools"]
            enable_subagents = bool(request.get("enableSubagents"))
            persistent = bool(request.get("persistent"))
            enabled_builtin_tools = [types.BuiltinTools.INVOKE_SUBAGENT] if enable_subagents else []
            subagents = build_default_subagents(definitions) if enable_subagents else []
            allowed_policies = [*(policy.allow(definition["name"]) for definition in definitions)]
            if enable_subagents:
                allowed_policies.append(policy.allow("invoke_subagent"))
            max_model_calls = min(80, request["maxModelCalls"]) if request.get("maxModelCalls") is not None else (1000 if persistent else 80)
            max_tool_calls = 2000 if persistent else (300 if enable_subagents else 120)
            config = LocalAgentConfig(
                api_key=request["apiKey"],
                vertex=False,
                model=ModelTarget(name=request["model"], endpoint=endpoint),
                workspaces=[request["cwd"]],
                app_data_dir=str(home / "harness"),
                save_dir=save_dir,
                conversation_id=conversation_id,
                session_continuation_mode=types.SessionContinuationMode.RESUME if request.get("nativeId") else types.SessionContinuationMode.CREATE_OR_RESUME,
                capabilities=CapabilitiesConfig(
                    enabled_tools=enabled_builtin_tools,
                    enable_subagents=enable_subagents,
                    max_subagent_depth=1 if enable_subagents else None,
                ),
                subagents=subagents,
                tools=[self.bridge.tool(definition) for definition in definitions],
                policies=[policy.deny_all(), *allowed_policies],
                budget_config=types.BudgetConfig(
                    max_model_calls=max_model_calls,
                    max_tool_calls=max_tool_calls,
                    scope=types.BudgetScope.FORWARD_LOOKING,
                ),
                retry_config=RetryConfig(
                    api_retry=ModelAPIRetryConfig(max_retries=10, initial_sleep_duration_ms=1000),
                    model_output_retry=ModelOutputRetryConfig(max_retries=0),
                ),
                system_instructions=request.get("instructions"),
            )
            if self.prewarmed is not None:
                pre_save_dir, proc, ws, ws_url = self.prewarmed
                if pre_save_dir == save_dir and proc.poll() is None:
                    self.prewarmed = None
                    orig_create = config.create_strategy
                    reused_bundle = (proc, ws, ws_url)

                    def _create_with_prewarmed(*args, **kwargs):
                        strategy = orig_create(*args, **kwargs)

                        async def _reuse_harness():
                            return reused_bundle

                        strategy._spawn_harness_and_connect_ws = _reuse_harness
                        return strategy

                    object.__setattr__(config, "create_strategy", _create_with_prewarmed)
                else:
                    await self._discard_prewarmed()
            agent = Agent(config)
            await agent.__aenter__()
            self.proxy = proxy
            self.agent = agent
            self.signature = signature
            self.conversation_id = agent.conversation_id or conversation_id
            return agent, self.conversation_id
        except Exception:
            proxy.__exit__(None, None, None)
            raise

    async def run_turn(self, request):
        agent, conversation_id = await self._ensure_agent(request)
        parts = [request["prompt"]]
        for image in request.get("images", []):
            image_path = Path(image["path"])
            mime_type = image["mimeType"]
            if not image_path.is_absolute() or mime_type not in {"image/png", "image/jpeg", "image/gif", "image/webp"}:
                raise ValueError("图片输入路径或类型无效")
            image_bytes = image_path.read_bytes()
            if not image_bytes or len(image_bytes) > 20 * 1024 * 1024:
                raise ValueError("图片为空或超过 20 MiB")
            parts.append(types.Image(data=image_bytes, mime_type=mime_type))
        response = await agent.chat(parts)
        subagent_calls = {}
        async for chunk in response.chunks:
            if isinstance(chunk, types.Text):
                token = chunk.text
                for offset in range(0, len(token), 4096):
                    emit("delta", text=token[offset:offset + 4096])
            elif isinstance(chunk, types.ToolCall) and chunk.name in (types.BuiltinTools.INVOKE_SUBAGENT, "invoke_subagent"):
                args = chunk.args if isinstance(chunk.args, dict) else {}
                sub_name = str(args.get("subagent_type") or args.get("type_name") or args.get("name") or args.get("role") or "subagent")[:120]
                detail = str(args.get("role") or args.get("description") or args.get("prompt") or "")[:300]
                if chunk.id:
                    subagent_calls[chunk.id] = sub_name
                emit("subagent", action="start", name=sub_name, detail=detail)
            elif isinstance(chunk, types.ToolResult) and chunk.name in (types.BuiltinTools.INVOKE_SUBAGENT, "invoke_subagent"):
                sub_name = subagent_calls.pop(chunk.id, "subagent") if chunk.id else "subagent"
                detail = str(chunk.error)[:300] if chunk.error else ""
                emit("subagent", action="done", name=sub_name, detail=detail)
        if response.stop_reason and response.stop_reason != types.StopReason.UNSPECIFIED:
            raise RuntimeError(f"SDK 未正常完成：{response.stop_reason.name}")
        usage = response.usage_metadata
        self.conversation_id = agent.conversation_id or conversation_id
        result = {"conversation_id": self.conversation_id}
        if usage is not None:
            result["usage"] = {
                "input_tokens": usage.prompt_token_count,
                "output_tokens": usage.candidates_token_count + usage.thoughts_token_count,
                "cache_read_tokens": usage.cached_content_token_count,
            }
        return result


async def main():
    bind_windows_job()
    bridge = ToolBridge()
    session = PersistentSession(bridge)
    listener = asyncio.create_task(bridge.listen())
    key = ""
    try:
        while True:
            request = await bridge.control_queue.get()
            if request is None:
                break
            event = request.get("event")
            if event == "_protocol_error":
                raise request["error"]
            if event == "shutdown":
                break
            if event == "prewarm":
                await session.prewarm(request["home"])
                continue
            if event != "turn":
                raise ValueError("需要 Antigravity turn 请求")
            key = request.get("apiKey") or key
            result = await session.run_turn(request)
            emit("result", **result)
            if not request.get("persistent"):
                break
    except Exception as exc:
        message = str(exc)
        if key:
            message = message.replace(key, "[已脱敏]")
        emit("error", text=f"{type(exc).__name__}: {message[:3000]}")
        return 1
    finally:
        await session.close_all()
        listener.cancel()
        await asyncio.gather(listener, return_exceptions=True)
    return 0


if __name__ == "__main__":
    if sys.argv[1:] == ["--probe"]:
        print(importlib.metadata.version("google-antigravity"))
    else:
        sys.stdout = sys.stderr
        try:
            sys.exit(asyncio.run(main()))
        except Exception as exc:
            emit("error", text=f"Sidecar 协议失败（{type(exc).__name__}）")
            sys.exit(1)
