"""Threaded HTTP adapter mounting /openapi.json, OpenAPI x-portloom routes, and custom/demo routes."""

from __future__ import annotations

import json
import re
import threading
import urllib.parse
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from .. import core, errors, spec
from ..runtime import Engine, FlowResult, map_domain_to_wire
from .auth import Authenticator, SecurityConfig
from .schema_validator import validate_path_params, validate_request_body

CustomHandler = Callable[[dict[str, str], dict[str, str], Any], tuple[int, dict[str, str], Any]]

MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024


@dataclass(slots=True)
class ServerConfig:
    openapi_path: str = "/openapi.json"
    cors_origin: str = "http://localhost:4200"
    security: SecurityConfig = field(default_factory=SecurityConfig)


@dataclass(slots=True)
class _Route:
    method: str
    pattern: str
    regex: re.Pattern[str]
    is_static: bool
    handler: Callable[[dict[str, str], dict[str, str], dict[str, list[str]], bytes], tuple[int, dict[str, str], bytes]]


def _compile_route_pattern(pattern: str) -> tuple[re.Pattern[str], bool]:
    is_static = "{" not in pattern
    parts = re.split(r"(\{[^}]+\})", pattern)
    regex_parts: list[str] = ["^"]
    for part in parts:
        if part.startswith("{") and part.endswith("}"):
            param_name = part[1:-1]
            regex_parts.append(f"(?P<{param_name}>[^/]+)")
        else:
            regex_parts.append(re.escape(part))
    regex_parts.append("$")
    return re.compile("".join(regex_parts)), is_static


def _json_bytes(payload: Any) -> bytes:
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


_MAX_SAFE_INTEGER = (1 << 53) - 1


def _parse_if_match(header_val: str | None) -> int | None:
    if header_val is None:
        return None
    match = re.fullmatch(r'(?:(?:W/)?"([0-9]+)"|([0-9]+))', header_val.strip())
    version = _safe_numeric_value(match.group(1) or match.group(2)) if match else None
    if version is None or version < 0:
        raise errors.field_validation_error("request", "If-Match", "must be a valid numeric version ETag")
    return version


