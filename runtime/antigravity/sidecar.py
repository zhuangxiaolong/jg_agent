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
from google.antigravity.tools.tool_runner import ToolWithSchema
from sse_proxy import GeminiSseProxy

MAX_LINE = 1024 * 1024
PROTOCOL = sys.stdout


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
    if not line or len(line) > MAX_LINE or not line.endswith(b"\n"):
        raise ValueError("精工协议输入结束或超过大小限制")
    return json.loads(line)


class ToolBridge:
    def __init__(self):
        self.pending = {}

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

    async def listen(self):
        while True:
            reply = await receive(sys.stdin.buffer)
            future = self.pending.get(reply.get("id"))
            if reply.get("event") != "tool_result" or future is None or future.done():
                raise ValueError("收到无效或重复的工具结果")
            future.set_result(reply["data"])


async def run_turn(request, bridge):
    home = Path(request["home"])
    conversation_id = request.get("nativeId") or request["threadId"]
    reasoning = {"minimal": "MINIMAL", "low": "LOW", "medium": "MEDIUM", "high": "HIGH", "xhigh": "EXTRA_HIGH"}
    level = reasoning.get(request.get("reasoning"))
    with GeminiSseProxy(request["baseUrl"]) as proxy_url:
        endpoint = GeminiAPIEndpoint(
            api_key=request["apiKey"],
            base_url=proxy_url,
            http_headers={"Authorization": f"Bearer {request['apiKey']}"},
            options=GeminiModelOptions(thinking_level=getattr(ThinkingLevel, level)) if level else None,
        )
        definitions = request["tools"]
        config = LocalAgentConfig(
            api_key=request["apiKey"],
            vertex=False,
            model=ModelTarget(name=request["model"], endpoint=endpoint),
            workspaces=[request["cwd"]],
            app_data_dir=str(home / "harness"),
            save_dir=str(home / "sessions"),
            conversation_id=conversation_id,
            session_continuation_mode=types.SessionContinuationMode.RESUME if request.get("nativeId") else types.SessionContinuationMode.CREATE_OR_RESUME,
            capabilities=CapabilitiesConfig(enabled_tools=[], enable_subagents=False),
            tools=[bridge.tool(definition) for definition in definitions],
            policies=[policy.deny_all(), *(policy.allow(definition["name"]) for definition in definitions)],
            budget_config=types.BudgetConfig(max_model_calls=min(80, request.get("maxModelCalls", 80)), max_tool_calls=120, scope=types.BudgetScope.FORWARD_LOOKING),
            retry_config=RetryConfig(
                api_retry=ModelAPIRetryConfig(max_retries=10, initial_sleep_duration_ms=1000),
                model_output_retry=ModelOutputRetryConfig(max_retries=0),
            ),
            system_instructions=request.get("instructions"),
        )
        async with Agent(config) as agent:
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
            async for token in response:
                for offset in range(0, len(token), 4096):
                    emit("delta", text=token[offset:offset + 4096])
            if response.stop_reason and response.stop_reason != types.StopReason.UNSPECIFIED:
                raise RuntimeError(f"SDK 未正常完成：{response.stop_reason.name}")
            usage = response.usage_metadata
            result = {"conversation_id": agent.conversation_id or conversation_id}
            if usage is not None:
                result["usage"] = {
                    "input_tokens": usage.prompt_token_count,
                    "output_tokens": usage.candidates_token_count + usage.thoughts_token_count,
                    "cache_read_tokens": usage.cached_content_token_count,
                }
    return result


async def main():
    bind_windows_job()
    request = await receive(sys.stdin.buffer)
    if request.get("event") != "turn":
        raise ValueError("需要 Antigravity turn 请求")
    key = request.get("apiKey") or ""
    try:
        bridge = ToolBridge()
        task = asyncio.create_task(run_turn(request, bridge))
        listener = asyncio.create_task(bridge.listen())
        try:
            done, _ = await asyncio.wait((task, listener), return_when=asyncio.FIRST_COMPLETED)
            if listener in done:
                await listener
            emit("result", **await task)
        finally:
            task.cancel()
            listener.cancel()
            await asyncio.gather(task, listener, return_exceptions=True)
    except Exception as exc:
        message = str(exc)
        if key:
            message = message.replace(key, "[已脱敏]")
        emit("error", text=f"{type(exc).__name__}: {message[:3000]}")
        return 1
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
