"""为 Antigravity 过滤 Gemini SSE 中继站插入的注释心跳行。

代理在 Sidecar 预热阶段即启动（此时可不指定中转站地址），首轮再通过 set_base_url 绑定；
上游 HTTP(S) 连接按 keep-alive 复用，避免每次模型调用重复 TCP/TLS 握手，并记录每次调用的分段耗时。
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import http.client
import ssl
import threading
import time
from urllib.parse import urlsplit

_IDLE_LIMIT = 8
# 中转站常见 keep-alive 超时为 60 秒，提前淘汰空闲连接以减少命中已被对端关闭的连接。
_IDLE_MAX_SECONDS = 55
_STATS_LIMIT = 200
_STALE_ERRORS = (http.client.RemoteDisconnected, http.client.BadStatusLine, ConnectionResetError, ConnectionAbortedError, BrokenPipeError)


class _ProxyServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class GeminiSseProxy:
    def __init__(self, base_url=None):
        self.base_url = (base_url or "").rstrip("/")
        self.server = None
        self.thread = None
        self._lock = threading.Lock()
        self._idle = []  # [(key, conn, idle_since)]
        self._stats = []
        self._ssl_context = None

    def set_base_url(self, base_url):
        base = (base_url or "").rstrip("/")
        with self._lock:
            if base == self.base_url:
                return
            self.base_url = base
            stale, self._idle = self._idle, []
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
                key, conn, response, reused = proxy._open("POST", self.path, body, headers)
                headers_at = time.perf_counter()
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
                    while True:
                        chunk = response.read1(8192)
                        if not chunk:
                            break
                        pending += chunk
                        lines = pending.splitlines(keepends=True)
                        pending = b""
                        if lines and not lines[-1].endswith((b"\n", b"\r")):
                            pending = lines.pop()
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
                            self.wfile.write(line)
                        self.wfile.flush()
                    if pending and not pending.startswith(b":"):
                        self.wfile.write(pending)
                        self.wfile.flush()
                    reusable = not response.will_close
                finally:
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
