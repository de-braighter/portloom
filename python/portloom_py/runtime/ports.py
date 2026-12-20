"""Runtime ports (Clock, Persistence, Outbox, Inbox, Timer, UnitOfWork, HTTP binding)."""

from __future__ import annotations

import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Protocol, TypeVar

from .. import core, spec

T = TypeVar("T")


class Clock(Protocol):
    def now(self) -> datetime: ...


class RealClock:
    """Wall-clock UTC clock."""

    def now(self) -> datetime:
        return datetime.now(timezone.utc)


class MutableControlClock:
    """Deterministic clock controlled solely by /__portloom/clock/advance."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        base = _truncate_ms(datetime.now(timezone.utc))
        self._initial = base
        self._now = base

    def now(self) -> datetime:
        with self._lock:
            return self._now

    def set(self, ts: datetime) -> None:
        with self._lock:
            self._now = ts.astimezone(timezone.utc)

    def advance(self, delta: timedelta) -> datetime:
        with self._lock:
            self._now = self._now + delta
            return self._now

    def reset(self) -> None:
        with self._lock:
            base = _truncate_ms(datetime.now(timezone.utc))
            self._initial = base
            self._now = base


def _truncate_ms(dt: datetime) -> datetime:
    return dt.replace(microsecond=(dt.microsecond // 1000) * 1000)


class PersistencePort(Protocol):
    def insert(self, entity: dict[str, Any]) -> core.Versioned: ...
    def read_versioned(self, entity_id: str) -> core.Versioned | None: ...
    def update_versioned(self, entity: dict[str, Any], expected_version: int) -> core.Versioned: ...
    def upsert(self, entity: dict[str, Any]) -> core.Versioned: ...
    def delete(self, entity_id: str) -> None: ...
    def search(self, req: core.SearchRequest) -> core.SearchResponse: ...


class OutboxStore(Protocol):
    def append(self, env: core.EventEnvelope) -> None: ...
    def append_dead_letter(self, dlq_channel: str, env: core.EventEnvelope, reason: str) -> None: ...
    def pending(self) -> list[core.OutboxMessage]: ...
    def mark_published(self, event_id: str) -> None: ...
    def all_events(self) -> list[core.EventEnvelope]: ...
    def events_on_channel(self, channel: str) -> list[core.EventEnvelope]: ...
    def dead_letters(self, channel: str) -> list[core.EventEnvelope]: ...


class InboxStore(Protocol):
    def mark_if_absent(self, subscription_id: str, idempotency_key: str) -> bool: ...


class TimerStore(Protocol):
    def arm(self, timer: core.ScheduledTimer) -> None: ...
    def cancel_timers_leaving_state(self, slice_name: str, aggregate_id: str, new_state: str) -> None: ...
    def find_due(self, now: datetime) -> list[core.ScheduledTimer]: ...
    def update(self, timer: core.ScheduledTimer) -> None: ...
    def active_timers_for(self, slice_name: str, aggregate_id: str) -> list[core.ScheduledTimer]: ...


class UnitOfWork(Protocol):
    def run_in_tx(self, fn: Callable[[], T]) -> T: ...


class HttpBindingInvoker(Protocol):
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
    ) -> tuple[Any, bool]: ...


class UnsupportedHttpBindingInvoker:
    """Fallback invoker when no outbound HTTP client is configured."""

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
        return None, False