class PortloomHttpServer:
    """Serves sanitized /openapi.json, contract-bound flows, CORS headers, ETags, and RFC 9457 errors."""

    def __init__(self, engine: Engine, cfg: ServerConfig | None = None) -> None:
        self._engine = engine
        self._cfg = cfg if cfg is not None else ServerConfig()
        self._auth = Authenticator(self._cfg.security)
        self._sanitized = spec.sanitized_json(engine.document)
        self._routes: list[_Route] = []
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

        self._add_raw_route(
            "GET",
            self._cfg.openapi_path,
            lambda _pv, _hdr, _q, _body: (200, {"Content-Type": "application/json"}, self._sanitized),
        )
        for op in engine.document.path_operations:
            captured = op
            self._add_raw_route(
                captured.method,
                captured.path,
                lambda pv, hdr, q, body, c=captured: self._handle_operation(c, pv, hdr, q, body),
            )

    @property
    def security_enabled(self) -> bool:
        return self._cfg.security.enabled

    def authenticate_scopes(
        self,
        operation_id: str,
        required_scopes: list[str],
        headers: dict[str, str],
    ) -> dict[str, Any] | None:
        return self._auth.authenticate_scopes(operation_id, required_scopes, headers)

    def register_route(self, method: str, pattern: str, handler: CustomHandler) -> None:
        """Mount a custom or demo JSON route alongside spec-driven endpoints."""

        def wrapped(
            path_vals: dict[str, str],
            headers: dict[str, str],
            _query: dict[str, list[str]],
            raw_body: bytes,
        ) -> tuple[int, dict[str, str], bytes]:
            parsed_body: Any = None
            if raw_body.strip():
                try:
                    parsed_body = json.loads(raw_body.decode("utf-8"))
                except ValueError as exc:
                    status, err_payload = errors.to_problem_dict(
                        errors.field_validation_error("request", "payload", str(exc))
                    )
                    return status, {"Content-Type": "application/problem+json"}, _json_bytes(err_payload)
            status, extra_headers, resp_payload = handler(path_vals, headers, parsed_body)
            out_headers = dict(extra_headers)
            out_headers.setdefault(
                "Content-Type",
                "application/problem+json" if status >= 400 else "application/json",
            )
            return status, out_headers, _json_bytes(resp_payload)

        self._add_raw_route(method.upper(), pattern, wrapped)

    def _add_raw_route(self, method: str, pattern: str, handler: Any) -> None:
        regex, is_static = _compile_route_pattern(pattern)
        self._routes.append(_Route(method=method.upper(), pattern=pattern, regex=regex, is_static=is_static, handler=handler))
        # Ensure static segments (e.g. /api/orders/search) always beat parameterized ones (/api/orders/{id}).
        self._routes.sort(key=lambda r: (0 if r.is_static else 1, -len(r.pattern)))

    def start(self, host: str = "127.0.0.1", port: int = 0) -> str:
        srv_ref = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_OPTIONS(self) -> None:
                self._send(204, {}, b"")

            def do_GET(self) -> None:
                self._dispatch("GET")

            def do_POST(self) -> None:
                self._dispatch("POST")

            def do_PUT(self) -> None:
                self._dispatch("PUT")

            def do_PATCH(self) -> None:
                self._dispatch("PATCH")

            def do_DELETE(self) -> None:
                self._dispatch("DELETE")

            def _dispatch(self, method: str) -> None:
                parsed = urllib.parse.urlsplit(self.path)
                path = parsed.path
                query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
                headers = {k.lower(): v for k, v in self.headers.items()}

                raw_cl = headers.get("content-length")
                content_len = 0
                if raw_cl is not None and raw_cl.strip() != "":
                    try:
                        content_len = int(raw_cl.strip())
                    except ValueError:
                        status, payload = errors.to_problem_dict(
                            errors.field_validation_error(
                                "request",
                                "Content-Length",
                                "must be a valid non-negative integer",
                            )
                        )
                        self._send(
                            status,
                            {"Content-Type": "application/problem+json", "Connection": "close"},
                            _json_bytes(payload),
                        )
                        self.close_connection = True
                        return
                    if content_len < 0:
                        status, payload = errors.to_problem_dict(
                            errors.field_validation_error(
                                "request",
                                "Content-Length",
                                "must be a valid non-negative integer",
                            )
                        )
                        self._send(
                            status,
                            {"Content-Type": "application/problem+json", "Connection": "close"},
                            _json_bytes(payload),
                        )
                        self.close_connection = True
                        return
                    if content_len > MAX_REQUEST_BODY_BYTES:
                        status, payload = errors.to_problem_dict(
                            errors.payload_too_large_error(MAX_REQUEST_BODY_BYTES)
                        )
                        self._send(
                            status,
                            {"Content-Type": "application/problem+json", "Connection": "close"},
                            _json_bytes(payload),
                        )
                        self.close_connection = True
                        return

                body = self.rfile.read(content_len) if content_len > 0 else b""

                route, path_vals = srv_ref._match_route(method, path)
                if route is None:
                    status, payload = errors.to_problem_dict(errors.not_found_error("route", f"{method} {path}"))
                    self._send(status, {"Content-Type": "application/problem+json"}, _json_bytes(payload))
                    return
                try:
                    status, resp_headers, resp_body = route.handler(path_vals, headers, query, body)
                except BaseException as exc:
                    status, payload = errors.to_problem_dict(exc)
                    self._send(status, {"Content-Type": "application/problem+json"}, _json_bytes(payload))
                    return
                self._send(status, resp_headers, resp_body)

            def _send(self, status: int, extra_headers: dict[str, str], body: bytes) -> None:
                self.send_response(status)
                origin = self.headers.get("Origin") or ""
                allow_origin = ""
                if srv_ref._cfg.cors_origin == "*":
                    allow_origin = origin or "*"
                elif not origin or origin == srv_ref._cfg.cors_origin:
                    allow_origin = srv_ref._cfg.cors_origin
                elif origin in {"http://localhost:4200", "http://localhost:4201", "http://localhost:4202"}:
                    allow_origin = origin
                if allow_origin:
                    self.send_header("Access-Control-Allow-Origin", allow_origin)
                    if allow_origin != "*":
                        self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
                req_headers = self.headers.get("Access-Control-Request-Headers") or (
                    "Content-Type, Authorization, If-Match, X-Correlation-Id"
                )
                self.send_header("Access-Control-Allow-Headers", req_headers)
                self.send_header("Access-Control-Expose-Headers", "ETag")
                for k, v in extra_headers.items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if body:
                    self.wfile.write(body)

        self._httpd = ThreadingHTTPServer((host, port), Handler)
        self._httpd.daemon_threads = True
        self._httpd.allow_reuse_address = True
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()
        return self.base_url()

    def base_url(self) -> str:
        if self._httpd is None:
            return ""
        host, port = self._httpd.server_address[:2]
        return f"http://{host}:{port}"

    def serve_forever_blocking(self) -> None:
        if self._thread is not None:
            self._thread.join()

    def close(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None

    def _match_route(self, method: str, path: str) -> tuple[_Route | None, dict[str, str]]:
        for route in self._routes:
            if route.method != method:
                continue
            match = route.regex.match(path)
            if match is not None:
                return route, {k: urllib.parse.unquote(v) for k, v in match.groupdict().items()}
        return None, {}

    def _handle_operation(
        self,
        op: spec.PathOperation,
        path_vals: dict[str, str],
        headers: dict[str, str],
        query: dict[str, list[str]],
        raw_body: bytes,
    ) -> tuple[int, dict[str, str], bytes]:
        actor = self._auth.authenticate_and_authorize(op, headers)
        validate_path_params(op, path_vals)

        is_search = op.binding.flow.flow == "search"
        key = path_vals.get(op.binding.key_param, "")

        body_any: Any = None
        input_map: dict[str, Any] | None = None
        search_req: core.SearchRequest | None = None

        if is_search or op.request_schema_ref:
            if raw_body.strip():
                try:
                    body_any = json.loads(raw_body.decode("utf-8"))
                except ValueError as exc:
                    raise errors.field_validation_error(op.operation_id, "payload", str(exc)) from exc
            validate_request_body(self._engine.document, op, is_search, body_any)

        if is_search:
            search_req = _parse_search_request(self._engine.document, op, query, body_any)
        elif isinstance(body_any, dict):
            input_map = body_any

        exec_ctx = core.ExecutionContext(
            actor=actor,
            correlation_id=headers.get("x-correlation-id", ""),
            traceparent=headers.get("traceparent", ""),
            if_match=_parse_if_match(headers.get("if-match")),
            security_enabled=self._cfg.security.enabled,
        )
        res = self._engine.execute_flow(op.binding.flow, key=key, input_data=input_map, search_req=search_req, exec_ctx=exec_ctx)

        if res.search_page is not None:
            return self._build_search_response(op, res.search_page)
        return self._build_flow_response(op, res)

    def _build_search_response(
        self,
        op: spec.PathOperation,
        page: core.SearchResponse,
    ) -> tuple[int, dict[str, str], bytes]:
        sl = self._engine.document.extension.slices[op.binding.flow.slice]
        item_ref = sl.model.from_schema
        if op.response_schema_ref and not op.response_schema_ref.endswith("PageDto"):
            item_ref = op.response_schema_ref
        items: list[Any] = []
        for entry in page.items:
            if sl.http is not None:
                items.append(entry.value)
            else:
                items.append(map_domain_to_wire(self._engine.document, sl, self._engine.hooks, entry.value, item_ref))
        payload = {
            "items": items,
            "page": page.page,
            "size": page.size,
            "totalElements": page.total_elements,
            "totalPages": page.total_pages(),
            "hasNext": page.has_next(),
        }
        return 200, {"Content-Type": "application/json"}, _json_bytes(payload)

    def _build_flow_response(
        self,
        op: spec.PathOperation,
        res: FlowResult,
    ) -> tuple[int, dict[str, str], bytes]:
        sl = self._engine.document.extension.slices[op.binding.flow.slice]
        if sl.http is not None:
            body = dict(res.value) if isinstance(res.value, dict) else res.value
        else:
            body = map_domain_to_wire(self._engine.document, sl, self._engine.hooks, res.value, op.response_schema_ref)
        if op.binding.include_allowed_flows and isinstance(body, dict):
            body["_allowedFlows"] = self._engine.allowed_http_operation_ids(sl.name, res.allowed_flows)
            body["_blockedFlows"] = self._engine.blocked_http_operation_ids(sl.name, res.blocked_flows)
            body["allowedTransitions"] = list(res.allowed_flows)
        resp_headers = {
            "Content-Type": "application/json",
            "ETag": f'"{res.version}"',
        }
        return op.success_status, resp_headers, _json_bytes(body)


def _parse_search_request(
    doc: spec.Document,
    op: spec.PathOperation,
    query: dict[str, list[str]],
    body: Any,
) -> core.SearchRequest:
    page = _query_int(query, "page", 0, 0)
    size = _query_int(query, "size", 20, 1)
    sort_field = (query.get("sortField") or [""])[0]
    sort_dir = (query.get("sortDirection") or [""])[0]

    raw_filters: dict[str, Any] = {}
    if isinstance(body, dict):
        if isinstance(body.get("filters"), dict):
            raw_filters = dict(body["filters"])
            if "page" in body:
                page = _validate_pagination_int(body["page"], "page", 0)
            if "size" in body:
                size = _validate_pagination_int(body["size"], "size", 1)
            if isinstance(body.get("sortField"), str) and body["sortField"]:
                sort_field = body["sortField"]
            if isinstance(body.get("sortDirection"), str) and body["sortDirection"]:
                sort_dir = body["sortDirection"]
        else:
            raw_filters = dict(body)

    filter_schemas = op.search_filter_schemas
    if not filter_schemas and op.request_schema_ref:
        req_schema = doc.resolve_schema_ref(op.request_schema_ref)
        if req_schema is not None:
            filter_schemas = req_schema.properties

    filters: list[core.FilterComparison] = []
    for key, val in raw_filters.items():
        if val is None:
            continue
        ps = filter_schemas.get(key)
        if key not in filter_schemas:
            raise errors.field_validation_error(op.binding.flow.slice, key, "is not an allowed search filter")
        target_field = key
        filter_op = core.FilterOp.EQ
        if ps is not None and ps.filter is not None:
            if ps.filter.field:
                target_field = ps.filter.field
            if ps.filter.op:
                filter_op = core.FilterOp(ps.filter.op)
        filters.append(core.FilterComparison(field=target_field, op=filter_op, value=val))

    max_page_size = op.binding.max_page_size if op.binding.max_page_size > 0 else 100
    size = min(size, max_page_size)

    sort: list[core.SortCriteria] = []
    if sort_field.strip():
        direction = "DESC" if sort_dir.upper() == "DESC" else "ASC"
        sort.append(core.SortCriteria(field=sort_field, direction=direction))
    elif op.binding.default_sort is not None and op.binding.default_sort.field:
        sort.append(
            core.SortCriteria(
                field=op.binding.default_sort.field,
                direction=op.binding.default_sort.direction,
            )
        )

    return core.SearchRequest(filters=filters, page=page, size=size, sort=sort)


def _query_int(query: dict[str, list[str]], key: str, default: int, minimum: int) -> int:
    vals = query.get(key)
    if not vals:
        return default
    raw = vals[0].strip()
    value = _safe_numeric_value(raw) if re.fullmatch(r"-?[0-9]+", raw) else None
    return _validate_pagination_int(value, key, minimum)


def _safe_numeric_value(raw: str) -> int | None:
    try:
        value = int(raw)
    except ValueError:
        return None
    return value if abs(value) <= _MAX_SAFE_INTEGER else None


def _validate_pagination_int(value: Any, key: str, minimum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= _MAX_SAFE_INTEGER:
        raise errors.field_validation_error("request", key, f"must be an integer >= {minimum}")
    return value
