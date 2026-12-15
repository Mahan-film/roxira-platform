#!/usr/bin/env python3
"""Zero-cost local loopback OpenAI-compatible mock provider for gateway load & failover testing."""
from __future__ import annotations

import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


class _MockState:
    def __init__(self, latency_ms: float = 0.0, fail_rate: float = 0.0, fail_status: int = 429) -> None:
        self.latency_ms = max(0.0, latency_ms)
        self.fail_rate = min(1.0, max(0.0, fail_rate))
        self.fail_status = fail_status if fail_status in (429, 500, 503) else 429
        self._lock = threading.Lock()
        self.requests_total = 0
        self.errors_injected = 0

    def next_should_fail(self) -> bool:
        with self._lock:
            self.requests_total += 1
            idx = self.requests_total
            if self.fail_rate <= 0.0:
                return False
            if self.fail_rate >= 1.0:
                self.errors_injected += 1
                return True
            every_n = max(1, int(round(1.0 / self.fail_rate)))
            if idx % every_n == 0:
                self.errors_injected += 1
                return True
            return False


def _make_handler(state: _MockState) -> type[BaseHTTPRequestHandler]:
    class MockOpenAIHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:  # noqa: N802
            if self.path in ("/health", "/health/liveliness"):
                self._send_json(200, {"status": "ok", "components": {"db_pings": "ok"}})
                return
            if self.path == "/v1/models":
                self._send_json(
                    200,
                    {"object": "list", "data": [{"id": "mock-fast", "object": "model", "owned_by": "roxira-mock"}]},
                )
                return
            self._send_json(404, {"error": {"message": "not found", "type": "invalid_request_error"}})

        def do_POST(self) -> None:  # noqa: N802
            if self.path != "/v1/chat/completions":
                self._send_json(404, {"error": {"message": "not found", "type": "invalid_request_error"}})
                return
            length = int(self.headers.get("Content-Length", "0") or "0")
            body_raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(body_raw.decode("utf-8"))
            except json.JSONDecodeError:
                self._send_json(400, {"error": {"message": "invalid json", "type": "invalid_request_error"}})
                return

            if state.latency_ms > 0.0:
                time.sleep(state.latency_ms / 1000.0)

            if state.next_should_fail():
                msg = "rate limit simulated" if state.fail_status == 429 else "upstream error simulated"
                self._send_json(
                    state.fail_status,
                    {"error": {"message": msg, "type": "simulated_fault", "code": state.fail_status}},
                )
                return

            model = str(body.get("model") or "mock-fast")
            self._send_json(
                200,
                {
                    "id": f"chatcmpl-mock-{state.requests_total}",
                    "object": "chat.completion",
                    "created": int(time.time()),
                    "model": model,
                    "choices": [
                        {"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}
                    ],
                    "usage": {"prompt_tokens": 8, "completion_tokens": 1, "total_tokens": 9},
                },
            )

    return MockOpenAIHandler


class _HighBacklogHTTPServer(ThreadingHTTPServer):
    request_queue_size = 128
    allow_reuse_address = True


class MockOpenAIServer:
    """Context manager running an isolated loopback mock OpenAI provider."""

    def __init__(
        self,
        host: str = "127.0.0.1",
        port: int = 0,
        latency_ms: float = 0.0,
        fail_rate: float = 0.0,
        fail_status: int = 429,
    ) -> None:
        if host not in ("127.0.0.1", "localhost", "::1"):
            raise ValueError("MockOpenAIServer must bind strictly to loopback")
        self.state = _MockState(latency_ms=latency_ms, fail_rate=fail_rate, fail_status=fail_status)
        self._server = _HighBacklogHTTPServer((host, port), _make_handler(self.state))
        self._server.daemon_threads = True
        self._thread: threading.Thread | None = None

    @property
    def host(self) -> str:
        return str(self._server.server_address[0])

    @property
    def port(self) -> int:
        return int(self._server.server_address[1])

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    def start(self) -> MockOpenAIServer:
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=2.0)

    def __enter__(self) -> MockOpenAIServer:
        return self.start()

    def __exit__(self, *_exc: object) -> None:
        self.stop()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Run zero-cost loopback Mock OpenAI Provider.")
    ap.add_argument("--port", type=int, default=18089)
    ap.add_argument("--latency-ms", type=float, default=0.0)
    ap.add_argument("--fail-rate", type=float, default=0.0)
    ap.add_argument("--fail-status", type=int, default=429, choices=[429, 500, 503])
    args = ap.parse_args(argv)
    with MockOpenAIServer("127.0.0.1", args.port, args.latency_ms, args.fail_rate, args.fail_status) as srv:
        print(json.dumps({"listening": srv.base_url}), flush=True)
        try:
            while True:
                time.sleep(1.0)
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
