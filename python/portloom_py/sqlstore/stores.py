"""SQL UnitOfWork, Outbox, Inbox, Timer stores, and test reset helper."""

from __future__ import annotations

import json
import uuid
from datetime import datetime
from typing import Any, Callable, TypeVar

from .. import core, spec
from .dialect import SqlDatabase, parse_bool, parse_timestamp

T = TypeVar("T")


class SqlUnitOfWork:
    """Runs aggregate, child, outbox, inbox, and timer mutations inside one SQL transaction."""

    def __init__(self, db: SqlDatabase) -> None:
        self._db = db

    def run_in_tx(self, fn: Callable[[], T]) -> T:
        return self._db.run_in_tx(fn)


class SqlOutboxStore:
    """Persistent transactional outbox and dead-letter store backed by portloom_outbox."""

    def __init__(self, db: SqlDatabase) -> None:
        self._db = db
        self._dialect = db.dialect

    def append(self, env: core.EventEnvelope) -> None:
        self._insert_row(env.event_id, env, dead_letter=False, reason="")

    def append_dead_letter(self, dlq_channel: str, env: core.EventEnvelope, reason: str) -> None:
        dlq_env = core.EventEnvelope(
            event_id=f"{env.event_id}:dlq:{uuid.uuid4()}",
            event_type=env.event_type,
            channel=dlq_channel,
            ordering_key=env.ordering_key,
            correlation_id=env.correlation_id,
            traceparent=env.traceparent,
            occurred_at=env.occurred_at,
            payload=env.payload,
        )
        self._insert_row(dlq_env.event_id, dlq_env, dead_letter=True, reason=reason[:1024])

    def _insert_row(self, row_id: str, env: core.EventEnvelope, dead_letter: bool, reason: str) -> None:
        payload_json = json.dumps(env.payload) if env.payload is not None else "null"
        phs = ", ".join(self._dialect.placeholder(i + 1) for i in range(13))
        query = (
            "INSERT INTO portloom_outbox ("
            "event_id, channel, event_type, ordering_key, correlation_id, traceparent, "
            "occurred_at, payload_type, payload_json, published, attempts, dead_letter, dead_letter_reason"
            f") VALUES ({phs})"
        )
        self._db.execute(
            query,
            [
                row_id,
                env.channel,
                env.event_type,
                env.ordering_key or None,
                env.correlation_id or None,
                env.traceparent or None,
                self._dialect.timestamp_param(env.occurred_at),
                None,
                payload_json,
                self._dialect.bool_param(False),
                0,
                self._dialect.bool_param(dead_letter),
                reason or None,
            ],
        )

    def pending(self) -> list[core.OutboxMessage]:
        query = (
            "SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent, "
            "occurred_at, payload_json, published, attempts FROM portloom_outbox "
            f"WHERE dead_letter = {self._dialect.placeholder(1)} AND published = {self._dialect.placeholder(2)} "
            "ORDER BY occurred_at ASC, event_id ASC"
        )
        rows = self._db.query_all(query, [self._dialect.bool_param(False), self._dialect.bool_param(False)])
        return [_scan_outbox_message(r) for r in rows]

    def mark_published(self, event_id: str) -> None:
        query = (
            f"UPDATE portloom_outbox SET published = {self._dialect.placeholder(1)}, attempts = attempts + 1 "
            f"WHERE event_id = {self._dialect.placeholder(2)}"
        )
        self._db.execute(query, [self._dialect.bool_param(True), event_id])

    def all_events(self) -> list[core.EventEnvelope]:
        query = (
            "SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent, "
            "occurred_at, payload_json, published, attempts FROM portloom_outbox "
            f"WHERE dead_letter = {self._dialect.placeholder(1)} "
            "ORDER BY occurred_at ASC, event_id ASC"
        )
        return [_scan_outbox_message(r).envelope for r in self._db.query_all(query, [self._dialect.bool_param(False)])]

    def events_on_channel(self, channel: str) -> list[core.EventEnvelope]:
        query = (
            "SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent, "
            "occurred_at, payload_json, published, attempts FROM portloom_outbox "
            f"WHERE dead_letter = {self._dialect.placeholder(1)} AND channel = {self._dialect.placeholder(2)} "
            "ORDER BY occurred_at ASC, event_id ASC"
        )
        rows = self._db.query_all(query, [self._dialect.bool_param(False), channel])
        return [_scan_outbox_message(r).envelope for r in rows]

    def dead_letters(self, channel: str) -> list[core.EventEnvelope]:
        query = (
            "SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent, "
            "occurred_at, payload_json, published, attempts FROM portloom_outbox "
            f"WHERE dead_letter = {self._dialect.placeholder(1)} AND channel = {self._dialect.placeholder(2)} "
            "ORDER BY occurred_at ASC, event_id ASC"
        )
        rows = self._db.query_all(query, [self._dialect.bool_param(True), channel])
        return [_scan_outbox_message(r).envelope for r in rows]


