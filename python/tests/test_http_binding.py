"""Tests for outbound HTTP binding timeouts, idempotent retries, and non-idempotent safety."""

from __future__ import annotations

import json
import threading
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from portloom_py import core, errors, spec
from portloom_py.runtime import UpstreamClientConfig, UrllibHttpBindingInvoker


def _start_stub(responses: list[tuple[int, dict[str, Any]]]) -> tuple[str, list[dict[str, Any]], Any]:
    calls: list[dict[str, Any]] = []
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return

        def _handle(self, method: str) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length).decode("utf-8") if length else ""
            with lock:
                idx = min(len(calls), len(responses) - 1)
                status, payload = responses[idx]
                calls.append({"method": method, "path": self.path, "idemp": self.headers.get("Idempotency-Key"), "body": body})
            data = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            self._handle("GET")

        def do_POST(self) -> None:
            self._handle("POST")

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    host, port = httpd.server_address[:2]
    return f"http://{host}:{port}", calls, httpd


def _doc_with_upstream(max_attempts: int = 3) -> spec.Document:
    doc = spec.Document()
    doc.extension.upstreams["svc"] = spec.Upstream(
        name="svc",
        resilience=spec.ResiliencePolicy(
            timeout=timedelta(seconds=2),
            retry=spec.RetryPolicy(max_attempts=max_attempts, backoff="fixed", initial_delay=timedelta(milliseconds=1)),
        ),
    )
    return doc


def test_get_retries_on_503() -> None:
    url, calls, httpd = _start_stub([(503, {"detail": "busy"}), (503, {"detail": "busy"}), (200, {"ok": True})])
    try:
        invoker = UrllibHttpBindingInvoker(_doc_with_upstream(3), {"svc": UpstreamClientConfig(base_url=url)}, sleep_fn=lambda _: None)
        op = spec.HttpOp(name="read", method="GET", path="/items/{id}")
        res, found = invoker.invoke("item", "read", spec.HttpBinding(upstream="svc"), op, "42", None, "", core.ExecutionContext())
        assert found is True
        assert res == {"ok": True}
        assert len(calls) == 3
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_post_with_idempotency_key_retries_and_sends_header() -> None:
    url, calls, httpd = _start_stub([(503, {}), (200, {"solvent": True})])
    try:
        invoker = UrllibHttpBindingInvoker(_doc_with_upstream(3), {"svc": UpstreamClientConfig(base_url=url)}, sleep_fn=lambda _: None)
        op = spec.HttpOp(name="check", method="POST", path="/check", idempotency_key_from="id")
        res, found = invoker.invoke("scoring", "check", spec.HttpBinding(upstream="svc"), op, "", {"id": "k-1"}, "k-1", core.ExecutionContext())
        assert found is True
        assert res == {"solvent": True}
        assert len(calls) == 2
        assert all(c["idemp"] == "k-1" for c in calls)
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_non_idempotent_post_without_key_does_not_retry() -> None:
    url, calls, httpd = _start_stub([(503, {"detail": "down"}), (200, {"ok": True})])
    try:
        invoker = UrllibHttpBindingInvoker(_doc_with_upstream(3), {"svc": UpstreamClientConfig(base_url=url)}, sleep_fn=lambda _: None)
        op = spec.HttpOp(name="submit", method="POST", path="/submit")
        with pytest.raises(errors.ProblemError) as exc_info:
            invoker.invoke("svc", "submit", spec.HttpBinding(upstream="svc"), op, "", {"x": 1}, "", core.ExecutionContext())
        assert exc_info.value.error_code == "UPSTREAM_UNAVAILABLE"
        assert len(calls) == 1
    finally:
        httpd.shutdown()
        httpd.server_close()
