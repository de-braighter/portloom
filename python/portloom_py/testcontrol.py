"""Isolated /__portloom/* test-control HTTP server matching PortloomTestControlServer.java 1:1."""

from __future__ import annotations

import json
import threading
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from . import core, spec
from .runtime import Engine, MutableControlClock, SubscriptionDispatcher, TimerDispatcher


class TestControlServer:
    """Exposes deterministic clock, channel inject/drain, and reset endpoints on a separate port."""

    def __init__(
        self,
        engine: Engine,
        clock: MutableControlClock,
        reset_fn: Callable[[], None] | None = None,
    ) -> None:
        self._lock = threading.Lock()
        self._engine = engine
        self._clock = clock
        self._sub_dispatcher = SubscriptionDispatcher(engine)
        self._timer_dispatcher = TimerDispatcher(engine)
        self._reset_fn = reset_fn
        self._drained_outbox: set[str] = set()
        self._drained_dlq: set[str] = set()
        self._seen_inject_keys: set[str] = set()
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def start(self, host: str = "127.0.0.1", port: int = 0) -> str:
        srv_ref = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_GET(self) -> None:
                self._write_json(405, {"error": "Method Not Allowed"})

            def do_POST(self) -> None:
                path = urllib.parse.urlsplit(self.path).path
                raw_cl = self.headers.get("Content-Length")
                length = 0
                if raw_cl is not None and raw_cl.strip() != "":
                    try:
                        length = int(raw_cl.strip())
                    except ValueError:
                        self._write_json(400, {"error": "Invalid Content-Length header"})
                        self.close_connection = True
                        return
                    if length < 0 or length > 10 * 1024 * 1024:
                        self._write_json(413 if length > 0 else 400, {"error": "Invalid or oversized Content-Length"})
                        self.close_connection = True
                        return
                raw = self.rfile.read(length) if length > 0 else b""
                try:
                    body = json.loads(raw.decode("utf-8")) if raw.strip() else {}
                    if not isinstance(body, dict):
                        body = {}
                except ValueError as exc:
                    self._write_json(400, {"error": str(exc)})
                    return

                if path == "/__portloom/clock/advance":
                    status, payload = srv_ref._handle_clock_advance(body)
                elif path == "/__portloom/channels/inject":
                    status, payload = srv_ref._handle_channel_inject(body)
                elif path == "/__portloom/channels/drain":
                    status, payload = srv_ref._handle_channel_drain(body)
                elif path == "/__portloom/reset":
                    status, payload = srv_ref._handle_reset()
                else:
                    status, payload = 404, {"error": f"Unknown control endpoint {path}"}
                self._write_json(status, payload)

            def _write_json(self, status: int, payload: Any) -> None:
                data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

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

    def close(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None

    def advance_clock(self, duration: str) -> tuple[int, dict[str, Any]]:
        """Advance the same controlled clock without requiring an HTTP round trip."""
        return self._handle_clock_advance({"duration": duration})

    def _handle_clock_advance(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        with self._lock:
            try:
                self._relay_outbox_to_quiescence()
                raw_duration = str(body.get("duration") or "").strip()
                if not raw_duration:
                    return 400, {"error": "Missing 'duration' ISO-8601 string"}
                delta = spec.parse_iso_duration(raw_duration)
                target = self._clock.now() + delta
                fired_timers: list[str] = []
                assert self._engine.timers is not None
                for _ in range(256):
                    due = self._engine.timers.find_due(target)
                    if not due:
                        break
                    earliest = min(t.due_at for t in due)
                    self._clock.set(earliest)
                    fired_timers.extend(self._timer_dispatcher.fire_due_timers(earliest))
                    self._relay_outbox_to_quiescence()
                self._clock.set(target)
                self._relay_outbox_to_quiescence()
                return 200, {
                    "now": core.format_rfc3339(self._clock.now()),
                    "firedTimers": fired_timers,
                }
            except ValueError as exc:
                return 400, {"error": str(exc)}
            except BaseException as exc:
                return 500, {"error": str(exc)}

    def _handle_channel_inject(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        with self._lock:
            try:
                self._relay_outbox_to_quiescence()
                channel = str(body.get("channel") or "").strip()
                event_type = str(body.get("eventType") or "").strip()
                if not channel or not event_type:
                    return 400, {"error": "Fields 'channel' and 'eventType' are required"}
                event_id = str(body.get("eventId") or "").strip() or str(uuid.uuid4())
                payload = body.get("payload") if isinstance(body.get("payload"), dict) else {}

                dedupe_key = f"{channel}::{event_type}::{event_id}"
                already_seen = dedupe_key in self._seen_inject_keys
                self._seen_inject_keys.add(dedupe_key)

                ordering_key = str(payload["id"]) if payload.get("id") is not None else event_id
                env = core.EventEnvelope(
                    event_id=event_id,
                    event_type=event_type,
                    channel=channel,
                    ordering_key=ordering_key,
                    correlation_id=str(uuid.uuid4()),
                    occurred_at=self._clock.now(),
                    payload=payload,
                )
                handled = self._sub_dispatcher.dispatch(env)
                self._relay_outbox_to_quiescence()
                return 200, {
                    "accepted": True,
                    "deduplicated": already_seen or handled == 0,
                    "handled": handled,
                }
            except BaseException as exc:
                return 500, {"error": str(exc)}

    def _handle_channel_drain(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        with self._lock:
            try:
                self._relay_outbox_to_quiescence()
                assert self._engine.outbox is not None
                filter_channel = str(body.get("channel") or "").strip()
                candidates = (
                    self._engine.outbox.events_on_channel(filter_channel)
                    if filter_channel
                    else self._engine.outbox.all_events()
                )
                drained_messages: list[dict[str, Any]] = []
                for env in candidates:
                    if env.event_id not in self._drained_outbox:
                        self._drained_outbox.add(env.event_id)
                        drained_messages.append(self._to_wire_message(env))

                drained_dlq: list[dict[str, Any]] = []
                for ch_name in self._resolve_channels(filter_channel):
                    for env in self._engine.outbox.dead_letters(ch_name):
                        if env.event_id not in self._drained_dlq:
                            self._drained_dlq.add(env.event_id)
                            drained_dlq.append(self._to_wire_message(env))

                return 200, {"messages": drained_messages, "deadLetters": drained_dlq}
            except BaseException as exc:
                return 500, {"error": str(exc)}

    def _handle_reset(self) -> tuple[int, dict[str, Any]]:
        with self._lock:
            try:
                if self._reset_fn is not None:
                    self._reset_fn()
                self._clock.reset()
                self._drained_outbox.clear()
                self._drained_dlq.clear()
                self._seen_inject_keys.clear()
                return 200, {"reset": True}
            except BaseException as exc:
                return 500, {"error": str(exc)}

    def _relay_outbox_to_quiescence(self) -> None:
        if self._engine.outbox is None:
            return
        for _ in range(64):
            pending = self._engine.outbox.pending()
            if not pending:
                return
            for msg in pending:
                self._engine.outbox.mark_published(msg.envelope.event_id)
                key = f"{msg.envelope.channel}::{msg.envelope.event_type}::{msg.envelope.event_id}"
                self._seen_inject_keys.add(key)
                self._sub_dispatcher.dispatch(msg.envelope)

    def _resolve_channels(self, filter_channel: str) -> list[str]:
        if filter_channel:
            return [filter_channel]
        seen: set[str] = set()
        out: list[str] = []
        for name in self._engine.document.extension.channels:
            if name not in seen:
                seen.add(name)
                out.append(name)
        for mt in self._engine.document.extension.triggers.messages:
            if mt.dead_letter_channel and mt.dead_letter_channel not in seen:
                seen.add(mt.dead_letter_channel)
                out.append(mt.dead_letter_channel)
        return out

    def _to_wire_message(self, env: core.EventEnvelope) -> dict[str, Any]:
        ch = self._engine.document.extension.channels.get(env.channel)
        envelope_format = ch.envelope if (ch is not None and ch.envelope) else "cloudevents-1.0"
        cloud: dict[str, Any] = {}
        occurred = core.format_rfc3339(env.occurred_at)
        if envelope_format == "cloudevents-1.0":
            cloud = {
                "specversion": "1.0",
                "id": env.event_id,
                "type": env.event_type,
                "source": f"urn:portloom:channel:{env.channel}",
                "time": occurred,
            }
            if env.ordering_key:
                cloud["partitionkey"] = env.ordering_key
        return {
            "eventId": env.event_id,
            "channel": env.channel,
            "eventType": env.event_type,
            "orderingKey": env.ordering_key,
            "occurredAt": occurred,
            "envelope": cloud,
            "payload": env.payload if env.payload is not None else {},
        }