def _scan_outbox_message(row: tuple[Any, ...]) -> core.OutboxMessage:
    payload: dict[str, Any] | None = None
    raw_json = row[7]
    if isinstance(raw_json, (bytes, bytearray)):
        raw_json = raw_json.decode("utf-8", errors="replace")
    if isinstance(raw_json, str) and raw_json and raw_json != "null":
        try:
            decoded = json.loads(raw_json)
            if isinstance(decoded, dict):
                payload = decoded
        except ValueError:
            pass
    env = core.EventEnvelope(
        event_id=str(row[0]),
        channel=str(row[1]),
        event_type=str(row[2]),
        ordering_key=str(row[3] or ""),
        correlation_id=str(row[4] or ""),
        traceparent=str(row[5] or ""),
        occurred_at=parse_timestamp(row[6]),
        payload=payload,
    )
    return core.OutboxMessage(envelope=env, published=parse_bool(row[8]), attempts=int(row[9] or 0))


class SqlInboxStore:
    """Idempotent inbound message deduplication using INSERT ... SELECT ... WHERE NOT EXISTS."""

    def __init__(self, db: SqlDatabase, now_fn: Callable[[], datetime] = core.utc_now) -> None:
        self._db = db
        self._dialect = db.dialect
        self._now = now_fn

    def mark_if_absent(self, subscription_id: str, idempotency_key: str) -> bool:
        query = (
            "INSERT INTO portloom_inbox (subscription_id, idempotency_key, processed_at) "
            f"SELECT {self._dialect.placeholder(1)}, {self._dialect.placeholder(2)}, {self._dialect.placeholder(3)} "
            "WHERE NOT EXISTS ("
            "SELECT 1 FROM portloom_inbox "
            f"WHERE subscription_id = {self._dialect.placeholder(4)} AND idempotency_key = {self._dialect.placeholder(5)}"
            ")"
        )
        try:
            affected = self._db.execute(
                query,
                [
                    subscription_id,
                    idempotency_key,
                    self._dialect.timestamp_param(self._now()),
                    subscription_id,
                    idempotency_key,
                ],
            )
            return affected > 0
        except Exception as exc:
            msg = str(exc).lower()
            if any(token in msg for token in ("duplicate", "unique", "primary key")):
                return False
            raise


