"""Outbound HTTP binding invoker with timeouts, idempotent retries, and Problem Details translation."""

from __future__ import annotations

import json
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any

from .. import core, errors, spec
from .mapper import read_path

_PATH_PLACEHOLDER_RE = re.compile(r"\{([^}]+)\}")
_RETRYABLE_STATUSES = {502, 503, 504}


@dataclass(slots=True)
class UpstreamClientConfig:
    """Base URL, headers, and optional timeout override for one upstream service."""

    base_url: str
    default_headers: dict[str, str] = field(default_factory=dict)
    timeout_seconds: float | None = None


class UrllibHttpBindingInvoker:
    """Stdlib outbound HTTP invoker enforcing bounded exponential retry for idempotent calls only."""

    def __init__(
        self,
        doc: spec.Document,
        upstreams: dict[str, UpstreamClientConfig],
        sleep_fn: Any = time.sleep,
    ) -> None:
        self._doc = doc
        self._upstreams = upstreams
        self._sleep = sleep_fn

    def invoke(
        self,
        slice_name: str,
        flow_name: str,
        binding: spec.HttpBinding,
        op: spec.HttpOp,
        key: str,
        request_payload: Any,
        idempotency_key: str,
        exec_ctx: core.ExecutionContext,
    ) -> tuple[Any, bool]:
        upstream_name = binding.upstream
        cfg = self._upstreams.get(upstream_name)
        if cfg is None or not cfg.base_url.strip():
            raise errors.upstream_error(
                upstream_name,
                503,
                False,
                f"no base URL configured for upstream '{upstream_name}'",
            )

        up_spec = self._doc.extension.upstreams.get(upstream_name)
        method, path_tpl = self._resolve_method_and_path(upstream_name, op)
        resolved_path = _substitute_path_params(path_tpl, key, request_payload)
        target_url = cfg.base_url.rstrip("/") + resolved_path

        timeout_s = 2.0
        if cfg.timeout_seconds is not None and cfg.timeout_seconds > 0:
            timeout_s = cfg.timeout_seconds
        elif up_spec is not None and up_spec.resilience is not None and up_spec.resilience.timeout.total_seconds() > 0:
            timeout_s = up_spec.resilience.timeout.total_seconds()

        retry_policy = up_spec.resilience.retry if (up_spec is not None and up_spec.resilience is not None) else None
        is_idempotent = method in {"GET", "PUT", "DELETE"} or bool(idempotency_key.strip())
        max_attempts = 1
        if retry_policy is not None and retry_policy.max_attempts > 1 and is_idempotent:
            max_attempts = retry_policy.max_attempts

        body_bytes: bytes | None = None
        if method not in {"GET", "DELETE"} and request_payload is not None:
            body_bytes = json.dumps(request_payload).encode("utf-8")

        headers: dict[str, str] = {"Accept": "application/json, application/problem+json"}
        if body_bytes is not None:
            headers["Content-Type"] = "application/json"
        headers.update(cfg.default_headers)
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        if exec_ctx.correlation_id:
            headers["X-Correlation-Id"] = exec_ctx.correlation_id
        if exec_ctx.traceparent:
            headers["traceparent"] = exec_ctx.traceparent

        last_err: BaseException | None = None
        for attempt in range(1, max_attempts + 1):
            req = urllib.request.Request(target_url, data=body_bytes, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                    status = resp.status
                    resp_body = resp.read()
            except urllib.error.HTTPError as http_err:
                status = http_err.code
                resp_body = http_err.read() if http_err.fp is not None else b""
                if status == 404:
                    return None, False
                if status in _RETRYABLE_STATUSES and attempt < max_attempts:
                    self._sleep(_compute_backoff(retry_policy, attempt))
                    continue
                raise _translate_upstream_error(upstream_name, status, resp_body) from http_err
            except (urllib.error.URLError, TimeoutError, OSError) as net_err:
                last_err = net_err
                print(f"upstream '{upstream_name}' transport error: {net_err}", file=sys.stderr, flush=True)
                if attempt < max_attempts:
                    self._sleep(_compute_backoff(retry_policy, attempt))
                    continue
                raise errors.upstream_error(upstream_name, 503, True, "upstream request failed", net_err) from net_err

            if status == 404:
                return None, False
            if 200 <= status < 300:
                if status == 204 or not resp_body.strip():
                    return None, True
                return json.loads(resp_body.decode("utf-8")), True
            if status in _RETRYABLE_STATUSES and attempt < max_attempts:
                self._sleep(_compute_backoff(retry_policy, attempt))
                continue
            raise _translate_upstream_error(upstream_name, status, resp_body)

        raise errors.upstream_error(
            upstream_name,
            503,
            True,
            "upstream call failed after retries",
            last_err,
        )

    def _resolve_method_and_path(self, upstream_name: str, op: spec.HttpOp) -> tuple[str, str]:
        if op.method and op.path:
            return op.method.upper(), op.path
        up_doc = self._doc.upstream_documents.get(upstream_name)
        if up_doc is not None and op.operation_id in up_doc.operations_by_id:
            up_op = up_doc.operations_by_id[op.operation_id]
            return up_op.method.upper(), up_op.path
        raise ValueError(f"cannot resolve HTTP method/path for upstream '{upstream_name}' op '{op.name}'")


def _substitute_path_params(path_tpl: str, key: str, payload: Any) -> str:
    def replace(match: re.Match[str]) -> str:
        param = match.group(1)
        val = ""
        if key:
            val = key
        elif isinstance(payload, dict):
            raw = read_path(payload, param)
            if raw is not None:
                val = str(raw)
        if not val:
            raise ValueError(f"missing path parameter '{param}' for HTTP binding path '{path_tpl}'")
        return urllib.parse.quote(val, safe="")

    return _PATH_PLACEHOLDER_RE.sub(replace, path_tpl)


def _compute_backoff(policy: spec.RetryPolicy | None, attempt: int) -> float:
    base = 0.2
    mode = "exponential-jitter"
    if policy is not None:
        if policy.initial_delay.total_seconds() > 0:
            base = policy.initial_delay.total_seconds()
        mode = policy.backoff or mode
    shift = min(max(attempt - 1, 0), 10)
    if mode == "fixed":
        delay = base
    elif mode == "exponential":
        delay = base * (2**shift)
    else:
        exp = base * (2**shift)
        half = max(exp / 2.0, 0.001)
        delay = random.uniform(half, exp)
    return min(delay, 2.0)


def _translate_upstream_error(upstream_name: str, status: int, body: bytes) -> errors.ProblemError:
    text = body.decode("utf-8", errors="replace").strip()
    if text:
        print(f"upstream '{upstream_name}' returned HTTP {status}", file=sys.stderr, flush=True)
    error_code = ""
    if text.startswith("{"):
        try:
            obj = json.loads(text)
            if isinstance(obj, dict):
                error_code = str(obj.get("errorCode") or "")
        except ValueError:
            pass
    if status == 400:
        return errors.field_validation_error(
            upstream_name,
            "request",
            f"Upstream '{upstream_name}' rejected request (HTTP 400)",
        )
    if status == 409:
        if error_code == "OPTIMISTIC_LOCK_CONFLICT":
            return errors.optimistic_lock_error(upstream_name, "remote", -1, -1)
        return errors.invalid_state_error(upstream_name, "remote", "CONFLICT", None)
    if status == 422:
        return errors.domain_error(
            error_code or "UPSTREAM_DOMAIN_ERROR",
            f"Upstream '{upstream_name}' returned domain error (HTTP 422)",
            {"upstream": upstream_name, "status": status},
        )
    return errors.upstream_error(
        upstream_name,
        status,
        status in _RETRYABLE_STATUSES,
        f"Upstream returned HTTP {status}",
    )
