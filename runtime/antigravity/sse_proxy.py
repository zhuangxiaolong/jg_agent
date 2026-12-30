"""为 Antigravity 过滤 Gemini SSE 中继站插入的注释心跳行。

代理在 Sidecar 预热阶段即启动（此时可不指定中转站地址），首轮再通过 set_base_url 绑定；
上游 HTTP(S) 连接按 keep-alive 复用，避免每次模型调用重复 TCP/TLS 握手，并记录每次调用的分段耗时。
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import base64
import http.client
import json
import socket
import ssl
import threading
import time
from urllib.parse import urlsplit

_IDLE_LIMIT = 8
# 中转站常见 keep-alive 超时为 60 秒，提前淘汰空闲连接以减少命中已被对端关闭的连接。
_IDLE_MAX_SECONDS = 55
_STATS_LIMIT = 200
_RETRYABLE_STATUSES = frozenset({408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524})
_WAIT_STATUS_INITIAL_SECONDS = 5.0
_WAIT_STATUS_INTERVAL_SECONDS = 15.0
_STALE_ERRORS = (http.client.RemoteDisconnected, http.client.BadStatusLine, ConnectionResetError, ConnectionAbortedError, BrokenPipeError)
_PLAINTEXT_THOUGHT_SIGNATURES = (
    "skip_thought_signature_validator",
    "context_engineering_is_the_way_to_go",
)
_SENTINEL_TO_B64 = {
    sentinel: base64.b64encode(sentinel.encode("ascii")).decode("ascii")
    for sentinel in _PLAINTEXT_THOUGHT_SIGNATURES
}
_THOUGHT_SIGNATURE_KEYS = ("thoughtSignature", "thought_signature")


def _normalize_sse_data_line(line, on_sentinel=None):
    """将 Gemini SSE 响应中的明文 thoughtSignature 哨兵值转为标准 Base64，避免 Go []uint8 解码失败。"""
    if b"thoughtSignature" not in line and b"thought_signature" not in line:
        return line
    if line.endswith(b"\r\n"):
        content, ending = line[:-2], b"\r\n"
    elif line.endswith((b"\n", b"\r")):
        content, ending = line[:-1], line[-1:]
    else:
        content, ending = line, b""
    if not content.startswith(b"data:"):
        return line
    rest = content[5:]
    if rest.startswith(b" "):
        prefix, payload = b"data: ", rest[1:]
    else:
        prefix, payload = b"data:", rest
    try:
        data = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return line
    if not isinstance(data, dict):
        return line
    candidates = data.get("candidates")
    if not isinstance(candidates, list):
        return line
    changed = False
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        candidate_content = candidate.get("content")
        if not isinstance(candidate_content, dict):
            continue
        parts = candidate_content.get("parts")
        if not isinstance(parts, list):
            continue
        for part in parts:
            if not isinstance(part, dict):
                continue
            for key in _THOUGHT_SIGNATURE_KEYS:
                value = part.get(key)
                if isinstance(value, str) and value in _SENTINEL_TO_B64:
                    part[key] = _SENTINEL_TO_B64[value]
                    changed = True
                    if on_sentinel is not None:
                        on_sentinel(value)
    if not changed:
        return line
    return prefix + json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + ending


def _restore_upstream_sentinels(body, seen_sentinels):
    """若上游曾下发明文 thoughtSignature 哨兵值，在后续请求回传时还原为原明文哨兵值。"""
    if not seen_sentinels or not body or (b"thoughtSignature" not in body and b"thought_signature" not in body):
        return body
    lookup = {}
    for sentinel in seen_sentinels:
        raw = sentinel.encode("ascii")
        lookup[base64.b64encode(raw).decode("ascii").rstrip("=")] = sentinel
        lookup[base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")] = sentinel
    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return body
    if not isinstance(data, dict):
        return body
    contents = data.get("contents")
    if not isinstance(contents, list):
        return body
    changed = False
    for entry in contents:
        if not isinstance(entry, dict):
            continue
        parts = entry.get("parts")
        if not isinstance(parts, list):
            continue
        for part in parts:
            if not isinstance(part, dict):
                continue
            for key in _THOUGHT_SIGNATURE_KEYS:
                value = part.get(key)
                if isinstance(value, str):
                    sentinel = lookup.get(value.rstrip("="))
                    if sentinel is not None:
                        part[key] = sentinel
                        changed = True
    if not changed:
        return body
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _format_upstream_error(exc):
    if isinstance(exc, (TimeoutError, socket.timeout)):
        return "连接超时"
    if isinstance(exc, ConnectionRefusedError):
        return "连接被拒绝"
    if isinstance(exc, ConnectionResetError):
        return "连接被对端重置"
    if isinstance(exc, ConnectionAbortedError):
        return "连接被中止"
    if isinstance(exc, BrokenPipeError):
        return "连接通道已断开"
    if isinstance(exc, ssl.SSLError):
        return "TLS 握手或证书校验失败"
    if isinstance(exc, socket.gaierror):
        return "域名解析失败"
    if isinstance(exc, http.client.RemoteDisconnected):
        return "远端主动断开连接"
    if isinstance(exc, http.client.BadStatusLine):
        return "上游返回无效响应头"
    if isinstance(exc, http.client.HTTPException):
        return f"HTTP 协议异常（{type(exc).__name__}）"
    if isinstance(exc, ValueError):
        return str(exc).strip()[:120] or "中转站地址无效"
    return f"网络异常（{type(exc).__name__}）"


class _ProxyServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class GeminiSseProxy:
    def __init__(self, base_url=None, on_status=None):
        self.base_url = (base_url or "").rstrip("/")
        self.server = None
        self.thread = None
        self._lock = threading.Lock()
        self._idle = []  # [(key, conn, idle_since)]
        self._stats = []
        self._ssl_context = None
        self._on_status = on_status
        self._retry_count = 0
        self._seen_plaintext_sentinels = set()

    def _record_plaintext_sentinel(self, sentinel):
        with self._lock:
            self._seen_plaintext_sentinels.add(sentinel)

    def _normalize_downstream_line(self, line):
        return _normalize_sse_data_line(line, on_sentinel=self._record_plaintext_sentinel)

    def _normalize_upstream_body(self, body):
        with self._lock:
            seen = frozenset(self._seen_plaintext_sentinels)
        return _restore_upstream_sentinels(body, seen)

    def set_status_callback(self, callback):
        with self._lock:
            self._on_status = callback

    def reset_turn_state(self):
        with self._lock:
            stats, self._stats = self._stats, []
            self._retry_count = 0
        return stats

    def _next_retry_count(self):
        with self._lock:
            self._retry_count += 1
            return self._retry_count

    def _notify_status(self, text):
        with self._lock:
            callback = self._on_status
        if callback is None or not text:
            return
        try:
            callback(text)
        except Exception:
            pass

    def set_base_url(self, base_url):
        base = (base_url or "").rstrip("/")
        with self._lock:
            if base == self.base_url:
                return
            self.base_url = base
            stale, self._idle = self._idle, []
            self._seen_plaintext_sentinels.clear()
        for _, conn, _ in stale:
            conn.close()

    def take_stats(self):
        with self._lock:
            stats, self._stats = self._stats, []
        return stats

    def _record(self, item):
        with self._lock:
            if len(self._stats) < _STATS_LIMIT:
                self._stats.append(item)

    def _target(self, path):
        with self._lock:
            base = self.base_url
        if not base:
            raise ValueError("SSE 代理尚未绑定中转站地址")
        parts = urlsplit(base + path)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            raise ValueError("中转站地址无效")
        target = parts.path or "/"
        if parts.query:
            target += "?" + parts.query
        return (parts.scheme, parts.hostname, parts.port), target

    def _acquire(self, key):
        now = time.monotonic()
        expired = []
        conn = None
        with self._lock:
            kept = []
            for item in self._idle:
                if now - item[2] > _IDLE_MAX_SECONDS:
                    expired.append(item[1])
                elif conn is None and item[0] == key:
                    conn = item[1]
                else:
                    kept.append(item)
            self._idle = kept
        for stale in expired:
            stale.close()
        if conn is not None:
            return conn, True
        scheme, host, port = key
        if scheme == "https":
            if self._ssl_context is None:
                self._ssl_context = ssl.create_default_context()
            return http.client.HTTPSConnection(host, port, timeout=1800, context=self._ssl_context), False
        return http.client.HTTPConnection(host, port, timeout=1800), False

    def prewarm_connection(self):
        """预热阶段提前建立上游 TCP/TLS keep-alive 连接，减少首轮 TTFB。"""
        with self._lock:
            base = self.base_url
            has_idle = bool(self._idle)
        if not base or has_idle:
            return
        conn = None
        try:
            key, _ = self._target("/")
            conn, reused = self._acquire(key)
            if reused:
                self._release(key, conn)
                return
            conn.connect()
            self._release(key, conn)
        except Exception:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def _release(self, key, conn):
        with self._lock:
            current = self.base_url
            if len(self._idle) < _IDLE_LIMIT and current and urlsplit(current).hostname == key[1]:
                self._idle.append((key, conn, time.monotonic()))
                return
        conn.close()

    def _open(self, method, path, body, headers):
        key, target = self._target(path)
        for attempt in range(2):
            conn, reused = self._acquire(key)
            try:
                conn.request(method, target, body=body, headers=headers)
                return key, conn, conn.getresponse(), reused
            except _STALE_ERRORS:
                conn.close()
                # 仅复用的空闲连接被对端关闭时重试一次；新建连接失败直接抛出，交给 SDK 自身的重试策略。
                if not reused or attempt:
                    raise
            except BaseException:
                conn.close()
                raise
        raise RuntimeError("无法连接中转站")

    def __enter__(self):
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                started = time.perf_counter()
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                headers = {
                    name: value for name, value in self.headers.items()
                    if name.lower() not in {"host", "content-length", "connection", "transfer-encoding", "keep-alive", "accept-encoding"}
                }
                headers["Accept-Encoding"] = "identity"
                wait_done = threading.Event()
                headers_received = threading.Event()

                def _wait_heartbeat():
                    delay = _WAIT_STATUS_INITIAL_SECONDS
                    while not wait_done.wait(delay):
                        elapsed = max(1, int(time.perf_counter() - started))
                        if headers_received.is_set():
                            proxy._notify_status(f"已连接中转站，等待模型输出（已等待 {elapsed} 秒）…")
                        else:
                            proxy._notify_status(f"正在等待中转站响应（已等待 {elapsed} 秒）…")
                        delay = _WAIT_STATUS_INTERVAL_SECONDS

                heartbeat_thread = threading.Thread(target=_wait_heartbeat, daemon=True)
                heartbeat_thread.start()
                body = proxy._normalize_upstream_body(body)
                try:
                    key, conn, response, reused = proxy._open("POST", self.path, body, headers)
                except Exception as exc:
                    wait_done.set()
                    reason = _format_upstream_error(exc)
                    retry = proxy._next_retry_count()
                    proxy._notify_status(f"中转站连接异常（{reason}），等待自动重试（第 {retry} 次）")
                    elapsed_ms = (time.perf_counter() - started) * 1000
                    proxy._record({
                        "status": 502,
                        "reused": False,
                        "ttfb_ms": elapsed_ms,
                        "first_data_ms": elapsed_ms,
                        "total_ms": elapsed_ms,
                    })
                    payload = json.dumps({
                        "error": {
                            "code": 502,
                            "status": "UNAVAILABLE",
                            "message": f"中转站连接失败：{reason}",
                        }
                    }, ensure_ascii=False).encode("utf-8")
                    try:
                        self.send_response(502)
                        self.send_header("Content-Type", "application/json; charset=utf-8")
                        self.send_header("Content-Length", str(len(payload)))
                        self.send_header("Connection", "close")
                        self.end_headers()
                        self.wfile.write(payload)
                        self.wfile.flush()
                    except OSError:
                        pass
                    self.close_connection = True
                    return
                headers_at = time.perf_counter()
                headers_received.set()
                if response.status in _RETRYABLE_STATUSES:
                    wait_done.set()
                    retry = proxy._next_retry_count()
                    proxy._notify_status(f"中转站返回 HTTP {response.status}，等待自动重试（第 {retry} 次）")
                elif response.status >= 400:
                    wait_done.set()
                    proxy._notify_status(f"中转站返回 HTTP {response.status}")
                first_data_at = None
                reusable = False
                try:
                    self.send_response(response.status)
                    for name, value in response.headers.items():
                        if name.lower() not in {"content-length", "connection", "transfer-encoding", "keep-alive"}:
                            self.send_header(name, value)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    pending = b""
                    event_has_data = False
                    stream_broken = False
                    while True:
                        try:
                            chunk = response.read1(8192)
                        except (OSError, http.client.HTTPException) as exc:
                            stream_broken = True
                            reason = _format_upstream_error(exc)
                            retry = proxy._next_retry_count()
                            proxy._notify_status(f"中转站流式响应中断（{reason}），等待自动重试（第 {retry} 次）")
                            break
                        if not chunk:
                            break
                        pending += chunk
                        lines = pending.splitlines(keepends=True)
                        pending = b""
                        if lines and not lines[-1].endswith((b"\n", b"\r")):
                            pending = lines.pop()
                        try:
                            for line in lines:
                                normalized = line.rstrip(b"\r\n")
                                if normalized.startswith(b":"):
                                    continue
                                if not normalized:
                                    if event_has_data:
                                        self.wfile.write(line)
                                    event_has_data = False
                                    continue
                                if normalized.startswith(b"data:"):
                                    event_has_data = True
                                    if first_data_at is None:
                                        first_data_at = time.perf_counter()
                                        wait_done.set()
                                    line = proxy._normalize_downstream_line(line)
                                self.wfile.write(line)
                            self.wfile.flush()
                        except OSError:
                            stream_broken = True
                            break
                    if not stream_broken and pending and not pending.startswith(b":"):
                        try:
                            if pending.startswith(b"data:"):
                                pending = proxy._normalize_downstream_line(pending)
                            self.wfile.write(pending)
                            self.wfile.flush()
                        except OSError:
                            stream_broken = True
                    reusable = not stream_broken and not response.will_close
                finally:
                    wait_done.set()
                    response.close()
                    if reusable:
                        proxy._release(key, conn)
                    else:
                        conn.close()
                    finished = time.perf_counter()
                    proxy._record({
                        "status": response.status,
                        "reused": reused,
                        "ttfb_ms": (headers_at - started) * 1000,
                        "first_data_ms": ((first_data_at or finished) - started) * 1000,
                        "total_ms": (finished - started) * 1000,
                    })
                self.close_connection = True

            def log_message(self, _format, *_args):
                return

        self.server = _ProxyServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    def __exit__(self, _exc_type, _exc, _traceback):
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
        if self.thread is not None:
            self.thread.join(timeout=5)
        with self._lock:
            idle, self._idle = self._idle, []
        for _, conn, _ in idle:
            conn.close()
