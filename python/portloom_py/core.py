"""Core domain primitives, search contracts, events, timers, and exact decimal helpers."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from enum import Enum
from typing import Any


def parse_decimal(raw: Any) -> Decimal:
    """Parse a decimal representation into an exact Decimal."""
    if isinstance(raw, Decimal):
        return raw
    if isinstance(raw, bool):
        raise ValueError(f"invalid decimal {raw!r}")
    text = str(raw).strip()
    if not text:
        raise ValueError("empty decimal string")
    try:
        dec = Decimal(text)
    except InvalidOperation as exc:
        raise ValueError(f"invalid decimal {raw!r}") from exc
    if not dec.is_finite():
        raise ValueError(f"non-finite decimal {raw!r}")
    return dec


def compare_decimals(a: Any, b: Any) -> int:
    """Return -1 if a < b, 0 if a == b, +1 if a > b using exact Decimal arithmetic."""
    da = parse_decimal(a)
    db = parse_decimal(b)
    if da < db:
        return -1
    if da > db:
        return 1
    return 0


def format_decimal(value: Any, scale: int = 2) -> str:
    """Format a decimal value with fixed fractional scale."""
    dec = parse_decimal(value)
    quant = Decimal(10) ** (-scale)
    return str(dec.quantize(quant))


def utc_now() -> datetime:
    """Return current UTC datetime truncated to microseconds."""
    return datetime.now(timezone.utc)


def format_rfc3339(dt: datetime) -> str:
    """Format a datetime as UTC RFC3339 string with Z suffix."""
    utc = dt.astimezone(timezone.utc)
    if utc.microsecond:
        frac = f"{utc.microsecond:06d}".rstrip("0")
        return utc.strftime("%Y-%m-%dT%H:%M:%S") + f".{frac}Z"
    return utc.strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(slots=True)
class ExecutionContext:
    """Caller identity, correlation metadata, traceparent, and optional If-Match version."""

    actor: dict[str, Any] | None = None
    correlation_id: str = ""
    traceparent: str = ""
    if_match: int | None = None
    is_system: bool = False
    timer_id: str = ""
    security_enabled: bool = False

    @classmethod
    def system_context(cls) -> ExecutionContext:
        return cls(is_system=True)

    @classmethod
    def timer_context(cls, timer_id: str) -> ExecutionContext:
        return cls(is_system=True, timer_id=timer_id)


@dataclass(slots=True)
class Versioned:
    """Aggregate value paired with its optimistic locking version."""

    value: dict[str, Any]
    version: int = 0


@dataclass(slots=True)
class EventEnvelope:
    """CloudEvents-compatible event persisted in the transactional outbox."""

    event_id: str
    event_type: str
    channel: str
    ordering_key: str = ""
    correlation_id: str = ""
    traceparent: str = ""
    occurred_at: datetime = field(default_factory=utc_now)
    payload: dict[str, Any] | None = None


@dataclass(slots=True)
class OutboxMessage:
    """Outbox row envelope with publication state."""

    envelope: EventEnvelope
    published: bool = False
    attempts: int = 0


@dataclass(slots=True)
class ScheduledTimer:
    """Persistent FSM timer row mirrored in portloom_timers."""

    timer_id: str
    slice_name: str
    aggregate_id: str
    timer_name: str
    flow_name: str
    in_states: list[str]
    due_at: datetime
    repeat_every: timedelta | None = None
    has_repeat: bool = False
    max_occurrences: int | None = None
    occurrences_fired: int = 0
    cancelled: bool = False
    completed: bool = False

    def is_active(self) -> bool:
        return not self.cancelled and not self.completed

    def cancel(self) -> ScheduledTimer:
        return ScheduledTimer(
            timer_id=self.timer_id,
            slice_name=self.slice_name,
            aggregate_id=self.aggregate_id,
            timer_name=self.timer_name,
            flow_name=self.flow_name,
            in_states=list(self.in_states),
            due_at=self.due_at,
            repeat_every=self.repeat_every,
            has_repeat=self.has_repeat,
            max_occurrences=self.max_occurrences,
            occurrences_fired=self.occurrences_fired,
            cancelled=True,
            completed=self.completed,
        )

    def after_firing(self) -> ScheduledTimer:
        next_count = self.occurrences_fired + 1
        can_repeat = (
            self.has_repeat
            and self.repeat_every is not None
            and self.repeat_every.total_seconds() > 0
            and (self.max_occurrences is None or next_count < self.max_occurrences)
        )
        if can_repeat and self.repeat_every is not None:
            return ScheduledTimer(
                timer_id=self.timer_id,
                slice_name=self.slice_name,
                aggregate_id=self.aggregate_id,
                timer_name=self.timer_name,
                flow_name=self.flow_name,
                in_states=list(self.in_states),
                due_at=self.due_at + self.repeat_every,
                repeat_every=self.repeat_every,
                has_repeat=self.has_repeat,
                max_occurrences=self.max_occurrences,
                occurrences_fired=next_count,
                cancelled=False,
                completed=False,
            )
        return ScheduledTimer(
            timer_id=self.timer_id,
            slice_name=self.slice_name,
            aggregate_id=self.aggregate_id,
            timer_name=self.timer_name,
            flow_name=self.flow_name,
            in_states=list(self.in_states),
            due_at=self.due_at,
            repeat_every=self.repeat_every,
            has_repeat=self.has_repeat,
            max_occurrences=self.max_occurrences,
            occurrences_fired=next_count,
            cancelled=False,
            completed=True,
        )


class FilterOp(str, Enum):
    """Supported filter comparison operators."""

    EQ = "eq"
    NEQ = "neq"
    IN = "in"
    GT = "gt"
    GTE = "gte"
    LT = "lt"
    LTE = "lte"
    CONTAINS = "contains"
    CONTAINS_IGNORE_CASE = "containsIgnoreCase"
    STARTS_WITH = "startsWith"
    IS_NULL = "isNull"


@dataclass(slots=True)
class FilterComparison:
    """Single predicate targeting a root field or 1:N child path."""

    field: str
    op: FilterOp
    value: Any


@dataclass(slots=True)
class SortCriteria:
    """ORDER BY directive."""

    field: str
    direction: str = "ASC"


@dataclass(slots=True)
class SearchRequest:
    """Closed-world search filters, pagination, and sort specification."""

    filters: list[FilterComparison] = field(default_factory=list)
    page: int = 0
    size: int = 20
    sort: list[SortCriteria] = field(default_factory=list)


@dataclass(slots=True)
class SearchResponse:
    """Paginated search result."""

    items: list[Versioned]
    page: int
    size: int
    total_elements: int

    def total_pages(self) -> int:
        if self.size <= 0:
            return 0
        return (self.total_elements + self.size - 1) // self.size

    def has_next(self) -> bool:
        return self.page + 1 < self.total_pages()