class SqlTimerStore:
    """Persistent FSM timer store backed by portloom_timers."""

    def __init__(self, db: SqlDatabase) -> None:
        self._db = db
        self._dialect = db.dialect

    def arm(self, timer: core.ScheduledTimer) -> None:
        phs = ", ".join(self._dialect.placeholder(i + 1) for i in range(13))
        query = (
            "INSERT INTO portloom_timers ("
            "timer_id, slice_name, aggregate_id, aggregate_id_type, timer_name, flow_name, "
            "in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed"
            f") VALUES ({phs})"
        )
        id_type = "java.lang.String"
        try:
            uuid.UUID(timer.aggregate_id)
            id_type = "java.util.UUID"
        except ValueError:
            pass
        repeat_every = spec.format_iso_duration(timer.repeat_every) if (timer.has_repeat and timer.repeat_every) else None
        self._db.execute(
            query,
            [
                timer.timer_id,
                timer.slice_name,
                timer.aggregate_id,
                id_type,
                timer.timer_name,
                timer.flow_name,
                ",".join(timer.in_states),
                self._dialect.timestamp_param(timer.due_at),
                repeat_every,
                timer.max_occurrences,
                timer.occurrences_fired,
                self._dialect.bool_param(timer.cancelled),
                self._dialect.bool_param(timer.completed),
            ],
        )

    def cancel_timers_leaving_state(self, slice_name: str, aggregate_id: str, new_state: str) -> None:
        for timer in self.active_timers_for(slice_name, aggregate_id):
            if new_state not in timer.in_states:
                self.update(timer.cancel())

    def find_due(self, now: datetime) -> list[core.ScheduledTimer]:
        query = (
            "SELECT timer_id, slice_name, aggregate_id, timer_name, flow_name, "
            "in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed "
            "FROM portloom_timers "
            f"WHERE cancelled = {self._dialect.placeholder(1)} "
            f"AND completed = {self._dialect.placeholder(2)} "
            f"AND due_at <= {self._dialect.placeholder(3)} "
            "ORDER BY due_at ASC, timer_id ASC"
        )
        rows = self._db.query_all(
            query,
            [
                self._dialect.bool_param(False),
                self._dialect.bool_param(False),
                self._dialect.timestamp_param(now),
            ],
        )
        return [_scan_timer(r) for r in rows]

    def update(self, timer: core.ScheduledTimer) -> None:
        query = (
            f"UPDATE portloom_timers SET due_at = {self._dialect.placeholder(1)}, "
            f"occurrences_fired = {self._dialect.placeholder(2)}, "
            f"cancelled = {self._dialect.placeholder(3)}, "
            f"completed = {self._dialect.placeholder(4)} "
            f"WHERE timer_id = {self._dialect.placeholder(5)}"
        )
        self._db.execute(
            query,
            [
                self._dialect.timestamp_param(timer.due_at),
                timer.occurrences_fired,
                self._dialect.bool_param(timer.cancelled),
                self._dialect.bool_param(timer.completed),
                timer.timer_id,
            ],
        )

    def active_timers_for(self, slice_name: str, aggregate_id: str) -> list[core.ScheduledTimer]:
        query = (
            "SELECT timer_id, slice_name, aggregate_id, timer_name, flow_name, "
            "in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed "
            "FROM portloom_timers "
            f"WHERE cancelled = {self._dialect.placeholder(1)} "
            f"AND completed = {self._dialect.placeholder(2)} "
            f"AND slice_name = {self._dialect.placeholder(3)} "
            f"AND aggregate_id = {self._dialect.placeholder(4)} "
            "ORDER BY due_at ASC, timer_id ASC"
        )
        rows = self._db.query_all(
            query,
            [
                self._dialect.bool_param(False),
                self._dialect.bool_param(False),
                slice_name,
                aggregate_id,
            ],
        )
        return [_scan_timer(r) for r in rows]


def _scan_timer(row: tuple[Any, ...]) -> core.ScheduledTimer:
    in_states = [s for s in str(row[5] or "").split(",") if s]
    repeat_every = None
    has_repeat = False
    if row[7]:
        try:
            repeat_every = spec.parse_iso_duration(str(row[7]))
            has_repeat = True
        except ValueError:
            pass
    return core.ScheduledTimer(
        timer_id=str(row[0]),
        slice_name=str(row[1]),
        aggregate_id=str(row[2]),
        timer_name=str(row[3]),
        flow_name=str(row[4]),
        in_states=in_states,
        due_at=parse_timestamp(row[6]),
        repeat_every=repeat_every,
        has_repeat=has_repeat,
        max_occurrences=int(row[8]) if row[8] is not None else None,
        occurrences_fired=int(row[9] or 0),
        cancelled=parse_bool(row[10]),
        completed=parse_bool(row[11]),
    )


def reset_tables(db: SqlDatabase, doc: spec.Document) -> None:
    """Delete all slice rows (children first) and Portloom infrastructure rows."""
    for sl_name in doc.extension.slice_order:
        sl = doc.extension.slices[sl_name]
        if sl.relational is None:
            continue
        for child_field in sl.relational.child_order:
            db.execute(f"DELETE FROM {sl.relational.children[child_field].table}")
        db.execute(f"DELETE FROM {sl.relational.table}")
    for table in ("portloom_timers", "portloom_inbox", "portloom_outbox"):
        db.execute(f"DELETE FROM {table}")
