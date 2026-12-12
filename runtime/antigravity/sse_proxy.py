"""为 Antigravity 过滤 Gemini SSE 中继站插入的注释心跳行。"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
from urllib.error import HTTPError
from urllib.request import Request, build_opener


class _ProxyServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class GeminiSseProxy:
    def __init__(self, base_url):
        self.base_url = base_url.rstrip("/")
        self.opener = build_opener()
        self.server = None
        self.thread = None

    def __enter__(self):
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                headers = {
                    name: value for name, value in self.headers.items()
                    if name.lower() not in {"host", "content-length", "connection", "transfer-encoding"}
                }
                request = Request(proxy.base_url + self.path, data=body, headers=headers, method="POST")
                try:
                    response = proxy.opener.open(request, timeout=1800)
                except HTTPError as error:
                    response = error
                with response:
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
                            self.wfile.write(line)
                        self.wfile.flush()
                    if pending and not pending.startswith(b":"):
                        self.wfile.write(pending)
                        self.wfile.flush()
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
